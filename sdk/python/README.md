# hyperbloom

Python SDK for the Hyper Bloom Terminal local API (127.0.0.1 only, token auth).

```
pip install -e sdk/python            # add [polars] for backend="polars"
```

Start the app first. The SDK finds it via, in order: `Client(url, token)` arguments, env
`HBT_API_URL` + `HBT_API_TOKEN`, then `api.json` in the app data dir (macOS
`~/Library/Application Support/com.hyperbloom.terminal`, Linux
`$XDG_DATA_HOME|~/.local/share/com.hyperbloom.terminal`, Windows `%APPDATA%\com.hyperbloom.terminal`).
App not running raises `NotRunningError`; a bad token raises `UnauthorizedError`; other failures
raise `HbtError` (`.kind .message .retryable .status`).

```python
import hyperbloom as hbt

# Bloomberg-style (xbbg-like)
hbt.bdp(["AAPL", "MSFT US Equity"], ["PX_LAST", "CHG_PCT_1D", "VOLUME"])   # index = tickers
hbt.bdh("AAPL", ["PX_OPEN", "PX_LAST"], range="6mo")                        # columns (ticker, field)
hbt.bdh("SPX Index", "PX_LAST", "2024-01-01", "2024-03-31")                 # end date inclusive
hbt.bdib("AAPL", "2024-05-01", interval="5m")                               # UTC intraday bars

# Plain
hbt.quote(["AAPL", "BTC-USD"])          # raw quote fields + provenance columns
hbt.bars("AAPL", "1d", range="1y")      # ts, open, high, low, close, volume, adj_close, provenance
hbt.sql("select symbol, count(*) n from bars group by 1")
hbt.capabilities(); hbt.health(); hbt.export(req, "csv")
```

Provenance (source, fetched_at, as_of, delay, cache_hit) is in columns for per-row frames and in
`df.attrs["provenance"]` (per ticker) for `bdp`/`bdh`/`bdib`; per-symbol failures in `bdp` are NaN
rows listed in `df.attrs["errors"]`. Use `hbt.connect(url, token)` to replace the default client.

## Porting from xbbg
Change the import (`from xbbg import blp` becomes `import hyperbloom as hbt`, then `hbt.bdp` etc.).
Supported: US equities, `Index` and `Curncy` tickers, and OHLCV / change / name / currency / exchange
fields. Other exchanges, yellow keys and fields raise `ValueError` rather than guessing; plain
Yahoo-style symbols (`AAPL`, `BTC-USD`, `^GSPC`) work as-is.

## Tests
`pytest sdk/python` runs the unit tests; `pytest sdk/python -m live` needs the app running.
