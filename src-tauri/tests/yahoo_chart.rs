//! Yahoo chart provider against REAL recorded responses (tests/fixtures/yahoo, re-record with
//! ./scripts/record_fixtures.sh). Expected values are read from each fixture's own `meta`, so
//! the tests stay valid after a re-record.

use hyper_bloom_terminal_lib::model::{Delay, Interval, RangeKey, Span};
use hyper_bloom_terminal_lib::net::HttpClient;
use hyper_bloom_terminal_lib::providers::Provider;
use hyper_bloom_terminal_lib::providers::yahoo::{ChartData, YahooProvider, parse_chart};
use hyper_bloom_terminal_lib::request::{DataRequest, DataResponse};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

const AAPL_1D_5M: &str = include_str!("fixtures/yahoo/aapl_1d_5m.json");
const AAPL_1Y_1D: &str = include_str!("fixtures/yahoo/aapl_1y_1d.json");
const INVALID_SYMBOL: &str = include_str!("fixtures/yahoo/invalid_symbol.json");

fn meta(body: &str) -> Value {
    let v: Value = serde_json::from_str(body).unwrap();
    v["chart"]["result"][0]["meta"].clone()
}

fn assert_sane_bars(data: &ChartData) {
    let bars = &data.series.bars;
    assert!(!bars.is_empty());
    assert!(
        bars.windows(2).all(|w| w[0].ts < w[1].ts),
        "timestamps must be strictly ascending"
    );
    for b in bars {
        for v in [b.open, b.high, b.low, b.close] {
            assert!(v.is_finite() && v > 0.0, "bad price in {b:?}");
        }
        assert!(b.high >= b.low, "{b:?}");
        assert!(b.volume.is_none_or(|v| v.is_finite() && v >= 0.0), "{b:?}");
    }
}

#[test]
fn intraday_fixture_parses_into_bars_and_quote() {
    let data = parse_chart(AAPL_1D_5M, "AAPL", Interval::M5).unwrap();
    let m = meta(AAPL_1D_5M);
    assert_sane_bars(&data);
    assert_eq!(data.series.symbol, "AAPL");
    assert_eq!(data.series.interval, Interval::M5);

    let q = &data.quote;
    assert_eq!(q.symbol, "AAPL");
    assert_eq!(q.price, m["regularMarketPrice"].as_f64().unwrap());
    assert_eq!(q.name.as_deref(), m["longName"].as_str());
    assert_eq!(q.currency.as_deref(), m["currency"].as_str());
    assert_eq!(q.exchange.as_deref(), m["fullExchangeName"].as_str());
    assert_eq!(q.day_high, m["regularMarketDayHigh"].as_f64());
    assert_eq!(q.day_low, m["regularMarketDayLow"].as_f64());
    assert_eq!(q.volume, m["regularMarketVolume"].as_f64());
    assert_eq!(
        q.market_time.map(|t| t.timestamp()),
        m["regularMarketTime"].as_i64()
    );
    assert_eq!(data.as_of, q.market_time);
    // Meta has no regularMarketOpen, so the open is the session's first bar.
    assert!(m.get("regularMarketOpen").is_none());
    assert_eq!(q.open, Some(data.series.bars[0].open));
    // The chart endpoint states no delay, so we must not invent one.
    assert_eq!(data.delay, Delay::Delayed { minutes: None });
}

#[test]
fn intraday_fixture_change_matches_yahoos_own_day_change() {
    let q = parse_chart(AAPL_1D_5M, "AAPL", Interval::M5).unwrap().quote;
    let m = meta(AAPL_1D_5M);
    let prev = m["previousClose"].as_f64().unwrap();
    assert_eq!(q.prev_close, Some(prev));
    let change = q.change.unwrap();
    assert!((change - (q.price - prev)).abs() < 1e-9);
    let pct = q.change_pct.unwrap();
    assert!((pct - change / prev * 100.0).abs() < 1e-9);
    // Yahoo rounds its own figure to 3 decimals; agreeing with it proves the right prev close.
    let yahoo_pct = m["regularMarketChangePercent"].as_f64().unwrap();
    assert!((pct - yahoo_pct).abs() < 0.001, "{pct} vs {yahoo_pct}");
}

#[test]
fn daily_fixture_parses_a_year_of_bars_with_adj_close() {
    let data = parse_chart(AAPL_1Y_1D, "AAPL", Interval::D1).unwrap();
    let m = meta(AAPL_1Y_1D);
    assert_sane_bars(&data);
    // ~252 trading days in a year; a loose bound so a holiday-heavy year still passes.
    assert!(data.series.bars.len() > 200, "{}", data.series.bars.len());
    assert!(data.series.bars.iter().all(|b| b.adj_close.is_some()));
    assert_eq!(data.quote.price, m["regularMarketPrice"].as_f64().unwrap());
    // range=1y has no previousClose, and its chartPreviousClose is a year old: no day change.
    assert!(m.get("previousClose").is_none());
    assert!(m["chartPreviousClose"].as_f64().is_some());
    assert_eq!(data.quote.prev_close, None);
    assert_eq!(data.quote.change, None);
}

#[test]
fn invalid_symbol_fixture_is_not_found() {
    let err = parse_chart(INVALID_SYMBOL, "ZZZZNOTREAL", Interval::M5).unwrap_err();
    assert_eq!(err.kind(), "not_found");
    assert!(!err.retryable());
    assert!(err.message().contains("ZZZZNOTREAL"), "{err}");
    assert!(err.message().contains("No data found"), "{err}");
}

#[test]
fn garbage_is_a_parse_error() {
    for body in ["not json", "", "[]", "{\"chart\":{}}"] {
        let err = parse_chart(body, "AAPL", Interval::D1).unwrap_err();
        assert_eq!(err.kind(), "parse", "{body:?}");
    }
    // A truncated real response is the realistic kind of garbage.
    let truncated = &AAPL_1D_5M[..AAPL_1D_5M.len() / 2];
    let err = parse_chart(truncated, "AAPL", Interval::M5).unwrap_err();
    assert_eq!(err.kind(), "parse");
}

/// Serves one recorded body on localhost with the given status and returns the request head,
/// so `YahooProvider::fetch` runs end to end without the internet.
async fn serve_once(
    status_line: &'static str,
    body: &'static str,
) -> (String, oneshot::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = oneshot::channel();
    tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0_u8; 1024];
        while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = sock.read(&mut chunk).await.unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        let resp = format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
        sock.shutdown().await.unwrap();
        let _ = tx.send(String::from_utf8_lossy(&buf).into_owned());
    });
    (format!("http://{addr}"), rx)
}

fn provider(base_url: &str) -> YahooProvider {
    YahooProvider::new(
        HttpClient::new(YahooProvider::http_config()).unwrap(),
        base_url,
    )
}

#[tokio::test]
async fn fetch_quote_end_to_end() {
    let (base, head) = serve_once("200 OK", AAPL_1D_5M).await;
    let resp = provider(&base)
        .fetch(&DataRequest::Quote {
            symbol: " aapl ".into(),
        })
        .await
        .unwrap();
    let head = head.await.unwrap();
    assert!(
        head.starts_with("GET /v8/finance/chart/AAPL?range=1d&interval=5m HTTP/1.1"),
        "{head}"
    );
    let DataResponse::Quote(env) = resp else {
        panic!("expected a quote");
    };
    assert_eq!(env.data.symbol, "AAPL");
    assert_eq!(env.provenance.source, "yahoo");
    assert!(!env.provenance.cache_hit);
    assert_eq!(env.provenance.as_of, env.data.market_time);
    assert_eq!(env.provenance.delay, Delay::Delayed { minutes: None });
}

#[tokio::test]
async fn fetch_bars_end_to_end() {
    let (base, head) = serve_once("200 OK", AAPL_1Y_1D).await;
    let resp = provider(&base)
        .fetch(&DataRequest::Bars {
            symbol: "AAPL".into(),
            interval: Interval::D1,
            span: Span::Range {
                range: RangeKey::Y1,
            },
        })
        .await
        .unwrap();
    let head = head.await.unwrap();
    assert!(
        head.starts_with("GET /v8/finance/chart/AAPL?range=1y&interval=1d HTTP/1.1"),
        "{head}"
    );
    let DataResponse::Bars(env) = resp else {
        panic!("expected bars");
    };
    // The fixture was recorded mid-session, so the newest daily bar is still forming: its
    // close is the live price at `regularMarketTime`, not the price at the bar's open.
    let last = env.data.bars.last().unwrap();
    let as_of = env.provenance.as_of.unwrap().timestamp();
    let market_time: serde_json::Value = serde_json::from_str(AAPL_1Y_1D).unwrap();
    let market_time = market_time["chart"]["result"][0]["meta"]["regularMarketTime"]
        .as_i64()
        .unwrap();
    assert_eq!(as_of, market_time);
    assert!(as_of > last.ts && as_of < last.ts + 86_400);
}

#[tokio::test]
async fn fetch_404_with_chart_error_is_not_found() {
    let (base, _head) = serve_once("404 Not Found", INVALID_SYMBOL).await;
    let err = provider(&base)
        .fetch(&DataRequest::Quote {
            symbol: "ZZZZNOTREAL".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(err.kind(), "not_found");
}

#[tokio::test]
async fn symbol_is_percent_encoded_in_the_path() {
    let (base, head) = serve_once("404 Not Found", INVALID_SYMBOL).await;
    let _ = provider(&base)
        .fetch(&DataRequest::Quote {
            symbol: "^gspc".into(),
        })
        .await;
    let head = head.await.unwrap();
    assert!(head.starts_with("GET /v8/finance/chart/%5EGSPC?"), "{head}");
}

#[tokio::test]
#[ignore = "hits the live Yahoo API"]
async fn live_yahoo_quote_aapl() {
    let resp = provider(YahooProvider::DEFAULT_BASE_URL)
        .fetch(&DataRequest::Quote {
            symbol: "AAPL".into(),
        })
        .await
        .unwrap();
    let DataResponse::Quote(env) = resp else {
        panic!("expected a quote");
    };
    println!("{:#?}", env);
    assert_eq!(env.data.symbol, "AAPL");
    assert!(env.data.price > 0.0);
    assert!(env.data.prev_close.is_some());
    assert_eq!(env.provenance.source, "yahoo");
}
