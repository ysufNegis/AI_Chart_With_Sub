"""In-memory ring buffer and async pub/sub telemetry bus for DebugDrawer."""

from __future__ import annotations

import asyncio
import time
from collections import deque
from typing import Any


class TelemetryBus:
    """Collects MCP tool calls, raw agy CLI events, and MT5 endpoint timings."""

    def __init__(self, maxlen: int = 200) -> None:
        self._events: deque[dict[str, Any]] = deque(maxlen=maxlen)
        self._subscribers: set[asyncio.Queue[dict[str, Any]]] = set()
        self._seq: int = 0

    def _emit(self, category: str, data: dict[str, Any]) -> dict[str, Any]:
        self._seq += 1
        event = {
            "id": self._seq,
            "ts_ms": int(time.time() * 1000),
            "category": category,
            "data": data,
        }
        self._events.append(event)
        for queue in list(self._subscribers):
            if queue.full():
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                queue.put_nowait(event)
            except asyncio.QueueFull:
                pass
        return event

    def record_mcp(
        self,
        action: str,
        ok: bool,
        duration_ms: float,
        payload_summary: dict[str, Any] | str | None = None,
        error: str | None = None,
    ) -> dict[str, Any]:
        """Record an MCP / internal chart bridge action call."""
        return self._emit(
            "mcp",
            {
                "action": action,
                "ok": ok,
                "duration_ms": round(duration_ms, 2),
                "summary": payload_summary,
                "error": error,
            },
        )

    def record_agy(self, session_id: str, event: dict[str, Any]) -> dict[str, Any]:
        """Record a raw agy CLI stream-json event (with compact truncation for large deltas)."""
        return self._emit(
            "agy",
            {
                "session_id": session_id,
                "event": event,
            },
        )

    def record_mt5(
        self,
        endpoint: str,
        duration_ms: float,
        ok: bool,
        detail: str | None = None,
    ) -> dict[str, Any]:
        """Record an MT5 REST request timing."""
        return self._emit(
            "mt5",
            {
                "endpoint": endpoint,
                "duration_ms": round(duration_ms, 2),
                "ok": ok,
                "detail": detail,
            },
        )

    def recent(self, limit: int = 150) -> list[dict[str, Any]]:
        """Return up to `limit` most recent telemetry events in chronological order."""
        if limit <= 0:
            return []
        items = list(self._events)
        return items[-limit:]

    def subscribe(self) -> asyncio.Queue[dict[str, Any]]:
        """Subscribe to real-time telemetry events."""
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=256)
        self._subscribers.add(queue)
        return queue

    def unsubscribe(self, queue: asyncio.Queue[dict[str, Any]]) -> None:
        """Remove a subscriber queue."""
        self._subscribers.discard(queue)


telemetry = TelemetryBus(maxlen=200)
