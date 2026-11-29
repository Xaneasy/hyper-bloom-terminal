"""Needs the app running with network: pytest sdk/python -m live"""
import numpy as np
import pytest

import hyperbloom as hbt

pytestmark = pytest.mark.live


def test_bdh_matches_chart_bars():
    got = hbt.bdh("AAPL", "close", range="6mo")
    resp = hbt.Client().query({"kind": "bars", "symbol": "AAPL", "interval": "1d",
                               "span": {"kind": "range", "range": "6mo"}})
    want = [b["close"] for b in resp["data"]["bars"]]
    assert len(want) > 50
    np.testing.assert_allclose(got[("AAPL", "close")].to_numpy(), want)


def test_bdp_returns_data():
    df = hbt.bdp(["AAPL", "MSFT"], ["PX_LAST", "CHG_PCT_1D", "VOLUME"])
    assert df["PX_LAST"].notna().all()
    assert set(df.attrs["provenance"]) == {"AAPL", "MSFT"}


def test_bdib_returns_data():
    df = hbt.bdib("AAPL")
    assert len(df) > 0 and str(df.index.tz) == "UTC"


def test_sql_count():
    assert hbt.sql("select count(*) as n from bars")["n"].iloc[0] >= 0


def test_bad_token_unauthorized():
    url = hbt.Client()._http.base_url
    with pytest.raises(hbt.UnauthorizedError):
        hbt.Client(str(url), "wrong").health()
