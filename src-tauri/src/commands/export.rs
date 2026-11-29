//! `export_data`: writes stored data to a file the user picks in a native save dialog.

use std::path::PathBuf;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::error::{HbtError, HbtResult};
use crate::model::Span;
use crate::request::DataRequest;
use crate::service::DataService;
use crate::store::{ExportFormat, Store};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExportResult {
    pub path: String,
    pub rows: u64,
}

/// Resolves `None` when the user cancels the dialog. The write path comes only from the native
/// dialog, never from the webview, so a compromised page can't aim the export at an arbitrary
/// file.
#[tauri::command]
pub async fn export_data(
    app: AppHandle,
    state: State<'_, Arc<DataService>>,
    req: DataRequest,
    format: ExportFormat,
) -> Result<Option<ExportResult>, HbtError> {
    let req = req.validate()?;
    let store = Arc::clone(
        state
            .store()
            .ok_or_else(|| HbtError::Internal("local store unavailable".into()))?,
    );
    // Makes sure the rows are in the store; a cache hit when the panel just showed this data.
    let fetched_at = state.query(req.clone()).await?.provenance().fetched_at;
    // Checked before the dialog so the user isn't asked for a path for an export that would
    // only fail, and because the export reads the store, not this response: a failed
    // write-back leaves an older entry there that would otherwise be exported silently.
    let stored_at = stored_fetched_at(Arc::clone(&store), req.clone()).await?;
    ensure_stored_is_current(stored_at, fetched_at)?;

    let Some(path) = pick_save_path(&app, &req, format).await? else {
        return Ok(None);
    };
    let path = final_export_path(path, extension(format))?;
    let rows = export_blocking(store, req, format, path.clone())
        .await
        .map_err(|err| match err {
            // The entry was there a moment ago, so "never fetched" can't be the cause.
            HbtError::NotFound(_) => not_saved_error(),
            other => other,
        })?;
    Ok(Some(ExportResult {
        path: path.display().to_string(),
        rows,
    }))
}

/// The documented rejection (docs/CONTRACTS.md) when the fetch succeeded but the store doesn't
/// hold it. DataService logs the write-back failure itself.
pub(crate) fn not_saved_error() -> HbtError {
    HbtError::Internal(
        "the data was fetched but the local store could not save it (see logs), \
         so there is nothing to export"
            .into(),
    )
}

/// Ok when the store holds the data `query` just returned (or something newer, from a refresh
/// that landed since). `stored` is the entry's fetched_at, `None` when there is no usable entry.
///
/// Compared in microseconds because that is what the store keeps: a fresh fetch's `Utc::now()`
/// carries nanoseconds the stored copy has lost.
pub fn ensure_stored_is_current(
    stored: Option<DateTime<Utc>>,
    fetched: DateTime<Utc>,
) -> HbtResult<()> {
    match stored {
        Some(at) if at.timestamp_micros() >= fetched.timestamp_micros() => Ok(()),
        _ => Err(not_saved_error()),
    }
}

/// The stored entry's fetched_at. `get_any` also returns `None` when another request has since
/// replaced rows inside the entry's window; that is treated as not stored too, since the export
/// would then not be the rows the panel showed.
pub(crate) async fn stored_fetched_at(
    store: Arc<Store>,
    req: DataRequest,
) -> HbtResult<Option<DateTime<Utc>>> {
    tokio::task::spawn_blocking(move || {
        Ok(store
            .get_any(&req)?
            .map(|resp| resp.provenance().fetched_at))
    })
    .await
    .map_err(|e| HbtError::Internal(format!("store read task failed: {e}")))?
}

/// Uses the plugin's callback API rather than `blocking_save_file`. The plugin already hops to
/// the main thread itself (`run_on_main_thread`, which macOS requires for AppKit panels) and
/// calls back from a helper thread, so a oneshot lets this command await the answer without
/// parking a runtime or blocking-pool thread for as long as the dialog stays open.
async fn pick_save_path(
    app: &AppHandle,
    req: &DataRequest,
    format: ExportFormat,
) -> HbtResult<Option<PathBuf>> {
    let ext = extension(format);
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Export data")
        .set_file_name(default_file_name(req, format))
        .add_filter(filter_name(format), &[ext])
        .save_file(move |picked| {
            // Fails only if the command future was dropped, in which case nobody is waiting.
            let _ = tx.send(picked);
        });
    let picked = rx
        .await
        .map_err(|_| HbtError::Internal("save dialog closed without reporting a result".into()))?;
    picked
        .map(|p| {
            p.into_path().map_err(|e| {
                HbtError::Internal(format!("save dialog returned a non-file path: {e}"))
            })
        })
        .transpose()
}

async fn export_blocking(
    store: Arc<Store>,
    req: DataRequest,
    format: ExportFormat,
    path: PathBuf,
) -> HbtResult<u64> {
    tokio::task::spawn_blocking(move || store.export(&req, format, &path))
        .await
        .map_err(|e| HbtError::Internal(format!("export task failed: {e}")))?
}

/// File extension for `format`. JSON exports are newline-delimited, so they get `.jsonl`: a
/// `.json` name would make tools expect a single JSON document and fail to parse it.
pub fn extension(format: ExportFormat) -> &'static str {
    match format {
        ExportFormat::Csv => "csv",
        ExportFormat::Parquet => "parquet",
        ExportFormat::Json => "jsonl",
    }
}

fn filter_name(format: ExportFormat) -> &'static str {
    match format {
        ExportFormat::Csv => "CSV",
        ExportFormat::Parquet => "Parquet",
        ExportFormat::Json => "JSON Lines",
    }
}

/// A suggested name like `AAPL-bars-1d-6mo.csv`, built from the request so the file says what
/// it holds.
pub fn default_file_name(req: &DataRequest, format: ExportFormat) -> String {
    let stem = match req {
        DataRequest::Quote { symbol } => format!("{symbol}-quote"),
        DataRequest::Quotes { .. } => "quotes".to_string(),
        DataRequest::Bars {
            symbol,
            interval,
            span,
        } => {
            let span = match span {
                Span::Range { range } => range.as_str().to_string(),
                Span::Between { start, end } => {
                    format!("{}-{}", start.format("%Y%m%d"), end.format("%Y%m%d"))
                }
            };
            format!("{symbol}-bars-{}-{span}", interval.as_str())
        }
    };
    format!("{}.{}", sanitize_file_stem(&stem), extension(format))
}

/// Keeps `[A-Za-z0-9._-]` and replaces everything else with `_`, so symbols like `^GSPC` or
/// `EURUSD=X` can't produce path separators or characters some filesystems reject. Leading
/// dots are replaced too, so the name never becomes a hidden file or `..`.
pub fn sanitize_file_stem(raw: &str) -> String {
    let mut out: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let leading_dots = out.len() - out.trim_start_matches('.').len();
    out.replace_range(..leading_dots, &"_".repeat(leading_dots));
    if out.is_empty() {
        out.push_str("export");
    }
    out
}

/// Adds `.ext` when the user typed a name without one (some platforms' save panels don't
/// enforce the filter). An extension the user chose deliberately is kept: the format comes
/// from the request, not the name, so the content is right either way.
pub fn with_extension_if_missing(path: PathBuf, ext: &str) -> PathBuf {
    if path.extension().is_some() {
        path
    } else {
        path.with_extension(ext)
    }
}

/// The path to write for what the dialog returned. The dialog only confirmed overwriting the
/// name the user typed; if adding the extension names a different file that already exists,
/// that file was never confirmed, so refuse rather than replace it silently.
pub fn final_export_path(picked: PathBuf, ext: &str) -> HbtResult<PathBuf> {
    let path = with_extension_if_missing(picked.clone(), ext);
    if path != picked && path.exists() {
        return Err(HbtError::InvalidRequest(format!(
            "{} already exists; export again and pick that file or another name",
            path.display()
        )));
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Delay, Envelope, Interval, Provenance, Quote, RangeKey};
    use crate::request::DataResponse;

    fn bars(symbol: &str, span: Span) -> DataRequest {
        DataRequest::Bars {
            symbol: symbol.into(),
            interval: Interval::D1,
            span,
        }
    }

    fn t(s: &str) -> DateTime<Utc> {
        s.parse().unwrap()
    }

    fn quote_resp(symbol: &str, fetched_at: DateTime<Utc>) -> DataResponse {
        DataResponse::Quote(Envelope::new(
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
            },
            Provenance {
                source: "yahoo".into(),
                fetched_at,
                as_of: None,
                delay: Delay::Delayed { minutes: None },
                cache_hit: false,
            },
        ))
    }

    fn assert_not_saved(result: HbtResult<()>) {
        let err = result.unwrap_err();
        assert_eq!(err.kind(), "internal");
        assert!(err.message().contains("could not save it"), "{err}");
    }

    #[test]
    fn stored_entry_matching_or_newer_than_the_fetch_is_exported() {
        let fetched = t("2026-11-29T15:00:00Z");
        assert!(ensure_stored_is_current(Some(fetched), fetched).is_ok());
        assert!(ensure_stored_is_current(Some(t("2026-11-29T15:00:01Z")), fetched).is_ok());
    }

    #[test]
    fn sub_microsecond_precision_lost_in_the_store_still_matches() {
        let fetched = t("2026-11-29T15:00:00.123456789Z");
        let stored = t("2026-11-29T15:00:00.123456Z");
        assert!(ensure_stored_is_current(Some(stored), fetched).is_ok());
    }

    #[test]
    fn missing_or_older_entry_is_rejected_as_not_saved() {
        let fetched = t("2026-11-29T15:00:00Z");
        assert_not_saved(ensure_stored_is_current(None, fetched));
        assert_not_saved(ensure_stored_is_current(
            Some(t("2026-11-28T15:00:00Z")),
            fetched,
        ));
        assert_not_saved(ensure_stored_is_current(
            Some(t("2026-11-29T14:59:59.999999Z")),
            fetched,
        ));
    }

    #[tokio::test]
    async fn yesterdays_entry_is_not_exported_after_todays_write_back_failed() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let req = DataRequest::Quote {
            symbol: "AAPL".into(),
        };
        // Yesterday's fetch was saved; today's (what `query` returned) was not.
        store
            .put(&quote_resp("AAPL", t("2026-11-28T15:00:00Z")), &req)
            .unwrap();
        let today = t("2026-11-29T15:00:00Z");

        let stored = stored_fetched_at(Arc::clone(&store), req.clone())
            .await
            .unwrap();
        assert_eq!(stored, Some(t("2026-11-28T15:00:00Z")));
        assert_not_saved(ensure_stored_is_current(stored, today));

        // Once today's write-back lands, the same check passes.
        store.put(&quote_resp("AAPL", today), &req).unwrap();
        let stored = stored_fetched_at(Arc::clone(&store), req).await.unwrap();
        assert!(ensure_stored_is_current(stored, today).is_ok());
    }

    #[tokio::test]
    async fn never_stored_request_has_no_entry() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let req = DataRequest::Quote {
            symbol: "MSFT".into(),
        };
        assert_eq!(stored_fetched_at(store, req).await.unwrap(), None);
    }

    #[test]
    fn extensions_per_format() {
        assert_eq!(extension(ExportFormat::Csv), "csv");
        assert_eq!(extension(ExportFormat::Parquet), "parquet");
        assert_eq!(extension(ExportFormat::Json), "jsonl");
    }

    #[test]
    fn bars_range_file_name() {
        let req = bars(
            "AAPL",
            Span::Range {
                range: RangeKey::Mo6,
            },
        );
        assert_eq!(
            default_file_name(&req, ExportFormat::Csv),
            "AAPL-bars-1d-6mo.csv"
        );
    }

    #[test]
    fn bars_between_file_name_uses_dates() {
        let req = bars(
            "SPY",
            Span::Between {
                start: "2026-01-02T00:00:00Z".parse().unwrap(),
                end: "2026-03-31T00:00:00Z".parse().unwrap(),
            },
        );
        assert_eq!(
            default_file_name(&req, ExportFormat::Parquet),
            "SPY-bars-1d-20260102-20260331.parquet"
        );
    }

    #[test]
    fn quote_file_name() {
        let req = DataRequest::Quote {
            symbol: "BRK.B".into(),
        };
        assert_eq!(
            default_file_name(&req, ExportFormat::Json),
            "BRK.B-quote.jsonl"
        );
    }

    #[test]
    fn symbols_with_unsafe_characters_are_sanitized() {
        let req = DataRequest::Quote {
            symbol: "^GSPC/../EURUSD=X".into(),
        };
        let name = default_file_name(&req, ExportFormat::Csv);
        assert_eq!(name, "_GSPC_.._EURUSD_X-quote.csv");
        assert!(!name.contains('/'));
    }

    #[test]
    fn sanitize_never_yields_hidden_or_empty_names() {
        assert_eq!(sanitize_file_stem(".."), "__");
        assert_eq!(sanitize_file_stem(".env"), "_env");
        assert_eq!(sanitize_file_stem(""), "export");
        assert_eq!(sanitize_file_stem("a.b-c_d"), "a.b-c_d");
        assert_eq!(sanitize_file_stem("é"), "_");
    }

    #[test]
    fn extension_added_only_when_missing() {
        assert_eq!(
            with_extension_if_missing(PathBuf::from("/tmp/aapl"), "csv"),
            PathBuf::from("/tmp/aapl.csv")
        );
        assert_eq!(
            with_extension_if_missing(PathBuf::from("/tmp/aapl.txt"), "csv"),
            PathBuf::from("/tmp/aapl.txt")
        );
    }

    #[test]
    fn final_path_refuses_an_unconfirmed_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("aapl.csv"), "keep me").unwrap();

        let err = final_export_path(dir.path().join("aapl"), "csv").unwrap_err();
        assert_eq!(err.kind(), "invalid_request");
        assert!(err.message().contains("already exists"), "{err}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("aapl.csv")).unwrap(),
            "keep me"
        );
    }

    #[test]
    fn final_path_allows_confirmed_or_new_files() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("aapl.csv");
        std::fs::write(&existing, "old").unwrap();
        // The dialog confirmed this exact name, so overwriting it is what the user chose.
        assert_eq!(
            final_export_path(existing.clone(), "csv").unwrap(),
            existing
        );
        assert_eq!(
            final_export_path(dir.path().join("msft"), "csv").unwrap(),
            dir.path().join("msft.csv")
        );
    }
}
