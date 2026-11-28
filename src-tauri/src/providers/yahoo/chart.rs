//! Parser for Yahoo's v8 chart endpoint (`/v8/finance/chart/{symbol}`). Pure: body in, model
//! out, so it is tested against real recorded responses without any network.

use chrono::{DateTime, Utc};
use serde::Deserialize;

use crate::error::{HbtError, HbtResult};
use crate::model::{Bar, BarSeries, Delay, Interval, Quote};

/// Everything one chart response yields. The quote comes from `meta`; only a `range=1d`
/// response carries the previous session's close (see `prev_close`), which is why quotes are
/// always fetched with that range.
#[derive(Debug, Clone, PartialEq)]
pub struct ChartData {
    pub series: BarSeries,
    pub quote: Quote,
    /// Market time the data refers to (`meta.regularMarketTime`).
    pub as_of: Option<DateTime<Utc>>,
    pub delay: Delay,
}

#[derive(Debug, Deserialize)]
struct Body {
    chart: Option<Chart>,
}

#[derive(Debug, Deserialize)]
struct Chart {
    result: Option<Vec<ChartResult>>,
    error: Option<ChartError>,
}

#[derive(Debug, Deserialize)]
struct ChartError {
    code: Option<String>,
    description: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ChartResult {
    meta: Meta,
    /// Absent (not empty) when the window holds no bars.
    timestamp: Option<Vec<i64>>,
    indicators: Option<Indicators>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    currency: Option<String>,
    exchange_name: Option<String>,
    full_exchange_name: Option<String>,
    long_name: Option<String>,
    short_name: Option<String>,
    regular_market_price: Option<f64>,
    regular_market_time: Option<i64>,
    regular_market_day_high: Option<f64>,
    regular_market_day_low: Option<f64>,
    regular_market_volume: Option<f64>,
    regular_market_open: Option<f64>,
    previous_close: Option<f64>,
    chart_previous_close: Option<f64>,
    /// The chart window Yahoo served, e.g. "1d"; absent for period1/period2 requests.
    range: Option<String>,
    /// Seconds east of UTC for the exchange, used to find "today" in exchange-local time.
    gmtoffset: Option<i64>,
    /// Yahoo's own delay statement, named as in its v7 quote API. The recorded chart responses
    /// don't carry it, but if Yahoo ever adds it the source's word beats our default.
    exchange_data_delayed_by: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct Indicators {
    quote: Option<Vec<QuoteArrays>>,
    adjclose: Option<Vec<AdjCloseArray>>,
}

#[derive(Debug, Default, Deserialize)]
struct QuoteArrays {
    open: Option<Vec<Option<f64>>>,
    high: Option<Vec<Option<f64>>>,
    low: Option<Vec<Option<f64>>>,
    close: Option<Vec<Option<f64>>>,
    volume: Option<Vec<Option<f64>>>,
}

#[derive(Debug, Deserialize)]
struct AdjCloseArray {
    adjclose: Option<Vec<Option<f64>>>,
}

/// Parses a chart response body. `requested` is the (validated) symbol the caller asked for;
/// it names the series so the cache keys on one spelling regardless of Yahoo's echo.
pub fn parse_chart(body: &str, requested: &str, interval: Interval) -> HbtResult<ChartData> {
    let body: Body = serde_json::from_str(body)
        .map_err(|e| HbtError::Parse(format!("yahoo chart response is not valid JSON: {e}")))?;
    let chart = body
        .chart
        .ok_or_else(|| HbtError::Parse("yahoo chart response has no `chart` object".into()))?;

    if let Some(err) = chart.error {
        return Err(map_chart_error(err, requested));
    }

    let result = chart
        .result
        .and_then(|r| r.into_iter().next())
        .ok_or_else(|| {
            HbtError::Parse(format!(
                "yahoo chart response for {requested} has neither a result nor an error"
            ))
        })?;

    let bars = parse_bars(&result)?;
    let meta = result.meta;

    let price = meta.regular_market_price.ok_or_else(|| {
        HbtError::Parse(format!(
            "yahoo chart meta for {requested} has no regularMarketPrice"
        ))
    })?;
    let market_time = meta
        .regular_market_time
        .and_then(|t| DateTime::<Utc>::from_timestamp(t, 0));

    let prev_close = prev_close(&meta);
    let (change, change_pct) = match prev_close {
        Some(prev) => {
            let change = price - prev;
            let pct = (prev != 0.0).then(|| change / prev * 100.0);
            (Some(change), pct)
        }
        None => (None, None),
    };

    let open = meta
        .regular_market_open
        .or_else(|| session_open(&bars, &meta, interval));

    let delay = match meta.exchange_data_delayed_by {
        Some(0) => Delay::RealTime,
        Some(minutes) => Delay::Delayed {
            minutes: Some(minutes),
        },
        // Free Yahoo data is delayed for most exchanges, but the chart endpoint doesn't say by
        // how much, so we say "delayed, unknown" rather than invent a number.
        None => Delay::Delayed { minutes: None },
    };

    let quote = Quote {
        symbol: requested.to_string(),
        name: meta.long_name.or(meta.short_name),
        price,
        prev_close,
        change,
        change_pct,
        open,
        day_high: meta.regular_market_day_high,
        day_low: meta.regular_market_day_low,
        volume: meta.regular_market_volume,
        currency: meta.currency,
        exchange: meta.full_exchange_name.or(meta.exchange_name),
        market_time,
    };

    Ok(ChartData {
        series: BarSeries {
            symbol: requested.to_string(),
            interval,
            bars,
        },
        quote,
        as_of: market_time,
        delay,
    })
}

/// The close the day change is measured against.
///
/// `previousClose` is the prior regular session's close, which is what the conventional day
/// change is measured against; Yahoo only sends it for `range=1d`. `chartPreviousClose` is the
/// close of the bar just before the chart window: in the recorded AAPL responses it equals
/// `previousClose` (355.58) for `range=1d` but is the year-old 277.55 for `range=1y`. So it is
/// only trusted when the window is one day; otherwise there is no honest day change to give.
fn prev_close(meta: &Meta) -> Option<f64> {
    meta.previous_close.or_else(|| {
        (meta.range.as_deref() == Some("1d"))
            .then_some(meta.chart_previous_close)
            .flatten()
    })
}

/// The regular-session open when meta lacks one: the first bar of the exchange-local day that
/// `regularMarketTime` falls on. Only for intervals up to one day, since a weekly or monthly
/// bar's open is not that day's open. Bars come from regular hours only (no pre/post).
fn session_open(bars: &[Bar], meta: &Meta, interval: Interval) -> Option<f64> {
    if matches!(interval, Interval::W1 | Interval::Mo1) {
        return None;
    }
    let offset = meta.gmtoffset.unwrap_or(0);
    let local_day = |ts: i64| (ts + offset).div_euclid(86_400);
    let day = local_day(meta.regular_market_time?);
    bars.iter().find(|b| local_day(b.ts) == day).map(|b| b.open)
}

fn map_chart_error(err: ChartError, requested: &str) -> HbtError {
    let code = err.code.unwrap_or_default();
    let detail = err
        .description
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| code.clone());
    let message = format!("yahoo: {requested}: {detail}");
    match code.as_str() {
        "Not Found" => HbtError::NotFound(message),
        // Yahoo uses these for bad parameter combos, e.g. 1m bars beyond its 7-day window.
        "Bad Request" | "Unprocessable Entity" => HbtError::InvalidRequest(message),
        _ => HbtError::Provider(format!("{message} (code {code:?})")),
    }
}

fn parse_bars(result: &ChartResult) -> HbtResult<Vec<Bar>> {
    let Some(timestamps) = &result.timestamp else {
        return Ok(Vec::new());
    };
    let quote = result
        .indicators
        .as_ref()
        .and_then(|i| i.quote.as_ref())
        .and_then(|q| q.first())
        .ok_or_else(|| HbtError::Parse("yahoo chart has timestamps but no quote arrays".into()))?;
    let adjclose = result
        .indicators
        .as_ref()
        .and_then(|i| i.adjclose.as_ref())
        .and_then(|a| a.first())
        .and_then(|a| a.adjclose.as_ref());

    let n = timestamps.len();
    let column = |name: &str, col: &Option<Vec<Option<f64>>>| -> HbtResult<Vec<Option<f64>>> {
        match col {
            Some(v) if v.len() == n => Ok(v.clone()),
            Some(v) => Err(HbtError::Parse(format!(
                "yahoo chart `{name}` has {} values for {n} timestamps",
                v.len()
            ))),
            None => Err(HbtError::Parse(format!("yahoo chart is missing `{name}`"))),
        }
    };
    let open = column("open", &quote.open)?;
    let high = column("high", &quote.high)?;
    let low = column("low", &quote.low)?;
    let close = column("close", &quote.close)?;
    // Volume and adjclose are optional extras: absent is fine, a length mismatch is not.
    let volume = match &quote.volume {
        Some(_) => column("volume", &quote.volume)?,
        None => vec![None; n],
    };
    let adj = match adjclose {
        Some(v) => column("adjclose", &Some(v.clone()))?,
        None => vec![None; n],
    };

    let mut bars: Vec<Bar> = (0..n)
        .filter_map(|i| {
            // Yahoo pads gaps (halts, the live minute) with nulls; a bar missing any price is
            // not a bar, so it is dropped rather than filled.
            Some(Bar {
                ts: timestamps[i],
                open: open[i]?,
                high: high[i]?,
                low: low[i]?,
                close: close[i]?,
                volume: volume[i],
                adj_close: adj[i],
            })
        })
        .collect();
    // Yahoo sends ascending timestamps; sorting is cheap insurance for the chart and cache.
    bars.sort_by_key(|b| b.ts);
    Ok(bars)
}

#[cfg(test)]
mod tests {
    //! Structural tests on minimal inline bodies (null handling, error mapping, length checks).
    //! Real-data behaviour is covered by the recorded-response tests in tests/yahoo_chart.rs.
    use super::*;

    fn body(meta: &str, extra: &str) -> String {
        format!(r#"{{"chart":{{"result":[{{"meta":{{{meta}}}{extra}}}],"error":null}}}}"#)
    }

    #[test]
    fn garbage_is_a_parse_error() {
        for b in [
            "",
            "<html>",
            "{}",
            r#"{"chart":{"result":[],"error":null}}"#,
        ] {
            let err = parse_chart(b, "AAPL", Interval::D1).unwrap_err();
            assert_eq!(err.kind(), "parse", "{b:?}: {err}");
        }
    }

    #[test]
    fn missing_price_is_a_parse_error() {
        let err = parse_chart(&body(r#""currency":"USD""#, ""), "AAPL", Interval::D1).unwrap_err();
        assert_eq!(err.kind(), "parse");
        assert!(err.message().contains("regularMarketPrice"), "{err}");
    }

    #[test]
    fn error_codes_map_to_kinds() {
        let cases = [
            ("Not Found", "not_found"),
            ("Bad Request", "invalid_request"),
            ("Unprocessable Entity", "invalid_request"),
            ("Internal Server Error", "provider"),
        ];
        for (code, kind) in cases {
            let b = format!(
                r#"{{"chart":{{"result":null,"error":{{"code":"{code}","description":"why"}}}}}}"#
            );
            let err = parse_chart(&b, "ZZZZ", Interval::D1).unwrap_err();
            assert_eq!(err.kind(), kind, "{code}");
            assert!(err.message().contains("why"), "{err}");
            assert!(err.message().contains("ZZZZ"), "{err}");
        }
    }

    #[test]
    fn missing_timestamps_mean_no_bars() {
        let d = parse_chart(
            &body(r#""regularMarketPrice":10.0"#, ""),
            "AAPL",
            Interval::D1,
        )
        .unwrap();
        assert!(d.series.bars.is_empty());
        assert_eq!(d.quote.price, 10.0);
        assert_eq!(d.quote.prev_close, None);
        assert_eq!(d.quote.change, None);
        assert_eq!(d.delay, Delay::Delayed { minutes: None });
    }

    #[test]
    fn length_mismatch_is_a_parse_error() {
        let extra = r#","timestamp":[1,2],"indicators":{"quote":[{"open":[1.0],"high":[1.0,1.0],"low":[1.0,1.0],"close":[1.0,1.0],"volume":[1,1]}]}"#;
        let err = parse_chart(
            &body(r#""regularMarketPrice":1.0"#, extra),
            "AAPL",
            Interval::D1,
        )
        .unwrap_err();
        assert_eq!(err.kind(), "parse");
        assert!(err.message().contains("open"), "{err}");
    }

    #[test]
    fn bars_with_null_prices_are_dropped_and_null_volume_kept() {
        let extra = r#","timestamp":[3,1,2],"indicators":{"quote":[{"open":[3.0,1.0,null],"high":[3.0,1.0,2.0],"low":[3.0,1.0,2.0],"close":[3.0,1.0,2.0],"volume":[null,5,6]}]}"#;
        let d = parse_chart(
            &body(r#""regularMarketPrice":1.0"#, extra),
            "AAPL",
            Interval::M5,
        )
        .unwrap();
        let ts: Vec<i64> = d.series.bars.iter().map(|b| b.ts).collect();
        assert_eq!(ts, [1, 3]);
        assert_eq!(d.series.bars[0].volume, Some(5.0));
        assert_eq!(d.series.bars[1].volume, None);
        assert_eq!(d.series.bars[0].adj_close, None);
    }

    #[test]
    fn previous_close_wins_over_chart_previous_close() {
        let meta = r#""regularMarketPrice":110.0,"previousClose":100.0,"chartPreviousClose":50.0"#;
        let q = parse_chart(&body(meta, ""), "AAPL", Interval::M5)
            .unwrap()
            .quote;
        assert_eq!(q.prev_close, Some(100.0));
        assert_eq!(q.change, Some(10.0));
        assert_eq!(q.change_pct, Some(10.0));

        let meta = r#""regularMarketPrice":110.0,"chartPreviousClose":100.0,"range":"1d""#;
        let q = parse_chart(&body(meta, ""), "AAPL", Interval::M5)
            .unwrap()
            .quote;
        assert_eq!(q.prev_close, Some(100.0));
    }

    #[test]
    fn chart_previous_close_is_ignored_for_wider_windows() {
        let meta = r#""regularMarketPrice":110.0,"chartPreviousClose":50.0,"range":"1y""#;
        let q = parse_chart(&body(meta, ""), "AAPL", Interval::D1)
            .unwrap()
            .quote;
        assert_eq!(q.prev_close, None);
        assert_eq!(q.change, None);
        assert_eq!(q.change_pct, None);
    }

    #[test]
    fn zero_prev_close_gives_no_percent() {
        let meta = r#""regularMarketPrice":1.0,"previousClose":0.0"#;
        let q = parse_chart(&body(meta, ""), "X", Interval::M5)
            .unwrap()
            .quote;
        assert_eq!(q.change, Some(1.0));
        assert_eq!(q.change_pct, None);
    }

    #[test]
    fn source_delay_is_used_when_present() {
        let d = parse_chart(
            &body(r#""regularMarketPrice":1.0,"exchangeDataDelayedBy":15"#, ""),
            "X",
            Interval::D1,
        )
        .unwrap();
        assert_eq!(d.delay, Delay::Delayed { minutes: Some(15) });
        let d = parse_chart(
            &body(r#""regularMarketPrice":1.0,"exchangeDataDelayedBy":0"#, ""),
            "X",
            Interval::D1,
        )
        .unwrap();
        assert_eq!(d.delay, Delay::RealTime);
    }

    #[test]
    fn session_open_uses_first_bar_of_the_market_day_in_exchange_time() {
        // gmtoffset -5h: ts 90_000 is 1970-01-01 20:00 local, 100_000 is 01-01 22:46 local,
        // 120_000 is 01-02 04:20 local. regularMarketTime 125_000 is on local day 01-02.
        let extra = r#","timestamp":[90000,100000,120000],"indicators":{"quote":[{"open":[1.0,2.0,3.0],"high":[1.0,2.0,3.0],"low":[1.0,2.0,3.0],"close":[1.0,2.0,3.0],"volume":[1,1,1]}]}"#;
        let meta = r#""regularMarketPrice":3.0,"regularMarketTime":125000,"gmtoffset":-18000"#;
        let q = parse_chart(&body(meta, extra), "X", Interval::M5)
            .unwrap()
            .quote;
        assert_eq!(q.open, Some(3.0));

        let q = parse_chart(&body(meta, extra), "X", Interval::W1)
            .unwrap()
            .quote;
        assert_eq!(q.open, None);
    }
}
