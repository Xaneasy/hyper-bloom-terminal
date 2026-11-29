import pandas as pd

DAILY = {"1d", "1wk", "1mo"}


def delay_str(d) -> str:
    if d.get("kind") == "delayed" and d.get("minutes") is not None:
        return f"delayed:{d['minutes']}m"
    return d.get("kind", "")


def prov_row(p) -> dict:
    """Provenance as flat columns: source, fetched_at, as_of, delay, cache_hit."""
    return {
        "source": p["source"], "fetched_at": pd.to_datetime(p["fetched_at"], utc=True),
        "as_of": pd.to_datetime(p["as_of"], utc=True) if p.get("as_of") else pd.NaT,
        "delay": delay_str(p["delay"]), "cache_hit": p["cache_hit"],
    }


def bar_index(ts, interval) -> pd.DatetimeIndex:
    """Daily and longer: tz-naive UTC dates. Intraday: tz-aware UTC."""
    idx = pd.DatetimeIndex(pd.to_datetime(pd.Series(list(ts), dtype="int64"), unit="s", utc=True))
    # shortcut: daily bars are dated by UTC of the session open, so exchanges ahead of UTC+10 (e.g. .AX in DST) show a day early; upgrade when the bars response carries the exchange time zone.
    return idx.tz_localize(None).normalize() if interval in DAILY else idx


def bars_frame(resp) -> pd.DataFrame:
    """Raw bars response -> DataFrame (ts, ohlcv, adj_close + provenance columns)."""
    cols = ["ts", "open", "high", "low", "close", "volume", "adj_close"]
    df = pd.DataFrame(resp["data"]["bars"], columns=cols)
    df["ts"] = pd.to_datetime(df["ts"], unit="s", utc=True)
    for k, v in prov_row(resp["provenance"]).items():
        df[k] = v
    return df


def convert(df: pd.DataFrame, backend="pandas"):
    if backend == "pandas":
        return df
    if backend != "polars":
        raise ValueError(f"backend must be 'pandas' or 'polars', got {backend!r}")
    try:
        import polars as pl
    except ImportError:
        raise ImportError("backend='polars' needs polars: pip install hyperbloom[polars]") from None
    if isinstance(df.columns, pd.MultiIndex):  # polars has no MultiIndex: columns become "TICKER.field"
        df = df.copy()
        df.columns = [".".join(map(str, c)) for c in df.columns]
    if not isinstance(df.index, pd.RangeIndex):
        df = df.reset_index(names=df.index.name or "index")
    return pl.from_pandas(df)  # attrs (provenance, errors) are not carried over
