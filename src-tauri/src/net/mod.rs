//! Shared HTTP client for providers: one reqwest connection pool, a lazily created rate limiter
//! per host, and retry with backoff for transient failures. The pure retry rules live in
//! net/retry.rs; this file owns the I/O loop.

pub mod retry;

use std::collections::HashMap;
use std::fmt;
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use governor::{DefaultDirectRateLimiter, Quota, RateLimiter};
use reqwest::header::HeaderMap;

use crate::error::{HbtError, HbtResult};
use retry::{RetryPolicy, ceil_secs, is_retryable_status, retry_after_from_headers};

pub const DEFAULT_USER_AGENT: &str =
    "HyperBloomTerminal/0.1 (+https://github.com/Xaneasy/hyper-bloom-terminal)";

/// Token-bucket settings for one host: a steady `per_second` rate plus up to `burst` requests
/// back to back after a quiet spell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostLimit {
    pub per_second: u32,
    pub burst: u32,
}

impl HostLimit {
    fn quota(self, host: &str) -> HbtResult<Quota> {
        let invalid = || {
            HbtError::Internal(format!(
                "rate limit for {host}: per_second and burst must both be > 0"
            ))
        };
        let rate = NonZeroU32::new(self.per_second).ok_or_else(invalid)?;
        let burst = NonZeroU32::new(self.burst).ok_or_else(invalid)?;
        Ok(Quota::per_second(rate).allow_burst(burst))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpConfig {
    pub user_agent: String,
    /// Whole-request timeout (connect + headers + body), per attempt.
    pub timeout: Duration,
    /// Extra attempts after the first for retryable failures (transport, 429, 500/502/503/504).
    /// A 429 without `Retry-After` gets at most one retry regardless.
    pub max_retries: u32,
    /// Applies to any host without an entry in `host_limits`.
    pub default_limit: HostLimit,
    /// Per-host overrides, keyed by bare host name (no scheme or port), e.g. `data.sec.gov`.
    pub host_limits: HashMap<String, HostLimit>,
    /// Retry `n` (0-based) waits a random time in `0..=min(backoff_cap, backoff_base * 2^n)`.
    pub backoff_base: Duration,
    pub backoff_cap: Duration,
    /// Longest `Retry-After` we will sleep through; beyond it the caller gets `RateLimited`.
    pub max_retry_after: Duration,
}

impl Default for HttpConfig {
    fn default() -> Self {
        Self {
            user_agent: DEFAULT_USER_AGENT.to_string(),
            timeout: Duration::from_secs(15),
            max_retries: 3,
            // Conservative because unofficial endpoints (Yahoo) throttle hard and without
            // warning; documented APIs get a looser entry in `host_limits`.
            default_limit: HostLimit {
                per_second: 2,
                burst: 4,
            },
            host_limits: HashMap::new(),
            backoff_base: Duration::from_millis(500),
            backoff_cap: Duration::from_secs(8),
            max_retry_after: Duration::from_secs(30),
        }
    }
}

impl HttpConfig {
    pub fn retry_policy(&self) -> RetryPolicy {
        RetryPolicy {
            max_retries: self.max_retries,
            backoff_base: self.backoff_base,
            backoff_cap: self.backoff_cap,
            max_retry_after: self.max_retry_after,
        }
    }
}

/// One limiter per host, created on first use. Quotas are validated up front in
/// `HttpClient::new`, so creating a limiter later can never fail.
struct HostLimiters {
    default_quota: Quota,
    overrides: HashMap<String, Quota>,
    limiters: Mutex<HashMap<String, Arc<DefaultDirectRateLimiter>>>,
}

impl HostLimiters {
    fn new(config: &HttpConfig) -> HbtResult<Self> {
        let default_quota = config.default_limit.quota("default")?;
        let overrides = config
            .host_limits
            .iter()
            .map(|(host, limit)| Ok((host.to_ascii_lowercase(), limit.quota(host)?)))
            .collect::<HbtResult<_>>()?;
        Ok(Self {
            default_quota,
            overrides,
            limiters: Mutex::new(HashMap::new()),
        })
    }

    fn for_host(&self, host: &str) -> Arc<DefaultDirectRateLimiter> {
        // A panic while holding this lock cannot leave the map half-updated (insert is the
        // only mutation), so recovering from poisoning is safe.
        let mut map = self.limiters.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(host.to_string())
            .or_insert_with(|| {
                let quota = self
                    .overrides
                    .get(host)
                    .copied()
                    .unwrap_or(self.default_quota);
                Arc::new(RateLimiter::direct(quota))
            })
            .clone()
    }
}

impl fmt::Debug for HostLimiters {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let map = self.limiters.lock().unwrap_or_else(|e| e.into_inner());
        f.debug_struct("HostLimiters")
            .field("hosts", &map.keys().collect::<Vec<_>>())
            .finish_non_exhaustive()
    }
}

fn host_of(url: &str) -> HbtResult<String> {
    // Only the parse error goes into the message: URLs can carry API keys.
    let parsed =
        reqwest::Url::parse(url).map_err(|e| HbtError::InvalidRequest(format!("bad URL: {e}")))?;
    parsed
        .host_str()
        .map(str::to_ascii_lowercase)
        .ok_or_else(|| HbtError::InvalidRequest("URL has no host".into()))
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: String,
}

impl HttpResponse {
    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// Cheap to clone: reqwest's client is an `Arc` around a shared connection pool, and the
/// limiters are shared too, so every clone draws from the same per-host budget.
#[derive(Debug, Clone)]
pub struct HttpClient {
    inner: reqwest::Client,
    config: Arc<HttpConfig>,
    limiters: Arc<HostLimiters>,
}

impl HttpClient {
    pub fn new(config: HttpConfig) -> HbtResult<Self> {
        let inner = reqwest::Client::builder()
            .user_agent(config.user_agent.clone())
            .timeout(config.timeout)
            .build()?;
        let limiters = Arc::new(HostLimiters::new(&config)?);
        Ok(Self {
            inner,
            config: Arc::new(config),
            limiters,
        })
    }

    pub fn config(&self) -> &HttpConfig {
        &self.config
    }

    /// Rate-limited GET with retries. Waits for the host's limiter before every attempt.
    ///
    /// - Non-retryable statuses (2xx, 3xx, 4xx except 429, 501, ...) come back as a response
    ///   at once, so providers can parse the source's own error payload.
    /// - 429 and 500/502/503/504 are retried, honouring `Retry-After`; a `Retry-After` above
    ///   `max_retry_after` returns at once without sleeping (`RateLimited` for 429,
    ///   `Provider` for 5xx).
    /// - A 429 without `Retry-After` is retried at most once: the server is throttling us
    ///   and won't say for how long, so hammering it with the full budget only extends it.
    /// - When retries run out: 429 is `RateLimited`, 5xx is `Provider`, and a transport
    ///   failure is the last `Network` error.
    pub async fn get(&self, url: &str, query: &[(&str, &str)]) -> HbtResult<HttpResponse> {
        let host = host_of(url)?;
        let limiter = self.limiters.for_host(&host);
        let policy = self.config.retry_policy();
        let attempts = policy.total_attempts();

        let mut attempt = 0;
        let mut bare_429_retries = 0;
        loop {
            limiter.until_ready().await;
            let is_last = attempt + 1 >= attempts;
            let wait = match self.get_once(url, query).await {
                Ok(resp) if !is_retryable_status(resp.status) => return Ok(resp),
                Ok(resp) => {
                    let retry_after = retry_after_from_headers(&resp.headers, Utc::now());
                    if let Some(too_long) = retry_after.filter(|d| *d > policy.max_retry_after) {
                        return Err(retry_after_too_long(&host, resp.status, too_long));
                    }
                    let bare_429 = resp.status == 429 && retry_after.is_none();
                    if is_last || (bare_429 && bare_429_retries >= MAX_BARE_429_RETRIES) {
                        return Err(exhausted(&host, resp.status, attempt + 1, retry_after));
                    }
                    if bare_429 {
                        bare_429_retries += 1;
                    }
                    retry_after.unwrap_or_else(|| policy.backoff(attempt))
                }
                Err(err) if err.retryable() && !is_last => policy.backoff(attempt),
                Err(err) => return Err(err),
            };
            tokio::time::sleep(wait).await;
            attempt += 1;
        }
    }

    /// One attempt. Errors only on transport failure (DNS, connect, TLS, timeout, body read).
    async fn get_once(&self, url: &str, query: &[(&str, &str)]) -> HbtResult<HttpResponse> {
        // reqwest errors embed the full URL, query string included; strip it so an API key
        // passed as a query parameter can never end up in an error shown in the UI.
        let resp = self
            .inner
            .get(url)
            .query(query)
            .send()
            .await
            .map_err(|e| HbtError::from(e.without_url()))?;
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let body = resp
            .text()
            .await
            .map_err(|e| HbtError::from(e.without_url()))?;
        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}

/// Retries allowed for a 429 that carries no `Retry-After`, on top of which the overall
/// `max_retries` budget still applies.
const MAX_BARE_429_RETRIES: u32 = 1;

fn exhausted(host: &str, status: u16, attempts: u32, retry_after: Option<Duration>) -> HbtError {
    let message = format!("{host} returned {status} after {attempts} attempts");
    if status == 429 {
        let retry_after_secs = retry_after.map(ceil_secs);
        // The wire error carries `retry_after_secs`, but the message is what a user reads.
        let message = match retry_after_secs {
            Some(secs) => format!("{message}; retry after {secs}s"),
            None => message,
        };
        HbtError::RateLimited {
            message,
            retry_after_secs,
        }
    } else {
        HbtError::Provider(message)
    }
}

/// A `Retry-After` above `max_retry_after`. Only a 429 is a rate limit; a 5xx asking us to wait
/// is the source being down, which the UI should present as a provider problem.
fn retry_after_too_long(host: &str, status: u16, wait: Duration) -> HbtError {
    let secs = ceil_secs(wait);
    let message = format!("{host} returned {status} and asked to retry after {secs}s");
    if status == 429 {
        HbtError::RateLimited {
            message,
            retry_after_secs: Some(secs),
        }
    } else {
        HbtError::Provider(message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Instant;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::oneshot;

    /// One canned reply: status line, extra header lines (each ending in `\r\n`), body.
    type Reply = (&'static str, &'static str, &'static str);

    /// Reads one request head, writes `reply`, closes the connection, returns the head.
    async fn respond(sock: &mut TcpStream, (status_line, extra_headers, body): Reply) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0_u8; 1024];
        while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = sock.read(&mut chunk).await.unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        let resp = format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: text/plain\r\nX-Test: yes\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
        sock.shutdown().await.unwrap();
        String::from_utf8_lossy(&buf).into_owned()
    }

    /// Serves exactly one canned HTTP/1.1 response on localhost and hands back the raw request
    /// head, so tests exercise the real client without touching the internet.
    async fn serve_once(
        status_line: &'static str,
        body: &'static str,
    ) -> (String, oneshot::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let head = respond(&mut sock, (status_line, "", body)).await;
            let _ = tx.send(head);
        });
        (format!("http://{addr}/v8/chart"), rx)
    }

    /// Serves `script` in order, one connection per reply, and counts requests served. Once
    /// the script runs out the listener is dropped, so an unexpected extra attempt fails loudly
    /// with a connection error instead of hanging.
    async fn serve_script(script: Vec<Reply>) -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        tokio::spawn(async move {
            for reply in script {
                let (mut sock, _) = listener.accept().await.unwrap();
                if reply == HANG_UP {
                    drop(sock);
                } else {
                    respond(&mut sock, reply).await;
                }
                counter.fetch_add(1, Ordering::SeqCst);
            }
        });
        (format!("http://{addr}/q"), hits)
    }

    /// Tiny backoff and a generous limit so tests that are not about timing stay fast.
    fn fast_config() -> HttpConfig {
        HttpConfig {
            backoff_base: Duration::from_millis(1),
            backoff_cap: Duration::from_millis(5),
            default_limit: HostLimit {
                per_second: 1000,
                burst: 1000,
            },
            ..HttpConfig::default()
        }
    }

    fn client() -> HttpClient {
        HttpClient::new(fast_config()).unwrap()
    }

    const OK: Reply = ("200 OK", "", "ok");
    const UNAVAILABLE: Reply = ("503 Service Unavailable", "", "down");
    const TOO_MANY: Reply = ("429 Too Many Requests", "", "slow down");
    /// Script marker: accept the connection and close it without answering.
    const HANG_UP: Reply = ("", "", "");

    #[tokio::test]
    async fn transport_error_is_retried() {
        let (url, hits) = serve_script(vec![HANG_UP, OK]).await;
        let resp = client().get(&url, &[]).await.unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn persistent_transport_error_returns_last_network_error() {
        let (url, hits) = serve_script(vec![HANG_UP; 2]).await;
        let c = HttpClient::new(HttpConfig {
            max_retries: 1,
            ..fast_config()
        })
        .unwrap();
        let err = c.get(&url, &[]).await.unwrap_err();
        assert_eq!(err.kind(), "network");
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn default_config() {
        let c = HttpConfig::default();
        assert_eq!(c.user_agent, DEFAULT_USER_AGENT);
        assert_eq!(c.timeout, Duration::from_secs(15));
        assert_eq!(c.max_retries, 3);
        assert_eq!(
            c.default_limit,
            HostLimit {
                per_second: 2,
                burst: 4
            }
        );
        assert!(c.host_limits.is_empty());
        assert_eq!(c.backoff_base, Duration::from_millis(500));
        assert_eq!(c.backoff_cap, Duration::from_secs(8));
        assert_eq!(c.max_retry_after, Duration::from_secs(30));
    }

    #[test]
    fn client_is_clone_send_sync() {
        fn assert_traits<T: Clone + Send + Sync + 'static>() {}
        assert_traits::<HttpClient>();
    }

    #[test]
    fn zero_rate_limit_is_rejected() {
        let mut cfg = HttpConfig::default();
        cfg.host_limits.insert(
            "data.sec.gov".into(),
            HostLimit {
                per_second: 0,
                burst: 1,
            },
        );
        let err = HttpClient::new(cfg).unwrap_err();
        assert_eq!(err.kind(), "internal");
        assert!(err.message().contains("data.sec.gov"), "{err}");
    }

    #[tokio::test]
    async fn invalid_url_is_invalid_request() {
        let err = client().get("not a url", &[]).await.unwrap_err();
        assert_eq!(err.kind(), "invalid_request");
    }

    #[tokio::test]
    async fn retries_429_then_succeeds() {
        let (url, hits) = serve_script(vec![TOO_MANY, OK]).await;
        let resp = client().get(&url, &[]).await.unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, "ok");
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn retries_each_transient_5xx() {
        let (url, hits) = serve_script(vec![
            ("500 Internal Server Error", "", "x"),
            ("502 Bad Gateway", "", "x"),
            ("504 Gateway Timeout", "", "x"),
            OK,
        ])
        .await;
        let resp = client().get(&url, &[]).await.unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(hits.load(Ordering::SeqCst), 4);
    }

    #[tokio::test]
    async fn persistent_503_becomes_provider_error() {
        let (url, hits) = serve_script(vec![UNAVAILABLE; 4]).await;
        let err = client().get(&url, &[]).await.unwrap_err();
        assert_eq!(err.kind(), "provider");
        assert_eq!(err.message(), "127.0.0.1 returned 503 after 4 attempts");
        assert_eq!(hits.load(Ordering::SeqCst), 4);
    }

    #[tokio::test]
    async fn persistent_429_becomes_rate_limited_with_host() {
        const RETRY_NOW: Reply = ("429 Too Many Requests", "Retry-After: 0\r\n", "x");
        let (url, hits) = serve_script(vec![TOO_MANY, RETRY_NOW, RETRY_NOW]).await;
        let c = HttpClient::new(HttpConfig {
            max_retries: 2,
            ..fast_config()
        })
        .unwrap();
        let err = c.get(&url, &[]).await.unwrap_err();
        assert_eq!(
            err,
            HbtError::RateLimited {
                message: "127.0.0.1 returned 429 after 3 attempts; retry after 0s".into(),
                retry_after_secs: Some(0),
            }
        );
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn bare_429_is_retried_only_once() {
        // The trailing 200 must never be reached: a throttle with no Retry-After gets one retry.
        let (url, hits) = serve_script(vec![TOO_MANY, TOO_MANY, TOO_MANY, OK]).await;
        let err = client().get(&url, &[]).await.unwrap_err();
        assert_eq!(
            err,
            HbtError::RateLimited {
                message: "127.0.0.1 returned 429 after 2 attempts".into(),
                retry_after_secs: None,
            }
        );
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn long_retry_after_on_5xx_is_a_provider_error() {
        let (url, hits) = serve_script(vec![(
            "503 Service Unavailable",
            "Retry-After: 120\r\n",
            "x",
        )])
        .await;
        let started = Instant::now();
        let err = client().get(&url, &[]).await.unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(
            err,
            HbtError::Provider("127.0.0.1 returned 503 and asked to retry after 120s".into())
        );
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn long_retry_after_returns_rate_limited_without_sleeping() {
        let (url, hits) =
            serve_script(vec![("429 Too Many Requests", "Retry-After: 120\r\n", "x")]).await;
        let started = Instant::now();
        let err = client().get(&url, &[]).await.unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(2));
        match err {
            HbtError::RateLimited {
                message,
                retry_after_secs,
            } => {
                assert_eq!(retry_after_secs, Some(120));
                assert!(message.contains("127.0.0.1"), "{message}");
                assert!(message.contains("120s"), "{message}");
            }
            other => panic!("expected RateLimited, got {other:?}"),
        }
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn short_retry_after_is_honoured_over_backoff() {
        let (url, hits) = serve_script(vec![
            ("503 Service Unavailable", "Retry-After: 1\r\n", "x"),
            OK,
        ])
        .await;
        let started = Instant::now();
        let resp = client().get(&url, &[]).await.unwrap();
        assert_eq!(resp.status, 200);
        // Backoff alone would be <= 5ms, so a ~1s gap can only come from Retry-After.
        assert!(started.elapsed() >= Duration::from_millis(950));
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn non_retryable_statuses_return_immediately() {
        for reply in [
            ("404 Not Found", "", "nope"),
            ("400 Bad Request", "", "bad"),
            ("501 Not Implemented", "", "no"),
        ] {
            let (url, hits) = serve_script(vec![reply]).await;
            let resp = client().get(&url, &[]).await.unwrap();
            assert_eq!(resp.status.to_string(), reply.0[..3]);
            assert_eq!(hits.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn limiter_spaces_requests_to_one_host() {
        let (url, hits) = serve_script(vec![OK; 3]).await;
        let c = HttpClient::new(HttpConfig {
            default_limit: HostLimit {
                per_second: 2,
                burst: 1,
            },
            ..fast_config()
        })
        .unwrap();
        let started = Instant::now();
        for _ in 0..3 {
            c.get(&url, &[]).await.unwrap();
        }
        // Burst 1 at 2/s: immediate, +0.5s, +1.0s.
        assert!(started.elapsed() >= Duration::from_millis(900));
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn limiter_is_shared_across_clones() {
        let (url, _hits) = serve_script(vec![OK; 2]).await;
        let c = HttpClient::new(HttpConfig {
            default_limit: HostLimit {
                per_second: 2,
                burst: 1,
            },
            ..fast_config()
        })
        .unwrap();
        let started = Instant::now();
        c.get(&url, &[]).await.unwrap();
        c.clone().get(&url, &[]).await.unwrap();
        assert!(started.elapsed() >= Duration::from_millis(400));
    }

    #[tokio::test]
    async fn host_override_beats_default_limit() {
        let (url, _hits) = serve_script(vec![OK; 3]).await;
        let mut cfg = HttpConfig {
            default_limit: HostLimit {
                per_second: 1,
                burst: 1,
            },
            ..fast_config()
        };
        cfg.host_limits.insert(
            "127.0.0.1".into(),
            HostLimit {
                per_second: 100,
                burst: 10,
            },
        );
        let c = HttpClient::new(cfg).unwrap();
        let started = Instant::now();
        for _ in 0..3 {
            c.get(&url, &[]).await.unwrap();
        }
        // The 1/s default would need >= 2s for three requests.
        assert!(started.elapsed() < Duration::from_millis(1500));
    }

    #[test]
    fn is_success_covers_2xx_only() {
        let r = |status| HttpResponse {
            status,
            headers: HeaderMap::new(),
            body: String::new(),
        };
        assert!(r(200).is_success());
        assert!(r(204).is_success());
        assert!(!r(199).is_success());
        assert!(!r(301).is_success());
        assert!(!r(404).is_success());
        assert!(!r(503).is_success());
    }

    #[tokio::test]
    async fn get_returns_body_headers_and_sends_query_and_user_agent() {
        let (url, req_rx) = serve_once("200 OK", "hello").await;
        let resp = client()
            .get(&url, &[("symbol", "BRK-B"), ("range", "1y")])
            .await
            .unwrap();
        assert_eq!(resp.status, 200);
        assert!(resp.is_success());
        assert_eq!(resp.body, "hello");
        assert_eq!(resp.headers.get("x-test").unwrap(), "yes");

        let head = req_rx.await.unwrap();
        assert!(
            head.starts_with("GET /v8/chart?symbol=BRK-B&range=1y HTTP/1.1"),
            "{head}"
        );
        assert!(
            head.to_ascii_lowercase().contains(&format!(
                "user-agent: {}",
                DEFAULT_USER_AGENT.to_ascii_lowercase()
            )),
            "{head}"
        );
    }

    #[tokio::test]
    async fn http_error_status_is_a_response_not_an_error() {
        let (url, _rx) = serve_once("404 Not Found", "{\"error\":\"no such symbol\"}").await;
        let resp = client().get(&url, &[]).await.unwrap();
        assert_eq!(resp.status, 404);
        assert!(!resp.is_success());
        assert_eq!(resp.body, "{\"error\":\"no such symbol\"}");
    }

    #[tokio::test]
    async fn connection_refused_is_a_retryable_network_error() {
        // Bind then drop to get a local port that is almost certainly closed.
        let port = {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            l.local_addr().unwrap().port()
        };
        let err = client()
            .get(&format!("http://127.0.0.1:{port}/"), &[])
            .await
            .unwrap_err();
        assert_eq!(err.kind(), "network");
        assert!(err.retryable());
    }

    #[tokio::test]
    async fn timeout_is_a_network_error() {
        // Accepts but never answers, so only the client timeout can end the request.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
            drop(sock);
        });
        let c = HttpClient::new(HttpConfig {
            timeout: Duration::from_millis(200),
            max_retries: 0,
            ..fast_config()
        })
        .unwrap();
        let err = c.get(&format!("http://{addr}/"), &[]).await.unwrap_err();
        assert_eq!(err.kind(), "network");
        assert!(err.message().contains("timed out"), "{err}");
        server.abort();
    }
}
