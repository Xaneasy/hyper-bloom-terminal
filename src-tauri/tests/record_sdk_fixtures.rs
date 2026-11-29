//! Records the local API's exact HTTP responses into sdk/python/tests/fixtures/*.json for the
//! Python SDK tests. Ignored by default; run it with ./scripts/record_sdk_fixtures.sh.
//!
//! Nothing here is invented: the real `api::router` runs over a real `DataService` whose Yahoo
//! provider parses the REAL recorded Yahoo responses in tests/fixtures/yahoo, served from a
//! loopback test server (so no internet and no keychain are involved).

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Method, Request};
use hyper_bloom_terminal_lib::api::{ApiState, router};
use hyper_bloom_terminal_lib::net::HttpClient;
use hyper_bloom_terminal_lib::providers::yahoo::YahooProvider;
use hyper_bloom_terminal_lib::providers::{NoKeys, ProviderRegistry};
use hyper_bloom_terminal_lib::service::{DataService, YAHOO_PRIORITY};
use hyper_bloom_terminal_lib::store::Store;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tower::ServiceExt;

const AAPL_1D_5M: &str = include_str!("fixtures/yahoo/aapl_1d_5m.json");
const AAPL_1Y_1D: &str = include_str!("fixtures/yahoo/aapl_1y_1d.json");
const INVALID_SYMBOL: &str = include_str!("fixtures/yahoo/invalid_symbol.json");

const TOKEN: &str = "0123456789abcdef0123456789abcdef";

/// Replays the recorded Yahoo bodies: the unknown symbol is a 404, an intraday request gets the
/// 5m recording, everything else the 1y daily one.
async fn fake_yahoo() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let (mut sock, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0_u8; 1024];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match sock.read(&mut chunk).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let head = String::from_utf8_lossy(&buf);
                let line = head.lines().next().unwrap_or_default();
                let (status, body) = if line.contains("ZZZZNOTREAL") {
                    ("404 Not Found", INVALID_SYMBOL)
                } else if line.contains("interval=5m") {
                    ("200 OK", AAPL_1D_5M)
                } else {
                    ("200 OK", AAPL_1Y_1D)
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            });
        }
    });
    base
}

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../sdk/python/tests/fixtures")
}

#[tokio::test]
#[ignore = "writes sdk/python/tests/fixtures; run ./scripts/record_sdk_fixtures.sh"]
async fn record_sdk_fixtures() {
    let base = fake_yahoo().await;
    let http = HttpClient::new(YahooProvider::http_config()).unwrap();
    let mut registry = ProviderRegistry::new();
    registry
        .register(Arc::new(YahooProvider::new(http, base)), YAHOO_PRIORITY)
        .unwrap();
    let store = Arc::new(Store::open_in_memory().unwrap());
    let service = DataService::with_store(registry, Arc::new(NoKeys), store);
    let app = router(ApiState::new(
        Arc::new(service),
        TOKEN.into(),
        "0.1.0".into(),
    ));

    std::fs::create_dir_all(fixture_dir()).unwrap();
    // (file, method, path, body, send the token?)
    let cases: Vec<(&str, Method, &str, Option<Value>, bool)> = vec![
        ("health", Method::GET, "/v1/health", None, true),
        ("capabilities", Method::GET, "/v1/capabilities", None, true),
        (
            "query_bars_aapl_1d",
            Method::POST,
            "/v1/query",
            Some(json!({"kind": "bars", "symbol": "AAPL", "interval": "1d",
                        "span": {"kind": "range", "range": "1y"}})),
            true,
        ),
        (
            "bars_aapl_5m",
            Method::GET,
            "/v1/bars?symbol=AAPL&interval=5m&range=1d",
            None,
            true,
        ),
        (
            "quote_aapl",
            Method::GET,
            "/v1/quote?symbol=AAPL",
            None,
            true,
        ),
        (
            "quotes_with_invalid_symbol",
            Method::POST,
            "/v1/query",
            Some(json!({"kind": "quotes", "symbols": ["AAPL", "ZZZZNOTREAL"]})),
            true,
        ),
        (
            "error_not_found",
            Method::GET,
            "/v1/quote?symbol=ZZZZNOTREAL",
            None,
            true,
        ),
        ("error_unauthorized", Method::GET, "/v1/health", None, false),
        (
            "sql_bars_summary",
            Method::POST,
            "/v1/sql",
            Some(
                json!({"sql": "SELECT symbol, \"interval\", count(*) AS n, min(ts) AS first_ts, \
                                max(ts) AS last_ts FROM bars GROUP BY 1, 2 ORDER BY 2"}),
            ),
            true,
        ),
    ];

    for (name, method, path, body, authed) in cases {
        let mut req = Request::builder().method(method.clone()).uri(path);
        if authed {
            req = req.header("authorization", format!("Bearer {TOKEN}"));
        }
        let payload = body.as_ref().map_or(String::new(), Value::to_string);
        let resp = app
            .clone()
            .oneshot(req.body(Body::from(payload)).unwrap())
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let parsed: Value = serde_json::from_slice(&bytes).unwrap();
        let file = json!({
            "request": {"method": method.as_str(), "path": path, "body": body},
            "status": status,
            "body": parsed,
        });
        let out = fixture_dir().join(format!("{name}.json"));
        std::fs::write(&out, serde_json::to_string_pretty(&file).unwrap() + "\n").unwrap();
        println!("{name}: HTTP {status} -> {}", out.display());
    }
}
