import json

import httpx
import pytest

from hyperbloom import Client, HbtError, NotRunningError, UnauthorizedError
from hyperbloom import client as client_mod
from hyperbloom.blp import _BDH, _BDP, _fields, make_span, to_symbol


@pytest.mark.parametrize("t,want", [
    ("AAPL", "AAPL"), ("BTC-USD", "BTC-USD"), ("EURUSD=X", "EURUSD=X"), ("^GSPC", "^GSPC"),
    ("AAPL US Equity", "AAPL"), ("AAPL UW Equity", "AAPL"), ("BRK/B US Equity", "BRK-B"),
    ("SPX Index", "^GSPC"), ("INDU Index", "^DJI"), ("CCMP Index", "^IXIC"), ("NDX Index", "^NDX"),
    ("RTY Index", "^RUT"), ("VIX Index", "^VIX"), ("DAX Index", "^DAX"),
    ("EURUSD Curncy", "EURUSD=X"), ("XBTUSD Curncy", "BTC-USD"), ("XETUSD Curncy", "ETH-USD"),
])
def test_to_symbol(t, want):
    assert to_symbol(t) == want


@pytest.mark.parametrize("t", ["VOD LN Equity", "CL1 Comdty", "AAPL US Bogus", "EUR Curncy"])
def test_to_symbol_rejects(t):
    with pytest.raises(ValueError, match=t):
        to_symbol(t)


def test_fields():
    assert _fields("px_last", _BDH, "bdh") == (["px_last"], ["close"])
    assert _fields(["PX_LAST", "CHG_PCT_1D", "name"], _BDP, "bdp")[1] == ["price", "change_pct", "name"]
    with pytest.raises(ValueError, match="PX_LAST"):
        _fields("NAME", _BDH, "bdh")  # bdp-only
    with pytest.raises(ValueError, match="BOGUS"):
        _fields(["BOGUS"], _BDP, "bdp")


def test_span():
    assert make_span() == {"kind": "range", "range": "6mo"}
    assert make_span(range="1y") == {"kind": "range", "range": "1y"}
    assert make_span("2024-01-02", "2024-01-31") == {
        "kind": "between", "start": "2024-01-02T00:00:00Z", "end": "2024-02-01T00:00:00Z"}
    import datetime as d
    assert make_span(d.date(2024, 1, 2), d.datetime(2024, 1, 2, 15))["end"] == "2024-01-03T00:00:00Z"
    with pytest.raises(ValueError):
        make_span("2024-01-01", range="1y")
    with pytest.raises(ValueError):
        make_span(end="2024-01-01")


@pytest.fixture
def clean(monkeypatch, tmp_path):
    for k in ("HBT_API_URL", "HBT_API_TOKEN", "XDG_DATA_HOME", "APPDATA"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("HOME", tmp_path.as_posix())
    monkeypatch.setenv("APPDATA", (tmp_path / "AppData").as_posix())
    monkeypatch.setenv("XDG_DATA_HOME", (tmp_path / "xdg").as_posix())
    return tmp_path


def _auth(c):
    return c._http.headers["authorization"], str(c._http.base_url)


def test_discovery_order(clean, monkeypatch):
    f = client_mod.app_data_dir() / "api.json"
    f.parent.mkdir(parents=True)
    f.write_text(json.dumps({"url": "http://127.0.0.1:1/", "token": "file"}))
    assert _auth(Client()) == ("Bearer file", "http://127.0.0.1:1")
    monkeypatch.setenv("HBT_API_URL", "http://127.0.0.1:2")
    monkeypatch.setenv("HBT_API_TOKEN", "env")
    assert _auth(Client()) == ("Bearer env", "http://127.0.0.1:2")
    assert _auth(Client("http://127.0.0.1:3", "arg")) == ("Bearer arg", "http://127.0.0.1:3")


def test_missing_file_not_running(clean):
    with pytest.raises(NotRunningError, match="start Hyper Bloom Terminal"):
        Client()


def test_connection_refused_not_running(clean):
    def refuse(request):
        raise httpx.ConnectError("refused")

    c = Client("http://127.0.0.1:1", "t", transport=httpx.MockTransport(refuse))
    with pytest.raises(NotRunningError):
        c.health()


@pytest.mark.parametrize("status,cls", [(401, UnauthorizedError), (400, HbtError), (502, HbtError)])
def test_error_mapping(status, cls):
    body = {"kind": "invalid_request" if status == 400 else "x", "message": "boom", "retryable": status == 502}
    c = Client("http://h", "t", transport=httpx.MockTransport(lambda r: httpx.Response(status, json=body)))
    with pytest.raises(cls) as e:
        c.query({"kind": "quote", "symbol": "AAPL"})
    assert (e.value.kind, e.value.message, e.value.retryable, e.value.status) == (
        body["kind"], "boom", body["retryable"], status)


def test_error_mapping_non_json_body():
    c = Client("http://h", "t", transport=httpx.MockTransport(lambda r: httpx.Response(500, text="oops")))
    with pytest.raises(HbtError) as e:
        c.health()
    assert e.value.status == 500


def test_bearer_header_sent():
    seen = {}

    def h(r):
        seen["auth"] = r.headers["authorization"]
        return httpx.Response(200, json={"status": "ok", "version": "1"})

    Client("http://h", "tok", transport=httpx.MockTransport(h)).health()
    assert seen["auth"] == "Bearer tok"


def test_naive_datetime_sent_as_utc_z():
    import datetime as d
    seen = {}

    def h(r):
        seen.update(r.url.params)
        return httpx.Response(200, json={})

    c = Client("http://h", "t", transport=httpx.MockTransport(h))
    c.bars("AAPL", start=d.datetime(2024, 1, 1), end=d.date(2024, 2, 1))
    assert (seen["start"], seen["end"]) == ("2024-01-01T00:00:00Z", "2024-02-01")


def _api_json_client(token_ok, explicit=None):
    f = client_mod.app_data_dir() / "api.json"
    f.parent.mkdir(parents=True)
    f.write_text(json.dumps({"url": "http://h", "token": "old"}))
    seen = []

    def h(r):
        seen.append(r.headers["authorization"])
        ok = r.headers["authorization"] == f"Bearer {token_ok}"
        return httpx.Response(200 if ok else 401, json={"kind": "unauthorized", "message": "no"})

    args = ("http://h", explicit) if explicit else ()
    return f, seen, Client(*args, transport=httpx.MockTransport(h))


def test_stale_discovered_token_is_reloaded_once(clean):
    f, seen, c = _api_json_client("new")
    f.write_text(json.dumps({"url": "http://h", "token": "new"}))  # app restarted
    c.health()
    assert seen == ["Bearer old", "Bearer new"]


def test_explicit_token_is_not_retried(clean):
    f, seen, c = _api_json_client("new", explicit="mine")
    f.write_text(json.dumps({"url": "http://h", "token": "new"}))
    with pytest.raises(UnauthorizedError):
        c.health()
    assert seen == ["Bearer mine"]
