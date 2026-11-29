//! Local DuckDB store (M2 T2.1): caches what `DataService` fetches, with provenance on every
//! row, answers repeat requests from disk, and exports cached data to CSV / Parquet / JSON.
//!
//! All methods are synchronous. DuckDB calls block, so async callers should go through
//! `tokio::task::spawn_blocking` with an `Arc<Store>`.

mod cache;
mod export;
mod schema;
mod sql;

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use chrono::{DateTime, Utc};
use duckdb::Connection;
use duckdb::types::{TimeUnit, Value};

use crate::error::{HbtError, HbtResult};
use crate::model::Delay;

pub use cache::{request_key, ttl_for};
pub use export::ExportFormat;
pub use sql::{DEFAULT_SQL_LIMIT, MAX_SQL_LIMIT, SqlColumn, SqlResult};

/// The app's DuckDB database. One connection behind a mutex: `duckdb::Connection` is `Send`
/// but not `Sync`, and DuckDB allows only one read-write process per file anyway, so a single
/// serialized connection is the simplest correct sharing model.
pub struct Store {
    conn: Mutex<Connection>,
}

// Compile-time proof that `Arc<Store>` can cross threads (T2.2 relies on it).
const _: fn() = || {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<Store>();
};

impl Store {
    /// Opens (or creates) the database file at `path`, creating its parent directory, and
    /// applies any pending migrations.
    pub fn open(path: &Path) -> HbtResult<Self> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).map_err(|e| {
                HbtError::Internal(format!("create store directory {}: {e}", parent.display()))
            })?;
        }
        let conn = Connection::open(path)
            .map_err(|e| HbtError::Internal(format!("open store {}: {e}", path.display())))?;
        Self::init(conn)
    }

    /// A throwaway in-memory store (tests, or a fallback if the app data dir is unusable).
    pub fn open_in_memory() -> HbtResult<Self> {
        let conn = Connection::open_in_memory().map_err(db_err("open in-memory store"))?;
        Self::init(conn)
    }

    fn init(mut conn: Connection) -> HbtResult<Self> {
        schema::migrate(&mut conn)?;
        schema::create_session_tables(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn conn(&self) -> HbtResult<MutexGuard<'_, Connection>> {
        // A poisoned lock means a panic mid-operation; the open transaction (if any) was rolled
        // back when its guard dropped, but report it rather than silently carrying on.
        self.conn
            .lock()
            .map_err(|_| HbtError::Internal("store lock poisoned by an earlier panic".into()))
    }
}

/// Maps a DuckDB error to `Internal` with a short description of what was being attempted.
fn db_err(context: &'static str) -> impl Fn(duckdb::Error) -> HbtError {
    move |e| HbtError::Internal(format!("store: {context}: {e}"))
}

/// Timestamps are stored as DuckDB `TIMESTAMP` (microseconds, UTC by convention). The duckdb
/// crate's chrono feature is off, so conversion is explicit: bind micros, read `epoch_us(col)`.
/// Sub-microsecond precision is dropped on the way in.
fn ts_value(dt: DateTime<Utc>) -> Value {
    Value::Timestamp(TimeUnit::Microsecond, dt.timestamp_micros())
}

fn opt_ts_value(dt: Option<DateTime<Utc>>) -> Value {
    dt.map_or(Value::Null, ts_value)
}

fn ts_from_micros(micros: i64, column: &str) -> HbtResult<DateTime<Utc>> {
    DateTime::from_timestamp_micros(micros)
        .ok_or_else(|| HbtError::Internal(format!("store: {column} out of range: {micros} us")))
}

fn opt_ts_from_micros(micros: Option<i64>, column: &str) -> HbtResult<Option<DateTime<Utc>>> {
    micros.map(|m| ts_from_micros(m, column)).transpose()
}

/// `Delay` as two columns: a kind tag (same spelling as the wire format) and optional minutes.
fn delay_to_cols(delay: Delay) -> (&'static str, Option<i64>) {
    match delay {
        Delay::RealTime => ("real_time", None),
        Delay::Delayed { minutes } => ("delayed", minutes.map(i64::from)),
        Delay::EndOfDay => ("end_of_day", None),
    }
}

fn delay_from_cols(kind: &str, minutes: Option<i64>) -> HbtResult<Delay> {
    match kind {
        "real_time" => Ok(Delay::RealTime),
        "end_of_day" => Ok(Delay::EndOfDay),
        "delayed" => {
            let minutes = minutes
                .map(|m| {
                    u32::try_from(m).map_err(|_| {
                        HbtError::Internal(format!("store: delay_minutes out of range: {m}"))
                    })
                })
                .transpose()?;
            Ok(Delay::Delayed { minutes })
        }
        other => Err(HbtError::Internal(format!(
            "store: unknown delay_kind {other:?}"
        ))),
    }
}

/// Unit-test inputs shared by the store tests. Built in tests only; the app never writes
/// sample data.
#[cfg(test)]
mod fixtures {
    use super::*;
    use crate::model::{Bar, BarSeries, Envelope, Interval, Provenance, Quote, RangeKey, Span};
    use crate::request::{DataRequest, DataResponse};

    pub fn t(s: &str) -> DateTime<Utc> {
        s.parse().unwrap()
    }

    pub fn provenance(source: &str, fetched_at: &str) -> Provenance {
        Provenance {
            source: source.into(),
            fetched_at: t(fetched_at),
            as_of: Some(t("2026-01-02T21:00:00Z")),
            delay: Delay::Delayed { minutes: Some(15) },
            cache_hit: false,
        }
    }

    pub fn bar(ts: i64, close: f64) -> Bar {
        Bar {
            ts,
            open: close - 1.0,
            high: close + 2.0,
            low: close - 2.0,
            close,
            volume: Some(1_000.0 + ts as f64),
            adj_close: None,
        }
    }

    pub fn bars_req(symbol: &str) -> DataRequest {
        DataRequest::Bars {
            symbol: symbol.into(),
            interval: Interval::D1,
            span: Span::Range {
                range: RangeKey::Mo6,
            },
        }
    }

    pub fn bars_resp(symbol: &str, bars: Vec<Bar>, prov: Provenance) -> DataResponse {
        DataResponse::Bars(Envelope::new(
            BarSeries {
                symbol: symbol.into(),
                interval: Interval::D1,
                bars,
            },
            prov,
        ))
    }

    pub fn quote_req(symbol: &str) -> DataRequest {
        DataRequest::Quote {
            symbol: symbol.into(),
        }
    }

    pub fn quote_resp(symbol: &str, price: f64, prov: Provenance) -> DataResponse {
        DataResponse::Quote(Envelope::new(
            Quote {
                symbol: symbol.into(),
                name: Some("Test Corp".into()),
                price,
                prev_close: Some(price - 1.0),
                change: Some(1.0),
                change_pct: Some(0.5),
                open: None,
                day_high: Some(price + 1.0),
                day_low: None,
                volume: Some(12_345.0),
                currency: Some("USD".into()),
                exchange: None,
                market_time: Some(t("2026-01-02T20:59:59Z")),
            },
            prov,
        ))
    }

    /// Runs a single-value query against the store's connection.
    pub fn scalar_i64(store: &Store, sql: &str) -> i64 {
        store
            .conn()
            .unwrap()
            .query_row(sql, [], |r| r.get(0))
            .unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delay_columns_round_trip() {
        for d in [
            Delay::RealTime,
            Delay::Delayed { minutes: Some(15) },
            Delay::Delayed { minutes: None },
            Delay::EndOfDay,
        ] {
            let (kind, minutes) = delay_to_cols(d);
            assert_eq!(delay_from_cols(kind, minutes).unwrap(), d);
        }
    }

    #[test]
    fn unknown_delay_kind_is_an_error() {
        assert_eq!(
            delay_from_cols("soon", None).unwrap_err().kind(),
            "internal"
        );
        assert_eq!(
            delay_from_cols("delayed", Some(-1)).unwrap_err().kind(),
            "internal"
        );
    }

    #[test]
    fn timestamps_round_trip_at_microsecond_precision() {
        let dt = fixtures::t("2026-01-02T15:04:05.123456Z");
        let Value::Timestamp(TimeUnit::Microsecond, us) = ts_value(dt) else {
            panic!("expected a microsecond timestamp");
        };
        assert_eq!(ts_from_micros(us, "x").unwrap(), dt);
        assert_eq!(opt_ts_value(None), Value::Null);
    }
}
