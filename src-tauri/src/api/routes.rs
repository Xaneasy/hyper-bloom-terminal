//! Route handlers. Bodies are taken as raw `Bytes` and parsed here (rather than with axum's
//! `Json` / `Query` extractors) so every failure is an `HbtError`-shaped 400, never axum's
//! plain-text rejection.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{Query, State};
use axum::http::header::{CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use chrono::{DateTime, NaiveDate, Utc};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::{ApiError, ApiResult, ApiState};
use crate::commands::export::{
    default_file_name, ensure_stored_is_current, extension, not_saved_error, stored_fetched_at,
};
use crate::error::HbtError;
use crate::model::{Interval, RangeKey, Span};
use crate::request::DataRequest;
use crate::store::{DEFAULT_SQL_LIMIT, ExportFormat};

type S = State<Arc<ApiState>>;
type Params = Result<Query<HashMap<String, String>>, axum::extract::rejection::QueryRejection>;

pub(super) fn routes() -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/health", get(health))
        .route("/v1/capabilities", get(capabilities))
        .route("/v1/query", post(query))
        .route("/v1/quote", get(quote))
        .route("/v1/bars", get(bars))
        .route("/v1/sql", post(sql))
        .route("/v1/export", post(export))
}

/// Taken as a `Result` so an over-limit body (413) is answered in the `HbtError` shape too.
type Body = Result<Bytes, BytesRejection>;

fn parse_body<T: DeserializeOwned>(body: Body) -> ApiResult<T> {
    let bytes = body.map_err(|e| ApiError::of(e.status(), "invalid_request", &e.body_text()))?;
    serde_json::from_slice(&bytes).map_err(|e| ApiError::invalid(format!("invalid JSON body: {e}")))
}

fn params(p: Params) -> ApiResult<HashMap<String, String>> {
    p.map(|Query(m)| m)
        .map_err(|e| ApiError::invalid(e.body_text()))
}

async fn health(State(state): S) -> Json<Value> {
    Json(json!({ "status": "ok", "version": state.version }))
}

async fn capabilities(State(state): S) -> Json<Value> {
    Json(json!(state.service.capabilities()))
}

async fn query(State(state): S, body: Body) -> ApiResult<Response> {
    let req: DataRequest = parse_body(body)?;
    Ok(Json(state.service.query(req).await?).into_response())
}

async fn quote(State(state): S, p: Params) -> ApiResult<Response> {
    let symbol = params(p)?
        .remove("symbol")
        .ok_or_else(|| ApiError::invalid("missing query parameter: symbol"))?;
    let resp = state.service.query(DataRequest::Quote { symbol }).await?;
    Ok(Json(resp).into_response())
}

async fn bars(State(state): S, p: Params) -> ApiResult<Response> {
    let req = bars_request(params(p)?)?;
    Ok(Json(state.service.query(req).await?).into_response())
}

/// `range` and `start`/`end` are exclusive; with neither the range is `6mo`.
pub(super) fn bars_request(mut q: HashMap<String, String>) -> ApiResult<DataRequest> {
    let symbol = q
        .remove("symbol")
        .ok_or_else(|| ApiError::invalid("missing query parameter: symbol"))?;
    let interval = q
        .remove("interval")
        .map_or(Ok(Interval::D1), |s| s.parse())?;
    let span = match (q.remove("range"), q.remove("start"), q.remove("end")) {
        (None, None, None) => Span::Range {
            range: RangeKey::Mo6,
        },
        (Some(range), None, None) => Span::Range {
            range: range.parse()?,
        },
        (None, Some(start), Some(end)) => Span::Between {
            start: parse_time("start", &start)?,
            end: parse_time("end", &end)?,
        },
        (None, _, _) => return Err(ApiError::invalid("start and end must be given together")),
        (Some(_), _, _) => {
            return Err(ApiError::invalid("use either range or start/end, not both"));
        }
    };
    Ok(DataRequest::Bars {
        symbol,
        interval,
        span,
    })
}

/// RFC 3339, or a bare `YYYY-MM-DD` meaning UTC midnight.
fn parse_time(name: &str, raw: &str) -> ApiResult<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw)
        .map(|t| t.with_timezone(&Utc))
        .or_else(|_| {
            NaiveDate::parse_from_str(raw, "%Y-%m-%d")
                .map(|d| d.and_time(chrono::NaiveTime::MIN).and_utc())
        })
        .map_err(|_| {
            ApiError::invalid(format!(
                "{name} must be RFC 3339 or YYYY-MM-DD, got {raw:?}"
            ))
        })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SqlBody {
    sql: String,
    limit: Option<usize>,
}

async fn sql(State(state): S, body: Body) -> ApiResult<Response> {
    let SqlBody { sql, limit } = parse_body(body)?;
    let store = Arc::clone(state.service.store().ok_or_else(store_unavailable)?);
    let result = tokio::task::spawn_blocking(move || {
        store.sql_readonly(&sql, limit.unwrap_or(DEFAULT_SQL_LIMIT))
    })
    .await
    .map_err(|e| HbtError::Internal(format!("sql task failed: {e}")))??;
    Ok(Json(result).into_response())
}

fn store_unavailable() -> HbtError {
    HbtError::Internal("local store unavailable".into())
}

#[derive(Deserialize)]
struct ExportBody {
    req: DataRequest,
    format: ExportFormat,
}

/// Mirrors the `export_data` command: fetch through `query`, require the store to hold that
/// fetch, then COPY to a temp file whose bytes are returned (and the file deleted).
async fn export(State(state): S, body: Body) -> ApiResult<Response> {
    let ExportBody { req, format } = parse_body(body)?;
    let req = req.validate()?;
    if matches!(req, DataRequest::Quotes { .. }) {
        return Err(ApiError::invalid(
            "a quotes batch can't be exported; export one symbol at a time",
        ));
    }
    let store = Arc::clone(state.service.store().ok_or_else(store_unavailable)?);
    let fetched_at = state
        .service
        .query(req.clone())
        .await?
        .provenance()
        .fetched_at;
    let stored_at = stored_fetched_at(Arc::clone(&store), req.clone()).await?;
    ensure_stored_is_current(stored_at, fetched_at)?;

    let name = default_file_name(&req, format);
    let path = std::env::temp_dir().join(format!(
        "hbt-export-{}.{}",
        uuid::Uuid::new_v4().simple(),
        extension(format)
    ));
    let bytes = tokio::task::spawn_blocking(move || {
        let exported = store.export(&req, format, &path);
        let read = exported.and_then(|_| {
            std::fs::read(&path).map_err(|e| HbtError::Internal(format!("read export file: {e}")))
        });
        // Best effort: the export's own result is what the caller needs.
        let _ = std::fs::remove_file(&path);
        read
    })
    .await
    .map_err(|e| HbtError::Internal(format!("export task failed: {e}")))?
    .map_err(|e| match e {
        // The entry was there a moment ago, so "never fetched" can't be the cause.
        HbtError::NotFound(_) => not_saved_error(),
        other => other,
    })?;

    let content_type = match format {
        ExportFormat::Csv => "text/csv",
        ExportFormat::Parquet => "application/vnd.apache.parquet",
        ExportFormat::Json => "application/x-ndjson",
    };
    Ok((
        [
            (CONTENT_TYPE, content_type.to_string()),
            // The name is built from [A-Za-z0-9._-] only (sanitize_file_stem).
            (
                CONTENT_DISPOSITION,
                format!("attachment; filename=\"{name}\""),
            ),
        ],
        bytes,
    )
        .into_response())
}
