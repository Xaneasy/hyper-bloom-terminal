//! Versioned schema. Migrations are append-only: never edit a shipped one, add the next
//! version instead, so every existing database upgrades the same way.
//!
//! Timestamps are `TIMESTAMP` holding UTC (not `TIMESTAMPTZ`, whose rendering depends on the
//! session time zone and would make exports differ between machines). `"interval"` is quoted
//! because INTERVAL is a type keyword in DuckDB's grammar.

use duckdb::{Connection, params};

use super::db_err;
use crate::error::HbtResult;

/// `(version, sql)` in ascending order. Each runs in its own transaction with the bump of
/// `schema_version`, so a failed migration leaves the database at the previous version.
const MIGRATIONS: &[(i64, &str)] = &[(1, V1_CACHE_TABLES), (2, V2_ENTRY_BAR_COUNT)];

const V1_CACHE_TABLES: &str = r#"
CREATE TABLE bars (
    symbol        VARCHAR   NOT NULL,
    "interval"    VARCHAR   NOT NULL,
    ts            BIGINT    NOT NULL,
    open          DOUBLE    NOT NULL,
    high          DOUBLE    NOT NULL,
    low           DOUBLE    NOT NULL,
    close         DOUBLE    NOT NULL,
    volume        DOUBLE,
    adj_close     DOUBLE,
    source        VARCHAR   NOT NULL,
    fetched_at    TIMESTAMP NOT NULL,
    as_of         TIMESTAMP,
    delay_kind    VARCHAR   NOT NULL,
    delay_minutes BIGINT,
    PRIMARY KEY (symbol, "interval", ts)
);

CREATE TABLE quotes (
    symbol        VARCHAR   PRIMARY KEY,
    name          VARCHAR,
    price         DOUBLE    NOT NULL,
    prev_close    DOUBLE,
    change        DOUBLE,
    change_pct    DOUBLE,
    open          DOUBLE,
    day_high      DOUBLE,
    day_low       DOUBLE,
    volume        DOUBLE,
    currency      VARCHAR,
    exchange      VARCHAR,
    market_time   TIMESTAMP,
    source        VARCHAR   NOT NULL,
    fetched_at    TIMESTAMP NOT NULL,
    as_of         TIMESTAMP,
    delay_kind    VARCHAR   NOT NULL,
    delay_minutes BIGINT
);

CREATE TABLE cache_entries (
    request_key   VARCHAR   PRIMARY KEY,
    capability    VARCHAR   NOT NULL,
    symbol        VARCHAR   NOT NULL,
    "interval"    VARCHAR,
    first_ts      BIGINT,
    last_ts       BIGINT,
    source        VARCHAR   NOT NULL,
    fetched_at    TIMESTAMP NOT NULL,
    as_of         TIMESTAMP,
    delay_kind    VARCHAR   NOT NULL,
    delay_minutes BIGINT
);
"#;

/// How many distinct bars a bars entry stored, so a read can tell whether another request's
/// write has since added or removed rows inside its window. NULL for quote entries and for bars
/// entries written before this migration; the latter read as a miss and are refetched.
const V2_ENTRY_BAR_COUNT: &str = r#"
ALTER TABLE cache_entries ADD COLUMN bar_count BIGINT;
"#;

/// Per-connection scratch space. TEMP tables live only for this connection and are never
/// written to the file, so they sit outside the versioned migrations.
const SESSION_TABLES: &str = r#"
CREATE TEMP TABLE IF NOT EXISTS bars_staging (
    seq       BIGINT NOT NULL,
    ts        BIGINT NOT NULL,
    open      DOUBLE NOT NULL,
    high      DOUBLE NOT NULL,
    low       DOUBLE NOT NULL,
    close     DOUBLE NOT NULL,
    volume    DOUBLE,
    adj_close DOUBLE
);
"#;

/// The version a fully migrated database reports.
#[cfg(test)]
fn latest_version() -> i64 {
    MIGRATIONS.last().map_or(0, |(v, _)| *v)
}

/// Applies every migration newer than the database's current version. Safe to call on every
/// open: an up-to-date database is left untouched.
pub(super) fn migrate(conn: &mut Connection) -> HbtResult<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_version (
             version    BIGINT    PRIMARY KEY,
             applied_at TIMESTAMP NOT NULL DEFAULT current_timestamp
         );",
    )
    .map_err(db_err("create schema_version"))?;

    let current = current_version(conn)?;
    for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v > current) {
        let tx = conn.transaction().map_err(db_err("begin migration"))?;
        tx.execute_batch(sql).map_err(db_err("apply migration"))?;
        tx.execute(
            "INSERT INTO schema_version (version) VALUES (?)",
            params![version],
        )
        .map_err(db_err("record migration"))?;
        tx.commit().map_err(db_err("commit migration"))?;
    }
    Ok(())
}

pub(super) fn current_version(conn: &Connection) -> HbtResult<i64> {
    conn.query_row(
        "SELECT coalesce(max(version), 0) FROM schema_version",
        [],
        |r| r.get(0),
    )
    .map_err(db_err("read schema_version"))
}

pub(super) fn create_session_tables(conn: &Connection) -> HbtResult<()> {
    conn.execute_batch(SESSION_TABLES)
        .map_err(db_err("create session tables"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use crate::store::fixtures::*;

    #[test]
    fn versions_are_strictly_ascending() {
        assert!(MIGRATIONS.windows(2).all(|w| w[0].0 < w[1].0));
        assert!(latest_version() >= 1);
    }

    #[test]
    fn fresh_in_memory_store_is_at_latest_version() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(
            current_version(&store.conn().unwrap()).unwrap(),
            latest_version()
        );
    }

    #[test]
    fn migrations_are_idempotent_on_reopen() {
        let dir = tempfile::tempdir().unwrap();
        // Nested path also checks that `open` creates the parent directory.
        let path = dir.path().join("nested").join("hbt.duckdb");

        {
            let store = Store::open(&path).unwrap();
            store
                .put(
                    &quote_resp("AAPL", 10.0, provenance("yahoo", "2026-01-02T15:00:00Z")),
                    &quote_req("AAPL"),
                )
                .unwrap();
        }

        let store = Store::open(&path).unwrap();
        assert_eq!(
            current_version(&store.conn().unwrap()).unwrap(),
            latest_version()
        );
        let applied = scalar_i64(&store, "SELECT count(*) FROM schema_version");
        assert_eq!(applied, MIGRATIONS.len() as i64);
        // Data written before the reopen survives it.
        assert_eq!(scalar_i64(&store, "SELECT count(*) FROM quotes"), 1);
        assert!(store.get_any(&quote_req("AAPL")).unwrap().is_some());
    }

    #[test]
    fn v1_database_upgrades_and_its_bars_entries_read_as_misses() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hbt.duckdb");
        {
            // A database as M2 shipped it: only migration 1, with one bars entry and its row.
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE schema_version (
                     version    BIGINT    PRIMARY KEY,
                     applied_at TIMESTAMP NOT NULL DEFAULT current_timestamp
                 );",
            )
            .unwrap();
            conn.execute_batch(V1_CACHE_TABLES).unwrap();
            conn.execute_batch(
                r#"INSERT INTO schema_version (version) VALUES (1);
                   INSERT INTO bars VALUES ('AAPL', '1d', 100, 1, 2, 0.5, 1.5, NULL, NULL,
                       'yahoo', TIMESTAMP '2026-01-02 15:00:00', NULL, 'end_of_day', NULL);
                   INSERT INTO cache_entries VALUES ('bars AAPL 1d range 6mo', 'bars', 'AAPL',
                       '1d', 100, 100, 'yahoo', TIMESTAMP '2026-01-02 15:00:00', NULL,
                       'end_of_day', NULL);"#,
            )
            .unwrap();
        }

        let store = Store::open(&path).unwrap();
        assert_eq!(
            current_version(&store.conn().unwrap()).unwrap(),
            latest_version()
        );
        // Without a stored count the entry can't be checked against its rows, so it is refetched.
        assert!(store.get_any(&bars_req("AAPL")).unwrap().is_none());
    }
}
