"""REST endpoints for persistent SQLite storage (watchlist and Pine scripts)."""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from .storage import storage

router = APIRouter(prefix="/api", tags=["storage"])


class WatchlistAddRequest(BaseModel):
    symbol: str = Field(..., min_length=1)


class WatchlistReplaceRequest(BaseModel):
    symbols: list[str]


class PineScriptSaveRequest(BaseModel):
    id: str | None = None
    title: str = Field(..., min_length=1, max_length=200)
    code: str = Field(..., min_length=1)
    script_type: str = "pine"
    description: str = ""


class SignalStatusUpdateRequest(BaseModel):
    status: str = Field(..., min_length=1, max_length=32)
    exit_price: float | None = None


@router.get("/watchlist")
async def get_watchlist() -> dict[str, Any]:
    """Return ordered watchlist symbols from SQLite."""
    items = await asyncio.to_thread(storage.get_watchlist)
    return {"items": items}


@router.post("/watchlist")
async def add_watchlist_symbol(body: WatchlistAddRequest) -> dict[str, Any]:
    """Add a symbol to the persistent watchlist."""
    try:
        item = await asyncio.to_thread(storage.add_watchlist_symbol, body.symbol)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return item


@router.put("/watchlist")
async def replace_watchlist(body: WatchlistReplaceRequest) -> dict[str, Any]:
    """Replace the persistent watchlist order."""
    items = await asyncio.to_thread(storage.set_watchlist, body.symbols)
    return {"items": items}


@router.delete("/watchlist")
async def remove_watchlist_symbol(
    symbol: str = Query(..., min_length=1, description="Exact MT5 symbol to remove"),
) -> dict[str, Any]:
    """Remove a symbol from the persistent watchlist."""
    deleted = await asyncio.to_thread(storage.remove_watchlist_symbol, symbol)
    return {"deleted": deleted, "symbol": symbol}


@router.get("/scripts")
async def list_pine_scripts() -> dict[str, Any]:
    """Return saved Pine scripts ordered by update time descending."""
    scripts = await asyncio.to_thread(storage.list_pine_scripts)
    return {"scripts": scripts}


@router.post("/scripts")
async def save_pine_script(body: PineScriptSaveRequest) -> dict[str, Any]:
    """Create or update a saved Pine script."""
    title = body.title.strip()
    if not title:
        raise HTTPException(status_code=400, detail="Script title cannot be empty.")
    saved = await asyncio.to_thread(
        storage.save_pine_script,
        title=title,
        code=body.code,
        script_type=body.script_type,
        description=body.description,
        script_id=body.id,
    )
    return saved


@router.delete("/scripts/{script_id}")
async def delete_pine_script(script_id: str) -> dict[str, Any]:
    """Delete a saved Pine script by ID."""
    deleted = await asyncio.to_thread(storage.delete_pine_script, script_id)
    if not deleted:
        raise HTTPException(status_code=404, detail=f"Script '{script_id}' not found.")
    return {"deleted": True, "id": script_id}


@router.get("/signals")
async def list_signals(
    symbol: str | None = Query(default=None),
    status: str | None = Query(default=None),
    limit: int = Query(default=20, ge=1, le=200),
) -> dict[str, Any]:
    """List persisted AI trade signals for UI display and local paper-trade tracking."""
    signals = await asyncio.to_thread(
        storage.list_trade_signals,
        symbol=symbol,
        status=status,
        limit=limit,
    )
    return {"signals": signals, "count": len(signals)}


@router.patch("/signals/{signal_id}/status")
async def update_signal_status(
    signal_id: str,
    body: SignalStatusUpdateRequest,
) -> dict[str, Any]:
    """Update a trade signal's local paper-trade status (PENDING -> ACTIVE -> TP1/TP2/SL)."""
    updated = await asyncio.to_thread(
        storage.update_trade_signal_status,
        signal_id,
        body.status,
        body.exit_price,
    )
    if updated is None:
        raise HTTPException(status_code=404, detail=f"Signal '{signal_id}' not found.")
    return {"signal": updated}


@router.delete("/signals/{signal_id}")
async def delete_single_signal(signal_id: str) -> dict[str, Any]:
    """Delete a specific trade signal from SQLite."""
    deleted_ids = await asyncio.to_thread(storage.delete_trade_signals, signal_id)
    if not deleted_ids:
        raise HTTPException(status_code=404, detail=f"Signal '{signal_id}' not found.")
    return {"deleted": True, "deleted_ids": deleted_ids}


@router.delete("/signals")
async def delete_all_signals() -> dict[str, Any]:
    """Clear all AI trade signals from SQLite."""
    deleted_ids = await asyncio.to_thread(storage.delete_trade_signals, None)
    return {"deleted": True, "deleted_ids": deleted_ids, "count": len(deleted_ids)}
