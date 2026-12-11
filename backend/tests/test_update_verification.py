"""Verification gate tests for deep MT5 pagination, live ticks/spread, and AI signal guardrails."""

from __future__ import annotations

import asyncio
import json
import socket
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pytest
import uvicorn
import websockets
from fastapi.testclient import TestClient

_ROOT_DIR = Path(__file__).resolve().parents[2]
_BACKEND_DIR = _ROOT_DIR / "backend"
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402
from app.mt5_client import mt5_client  # noqa: E402
from app.storage import storage  # noqa: E402
from app.trade_signals import evaluate_signal_tick, validate_trade_signal  # noqa: E402


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _pick_active_symbol(client: TestClient) -> str:
    resp = client.get("/api/mt5/symbols", params={"only_visible": True, "limit": 50})
    assert resp.status_code == 200
    items = resp.json().get("symbols", [])
    assert items, "No visible MT5 symbols found for live verification"
    preferred = ("AUDUSD.r", "EURUSD.r", "GBPUSD.r", "EURUSD", "XAUUSD.r", "XAUUSD")
    names = [s["ticker"] for s in items]
    for p in preferred:
        if p in names:
            return p
    return names[0]


def test_mt5_deep_pagination_three_pages_weekend_crossing_and_spread() -> None:
    """Verify 3 consecutive backward pages: strictly older, 0 duplicates, ascending, weekend crossing, int spread."""
    with TestClient(app) as client:
        symbol = _pick_active_symbol(client)

        pages: list[list[dict[str, Any]]] = []
        to_ms: int | None = None

        for page_idx in range(3):
            params: dict[str, Any] = {
                "symbol": symbol,
                "timeframe": "1h",
                "limit": 500,
            }
            if to_ms is not None:
                params["to_ms"] = to_ms

            resp = client.get("/api/mt5/bars", params=params)
            assert resp.status_code == 200, f"Page {page_idx} failed: {resp.text}"
            assert resp.headers.get("X-MT5-Has-More") in ("true", "false")
            body = resp.json()
            bars = body["bars"]
            assert len(bars) >= 100, f"Expected substantial history on page {page_idx}, got {len(bars)}"

            # Ascending order & integer spread on every bar
            times = [b["time"] for b in bars]
            assert times == sorted(times), f"Page {page_idx} timestamps are not ascending"
            assert len(set(times)) == len(times), f"Page {page_idx} contains duplicate timestamps"
            for b in bars:
                assert "spread" in b and isinstance(b["spread"], int), f"Invalid spread field in bar: {b}"

            if to_ms is not None:
                assert times[-1] < to_ms, f"Page {page_idx} newest bar {times[-1]} >= to_ms {to_ms}"

            pages.append(bars)
            to_ms = times[0]

        # Oldest time strictly decreases on each page
        assert pages[1][0]["time"] < pages[0][0]["time"]
        assert pages[2][0]["time"] < pages[1][0]["time"]

        # Combined across all 3 pages: 0 duplicates & continuous weekend->Friday crossing
        all_bars = pages[2] + pages[1] + pages[0]
        all_times = [b["time"] for b in all_bars]
        assert len(set(all_times)) == len(all_times), "Duplicate bar timestamps across pagination boundaries"
        assert all_times == sorted(all_times), "Combined paginated bars are not strictly ascending"

        # Verify at least one weekend jump from a Friday bar (weekday==4) across > 24h into Sunday/Monday
        weekend_crossings = 0
        for i in range(1, len(all_bars)):
            prev_dt = datetime.fromtimestamp(all_bars[i - 1]["time"] / 1000, tz=timezone.utc)
            curr_dt = datetime.fromtimestamp(all_bars[i]["time"] / 1000, tz=timezone.utc)
            gap_hours = (all_bars[i]["time"] - all_bars[i - 1]["time"]) / 3_600_000.0
            if prev_dt.weekday() == 4 and gap_hours >= 24.0 and curr_dt.weekday() in (6, 0):
                weekend_crossings += 1
        assert weekend_crossings >= 1, "Expected at least one seamless Friday-to-Monday weekend crossing across 3 pages"


def test_mt5_ws_stream_delivers_bar_and_tick() -> None:
    """Verify /ws/mt5/stream delivers both bar and type='tick' (bid, ask, spread_points)."""
    with TestClient(app) as client:
        symbol = _pick_active_symbol(client)

    port = _find_free_port()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    deadline = time.time() + 8.0
    while not server.started and time.time() < deadline:
        time.sleep(0.02)
    assert server.started

    async def _read_frames() -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        ws_url = f"ws://127.0.0.1:{port}/ws/mt5/stream?symbol={symbol}&timeframe=1m"
        seen_bar: dict[str, Any] | None = None
        seen_tick: dict[str, Any] | None = None
        async with websockets.connect(ws_url) as ws:
            end_at = time.time() + 5.0
            while time.time() < end_at and (seen_bar is None or seen_tick is None):
                raw = await asyncio.wait_for(ws.recv(), timeout=4.0)
                frame = json.loads(raw)
                if frame.get("type") == "bar" and seen_bar is None:
                    seen_bar = frame
                elif frame.get("type") == "tick" and seen_tick is None:
                    seen_tick = frame
        return seen_bar, seen_tick

    try:
        bar_frame, tick_frame = asyncio.run(_read_frames())
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)

    assert bar_frame is not None, "Did not receive bar frame from /ws/mt5/stream"
    assert isinstance(bar_frame["bar"]["spread"], int)
    assert tick_frame is not None, "Did not receive tick frame from /ws/mt5/stream"
    assert isinstance(tick_frame["bid"], (int, float))
    assert isinstance(tick_frame["ask"], (int, float))
    assert tick_frame["ask"] >= tick_frame["bid"]
    assert isinstance(tick_frame["spread_points"], int)


def test_publish_trade_signal_guardrails_and_paper_trade_lifecycle() -> None:
    """Verify directional/ATR/spread guardrails and PENDING -> ACTIVE -> TP1/SL local paper-trade transitions."""
    created_ids: list[str] = []
    with TestClient(app) as client:
        symbol = _pick_active_symbol(client)
        info_resp = client.get("/api/mt5/symbol-info", params={"symbol": symbol})
        assert info_resp.status_code == 200
        info = info_resp.json()
        bid = float(info["bid"])
        ask = float(info["ask"])
        point = float(info["point"])
        digits = int(info["digits"])
        step = max(point * 100.0, (ask - bid) * 5.0, 0.001)
        headers = {"X-Internal-Token": settings.internal_token}

        # 1. Invalid LONG (SL above entry) must be rejected
        bad_long = client.post(
            "/internal/signals/publish",
            headers=headers,
            json={
                "symbol": symbol,
                "timeframe": "1h",
                "direction": "LONG",
                "entry_price": round(ask, digits),
                "stop_loss": round(ask + step, digits),
                "take_profits": [round(ask + step * 2, digits)],
                "confidence": 0.8,
                "rationale": "Invalid SL test",
                "invalidation": "N/A",
            },
        )
        assert bad_long.status_code == 200
        assert bad_long.json()["ok"] is False
        assert "stop_loss < entry_price" in bad_long.json()["error"]

        # 2. Invalid SHORT (TP above entry) must be rejected
        bad_short = client.post(
            "/internal/signals/publish",
            headers=headers,
            json={
                "symbol": symbol,
                "timeframe": "1h",
                "direction": "SHORT",
                "entry_price": round(bid, digits),
                "stop_loss": round(bid + step, digits),
                "take_profits": [round(bid + step * 2, digits)],
                "confidence": 0.8,
                "rationale": "Invalid TP test",
                "invalidation": "N/A",
            },
        )
        assert bad_short.status_code == 200
        assert bad_short.json()["ok"] is False
        assert "stop_loss > entry_price > take_profits[0]" in bad_short.json()["error"]

        # 3. Entry price > 15*ATR away must be rejected by pure guardrail
        far_check = validate_trade_signal(
            direction="LONG",
            entry_price=ask + 100.0,
            stop_loss=ask + 99.0,
            take_profits=[ask + 102.0],
            current_price=ask,
            atr14=0.002,
            spread_price=0.0002,
        )
        assert far_check["ok"] is False
        assert "15 * ATR(14)" in far_check["error"]

        # 4. Valid LONG limit signal + simulated tick lifecycle PENDING -> ACTIVE -> TP1
        entry_long = round(ask, digits)
        sl_long = round(ask - step, digits)
        tp1_long = round(ask + step * 2, digits)
        tp2_long = round(ask + step * 3, digits)

        good_long = client.post(
            "/internal/signals/publish",
            headers=headers,
            json={
                "symbol": symbol,
                "timeframe": "1h",
                "direction": "LONG",
                "entry_type": "limit",
                "entry_price": entry_long,
                "stop_loss": sl_long,
                "take_profits": [tp1_long, tp2_long],
                "confidence": 0.82,
                "rationale": "Verified bullish swing setup",
                "invalidation": f"Close below {sl_long}",
            },
        )
        assert good_long.status_code == 200
        res_long = good_long.json()
        assert res_long["ok"] is True, res_long
        sig_long = res_long["signal"]
        created_ids.append(sig_long["id"])
        assert sig_long["status"] == "PENDING"
        assert sig_long["net_rr"] > 0

        # Spread warning check when spread >= 35% of risk
        tight_check = validate_trade_signal(
            direction="LONG",
            entry_price=1.1000,
            stop_loss=1.0990,
            take_profits=[1.1020],
            spread_price=0.0004,
        )
        assert tight_check["ok"] is True
        assert tight_check["spread_warning"] is True
        assert tight_check["net_rr"] == pytest.approx(1.6, rel=1e-3)

        # Simulate tick activation (ask <= entry) -> ACTIVE
        next_st, exit_px = evaluate_signal_tick(sig_long, bid=entry_long - point, ask=entry_long)
        assert next_st == "ACTIVE"
        patch_active = client.patch(
            f"/api/signals/{sig_long['id']}/status",
            json={"status": next_st, "exit_price": exit_px},
        )
        assert patch_active.status_code == 200
        sig_long = patch_active.json()["signal"]
        assert sig_long["status"] == "ACTIVE"

        # Simulate tick hitting TP1 (bid >= tp1_long) -> TP1
        next_st2, exit_px2 = evaluate_signal_tick(sig_long, bid=tp1_long, ask=tp1_long + point)
        assert next_st2 == "TP1"
        patch_tp1 = client.patch(
            f"/api/signals/{sig_long['id']}/status",
            json={"status": next_st2, "exit_price": exit_px2},
        )
        assert patch_tp1.status_code == 200
        assert patch_tp1.json()["signal"]["status"] == "TP1"

        # 5. Valid SHORT market signal -> ACTIVE -> SL
        entry_short = round(bid, digits)
        sl_short = round(bid + step, digits)
        tp1_short = round(bid - step * 2, digits)
        good_short = client.post(
            "/internal/signals/publish",
            headers=headers,
            json={
                "symbol": symbol,
                "timeframe": "1h",
                "direction": "SHORT",
                "entry_type": "market",
                "entry_price": entry_short,
                "stop_loss": sl_short,
                "take_profits": [tp1_short],
                "confidence": 0.75,
                "rationale": "Verified bearish pullback setup",
                "invalidation": f"Break above {sl_short}",
            },
        )
        assert good_short.status_code == 200
        sig_short = good_short.json()["signal"]
        created_ids.append(sig_short["id"])
        assert sig_short["status"] == "ACTIVE"

        next_sl, exit_sl = evaluate_signal_tick(sig_short, bid=sl_short - point, ask=sl_short)
        assert next_sl == "SL"
        patch_sl = client.patch(
            f"/api/signals/{sig_short['id']}/status",
            json={"status": next_sl, "exit_price": exit_sl},
        )
        assert patch_sl.status_code == 200
        assert patch_sl.json()["signal"]["status"] == "SL"

        # Clean up test signals from SQLite
        for sid in created_ids:
            clr = client.post("/internal/signals/clear", headers=headers, json={"signal_id": sid})
            assert clr.status_code == 200
            assert sid in clr.json()["deleted_ids"]
            assert storage.get_trade_signal(sid) is None
