# Yahoo chart fixtures

REAL responses from `https://query1.finance.yahoo.com/v8/finance/chart/{symbol}`, saved byte for
byte by `src-tauri/tests/record_yahoo_fixtures.rs`. Never edit them by hand; re-record instead:

```sh
./scripts/record_fixtures.sh
```

The recorder builds each request with the provider's own `chart_query`/`chart_url`, so these are
exactly the requests the app makes. It refuses to save a response whose HTTP status is not the
expected one (so a 429 page never becomes a fixture).

| File | Request | Status |
| --- | --- | --- |
| `aapl_1d_5m.json` | AAPL `range=1d&interval=5m` (also the quote request) | 200 |
| `aapl_1y_1d.json` | AAPL `range=1y&interval=1d` | 200 |
| `invalid_symbol.json` | ZZZZNOTREAL `range=1d&interval=5m` | 404 |

Last recorded 2026-11-28 21:57 UTC, on a weekend. So `aapl_1d_5m.json` holds the most recent
session, Friday 2026-11-27, which was the half-day after Thanksgiving (09:30-13:00 ET, 43 bars).
The request used HBT's default user agent, which Yahoo accepted.

Tests read expected values from each fixture's own `meta`, so a re-record should not break them.
