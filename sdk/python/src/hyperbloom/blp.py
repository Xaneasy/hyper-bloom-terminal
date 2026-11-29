"""Bloomberg-familiar API (xbbg-style): bdp, bdh, bdib."""
import datetime

import numpy as np
import pandas as pd

from .frames import bar_index, convert

_US = {"US", "UN", "UW", "UQ"}
_INDEX = {"SPX": "^GSPC", "INDU": "^DJI", "CCMP": "^IXIC", "NDX": "^NDX", "RTY": "^RUT", "VIX": "^VIX"}
_CRYPTO = {"XBTUSD": "BTC-USD", "XETUSD": "ETH-USD"}


def to_symbol(ticker: str) -> str:
    p = ticker.split()
    if len(p) == 1:
        return ticker
    key, name = p[-1].lower(), p[0]
    if key == "equity" and len(p) == 3 and p[1].upper() in _US:
        return name.replace("/", "-")
    if key == "index" and len(p) == 2:
        return _INDEX.get(name.upper(), "^" + name.upper())
    if key == "curncy" and len(p) == 2:
        n = name.upper()
        if n in _CRYPTO:
            return _CRYPTO[n]
        if len(n) == 6 and n.isalpha():
            return n + "=X"
    raise ValueError(f"unsupported Bloomberg ticker {ticker!r} (US equities, Index and Curncy only)")


# field (upper-case) -> quote field
_BDP = {
    "PX_LAST": "price", "LAST_PRICE": "price", "CLOSE": "price", "PX_OPEN": "open", "OPEN": "open",
    "PX_HIGH": "day_high", "HIGH": "day_high", "PX_LOW": "day_low", "LOW": "day_low",
    "PX_VOLUME": "volume", "VOLUME": "volume", "CHG_NET_1D": "change", "CHANGE": "change",
    "CHG_PCT_1D": "change_pct", "CHANGE_PCT": "change_pct", "PX_YEST_CLOSE": "prev_close",
    "PREV_CLOSE": "prev_close", "NAME": "name", "CRNCY": "currency", "CURRENCY": "currency",
    "EXCH_CODE": "exchange", "EXCHANGE": "exchange",
}
# field (upper-case) -> bar column
_BDH = {
    "PX_LAST": "close", "LAST_PRICE": "close", "CLOSE": "close", "PX_OPEN": "open", "OPEN": "open",
    "PX_HIGH": "high", "HIGH": "high", "PX_LOW": "low", "LOW": "low",
    "PX_VOLUME": "volume", "VOLUME": "volume",
}
_OHLCV = ["open", "high", "low", "close", "volume"]


def _fields(flds, table, what):
    flds = [flds] if isinstance(flds, str) else list(flds)
    for f in flds:
        if f.upper() not in table:
            raise ValueError(f"unsupported {what} field {f!r}; supported: {', '.join(sorted(table))}")
    return flds, [table[f.upper()] for f in flds]


def _tickers(t):
    t = [t] if isinstance(t, str) else list(t)
    return t, [to_symbol(x) for x in t]


def _utc_date(x) -> pd.Timestamp:
    ts = pd.Timestamp(x)
    if ts.tzinfo:
        ts = ts.tz_convert("UTC").tz_localize(None)
    return ts.normalize()


def _iso(ts) -> str:
    return ts.strftime("%Y-%m-%dT%H:%M:%SZ")


def make_span(start=None, end=None, range=None) -> dict:
    """Dates and range are exclusive; neither -> 6mo. end is inclusive (sent as end + 1 day)."""
    if range is not None and (start is not None or end is not None):
        raise ValueError("pass either range or start_date/end_date, not both")
    if range is not None:
        return {"kind": "range", "range": range}
    if start is None and end is None:
        return {"kind": "range", "range": "6mo"}
    if start is None:
        raise ValueError("end_date needs start_date")
    e = _utc_date(end if end is not None else datetime.datetime.now(datetime.timezone.utc))
    return {"kind": "between", "start": _iso(_utc_date(start)), "end": _iso(e + pd.Timedelta(days=1))}


def bdp(client, tickers, flds, backend="pandas"):
    labels, syms = _tickers(tickers)
    flds, cols = _fields(flds, _BDP, "bdp")
    items = client.quotes(list(dict.fromkeys(s.upper() for s in syms)))
    by_sym = {i["symbol"].upper(): i for i in items}
    rows, errors, prov = [], {}, {}
    for label, s in zip(labels, syms):
        item, q = by_sym.get(s.upper()), {}
        if item is None:
            errors[label] = {"kind": "internal", "message": "symbol missing from response"}
        elif item.get("error"):
            errors[label] = {k: item["error"][k] for k in ("kind", "message")}
        else:
            q, prov[label] = item["quote"], item["provenance"]
        rows.append([np.nan if q.get(c) is None else q[c] for c in cols])
    df = pd.DataFrame(rows, index=pd.Index(labels, name="ticker"), columns=flds)
    df.attrs["errors"], df.attrs["provenance"] = errors, prov
    return convert(df, backend)


def _wide(client, labels, syms, flds, cols, span, interval, backend, index_name):
    frames, prov = [], {}
    for label, s in zip(labels, syms):
        r = client.query({"kind": "bars", "symbol": s, "interval": interval, "span": span})
        b = pd.DataFrame(r["data"]["bars"], columns=["ts", *_OHLCV])
        b.index = bar_index(b.pop("ts"), interval)
        frames.append(b[cols].set_axis(flds, axis=1))
        prov[label] = r["provenance"]
    df = pd.concat(frames, axis=1, keys=labels)
    df.columns.names = ["ticker", "field"]
    df.index.name = index_name
    df.attrs["provenance"] = prov
    return convert(df, backend)


def bdh(client, tickers, flds="PX_LAST", start_date=None, end_date=None, *, range=None,
        interval="1d", backend="pandas"):
    labels, syms = _tickers(tickers)
    flds, cols = _fields(flds, _BDH, "bdh")
    span = make_span(start_date, end_date, range)
    return _wide(client, labels, syms, flds, cols, span, interval, backend, "date")


def bdib(client, ticker, dt=None, *, interval="5m", backend="pandas"):
    labels, syms = _tickers(ticker)
    if dt is None:
        span = {"kind": "range", "range": "1d"}
    else:
        d = _utc_date(dt)
        span = {"kind": "between", "start": _iso(d), "end": _iso(d + pd.Timedelta(days=1))}
    return _wide(client, labels, syms, _OHLCV, _OHLCV, span, interval, backend, "ts")
