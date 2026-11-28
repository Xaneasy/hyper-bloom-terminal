//! Pure retry logic: which statuses to retry, how long to back off, how to read `Retry-After`.
//! Kept free of I/O so every rule is unit-testable without a server or a clock.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use chrono::{DateTime, Utc};
use reqwest::header::{HeaderMap, RETRY_AFTER};

/// The retry knobs, lifted out of `HttpConfig` so the loop in `HttpClient::get` reads clearly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryPolicy {
    /// Extra attempts after the first, so total attempts = `max_retries + 1`.
    pub max_retries: u32,
    pub backoff_base: Duration,
    pub backoff_cap: Duration,
    /// A server asking us to wait longer than this gets a `RateLimited` error straight away:
    /// blocking a panel for minutes is worse than telling the user when to try again.
    pub max_retry_after: Duration,
}

impl RetryPolicy {
    pub fn total_attempts(&self) -> u32 {
        self.max_retries.saturating_add(1)
    }

    /// Backoff before retry number `attempt` (0-based), with fresh jitter.
    pub fn backoff(&self, attempt: u32) -> Duration {
        backoff_delay(attempt, self.backoff_base, self.backoff_cap, jitter_unit())
    }
}

/// 429 and the transient 5xx family. Other 5xx (501, 505, ...) mean "this will never work".
pub fn is_retryable_status(status: u16) -> bool {
    matches!(status, 429 | 500 | 502 | 503 | 504)
}

/// "Full jitter" exponential backoff: `jitter_unit * min(cap, base * 2^attempt)`.
/// Full jitter (rather than a fixed delay plus a little noise) spreads simultaneous clients
/// across the whole window, which is what actually stops them retrying in lockstep.
/// `jitter_unit` is clamped to `0.0..=1.0` so a bad caller can never exceed the cap.
pub fn backoff_delay(attempt: u32, base: Duration, cap: Duration, jitter_unit: f64) -> Duration {
    let exp = base
        .checked_mul(2_u32.checked_pow(attempt).unwrap_or(u32::MAX))
        .unwrap_or(cap)
        .min(cap);
    let unit = if jitter_unit.is_nan() {
        0.0
    } else {
        jitter_unit.clamp(0.0, 1.0)
    };
    exp.mul_f64(unit)
}

/// Parses a `Retry-After` value: delta-seconds (`"120"`) or an HTTP-date
/// (`"Wed, 21 Oct 2015 07:28:00 GMT"`). A date already in the past means "retry now"
/// (`Duration::ZERO`); anything unparseable is `None` so the caller falls back to backoff.
pub fn parse_retry_after(value: &str, now: DateTime<Utc>) -> Option<Duration> {
    let value = value.trim();
    if let Ok(secs) = value.parse::<u64>() {
        return Some(Duration::from_secs(secs));
    }
    let at = DateTime::parse_from_rfc2822(value)
        .ok()?
        .with_timezone(&Utc);
    Some((at - now).to_std().unwrap_or(Duration::ZERO))
}

/// `Retry-After` from a response's headers, if present and readable.
pub fn retry_after_from_headers(headers: &HeaderMap, now: DateTime<Utc>) -> Option<Duration> {
    let value = headers.get(RETRY_AFTER)?.to_str().ok()?;
    parse_retry_after(value, now)
}

/// Whole seconds, rounded up, so "wait 0.4s" is never reported to the user as "wait 0s".
pub fn ceil_secs(d: Duration) -> u64 {
    d.as_secs() + u64::from(d.subsec_nanos() > 0)
}

/// A uniform-ish value in `0.0..=1.0` from std only (no `rand` crate is approved).
/// `RandomState` is seeded randomly per process and per instance; the counter keeps two
/// calls in the same instant from colliding. Not cryptographic, which jitter does not need.
fn jitter_unit() -> f64 {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    const MAX_53: u64 = (1 << 53) - 1;
    (hasher.finish() >> 11) as f64 / MAX_53 as f64
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use reqwest::header::HeaderValue;

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    #[test]
    fn retryable_statuses() {
        for s in [429, 500, 502, 503, 504] {
            assert!(is_retryable_status(s), "{s}");
        }
        for s in [200, 204, 301, 304, 400, 401, 403, 404, 418, 501, 505] {
            assert!(!is_retryable_status(s), "{s}");
        }
    }

    #[test]
    fn backoff_doubles_until_cap() {
        let (base, cap) = (ms(500), Duration::from_secs(8));
        let full: Vec<_> = (0..7).map(|a| backoff_delay(a, base, cap, 1.0)).collect();
        assert_eq!(
            full,
            [
                ms(500),
                ms(1000),
                ms(2000),
                ms(4000),
                ms(8000),
                ms(8000),
                ms(8000)
            ]
        );
    }

    #[test]
    fn backoff_huge_attempt_does_not_overflow() {
        let cap = Duration::from_secs(8);
        assert_eq!(backoff_delay(u32::MAX, ms(500), cap, 1.0), cap);
        assert_eq!(backoff_delay(64, Duration::MAX, cap, 1.0), cap);
    }

    #[test]
    fn backoff_jitter_scales_and_is_clamped() {
        let (base, cap) = (ms(500), Duration::from_secs(8));
        assert_eq!(backoff_delay(2, base, cap, 0.0), Duration::ZERO);
        assert_eq!(backoff_delay(2, base, cap, 0.5), ms(1000));
        assert_eq!(backoff_delay(2, base, cap, 7.0), ms(2000));
        assert_eq!(backoff_delay(2, base, cap, -1.0), Duration::ZERO);
        assert_eq!(backoff_delay(2, base, cap, f64::NAN), Duration::ZERO);
    }

    #[test]
    fn jitter_unit_stays_in_bounds_and_varies() {
        let samples: Vec<f64> = (0..1000).map(|_| jitter_unit()).collect();
        assert!(samples.iter().all(|u| (0.0..=1.0).contains(u)));
        let min = samples.iter().cloned().fold(f64::INFINITY, f64::min);
        let max = samples.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        // 1000 uniform draws all landing in one 20% band would be astronomically unlikely.
        assert!(max - min > 0.8, "min {min} max {max}");
    }

    #[test]
    fn policy_backoff_never_exceeds_window() {
        let p = RetryPolicy {
            max_retries: 3,
            backoff_base: ms(500),
            backoff_cap: Duration::from_secs(8),
            max_retry_after: Duration::from_secs(30),
        };
        assert_eq!(p.total_attempts(), 4);
        for attempt in 0..10 {
            let window = backoff_delay(attempt, p.backoff_base, p.backoff_cap, 1.0);
            for _ in 0..50 {
                assert!(p.backoff(attempt) <= window);
            }
        }
    }

    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 11, 29, 12, 0, 0).unwrap()
    }

    #[test]
    fn retry_after_delta_seconds() {
        assert_eq!(
            parse_retry_after("120", now()),
            Some(Duration::from_secs(120))
        );
        assert_eq!(parse_retry_after(" 0 ", now()), Some(Duration::ZERO));
    }

    #[test]
    fn retry_after_http_date() {
        assert_eq!(
            parse_retry_after("Sun, 29 Nov 2026 12:00:45 GMT", now()),
            Some(Duration::from_secs(45))
        );
        assert_eq!(
            parse_retry_after("Sun, 29 Nov 2026 13:00:10 +0100", now()),
            Some(Duration::from_secs(10))
        );
    }

    #[test]
    fn retry_after_past_date_means_now() {
        assert_eq!(
            parse_retry_after("Wed, 21 Oct 2015 07:28:00 GMT", now()),
            Some(Duration::ZERO)
        );
    }

    #[test]
    fn retry_after_garbage_is_none() {
        for v in ["", "soon", "-5", "1.5", "Sunday at noon"] {
            assert_eq!(parse_retry_after(v, now()), None, "{v:?}");
        }
    }

    #[test]
    fn retry_after_from_header_map() {
        let mut h = HeaderMap::new();
        assert_eq!(retry_after_from_headers(&h, now()), None);
        h.insert(RETRY_AFTER, HeaderValue::from_static("7"));
        assert_eq!(
            retry_after_from_headers(&h, now()),
            Some(Duration::from_secs(7))
        );
    }

    #[test]
    fn ceil_secs_rounds_up() {
        assert_eq!(ceil_secs(Duration::ZERO), 0);
        assert_eq!(ceil_secs(ms(400)), 1);
        assert_eq!(ceil_secs(Duration::from_secs(30)), 30);
        assert_eq!(ceil_secs(ms(30_001)), 31);
    }
}
