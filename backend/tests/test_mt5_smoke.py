"""Smoke tests for FAZ 1: MT5 REST/WS endpoints, single-lock safety, and SQLite storage."""

from __future__ import annotations

import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.main import app  # noqa: E402
from app.mt5_client import MT5Client, mt5_client, resolve_mt5_timeframe  # noqa: E402
from app.storage import TerminalStorage  # noqa: E402


def _pick_active_symbol(client: TestClient) -> str:
    resp = client.get("/api/mt5/symbols", params={"only_visible": True, "limit": 20})
    assert resp.status_code == 200
    symbols = resp.json()["symbols"]
    if not symbols:
        resp = client.get("/api/mt5/symbols", params={"limit": 20})
        assert resp.status_code == 200
        symbols = resp.json()["symbols"]
    assert symbols, "MT5 returned zero symbols"
    for item in symbols:
        ticker = item["ticker"]
        bars_resp = client.get(
            "/api/mt5/bars",
            params={"symbol": ticker, "timeframe": "5m", "limit": 5},
        )
        if bars_resp.status_code == 200 and bars_resp.json()["count"] >= 2:
            return ticker
    pytest.fail("No visible MT5 symbol returned historical 5m bars")


def test_mt5_symbols_not_empty() -> None:
    with TestClient(app) as client:
        resp = client.get("/api/mt5/symbols")
        assert resp.status_code == 200
        payload = resp.json()
        assert payload["count"] > 0
        assert len(payload["symbols"]) == payload["count"]
        first = payload["symbols"][0]
        assert "ticker" in first and isinstance(first["ticker"], str)
        assert "digits" in first and "pipsize" in first


def test_mt5_bars_ascending_utc_ms_and_pagination() -> None:
    with TestClient(app) as client:
        symbol = _pick_active_symbol(client)

        page1_resp = client.get(
            "/api/mt5/bars",
            params={"symbol": symbol, "timeframe": "5m", "limit": 120},
        )
        assert page1_resp.status_code == 200
        page1 = page1_resp.json()["bars"]
        assert len(page1) >= 20

        times1 = [b["time"] for b in page1]
        assert all(isinstance(t, int) and t > 1_000_000_000_000 for t in times1)
        assert times1 == sorted(times1)
        assert len(set(times1)) == len(times1)

        sample = page1[-1]
        for key in ("time", "open", "high", "low", "close", "volume"):
            assert key in sample
        assert sample["high"] >= sample["low"]
        assert sample["volume"] >= 0

        oldest_ms = times1[0]
        page2_resp = client.get(
            "/api/mt5/bars",
            params={"symbol": symbol, "timeframe": "5m", "limit": 120, "to_ms": oldest_ms},
        )
        assert page2_resp.status_code == 200
        page2 = page2_resp.json()["bars"]
        assert len(page2) > 0

        times2 = [b["time"] for b in page2]
        assert times2 == sorted(times2)
        assert len(set(times2)) == len(times2)
        assert times2[-1] < oldest_ms
        assert set(times1).isdisjoint(set(times2))


def test_mt5_symbol_not_found_and_info() -> None:
    with TestClient(app) as client:
        missing = client.get("/api/mt5/bars", params={"symbol": "__INVALID_SYM_999__"})
        assert missing.status_code == 404

        symbol = _pick_active_symbol(client)
        info_resp = client.get("/api/mt5/symbol-info", params={"symbol": symbol})
        assert info_resp.status_code == 200
        info = info_resp.json()
        assert info["ticker"] == symbol
        assert info["digits"] >= 0
        assert info["point"] > 0


def test_mt5_ws_stream_delivers_bar() -> None:
    with TestClient(app) as client:
        symbol = _pick_active_symbol(client)
        with client.websocket_connect(f"/ws/mt5/stream?symbol={symbol}&timeframe=5m") as ws:
            msg = ws.receive_json()
            assert msg["type"] == "bar"
            assert msg["symbol"] == symbol
            assert msg["timeframe"] == "5m"
            assert isinstance(msg["closed"], bool)
            bar = msg["bar"]
            assert isinstance(bar["time"], int) and bar["time"] > 1_000_000_000_000
            assert bar["high"] >= bar["low"]


def test_single_lock_concurrency_and_workers_config() -> None:
    assert hasattr(mt5_client, "lock")
    assert isinstance(mt5_client.lock, type(threading.Lock()))
    assert isinstance(MT5Client().lock, type(threading.Lock()))

    # Verify '1m' (minute) vs '1M' (month) resolution distinction
    assert resolve_mt5_timeframe("1m") != resolve_mt5_timeframe("1M")

    with TestClient(app) as client:
        health = client.get("/api/health").json()
        assert health["mt5_connected"] is True
        assert health["workers"] == 1

        symbol = _pick_active_symbol(client)
        with ThreadPoolExecutor(max_workers=6) as pool:
            futures = [
                pool.submit(mt5_client.get_bars, symbol, "5m", 30)
                for _ in range(6)
            ]
            results = [f.result(timeout=15) for f in futures]
        assert all(len(bars) > 0 for bars in results)
        ref_times = [b["time"] for b in results[0]]
        for bars in results[1:]:
            assert [b["time"] for b in bars] == ref_times


def test_sqlite_storage_crud(tmp_path: Path) -> None:
    db_file = tmp_path / "test_terminal.db"
    store = TerminalStorage(db_file)
    store.init_db()
    try:
        sess = store.create_chat_session(title="Analiz", model="gemini-4-neon-medium")
        store.add_chat_message(sess["id"], "user", "XAUUSD analiz et", {"symbol": "XAUUSD.r"})
        msgs = store.get_chat_messages(sess["id"])
        assert len(msgs) == 1
        assert msgs[0]["metadata"] == {"symbol": "XAUUSD.r"}
        assert len(store.list_chat_sessions()) == 1

        script = store.save_pine_script(title="EMA Cross", code="//@version=5\nindicator('EMA')")
        assert store.get_pine_script(script["id"])["title"] == "EMA Cross"
        assert len(store.list_pine_scripts()) == 1

        store.set_watchlist(["EURUSD.r", "XAUUSD.r"])
        store.add_watchlist_symbol("GBPUSD.r")
        wl = [item["symbol"] for item in store.get_watchlist()]
        assert wl == ["EURUSD.r", "XAUUSD.r", "GBPUSD.r"]
        assert store.remove_watchlist_symbol("GBPUSD.r") is True

        layout = store.save_layout("Default", {"grid": "1x1"})
        assert store.get_layout(layout["id"])["is_active"] is True
        assert len(store.list_layouts()) == 1
        assert store.delete_pine_script(script["id"]) is True
        assert store.delete_chat_session(sess["id"]) is True
        assert store.delete_layout(layout["id"]) is True
    finally:
        store.close()
