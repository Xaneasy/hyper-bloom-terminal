use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// How fresh a value is relative to the market.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Delay {
    RealTime,
    /// `None` = the source is delayed but doesn't say by how much.
    Delayed {
        minutes: Option<u32>,
    },
    EndOfDay,
}

/// Where a value came from and when. Every value shown in HBT carries one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Provenance {
    /// Provider id, e.g. "yahoo".
    pub source: String,
    pub fetched_at: DateTime<Utc>,
    /// The market time the value refers to, if the source says.
    pub as_of: Option<DateTime<Utc>>,
    pub delay: Delay,
    /// Served from the local store (M2+).
    pub cache_hit: bool,
}

impl Provenance {
    /// Provenance for a value just fetched from `source` over the network.
    pub fn fetched_now(
        source: impl Into<String>,
        as_of: Option<DateTime<Utc>>,
        delay: Delay,
    ) -> Self {
        Self {
            source: source.into(),
            fetched_at: Utc::now(),
            as_of,
            delay,
            cache_hit: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Envelope<T> {
    pub data: T,
    pub provenance: Provenance,
}

impl<T> Envelope<T> {
    pub fn new(data: T, provenance: Provenance) -> Self {
        Self { data, provenance }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn delay_shapes_match_contract() {
        assert_eq!(
            serde_json::to_value(Delay::RealTime).unwrap(),
            json!({"kind": "real_time"})
        );
        assert_eq!(
            serde_json::to_value(Delay::Delayed { minutes: Some(15) }).unwrap(),
            json!({"kind": "delayed", "minutes": 15})
        );
        assert_eq!(
            serde_json::to_value(Delay::Delayed { minutes: None }).unwrap(),
            json!({"kind": "delayed", "minutes": null})
        );
        assert_eq!(
            serde_json::to_value(Delay::EndOfDay).unwrap(),
            json!({"kind": "end_of_day"})
        );
        for d in [
            Delay::RealTime,
            Delay::Delayed { minutes: Some(20) },
            Delay::Delayed { minutes: None },
            Delay::EndOfDay,
        ] {
            let back: Delay = serde_json::from_value(serde_json::to_value(d).unwrap()).unwrap();
            assert_eq!(back, d);
        }
    }

    #[test]
    fn provenance_shape_and_round_trip() {
        let p = Provenance {
            source: "yahoo".into(),
            fetched_at: "2026-01-02T15:04:05Z".parse().unwrap(),
            as_of: None,
            delay: Delay::Delayed { minutes: Some(15) },
            cache_hit: false,
        };
        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(
            v,
            json!({
                "source": "yahoo",
                "fetched_at": "2026-01-02T15:04:05Z",
                "as_of": null,
                "delay": {"kind": "delayed", "minutes": 15},
                "cache_hit": false
            })
        );
        let back: Provenance = serde_json::from_value(v).unwrap();
        assert_eq!(back, p);
    }

    #[test]
    fn fetched_now_is_not_a_cache_hit() {
        let before = Utc::now();
        let p = Provenance::fetched_now("yahoo", None, Delay::RealTime);
        assert!(!p.cache_hit);
        assert_eq!(p.source, "yahoo");
        assert!(p.fetched_at >= before);
    }

    #[test]
    fn envelope_round_trip() {
        let e = Envelope::new(
            42_u32,
            Provenance::fetched_now("yahoo", None, Delay::EndOfDay),
        );
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["data"], json!(42));
        assert_eq!(v["provenance"]["source"], json!("yahoo"));
        let back: Envelope<u32> = serde_json::from_value(v).unwrap();
        assert_eq!(back, e);
    }
}
