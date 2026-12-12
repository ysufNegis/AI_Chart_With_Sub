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
    parse_tick_timeframe,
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


@router.get("/api/mt5/ticks")
async def get_mt5_ticks(
    symbol: str = Query(..., min_length=1),
    from_ms: int = Query(..., ge=0),
    to_ms: int = Query(..., ge=0),
    max_ticks: int = Query(default=20000, ge=1, le=100000),
    x_mcp_tool: str | None = Header(default=None, alias="X-MCP-Tool"),
) -> dict[str, Any]:
    """Return historical MT5 ticks in [from_ms, to_ms) UTC ms for Replay and Tick Backtesting."""
    started = time.perf_counter()
    try:
        result = await asyncio.to_thread(
            mt5_client.get_ticks_range,
            symbol=symbol,
            from_ms=from_ms,
            to_ms=to_ms,
            max_ticks=max_ticks,
        )
    except MT5Error as exc:
        dur_ms = (time.perf_counter() - started) * 1000.0
        telemetry.record_mt5(
            "/api/mt5/ticks", dur_ms, ok=False, detail=f"{symbol}: {exc}"
        )
        if x_mcp_tool:
            telemetry.record_mcp(x_mcp_tool, False, dur_ms, {"symbol": symbol}, error=str(exc))
        _raise_http_for_mt5_error(exc)

    dur_ms = (time.perf_counter() - started) * 1000.0
    telemetry.record_mt5(
        "/api/mt5/ticks",
        dur_ms,
        ok=True,
        detail=f"{symbol} ticks={result['count']} raw={result['total_raw']}",
    )
    if x_mcp_tool:
        telemetry.record_mcp(
            x_mcp_tool,
            True,
            dur_ms,
            {"symbol": symbol, "count": result["count"], "total_raw": result["total_raw"]},
        )
    return {
        "symbol": symbol,
        "from_ms": from_ms,
        "to_ms": to_ms,
        "ticks": result["ticks"],
        "count": result["count"],
        "total_raw": result["total_raw"],
    }


async def _stream_tick_bars(
    websocket: WebSocket,
    symbol: str,
    timeframe: str,
    ticks_per_bar: int,
    poll_interval: float,
) -> None:
    """Stream live N-tick bars and bid/ask ticks over WebSocket."""
    last_tick_ms = int(time.time() * 1000)
    seen_at_last_ms = 0
    forming_bar: dict[str, Any] | None = None
    forming_count = 0
    seq = 1_000_000
    last_bid_ask: tuple[float, float] | None = None

    while True:
        try:
            ticks, latest_tick, point = await asyncio.to_thread(
                mt5_client.get_ticks_since,
                symbol,
                last_tick_ms,
            )
        except MT5Error as exc:
            await websocket.send_json({"type": "error", "detail": str(exc)})
            await websocket.close(code=1008, reason=str(exc)[:120])
            return

        # Skip ticks already processed at the boundary timestamp
        new_ticks: list[dict[str, Any]] = []
        same_ms_seen = 0
        for tk in ticks:
            ts = int(tk["time_ms"])
            if ts < last_tick_ms:
                continue
            if ts == last_tick_ms:
                same_ms_seen += 1
                if same_ms_seen <= seen_at_last_ms:
                    continue
            new_ticks.append(tk)

        for tk in new_ticks:
            ts = int(tk["time_ms"])
            if ts > last_tick_ms:
                last_tick_ms = ts
                seen_at_last_ms = 1
            else:
                seen_at_last_ms += 1

            p = float(tk["price"])
            vol = float(tk["volume"])
            spread_pts = (
                int(round((tk["ask"] - tk["bid"]) / point))
                if point > 0 and tk["ask"] >= tk["bid"] and (tk["ask"] > 0 or tk["bid"] > 0)
                else 0
            )

            if forming_bar is None:
                forming_bar = {
                    "time": ts,
                    "open": p,
                    "high": p,
                    "low": p,
                    "close": p,
                    "volume": vol,
                    "spread": spread_pts,
                    "seq": seq,
                }
                forming_count = 1
            else:
                forming_bar["high"] = max(forming_bar["high"], p)
                forming_bar["low"] = min(forming_bar["low"], p)
                forming_bar["close"] = p
                forming_bar["volume"] += vol
                forming_bar["spread"] = spread_pts
                forming_count += 1

            is_closed = forming_count >= ticks_per_bar
            await websocket.send_json(
                {
                    "type": "bar",
                    "symbol": symbol,
                    "timeframe": timeframe,
                    "bar": dict(forming_bar),
                    "closed": is_closed,
                }
            )
            if is_closed:
                forming_bar = None
                forming_count = 0
                seq += 1

        if latest_tick:
            bid_ask = (float(latest_tick["bid"]), float(latest_tick["ask"]))
            if bid_ask != last_bid_ask:
                await websocket.send_json(
                    {
                        "type": "tick",
                        "symbol": symbol,
                        "bid": latest_tick["bid"],
                        "ask": latest_tick["ask"],
                        "spread_points": latest_tick["spread_points"],
                        "spread_price": latest_tick["spread_price"],
                        "digits": latest_tick["digits"],
                        "time_ms": latest_tick["time_ms"],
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


@router.websocket("/ws/mt5/stream")
async def stream_mt5_bars(
    websocket: WebSocket,
    symbol: str = Query(..., min_length=1),
    timeframe: str = Query(default="5m"),
) -> None:
    """Stream live MT5 bar updates, closed rollover bars, and bid/ask ticks over WebSocket."""
    await websocket.accept()
    poll_interval = max(0.05, settings.mt5_poll_interval_ms / 1000.0)

    try:
        ticks_per_bar = parse_tick_timeframe(timeframe)
    except MT5Error as exc:
        await websocket.send_json({"type": "error", "detail": str(exc)})
        await websocket.close(code=1008, reason=str(exc)[:120])
        return

    if ticks_per_bar is not None:
        try:
            await _stream_tick_bars(websocket, symbol, timeframe, ticks_per_bar, poll_interval)
        except WebSocketDisconnect:
            return
        return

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
