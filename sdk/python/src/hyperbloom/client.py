import json
import os
import sys
from pathlib import Path

import httpx

from .errors import HbtError, NotRunningError, UnauthorizedError

APP_ID = "com.hyperbloom.terminal"
_START = "start Hyper Bloom Terminal (or set HBT_API_URL and HBT_API_TOKEN)"


def app_data_dir() -> Path:
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / APP_ID
    if sys.platform.startswith("win"):
        return Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming") / APP_ID
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / APP_ID


def _discover(url, token):
    """args -> env -> api.json, per field."""
    url = url or os.environ.get("HBT_API_URL")
    token = token or os.environ.get("HBT_API_TOKEN")
    if not (url and token):
        path = app_data_dir() / "api.json"
        try:
            info = json.loads(path.read_text())
            url, token = url or info["url"], token or info["token"]
        except FileNotFoundError:
            raise NotRunningError(f"{path} not found: {_START}") from None
        except (OSError, ValueError, KeyError, TypeError) as e:
            raise NotRunningError(f"cannot use {path} ({e!r}): {_START}") from None
    return url.rstrip("/"), token


def _raise_for(r: httpx.Response):
    try:
        b = r.json()
        err = HbtError(b["kind"], b["message"], bool(b.get("retryable", False)), r.status_code)
    except (ValueError, KeyError, TypeError):
        err = HbtError("internal", f"HTTP {r.status_code}: {r.text[:200]}", False, r.status_code)
    if r.status_code == 401:
        err = UnauthorizedError(err.kind, err.message, err.retryable, 401)
    raise err


class Client:
    def __init__(self, url=None, token=None, *, timeout=30.0, transport=None):
        url, token = _discover(url, token)
        self._http = httpx.Client(
            base_url=url, headers={"Authorization": f"Bearer {token}"},
            timeout=timeout, transport=transport,
        )

    def _send(self, method, path, **kw) -> httpx.Response:
        try:
            r = self._http.request(method, path, **kw)
        except httpx.ConnectError:
            raise NotRunningError(f"cannot connect to {self._http.base_url}: {_START}") from None
        if r.status_code >= 300:
            _raise_for(r)
        return r

    def health(self) -> dict:
        return self._send("GET", "/v1/health").json()

    def capabilities(self) -> list:
        return self._send("GET", "/v1/capabilities").json()

    def query(self, req: dict) -> dict:
        return self._send("POST", "/v1/query", json=req).json()

    def quote(self, symbol: str) -> dict:
        return self._send("GET", "/v1/quote", params={"symbol": symbol}).json()

    def quotes(self, symbols) -> list:
        """Batch quote items (the server caps a request at 50 symbols, so chunk)."""
        symbols = list(symbols)
        items = []
        for i in range(0, len(symbols), 50):
            req = {"kind": "quotes", "symbols": symbols[i : i + 50]}
            items += self.query(req)["data"]["items"]
        return items

    def bars(self, symbol, interval="1d", range=None, start=None, end=None) -> dict:
        p = {"symbol": symbol, "interval": interval, "range": range, "start": start, "end": end}
        p = {k: v.isoformat() if hasattr(v, "isoformat") else v for k, v in p.items() if v is not None}
        return self._send("GET", "/v1/bars", params=p).json()

    def sql(self, query: str, limit=None) -> dict:
        body = {"sql": query} if limit is None else {"sql": query, "limit": limit}
        return self._send("POST", "/v1/sql", json=body).json()

    def export(self, req: dict, format: str) -> bytes:
        return self._send("POST", "/v1/export", json={"req": req, "format": format}).content
