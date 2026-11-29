//! The one entry point for data: validates a `DataRequest`, answers from the local store when it
//! holds a fresh copy, otherwise picks providers from the registry and falls through between
//! them, writing successes back to the store. Tauri commands (and, from M4, the local API) call
//! only this.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::Poll;

use chrono::{DateTime, Utc};

use crate::error::{HbtError, HbtResult};
use crate::model::{Capability, CapabilityStatus, Envelope, QuoteBatch, QuoteItem};
use crate::net::HttpClient;
use crate::providers::yahoo::YahooProvider;
use crate::providers::{KeyPresence, ProviderRegistry};
use crate::request::{DataRequest, DataResponse};
use crate::store::Store;

/// Yahoo is the only keyless source, so it sits at a fixed middle priority: keyed, documented
/// providers added later can go above it and still have it as the fallback.
pub const YAHOO_PRIORITY: i32 = 100;

/// Most symbols of one `Quotes` batch fetched at the same time.
const BATCH_CONCURRENCY: usize = 3;

pub struct DataService {
    registry: ProviderRegistry,
    keys: Arc<dyn KeyPresence>,
    store: Option<Arc<Store>>,
}

impl DataService {
    /// A service without a local store: every query goes to the providers.
    pub fn new(registry: ProviderRegistry, keys: Arc<dyn KeyPresence>) -> Self {
        Self {
            registry,
            keys,
            store: None,
        }
    }

    /// A service that serves fresh copies from `store` and writes provider answers back to it.
    pub fn with_store(
        registry: ProviderRegistry,
        keys: Arc<dyn KeyPresence>,
        store: Arc<Store>,
    ) -> Self {
        Self {
            registry,
            keys,
            store: Some(store),
        }
    }

    pub fn store(&self) -> Option<&Arc<Store>> {
        self.store.as_ref()
    }

    /// Validates `req`, returns the store's copy if it is within its TTL (`cache_hit` true),
    /// otherwise tries each usable provider in priority order and stores the answer.
    ///
    /// Store failures never fail the query: the store is an optimization over the providers, so
    /// a read error counts as a miss and a write error still returns the fresh response. Both are
    /// logged to stderr so a broken store is visible rather than silently slow.
    ///
    /// Fall-through policy: a provider error moves on to the next provider when another source
    /// could plausibly succeed: transient failures (`retryable()`: network, rate limited,
    /// upstream 5xx), `Parse`, since one source changing its payload says nothing about the
    /// others, and `NotFound`, since sources cover different symbols (a keyed provider may lack
    /// `^GSPC` that Yahoo has). Providers report a symbol they don't cover as `NotFound`.
    /// Every other error is returned at once: `InvalidRequest` describes the request itself,
    /// and `Internal` (or a key problem) is a bug or setup issue that retrying elsewhere would
    /// only hide. When every provider fails with `NotFound`, the first one's error is returned
    /// (the preferred source's answer). Otherwise, when every provider fails, the last error
    /// wins, because it comes from the final fallback the user would otherwise have been
    /// served by.
    pub async fn query(&self, req: DataRequest) -> HbtResult<DataResponse> {
        self.query_at(req, Utc::now()).await
    }

    /// `query` with the clock as a parameter, so tests can step past a TTL.
    pub(crate) async fn query_at(
        &self,
        req: DataRequest,
        now: DateTime<Utc>,
    ) -> HbtResult<DataResponse> {
        match req.validate()? {
            DataRequest::Quotes { symbols } => self.query_quotes(symbols, now).await,
            single => self.query_one(&single, now).await,
        }
    }

    /// One validated single-symbol request: store, then providers, then write-back.
    async fn query_one(&self, req: &DataRequest, now: DateTime<Utc>) -> HbtResult<DataResponse> {
        if let Some(hit) = self.read_store(req, now).await {
            return Ok(hit);
        }
        let resp = self.fetch_from_providers(req).await?;
        self.write_store(req, &resp).await;
        Ok(resp)
    }

    /// A batch is one `Quote` query per (already de-duplicated) symbol, with at most
    /// `BATCH_CONCURRENCY` in flight. Starting all of them at once would saturate the host's
    /// rate limiter for tens of seconds (it is not FIFO), starving any single request from
    /// another panel; with a small window those get limiter capacity between batch fetches.
    /// A failing
    /// symbol becomes that item's error, never the batch's. Only when every symbol failed is
    /// the first item's error returned as the call's error: it is then the same answer a single
    /// `Quote` would give (e.g. `network` when offline), and there is no data to summarize.
    async fn query_quotes(
        &self,
        symbols: Vec<String>,
        now: DateTime<Utc>,
    ) -> HbtResult<DataResponse> {
        let window = Arc::new(tokio::sync::Semaphore::new(BATCH_CONCURRENCY));
        let futures: Vec<BoxFuture<'_, HbtResult<DataResponse>>> = symbols
            .iter()
            .map(|symbol| {
                let req = DataRequest::Quote {
                    symbol: symbol.clone(),
                };
                let window = Arc::clone(&window);
                Box::pin(async move {
                    // The semaphore is never closed, so acquire cannot fail.
                    let _slot = window.acquire().await.map_err(|e| {
                        HbtError::Internal(format!("batch window closed unexpectedly: {e}"))
                    })?;
                    self.query_one(&req, now).await
                }) as BoxFuture<'_, _>
            })
            .collect();
        let results = join_all(futures).await;

        let mut items = Vec::with_capacity(symbols.len());
        let mut first_err = None;
        for (symbol, result) in symbols.into_iter().zip(results) {
            items.push(match result {
                Ok(DataResponse::Quote(env)) => QuoteItem::ok(symbol, env.data, env.provenance),
                Ok(other) => {
                    let err = HbtError::Internal(format!(
                        "a quote request for {symbol} was answered with {} data",
                        other.capability().as_str()
                    ));
                    first_err.get_or_insert_with(|| err.clone());
                    QuoteItem::failed(symbol, &err)
                }
                Err(err) => {
                    first_err.get_or_insert_with(|| err.clone());
                    QuoteItem::failed(symbol, &err)
                }
            });
        }
        let batch = QuoteBatch { items };
        match batch.summary_provenance() {
            Some(provenance) => Ok(DataResponse::Quotes(Envelope::new(batch, provenance))),
            None => Err(first_err
                .unwrap_or_else(|| HbtError::Internal("quotes batch produced no items".into()))),
        }
    }

    /// The store's fresh copy of `req`, or `None` on a miss, without a store, or on any store
    /// failure (logged; see `query_at`).
    async fn read_store(&self, req: &DataRequest, now: DateTime<Utc>) -> Option<DataResponse> {
        let store = Arc::clone(self.store.as_ref()?);
        let key_req = req.clone();
        match tokio::task::spawn_blocking(move || store.get_fresh(&key_req, now)).await {
            Ok(Ok(hit)) => hit,
            Ok(Err(err)) => {
                eprintln!("hbt store: read failed for {req:?}, fetching instead: {err}");
                None
            }
            Err(join_err) => {
                eprintln!("hbt store: read task failed for {req:?}, fetching instead: {join_err}");
                None
            }
        }
    }

    /// Stores a provider answer; failures are logged, not returned (see `query_at`).
    async fn write_store(&self, req: &DataRequest, resp: &DataResponse) {
        let Some(store) = self.store.as_ref().map(Arc::clone) else {
            return;
        };
        let (key_req, resp) = (req.clone(), resp.clone());
        match tokio::task::spawn_blocking(move || store.put(&resp, &key_req)).await {
            Ok(Ok(())) => {}
            Ok(Err(err)) => eprintln!("hbt store: write failed for {req:?}, not cached: {err}"),
            Err(join_err) => {
                eprintln!("hbt store: write task failed for {req:?}, not cached: {join_err}")
            }
        }
    }

    async fn fetch_from_providers(&self, req: &DataRequest) -> HbtResult<DataResponse> {
        let cap = req.capability();
        let providers = self.registry.resolve(cap, self.keys.as_ref());
        if providers.is_empty() {
            return Err(self.unavailable(cap));
        }

        let mut first_not_found = None;
        let mut last_err = None;
        let mut only_not_found = true;
        for provider in providers {
            match provider.fetch(req).await {
                Ok(resp) if resp.capability() == cap => return Ok(resp),
                Ok(resp) => {
                    return Err(HbtError::Internal(format!(
                        "provider {:?} answered a {} request with {} data",
                        provider.id(),
                        cap.as_str(),
                        resp.capability().as_str()
                    )));
                }
                Err(err @ HbtError::NotFound(_)) => {
                    if first_not_found.is_none() {
                        first_not_found = Some(err.clone());
                    }
                    last_err = Some(err);
                }
                Err(err) if falls_through(&err) => {
                    only_not_found = false;
                    last_err = Some(err);
                }
                Err(err) => return Err(err),
            }
        }
        // Every attempt was not_found: the highest-priority source's answer is the one the
        // user would have got with that source alone.
        if only_not_found && let Some(first) = first_not_found {
            return Err(first);
        }
        Err(last_err.unwrap_or_else(|| {
            HbtError::Internal(format!("no provider attempt recorded for {}", cap.as_str()))
        }))
    }

    pub fn capabilities(&self) -> Vec<CapabilityStatus> {
        self.registry.status(self.keys.as_ref())
    }

    /// Why nothing can serve `cap`: no provider offers it at all, or every one that does is
    /// waiting on an API key (named, so the UI can say which key to add).
    fn unavailable(&self, cap: Capability) -> HbtError {
        let status = self
            .capabilities()
            .into_iter()
            .find(|s| s.capability == cap);
        let mut missing: Vec<String> = status
            .map(|s| {
                s.providers
                    .into_iter()
                    .filter_map(|p| p.needs_key)
                    .collect()
            })
            .unwrap_or_default();
        if missing.is_empty() {
            return HbtError::NoProvider(format!("no provider for {}", cap.as_str()));
        }
        missing.sort();
        missing.dedup();
        HbtError::MissingKey(format!(
            "{} needs an API key: {}",
            cap.as_str(),
            missing.join(", ")
        ))
    }
}

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Polls every future on the current task until all finish, returning outputs in input order.
/// Hand-rolled because `futures` is not a dependency; at most `MAX_BATCH_SYMBOLS` futures, so
/// re-polling all of them on each wake is cheap.
async fn join_all<T>(futures: Vec<BoxFuture<'_, T>>) -> Vec<T> {
    let mut pending: Vec<Option<BoxFuture<'_, T>>> = futures.into_iter().map(Some).collect();
    let mut done: Vec<Option<T>> = pending.iter().map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut all_done = true;
        for (slot, out) in pending.iter_mut().zip(done.iter_mut()) {
            if let Some(fut) = slot {
                match fut.as_mut().poll(cx) {
                    Poll::Ready(value) => {
                        *out = Some(value);
                        *slot = None;
                    }
                    Poll::Pending => all_done = false,
                }
            }
        }
        if all_done {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;
    done.into_iter().flatten().collect()
}

fn falls_through(err: &HbtError) -> bool {
    err.retryable() || matches!(err, HbtError::Parse(_))
}

/// The service the app runs with: Yahoo for quotes and bars, provider key gating from `keys`
/// (the keychain store in the app), and the local store when the app could open one.
pub fn build_default_service(
    store: Option<Arc<Store>>,
    keys: Arc<dyn KeyPresence>,
) -> HbtResult<DataService> {
    let http = HttpClient::new(YahooProvider::http_config())?;
    let yahoo = YahooProvider::new(http, YahooProvider::DEFAULT_BASE_URL);
    let mut registry = ProviderRegistry::new();
    registry.register(Arc::new(yahoo), YAHOO_PRIORITY)?;
    Ok(match store {
        Some(store) => DataService::with_store(registry, keys, store),
        None => DataService::new(registry, keys),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{BarSeries, Delay, Envelope, Interval, Provenance, Quote, RangeKey, Span};
    use crate::providers::{NoKeys, Provider};
    use crate::store::ttl_for;
    use async_trait::async_trait;
    use std::sync::Mutex;

    #[derive(Clone)]
    enum Behavior {
        Answer,
        Fail(HbtError),
        /// Fails only for this symbol, answers the rest.
        FailFor(&'static str, HbtError),
        WrongKind,
        /// Holds every symbol except `SOLO` until the gate is given permits.
        Gated(Arc<Gate>),
    }

    struct Gate {
        release: tokio::sync::Semaphore,
        inflight: std::sync::atomic::AtomicUsize,
        peak: std::sync::atomic::AtomicUsize,
    }

    impl Gate {
        fn closed() -> Self {
            Self {
                release: tokio::sync::Semaphore::new(0),
                inflight: Default::default(),
                peak: Default::default(),
            }
        }
    }

    /// Test-only provider with a scripted outcome. It appends its id to a shared log on every
    /// call, so tests can assert both which providers ran and in what order.
    struct Scripted {
        id: &'static str,
        caps: Vec<Capability>,
        key: Option<&'static str>,
        behavior: Behavior,
        calls: Arc<Mutex<Vec<&'static str>>>,
    }

    #[async_trait]
    impl Provider for Scripted {
        fn id(&self) -> &'static str {
            self.id
        }
        fn name(&self) -> &'static str {
            "Scripted"
        }
        fn capabilities(&self) -> &[Capability] {
            &self.caps
        }
        fn required_key(&self) -> Option<&'static str> {
            self.key
        }
        async fn fetch(&self, req: &DataRequest) -> HbtResult<DataResponse> {
            self.calls.lock().unwrap().push(self.id);
            match &self.behavior {
                Behavior::Answer => Ok(response(req.capability(), req.symbol(), self.id)),
                Behavior::Fail(err) => Err(err.clone()),
                Behavior::FailFor(symbol, err) if req.symbol() == *symbol => Err(err.clone()),
                Behavior::FailFor(..) => Ok(response(req.capability(), req.symbol(), self.id)),
                Behavior::Gated(gate) => {
                    use std::sync::atomic::Ordering::SeqCst;
                    if req.symbol() != "SOLO" {
                        let now = gate.inflight.fetch_add(1, SeqCst) + 1;
                        gate.peak.fetch_max(now, SeqCst);
                        let permit = gate.release.acquire().await.unwrap();
                        permit.forget();
                        gate.inflight.fetch_sub(1, SeqCst);
                    }
                    Ok(response(req.capability(), req.symbol(), self.id))
                }
                Behavior::WrongKind => {
                    let other = match req.capability() {
                        Capability::Quote => Capability::Bars,
                        Capability::Bars => Capability::Quote,
                    };
                    Ok(response(other, req.symbol(), self.id))
                }
            }
        }
    }

    fn response(cap: Capability, symbol: &str, source: &str) -> DataResponse {
        let provenance = Provenance::fetched_now(source, None, Delay::Delayed { minutes: None });
        match cap {
            Capability::Quote => DataResponse::Quote(Envelope::new(
                Quote {
                    symbol: symbol.into(),
                    name: None,
                    price: 1.0,
                    prev_close: None,
                    change: None,
                    change_pct: None,
                    open: None,
                    day_high: None,
                    day_low: None,
                    volume: None,
                    currency: None,
                    exchange: None,
                    market_time: None,
                },
                provenance,
            )),
            Capability::Bars => DataResponse::Bars(Envelope::new(
                BarSeries {
                    symbol: symbol.into(),
                    interval: Interval::D1,
                    bars: vec![],
                },
                provenance,
            )),
        }
    }

    /// Registry under construction plus the call log its providers share. Every scripted
    /// provider offers both quotes and bars.
    struct Harness {
        registry: ProviderRegistry,
        calls: Arc<Mutex<Vec<&'static str>>>,
    }

    impl Harness {
        fn new() -> Self {
            Self {
                registry: ProviderRegistry::new(),
                calls: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn with(
            mut self,
            id: &'static str,
            priority: i32,
            key: Option<&'static str>,
            behavior: Behavior,
        ) -> Self {
            let provider = Scripted {
                id,
                caps: Capability::ALL.to_vec(),
                key,
                behavior,
                calls: Arc::clone(&self.calls),
            };
            self.registry
                .register(Arc::new(provider), priority)
                .unwrap();
            self
        }

        fn service(self) -> (DataService, Arc<Mutex<Vec<&'static str>>>) {
            (
                DataService::new(self.registry, Arc::new(NoKeys)),
                self.calls,
            )
        }

        fn service_with_store(self) -> (DataService, Arc<Store>, Arc<Mutex<Vec<&'static str>>>) {
            let store = Arc::new(Store::open_in_memory().unwrap());
            (
                DataService::with_store(self.registry, Arc::new(NoKeys), Arc::clone(&store)),
                store,
                self.calls,
            )
        }
    }

    fn quote(symbol: &str) -> DataRequest {
        DataRequest::Quote {
            symbol: symbol.into(),
        }
    }

    fn calls(log: &Arc<Mutex<Vec<&'static str>>>) -> Vec<&'static str> {
        log.lock().unwrap().clone()
    }

    #[tokio::test]
    async fn highest_priority_provider_answers() {
        let (svc, log) = Harness::new()
            .with("low", 1, None, Behavior::Answer)
            .with("high", 10, None, Behavior::Answer)
            .service();
        let resp = svc.query(quote(" aapl ")).await.unwrap();
        assert_eq!(resp.provenance().source, "high");
        assert_eq!(calls(&log), ["high"]);
        match resp {
            DataResponse::Quote(e) => assert_eq!(e.data.symbol, "AAPL", "symbol is normalized"),
            other => panic!("expected a quote, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn retryable_error_falls_through_to_next_provider() {
        for err in [
            HbtError::Network("down".into()),
            HbtError::RateLimited {
                message: "slow".into(),
                retry_after_secs: None,
            },
            HbtError::Provider("502".into()),
            HbtError::Parse("bad json".into()),
        ] {
            let (svc, log) = Harness::new()
                .with("first", 10, None, Behavior::Fail(err.clone()))
                .with("second", 0, None, Behavior::Answer)
                .service();
            let resp = svc.query(quote("AAPL")).await.unwrap();
            assert_eq!(resp.provenance().source, "second", "{err}");
            assert_eq!(calls(&log), ["first", "second"], "{err}");
        }
    }

    #[tokio::test]
    async fn not_found_falls_through_to_next_provider() {
        let (svc, log) = Harness::new()
            .with(
                "keyed",
                10,
                None,
                Behavior::Fail(HbtError::NotFound("keyed does not cover ^GSPC".into())),
            )
            .with("fallback", 0, None, Behavior::Answer)
            .service();
        let resp = svc.query(quote("^GSPC")).await.unwrap();
        assert_eq!(resp.provenance().source, "fallback");
        assert_eq!(calls(&log), ["keyed", "fallback"]);
    }

    #[tokio::test]
    async fn all_not_found_returns_the_first_providers_error() {
        let first = HbtError::NotFound("first: no such symbol ZZZZ".into());
        let (svc, log) = Harness::new()
            .with("first", 10, None, Behavior::Fail(first.clone()))
            .with(
                "second",
                5,
                None,
                Behavior::Fail(HbtError::NotFound("second: unsupported".into())),
            )
            .with(
                "third",
                0,
                None,
                Behavior::Fail(HbtError::NotFound("third: unknown".into())),
            )
            .service();
        assert_eq!(svc.query(quote("ZZZZ")).await.unwrap_err(), first);
        assert_eq!(calls(&log), ["first", "second", "third"]);
    }

    #[tokio::test]
    async fn mixed_not_found_and_transient_failures_return_the_last_error() {
        let network = HbtError::Network("second is down".into());
        let (svc, log) = Harness::new()
            .with(
                "first",
                10,
                None,
                Behavior::Fail(HbtError::NotFound("ZZZZ".into())),
            )
            .with("second", 0, None, Behavior::Fail(network.clone()))
            .service();
        assert_eq!(svc.query(quote("ZZZZ")).await.unwrap_err(), network);
        assert_eq!(calls(&log), ["first", "second"]);

        // And the other way round: the last error still wins, as before not_found fell through.
        let not_found = HbtError::NotFound("second: ZZZZ".into());
        let (svc, _) = Harness::new()
            .with(
                "first",
                10,
                None,
                Behavior::Fail(HbtError::Network("first is down".into())),
            )
            .with("second", 0, None, Behavior::Fail(not_found.clone()))
            .service();
        assert_eq!(svc.query(quote("ZZZZ")).await.unwrap_err(), not_found);
    }

    #[tokio::test]
    async fn non_fallthrough_error_after_not_found_stops() {
        let (svc, log) = Harness::new()
            .with(
                "first",
                10,
                None,
                Behavior::Fail(HbtError::NotFound("ZZZZ".into())),
            )
            .with(
                "second",
                5,
                None,
                Behavior::Fail(HbtError::Internal("bug".into())),
            )
            .with("third", 0, None, Behavior::Answer)
            .service();
        assert_eq!(
            svc.query(quote("AAPL")).await.unwrap_err().kind(),
            "internal"
        );
        assert_eq!(calls(&log), ["first", "second"]);
    }

    #[tokio::test]
    async fn non_retryable_error_returns_without_trying_next() {
        for err in [
            HbtError::InvalidRequest("range".into()),
            HbtError::Internal("bug".into()),
        ] {
            let (svc, log) = Harness::new()
                .with("first", 10, None, Behavior::Fail(err.clone()))
                .with("second", 0, None, Behavior::Answer)
                .service();
            assert_eq!(svc.query(quote("AAPL")).await.unwrap_err(), err);
            assert_eq!(calls(&log), ["first"], "{err}");
        }
    }

    #[tokio::test]
    async fn all_failing_returns_last_error() {
        let last = HbtError::Provider("second is down".into());
        let (svc, log) = Harness::new()
            .with(
                "first",
                10,
                None,
                Behavior::Fail(HbtError::Network("first is down".into())),
            )
            .with("second", 0, None, Behavior::Fail(last.clone()))
            .service();
        assert_eq!(svc.query(quote("AAPL")).await.unwrap_err(), last);
        assert_eq!(calls(&log), ["first", "second"]);
    }

    #[tokio::test]
    async fn no_providers_is_no_provider() {
        let (svc, _) = Harness::new().service();
        let err = svc.query(quote("AAPL")).await.unwrap_err();
        assert_eq!(err, HbtError::NoProvider("no provider for quote".into()));
    }

    #[tokio::test]
    async fn only_key_gated_providers_is_missing_key_naming_the_key() {
        let (svc, log) = Harness::new()
            .with("keyed", 10, Some("finnhub"), Behavior::Answer)
            .service();
        let err = svc.query(quote("AAPL")).await.unwrap_err();
        assert_eq!(err.kind(), "missing_key");
        assert!(err.message().contains("finnhub"), "{err}");
        assert!(calls(&log).is_empty());
    }

    #[tokio::test]
    async fn key_gated_provider_is_skipped_when_a_free_one_exists() {
        let (svc, log) = Harness::new()
            .with("keyed", 10, Some("finnhub"), Behavior::Answer)
            .with("free", 0, None, Behavior::Answer)
            .service();
        let resp = svc.query(quote("AAPL")).await.unwrap();
        assert_eq!(resp.provenance().source, "free");
        assert_eq!(calls(&log), ["free"]);
    }

    #[tokio::test]
    async fn invalid_request_is_rejected_before_any_provider() {
        let (svc, log) = Harness::new()
            .with("only", 0, None, Behavior::Answer)
            .service();
        let err = svc.query(quote("   ")).await.unwrap_err();
        assert_eq!(err.kind(), "invalid_request");

        let t: chrono::DateTime<chrono::Utc> = "2026-01-01T00:00:00Z".parse().unwrap();
        let backwards = DataRequest::Bars {
            symbol: "AAPL".into(),
            interval: Interval::D1,
            span: Span::Between { start: t, end: t },
        };
        assert_eq!(
            svc.query(backwards).await.unwrap_err().kind(),
            "invalid_request"
        );
        assert!(calls(&log).is_empty());
    }

    #[tokio::test]
    async fn wrong_response_kind_is_internal_and_stops() {
        let (svc, log) = Harness::new()
            .with("confused", 10, None, Behavior::WrongKind)
            .with("fine", 0, None, Behavior::Answer)
            .service();
        let err = svc.query(quote("AAPL")).await.unwrap_err();
        assert_eq!(err.kind(), "internal");
        assert!(err.message().contains("confused"), "{err}");
        assert_eq!(calls(&log), ["confused"]);
    }

    #[tokio::test]
    async fn bars_request_reaches_provider() {
        let (svc, _) = Harness::new()
            .with("only", 0, None, Behavior::Answer)
            .service();
        let req = DataRequest::Bars {
            symbol: "spy".into(),
            interval: Interval::D1,
            span: Span::Range {
                range: RangeKey::Mo1,
            },
        };
        let resp = svc.query(req).await.unwrap();
        assert_eq!(resp.capability(), Capability::Bars);
    }

    #[tokio::test]
    async fn repeat_query_is_served_from_the_store() {
        let (svc, store, log) = Harness::new()
            .with("only", 0, None, Behavior::Answer)
            .service_with_store();
        let first = svc.query(quote("aapl")).await.unwrap();
        assert!(!first.provenance().cache_hit);

        // Different raw spelling, same validated request: the store key uses the normalized one.
        let second = svc.query(quote(" AAPL")).await.unwrap();
        assert!(second.provenance().cache_hit);
        assert_eq!(second.provenance().source, "only");
        assert_eq!(
            second.provenance().fetched_at,
            first.provenance().fetched_at
        );
        assert_eq!(calls(&log), ["only"], "provider called once");
        assert!(store.get_any(&quote("AAPL")).unwrap().is_some());
    }

    #[tokio::test]
    async fn stale_store_entry_is_refetched() {
        let (svc, _store, log) = Harness::new()
            .with("only", 0, None, Behavior::Answer)
            .service_with_store();
        let req = quote("AAPL");
        let fetched = svc.query_at(req.clone(), Utc::now()).await.unwrap();
        let fetched_at = fetched.provenance().fetched_at;

        let within = fetched_at + ttl_for(&req) - chrono::Duration::seconds(1);
        assert!(
            svc.query_at(req.clone(), within)
                .await
                .unwrap()
                .provenance()
                .cache_hit
        );
        assert_eq!(calls(&log), ["only"]);

        let past = fetched_at + ttl_for(&req) + chrono::Duration::seconds(1);
        let refetched = svc.query_at(req, past).await.unwrap();
        assert!(!refetched.provenance().cache_hit);
        assert_eq!(calls(&log), ["only", "only"]);
    }

    #[tokio::test]
    async fn provider_error_is_not_cached() {
        let (svc, store, log) = Harness::new()
            .with(
                "down",
                0,
                None,
                Behavior::Fail(HbtError::Network("down".into())),
            )
            .service_with_store();
        for _ in 0..2 {
            assert_eq!(
                svc.query(quote("AAPL")).await.unwrap_err().kind(),
                "network"
            );
        }
        assert_eq!(
            calls(&log),
            ["down", "down"],
            "each query retries the provider"
        );
        assert!(store.get_any(&quote("AAPL")).unwrap().is_none());
    }

    #[tokio::test]
    async fn different_symbol_is_a_store_miss() {
        let (svc, _store, log) = Harness::new()
            .with("only", 0, None, Behavior::Answer)
            .service_with_store();
        svc.query(quote("AAPL")).await.unwrap();
        let other = svc.query(quote("MSFT")).await.unwrap();
        assert!(!other.provenance().cache_hit);
        assert_eq!(calls(&log), ["only", "only"]);
    }

    #[tokio::test]
    async fn bars_are_cached_too() {
        let (svc, _store, log) = Harness::new()
            .with("only", 0, None, Behavior::Answer)
            .service_with_store();
        let req = DataRequest::Bars {
            symbol: "SPY".into(),
            interval: Interval::D1,
            span: Span::Range {
                range: RangeKey::Mo6,
            },
        };
        svc.query(req.clone()).await.unwrap();
        let again = svc.query(req).await.unwrap();
        assert!(again.provenance().cache_hit);
        assert_eq!(again.capability(), Capability::Bars);
        assert_eq!(calls(&log), ["only"]);
    }

    fn quotes(symbols: &[&str]) -> DataRequest {
        DataRequest::Quotes {
            symbols: symbols.iter().map(|s| s.to_string()).collect(),
        }
    }

    fn batch(resp: DataResponse) -> crate::model::QuoteBatch {
        match resp {
            DataResponse::Quotes(e) => e.data,
            other => panic!("expected a quotes batch, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn quotes_batch_answers_every_symbol_in_request_order() {
        let (svc, log) = Harness::new()
            .with("only", 0, None, Behavior::Answer)
            .service();
        let resp = svc.query(quotes(&["msft", "AAPL", "spy"])).await.unwrap();
        assert_eq!(resp.provenance().source, "only");
        let items = batch(resp).items;
        let symbols: Vec<_> = items.iter().map(|i| i.symbol.as_str()).collect();
        assert_eq!(symbols, ["MSFT", "AAPL", "SPY"]);
        for item in &items {
            assert!(item.error.is_none());
            assert_eq!(item.quote.as_ref().unwrap().symbol, item.symbol);
            assert_eq!(item.provenance.as_ref().unwrap().source, "only");
        }
        assert_eq!(calls(&log).len(), 3);
    }

    #[tokio::test]
    async fn large_batch_leaves_room_for_a_single_quote() {
        use std::sync::atomic::Ordering::SeqCst;
        use std::time::Duration;

        let gate = Arc::new(Gate::closed());
        let (svc, log) = Harness::new()
            .with("only", 0, None, Behavior::Gated(Arc::clone(&gate)))
            .service();
        let svc = Arc::new(svc);
        let symbols: Vec<String> = (0..20).map(|i| format!("S{i}")).collect();
        let batch_task = tokio::spawn({
            let svc = Arc::clone(&svc);
            async move { svc.query(DataRequest::Quotes { symbols }).await }
        });

        // Let the batch fill its window, then give it time to overshoot if it were going to.
        while gate.inflight.load(SeqCst) < BATCH_CONCURRENCY {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(gate.inflight.load(SeqCst), BATCH_CONCURRENCY);

        // A single quote is not held up by the stalled batch.
        let solo = tokio::time::timeout(Duration::from_secs(5), svc.query(quote("SOLO")))
            .await
            .expect("single quote waited for the batch")
            .unwrap();
        assert_eq!(solo.capability(), Capability::Quote);
        assert!(!batch_task.is_finished());

        gate.release.add_permits(20);
        let resp = tokio::time::timeout(Duration::from_secs(5), batch_task)
            .await
            .expect("batch did not finish")
            .unwrap()
            .unwrap();
        assert_eq!(batch(resp).items.len(), 20);
        assert_eq!(gate.peak.load(SeqCst), BATCH_CONCURRENCY);
        assert_eq!(calls(&log).len(), 21);
    }

    #[tokio::test]
    async fn quotes_batch_dedupes_symbols() {
        let (svc, log) = Harness::new()
            .with("only", 0, None, Behavior::Answer)
            .service();
        let resp = svc
            .query(quotes(&["aapl", "AAPL", " Aapl "]))
            .await
            .unwrap();
        assert_eq!(batch(resp).items.len(), 1);
        assert_eq!(calls(&log), ["only"]);
    }

    #[tokio::test]
    async fn one_failing_symbol_does_not_fail_the_batch() {
        let (svc, _) = Harness::new()
            .with(
                "only",
                0,
                None,
                Behavior::FailFor("ZZZZ", HbtError::NotFound("no such symbol ZZZZ".into())),
            )
            .service();
        let items = batch(svc.query(quotes(&["AAPL", "ZZZZ", "MSFT"])).await.unwrap()).items;
        let symbols: Vec<_> = items.iter().map(|i| i.symbol.as_str()).collect();
        assert_eq!(symbols, ["AAPL", "ZZZZ", "MSFT"]);
        assert!(items[0].quote.is_some() && items[2].quote.is_some());
        let bad = &items[1];
        assert!(bad.quote.is_none() && bad.provenance.is_none());
        assert_eq!(bad.error.as_ref().unwrap().kind, "not_found");
    }

    #[tokio::test]
    async fn quotes_batch_where_everything_fails_returns_the_error() {
        let (svc, _) = Harness::new()
            .with(
                "down",
                0,
                None,
                Behavior::Fail(HbtError::Network("offline".into())),
            )
            .service();
        let err = svc.query(quotes(&["AAPL", "MSFT"])).await.unwrap_err();
        assert_eq!(err.kind(), "network");
    }

    #[tokio::test]
    async fn quotes_batch_validates_before_any_provider() {
        let (svc, log) = Harness::new()
            .with("only", 0, None, Behavior::Answer)
            .service();
        assert_eq!(
            svc.query(quotes(&[])).await.unwrap_err().kind(),
            "invalid_request"
        );
        assert_eq!(
            svc.query(quotes(&["AAPL", "A B"]))
                .await
                .unwrap_err()
                .kind(),
            "invalid_request"
        );
        assert!(calls(&log).is_empty());
    }

    #[tokio::test]
    async fn quotes_batch_uses_and_fills_the_per_symbol_cache() {
        let (svc, store, log) = Harness::new()
            .with("only", 0, None, Behavior::Answer)
            .service_with_store();
        svc.query(quote("AAPL")).await.unwrap();
        let resp = svc.query(quotes(&["AAPL", "MSFT"])).await.unwrap();
        let items = batch(resp).items;
        assert!(items[0].provenance.as_ref().unwrap().cache_hit);
        assert!(!items[1].provenance.as_ref().unwrap().cache_hit);
        assert_eq!(
            calls(&log),
            ["only", "only"],
            "AAPL fetched once, MSFT once"
        );
        assert!(store.get_any(&quote("MSFT")).unwrap().is_some());
    }

    #[test]
    fn store_accessor_reflects_construction() {
        let (plain, _) = Harness::new().service();
        assert!(plain.store().is_none());
        let (stored, store, _) = Harness::new().service_with_store();
        assert!(Arc::ptr_eq(stored.store().unwrap(), &store));
    }

    #[test]
    fn capabilities_reports_registry_status() {
        let (svc, _) = Harness::new()
            .with("keyed", 10, Some("polygon"), Behavior::Answer)
            .service();
        let status = svc.capabilities();
        assert_eq!(status.len(), 2);
        assert!(status.iter().all(|s| !s.available));
    }

    #[test]
    fn default_service_registers_yahoo_for_quote_and_bars() {
        let svc = build_default_service(None, Arc::new(NoKeys)).unwrap();
        let status = svc.capabilities();
        let caps: Vec<Capability> = status.iter().map(|s| s.capability).collect();
        assert_eq!(caps, [Capability::Quote, Capability::Bars]);
        for s in &status {
            assert!(s.available, "{:?}", s.capability);
            let ids: Vec<&str> = s.providers.iter().map(|p| p.id.as_str()).collect();
            assert_eq!(ids, ["yahoo"]);
        }
    }

    /// Hits Yahoo over the network: `cargo test -- --ignored live_service_quote_aapl`.
    #[tokio::test]
    #[ignore = "network: calls the live Yahoo endpoint"]
    async fn live_service_quote_aapl() {
        let svc = build_default_service(None, Arc::new(NoKeys)).unwrap();
        let resp = svc.query(quote("aapl")).await.unwrap();
        assert_eq!(resp.provenance().source, "yahoo");
        match resp {
            DataResponse::Quote(e) => {
                assert_eq!(e.data.symbol, "AAPL");
                assert!(e.data.price > 0.0);
            }
            other => panic!("expected a quote, got {other:?}"),
        }
    }
}
