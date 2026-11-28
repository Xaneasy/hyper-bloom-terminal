use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
