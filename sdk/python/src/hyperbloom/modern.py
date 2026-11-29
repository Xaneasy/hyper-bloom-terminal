"""Plain, provider-shaped API: raw quote fields, bars, SQL."""
import pandas as pd

from .frames import bars_frame, convert, prov_row


def quote(client, symbols, backend="pandas"):
    symbols = [symbols] if isinstance(symbols, str) else list(symbols)
    rows, errors = [], {}
    for it in client.quotes(symbols):
        if it.get("error"):
            errors[it["symbol"]] = {k: it["error"][k] for k in ("kind", "message")}
        else:
            rows.append({**it["quote"], **prov_row(it["provenance"])})
    df = pd.DataFrame(rows)
    df.attrs["errors"] = errors
    return convert(df, backend)


def bars(client, symbol, interval="1d", range=None, start=None, end=None, backend="pandas"):
    return convert(bars_frame(client.bars(symbol, interval, range, start, end)), backend)


def sql(client, query, limit=None, backend="pandas"):
    r = client.sql(query, limit)
    df = pd.DataFrame(r["rows"], columns=[c["name"] for c in r["columns"]])
    for c in r["columns"]:
        t = c["type"].lower()  # DuckDB ("TIMESTAMP", "DATE") or Arrow ("Timestamp(µs)", "Date32") names
        if t.startswith("timestamp"):
            df[c["name"]] = pd.to_datetime(df[c["name"]], utc=True)
        elif t.startswith("date"):
            df[c["name"]] = pd.to_datetime(df[c["name"]])
    df.attrs["truncated"] = r["truncated"]
    return convert(df, backend)


def capabilities(client) -> list:
    return client.capabilities()


def export(client, req, format) -> bytes:
    return client.export(req, format)
