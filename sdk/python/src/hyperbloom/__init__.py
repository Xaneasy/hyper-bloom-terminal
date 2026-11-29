"""Hyper Bloom Terminal SDK: `import hyperbloom as hbt`."""
import functools

from . import blp, modern
from .client import Client
from .errors import HbtError, NotRunningError, UnauthorizedError

_client = None


def connect(url=None, token=None, **kw) -> Client:
    """Replace the default client."""
    global _client
    _client = Client(url, token, **kw)
    return _client


def _default() -> Client:
    return _client or connect()


def _bind(fn):
    @functools.wraps(fn)
    def run(*a, **k):
        return fn(_default(), *a, **k)

    return run


bdp, bdh, bdib = map(_bind, (blp.bdp, blp.bdh, blp.bdib))
quote, bars, sql, capabilities, export = map(
    _bind, (modern.quote, modern.bars, modern.sql, modern.capabilities, modern.export)
)


def health() -> dict:
    return _default().health()


__all__ = ["Client", "connect", "bdp", "bdh", "bdib", "quote", "bars", "sql", "capabilities",
           "health", "export", "HbtError", "NotRunningError", "UnauthorizedError"]
