//! Cache reads and writes: one `cache_entries` row per request served, plus the bars / quote
//! rows it covers. A repeat request is rebuilt from those rows with the entry's provenance.

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use duckdb::{Connection, OptionalExt, params};

use super::{
    Store, db_err, delay_from_cols, delay_to_cols, opt_ts_from_micros, opt_ts_value,
    ts_from_micros, ts_value,
};
use crate::error::{HbtError, HbtResult};
use crate::model::{Bar, BarSeries, Envelope, Interval, Provenance, Quote, Span};
use crate::request::{DataRequest, DataResponse};

/// Stable cache key for a request. Callers pass the *validated* request (normalized symbol),
/// so `aapl` and `AAPL` share an entry. `Span::Range` stays relative ("6mo"): the TTL, not the
/// key, is what stops a stale window from being served.
///
/// Built by hand rather than with serde so the key can't change if a field is reordered.
/// Unambiguous because the interval and span parts have fixed shapes and contain no spaces.
pub fn request_key(req: &DataRequest) -> String {
    match req {
        DataRequest::Quote { symbol } => format!("quote {symbol}"),
        DataRequest::Bars {
            symbol,
            interval,
            span,
        } => {
            let span = match span {
                Span::Range { range } => format!("range {range}"),
                Span::Between { start, end } => format!(
                    "between {} {}",
                    start.to_rfc3339_opts(SecondsFormat::AutoSi, true),
                    end.to_rfc3339_opts(SecondsFormat::AutoSi, true)
                ),
            };
            format!("bars {symbol} {interval} {span}")
        }
    }
}

/// How long a stored response counts as fresh. One policy for the whole app:
/// - Quotes, 15 s: prices move every tick, but a few panels polling the same symbol
///   shouldn't each hit a rate-limited free provider.
/// - 1m / 5m bars, 60 s: the newest bar is still forming, so it goes stale about as fast as
///   one short bar.
/// - 15m / 30m / 1h bars, 5 min: the forming bar matters less relative to the window shown.
/// - 1d / 1wk / 1mo bars, 1 h: these change at most once a session; an hour keeps the last
///   bar reasonably current during market hours without refetching years of history.
pub fn ttl_for(req: &DataRequest) -> Duration {
    match req {
        DataRequest::Quote { .. } => Duration::seconds(15),
        DataRequest::Bars { interval, .. } => match interval {
            Interval::M1 | Interval::M5 => Duration::seconds(60),
            Interval::M15 | Interval::M30 | Interval::H1 => Duration::minutes(5),
            Interval::D1 | Interval::W1 | Interval::Mo1 => Duration::hours(1),
        },
    }
}

/// A `cache_entries` row: what a past request covered and the provenance it was served with.
pub(super) struct CacheEntry {
    pub first_ts: Option<i64>,
    pub last_ts: Option<i64>,
    pub provenance: Provenance,
}

pub(super) fn load_entry(conn: &Connection, key: &str) -> HbtResult<Option<CacheEntry>> {
    type Raw = (
        Option<i64>,
        Option<i64>,
        String,
        i64,
        Option<i64>,
        String,
        Option<i64>,
    );
    let raw: Option<Raw> = conn
        .query_row(
            "SELECT first_ts, last_ts, source, epoch_us(fetched_at), epoch_us(as_of),
                    delay_kind, delay_minutes
             FROM cache_entries WHERE request_key = ?",
            params![key],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )
        .optional()
        .map_err(db_err("read cache entry"))?;

    raw.map(
        |(first_ts, last_ts, source, fetched_at, as_of, delay_kind, delay_minutes)| {
            Ok(CacheEntry {
                first_ts,
                last_ts,
                provenance: Provenance {
                    source,
                    fetched_at: ts_from_micros(fetched_at, "fetched_at")?,
                    as_of: opt_ts_from_micros(as_of, "as_of")?,
                    delay: delay_from_cols(&delay_kind, delay_minutes)?,
                    cache_hit: true,
                },
            })
        },
    )
    .transpose()
}

/// Moves bars into the real table. Bars go through the Appender into a TEMP staging table
/// and then one `INSERT ... ON CONFLICT DO UPDATE`, because:
/// - the Appender is DuckDB's fast bulk path (a `max` range of daily bars is ~10k rows), but
///   it can't resolve conflicts, so appending straight into `bars` fails on any overlap;
/// - `ON CONFLICT DO UPDATE` updates matching rows in place. `INSERT OR REPLACE` would also
///   work but is a delete + insert, which DuckDB's unique-index checks handle less well when
///   the same key is touched again in one transaction;
/// - DuckDB rejects a single upsert that hits the same key twice, so the staging rows are
///   de-duplicated first (the last occurrence of a `ts` in the response wins).
const UPSERT_BARS_FROM_STAGING: &str = r#"
INSERT INTO bars (symbol, "interval", ts, open, high, low, close, volume, adj_close,
                  source, fetched_at, as_of, delay_kind, delay_minutes)
SELECT CAST(? AS VARCHAR), CAST(? AS VARCHAR), ts, open, high, low, close, volume, adj_close,
       CAST(? AS VARCHAR), CAST(? AS TIMESTAMP), CAST(? AS TIMESTAMP),
       CAST(? AS VARCHAR), CAST(? AS BIGINT)
FROM (
    SELECT * FROM bars_staging
    QUALIFY row_number() OVER (PARTITION BY ts ORDER BY seq DESC) = 1
) AS deduped
ON CONFLICT (symbol, "interval", ts) DO UPDATE SET
    open = excluded.open,
    high = excluded.high,
    low = excluded.low,
    close = excluded.close,
    volume = excluded.volume,
    adj_close = excluded.adj_close,
    source = excluded.source,
    fetched_at = excluded.fetched_at,
    as_of = excluded.as_of,
    delay_kind = excluded.delay_kind,
    delay_minutes = excluded.delay_minutes
"#;

const UPSERT_QUOTE: &str = r#"
INSERT INTO quotes (symbol, name, price, prev_close, change, change_pct, open, day_high,
                    day_low, volume, currency, exchange, market_time,
                    source, fetched_at, as_of, delay_kind, delay_minutes)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (symbol) DO UPDATE SET
    name = excluded.name,
    price = excluded.price,
    prev_close = excluded.prev_close,
    change = excluded.change,
    change_pct = excluded.change_pct,
    open = excluded.open,
    day_high = excluded.day_high,
    day_low = excluded.day_low,
    volume = excluded.volume,
    currency = excluded.currency,
    exchange = excluded.exchange,
    market_time = excluded.market_time,
    source = excluded.source,
    fetched_at = excluded.fetched_at,
    as_of = excluded.as_of,
    delay_kind = excluded.delay_kind,
    delay_minutes = excluded.delay_minutes
"#;

const UPSERT_ENTRY: &str = r#"
INSERT INTO cache_entries (request_key, capability, symbol, "interval", first_ts, last_ts,
                           source, fetched_at, as_of, delay_kind, delay_minutes)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (request_key) DO UPDATE SET
    first_ts = excluded.first_ts,
    last_ts = excluded.last_ts,
    source = excluded.source,
    fetched_at = excluded.fetched_at,
    as_of = excluded.as_of,
    delay_kind = excluded.delay_kind,
    delay_minutes = excluded.delay_minutes
"#;

impl Store {
    /// Stores a response fetched for `req`: its rows (upserted, newer values win) and the
    /// cache entry, in one transaction. `req` should be the validated request; its symbol is
    /// the one stored, so lookups match however the provider spelled it.
    pub fn put(&self, resp: &DataResponse, req: &DataRequest) -> HbtResult<()> {
        let key = request_key(req);
        let prov = resp.provenance();
        let (delay_kind, delay_minutes) = delay_to_cols(prov.delay);

        let mut conn = self.conn()?;
        let tx = conn.transaction().map_err(db_err("begin put"))?;

        let (interval, first_ts, last_ts) = match (resp, req) {
            (DataResponse::Quote(env), DataRequest::Quote { symbol }) => {
                let q = &env.data;
                tx.execute(
                    UPSERT_QUOTE,
                    params![
                        symbol,
                        q.name,
                        q.price,
                        q.prev_close,
                        q.change,
                        q.change_pct,
                        q.open,
                        q.day_high,
                        q.day_low,
                        q.volume,
                        q.currency,
                        q.exchange,
                        opt_ts_value(q.market_time),
                        prov.source,
                        ts_value(prov.fetched_at),
                        opt_ts_value(prov.as_of),
                        delay_kind,
                        delay_minutes,
                    ],
                )
                .map_err(db_err("upsert quote"))?;
                (None, None, None)
            }
            (
                DataResponse::Bars(env),
                DataRequest::Bars {
                    symbol, interval, ..
                },
            ) => {
                let bars = &env.data.bars;
                tx.execute("DELETE FROM bars_staging", [])
                    .map_err(db_err("clear bars staging"))?;
                {
                    let mut app = tx
                        .appender("bars_staging")
                        .map_err(db_err("open bars appender"))?;
                    for (seq, b) in bars.iter().enumerate() {
                        app.append_row(params![
                            seq as i64,
                            b.ts,
                            b.open,
                            b.high,
                            b.low,
                            b.close,
                            b.volume,
                            b.adj_close,
                        ])
                        .map_err(db_err("append bar"))?;
                    }
                    // Explicit flush: errors from the implicit flush on drop are discarded.
                    app.flush().map_err(db_err("flush bars appender"))?;
                }
                tx.execute(
                    UPSERT_BARS_FROM_STAGING,
                    params![
                        symbol,
                        interval.as_str(),
                        prov.source,
                        ts_value(prov.fetched_at),
                        opt_ts_value(prov.as_of),
                        delay_kind,
                        delay_minutes,
                    ],
                )
                .map_err(db_err("upsert bars"))?;
                tx.execute("DELETE FROM bars_staging", [])
                    .map_err(db_err("clear bars staging"))?;
                let first = bars.iter().map(|b| b.ts).min();
                let last = bars.iter().map(|b| b.ts).max();
                (Some(interval.as_str()), first, last)
            }
            _ => {
                return Err(HbtError::Internal(format!(
                    "store: {} response does not match {} request",
                    resp.capability().as_str(),
                    req.capability().as_str()
                )));
            }
        };

        tx.execute(
            UPSERT_ENTRY,
            params![
                key,
                req.capability().as_str(),
                req.symbol(),
                interval,
                first_ts,
                last_ts,
                prov.source,
                ts_value(prov.fetched_at),
                opt_ts_value(prov.as_of),
                delay_kind,
                delay_minutes,
            ],
        )
        .map_err(db_err("upsert cache entry"))?;

        tx.commit().map_err(db_err("commit put"))
    }

    /// The stored response for `req` if it was fetched within `ttl_for(req)` of `now`, marked
    /// `cache_hit` and carrying the original source / fetched_at. `now` is a parameter so
    /// tests (and callers) control the clock.
    pub fn get_fresh(
        &self,
        req: &DataRequest,
        now: DateTime<Utc>,
    ) -> HbtResult<Option<DataResponse>> {
        let conn = self.conn()?;
        let Some(entry) = load_entry(&conn, &request_key(req))? else {
            return Ok(None);
        };
        let fresh = entry
            .provenance
            .fetched_at
            .checked_add_signed(ttl_for(req))
            .is_some_and(|expires| expires > now);
        if !fresh {
            return Ok(None);
        }
        build_response(&conn, req, entry).map(Some)
    }

    /// The stored response for `req` regardless of age (for an offline fallback), marked
    /// `cache_hit`. The provenance's `fetched_at` tells the caller how old it is.
    pub fn get_any(&self, req: &DataRequest) -> HbtResult<Option<DataResponse>> {
        let conn = self.conn()?;
        match load_entry(&conn, &request_key(req))? {
            Some(entry) => build_response(&conn, req, entry).map(Some),
            None => Ok(None),
        }
    }
}

fn build_response(
    conn: &Connection,
    req: &DataRequest,
    entry: CacheEntry,
) -> HbtResult<DataResponse> {
    match req {
        DataRequest::Quote { symbol } => {
            let quote = load_quote(conn, symbol)?.ok_or_else(|| {
                // put() writes the quote and its entry together, so this is an inconsistency.
                HbtError::Internal(format!(
                    "store: cache entry for quote {symbol} has no quote row"
                ))
            })?;
            Ok(DataResponse::Quote(Envelope::new(quote, entry.provenance)))
        }
        DataRequest::Bars {
            symbol, interval, ..
        } => {
            let bars = match (entry.first_ts, entry.last_ts) {
                (Some(first), Some(last)) => load_bars(conn, symbol, *interval, first, last)?,
                _ => Vec::new(),
            };
            Ok(DataResponse::Bars(Envelope::new(
                BarSeries {
                    symbol: symbol.clone(),
                    interval: *interval,
                    bars,
                },
                entry.provenance,
            )))
        }
    }
}

fn load_bars(
    conn: &Connection,
    symbol: &str,
    interval: Interval,
    first_ts: i64,
    last_ts: i64,
) -> HbtResult<Vec<Bar>> {
    let mut stmt = conn
        .prepare(
            r#"SELECT ts, open, high, low, close, volume, adj_close FROM bars
               WHERE symbol = ? AND "interval" = ? AND ts BETWEEN ? AND ?
               ORDER BY ts"#,
        )
        .map_err(db_err("prepare bars read"))?;
    let rows = stmt
        .query_map(params![symbol, interval.as_str(), first_ts, last_ts], |r| {
            Ok(Bar {
                ts: r.get(0)?,
                open: r.get(1)?,
                high: r.get(2)?,
                low: r.get(3)?,
                close: r.get(4)?,
                volume: r.get(5)?,
                adj_close: r.get(6)?,
            })
        })
        .map_err(db_err("read bars"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(db_err("read bar row"))
}

fn load_quote(conn: &Connection, symbol: &str) -> HbtResult<Option<Quote>> {
    let raw = conn
        .query_row(
            "SELECT symbol, name, price, prev_close, change, change_pct, open, day_high, day_low,
                    volume, currency, exchange, epoch_us(market_time)
             FROM quotes WHERE symbol = ?",
            params![symbol],
            |r| {
                let market_time: Option<i64> = r.get(12)?;
                Ok((
                    Quote {
                        symbol: r.get(0)?,
                        name: r.get(1)?,
                        price: r.get(2)?,
                        prev_close: r.get(3)?,
                        change: r.get(4)?,
                        change_pct: r.get(5)?,
                        open: r.get(6)?,
                        day_high: r.get(7)?,
                        day_low: r.get(8)?,
                        volume: r.get(9)?,
                        currency: r.get(10)?,
                        exchange: r.get(11)?,
                        market_time: None,
                    },
                    market_time,
                ))
            },
        )
        .optional()
        .map_err(db_err("read quote"))?;
    raw.map(|(mut quote, market_time)| {
        quote.market_time = opt_ts_from_micros(market_time, "market_time")?;
        Ok(quote)
    })
    .transpose()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Delay, RangeKey};
    use crate::store::fixtures::*;

    fn with_cache_hit(mut resp: DataResponse) -> DataResponse {
        resp.provenance_mut().cache_hit = true;
        resp
    }

    #[test]
    fn request_keys_are_stable_and_distinct() {
        let a = bars_req("AAPL");
        assert_eq!(request_key(&a), "bars AAPL 1d range 6mo");
        assert_eq!(request_key(&a), request_key(&a.clone()));
        assert_eq!(request_key(&quote_req("AAPL")), "quote AAPL");

        let between = DataRequest::Bars {
            symbol: "AAPL".into(),
            interval: Interval::H1,
            span: Span::Between {
                start: t("2026-01-01T00:00:00Z"),
                end: t("2026-01-02T00:00:00Z"),
            },
        };
        assert_eq!(
            request_key(&between),
            "bars AAPL 1h between 2026-01-01T00:00:00Z 2026-01-02T00:00:00Z"
        );
        let other_range = DataRequest::Bars {
            symbol: "AAPL".into(),
            interval: Interval::D1,
            span: Span::Range {
                range: RangeKey::Y1,
            },
        };
        assert_ne!(request_key(&a), request_key(&other_range));
    }

    #[test]
    fn ttl_policy() {
        assert_eq!(ttl_for(&quote_req("X")), Duration::seconds(15));
        let bars = |interval| DataRequest::Bars {
            symbol: "X".into(),
            interval,
            span: Span::Range {
                range: RangeKey::D5,
            },
        };
        let expected = [
            (Interval::M1, Duration::seconds(60)),
            (Interval::M5, Duration::seconds(60)),
            (Interval::M15, Duration::minutes(5)),
            (Interval::M30, Duration::minutes(5)),
            (Interval::H1, Duration::minutes(5)),
            (Interval::D1, Duration::hours(1)),
            (Interval::W1, Duration::hours(1)),
            (Interval::Mo1, Duration::hours(1)),
        ];
        for (interval, ttl) in expected {
            assert_eq!(ttl_for(&bars(interval)), ttl, "{interval}");
        }
    }

    #[test]
    fn bars_put_then_get_fresh_round_trips() {
        let store = Store::open_in_memory().unwrap();
        let req = bars_req("AAPL");
        let resp = bars_resp(
            "AAPL",
            vec![bar(300, 3.0), bar(100, 1.0), bar(200, 2.0)],
            provenance("yahoo", "2026-01-02T15:00:00Z"),
        );
        store.put(&resp, &req).unwrap();

        let got = store
            .get_fresh(&req, t("2026-01-02T15:30:00Z"))
            .unwrap()
            .expect("fresh hit");
        assert!(got.provenance().cache_hit);
        assert_eq!(got.provenance().source, "yahoo");
        assert_eq!(got.provenance().fetched_at, t("2026-01-02T15:00:00Z"));

        // Same data, sorted by ts, only cache_hit flipped.
        let expected = bars_resp(
            "AAPL",
            vec![bar(100, 1.0), bar(200, 2.0), bar(300, 3.0)],
            provenance("yahoo", "2026-01-02T15:00:00Z"),
        );
        assert_eq!(got, with_cache_hit(expected));
    }

    #[test]
    fn expired_ttl_is_a_miss_but_get_any_still_serves_it() {
        let store = Store::open_in_memory().unwrap();
        let req = bars_req("AAPL");
        store
            .put(
                &bars_resp(
                    "AAPL",
                    vec![bar(100, 1.0)],
                    provenance("yahoo", "2026-01-02T15:00:00Z"),
                ),
                &req,
            )
            .unwrap();

        // 1d bars live for exactly one hour; at the boundary they are already stale.
        assert!(
            store
                .get_fresh(&req, t("2026-01-02T15:59:59Z"))
                .unwrap()
                .is_some()
        );
        assert!(
            store
                .get_fresh(&req, t("2026-01-02T16:00:00Z"))
                .unwrap()
                .is_none()
        );

        let stale = store.get_any(&req).unwrap().expect("offline fallback");
        assert!(stale.provenance().cache_hit);
        assert_eq!(stale.provenance().fetched_at, t("2026-01-02T15:00:00Z"));
    }

    #[test]
    fn overlapping_puts_upsert_without_duplicates() {
        let store = Store::open_in_memory().unwrap();
        let req = bars_req("AAPL");
        store
            .put(
                &bars_resp(
                    "AAPL",
                    vec![bar(100, 1.0), bar(200, 2.0), bar(300, 3.0)],
                    provenance("yahoo", "2026-01-02T15:00:00Z"),
                ),
                &req,
            )
            .unwrap();
        store
            .put(
                &bars_resp(
                    "AAPL",
                    vec![bar(200, 20.0), bar(300, 30.0), bar(400, 40.0)],
                    provenance("yahoo", "2026-01-02T16:00:00Z"),
                ),
                &req,
            )
            .unwrap();

        assert_eq!(scalar_i64(&store, "SELECT count(*) FROM bars"), 4);
        assert_eq!(
            scalar_i64(
                &store,
                "SELECT count(*) FROM bars WHERE ts = 300 AND close = 30.0
                 AND fetched_at = TIMESTAMP '2026-01-02 16:00:00'"
            ),
            1
        );
        // The untouched bar keeps its original provenance.
        assert_eq!(
            scalar_i64(
                &store,
                "SELECT count(*) FROM bars WHERE ts = 100
                 AND fetched_at = TIMESTAMP '2026-01-02 15:00:00'"
            ),
            1
        );

        let got = store
            .get_fresh(&req, t("2026-01-02T16:00:01Z"))
            .unwrap()
            .unwrap();
        let DataResponse::Bars(env) = got else {
            panic!("expected bars");
        };
        let closes: Vec<f64> = env.data.bars.iter().map(|b| b.close).collect();
        // The entry now covers the second response's window only.
        assert_eq!(closes, [20.0, 30.0, 40.0]);
        assert_eq!(env.provenance.fetched_at, t("2026-01-02T16:00:00Z"));
    }

    #[test]
    fn duplicate_ts_within_one_response_keeps_the_last() {
        let store = Store::open_in_memory().unwrap();
        let req = bars_req("AAPL");
        store
            .put(
                &bars_resp(
                    "AAPL",
                    vec![bar(100, 1.0), bar(100, 9.0)],
                    provenance("yahoo", "2026-01-02T15:00:00Z"),
                ),
                &req,
            )
            .unwrap();
        assert_eq!(scalar_i64(&store, "SELECT count(*) FROM bars"), 1);
        assert_eq!(
            scalar_i64(&store, "SELECT count(*) FROM bars WHERE close = 9.0"),
            1
        );
    }

    #[test]
    fn empty_bar_series_round_trips() {
        let store = Store::open_in_memory().unwrap();
        let req = bars_req("AAPL");
        let resp = bars_resp("AAPL", vec![], provenance("yahoo", "2026-01-02T15:00:00Z"));
        store.put(&resp, &req).unwrap();
        assert_eq!(store.get_any(&req).unwrap(), Some(with_cache_hit(resp)));
    }

    #[test]
    fn quote_round_trip_and_overwrite() {
        let store = Store::open_in_memory().unwrap();
        let req = quote_req("MSFT");
        let mut first = quote_resp("MSFT", 10.0, provenance("yahoo", "2026-01-02T15:00:00Z"));
        first.provenance_mut().delay = Delay::RealTime;
        first.provenance_mut().as_of = None;
        store.put(&first, &req).unwrap();

        let got = store
            .get_fresh(&req, t("2026-01-02T15:00:14Z"))
            .unwrap()
            .expect("fresh quote");
        assert_eq!(got, with_cache_hit(first));
        assert!(
            store
                .get_fresh(&req, t("2026-01-02T15:00:15Z"))
                .unwrap()
                .is_none()
        );

        let second = quote_resp("MSFT", 11.0, provenance("finnhub", "2026-01-02T15:01:00Z"));
        store.put(&second, &req).unwrap();
        assert_eq!(scalar_i64(&store, "SELECT count(*) FROM quotes"), 1);
        assert_eq!(store.get_any(&req).unwrap(), Some(with_cache_hit(second)));
    }

    #[test]
    fn never_seen_request_is_a_miss() {
        let store = Store::open_in_memory().unwrap();
        let now = t("2026-01-02T15:00:00Z");
        assert!(store.get_fresh(&bars_req("NOPE"), now).unwrap().is_none());
        assert!(store.get_fresh(&quote_req("NOPE"), now).unwrap().is_none());
        assert!(store.get_any(&bars_req("NOPE")).unwrap().is_none());
    }

    #[test]
    fn mismatched_response_kind_is_rejected_and_writes_nothing() {
        let store = Store::open_in_memory().unwrap();
        let err = store
            .put(
                &quote_resp("AAPL", 1.0, provenance("yahoo", "2026-01-02T15:00:00Z")),
                &bars_req("AAPL"),
            )
            .unwrap_err();
        assert_eq!(err.kind(), "internal");
        assert_eq!(scalar_i64(&store, "SELECT count(*) FROM quotes"), 0);
        assert_eq!(scalar_i64(&store, "SELECT count(*) FROM cache_entries"), 0);
    }
}
