use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::error::HbtError;

/// Bar width. The wire strings follow Yahoo's spelling because that's what users type.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Interval {
    #[serde(rename = "1m")]
    M1,
    #[serde(rename = "5m")]
    M5,
    #[serde(rename = "15m")]
    M15,
    #[serde(rename = "30m")]
    M30,
    #[serde(rename = "1h")]
    H1,
    #[serde(rename = "1d")]
    D1,
    #[serde(rename = "1wk")]
    W1,
    #[serde(rename = "1mo")]
    Mo1,
}

impl Interval {
    pub const ALL: [Interval; 8] = [
        Interval::M1,
        Interval::M5,
        Interval::M15,
        Interval::M30,
        Interval::H1,
        Interval::D1,
        Interval::W1,
        Interval::Mo1,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Interval::M1 => "1m",
            Interval::M5 => "5m",
            Interval::M15 => "15m",
            Interval::M30 => "30m",
            Interval::H1 => "1h",
            Interval::D1 => "1d",
            Interval::W1 => "1wk",
            Interval::Mo1 => "1mo",
        }
    }
}

impl fmt::Display for Interval {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for Interval {
    type Err = HbtError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Interval::ALL
            .into_iter()
            .find(|i| i.as_str() == s)
            .ok_or_else(|| HbtError::InvalidRequest(format!("unknown interval: {s:?}")))
    }
}

/// Named look-back window, relative to now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RangeKey {
    #[serde(rename = "1d")]
    D1,
    #[serde(rename = "5d")]
    D5,
    #[serde(rename = "1mo")]
    Mo1,
    #[serde(rename = "3mo")]
    Mo3,
    #[serde(rename = "6mo")]
    Mo6,
    #[serde(rename = "ytd")]
    Ytd,
    #[serde(rename = "1y")]
    Y1,
    #[serde(rename = "2y")]
    Y2,
    #[serde(rename = "5y")]
    Y5,
    #[serde(rename = "10y")]
    Y10,
    #[serde(rename = "max")]
    Max,
}

impl RangeKey {
    pub const ALL: [RangeKey; 11] = [
        RangeKey::D1,
        RangeKey::D5,
        RangeKey::Mo1,
        RangeKey::Mo3,
        RangeKey::Mo6,
        RangeKey::Ytd,
        RangeKey::Y1,
        RangeKey::Y2,
        RangeKey::Y5,
        RangeKey::Y10,
        RangeKey::Max,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            RangeKey::D1 => "1d",
            RangeKey::D5 => "5d",
            RangeKey::Mo1 => "1mo",
            RangeKey::Mo3 => "3mo",
            RangeKey::Mo6 => "6mo",
            RangeKey::Ytd => "ytd",
            RangeKey::Y1 => "1y",
            RangeKey::Y2 => "2y",
            RangeKey::Y5 => "5y",
            RangeKey::Y10 => "10y",
            RangeKey::Max => "max",
        }
    }
}

impl fmt::Display for RangeKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for RangeKey {
    type Err = HbtError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        RangeKey::ALL
            .into_iter()
            .find(|r| r.as_str() == s)
            .ok_or_else(|| HbtError::InvalidRequest(format!("unknown range: {s:?}")))
    }
}

/// Which bars to fetch: a named window or explicit bounds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Span {
    Range {
        range: RangeKey,
    },
    Between {
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Bar {
    /// Unix seconds, bar open time.
    pub ts: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    /// f64 rather than an integer so fractional (crypto) volumes fit the same type.
    pub volume: Option<f64>,
    pub adj_close: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BarSeries {
    pub symbol: String,
    pub interval: Interval,
    pub bars: Vec<Bar>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn interval_wire_strings_match_as_str_and_from_str() {
        let expected = ["1m", "5m", "15m", "30m", "1h", "1d", "1wk", "1mo"];
        for (i, s) in Interval::ALL.into_iter().zip(expected) {
            assert_eq!(i.as_str(), s);
            assert_eq!(i.to_string(), s);
            assert_eq!(serde_json::to_value(i).unwrap(), json!(s));
            assert_eq!(serde_json::from_value::<Interval>(json!(s)).unwrap(), i);
            assert_eq!(s.parse::<Interval>().unwrap(), i);
        }
    }

    #[test]
    fn interval_rejects_unknown() {
        assert_eq!(
            "2h".parse::<Interval>().unwrap_err().kind(),
            "invalid_request"
        );
        assert!(serde_json::from_value::<Interval>(json!("1M")).is_err());
    }

    #[test]
    fn range_key_wire_strings() {
        let expected = [
            "1d", "5d", "1mo", "3mo", "6mo", "ytd", "1y", "2y", "5y", "10y", "max",
        ];
        for (r, s) in RangeKey::ALL.into_iter().zip(expected) {
            assert_eq!(r.as_str(), s);
            assert_eq!(serde_json::to_value(r).unwrap(), json!(s));
            assert_eq!(serde_json::from_value::<RangeKey>(json!(s)).unwrap(), r);
            assert_eq!(s.parse::<RangeKey>().unwrap(), r);
        }
        assert!("3y".parse::<RangeKey>().is_err());
    }

    #[test]
    fn span_shapes_match_contract() {
        let range = Span::Range {
            range: RangeKey::Ytd,
        };
        let v = serde_json::to_value(range).unwrap();
        assert_eq!(v, json!({"kind": "range", "range": "ytd"}));
        assert_eq!(serde_json::from_value::<Span>(v).unwrap(), range);

        let between = Span::Between {
            start: "2025-01-01T00:00:00Z".parse().unwrap(),
            end: "2025-06-30T00:00:00Z".parse().unwrap(),
        };
        let v = serde_json::to_value(between).unwrap();
        assert_eq!(
            v,
            json!({"kind": "between", "start": "2025-01-01T00:00:00Z", "end": "2025-06-30T00:00:00Z"})
        );
        assert_eq!(serde_json::from_value::<Span>(v).unwrap(), between);
    }

    #[test]
    fn bar_series_shape_and_round_trip() {
        let series = BarSeries {
            symbol: "AAPL".into(),
            interval: Interval::D1,
            bars: vec![Bar {
                ts: 1_735_689_600,
                open: 1.0,
                high: 2.0,
                low: 0.5,
                close: 1.5,
                volume: None,
                adj_close: Some(1.4),
            }],
        };
        let v = serde_json::to_value(&series).unwrap();
        assert_eq!(
            v,
            json!({
                "symbol": "AAPL",
                "interval": "1d",
                "bars": [{
                    "ts": 1_735_689_600,
                    "open": 1.0, "high": 2.0, "low": 0.5, "close": 1.5,
                    "volume": null, "adj_close": 1.4
                }]
            })
        );
        assert_eq!(serde_json::from_value::<BarSeries>(v).unwrap(), series);
    }
}
