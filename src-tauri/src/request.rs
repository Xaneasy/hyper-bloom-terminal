//! The query surface: one `DataRequest` in, one `DataResponse` out, over Tauri IPC and
//! (from M4) the local API. Shapes are fixed by docs/CONTRACTS.md.

use serde::{Deserialize, Serialize};

use crate::error::{HbtError, HbtResult};
use crate::model::{
    BarSeries, Capability, Envelope, Interval, Provenance, Quote, QuoteBatch, Span,
};

/// Longest symbol accepted; generous for things like "EURUSD=X" or option symbols, but bounded
/// so junk input never reaches a provider URL.
pub const MAX_SYMBOL_LEN: usize = 32;

/// Most entries a `quotes` request may list (before de-duplication), so one call can't queue
/// an unbounded number of upstream fetches.
pub const MAX_BATCH_SYMBOLS: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DataRequest {
    Quote {
        symbol: String,
    },
    Bars {
        symbol: String,
        interval: Interval,
        span: Span,
    },
    /// Several quotes at once. Never sent to providers: `DataService` answers it by running
    /// one `Quote` request per symbol (see `DataService::query`).
    Quotes {
        symbols: Vec<String>,
    },
}

impl DataRequest {
    pub fn capability(&self) -> Capability {
        match self {
            DataRequest::Quote { .. } | DataRequest::Quotes { .. } => Capability::Quote,
            DataRequest::Bars { .. } => Capability::Bars,
        }
    }

    /// Every symbol the request names, in order. After `validate` each is trimmed and
    /// uppercase, and a `Quotes` list has no duplicates.
    pub fn symbols(&self) -> &[String] {
        match self {
            DataRequest::Quote { symbol } | DataRequest::Bars { symbol, .. } => {
                std::slice::from_ref(symbol)
            }
            DataRequest::Quotes { symbols } => symbols,
        }
    }

    /// The symbol of a single-symbol request, as stored (normalized after `validate`). For a
    /// `Quotes` batch it is the first symbol, or `""` for an empty (unvalidated) one; code
    /// that handles batches should use `symbols`.
    pub fn symbol(&self) -> &str {
        self.symbols().first().map_or("", String::as_str)
    }

    /// Checks the request and returns it with symbols normalized (trimmed, uppercase), so
    /// providers and the cache all see one spelling per instrument. A `Quotes` list must have
    /// 1..=`MAX_BATCH_SYMBOLS` entries, every one valid (one bad entry rejects the whole
    /// request), and is de-duplicated after normalizing, keeping first occurrences in order.
    pub fn validate(mut self) -> HbtResult<Self> {
        match &mut self {
            DataRequest::Quote { symbol } => *symbol = normalize_symbol(symbol)?,
            DataRequest::Bars { symbol, span, .. } => {
                *symbol = normalize_symbol(symbol)?;
                if let Span::Between { start, end } = span
                    && start >= end
                {
                    return Err(HbtError::InvalidRequest(format!(
                        "span start ({start}) must be before end ({end})"
                    )));
                }
            }
            DataRequest::Quotes { symbols } => *symbols = normalize_batch(symbols)?,
        }
        Ok(self)
    }
}

fn normalize_batch(raw: &[String]) -> HbtResult<Vec<String>> {
    if raw.is_empty() {
        return Err(HbtError::InvalidRequest(
            "quotes needs at least one symbol".into(),
        ));
    }
    if raw.len() > MAX_BATCH_SYMBOLS {
        return Err(HbtError::InvalidRequest(format!(
            "quotes takes at most {MAX_BATCH_SYMBOLS} symbols, got {}",
            raw.len()
        )));
    }
    let mut out: Vec<String> = Vec::with_capacity(raw.len());
    for (i, sym) in raw.iter().enumerate() {
        let normalized = normalize_symbol(sym)
            .map_err(|err| HbtError::InvalidRequest(format!("symbols[{i}]: {}", err.message())))?;
        // Linear scan: at most 50 short strings, and it keeps the first spelling's position.
        if !out.contains(&normalized) {
            out.push(normalized);
        }
    }
    Ok(out)
}

fn normalize_symbol(raw: &str) -> HbtResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(HbtError::InvalidRequest("symbol is empty".into()));
    }
    if trimmed.chars().count() > MAX_SYMBOL_LEN {
        return Err(HbtError::InvalidRequest(format!(
            "symbol is longer than {MAX_SYMBOL_LEN} characters"
        )));
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(HbtError::InvalidRequest(format!(
            "symbol contains whitespace or control characters: {trimmed:?}"
        )));
    }
    Ok(trimmed.to_uppercase())
}

/// Internally tagged, so the envelope's `data` and `provenance` sit next to `kind`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DataResponse {
    Quote(Envelope<Quote>),
    Bars(Envelope<BarSeries>),
    /// Each item carries its own provenance; the envelope's is the summary from
    /// `QuoteBatch::summary_provenance`.
    Quotes(Envelope<QuoteBatch>),
}

impl DataResponse {
    pub fn capability(&self) -> Capability {
        match self {
            DataResponse::Quote(_) | DataResponse::Quotes(_) => Capability::Quote,
            DataResponse::Bars(_) => Capability::Bars,
        }
    }

    pub fn provenance(&self) -> &Provenance {
        match self {
            DataResponse::Quote(e) => &e.provenance,
            DataResponse::Bars(e) => &e.provenance,
            DataResponse::Quotes(e) => &e.provenance,
        }
    }

    pub fn provenance_mut(&mut self) -> &mut Provenance {
        match self {
            DataResponse::Quote(e) => &mut e.provenance,
            DataResponse::Bars(e) => &mut e.provenance,
            DataResponse::Quotes(e) => &mut e.provenance,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Bar, Delay, RangeKey};
    use serde_json::json;

    fn provenance() -> Provenance {
        Provenance {
            source: "yahoo".into(),
            fetched_at: "2026-01-02T15:04:05Z".parse().unwrap(),
            as_of: Some("2026-01-02T15:00:00Z".parse().unwrap()),
            delay: Delay::Delayed { minutes: None },
            cache_hit: false,
        }
    }

    fn provenance_json() -> serde_json::Value {
        json!({
            "source": "yahoo",
            "fetched_at": "2026-01-02T15:04:05Z",
            "as_of": "2026-01-02T15:00:00Z",
            "delay": {"kind": "delayed", "minutes": null},
            "cache_hit": false
        })
    }

    fn bars_req(symbol: &str, span: Span) -> DataRequest {
        DataRequest::Bars {
            symbol: symbol.into(),
            interval: Interval::D1,
            span,
        }
    }

    #[test]
    fn quote_request_shape() {
        let req = DataRequest::Quote {
            symbol: "AAPL".into(),
        };
        let v = serde_json::to_value(&req).unwrap();
        assert_eq!(v, json!({"kind": "quote", "symbol": "AAPL"}));
        assert_eq!(serde_json::from_value::<DataRequest>(v).unwrap(), req);
    }

    #[test]
    fn bars_request_shape() {
        let req = bars_req(
            "AAPL",
            Span::Range {
                range: RangeKey::Y1,
            },
        );
        let v = serde_json::to_value(&req).unwrap();
        assert_eq!(
            v,
            json!({
                "kind": "bars",
                "symbol": "AAPL",
                "interval": "1d",
                "span": {"kind": "range", "range": "1y"}
            })
        );
        assert_eq!(serde_json::from_value::<DataRequest>(v).unwrap(), req);
    }

    #[test]
    fn request_from_frontend_json() {
        let req: DataRequest = serde_json::from_value(json!({
            "kind": "bars", "symbol": "spy", "interval": "5m",
            "span": {"kind": "between", "start": "2026-01-01T00:00:00Z", "end": "2026-01-02T00:00:00Z"}
        }))
        .unwrap();
        assert_eq!(req.capability(), Capability::Bars);
        assert_eq!(req.symbol(), "spy");
    }

    #[test]
    fn unknown_request_kind_is_rejected() {
        assert!(
            serde_json::from_value::<DataRequest>(json!({"kind": "news", "symbol": "AAPL"}))
                .is_err()
        );
    }

    #[test]
    fn quote_response_shape_is_flat() {
        let resp = DataResponse::Quote(Envelope::new(
            Quote {
                symbol: "AAPL".into(),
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
            provenance(),
        ));
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(
            v,
            json!({
                "kind": "quote",
                "data": {
                    "symbol": "AAPL", "name": null, "price": 1.0, "prev_close": null,
                    "change": null, "change_pct": null, "open": null, "day_high": null,
                    "day_low": null, "volume": null, "currency": null, "exchange": null,
                    "market_time": null
                },
                "provenance": provenance_json()
            })
        );
        assert_eq!(serde_json::from_value::<DataResponse>(v).unwrap(), resp);
    }

    #[test]
    fn bars_response_shape_is_flat() {
        let resp = DataResponse::Bars(Envelope::new(
            BarSeries {
                symbol: "AAPL".into(),
                interval: Interval::H1,
                bars: vec![Bar {
                    ts: 100,
                    open: 1.0,
                    high: 1.0,
                    low: 1.0,
                    close: 1.0,
                    volume: Some(5.0),
                    adj_close: None,
                }],
            },
            provenance(),
        ));
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(
            v,
            json!({
                "kind": "bars",
                "data": {
                    "symbol": "AAPL",
                    "interval": "1h",
                    "bars": [{"ts": 100, "open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0,
                              "volume": 5.0, "adj_close": null}]
                },
                "provenance": provenance_json()
            })
        );
        assert_eq!(resp.capability(), Capability::Bars);
        assert_eq!(resp.provenance().source, "yahoo");
        assert_eq!(serde_json::from_value::<DataResponse>(v).unwrap(), resp);
    }

    #[test]
    fn provenance_mut_updates_in_place() {
        let mut resp = DataResponse::Bars(Envelope::new(
            BarSeries {
                symbol: "X".into(),
                interval: Interval::D1,
                bars: vec![],
            },
            provenance(),
        ));
        resp.provenance_mut().cache_hit = true;
        assert!(resp.provenance().cache_hit);
    }

    #[test]
    fn validate_trims_and_uppercases() {
        let req = DataRequest::Quote {
            symbol: "  brk-b ".into(),
        }
        .validate()
        .unwrap();
        assert_eq!(req.symbol(), "BRK-B");

        let req = bars_req(
            "eurusd=x",
            Span::Range {
                range: RangeKey::D5,
            },
        )
        .validate()
        .unwrap();
        assert_eq!(req.symbol(), "EURUSD=X");
    }

    #[test]
    fn validate_rejects_empty_symbol() {
        let err = DataRequest::Quote {
            symbol: "   ".into(),
        }
        .validate()
        .unwrap_err();
        assert_eq!(err.kind(), "invalid_request");
        assert!(!err.retryable());
    }

    #[test]
    fn validate_enforces_max_length() {
        let ok = "A".repeat(MAX_SYMBOL_LEN);
        assert!(DataRequest::Quote { symbol: ok }.validate().is_ok());
        let too_long = "A".repeat(MAX_SYMBOL_LEN + 1);
        assert!(DataRequest::Quote { symbol: too_long }.validate().is_err());
    }

    #[test]
    fn validate_rejects_inner_whitespace() {
        assert!(
            DataRequest::Quote {
                symbol: "AA PL".into()
            }
            .validate()
            .is_err()
        );
    }

    fn quotes_req(symbols: &[&str]) -> DataRequest {
        DataRequest::Quotes {
            symbols: symbols.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn quotes_request_shape() {
        let req = quotes_req(&["AAPL", "MSFT"]);
        let v = serde_json::to_value(&req).unwrap();
        assert_eq!(v, json!({"kind": "quotes", "symbols": ["AAPL", "MSFT"]}));
        assert_eq!(serde_json::from_value::<DataRequest>(v).unwrap(), req);
        assert_eq!(req.capability(), Capability::Quote);
        assert_eq!(req.symbols(), ["AAPL", "MSFT"]);
        assert_eq!(req.symbol(), "AAPL");
        assert_eq!(quotes_req(&[]).symbol(), "");
    }

    #[test]
    fn quotes_validate_normalizes_and_dedupes_in_order() {
        let req = quotes_req(&[" msft", "AAPL", "msft ", "aapl", "spy"])
            .validate()
            .unwrap();
        assert_eq!(req.symbols(), ["MSFT", "AAPL", "SPY"]);
    }

    #[test]
    fn quotes_validate_enforces_count_bounds() {
        let err = quotes_req(&[]).validate().unwrap_err();
        assert_eq!(err.kind(), "invalid_request");

        let max: Vec<String> = (0..MAX_BATCH_SYMBOLS).map(|i| format!("S{i}")).collect();
        let ok = DataRequest::Quotes { symbols: max }.validate().unwrap();
        assert_eq!(ok.symbols().len(), MAX_BATCH_SYMBOLS);

        // The cap counts entries as sent, duplicates included.
        let over = DataRequest::Quotes {
            symbols: vec!["AAPL".to_string(); MAX_BATCH_SYMBOLS + 1],
        };
        let err = over.validate().unwrap_err();
        assert_eq!(err.kind(), "invalid_request");
        assert!(err.message().contains("at most 50"), "{err}");
    }

    #[test]
    fn quotes_validate_rejects_the_whole_batch_for_one_bad_symbol() {
        let err = quotes_req(&["AAPL", "AA PL"]).validate().unwrap_err();
        assert_eq!(err.kind(), "invalid_request");
        assert!(err.message().starts_with("symbols[1]:"), "{err}");
    }

    #[test]
    fn quotes_response_shape_is_flat() {
        let resp = DataResponse::Quotes(Envelope::new(QuoteBatch { items: vec![] }, provenance()));
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(
            v,
            json!({"kind": "quotes", "data": {"items": []}, "provenance": provenance_json()})
        );
        assert_eq!(resp.capability(), Capability::Quote);
        assert_eq!(serde_json::from_value::<DataResponse>(v).unwrap(), resp);
    }

    #[test]
    fn validate_requires_start_before_end() {
        let t1 = "2026-01-01T00:00:00Z".parse().unwrap();
        let t2 = "2026-02-01T00:00:00Z".parse().unwrap();
        assert!(
            bars_req("AAPL", Span::Between { start: t1, end: t2 })
                .validate()
                .is_ok()
        );
        assert!(
            bars_req("AAPL", Span::Between { start: t2, end: t1 })
                .validate()
                .is_err()
        );
        assert!(
            bars_req("AAPL", Span::Between { start: t1, end: t1 })
                .validate()
                .is_err()
        );
    }
}
