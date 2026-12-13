"""Localhost-only internal RPC endpoints for the Vela MCP server and browser chart WS."""

from __future__ import annotations

import asyncio
import hmac
import time
from typing import Any

from fastapi import (
    APIRouter,
    Depends,
    Header,
    HTTPException,
    Query,
    Request,
    WebSocket,
    WebSocketDisconnect,
)
from pydantic import BaseModel, Field

from .chart_bridge import (
    ChartBridgeDisconnectedError,
    ChartBridgeTimeoutError,
    chart_bridge,
)
from .config import settings
from .mt5_client import MT5Error, mt5_client
from .storage import storage
from .telemetry import telemetry
from .trade_signals import compute_atr14_from_bars, validate_trade_signal

router = APIRouter(tags=["internal-rpc"])

_ALLOWED_LOCAL_HOSTS = {"127.0.0.1", "::1", "localhost", "testclient"}


def require_internal_token(
    request: Request,
    x_internal_token: str | None = Header(default=None, alias="X-Internal-Token"),
) -> None:
    """Enforce localhost origin and X-Internal-Token header on /internal/chart/* routes."""
    client_host = request.client.host if request.client else None
    if client_host not in _ALLOWED_LOCAL_HOSTS:
        raise HTTPException(
            status_code=403,
            detail="Internal chart RPC endpoints accept localhost callers only.",
        )
    if not x_internal_token:
        raise HTTPException(
            status_code=401,
            detail="Missing X-Internal-Token header.",
        )
    if not hmac.compare_digest(x_internal_token, settings.internal_token):
        raise HTTPException(
            status_code=403,
            detail="Invalid X-Internal-Token header.",
        )


class ChartActionRequest(BaseModel):
    """Payload to dispatch a single action to the active browser chart."""

    action: str = Field(..., min_length=1, max_length=128)
    payload: dict[str, Any] = Field(default_factory=dict)
    timeout_sec: float = Field(default=15.0, ge=1.0, le=60.0)


class PublishSignalRequest(BaseModel):
    """Validated AI trade signal payload from MCP publish_trade_signal."""

    symbol: str = Field(..., min_length=1)
    timeframe: str = Field(..., min_length=1)
    direction: str = Field(..., min_length=1)
    entry_price: float = 0.0
    stop_loss: float = 0.0
    take_profits: list[float] = Field(default_factory=list)
    confidence: float = Field(default=0.7, ge=0.0, le=1.0)
    rationale: str = ""
    invalidation: str = ""
    entry_type: str = "market"
    valid_until_ms: int | None = None


class ClearSignalsRequest(BaseModel):
    signal_id: str | None = None


@router.get("/internal/chart/status", dependencies=[Depends(require_internal_token)])
async def get_internal_chart_status() -> dict[str, Any]:
    """Return whether at least one browser chart WebSocket session is active."""
    return {
        "connected": chart_bridge.is_connected,
        "active_clients": chart_bridge.client_count,
    }


@router.post("/internal/chart/action", dependencies=[Depends(require_internal_token)])
async def dispatch_internal_chart_action(req: ChartActionRequest) -> dict[str, Any]:
    """Forward a chart action to the connected browser and await its correlated result."""
    started = time.perf_counter()
    summary = {"keys": sorted(req.payload.keys())[:8]}
    try:
        res = await chart_bridge.send_action(
            action=req.action,
            payload=req.payload,
            timeout=req.timeout_sec,
        )
        telemetry.record_mcp(
            action=req.action,
            ok=bool(res.get("ok", True)),
            duration_ms=(time.perf_counter() - started) * 1000.0,
            payload_summary=summary,
            error=res.get("error"),
        )
        return res
    except ChartBridgeDisconnectedError as exc:
        telemetry.record_mcp(
            action=req.action,
            ok=False,
            duration_ms=(time.perf_counter() - started) * 1000.0,
            payload_summary=summary,
            error=str(exc),
        )
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ChartBridgeTimeoutError as exc:
        telemetry.record_mcp(
            action=req.action,
            ok=False,
            duration_ms=(time.perf_counter() - started) * 1000.0,
            payload_summary=summary,
            error=str(exc),
        )
        raise HTTPException(status_code=504, detail=str(exc)) from exc


@router.get("/internal/chart/context", dependencies=[Depends(require_internal_token)])
async def get_internal_chart_context() -> dict[str, Any]:
    """Shortcut endpoint returning get_chart_context from the live browser chart."""
    started = time.perf_counter()
    try:
        res = await chart_bridge.send_action("get_chart_context", {}, timeout=15.0)
        telemetry.record_mcp(
            action="get_chart_context",
            ok=bool(res.get("ok", True)),
            duration_ms=(time.perf_counter() - started) * 1000.0,
            payload_summary={"source": "rest"},
            error=res.get("error"),
        )
        return res
    except ChartBridgeDisconnectedError as exc:
        telemetry.record_mcp(
            action="get_chart_context",
            ok=False,
            duration_ms=(time.perf_counter() - started) * 1000.0,
            payload_summary={"source": "rest"},
            error=str(exc),
        )
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ChartBridgeTimeoutError as exc:
        telemetry.record_mcp(
            action="get_chart_context",
            ok=False,
            duration_ms=(time.perf_counter() - started) * 1000.0,
            payload_summary={"source": "rest"},
            error=str(exc),
        )
        raise HTTPException(status_code=504, detail=str(exc)) from exc


@router.post("/internal/signals/publish", dependencies=[Depends(require_internal_token)])
async def publish_internal_signal(req: PublishSignalRequest) -> dict[str, Any]:
    """Validate trade signal math & MT5 spread, persist to SQLite, and render on browser chart."""
    started = time.perf_counter()
    clean_symbol = req.symbol.strip()
    if clean_symbol.upper().startswith("MT5:"):
        clean_symbol = clean_symbol[4:].strip()

    spread_points = 0
    spread_price = 0.0
    current_price: float | None = None
    atr14: float | None = None
    used_replay_ctx = False

    # If Bar Replay is active on the chart, validate against the current replay candle & ATR
    # instead of today's live MT5 quote (prevents false ATR-proximity rejections in Replay).
    try:
        ctx_res = await chart_bridge.send_action("get_chart_context", {}, timeout=2.0)
        if ctx_res.get("ok") and isinstance(ctx_res.get("data"), dict):
            ctx_data = ctx_res["data"]
            replay_info = ctx_data.get("replay")
            if isinstance(replay_info, dict) and replay_info.get("active"):
                last_bar = ctx_data.get("lastBar")
                if isinstance(last_bar, dict) and isinstance(last_bar.get("close"), (int, float)):
                    current_price = float(last_bar["close"])
                    used_replay_ctx = True
                if isinstance(ctx_data.get("atr14"), (int, float)):
                    atr14 = float(ctx_data["atr14"])
                if isinstance(ctx_data.get("spread_price"), (int, float)):
                    spread_price = float(ctx_data["spread_price"])
                if isinstance(ctx_data.get("spread_points"), (int, float)):
                    spread_points = int(ctx_data["spread_points"])
    except Exception:
        pass

    if not used_replay_ctx:
        try:
            tick = await asyncio.to_thread(mt5_client.get_latest_tick, clean_symbol)
            spread_points = int(tick.get("spread_points") or 0)
            spread_price = float(tick.get("spread_price") or 0.0)
            norm_dir = req.direction.strip().upper()
            if norm_dir == "LONG":
                current_price = float(tick["ask"])
            elif norm_dir == "SHORT":
                current_price = float(tick["bid"])
            else:
                current_price = (float(tick["bid"]) + float(tick["ask"])) / 2.0

            bars = await asyncio.to_thread(mt5_client.get_bars, clean_symbol, req.timeframe, 150)
            atr14 = compute_atr14_from_bars(bars)
        except MT5Error:
            # Allow validation without live MT5 if terminal is temporarily unavailable,
            # while still enforcing directional geometry.
            pass

    check = validate_trade_signal(
        direction=req.direction,
        entry_price=req.entry_price,
        stop_loss=req.stop_loss,
        take_profits=req.take_profits,
        current_price=current_price,
        atr14=atr14,
        spread_price=spread_price,
        entry_type=req.entry_type,
    )
    if not check["ok"]:
        telemetry.record_mcp(
            action="publish_trade_signal",
            ok=False,
            duration_ms=(time.perf_counter() - started) * 1000.0,
            payload_summary={"symbol": clean_symbol, "direction": req.direction},
            error=check["error"],
        )
        return {"ok": False, "error": check["error"]}

    norm_dir = check["direction"]
    norm_entry_type = check["entry_type"]
    initial_status = (
        "NEUTRAL"
        if norm_dir == "NEUTRAL"
        else ("ACTIVE" if norm_entry_type == "market" else "PENDING")
    )

    saved = await asyncio.to_thread(
        storage.create_trade_signal,
        {
            "symbol": clean_symbol,
            "timeframe": req.timeframe,
            "direction": norm_dir,
            "entry_type": norm_entry_type,
            "entry_price": req.entry_price,
            "stop_loss": req.stop_loss,
            "take_profits": req.take_profits,
            "confidence": req.confidence,
            "rationale": req.rationale,
            "invalidation": req.invalidation,
            "spread_points": spread_points,
            "spread_price": spread_price,
            "net_rr": check["net_rr"],
            "spread_warning": check["spread_warning"],
            "status": initial_status,
            "valid_until_ms": req.valid_until_ms,
        },
    )

    chart_rendered = False
    chart_error: str | None = None
    if chart_bridge.is_connected:
        try:
            rpc_res = await chart_bridge.send_action("render_trade_signal", {"signal": saved}, timeout=15.0)
            chart_rendered = bool(rpc_res.get("ok", False))
            if not chart_rendered:
                chart_error = str(rpc_res.get("error") or "Chart failed to render signal.")
        except (ChartBridgeDisconnectedError, ChartBridgeTimeoutError) as exc:
            chart_error = str(exc)

    telemetry.record_mcp(
        action="publish_trade_signal",
        ok=True,
        duration_ms=(time.perf_counter() - started) * 1000.0,
        payload_summary={
            "symbol": clean_symbol,
            "direction": norm_dir,
            "net_rr": check["net_rr"],
            "chart_rendered": chart_rendered,
        },
        error=chart_error,
    )
    return {
        "ok": True,
        "signal": saved,
        "chart_rendered": chart_rendered,
        "chart_error": chart_error,
    }


@router.get("/internal/signals/list", dependencies=[Depends(require_internal_token)])
async def list_internal_signals(
    symbol: str | None = Query(default=None),
    status: str | None = Query(default=None),
    limit: int = Query(default=20, ge=1, le=200),
) -> dict[str, Any]:
    """Return persisted AI trade signals for MCP list_trade_signals."""
    signals = await asyncio.to_thread(
        storage.list_trade_signals,
        symbol=symbol,
        status=status,
        limit=limit,
    )
    return {"ok": True, "signals": signals, "count": len(signals)}


class PaperTradeRequest(BaseModel):
    action: str = Field(default="market")
    symbol: str | None = None
    side: str | None = None
    qty: float = Field(default=0.10, gt=0)
    price: float | None = None
    sl: float | None = None
    tp: float | None = None
    comment: str = Field(default="AI Paper")


@router.post("/internal/chart/paper-trade", dependencies=[Depends(require_internal_token)])
async def internal_execute_paper_trade(req: PaperTradeRequest) -> dict[str, Any]:
    """Open/place/close a simulated paper trade on the active chart (works during Bar Replay)."""
    return await dispatch_internal_chart_action(
        ChartActionRequest(
            action="execute_paper_trade",
            payload=req.model_dump(exclude_none=True),
            timeout_sec=10.0,
        )
    )


@router.post("/internal/signals/clear", dependencies=[Depends(require_internal_token)])
async def clear_internal_signals(req: ClearSignalsRequest) -> dict[str, Any]:
    """Clear AI signal records from SQLite and remove source='ai_signal' overlays on the chart."""
    started = time.perf_counter()
    deleted_ids = await asyncio.to_thread(storage.delete_trade_signals, req.signal_id)
    chart_res: dict[str, Any] | None = None
    if chart_bridge.is_connected:
        try:
            chart_res = await chart_bridge.send_action(
                "clear_ai_signals",
                {"signal_id": req.signal_id},
                timeout=15.0,
            )
        except (ChartBridgeDisconnectedError, ChartBridgeTimeoutError):
            chart_res = None

    telemetry.record_mcp(
        action="clear_ai_signals",
        ok=True,
        duration_ms=(time.perf_counter() - started) * 1000.0,
        payload_summary={"deleted": len(deleted_ids), "signal_id": req.signal_id},
    )
    return {
        "ok": True,
        "deleted_ids": deleted_ids,
        "deleted_count": len(deleted_ids),
        "chart": chart_res,
    }


@router.websocket("/ws/chart/rpc")
async def chart_rpc_websocket(websocket: WebSocket) -> None:
    """Browser WebSocket endpoint receiving chart_action frames and returning action_result ACKs."""
    await websocket.accept()
    client_id = await chart_bridge.connect(websocket)
    await websocket.send_json({"type": "hello", "clientId": client_id})
    try:
        while True:
            frame = await websocket.receive_json()
            if isinstance(frame, dict):
                msg_type = frame.get("type")
                if msg_type == "ping":
                    await websocket.send_json({"type": "pong"})
                elif msg_type == "focus":
                    chart_bridge.mark_active(websocket)
                else:
                    chart_bridge.handle_message(frame)
    except WebSocketDisconnect:
        pass
    finally:
        chart_bridge.disconnect(websocket)
