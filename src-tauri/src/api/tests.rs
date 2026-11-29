//! Router tests: requests go through `tower::oneshot`, no socket, a scripted provider and an
//! in-memory store.

use std::sync::Arc;

use async_trait::async_trait;
use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode};
use serde_json::{Value, json};
use tower::ServiceExt;

use super::routes::bars_request;
use super::*;
use crate::error::HbtResult;
use crate::model::{
    Bar, BarSeries, Capability, Delay, Envelope, Interval, Provenance, Quote, RangeKey, Span,
};
use crate::providers::{NoKeys, Provider, ProviderRegistry};
use crate::request::{DataRequest, DataResponse};
use crate::store::Store;

const TOKEN: &str = "0123456789abcdef0123456789abcdef";

/// Answers every symbol except the ones named after an error kind.
struct TestProvider;

#[async_trait]
impl Provider for TestProvider {
    fn id(&self) -> &'static str {
        "test"
    }
    fn name(&self) -> &'static str {
        "Test"
    }
    fn capabilities(&self) -> &[Capability] {
        &Capability::ALL
    }
    async fn fetch(&self, req: &DataRequest) -> HbtResult<DataResponse> {
        let msg = || "scripted".to_string();
        match req.symbol() {
            "NOTFOUND" => return Err(HbtError::NotFound(msg())),
            "RATE" => {
                return Err(HbtError::RateLimited {
                    message: msg(),
                    retry_after_secs: None,
                });
            }
            "KEY" => return Err(HbtError::MissingKey(msg())),
            "NOPROV" => return Err(HbtError::NoProvider(msg())),
            "NET" => return Err(HbtError::Network(msg())),
            "PROV" => return Err(HbtError::Provider(msg())),
            "PARSE" => return Err(HbtError::Parse(msg())),
            "BOOM" => return Err(HbtError::Internal(msg())),
            _ => {}
        }
        let provenance = Provenance::fetched_now("test", None, Delay::Delayed { minutes: None });
        Ok(match req {
            DataRequest::Bars {
                symbol, interval, ..
            } => DataResponse::Bars(Envelope::new(
                BarSeries {
                    symbol: symbol.clone(),
                    interval: *interval,
                    bars: (0..3)
                        .map(|i| Bar {
                            ts: 1_700_000_000 + i * 86_400,
                            open: 1.0,
                            high: 3.0,
                            low: 0.5,
                            close: 2.0 + i as f64,
                            volume: Some(10.0),
                            adj_close: None,
                        })
                        .collect(),
                },
                provenance,
            )),
            other => DataResponse::Quote(Envelope::new(
                Quote {
                    symbol: other.symbol().to_string(),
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
                provenance,
            )),
        })
    }
}

fn app_with(store: Option<Arc<Store>>) -> Router {
    let mut registry = ProviderRegistry::new();
    registry.register(Arc::new(TestProvider), 0).unwrap();
    let service = match store {
        Some(store) => DataService::with_store(registry, Arc::new(NoKeys), store),
        None => DataService::new(registry, Arc::new(NoKeys)),
    };
    router(ApiState::new(
        Arc::new(service),
        TOKEN.into(),
        "9.9.9".into(),
    ))
}

fn app() -> Router {
    app_with(Some(Arc::new(Store::open_in_memory().unwrap())))
}

async fn send(
    app: &Router,
    method: Method,
    path: &str,
    token: Option<&str>,
    body: Option<String>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut req = Request::builder().method(method).uri(path);
    if let Some(t) = token {
        req = req.header("authorization", format!("Bearer {t}"));
    }
    let resp = app
        .clone()
        .oneshot(req.body(Body::from(body.unwrap_or_default())).unwrap())
        .await
        .unwrap();
    let (parts, body) = resp.into_parts();
    let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap();
    (parts.status, parts.headers, bytes.to_vec())
}

async fn get(app: &Router, path: &str) -> (StatusCode, Value) {
    let (status, _, body) = send(app, Method::GET, path, Some(TOKEN), None).await;
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

async fn post(app: &Router, path: &str, body: Value) -> (StatusCode, Value) {
    let (status, _, bytes) =
        send(app, Method::POST, path, Some(TOKEN), Some(body.to_string())).await;
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn assert_error(body: &Value, kind: &str) {
    assert_eq!(body["kind"], kind, "{body}");
    assert!(body["message"].is_string() && body["retryable"].is_boolean());
}

#[tokio::test]
async fn every_route_needs_the_token() {
    let app = app();
    let routes = [
        (Method::GET, "/v1/health"),
        (Method::GET, "/v1/capabilities"),
        (Method::POST, "/v1/query"),
        (Method::GET, "/v1/quote?symbol=AAPL"),
        (Method::GET, "/v1/bars?symbol=AAPL"),
        (Method::POST, "/v1/sql"),
        (Method::POST, "/v1/export"),
        (Method::GET, "/v1/nope"),
    ];
    for (method, path) in routes {
        for token in [None, Some("wrong"), Some(&TOKEN[..31])] {
            let (status, headers, body) = send(&app, method.clone(), path, token, None).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "{method} {path} {token:?}"
            );
            assert_eq!(headers["www-authenticate"], "Bearer");
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({"kind": "unauthorized", "message": "missing or invalid API token",
                       "retryable": false})
            );
        }
    }
    // A non-Bearer scheme with the right secret is still refused.
    let req = Request::builder()
        .uri("/v1/health")
        .header("authorization", format!("Basic {TOKEN}"))
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.clone().oneshot(req).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn health_reports_status_and_version_and_sends_no_cors_headers() {
    let (status, headers, body) = send(&app(), Method::GET, "/v1/health", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"status": "ok", "version": "9.9.9"})
    );
    assert!(
        headers
            .keys()
            .all(|k| !k.as_str().starts_with("access-control"))
    );
}

#[tokio::test]
async fn capabilities_lists_quote_and_bars() {
    let (status, body) = get(&app(), "/v1/capabilities").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body.as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn query_round_trips_a_data_request() {
    let req = DataRequest::Bars {
        symbol: "aapl".into(),
        interval: Interval::D1,
        span: Span::Range {
            range: RangeKey::Y1,
        },
    };
    let (status, body) = post(&app(), "/v1/query", serde_json::to_value(&req).unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let resp: DataResponse = serde_json::from_value(body).unwrap();
    let DataResponse::Bars(env) = resp else {
        panic!("expected bars");
    };
    assert_eq!(env.data.symbol, "AAPL");
    assert_eq!(env.data.bars.len(), 3);
    assert_eq!(env.provenance.source, "test");
}

#[tokio::test]
async fn quote_route_and_batch_query() {
    let app = app();
    let (status, body) = get(&app, "/v1/quote?symbol=msft").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["kind"], "quote");
    assert_eq!(body["data"]["symbol"], "MSFT");

    let (status, body) = post(
        &app,
        "/v1/query",
        json!({"kind": "quotes", "symbols": ["AAPL", "NOTFOUND"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["data"]["items"][1]["error"]["kind"], "not_found");

    assert_error(&get(&app, "/v1/quote").await.1, "invalid_request");
}

#[tokio::test]
async fn bars_params_build_the_request() {
    let q = |s: &str| {
        bars_request(
            s.split('&')
                .filter_map(|kv| kv.split_once('='))
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        )
        .ok()
    };
    let span = |r: Option<DataRequest>| match r.unwrap() {
        DataRequest::Bars { interval, span, .. } => (interval, span),
        _ => panic!("bars"),
    };
    assert_eq!(
        span(q("symbol=A")),
        (
            Interval::D1,
            Span::Range {
                range: RangeKey::Mo6
            }
        )
    );
    assert_eq!(
        span(q("symbol=A&interval=5m&range=1d")),
        (
            Interval::M5,
            Span::Range {
                range: RangeKey::D1
            }
        )
    );
    let (_, between) = span(q("symbol=A&start=2026-01-02&end=2026-02-03T10:00:00+01:00"));
    let Span::Between { start, end } = between else {
        panic!("between")
    };
    assert_eq!(start.to_rfc3339(), "2026-01-02T00:00:00+00:00");
    assert_eq!(end.to_rfc3339(), "2026-02-03T09:00:00+00:00");
}

#[tokio::test]
async fn bars_param_errors_are_400() {
    let app = app();
    for path in [
        "/v1/bars",
        "/v1/bars?symbol=A&interval=7m",
        "/v1/bars?symbol=A&range=3w",
        "/v1/bars?symbol=A&range=1y&start=2026-01-01&end=2026-02-01",
        "/v1/bars?symbol=A&range=1y&start=2026-01-01",
        "/v1/bars?symbol=A&start=2026-01-01",
        "/v1/bars?symbol=A&start=yesterday&end=today",
        "/v1/bars?symbol=A&start=2026-02-01&end=2026-01-01",
    ] {
        let (status, body) = get(&app, path).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
        assert_error(&body, "invalid_request");
    }
    let (status, body) = get(&app, "/v1/bars?symbol=AAPL&interval=1d&range=6mo").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["kind"], "bars");
}

#[test]
fn error_kinds_map_to_the_contract_statuses() {
    let cases = [
        (HbtError::InvalidRequest(String::new()), 400),
        (HbtError::NotFound(String::new()), 404),
        (
            HbtError::RateLimited {
                message: String::new(),
                retry_after_secs: None,
            },
            429,
        ),
        (HbtError::MissingKey(String::new()), 503),
        (HbtError::NoProvider(String::new()), 503),
        (HbtError::Network(String::new()), 502),
        (HbtError::Provider(String::new()), 502),
        (HbtError::Parse(String::new()), 502),
        (HbtError::Internal(String::new()), 500),
    ];
    for (err, status) in cases {
        assert_eq!(status_for(&err).as_u16(), status, "{}", err.kind());
    }
}

#[tokio::test]
async fn provider_errors_come_back_with_status_and_hbt_error_body() {
    let app = app();
    for (symbol, status, kind) in [
        ("NOTFOUND", 404, "not_found"),
        ("RATE", 429, "rate_limited"),
        ("KEY", 503, "missing_key"),
        ("NOPROV", 503, "no_provider"),
        ("NET", 502, "network"),
        ("PROV", 502, "provider"),
        ("PARSE", 502, "parse"),
        ("BOOM", 500, "internal"),
    ] {
        let (got, body) = get(&app, &format!("/v1/quote?symbol={symbol}")).await;
        assert_eq!(got.as_u16(), status, "{symbol}");
        assert_error(&body, kind);
    }
}

#[tokio::test]
async fn malformed_bodies_are_400_in_the_error_shape() {
    let app = app();
    for (path, body) in [
        ("/v1/query", "not json"),
        ("/v1/query", r#"{"kind":"news"}"#),
        ("/v1/sql", r#"{"limit":1}"#),
        ("/v1/sql", r#"{"sql":"SELECT 1","extra":true}"#),
        (
            "/v1/export",
            r#"{"req":{"kind":"quote","symbol":"A"},"format":"xls"}"#,
        ),
    ] {
        let (status, _, bytes) =
            send(&app, Method::POST, path, Some(TOKEN), Some(body.into())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path} {body}");
        assert_error(&serde_json::from_slice(&bytes).unwrap(), "invalid_request");
    }
}

#[tokio::test]
async fn bodies_over_one_mib_are_413() {
    let big = format!(r#"{{"sql":"{}"}}"#, "x".repeat(MAX_BODY_BYTES));
    let (status, _, bytes) = send(&app(), Method::POST, "/v1/sql", Some(TOKEN), Some(big)).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_error(&serde_json::from_slice(&bytes).unwrap(), "invalid_request");
}

#[tokio::test]
async fn unknown_route_is_404_and_wrong_method_is_405() {
    let app = app();
    let (status, body) = get(&app, "/v2/anything").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_error(&body, "not_found");
    let (status, _, bytes) = send(&app, Method::POST, "/v1/health", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    assert_error(&serde_json::from_slice(&bytes).unwrap(), "invalid_request");
}

#[tokio::test]
async fn sql_reads_stored_data_and_rejects_writes() {
    let app = app();
    get(&app, "/v1/bars?symbol=AAPL&interval=1d&range=1y").await;

    let (status, body) = post(
        &app,
        "/v1/sql",
        json!({"sql": "SELECT symbol, close FROM bars ORDER BY ts", "limit": 2}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["columns"][0],
        json!({"name": "symbol", "type": "Utf8"})
    );
    assert_eq!(body["rows"], json!([["AAPL", 2.0], ["AAPL", 3.0]]));
    assert_eq!(body["truncated"], true);

    for sql in ["DELETE FROM bars", "SELECT * FROM read_csv('/etc/hosts')"] {
        let (status, body) = post(&app, "/v1/sql", json!({ "sql": sql })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{sql}");
        assert_error(&body, "invalid_request");
    }
    let (_, body) = post(&app, "/v1/sql", json!({"sql": "SELECT count(*) FROM bars"})).await;
    assert_eq!(body["rows"], json!([[3]]));
}

#[tokio::test]
async fn sql_and_export_without_a_store_are_500() {
    let app = app_with(None);
    let (status, body) = post(&app, "/v1/sql", json!({"sql": "SELECT 1"})).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(body["message"], "local store unavailable");
    let (status, body) = post(
        &app,
        "/v1/export",
        json!({"req": {"kind": "quote", "symbol": "A"}, "format": "csv"}),
    )
    .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(body["message"], "local store unavailable");
}

#[tokio::test]
async fn export_returns_the_file_bytes_with_headers() {
    let app = app();
    let body = json!({
        "req": {"kind": "bars", "symbol": "aapl", "interval": "1d",
                "span": {"kind": "range", "range": "6mo"}},
        "format": "csv"
    });
    let (status, headers, bytes) = send(
        &app,
        Method::POST,
        "/v1/export",
        Some(TOKEN),
        Some(body.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["content-type"], "text/csv");
    assert_eq!(
        headers["content-disposition"],
        "attachment; filename=\"AAPL-bars-1d-6mo.csv\""
    );
    let text = String::from_utf8(bytes).unwrap();
    let mut lines = text.lines();
    assert!(lines.next().unwrap().starts_with("symbol,interval,ts,open"));
    assert_eq!(lines.count(), 3);

    for (format, mime) in [
        ("parquet", "application/vnd.apache.parquet"),
        ("json", "application/x-ndjson"),
    ] {
        let mut body = body.clone();
        body["format"] = format.into();
        let (status, headers, bytes) = send(
            &app,
            Method::POST,
            "/v1/export",
            Some(TOKEN),
            Some(body.to_string()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{format}");
        assert_eq!(headers["content-type"], mime);
        assert!(!bytes.is_empty());
    }

    // A batch has nothing to export, and a provider failure passes straight through.
    let (status, body) = post(
        &app,
        "/v1/export",
        json!({"req": {"kind": "quotes", "symbols": ["A"]}, "format": "csv"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _) = post(
        &app,
        "/v1/export",
        json!({"req": {"kind": "quote", "symbol": "NOTFOUND"}, "format": "csv"}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn serve_answers_over_a_real_loopback_socket_and_shuts_down() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = bind(0).await.unwrap();
    let addr = listener.local_addr().unwrap();
    assert!(addr.ip().is_loopback());
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let state = ApiState::new(
        Arc::new(DataService::new(ProviderRegistry::new(), Arc::new(NoKeys))),
        TOKEN.into(),
        "1".into(),
    );
    let server = tokio::spawn(serve(listener, state, async {
        let _ = stopped.await;
    }));

    let mut sock = tokio::net::TcpStream::connect(addr).await.unwrap();
    let head = format!(
        "GET /v1/health HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\nConnection: close\r\n\r\n"
    );
    sock.write_all(head.as_bytes()).await.unwrap();
    let mut out = String::new();
    sock.read_to_string(&mut out).await.unwrap();
    assert!(out.starts_with("HTTP/1.1 200"), "{out}");

    stop.send(()).unwrap();
    server.await.unwrap().unwrap();
}
