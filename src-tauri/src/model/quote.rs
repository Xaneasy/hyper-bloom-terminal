use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::provenance::{Delay, Provenance};
use crate::error::HbtError;

/// A point-in-time quote. Only `symbol` and `price` are required because sources vary widely
/// in what they return; missing fields stay `None` rather than being guessed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Quote {
    pub symbol: String,
    pub name: Option<String>,
    pub price: f64,
    pub prev_close: Option<f64>,
    pub change: Option<f64>,
    /// Percent, e.g. 1.25 means +1.25%.
    pub change_pct: Option<f64>,
    pub open: Option<f64>,
    pub day_high: Option<f64>,
    pub day_low: Option<f64>,
    pub volume: Option<f64>,
    pub currency: Option<String>,
    pub exchange: Option<String>,
    pub market_time: Option<DateTime<Utc>>,
}

/// An error as it appears inside a batch item. Same wire shape as a rejected command's
/// `HbtError` (`{ kind, message, retryable }`), but a plain struct so batch responses can be
/// deserialized too (`HbtError` is serialize-only).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ItemError {
    pub kind: String,
    pub message: String,
    pub retryable: bool,
}

impl From<&HbtError> for ItemError {
    fn from(err: &HbtError) -> Self {
        Self {
            kind: err.kind().to_string(),
            message: err.message().to_string(),
            retryable: err.retryable(),
        }
    }
}

/// One symbol of a quotes batch: either `quote` + `provenance` (success) or `error`, never
/// both. `symbol` is the validated request symbol, so the UI can match rows to its list even
/// when the item failed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuoteItem {
    pub symbol: String,
    pub quote: Option<Quote>,
    pub provenance: Option<Provenance>,
    pub error: Option<ItemError>,
}

impl QuoteItem {
    pub fn ok(symbol: impl Into<String>, quote: Quote, provenance: Provenance) -> Self {
        Self {
            symbol: symbol.into(),
            quote: Some(quote),
            provenance: Some(provenance),
            error: None,
        }
    }

    pub fn failed(symbol: impl Into<String>, err: &HbtError) -> Self {
        Self {
            symbol: symbol.into(),
            quote: None,
            provenance: None,
            error: Some(err.into()),
        }
    }
}

/// Quotes for several symbols, one item per distinct requested symbol, in request order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuoteBatch {
    pub items: Vec<QuoteItem>,
}

impl QuoteBatch {
    /// The batch-level provenance (docs/CONTRACTS.md, "Quotes batch"), built from the items that
    /// succeeded so it never claims more freshness than its stalest member:
    /// - `source`: the items' source if they all share one, else `"mixed"`;
    /// - `fetched_at`: the oldest;
    /// - `as_of`: the oldest, or `None` if any item lacks one;
    /// - `delay`: the most delayed (see `delay_rank`);
    /// - `cache_hit`: true only if every item was served from the store.
    ///
    /// `None` when no item succeeded.
    pub fn summary_provenance(&self) -> Option<Provenance> {
        let mut provs = self.items.iter().filter_map(|i| i.provenance.as_ref());
        let first = provs.next()?;
        let mut out = first.clone();
        for p in provs {
            if p.source != out.source {
                out.source = MIXED_SOURCE.to_string();
            }
            out.fetched_at = out.fetched_at.min(p.fetched_at);
            out.as_of = match (out.as_of, p.as_of) {
                (Some(a), Some(b)) => Some(a.min(b)),
                _ => None,
            };
            if delay_rank(p.delay) > delay_rank(out.delay) {
                out.delay = p.delay;
            }
            out.cache_hit &= p.cache_hit;
        }
        Some(out)
    }
}

/// `source` of a batch whose items came from more than one provider.
pub const MIXED_SOURCE: &str = "mixed";

/// Orders delays from freshest to stalest: real time, delayed by known minutes (fewer first),
/// delayed by an unknown amount (could be any length, so it ranks above every known delay),
/// end of day.
fn delay_rank(delay: Delay) -> (u8, u32) {
    match delay {
        Delay::RealTime => (0, 0),
        Delay::Delayed { minutes: Some(m) } => (1, m),
        Delay::Delayed { minutes: None } => (2, 0),
        Delay::EndOfDay => (3, 0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn prov(source: &str, fetched_at: &str, as_of: Option<&str>, delay: Delay) -> Provenance {
        Provenance {
            source: source.into(),
            fetched_at: fetched_at.parse().unwrap(),
            as_of: as_of.map(|s| s.parse().unwrap()),
            delay,
            cache_hit: true,
        }
    }

    fn q(symbol: &str) -> Quote {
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
        }
    }

    #[test]
    fn batch_item_shapes_match_contract() {
        let batch = QuoteBatch {
            items: vec![
                QuoteItem::ok(
                    "AAPL",
                    q("AAPL"),
                    prov("yahoo", "2026-01-02T15:00:00Z", None, Delay::RealTime),
                ),
                QuoteItem::failed("ZZZZ", &HbtError::NotFound("no such symbol".into())),
            ],
        };
        let v = serde_json::to_value(&batch).unwrap();
        assert_eq!(v["items"][0]["symbol"], json!("AAPL"));
        assert_eq!(v["items"][0]["quote"]["symbol"], json!("AAPL"));
        assert_eq!(v["items"][0]["provenance"]["source"], json!("yahoo"));
        assert_eq!(v["items"][0]["error"], json!(null));
        assert_eq!(
            v["items"][1],
            json!({
                "symbol": "ZZZZ",
                "quote": null,
                "provenance": null,
                "error": {"kind": "not_found", "message": "no such symbol", "retryable": false}
            })
        );
        assert_eq!(serde_json::from_value::<QuoteBatch>(v).unwrap(), batch);
    }

    #[test]
    fn item_error_has_the_hbt_error_wire_shape() {
        let err = HbtError::RateLimited {
            message: "slow".into(),
            retry_after_secs: Some(3),
        };
        assert_eq!(
            serde_json::to_value(ItemError::from(&err)).unwrap(),
            serde_json::to_value(&err).unwrap()
        );
    }

    #[test]
    fn summary_of_uniform_items_keeps_source_and_takes_oldest_times() {
        let batch = QuoteBatch {
            items: vec![
                QuoteItem::ok(
                    "A",
                    q("A"),
                    prov(
                        "yahoo",
                        "2026-01-02T15:00:10Z",
                        Some("2026-01-02T14:59:00Z"),
                        Delay::Delayed { minutes: Some(15) },
                    ),
                ),
                QuoteItem::ok(
                    "B",
                    q("B"),
                    prov(
                        "yahoo",
                        "2026-01-02T15:00:00Z",
                        Some("2026-01-02T14:58:00Z"),
                        Delay::RealTime,
                    ),
                ),
            ],
        };
        let p = batch.summary_provenance().unwrap();
        assert_eq!(p.source, "yahoo");
        assert_eq!(
            p.fetched_at,
            "2026-01-02T15:00:00Z".parse::<DateTime<Utc>>().unwrap()
        );
        assert_eq!(p.as_of, Some("2026-01-02T14:58:00Z".parse().unwrap()));
        assert_eq!(p.delay, Delay::Delayed { minutes: Some(15) });
        assert!(p.cache_hit);
    }

    #[test]
    fn summary_of_mixed_items_is_conservative_and_ignores_failures() {
        let mut fresh = prov(
            "finnhub",
            "2026-01-02T15:00:00Z",
            Some("2026-01-02T15:00:00Z"),
            Delay::RealTime,
        );
        fresh.cache_hit = false;
        let batch = QuoteBatch {
            items: vec![
                QuoteItem::ok("A", q("A"), fresh),
                QuoteItem::failed("X", &HbtError::Network("down".into())),
                QuoteItem::ok(
                    "B",
                    q("B"),
                    prov(
                        "yahoo",
                        "2026-01-02T15:00:05Z",
                        None,
                        Delay::Delayed { minutes: None },
                    ),
                ),
            ],
        };
        let p = batch.summary_provenance().unwrap();
        assert_eq!(p.source, MIXED_SOURCE);
        assert_eq!(p.as_of, None, "one item has no as_of");
        assert_eq!(p.delay, Delay::Delayed { minutes: None });
        assert!(!p.cache_hit);
    }

    #[test]
    fn summary_is_none_without_a_successful_item() {
        let batch = QuoteBatch {
            items: vec![QuoteItem::failed("X", &HbtError::Network("down".into()))],
        };
        assert!(batch.summary_provenance().is_none());
        assert!(QuoteBatch { items: vec![] }.summary_provenance().is_none());
    }

    #[test]
    fn delay_rank_orders_freshest_to_stalest() {
        let order = [
            Delay::RealTime,
            Delay::Delayed { minutes: Some(1) },
            Delay::Delayed { minutes: Some(20) },
            Delay::Delayed { minutes: None },
            Delay::EndOfDay,
        ];
        for pair in order.windows(2) {
            assert!(delay_rank(pair[0]) < delay_rank(pair[1]), "{pair:?}");
        }
    }

    #[test]
    fn quote_shape_and_round_trip() {
        let q = Quote {
            symbol: "MSFT".into(),
            name: Some("Microsoft Corporation".into()),
            price: 10.5,
            prev_close: Some(10.0),
            change: Some(0.5),
            change_pct: Some(5.0),
            open: None,
            day_high: None,
            day_low: None,
            volume: Some(100.0),
            currency: Some("USD".into()),
            exchange: None,
            market_time: Some("2026-01-02T21:00:00Z".parse().unwrap()),
        };
        let v = serde_json::to_value(&q).unwrap();
        assert_eq!(
            v,
            json!({
                "symbol": "MSFT",
                "name": "Microsoft Corporation",
                "price": 10.5,
                "prev_close": 10.0,
                "change": 0.5,
                "change_pct": 5.0,
                "open": null,
                "day_high": null,
                "day_low": null,
                "volume": 100.0,
                "currency": "USD",
                "exchange": null,
                "market_time": "2026-01-02T21:00:00Z"
            })
        );
        assert_eq!(serde_json::from_value::<Quote>(v).unwrap(), q);
    }
}
