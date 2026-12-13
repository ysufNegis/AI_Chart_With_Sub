"""Local stdio MCP server exposing Vela chart RPC actions and MetaTrader 5 queries."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import httpx
from mcp.server.mcpserver import MCPServer

mcp = MCPServer(
    name="vela-chart",
    instructions=(
        "Local Vela Chart & MetaTrader 5 trading terminal MCP server. "
        "Use get_chart_context before drawing, keep AI drawings/marks strictly within loaded "
        "price and time ranges, and read Pine compile errors carefully before retrying."
    ),
)

_TOKEN_FILE = Path(__file__).resolve().parents[1] / "data" / ".internal_token"


def _backend_url() -> str:
    return os.environ.get("VELA_BACKEND_URL", "http://127.0.0.1:8000").rstrip("/")


def _internal_token() -> str:
    env_token = os.environ.get("INTERNAL_TOKEN", "").strip()
    if env_token:
        return env_token
    try:
        if _TOKEN_FILE.is_file():
            return _TOKEN_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""
    return ""


async def _call_internal_request(
    method: str,
    path: str,
    *,
    json_body: dict[str, Any] | None = None,
    params: dict[str, Any] | None = None,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Call a localhost-only FastAPI /internal/* endpoint with X-Internal-Token."""
    token = _internal_token()
    if not token:
        return {
            "ok": False,
            "error": "INTERNAL_TOKEN environment variable is not set for vela-chart MCP server.",
        }

    url = f"{_backend_url()}{path}"
    headers = {"X-Internal-Token": token}
    try:
        async with httpx.AsyncClient(timeout=timeout + 2.0) as client:
            if method == "GET":
                resp = await client.get(url, params=params, headers=headers)
            else:
                resp = await client.post(url, json=json_body or {}, headers=headers)
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            return {
                "ok": False,
                "status_code": resp.status_code,
                "error": str(detail),
            }
        data = resp.json()
        return data if isinstance(data, dict) else {"ok": True, "data": data}
    except httpx.HTTPError as exc:
        return {"ok": False, "error": f"Backend RPC request failed: {exc}"}


async def _call_chart_action(
    action: str,
    payload: dict[str, Any] | None = None,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Dispatch an action through the FastAPI localhost-only internal RPC bridge."""
    return await _call_internal_request(
        "POST",
        "/internal/chart/action",
        json_body={
            "action": action,
            "payload": payload or {},
            "timeout_sec": timeout,
        },
        timeout=timeout,
    )


async def _call_mt5_get(
    path: str,
    params: dict[str, Any] | None = None,
    tool_name: str | None = None,
) -> dict[str, Any]:
    """Query FastAPI MT5 REST routes so single-lock MT5 isolation stays in the backend."""
    url = f"{_backend_url()}{path}"
    headers = {"X-MCP-Tool": tool_name} if tool_name else {}
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.get(url, params=params, headers=headers)
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            return {
                "ok": False,
                "status_code": resp.status_code,
                "error": str(detail),
            }
        data = resp.json()
        return {"ok": True, **data} if isinstance(data, dict) else {"ok": True, "data": data}
    except httpx.HTTPError as exc:
        return {"ok": False, "error": f"MT5 backend request failed: {exc}"}


@mcp.tool()
async def get_chart_context() -> dict[str, Any]:
    """Return active symbol, timeframe, visible/loaded range, live bid/ask/spread, last 150 bars (with spread), ATR(14), swings, indicators, and drawings."""
    res = await _call_chart_action("get_chart_context", {})
    if res.get("ok") and isinstance(res.get("data"), dict):
        ctx = res["data"]
        symbol = ctx.get("symbol")
        if isinstance(symbol, str) and symbol and ctx.get("bid") is None:
            sym_info = await _call_mt5_get(
                "/api/mt5/symbol-info",
                params={"symbol": symbol},
            )
            if sym_info.get("ok"):
                ctx["bid"] = sym_info.get("bid")
                ctx["ask"] = sym_info.get("ask")
                ctx["spread_points"] = sym_info.get("spread_points", sym_info.get("spread"))
                ctx["spread_price"] = sym_info.get("spread_price")
    return res


@mcp.tool()
async def list_mt5_symbols(query: str = "", only_visible: bool = False) -> dict[str, Any]:
    """Search or list available MetaTrader 5 symbols."""
    return await _call_mt5_get(
        "/api/mt5/symbols",
        params={"query": query, "only_visible": only_visible, "limit": 200},
        tool_name="list_mt5_symbols",
    )


@mcp.tool()
async def get_mt5_symbol_info(symbol: str) -> dict[str, Any]:
    """Return bid, ask, spread, digits, point, tick_value, and contract_size for an MT5 symbol."""
    return await _call_mt5_get(
        "/api/mt5/symbol-info",
        params={"symbol": symbol},
        tool_name="get_mt5_symbol_info",
    )


@mcp.tool()
async def get_mt5_bars(symbol: str, timeframe: str, count: int = 200) -> dict[str, Any]:
    """Fetch up to 500 recent OHLCV bars for multi-timeframe (MTF) analysis of any MT5 symbol."""
    clamped = max(1, min(int(count), 500))
    return await _call_mt5_get(
        "/api/mt5/bars",
        params={"symbol": symbol, "timeframe": timeframe, "limit": clamped},
        tool_name="get_mt5_bars",
    )


@mcp.tool()
async def add_timeline_mark(time_ms: int, label: str, color: str, text: str) -> dict[str, Any]:
    """Add an AI-isolated timeline mark at a UTC millisecond timestamp on the active chart."""
    return await _call_chart_action(
        "add_timeline_mark",
        {"time_ms": time_ms, "label": label, "color": color, "text": text},
    )


@mcp.tool()
async def clear_ai_marks() -> dict[str, Any]:
    """Remove only timeline marks created by AI (group='ai') without touching user/data marks."""
    return await _call_chart_action("clear_ai_marks", {})


@mcp.tool()
async def add_chart_drawing(
    drawing_type: str,
    points: list[dict[str, Any]],
    style: dict[str, Any] | None = None,
    label: str | None = None,
) -> dict[str, Any]:
    """Draw a trendline, hline, box, channel, fib, etc. with AI isolation (props.source='ai'). Each point needs {time, price}."""
    return await _call_chart_action(
        "add_chart_drawing",
        {
            "drawing_type": drawing_type,
            "points": points,
            "style": style,
            "label": label,
        },
    )


@mcp.tool()
async def clear_ai_drawings() -> dict[str, Any]:
    """Remove only drawings created by AI (props.source='ai') without touching user manual drawings."""
    return await _call_chart_action("clear_ai_drawings", {})


@mcp.tool()
async def run_strategy_script(title: str, code: str, script_type: str = "pine") -> dict[str, Any]:
    """Compile and run a Pine Script v5/v6 indicator or strategy in browser PineWorkerEngine."""
    return await _call_chart_action(
        "run_strategy_script",
        {"title": title, "code": code, "script_type": script_type},
        timeout=30.0,
    )


@mcp.tool()
async def remove_script(script_id: str) -> dict[str, Any]:
    """Remove an active Pine script or indicator from the chart by its runtime ID."""
    return await _call_chart_action("remove_script", {"script_id": script_id})


@mcp.tool()
async def get_strategy_report(script_id: str) -> dict[str, Any]:
    """Return current backtest metrics and the last 20 trades for an active Pine strategy."""
    return await _call_chart_action("get_strategy_report", {"script_id": script_id})


@mcp.tool()
async def set_chart_symbol_timeframe(symbol: str, timeframe: str) -> dict[str, Any]:
    """Switch the active chart's symbol and/or timeframe (e.g. 'EURUSD.r', '15' or '1h')."""
    return await _call_chart_action(
        "set_chart_symbol_timeframe",
        {"symbol": symbol, "timeframe": timeframe},
        timeout=20.0,
    )


@mcp.tool()
async def publish_trade_signal(
    symbol: str,
    timeframe: str,
    direction: str,
    entry_price: float,
    stop_loss: float,
    take_profits: list[float],
    confidence: float,
    rationale: str,
    invalidation: str,
    entry_type: str = "market",
    valid_until_ms: int | None = None,
) -> dict[str, Any]:
    """Validate (geometry, 15*ATR proximity, MT5 spread Net R:R), save, and auto-draw a LONG/SHORT/NEUTRAL trade setup on the chart."""
    return await _call_internal_request(
        "POST",
        "/internal/signals/publish",
        json_body={
            "symbol": symbol,
            "timeframe": timeframe,
            "direction": direction,
            "entry_price": entry_price,
            "stop_loss": stop_loss,
            "take_profits": take_profits,
            "confidence": confidence,
            "rationale": rationale,
            "invalidation": invalidation,
            "entry_type": entry_type,
            "valid_until_ms": valid_until_ms,
        },
        timeout=20.0,
    )


@mcp.tool()
async def list_trade_signals(
    symbol: str | None = None,
    status: str | None = None,
    limit: int = 20,
) -> dict[str, Any]:
    """List saved AI trade signals and their local paper-trade status (PENDING/ACTIVE/TP1/TP2/SL)."""
    params: dict[str, Any] = {"limit": max(1, min(int(limit), 200))}
    if symbol:
        params["symbol"] = symbol
    if status:
        params["status"] = status
    return await _call_internal_request(
        "GET",
        "/internal/signals/list",
        params=params,
    )


@mcp.tool()
async def clear_ai_signals(signal_id: str | None = None) -> dict[str, Any]:
    """Remove only AI signal overlays (source='ai_signal') and signal records without touching user drawings or Bid/Ask lines."""
    return await _call_internal_request(
        "POST",
        "/internal/signals/clear",
        json_body={"signal_id": signal_id},
        timeout=15.0,
    )


@mcp.tool()
async def execute_paper_trade(
    action: str = "market",
    side: str | None = None,
    qty: float = 0.10,
    price: float | None = None,
    sl: float | None = None,
    tp: float | None = None,
    symbol: str | None = None,
    comment: str = "AI Paper",
) -> dict[str, Any]:
    """Open a simulated paper-trading Market/Limit/Stop position (or 'close_all') on the active chart. Safe simulation mode; works during Bar Replay."""
    body: dict[str, Any] = {"action": action, "qty": qty, "comment": comment}
    if side:
        body["side"] = side
    if price is not None:
        body["price"] = price
    if sl is not None:
        body["sl"] = sl
    if tp is not None:
        body["tp"] = tp
    if symbol:
        body["symbol"] = symbol
    return await _call_internal_request(
        "POST",
        "/internal/chart/action",
        json_body={
            "action": "execute_paper_trade",
            "payload": body,
            "timeout_sec": 15.0,
        },
        timeout=20.0,
    )


if __name__ == "__main__":
    mcp.run(transport="stdio")
