//! Local HTTP API (M4 T4.1; contract in docs/CONTRACTS.md). Binds 127.0.0.1 only, every route
//! (health included) needs the per-launch bearer token, and every data route goes through
//! `DataService` exactly like the Tauri commands do.

mod auth;
pub mod discovery;
mod routes;
#[cfg(test)]
mod tests;

use std::future::Future;
use std::io;
use std::net::Ipv4Addr;
use std::sync::Arc;

use axum::Json;
use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use serde_json::json;
use tokio::net::TcpListener;

use crate::error::HbtError;
use crate::service::DataService;

/// Request bodies above this are refused with 413 before they are read.
const MAX_BODY_BYTES: usize = 1024 * 1024;

pub struct ApiState {
    service: Arc<DataService>,
    token: String,
    version: String,
}

impl ApiState {
    pub fn new(service: Arc<DataService>, token: String, version: String) -> Self {
        Self {
            service,
            token,
            version,
        }
    }
}

/// An error response: the `HbtError` wire shape plus the HTTP status it maps to.
pub(crate) struct ApiError {
    status: StatusCode,
    body: serde_json::Value,
}

impl ApiError {
    /// The 401 body is API-level only, so `HbtError` needs no `unauthorized` variant.
    pub(crate) fn unauthorized() -> Self {
        Self::of(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "missing or invalid API token",
        )
    }

    pub(crate) fn of(status: StatusCode, kind: &str, message: &str) -> Self {
        Self {
            status,
            body: json!({ "kind": kind, "message": message, "retryable": false }),
        }
    }

    pub(crate) fn invalid(message: impl AsRef<str>) -> Self {
        HbtError::InvalidRequest(message.as_ref().to_string()).into()
    }
}

pub(crate) fn status_for(err: &HbtError) -> StatusCode {
    match err {
        HbtError::InvalidRequest(_) => StatusCode::BAD_REQUEST,
        HbtError::NotFound(_) => StatusCode::NOT_FOUND,
        HbtError::RateLimited { .. } => StatusCode::TOO_MANY_REQUESTS,
        HbtError::MissingKey(_) | HbtError::NoProvider(_) => StatusCode::SERVICE_UNAVAILABLE,
        HbtError::Network(_) | HbtError::Provider(_) | HbtError::Parse(_) => {
            StatusCode::BAD_GATEWAY
        }
        HbtError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

impl From<HbtError> for ApiError {
    fn from(err: HbtError) -> Self {
        Self {
            status: status_for(&err),
            // Serialize of HbtError cannot fail (plain strings and a bool).
            body: serde_json::to_value(&err).unwrap_or_else(|_| json!({ "kind": err.kind() })),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(self.body)).into_response()
    }
}

pub(crate) type ApiResult<T> = Result<T, ApiError>;

async fn not_found() -> ApiError {
    ApiError::of(StatusCode::NOT_FOUND, "not_found", "no such route")
}

async fn method_not_allowed() -> ApiError {
    ApiError::of(
        StatusCode::METHOD_NOT_ALLOWED,
        "invalid_request",
        "method not allowed for this route",
    )
}

/// All routes behind the token check. No CORS layer on purpose: browsers must not be able to
/// read these responses from another origin.
pub fn router(state: ApiState) -> Router {
    let state = Arc::new(state);
    routes::routes()
        .fallback(not_found)
        .method_not_allowed_fallback(method_not_allowed)
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        // Added last, so it runs first: nothing (not even a 404) is answered without the token.
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            auth::require_token,
        ))
        .with_state(state)
}

/// Loopback only: the API is for local tools, never the network.
pub async fn bind(port: u16) -> io::Result<TcpListener> {
    TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await
}

/// Serves until `shutdown` completes, then lets in-flight requests finish.
pub async fn serve(
    listener: TcpListener,
    state: ApiState,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> io::Result<()> {
    axum::serve(listener, router(state))
        .with_graceful_shutdown(shutdown)
        .await
}
