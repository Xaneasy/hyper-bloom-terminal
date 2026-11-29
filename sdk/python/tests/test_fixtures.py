"""Replays recorded API responses (tests/fixtures/*.json) through httpx.MockTransport.

Matching is deliberately loose: method + path, and for POST /v1/query the body kind + symbol +
interval only. The SDK may send a different span than was recorded (e.g. bdh's `between`), and the
fixture answers anyway; tests that care about the span read it from `calls`.
"""
import json
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

import httpx
import pandas as pd
import pytest

import hyperbloom as hbt
from hyperbloom import Client, HbtError, UnauthorizedError, modern

FIX = Path(__file__).parent / "fixtures"
TOKEN = "0123456789abcdef0123456789abcdef"


def fx(name):
    return json.loads((FIX / f"{name}.json").read_text())


def _key(method, path, body):
    u = urlsplit(path)
    if method == "GET" and u.path == "/v1/bars":  # same data as POST /v1/query bars: share fixtures
        q = dict(parse_qsl(u.query))
        return ("POST", "/v1/query", ("bars", q["symbol"], q.get("interval", "1d")))
    if method == "GET":
        q = dict(parse_qsl(u.query))
        return (method, u.path, tuple(sorted((k, v) for k, v in q.items() if k in ("symbol", "interval"))))
    b = body or {}
    return (method, u.path, (b.get("kind"), b.get("symbol"), b.get("interval")))


ROUTES = {}
for f in FIX.glob("*.json"):
    r = json.loads(f.read_text())
    ROUTES.setdefault(_key(r["request"]["method"], r["request"]["path"], r["request"]["body"]), r)


@pytest.fixture
def api():
    """(make_client(token=TOKEN), calls)"""
    calls = []

    def handler(req: httpx.Request):
        if req.headers.get("authorization") != f"Bearer {TOKEN}":
            u = fx("error_unauthorized")
            return httpx.Response(u["status"], json=u["body"])
        body = json.loads(req.content) if req.content else None
        calls.append((req.method, req.url.path, body))
        key = _key(req.method, str(req.url.raw_path, "ascii"), body)
        hit = ROUTES.get(key)
        if hit is None:
            return httpx.Response(500, json={"kind": "internal", "message": f"no fixture for {key}", "retryable": False})
        out = hit["body"]
        if body and body.get("kind") == "quotes":  # serve only the requested symbols from the recorded batch
            want = set(body["symbols"])
            out = {**out, "data": {"items": [i for i in out["data"]["items"] if i["symbol"] in want]}}
            if want - {i["symbol"] for i in out["data"]["items"]}:
                return httpx.Response(500, json={"kind": "internal", "message": f"no fixture for {want}", "retryable": False})
        return httpx.Response(hit["status"], json=out)

    def make(token=TOKEN):
        return Client("http://127.0.0.1:8765", token, transport=httpx.MockTransport(handler))

    return make, calls


def closes(name):
    return [b["close"] for b in fx(name)["body"]["data"]["bars"]]


def test_health_and_capabilities(api):
    c = api[0]()
    assert c.health() == fx("health")["body"]
    assert hbt.modern.capabilities(c) == fx("capabilities")["body"]


def test_bad_token_unauthorized(api):
    with pytest.raises(UnauthorizedError) as e:
        api[0]("wrong").health()
    assert e.value.status == 401 and e.value.kind == fx("error_unauthorized")["body"]["kind"]


def test_not_found(api):
    with pytest.raises(HbtError) as e:
        api[0]().quote("ZZZZNOTREAL")
    assert (e.value.kind, e.value.status, e.value.retryable) == ("not_found", 404, False)


def test_bdp_single_string(api):
    df = blp_bdp(api, "AAPL", "PX_LAST")
    assert list(df.index) == ["AAPL"] and list(df.columns) == ["PX_LAST"]
    assert df.loc["AAPL", "PX_LAST"] == 358.54
    assert df.attrs["errors"] == {} and df.attrs["provenance"]["AAPL"]["source"] == "yahoo"


def blp_bdp(api, *a, **k):
    return hbt.blp.bdp(api[0](), *a, **k)


def test_bdp_list_with_invalid_symbol(api):
    df = blp_bdp(api, ["AAPL", "ZZZZNOTREAL"], ["PX_LAST", "CHG_NET_1D", "CHG_PCT_1D", "VOLUME", "NAME"])
    assert list(df.index) == ["AAPL", "ZZZZNOTREAL"]
    assert df.loc["AAPL"].tolist() == [358.54, 2.9600000000000364, 0.8324427695596031, 22683910.0, "Apple Inc."]
    assert df.loc["ZZZZNOTREAL", ["PX_LAST", "CHG_NET_1D", "CHG_PCT_1D", "VOLUME"]].isna().all()
    assert df.attrs["errors"]["ZZZZNOTREAL"]["kind"] == "not_found"
    assert list(df.attrs["provenance"]) == ["AAPL"]


def test_bdp_bloomberg_ticker_keeps_label(api):
    df = blp_bdp(api, "AAPL US Equity", "PX_LAST")
    assert list(df.index) == ["AAPL US Equity"] and df.iloc[0, 0] == 358.54


def test_bdh_daily(api):
    make, calls = api
    df = hbt.blp.bdh(make(), "AAPL", ["PX_OPEN", "PX_LAST", "VOLUME"], range="1y", interval="1d")
    bars = fx("query_bars_aapl_1d")["body"]["data"]["bars"]
    assert df.columns.tolist() == [("AAPL", "PX_OPEN"), ("AAPL", "PX_LAST"), ("AAPL", "VOLUME")]
    assert df.columns.names == ["ticker", "field"]
    assert df[("AAPL", "PX_LAST")].tolist() == [b["close"] for b in bars]
    assert df[("AAPL", "PX_OPEN")].tolist() == [b["open"] for b in bars]
    assert df.index.tz is None and (df.index == df.index.normalize()).all()
    assert df.index[0] == pd.to_datetime(bars[0]["ts"], unit="s").normalize()
    assert df.attrs["provenance"]["AAPL"]["source"] == "yahoo"
    assert calls[-1][2]["span"] == {"kind": "range", "range": "1y"}


def test_bdh_dates_send_between_span(api):
    make, calls = api
    hbt.blp.bdh(make(), "AAPL", start_date="2025-12-01", end_date="2025-12-31")
    assert calls[-1][2]["span"] == {"kind": "between", "start": "2025-12-01T00:00:00Z",
                                    "end": "2026-01-01T00:00:00Z"}


def test_bdib_intraday(api):
    df = hbt.blp.bdib(api[0](), "AAPL")
    assert str(df.index.tz) == "UTC"
    assert df.columns.tolist() == [("AAPL", c) for c in ("open", "high", "low", "close", "volume")]
    assert df[("AAPL", "close")].tolist() == closes("bars_aapl_5m")
    assert df.index.is_monotonic_increasing


def test_modern_quote(api):
    df = modern.quote(api[0](), ["AAPL", "ZZZZNOTREAL"])
    assert len(df) == 1 and df.loc[0, "symbol"] == "AAPL" and df.loc[0, "price"] == 358.54
    assert {"source", "fetched_at", "as_of", "delay", "cache_hit"} <= set(df.columns)
    assert df.loc[0, "source"] == "yahoo" and df.loc[0, "delay"] == "delayed"
    assert str(df["fetched_at"].dt.tz) == "UTC"
    assert df.attrs["errors"]["ZZZZNOTREAL"]["kind"] == "not_found"


def test_modern_bars(api):
    df = modern.bars(api[0](), "AAPL", "5m", range="1d")
    assert df.columns.tolist() == ["ts", "open", "high", "low", "close", "volume", "adj_close",
                                   "source", "fetched_at", "as_of", "delay", "cache_hit"]
    assert str(df["ts"].dt.tz) == "UTC" and df["close"].tolist() == closes("bars_aapl_5m")
    assert (df["source"] == "yahoo").all()


def test_modern_sql_typed(api):
    df = modern.sql(api[0](), fx("sql_bars_summary")["request"]["body"]["sql"])
    assert df.columns.tolist() == ["symbol", "interval", "n", "first_ts", "last_ts"]
    assert df["n"].tolist() == [251, 43] and df["n"].dtype.kind == "i"
    assert df.attrs["truncated"] is False


@pytest.mark.parametrize("ts_type,date_type", [("Timestamp(µs)", "Date32"), ("TIMESTAMP", "DATE")])
def test_sql_time_columns_both_spellings(ts_type, date_type):
    body = {"columns": [{"name": "t", "type": ts_type}, {"name": "d", "type": date_type}],
            "rows": [["2025-11-28T14:30:00Z", "2025-11-28"]], "truncated": False}
    c = Client("http://h", "t", transport=httpx.MockTransport(lambda r: httpx.Response(200, json=body)))
    df = modern.sql(c, "select 1")
    assert str(df["t"].dt.tz) == "UTC" and df["d"].iloc[0] == pd.Timestamp("2025-11-28")


def test_polars_backend(api):
    pl = pytest.importorskip("polars")
    c = api[0]()
    b = modern.bars(c, "AAPL", "5m", range="1d", backend="polars")
    assert isinstance(b, pl.DataFrame) and b.height == len(closes("bars_aapl_5m"))
    assert {"ts", "close", "source"} <= set(b.columns)
    w = hbt.blp.bdh(c, "AAPL", "PX_LAST", range="1y", backend="polars")
    assert w.columns == ["date", "AAPL.PX_LAST"] and w["AAPL.PX_LAST"].to_list() == closes("query_bars_aapl_1d")


def test_bad_backend(api):
    with pytest.raises(ValueError, match="backend"):
        modern.bars(api[0](), "AAPL", "5m", range="1d", backend="numpy")
