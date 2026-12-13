"""Unit tests for tick timeframe parsing, tick-bar aggregation, and /api/mt5/ticks."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.main import app  # noqa: E402
from app.mt5_client import (  # noqa: E402
    MT5InvalidTimeframeError,
    _aggregate_ticks_to_bars,
    is_tick_timeframe,
    mt5_client,
    parse_tick_timeframe,
)


def test_parse_tick_timeframe_valid_and_invalid() -> None:
    assert parse_tick_timeframe("T") == 1
    assert parse_tick_timeframe("1T") == 1
    assert parse_tick_timeframe("10T") == 10
    assert parse_tick_timeframe("100t") == 100
    assert parse_tick_timeframe("1000T") == 1000
    assert parse_tick_timeframe("5m") is None
    assert parse_tick_timeframe("60") is None
    assert parse_tick_timeframe("1D") is None

    assert is_tick_timeframe("50T") is True
    assert is_tick_timeframe("15") is False

    with pytest.raises(MT5InvalidTimeframeError):
        parse_tick_timeframe("0T")
    with pytest.raises(MT5InvalidTimeframeError):
        parse_tick_timeframe("500000T")


def test_aggregate_ticks_to_bars_preserves_ohlcv_and_seq() -> None:
    ticks = [
        {"time_ms": 1_700_000_000_000, "bid": 1.1000, "ask": 1.1002, "last": 0.0, "price": 1.1000, "volume": 2.0, "flags": 0},
        {"time_ms": 1_700_000_000_000, "bid": 1.1010, "ask": 1.1012, "last": 0.0, "price": 1.1010, "volume": 3.0, "flags": 0},
        {"time_ms": 1_700_000_000_000, "bid": 1.0995, "ask": 1.0997, "last": 0.0, "price": 1.0995, "volume": 1.5, "flags": 0},
        {"time_ms": 1_700_000_000_000, "bid": 1.1005, "ask": 1.1008, "last": 0.0, "price": 1.1005, "volume": 4.0, "flags": 0},
        {"time_ms": 1_700_000_000_005, "bid": 1.1020, "ask": 1.1023, "last": 0.0, "price": 1.1020, "volume": 2.5, "flags": 0},
    ]

    bars = _aggregate_ticks_to_bars(ticks, ticks_per_bar=2, point=0.0001, seq_start=10)
    assert len(bars) == 3

    assert bars[0]["time"] == 1_700_000_000_000
    assert bars[0]["open"] == 1.1000
    assert bars[0]["high"] == 1.1010
    assert bars[0]["low"] == 1.1000
    assert bars[0]["close"] == 1.1010
    assert bars[0]["volume"] == 5.0
    assert bars[0]["spread"] == 2
    assert bars[0]["seq"] == 10

    # Second bar opens in the exact same millisecond but has seq=11
    assert bars[1]["time"] == 1_700_000_000_000
    assert bars[1]["open"] == 1.0995
    assert bars[1]["high"] == 1.1005
    assert bars[1]["low"] == 1.0995
    assert bars[1]["close"] == 1.1005
    assert bars[1]["volume"] == 5.5
    assert bars[1]["spread"] == 3
    assert bars[1]["seq"] == 11

    assert bars[2]["time"] == 1_700_000_000_005
    assert bars[2]["close"] == 1.1020
    assert bars[2]["seq"] == 12


def test_mt5_ticks_endpoint_contract(monkeypatch: pytest.MonkeyPatch) -> None:
    sample = {
        "ticks": [
            {
                "time_ms": 1_700_000_001_000,
                "bid": 2650.10,
                "ask": 2650.30,
                "last": 0.0,
                "price": 2650.10,
                "volume": 1.0,
                "flags": 2,
            }
        ],
        "count": 1,
        "total_raw": 1,
    }
    monkeypatch.setattr(mt5_client, "get_ticks_range", lambda **kwargs: sample)

    client = TestClient(app)
    resp = client.get(
        "/api/mt5/ticks",
        params={"symbol": "XAUUSD", "from_ms": 1_700_000_000_000, "to_ms": 1_700_000_060_000},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["symbol"] == "XAUUSD"
    assert data["count"] == 1
    assert data["total_raw"] == 1
    assert data["ticks"][0]["price"] == 2650.10


def test_accelerated_tick_engine_numpy_parity() -> None:
    import numpy as np
    from app.tick_accel import (
        ACTIVE_TICK_ENGINE,
        aggregate_mt5_ticks_to_bars,
        filter_and_downsample_mt5_ticks,
    )

    assert ACTIVE_TICK_ENGINE in ("rust", "numpy")
    dtype = np.dtype(
        [
            ("time_msc", "<i8"),
            ("bid", "<f8"),
            ("ask", "<f8"),
            ("last", "<f8"),
            ("volume", "<u8"),
            ("volume_real", "<f8"),
            ("flags", "<u4"),
        ]
    )
    raw = np.array(
        [
            (1_700_000_000_000, 1.1000, 1.1002, 0.0, 2, 0.0, 2),
            (1_700_000_000_000, 1.1015, 1.1017, 0.0, 3, 0.0, 2),
            (1_700_000_000_000, 1.0990, 1.0993, 0.0, 4, 0.0, 2),
            (1_700_000_000_005, 1.1008, 1.1010, 0.0, 5, 0.0, 2),
        ],
        dtype=dtype,
    )

    bars = aggregate_mt5_ticks_to_bars(raw, ticks_per_bar=2, tz_offset_seconds=0, point=0.0001)
    assert len(bars) == 2
    assert bars[0]["open"] == 1.1000
    assert bars[0]["high"] == 1.1015
    assert bars[0]["close"] == 1.1015
    assert bars[0]["volume"] == 5.0
    assert bars[0]["seq"] == 0
    assert bars[1]["low"] == 1.0990
    assert bars[1]["close"] == 1.1008
    assert bars[1]["seq"] == 1

    ticks_out, total_raw = filter_and_downsample_mt5_ticks(
        raw, tz_offset_seconds=0, from_ms=1_700_000_000_000, to_ms=1_700_000_000_010, max_ticks=10
    )
    assert total_raw == 4
    assert len(ticks_out) == 4
    assert ticks_out[1]["price"] == 1.1015


def test_mt5_order_requires_explicit_confirmation(monkeypatch: pytest.MonkeyPatch) -> None:
    called = {"count": 0}

    def fake_place(**kwargs):
        called["count"] += 1
        return {"ok": True, "order": 12345, "deal": 67890, "price": 2650.5, "volume": 0.1, "retcode": 10009, "comment": "ok"}

    monkeypatch.setattr(mt5_client, "place_order", fake_place)
    client = TestClient(app)

    # Without confirm_live=True -> must be refused (HTTP 400)
    denied = client.post(
        "/api/mt5/order",
        json={"symbol": "XAUUSD", "side": "buy", "order_type": "market", "volume": 0.1},
    )
    assert denied.status_code == 400
    assert called["count"] == 0

    # With confirm_live=True -> routed cleanly
    ok = client.post(
        "/api/mt5/order",
        json={
            "symbol": "XAUUSD",
            "side": "buy",
            "order_type": "market",
            "volume": 0.1,
            "confirm_live": True,
        },
    )
    assert ok.status_code == 200
    assert ok.json()["order"] == 12345
    assert called["count"] == 1


def test_cloudflare_workers_ai_models_and_status() -> None:
    from app.cloudflare_runner import is_cloudflare_model, list_cloudflare_models

    cf_models = list_cloudflare_models()
    assert len(cf_models) >= 5
    assert all(is_cloudflare_model(m["id"]) for m in cf_models)

    client = TestClient(app)
    resp = client.get("/api/ai/cloudflare/status")
    assert resp.status_code == 200
    data = resp.json()
    assert "configured" in data
    assert "models" in data
    assert "api_token" not in data



