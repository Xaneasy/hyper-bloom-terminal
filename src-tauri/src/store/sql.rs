//! Read-only SQL over the local store (M4 T4.2, the `/v1/sql` route; contract in
//! docs/CONTRACTS.md). DuckDB can read files and the network from plain SQL, so the query is
//! parsed to JSON with `json_serialize_sql` first and only a SELECT that touches nothing but
//! existing tables/views passes.

use std::collections::HashSet;

use chrono::{DateTime, NaiveDate, SecondsFormat};
use duckdb::types::Value;
use serde::Serialize;
use serde_json::Value as Json;

use super::Store;
use crate::error::{HbtError, HbtResult};

pub const DEFAULT_SQL_LIMIT: usize = 10_000;
pub const MAX_SQL_LIMIT: usize = 100_000;
/// Approximate cap on the serialized result size; the row cap alone lets wide rows balloon.
const MAX_SQL_BYTES: usize = 64 * 1024 * 1024;

/// Table functions that cannot reach outside the process.
const ALLOWED_TABLE_FUNCTIONS: [&str; 3] = ["range", "generate_series", "unnest"];

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SqlColumn {
    pub name: String,
    /// The column's Arrow type name (e.g. `Int64`, `Float64`, `Utf8`, `Timestamp(µs)`).
    #[serde(rename = "type")]
    pub type_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SqlResult {
    pub columns: Vec<SqlColumn>,
    pub rows: Vec<Vec<Json>>,
    pub truncated: bool,
}

impl Store {
    /// Runs one read-only SELECT (or WITH ... SELECT) and returns at most `limit` rows
    /// (clamped to 1..=`MAX_SQL_LIMIT`); `truncated` says more existed. Anything that is not a
    /// single SELECT over existing tables/views is `InvalidRequest`.
    ///
    /// shortcut: the query runs while holding the store mutex and has no timeout, so a slow
    /// query blocks cache reads and writes; upgrade to a second read connection plus
    /// `duckdb_interrupt` if long queries start stalling panels.
    pub fn sql_readonly(&self, sql: &str, limit: usize) -> HbtResult<SqlResult> {
        self.sql_capped(sql, limit, MAX_SQL_BYTES)
    }

    fn sql_capped(&self, sql: &str, limit: usize, max_bytes: usize) -> HbtResult<SqlResult> {
        let limit = limit.clamp(1, MAX_SQL_LIMIT);
        let sql = sql.trim().trim_end_matches(';').trim_end();
        let mut conn = self.conn()?;

        let ast = parse_select(&conn, sql)?;
        let tables = catalog_names(&conn)?;
        check_ast(&ast, &tables)?;

        // The cap is part of the SQL so DuckDB stops early instead of materializing a huge
        // result first. The newline ends a trailing `--` comment in the user's text.
        let capped = format!("SELECT * FROM (\n{sql}\n) AS hbt_sql LIMIT {}", limit + 1);
        // Dropped without commit, so even if the checks above missed a writer nothing persists.
        let tx = conn.transaction().map_err(super::db_err("begin sql"))?;
        let invalid = |e: duckdb::Error| HbtError::InvalidRequest(e.to_string());
        let mut stmt = tx.prepare(&capped).map_err(invalid)?;
        let mut rows = stmt.query([]).map_err(invalid)?;
        let mut out = Vec::new();
        let (mut bytes, mut too_big) = (0, false);
        while let Some(row) = rows.next().map_err(invalid)? {
            let vals = (0..row.as_ref().column_count())
                .map(|i| row.get::<_, Value>(i).map(json_value).map_err(invalid))
                .collect::<HbtResult<Vec<_>>>()?;
            bytes += vals.iter().map(|v| v.to_string().len()).sum::<usize>();
            out.push(vals);
            if bytes > max_bytes {
                too_big = true;
                break;
            }
        }
        let stmt = rows.as_ref().ok_or_else(|| {
            HbtError::Internal("store: sql statement vanished after execution".into())
        })?;
        let columns = stmt
            .column_names()
            .into_iter()
            .enumerate()
            .map(|(i, name)| SqlColumn {
                name,
                type_name: stmt.column_type(i).to_string(),
            })
            .collect();
        let truncated = too_big || out.len() > limit;
        out.truncate(limit);
        Ok(SqlResult {
            columns,
            rows: out,
            truncated,
        })
    }
}

/// DuckDB's own parse of `sql`: the statement list as JSON, or `InvalidRequest` with DuckDB's
/// message for parse errors and non-SELECT statements.
fn parse_select(conn: &duckdb::Connection, sql: &str) -> HbtResult<Json> {
    let text: String = conn
        .query_row("SELECT json_serialize_sql(?)", [sql], |r| r.get(0))
        .map_err(|e| HbtError::Internal(format!("store: json_serialize_sql: {e}")))?;
    let ast: Json = serde_json::from_str(&text)?;
    if ast["error"].as_bool() == Some(true) {
        let msg = ast["error_message"]
            .as_str()
            .unwrap_or("not a SELECT query");
        return Err(HbtError::InvalidRequest(msg.to_string()));
    }
    match ast["statements"].as_array().map(Vec::len) {
        Some(1) => Ok(ast),
        _ => Err(HbtError::InvalidRequest(
            "exactly one SELECT statement is allowed".into(),
        )),
    }
}

/// Lowercased names of every existing table and view.
fn catalog_names(conn: &duckdb::Connection) -> HbtResult<HashSet<String>> {
    let err = |e: duckdb::Error| HbtError::Internal(format!("store: read catalog: {e}"));
    let mut stmt = conn
        .prepare(
            "SELECT lower(table_name) FROM duckdb_tables() \
             UNION SELECT lower(view_name) FROM duckdb_views()",
        )
        .map_err(err)?;
    stmt.query_map([], |r| r.get::<_, String>(0))
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)
}

/// Walks the whole AST (subqueries and expressions included) rejecting table functions that
/// are not allowed and table references that are not an existing table/view or a CTE.
fn check_ast(ast: &Json, tables: &HashSet<String>) -> HbtResult<()> {
    let mut ctes = HashSet::new();
    collect_ctes(ast, &mut ctes);
    check_node(ast, tables, &ctes)
}

fn collect_ctes(node: &Json, out: &mut HashSet<String>) {
    match node {
        Json::Object(map) => {
            if let Some(entries) = map.get("cte_map").and_then(|m| m["map"].as_array()) {
                for key in entries.iter().filter_map(|e| e["key"].as_str()) {
                    // Only plain identifiers: a CTE named like a file ("x.csv") must not
                    // legitimize `FROM 'x.csv'` in a scope where that CTE is not visible.
                    if key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                        out.insert(key.to_lowercase());
                    }
                }
            }
            map.values().for_each(|v| collect_ctes(v, out));
        }
        Json::Array(items) => items.iter().for_each(|v| collect_ctes(v, out)),
        _ => {}
    }
}

fn check_node(node: &Json, tables: &HashSet<String>, ctes: &HashSet<String>) -> HbtResult<()> {
    match node {
        Json::Object(map) => {
            match map.get("type").and_then(Json::as_str) {
                Some("TABLE_FUNCTION") => {
                    let name = map["function"]["function_name"].as_str().unwrap_or("");
                    if !ALLOWED_TABLE_FUNCTIONS.contains(&name.to_lowercase().as_str()) {
                        return Err(HbtError::InvalidRequest(format!(
                            "table function {name:?} is not allowed (only range, generate_series, \
                             unnest)"
                        )));
                    }
                }
                Some("BASE_TABLE") => {
                    let name = map["table_name"].as_str().unwrap_or("").to_lowercase();
                    if !tables.contains(&name) && !ctes.contains(&name) {
                        return Err(HbtError::InvalidRequest(format!(
                            "{name:?} is not a table or view in the local store"
                        )));
                    }
                }
                Some("SHOW_REF") => {
                    return Err(HbtError::InvalidRequest("SHOW is not allowed".into()));
                }
                _ => {}
            }
            map.values().try_for_each(|v| check_node(v, tables, ctes))
        }
        Json::Array(items) => items.iter().try_for_each(|v| check_node(v, tables, ctes)),
        _ => Ok(()),
    }
}

/// Contract mapping: numbers, booleans, strings and null stay JSON; NaN/inf become null;
/// TIMESTAMP is RFC 3339 UTC, DATE is YYYY-MM-DD.
// shortcut: nested and exotic types (lists, structs, intervals, blobs, times) use the Rust
// debug text instead of DuckDB's own; upgrade by casting such columns to VARCHAR in SQL.
fn json_value(v: Value) -> Json {
    let float = |f: f64| serde_json::Number::from_f64(f).map_or(Json::Null, Json::Number);
    match v {
        Value::Null => Json::Null,
        Value::Boolean(b) => b.into(),
        Value::TinyInt(i) => i.into(),
        Value::SmallInt(i) => i.into(),
        Value::Int(i) => i.into(),
        Value::BigInt(i) => i.into(),
        Value::UTinyInt(i) => i.into(),
        Value::USmallInt(i) => i.into(),
        Value::UInt(i) => i.into(),
        Value::UBigInt(i) => i.into(),
        Value::HugeInt(i) => i64::try_from(i).map_or_else(|_| i.to_string().into(), Json::from),
        Value::UHugeInt(i) => u64::try_from(i).map_or_else(|_| i.to_string().into(), Json::from),
        Value::Float(f) => float(f64::from(f)),
        Value::Double(f) => float(f),
        Value::Decimal(d) => d.to_string().into(),
        Value::Text(s) | Value::Enum(s) => s.into(),
        Value::Timestamp(unit, t) => DateTime::from_timestamp_micros(unit.to_micros(t))
            .map_or(Json::Null, |dt| {
                dt.to_rfc3339_opts(SecondsFormat::AutoSi, true).into()
            }),
        Value::Date32(days) => NaiveDate::from_num_days_from_ce_opt(days + 719_163)
            .map_or(Json::Null, |d| d.format("%Y-%m-%d").to_string().into()),
        other => format!("{other:?}").into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::fixtures::*;
    use serde_json::json;

    fn store_with_bars(n: i64) -> Store {
        let store = Store::open_in_memory().unwrap();
        let bars = (0..n).map(|i| bar(100 + i, 10.0 + i as f64)).collect();
        store
            .put(
                &bars_resp("AAPL", bars, provenance("yahoo", "2026-01-02T15:00:00Z")),
                &bars_req("AAPL"),
            )
            .unwrap();
        store
    }

    fn rejected(store: &Store, sql: &str) -> String {
        let err = store.sql_readonly(sql, 10).unwrap_err();
        assert_eq!(err.kind(), "invalid_request", "{sql}: {err}");
        err.message().to_string()
    }

    #[test]
    fn select_from_bars_returns_columns_and_rows() {
        let store = store_with_bars(3);
        let res = store
            .sql_readonly("SELECT ts, close FROM bars ORDER BY ts", 10)
            .unwrap();
        let names: Vec<_> = res.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["ts", "close"]);
        assert_eq!(res.rows[0], [json!(100), json!(10.0)]);
        assert_eq!(res.rows.len(), 3);
        assert!(!res.truncated);
    }

    #[test]
    fn rows_are_capped_and_flagged_truncated() {
        let store = store_with_bars(5);
        let res = store
            .sql_readonly("SELECT ts FROM bars ORDER BY ts", 2)
            .unwrap();
        assert_eq!(res.rows, [[json!(100)], [json!(101)]]);
        assert!(res.truncated);
        // Exactly `limit` rows is not truncated; limit 0 is clamped up to 1.
        assert!(
            !store
                .sql_readonly("SELECT ts FROM bars", 5)
                .unwrap()
                .truncated
        );
        assert_eq!(
            store
                .sql_readonly("SELECT ts FROM bars", 0)
                .unwrap()
                .rows
                .len(),
            1
        );
        // The max clamp applies to the SQL cap too.
        let big = store
            .sql_readonly("SELECT * FROM range(200000)", usize::MAX)
            .unwrap();
        assert_eq!(big.rows.len(), MAX_SQL_LIMIT);
        assert!(big.truncated);
    }

    #[test]
    fn rows_are_capped_by_size_too() {
        let store = Store::open_in_memory().unwrap();
        let sql = "SELECT repeat('x', 1000) FROM range(1000)";
        let res = store.sql_capped(sql, 10_000, 10_000).unwrap();
        assert!(res.truncated);
        assert!(res.rows.len() < 100);
        assert!(!store.sql_capped(sql, 10_000, usize::MAX).unwrap().truncated);
    }

    #[test]
    fn empty_result_still_reports_columns() {
        let store = Store::open_in_memory().unwrap();
        let res = store
            .sql_readonly("SELECT symbol, price FROM quotes", 10)
            .unwrap();
        assert!(res.rows.is_empty());
        assert_eq!(res.columns.len(), 2);
    }

    #[test]
    fn with_clause_trailing_semicolon_and_comment_work() {
        let store = store_with_bars(2);
        let res = store
            .sql_readonly(
                "WITH x AS (SELECT ts FROM bars) SELECT count(*) FROM x ;",
                10,
            )
            .unwrap();
        assert_eq!(res.rows, [[json!(2)]]);
        let res = store.sql_readonly("SELECT 1 -- note", 10).unwrap();
        assert_eq!(res.rows, [[json!(1)]]);
    }

    #[test]
    fn allowed_table_functions_and_catalog_views_work() {
        let store = Store::open_in_memory().unwrap();
        for sql in [
            "SELECT * FROM range(3)",
            "SELECT * FROM generate_series(1, 3)",
            "SELECT * FROM unnest([1, 2])",
            "SELECT table_name FROM information_schema.tables",
        ] {
            store
                .sql_readonly(sql, 10)
                .unwrap_or_else(|e| panic!("{sql}: {e}"));
        }
    }

    #[test]
    fn writes_and_other_statements_are_rejected() {
        let store = store_with_bars(1);
        for sql in [
            "INSERT INTO bars SELECT * FROM bars",
            "DELETE FROM bars",
            "UPDATE bars SET close = 0",
            "DROP TABLE bars",
            "CREATE TABLE t AS SELECT 1",
            "COPY bars TO '/tmp/hbt-sql-test.csv'",
            "ATTACH '/tmp/hbt-sql-test.db'",
            "PRAGMA database_list",
            "SET threads = 1",
            "INSTALL httpfs",
            "",
            "garbage",
        ] {
            rejected(&store, sql);
        }
        assert_eq!(scalar_i64(&store, "SELECT count(*) FROM bars"), 1);
    }

    #[test]
    fn multiple_statements_are_rejected() {
        let store = store_with_bars(1);
        rejected(&store, "SELECT 1; SELECT 2");
        rejected(&store, "SELECT 1; DELETE FROM bars");
        assert_eq!(scalar_i64(&store, "SELECT count(*) FROM bars"), 1);
    }

    #[test]
    fn file_and_network_access_is_rejected() {
        let store = store_with_bars(1);
        for sql in [
            "SELECT * FROM '/etc/hosts'",
            "SELECT * FROM 'x.csv'",
            "SELECT * FROM read_csv('/etc/hosts')",
            "SELECT * FROM read_text('/etc/hosts')",
            "SELECT * FROM glob('/*')",
            "SELECT * FROM duckdb_settings()",
            "SELECT * FROM (SELECT * FROM read_csv('/etc/hosts'))",
            "SELECT (SELECT count(*) FROM read_csv('/etc/hosts'))",
            "WITH x AS (SELECT * FROM read_csv('/etc/hosts')) SELECT * FROM x",
            "SELECT * FROM bars WHERE ts IN (SELECT 1 FROM '/etc/hosts')",
            "SELECT * FROM nope",
        ] {
            rejected(&store, sql);
        }
    }

    #[test]
    fn a_cte_named_like_a_file_does_not_unlock_that_file() {
        let store = store_with_bars(1);
        rejected(
            &store,
            r#"SELECT * FROM '/etc/hosts' WHERE EXISTS (WITH "/etc/hosts" AS (SELECT 1) SELECT 1)"#,
        );
    }

    #[test]
    fn syntax_errors_carry_duckdbs_message() {
        let store = store_with_bars(1);
        assert!(!rejected(&store, "SELEC 1").is_empty());
        // Parses fine but fails to bind: still the caller's mistake.
        rejected(&store, "SELECT no_such_column FROM bars");
    }

    #[test]
    fn nothing_persists_and_the_store_still_works_after() {
        let store = store_with_bars(1);
        let before = scalar_i64(&store, "SELECT count(*) FROM bars");
        store.sql_readonly("SELECT * FROM bars", 10).unwrap();
        let _ = store.sql_readonly("DELETE FROM bars", 10);
        assert_eq!(scalar_i64(&store, "SELECT count(*) FROM bars"), before);
        // No transaction left open: the writer paths still work.
        store
            .put(
                &quote_resp("AAPL", 1.0, provenance("yahoo", "2026-01-02T15:00:00Z")),
                &quote_req("AAPL"),
            )
            .unwrap();
    }

    #[test]
    fn values_map_per_contract() {
        let store = Store::open_in_memory().unwrap();
        let res = store
            .sql_readonly(
                "SELECT 1::INTEGER, 2.5::DOUBLE, 'nan'::DOUBLE, 'inf'::DOUBLE, true, 'hi', NULL, \
                 TIMESTAMP '2026-01-02 15:04:05.5', DATE '2026-01-02', 1.5::DECIMAL(4,1), \
                 (2^70)::HUGEINT",
                10,
            )
            .unwrap();
        assert_eq!(
            res.rows[0],
            [
                json!(1),
                json!(2.5),
                Json::Null,
                Json::Null,
                json!(true),
                json!("hi"),
                Json::Null,
                json!("2026-01-02T15:04:05.500Z"),
                json!("2026-01-02"),
                json!("1.5"),
                json!("1180591620717411303424"),
            ]
        );
    }

    #[test]
    fn stored_timestamps_render_as_utc() {
        let store = store_with_bars(1);
        let res = store
            .sql_readonly("SELECT fetched_at FROM bars", 10)
            .unwrap();
        assert_eq!(res.rows, [[json!("2026-01-02T15:00:00Z")]]);
    }
}
