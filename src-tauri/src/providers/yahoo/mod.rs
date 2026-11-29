//! Yahoo Finance, via the unofficial v8 chart endpoint. No key, no SLA: it serves both quotes
//! (from the chart `meta`) and bars, and needs no cookie/crumb, unlike `v7/quote` or
//! `v10/quoteSummary` (see docs/RESEARCH.md).

pub mod chart;

use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};

use crate::error::{HbtError, HbtResult};
use crate::model::{Capability, Envelope, Interval, Provenance, RangeKey, Span};
use crate::net::{HttpClient, HttpConfig, HttpResponse};
use crate::providers::Provider;
use crate::request::{DataRequest, DataResponse};

pub use chart::{ChartData, parse_chart};

const ID: &str = "yahoo";
const CAPABILITIES: [Capability; 2] = [Capability::Quote, Capability::Bars];

/// Quotes come from the chart `meta`, fetched over one day so `previousClose` is the prior
/// session's close. 5m rather than 1m: the meta is identical and the body is ~5x smaller; the
/// first 5m bar's open is the session open just as the first 1m bar's is.
const QUOTE_RANGE: RangeKey = RangeKey::D1;
const QUOTE_INTERVAL: Interval = Interval::M5;

pub struct YahooProvider {
    http: HttpClient,
    base_url: String,
}

impl YahooProvider {
    pub const DEFAULT_BASE_URL: &'static str = "https://query1.finance.yahoo.com";

    /// `base_url` is configurable so tests can point the provider at a local server.
    pub fn new(http: HttpClient, base_url: impl Into<String>) -> Self {
        let base_url = base_url.into().trim_end_matches('/').to_string();
        Self { http, base_url }
    }

    /// The config the app should build its Yahoo `HttpClient` with. Our own descriptive UA:
    /// docs/RESEARCH.md expected a browser UA to be needed, but the recorder's probe got
    /// HTTP 200 with the default HBT UA, and identifying ourselves honestly is preferable to
    /// impersonating a browser. If Yahoo starts answering it with 429s, change it here only.
    pub fn http_config() -> HttpConfig {
        HttpConfig::default()
    }

    pub fn chart_url(&self, symbol: &str) -> String {
        format!(
            "{}/v8/finance/chart/{}",
            self.base_url,
            encode_path_segment(symbol)
        )
    }

    async fn fetch_chart(
        &self,
        symbol: &str,
        interval: Interval,
        params: &[(&'static str, String)],
    ) -> HbtResult<ChartData> {
        let query: Vec<(&str, &str)> = params.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let resp = self.http.get(&self.chart_url(symbol), &query).await?;
        interpret_response(&resp, symbol, interval)
    }
}

#[async_trait]
impl Provider for YahooProvider {
    fn id(&self) -> &'static str {
        ID
    }

    fn name(&self) -> &'static str {
        "Yahoo Finance (unofficial)"
    }

    fn capabilities(&self) -> &[Capability] {
        &CAPABILITIES
    }

    async fn fetch(&self, req: &DataRequest) -> HbtResult<DataResponse> {
        // Validating again is cheap and keeps this provider safe to call directly.
        let req = req.clone().validate()?;
        let (interval, params) = chart_query(&req, Utc::now())?;
        let data = self.fetch_chart(req.symbol(), interval, &params).await?;
        Ok(match req {
            // chart_query above already rejected it.
            DataRequest::Quotes { .. } => {
                return Err(HbtError::InvalidRequest(
                    "yahoo answers one symbol per request".into(),
                ));
            }
            DataRequest::Quote { .. } => DataResponse::Quote(Envelope::new(
                data.quote,
                Provenance::fetched_now(ID, data.as_of, data.delay),
            )),
            DataRequest::Bars { interval, .. } => {
                let as_of = bars_as_of(data.series.bars.last().map(|b| b.ts), interval, data.as_of);
                DataResponse::Bars(Envelope::new(
                    data.series,
                    Provenance::fetched_now(ID, as_of, data.delay),
                ))
            }
        })
    }
}

/// Turns an HTTP response into chart data or the most specific error. Yahoo puts its reason in
/// `chart.error` even on 4xx, so the body is parsed first and the status is the fallback.
fn interpret_response(
    resp: &HttpResponse,
    symbol: &str,
    interval: Interval,
) -> HbtResult<ChartData> {
    // Defensive only: HttpClient turns 429s into `RateLimited` itself, so this is unreachable
    // through `fetch` today. Don't rely on it.
    if resp.status == 429 {
        let retry_after_secs = resp
            .headers
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse().ok());
        return Err(HbtError::RateLimited {
            message: format!("yahoo rate limited the request for {symbol}"),
            retry_after_secs,
        });
    }
    match parse_chart(&resp.body, symbol, interval) {
        Ok(data) if resp.is_success() => Ok(data),
        Ok(_) => Err(HbtError::Provider(format!(
            "yahoo returned HTTP {} for {symbol}",
            resp.status
        ))),
        Err(HbtError::Parse(detail)) if !resp.is_success() => Err(HbtError::Provider(format!(
            "yahoo returned HTTP {} for {symbol}: {}",
            resp.status,
            snippet(&resp.body, &detail)
        ))),
        Err(e) => Err(e),
    }
}

/// Nominal length of one bar. Week and month are not fixed (holidays, 28-31 day months), so
/// they use their longest span. `bars_as_of` only uses this to test whether
/// `regularMarketTime` falls inside a bar, and as the end of an intraday bar.
fn nominal_bar_secs(interval: Interval) -> i64 {
    match interval {
        Interval::M1 => 60,
        Interval::M5 => 5 * 60,
        Interval::M15 => 15 * 60,
        Interval::M30 => 30 * 60,
        Interval::H1 => 60 * 60,
        Interval::D1 => 86_400,
        Interval::W1 => 7 * 86_400,
        Interval::Mo1 => 31 * 86_400,
    }
}

/// When a bar series is "as of". Bar timestamps are OPEN times, but the newest bar's close is
/// the price at its end, or at `regularMarketTime` if the bar is still forming (a 1d bar
/// mid-session opened at 09:30 but closes at the live price).
///
/// - `regularMarketTime` inside the newest bar: that time (forming bar, or the latest bar
///   after the close).
/// - Otherwise (a historical window): intraday bars use their nominal end, which is the real
///   end for all but a session's last bar. Daily and wider bars use their open, because a
///   nominal 24h/7d/31d end lands after the real session close (a Friday daily bar would be
///   dated Saturday). Provenance may understate freshness, never overstate it.
fn bars_as_of(
    last_bar_ts: Option<i64>,
    interval: Interval,
    market_time: Option<DateTime<Utc>>,
) -> Option<DateTime<Utc>> {
    let open = last_bar_ts?;
    let end = open.saturating_add(nominal_bar_secs(interval));
    let ts = match market_time.map(|mt| mt.timestamp()) {
        Some(mt) if mt < end => mt.max(open),
        _ if nominal_bar_secs(interval) < 86_400 => end,
        _ => open,
    };
    DateTime::<Utc>::from_timestamp(ts, 0)
}

/// A short, char-safe excerpt of an unparseable error body, or the parse detail if empty.
fn snippet(body: &str, fallback: &str) -> String {
    const MAX: usize = 200;
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return fallback.to_string();
    }
    let mut s: String = trimmed.chars().take(MAX).collect();
    if trimmed.chars().count() > MAX {
        s.push('…');
    }
    s
}

/// Yahoo's spelling of our interval. Yahoo also accepts "1h", but "60m" is its canonical form
/// and what its own site sends.
pub fn yahoo_interval(interval: Interval) -> &'static str {
    match interval {
        Interval::M1 => "1m",
        Interval::M5 => "5m",
        Interval::M15 => "15m",
        Interval::M30 => "30m",
        Interval::H1 => "60m",
        Interval::D1 => "1d",
        Interval::W1 => "1wk",
        Interval::Mo1 => "1mo",
    }
}

/// How far back Yahoo keeps bars of each interval, and the widest single request it allows.
/// Yahoo publishes no docs; these are the limits its own error messages state (as relied on by
/// yfinance and yahoo-finance2). Rejecting here gives a clear message instead of Yahoo's 422.
fn limits(interval: Interval) -> (Option<Duration>, Option<Duration>) {
    match interval {
        Interval::M1 => (Some(Duration::days(30)), Some(Duration::days(7))),
        Interval::M5 | Interval::M15 | Interval::M30 => (Some(Duration::days(60)), None),
        Interval::H1 => (Some(Duration::days(730)), None),
        Interval::D1 | Interval::W1 | Interval::Mo1 => (None, None),
    }
}

/// Named ranges Yahoo serves for each interval. Conservative at the edges (e.g. no `ytd` for
/// 5m, since it passes 60 days from March on; no `2y` for 1h, which sits right on 730 days)
/// so a request we accept is one Yahoo answers.
fn range_supported(interval: Interval, range: RangeKey) -> bool {
    use RangeKey::*;
    match interval {
        Interval::M1 => matches!(range, D1 | D5),
        Interval::M5 | Interval::M15 | Interval::M30 => matches!(range, D1 | D5 | Mo1),
        Interval::H1 => matches!(range, D1 | D5 | Mo1 | Mo3 | Mo6 | Ytd | Y1),
        Interval::D1 | Interval::W1 | Interval::Mo1 => true,
    }
}

/// The interval and query parameters for a (validated) request. `now` is injected so the
/// look-back checks are testable.
pub fn chart_query(
    req: &DataRequest,
    now: DateTime<Utc>,
) -> HbtResult<(Interval, Vec<(&'static str, String)>)> {
    match req {
        DataRequest::Quotes { .. } => Err(HbtError::InvalidRequest(
            "yahoo answers one symbol per request; DataService splits quotes batches".into(),
        )),
        DataRequest::Quote { .. } => Ok((
            QUOTE_INTERVAL,
            vec![
                ("range", QUOTE_RANGE.as_str().to_string()),
                ("interval", yahoo_interval(QUOTE_INTERVAL).to_string()),
            ],
        )),
        DataRequest::Bars { interval, span, .. } => {
            let interval = *interval;
            let mut params = match span {
                Span::Range { range } => {
                    if !range_supported(interval, *range) {
                        return Err(HbtError::InvalidRequest(format!(
                            "yahoo does not serve {interval} bars over range {range}; \
                             use a shorter range or a wider interval"
                        )));
                    }
                    vec![("range", range.as_str().to_string())]
                }
                Span::Between { start, end } => {
                    check_between(interval, *start, *end, now)?;
                    vec![
                        ("period1", start.timestamp().to_string()),
                        ("period2", end.timestamp().to_string()),
                    ]
                }
            };
            params.push(("interval", yahoo_interval(interval).to_string()));
            Ok((interval, params))
        }
    }
}

fn check_between(
    interval: Interval,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    now: DateTime<Utc>,
) -> HbtResult<()> {
    let (lookback, max_window) = limits(interval);
    if let Some(lookback) = lookback
        && start < now - lookback
    {
        return Err(HbtError::InvalidRequest(format!(
            "yahoo only keeps {interval} bars for the last {} days; start {start} is too early",
            lookback.num_days()
        )));
    }
    if let Some(max) = max_window
        && end - start > max
    {
        return Err(HbtError::InvalidRequest(format!(
            "yahoo serves at most {} days of {interval} bars per request",
            max.num_days()
        )));
    }
    Ok(())
}

/// Percent-encodes everything but RFC 3986 unreserved characters, so symbols like "^GSPC" or
/// "EURUSD=X" stay one path segment and can't inject path or query syntax.
pub fn encode_path_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::{HeaderMap, HeaderValue};

    fn now() -> DateTime<Utc> {
        "2026-11-29T12:00:00Z".parse().unwrap()
    }

    fn bars(interval: Interval, span: Span) -> DataRequest {
        DataRequest::Bars {
            symbol: "AAPL".into(),
            interval,
            span,
        }
    }

    fn range(r: RangeKey) -> Span {
        Span::Range { range: r }
    }

    fn between(start: &str, end: &str) -> Span {
        Span::Between {
            start: start.parse().unwrap(),
            end: end.parse().unwrap(),
        }
    }

    fn params(req: &DataRequest) -> Vec<(&'static str, String)> {
        chart_query(req, now()).unwrap().1
    }

    fn provider() -> YahooProvider {
        YahooProvider::new(
            HttpClient::new(YahooProvider::http_config()).unwrap(),
            "https://example.test/",
        )
    }

    #[test]
    fn interval_mapping() {
        let got: Vec<&str> = Interval::ALL.into_iter().map(yahoo_interval).collect();
        assert_eq!(got, ["1m", "5m", "15m", "30m", "60m", "1d", "1wk", "1mo"]);
    }

    #[test]
    fn quote_query_is_one_day_of_5m() {
        let req = DataRequest::Quote {
            symbol: "AAPL".into(),
        };
        let (interval, p) = chart_query(&req, now()).unwrap();
        assert_eq!(interval, Interval::M5);
        assert_eq!(
            p,
            [("range", "1d".to_string()), ("interval", "5m".to_string())]
        );
    }

    #[test]
    fn range_query() {
        assert_eq!(
            params(&bars(Interval::D1, range(RangeKey::Y1))),
            [("range", "1y".to_string()), ("interval", "1d".to_string())]
        );
        assert_eq!(
            params(&bars(Interval::H1, range(RangeKey::Mo1))),
            [
                ("range", "1mo".to_string()),
                ("interval", "60m".to_string())
            ]
        );
    }

    #[test]
    fn between_query_uses_unix_seconds() {
        let req = bars(
            Interval::D1,
            between("2025-01-02T00:00:00Z", "2025-02-01T00:00:00Z"),
        );
        assert_eq!(
            params(&req),
            [
                ("period1", "1735776000".to_string()),
                ("period2", "1738368000".to_string()),
                ("interval", "1d".to_string())
            ]
        );
    }

    #[test]
    fn unsupported_ranges_are_rejected() {
        for (interval, r) in [
            (Interval::M1, RangeKey::Mo1),
            (Interval::M5, RangeKey::Mo3),
            (Interval::M30, RangeKey::Max),
            (Interval::H1, RangeKey::Y2),
            (Interval::H1, RangeKey::Max),
        ] {
            let err = chart_query(&bars(interval, range(r)), now()).unwrap_err();
            assert_eq!(err.kind(), "invalid_request", "{interval} {r}");
            assert!(err.message().contains(interval.as_str()), "{err}");
        }
        for (interval, r) in [
            (Interval::M1, RangeKey::D5),
            (Interval::M15, RangeKey::Mo1),
            (Interval::H1, RangeKey::Y1),
            (Interval::D1, RangeKey::Max),
            (Interval::Mo1, RangeKey::Max),
        ] {
            assert!(chart_query(&bars(interval, range(r)), now()).is_ok());
        }
    }

    #[test]
    fn between_respects_lookback_and_window() {
        // 1m: within 30 days and at most 7 days wide.
        let ok = bars(
            Interval::M1,
            between("2026-11-20T00:00:00Z", "2026-11-27T00:00:00Z"),
        );
        assert!(chart_query(&ok, now()).is_ok());
        let too_wide = bars(
            Interval::M1,
            between("2026-11-10T00:00:00Z", "2026-11-27T00:00:00Z"),
        );
        let err = chart_query(&too_wide, now()).unwrap_err();
        assert!(err.message().contains("7 days"), "{err}");
        let too_old = bars(
            Interval::M1,
            between("2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z"),
        );
        let err = chart_query(&too_old, now()).unwrap_err();
        assert!(err.message().contains("30 days"), "{err}");

        // 5m: within 60 days, any width.
        let old_5m = bars(
            Interval::M5,
            between("2026-09-01T00:00:00Z", "2026-09-02T00:00:00Z"),
        );
        assert_eq!(
            chart_query(&old_5m, now()).unwrap_err().kind(),
            "invalid_request"
        );

        // Daily: anything.
        let ancient = bars(
            Interval::D1,
            between("1990-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
        );
        assert!(chart_query(&ancient, now()).is_ok());
    }

    #[test]
    fn symbols_are_encoded_as_one_path_segment() {
        assert_eq!(encode_path_segment("AAPL"), "AAPL");
        assert_eq!(encode_path_segment("BRK-B"), "BRK-B");
        assert_eq!(encode_path_segment("BTC-USD"), "BTC-USD");
        assert_eq!(encode_path_segment("^GSPC"), "%5EGSPC");
        assert_eq!(encode_path_segment("EURUSD=X"), "EURUSD%3DX");
        assert_eq!(encode_path_segment("A/../B?x"), "A%2F..%2FB%3Fx");
        assert_eq!(encode_path_segment("É"), "%C3%89");
    }

    #[test]
    fn chart_url_trims_base_slash() {
        assert_eq!(
            provider().chart_url("^GSPC"),
            "https://example.test/v8/finance/chart/%5EGSPC"
        );
    }

    #[test]
    fn identity_and_capabilities() {
        let p = provider();
        assert_eq!(p.id(), "yahoo");
        assert_eq!(p.name(), "Yahoo Finance (unofficial)");
        assert_eq!(p.capabilities(), [Capability::Quote, Capability::Bars]);
        assert_eq!(p.required_key(), None);
        assert_eq!(
            YahooProvider::DEFAULT_BASE_URL,
            "https://query1.finance.yahoo.com"
        );
        assert_eq!(YahooProvider::http_config(), HttpConfig::default());
    }

    #[tokio::test]
    async fn fetch_rejects_invalid_requests_before_any_network() {
        let p = provider();
        let err = p
            .fetch(&DataRequest::Quote { symbol: " ".into() })
            .await
            .unwrap_err();
        assert_eq!(err.kind(), "invalid_request");
        let err = p
            .fetch(&bars(Interval::M1, range(RangeKey::Y1)))
            .await
            .unwrap_err();
        assert_eq!(err.kind(), "invalid_request");
    }

    fn response(status: u16, body: &str) -> HttpResponse {
        HttpResponse {
            status,
            headers: HeaderMap::new(),
            body: body.to_string(),
        }
    }

    #[test]
    fn status_429_is_rate_limited_with_retry_after() {
        let mut resp = response(429, "Too Many Requests\r\n");
        resp.headers
            .insert(reqwest::header::RETRY_AFTER, HeaderValue::from_static("30"));
        let err = interpret_response(&resp, "AAPL", Interval::D1).unwrap_err();
        assert_eq!(
            err,
            HbtError::RateLimited {
                message: "yahoo rate limited the request for AAPL".into(),
                retry_after_secs: Some(30)
            }
        );
    }

    #[test]
    fn non_json_error_status_is_a_provider_error_with_status() {
        let err = interpret_response(&response(503, "<html>down</html>"), "AAPL", Interval::D1)
            .unwrap_err();
        assert_eq!(err.kind(), "provider");
        assert!(err.message().contains("503"), "{err}");
        assert!(err.message().contains("<html>down</html>"), "{err}");
    }

    #[test]
    fn non_json_success_is_a_parse_error() {
        let err = interpret_response(&response(200, "<html>"), "AAPL", Interval::D1).unwrap_err();
        assert_eq!(err.kind(), "parse");
    }

    fn ts(s: &str) -> i64 {
        s.parse::<DateTime<Utc>>().unwrap().timestamp()
    }

    #[test]
    fn bars_as_of_forming_bar_is_capped_by_market_time() {
        // Mid-session daily bar: opened 14:30Z, live price at 18:00Z.
        let mt = "2026-11-27T18:00:00Z".parse().unwrap();
        let got = bars_as_of(Some(ts("2026-11-27T14:30:00Z")), Interval::D1, Some(mt));
        assert_eq!(got, Some(mt));
    }

    #[test]
    fn bars_as_of_historical_window_never_overstates_freshness() {
        let mt = "2026-11-27T21:00:00Z".parse().unwrap();
        // Friday daily/weekly/monthly bars: a nominal end would land on Saturday or later,
        // after the real close, so the open is used.
        let fri_open = ts("2025-01-31T14:30:00Z");
        for interval in [Interval::D1, Interval::W1, Interval::Mo1] {
            let got = bars_as_of(Some(fri_open), interval, Some(mt));
            assert_eq!(
                got,
                DateTime::<Utc>::from_timestamp(fri_open, 0),
                "{interval}"
            );
        }
        // Intraday bars end at open + interval.
        let got = bars_as_of(Some(ts("2025-01-31T15:00:00Z")), Interval::M5, Some(mt));
        assert_eq!(got, "2025-01-31T15:05:00Z".parse().ok());
    }

    #[test]
    fn bars_as_of_latest_daily_bar_after_close_is_market_time() {
        // Fetched on Saturday: the Friday bar's close is the 21:00Z closing price.
        let mt = "2026-11-27T21:00:00Z".parse().unwrap();
        let got = bars_as_of(Some(ts("2026-11-27T14:30:00Z")), Interval::D1, Some(mt));
        assert_eq!(got, Some(mt));
    }

    #[test]
    fn bars_as_of_never_precedes_bar_open_and_handles_missing_inputs() {
        // A market time older than the bar's open (stale meta) falls back to the open.
        let open = ts("2026-11-27T14:30:00Z");
        let stale = "2026-11-26T21:00:00Z".parse().unwrap();
        assert_eq!(
            bars_as_of(Some(open), Interval::M5, Some(stale)),
            DateTime::<Utc>::from_timestamp(open, 0)
        );
        assert_eq!(
            bars_as_of(Some(open), Interval::M5, None),
            DateTime::<Utc>::from_timestamp(open + 300, 0)
        );
        assert_eq!(bars_as_of(None, Interval::D1, Some(stale)), None);
    }

    #[test]
    fn snippet_truncates_on_char_boundaries() {
        let long = "é".repeat(300);
        let s = snippet(&long, "x");
        assert_eq!(s.chars().count(), 201);
        assert!(s.ends_with('…'));
        assert_eq!(snippet("   ", "fallback"), "fallback");
    }
}
