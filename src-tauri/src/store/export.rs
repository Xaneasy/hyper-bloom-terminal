//! Export the rows a cache entry covers to a file with DuckDB `COPY ... TO`.

use std::path::Path;

use duckdb::params;
use serde::{Deserialize, Serialize};

use super::cache::{load_entry, request_key};
use super::{Store, db_err};
use crate::error::{HbtError, HbtResult};
use crate::request::DataRequest;

/// File format for `Store::export`. JSON is newline-delimited (one object per line, DuckDB's
/// default), which streams well and loads directly with pandas / polars `read_json(lines=True)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportFormat {
    Csv,
    Parquet,
    Json,
}

impl ExportFormat {
    fn copy_options(self) -> &'static str {
        match self {
            ExportFormat::Csv => "FORMAT csv, HEADER true",
            ExportFormat::Parquet => "FORMAT parquet",
            ExportFormat::Json => "FORMAT json",
        }
    }
}

impl Store {
    /// Writes the rows the cache entry for `req` covers (the same selection `get_any` serves),
    /// provenance columns included, to `path`. Returns the number of rows written.
    /// Timestamp columns are UTC. Errors with `NotFound` if `req` was never fetched.
    pub fn export(&self, req: &DataRequest, format: ExportFormat, path: &Path) -> HbtResult<u64> {
        if matches!(req, DataRequest::Quotes { .. }) {
            return Err(quotes_not_exportable());
        }
        let target = sql_string_literal(path)?;
        let key = request_key(req);

        let mut conn = self.conn()?;
        let entry = load_entry(&conn, &key)?.ok_or_else(|| {
            HbtError::NotFound(format!(
                "nothing stored for {key}: it was never fetched, or the local store could not \
                 save it (see logs)"
            ))
        })?;

        // COPY can't take bound parameters, so user-supplied values never go into its SQL:
        // the selection is materialized into a TEMP table with a normal parameterized INSERT,
        // and the only interpolated value is the path, escaped as a string literal.
        let tx = conn.transaction().map_err(db_err("begin export"))?;
        let rows = match req {
            DataRequest::Quotes { .. } => return Err(quotes_not_exportable()),
            DataRequest::Quote { symbol } => {
                tx.execute_batch(
                    "CREATE OR REPLACE TEMP TABLE hbt_export AS SELECT * FROM quotes WHERE false",
                )
                .map_err(db_err("create export table"))?;
                tx.execute(
                    "INSERT INTO hbt_export SELECT * FROM quotes WHERE symbol = ?",
                    params![symbol],
                )
                .map_err(db_err("select quote for export"))?
            }
            DataRequest::Bars {
                symbol, interval, ..
            } => {
                tx.execute_batch(
                    "CREATE OR REPLACE TEMP TABLE hbt_export AS SELECT * FROM bars WHERE false",
                )
                .map_err(db_err("create export table"))?;
                match (entry.first_ts, entry.last_ts) {
                    (Some(first), Some(last)) => tx
                        .execute(
                            r#"INSERT INTO hbt_export SELECT * FROM bars
                               WHERE symbol = ? AND "interval" = ? AND ts BETWEEN ? AND ?
                               ORDER BY ts"#,
                            params![symbol, interval.as_str(), first, last],
                        )
                        .map_err(db_err("select bars for export"))?,
                    // An empty series still exports a valid (header-only / empty) file.
                    _ => 0,
                }
            }
        };

        let order = match req {
            DataRequest::Quote { .. } | DataRequest::Quotes { .. } => "",
            DataRequest::Bars { .. } => " ORDER BY ts",
        };
        tx.execute_batch(&format!(
            "COPY (SELECT * FROM hbt_export{order}) TO {target} ({})",
            format.copy_options()
        ))
        .map_err(|e| HbtError::Internal(format!("store: write export {}: {e}", path.display())))?;
        tx.execute_batch("DROP TABLE hbt_export")
            .map_err(db_err("drop export table"))?;
        tx.commit().map_err(db_err("commit export"))?;

        u64::try_from(rows)
            .map_err(|_| HbtError::Internal(format!("store: export row count overflow: {rows}")))
    }
}

/// Batches have no stored rows of their own; each symbol is exported as its own quote.
fn quotes_not_exportable() -> HbtError {
    HbtError::InvalidRequest(
        "export one symbol at a time: a quotes batch has no stored rows".into(),
    )
}

/// Renders a path as a DuckDB single-quoted string literal. Inside one, the only special
/// character is `'` (doubled to escape; backslashes are literal), so this cannot break out of
/// the literal. NUL is rejected because the C API would truncate the SQL at it.
fn sql_string_literal(path: &Path) -> HbtResult<String> {
    let s = path.to_str().ok_or_else(|| {
        HbtError::InvalidRequest(format!(
            "export path is not valid UTF-8: {}",
            path.display()
        ))
    })?;
    if s.is_empty() {
        return Err(HbtError::InvalidRequest("export path is empty".into()));
    }
    if s.contains('\0') {
        return Err(HbtError::InvalidRequest(
            "export path contains a NUL byte".into(),
        ));
    }
    Ok(format!("'{}'", s.replace('\'', "''")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::fixtures::*;
    use duckdb::Connection;
    use serde_json::json;

    fn store_with_bars() -> Store {
        let store = Store::open_in_memory().unwrap();
        store
            .put(
                &bars_resp(
                    "AAPL",
                    vec![bar(100, 1.0), bar(200, 2.0), bar(300, 3.0)],
                    provenance("yahoo", "2026-01-02T15:00:00Z"),
                ),
                &bars_req("AAPL"),
            )
            .unwrap();
        store
    }

    /// Re-reads an exported file with a separate DuckDB connection: (row count, rows whose
    /// `source` is "yahoo").
    fn read_back(reader: &str, path: &Path) -> (i64, i64) {
        let lit = sql_string_literal(path).unwrap();
        Connection::open_in_memory()
            .unwrap()
            .query_row(
                &format!(
                    "SELECT count(*), count(*) FILTER (WHERE source = 'yahoo') FROM {reader}({lit})"
                ),
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
    }

    #[test]
    fn export_format_wire_strings() {
        for (f, s) in [
            (ExportFormat::Csv, "csv"),
            (ExportFormat::Parquet, "parquet"),
            (ExportFormat::Json, "json"),
        ] {
            assert_eq!(serde_json::to_value(f).unwrap(), json!(s));
            assert_eq!(serde_json::from_value::<ExportFormat>(json!(s)).unwrap(), f);
        }
    }

    #[test]
    fn exports_bars_to_all_formats_with_provenance() {
        let store = store_with_bars();
        let dir = tempfile::tempdir().unwrap();
        for (format, file, reader) in [
            (ExportFormat::Csv, "bars.csv", "read_csv_auto"),
            (ExportFormat::Parquet, "bars.parquet", "read_parquet"),
            (ExportFormat::Json, "bars.json", "read_json_auto"),
        ] {
            let path = dir.path().join(file);
            let written = store.export(&bars_req("AAPL"), format, &path).unwrap();
            assert_eq!(written, 3, "{format:?}");
            assert_eq!(read_back(reader, &path), (3, 3), "{format:?}");
        }
    }

    #[test]
    fn exported_rows_are_ordered_and_carry_fetched_at() {
        let store = store_with_bars();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bars.parquet");
        store
            .export(&bars_req("AAPL"), ExportFormat::Parquet, &path)
            .unwrap();
        let lit = sql_string_literal(&path).unwrap();
        let (ts, fetched_at): (String, String) = Connection::open_in_memory()
            .unwrap()
            .query_row(
                &format!(
                    "SELECT string_agg(ts::VARCHAR, ','), any_value(fetched_at::VARCHAR)
                     FROM read_parquet({lit})"
                ),
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(ts, "100,200,300");
        assert_eq!(fetched_at, "2026-01-02 15:00:00");
    }

    #[test]
    fn exports_a_quote() {
        let store = Store::open_in_memory().unwrap();
        store
            .put(
                &quote_resp("MSFT", 10.0, provenance("yahoo", "2026-01-02T15:00:00Z")),
                &quote_req("MSFT"),
            )
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("quote.csv");
        let written = store
            .export(&quote_req("MSFT"), ExportFormat::Csv, &path)
            .unwrap();
        assert_eq!(written, 1);
        assert_eq!(read_back("read_csv_auto", &path), (1, 1));
    }

    #[test]
    fn path_with_single_quote_works() {
        let store = store_with_bars();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("it's my bars'; DROP TABLE bars; --.csv");
        let written = store
            .export(&bars_req("AAPL"), ExportFormat::Csv, &path)
            .unwrap();
        assert_eq!(written, 3);
        assert!(path.exists());
        assert_eq!(read_back("read_csv_auto", &path), (3, 3));
        assert_eq!(scalar_i64(&store, "SELECT count(*) FROM bars"), 3);
    }

    #[test]
    fn export_of_unknown_request_is_not_found() {
        let store = Store::open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("none.csv");
        let err = store
            .export(&bars_req("NOPE"), ExportFormat::Csv, &path)
            .unwrap_err();
        assert_eq!(err.kind(), "not_found");
        assert!(
            err.message().contains("could not save it (see logs)"),
            "{err}"
        );
        assert!(!path.exists());
    }

    #[test]
    fn rejects_nul_and_empty_paths() {
        assert_eq!(
            sql_string_literal(Path::new("a\0b.csv"))
                .unwrap_err()
                .kind(),
            "invalid_request"
        );
        assert_eq!(
            sql_string_literal(Path::new("")).unwrap_err().kind(),
            "invalid_request"
        );
        assert_eq!(
            sql_string_literal(Path::new("/tmp/it's.csv")).unwrap(),
            "'/tmp/it''s.csv'"
        );
    }
}
