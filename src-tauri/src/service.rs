//! The one entry point for data: validates a `DataRequest`, picks providers from the registry and
//! falls through between them. Tauri commands (and, from M4, the local API) call only this.

use std::sync::Arc;

use crate::error::{HbtError, HbtResult};
use crate::model::{Capability, CapabilityStatus};
use crate::net::HttpClient;
use crate::providers::yahoo::YahooProvider;
use crate::providers::{KeyPresence, NoKeys, ProviderRegistry};
use crate::request::{DataRequest, DataResponse};

/// Yahoo is the only keyless source, so it sits at a fixed middle priority: keyed, documented
/// providers added later can go above it and still have it as the fallback.
pub const YAHOO_PRIORITY: i32 = 100;

pub struct DataService {
    registry: ProviderRegistry,
    keys: Arc<dyn KeyPresence>,
}

impl DataService {
    pub fn new(registry: ProviderRegistry, keys: Arc<dyn KeyPresence>) -> Self {
        Self { registry, keys }
    }

    /// Validates `req`, then tries each usable provider in priority order.
    ///
    /// Fall-through policy: a provider error moves on to the next provider when another source
    /// could plausibly succeed: transient failures (`retryable()`: network, rate limited,
    /// upstream 5xx) and `Parse`, since one source changing its payload says nothing about the
    /// others. Every other error is returned at once: `NotFound` and `InvalidRequest` describe
    /// the request itself, and `Internal` (or a key problem) is a bug or setup issue that
    /// retrying elsewhere would only hide. When every provider fails, the last error wins,
    /// because it comes from the final fallback the user would otherwise have been served by.
    pub async fn query(&self, req: DataRequest) -> HbtResult<DataResponse> {
        let req = req.validate()?;
        let cap = req.capability();
        let providers = self.registry.resolve(cap, self.keys.as_ref());
        if providers.is_empty() {
            return Err(self.unavailable(cap));
        }

        // M2: check the cache, then the local store, here before touching any provider, and
        // write successful responses back after the loop.
        let mut last_err = None;
        for provider in providers {
            match provider.fetch(&req).await {
                Ok(resp) if resp.capability() == cap => return Ok(resp),
                Ok(resp) => {
                    return Err(HbtError::Internal(format!(
                        "provider {:?} answered a {} request with {} data",
                        provider.id(),
                        cap.as_str(),
                        resp.capability().as_str()
                    )));
                }
                Err(err) if falls_through(&err) => last_err = Some(err),
                Err(err) => return Err(err),
            }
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

fn falls_through(err: &HbtError) -> bool {
    err.retryable() || matches!(err, HbtError::Parse(_))
}

/// The service the app runs with: Yahoo for quotes and bars, and no keys until the keychain
/// store lands (M3).
pub fn build_default_service() -> HbtResult<DataService> {
    let http = HttpClient::new(YahooProvider::http_config())?;
    let yahoo = YahooProvider::new(http, YahooProvider::DEFAULT_BASE_URL);
    let mut registry = ProviderRegistry::new();
    registry.register(Arc::new(yahoo), YAHOO_PRIORITY)?;
    Ok(DataService::new(registry, Arc::new(NoKeys)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{BarSeries, Delay, Envelope, Interval, Provenance, Quote, RangeKey, Span};
    use crate::providers::Provider;
    use async_trait::async_trait;
    use std::sync::Mutex;

    #[derive(Clone)]
    enum Behavior {
        Answer,
        Fail(HbtError),
        WrongKind,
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
    async fn non_retryable_error_returns_without_trying_next() {
        for err in [
            HbtError::NotFound("ZZZZ".into()),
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
        let svc = build_default_service().unwrap();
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
        let svc = build_default_service().unwrap();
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
