"""REST and WebSocket routes for MetaTrader 5 market data."""

from __future__ import annotations

import asyncio
import time
from typing import Any

from fastapi import APIRouter, Header, HTTPException, Query, Response, WebSocket, WebSocketDisconnect

from .config import settings
from .mt5_client import (
    MT5ConnectionError,
    MT5Error,
    MT5InvalidTimeframeError,
    MT5SymbolNotFoundError,
    mt5_client,
)
from .telemetry import telemetry

router = APIRouter(tags=["mt5"])


def _raise_http_for_mt5_error(exc: MT5Error) -> None:
    if isinstance(exc, MT5InvalidTimeframeError):
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if isinstance(exc, MT5SymbolNotFoundError):
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    if isinstance(exc, MT5ConnectionError):
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.get("/api/mt5/symbols")
async def get_mt5_symbols(
    query: str = Query(default=""),
    only_visible: bool = Query(default=False),
    limit: int = Query(default=500, ge=1, le=5000),
    x_mcp_tool: str | None = Header(default=None, alias="X-MCP-Tool"),
) -> dict[str, Any]:
    """Search or list available MetaTrader 5 symbols."""
    started = time.perf_counter()
    try:
        items = await asyncio.to_thread(
            mt5_client.list_symbols,
            query=query,
            only_visible=only_visible,
            limit=limit,
        )
    except MT5Error as exc:
        dur_ms = (time.perf_counter() - started) * 1000.0
        telemetry.record_mt5("/api/mt5/symbols", dur_ms, ok=False, detail=str(exc))
        if x_mcp_tool:
            telemetry.record_mcp(x_mcp_tool, False, dur_ms, {"query": query}, error=str(exc))
        _raise_http_for_mt5_error(exc)
    dur_ms = (time.perf_counter() - started) * 1000.0
    telemetry.record_mt5("/api/mt5/symbols", dur_ms, ok=True, detail=f"count={len(items)}")
    if x_mcp_tool:
        telemetry.record_mcp(x_mcp_tool, True, dur_ms, {"count": len(items)})
    return {"symbols": items, "count": len(items)}


@router.get("/api/mt5/symbol-info")
async def get_mt5_symbol_info(
    symbol: str = Query(..., min_length=1),
    x_mcp_tool: str | None = Header(default=None, alias="X-MCP-Tool"),
) -> dict[str, Any]:
    """Return instrument specification and live bid/ask/spread via query parameter."""
    started = time.perf_counter()
    try:
        info = await asyncio.to_thread(mt5_client.get_symbol_info, symbol)
    except MT5Error as exc:
        dur_ms = (time.perf_counter() - started) * 1000.0
        telemetry.record_mt5("/api/mt5/symbol-info", dur_ms, ok=False, detail=f"{symbol}: {exc}")
        if x_mcp_tool:
            telemetry.record_mcp(x_mcp_tool, False, dur_ms, {"symbol": symbol}, error=str(exc))
        _raise_http_for_mt5_error(exc)
    dur_ms = (time.perf_counter() - started) * 1000.0
    telemetry.record_mt5("/api/mt5/symbol-info", dur_ms, ok=True, detail=symbol)
    if x_mcp_tool:
        telemetry.record_mcp(x_mcp_tool, True, dur_ms, {"symbol": symbol})
    return info


@router.get("/api/mt5/bars")
async def get_mt5_bars(
    response: Response,
    symbol: str = Query(..., min_length=1),
    timeframe: str = Query(default="5m"),
    limit: int = Query(default=3000, ge=1, le=5000),
    to_ms: int | None = Query(default=None),
    from_ms: int | None = Query(default=None),
    x_mcp_tool: str | None = Header(default=None, alias="X-MCP-Tool"),
) -> dict[str, Any]:
    """Return ascending UTC-millisecond OHLCV bars for a symbol and timeframe."""
    started = time.perf_counter()
    try:
        page = await asyncio.to_thread(
            mt5_client.get_bars_page,
            symbol=symbol,
            timeframe=timeframe,
            limit=limit,
            to_ms=to_ms,
            from_ms=from_ms,
        )
        tick = await asyncio.to_thread(mt5_client.get_latest_tick, symbol)
    except MT5Error as exc:
        dur_ms = (time.perf_counter() - started) * 1000.0
        telemetry.record_mt5(
            "/api/mt5/bars", dur_ms, ok=False, detail=f"{symbol} {timeframe}: {exc}"
        )
        if x_mcp_tool:
            telemetry.record_mcp(
                x_mcp_tool,
                False,
                dur_ms,
                {"symbol": symbol, "timeframe": timeframe},
                error=str(exc),
            )
        _raise_http_for_mt5_error(exc)

    bars = page["bars"]
    has_more = bool(page["has_more"])
    response.headers["X-MT5-Has-More"] = "true" if has_more else "false"
    dur_ms = (time.perf_counter() - started) * 1000.0
    telemetry.record_mt5(
        "/api/mt5/bars",
        dur_ms,
        ok=True,
        detail=f"{symbol} {timeframe} bars={len(bars)} has_more={has_more}",
    )
    if x_mcp_tool:
        telemetry.record_mcp(
            x_mcp_tool,
            True,
            dur_ms,
            {"symbol": symbol, "timeframe": timeframe, "bars": len(bars), "has_more": has_more},
        )
    return {
        "symbol": symbol,
        "timeframe": timeframe,
        "bars": bars,
        "count": len(bars),
        "has_more": has_more,
        "bid": tick["bid"],
        "ask": tick["ask"],
        "spread_points": tick["spread_points"],
        "spread_price": tick["spread_price"],
    }


@router.websocket("/ws/mt5/stream")
async def stream_mt5_bars(
    websocket: WebSocket,
    symbol: str = Query(..., min_length=1),
    timeframe: str = Query(default="5m"),
) -> None:
    """Stream live MT5 bar updates, closed rollover bars, and bid/ask ticks over WebSocket."""
    await websocket.accept()
    poll_interval = max(0.05, settings.mt5_poll_interval_ms / 1000.0)
    last_bar_time: int | None = None
    last_sent_bar: dict[str, Any] | None = None
    last_bid_ask: tuple[float, float] | None = None

    try:
        while True:
            try:
                bars, tick = await asyncio.to_thread(
                    mt5_client.get_latest_bars_and_tick,
                    symbol,
                    timeframe,
                )
            except MT5Error as exc:
                await websocket.send_json({"type": "error", "detail": str(exc)})
                await websocket.close(code=1008, reason=str(exc)[:120])
                return

            if bars:
                current = bars[-1]
                if last_bar_time is None:
                    await websocket.send_json(
                        {
                            "type": "bar",
                            "symbol": symbol,
                            "timeframe": timeframe,
                            "bar": current,
                            "closed": False,
                        }
                    )
                    last_bar_time = current["time"]
                    last_sent_bar = dict(current)
                elif current["time"] > last_bar_time:
                    if len(bars) >= 2:
                        closed_bar = bars[-2]
                        await websocket.send_json(
                            {
                                "type": "bar",
                                "symbol": symbol,
                                "timeframe": timeframe,
                                "bar": closed_bar,
                                "closed": True,
                            }
                        )
                    await websocket.send_json(
                        {
                            "type": "bar",
                            "symbol": symbol,
                            "timeframe": timeframe,
                            "bar": current,
                            "closed": False,
                        }
                    )
                    last_bar_time = current["time"]
                    last_sent_bar = dict(current)
                elif current != last_sent_bar:
                    await websocket.send_json(
                        {
                            "type": "bar",
                            "symbol": symbol,
                            "timeframe": timeframe,
                            "bar": current,
                            "closed": False,
                        }
                    )
                    last_sent_bar = dict(current)

            if tick:
                bid_ask = (float(tick["bid"]), float(tick["ask"]))
                if bid_ask != last_bid_ask:
                    await websocket.send_json(
                        {
                            "type": "tick",
                            "symbol": symbol,
                            "bid": tick["bid"],
                            "ask": tick["ask"],
                            "spread_points": tick["spread_points"],
                            "spread_price": tick["spread_price"],
                            "digits": tick["digits"],
                            "time_ms": tick["time_ms"],
                        }
                    )
                    last_bid_ask = bid_ask

            try:
                client_msg = await asyncio.wait_for(
                    websocket.receive_text(),
                    timeout=poll_interval,
                )
                if client_msg.strip().lower() == "ping":
                    await websocket.send_json({"type": "pong"})
            except asyncio.TimeoutError:
                continue
    except WebSocketDisconnect:
        return
    except RuntimeError:
        return
