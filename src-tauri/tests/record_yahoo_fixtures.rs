//! Records REAL Yahoo chart responses into tests/fixtures/yahoo/, verbatim. Ignored by default
//! because it hits the network; run it with `./scripts/record_fixtures.sh`.
//!
//! Requests are built with the provider's own `chart_query` / `chart_url`, so the fixtures are
//! exactly what the app asks Yahoo for.

use std::path::PathBuf;

use chrono::Utc;
use hyper_bloom_terminal_lib::model::{Interval, RangeKey, Span};
use hyper_bloom_terminal_lib::net::{HttpClient, HttpConfig};
use hyper_bloom_terminal_lib::providers::yahoo::{YahooProvider, chart_query};
use hyper_bloom_terminal_lib::request::DataRequest;

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/yahoo")
}

async fn fetch(
    http: &HttpClient,
    req: &DataRequest,
) -> hyper_bloom_terminal_lib::net::HttpResponse {
    let provider = YahooProvider::new(http.clone(), YahooProvider::DEFAULT_BASE_URL);
    let (_, params) = chart_query(req, Utc::now()).expect("request should be valid");
    let query: Vec<(&str, &str)> = params.iter().map(|(k, v)| (*k, v.as_str())).collect();
    http.get(&provider.chart_url(req.symbol()), &query)
        .await
        .expect("transport failure while recording")
}

fn quote(symbol: &str) -> DataRequest {
    DataRequest::Quote {
        symbol: symbol.into(),
    }
}

fn bars(symbol: &str, interval: Interval, range: RangeKey) -> DataRequest {
    DataRequest::Bars {
        symbol: symbol.into(),
        interval,
        span: Span::Range { range },
    }
}

#[tokio::test]
#[ignore = "hits the live Yahoo API; run ./scripts/record_fixtures.sh"]
async fn record_yahoo_fixtures() {
    // Probe first: does Yahoo accept HBT's own descriptive UA? The answer decides
    // `YahooProvider::http_config`, so print it for whoever records.
    let default_ua = HttpClient::new(HttpConfig::default()).unwrap();
    let probe = fetch(&default_ua, &quote("AAPL")).await;
    println!(
        "UA probe: default HBT user agent -> HTTP {} ({} bytes)",
        probe.status,
        probe.body.len()
    );

    let http = HttpClient::new(YahooProvider::http_config()).unwrap();
    let cases = [
        // The quote request is range=1d interval=5m, so this doubles as the quote fixture.
        ("aapl_1d_5m.json", quote("AAPL"), 200),
        (
            "aapl_1y_1d.json",
            bars("AAPL", Interval::D1, RangeKey::Y1),
            200,
        ),
        ("invalid_symbol.json", quote("ZZZZNOTREAL"), 404),
    ];

    std::fs::create_dir_all(fixture_dir()).unwrap();
    for (file, req, expected_status) in cases {
        let resp = fetch(&http, &req).await;
        println!(
            "{file}: HTTP {} ({} bytes) at {}",
            resp.status,
            resp.body.len(),
            Utc::now().to_rfc3339()
        );
        // Never save a rate-limit page or outage as if it were the real answer.
        assert_eq!(
            resp.status,
            expected_status,
            "{file}: unexpected status; body starts {:?}",
            resp.body.chars().take(200).collect::<String>()
        );
        std::fs::write(fixture_dir().join(file), &resp.body).unwrap();
    }
}
