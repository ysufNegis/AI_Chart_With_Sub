"""Single-worker async WebSocket RPC bridge between FastAPI and the live browser chart."""

from __future__ import annotations

import asyncio
import logging
import uuid
from typing import Any

from fastapi import WebSocket

logger = logging.getLogger(__name__)


class ChartBridgeError(RuntimeError):
    """Base error for browser chart RPC bridge failures."""


class ChartBridgeDisconnectedError(ChartBridgeError):
    """Raised when no live browser chart WebSocket client is connected."""


class ChartBridgeTimeoutError(ChartBridgeError):
    """Raised when the browser chart does not acknowledge an action before timeout."""


class ChartBridge:
    """Manages active browser RPC WebSocket sessions and request/response Futures."""

    def __init__(self) -> None:
        self._clients: dict[WebSocket, str] = {}
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}

    @property
    def is_connected(self) -> bool:
        """Return True if at least one browser chart WebSocket is active."""
        return len(self._clients) > 0

    @property
    def client_count(self) -> int:
        """Return count of connected browser chart WebSocket clients."""
        return len(self._clients)

    async def connect(self, websocket: WebSocket) -> str:
        """Register an accepted browser RPC WebSocket and return its generated client ID."""
        client_id = uuid.uuid4().hex[:12]
        self._clients[websocket] = client_id
        logger.info("Chart RPC browser client connected (%s); total=%d", client_id, len(self._clients))
        return client_id

    def disconnect(self, websocket: WebSocket) -> None:
        """Remove a browser RPC WebSocket and fail pending futures if no client remains."""
        client_id = self._clients.pop(websocket, None)
        if client_id is not None:
            logger.info(
                "Chart RPC browser client disconnected (%s); remaining=%d",
                client_id,
                len(self._clients),
            )
        if not self._clients and self._pending:
            for req_id in list(self._pending.keys()):
                fut = self._pending.pop(req_id, None)
                if fut is not None and not fut.done():
                    fut.set_exception(
                        ChartBridgeDisconnectedError("Browser chart WebSocket disconnected before ACK")
                    )

    def mark_active(self, websocket: WebSocket) -> None:
        """Promote a visible/focused browser RPC socket to receive future chart actions."""
        client_id = self._clients.pop(websocket, None)
        if client_id is not None:
            self._clients[websocket] = client_id

    def _active_websocket(self) -> WebSocket:
        if not self._clients:
            raise ChartBridgeDisconnectedError("No live browser chart WebSocket client is connected")
        # Target the most recently focused/connected browser session
        return list(self._clients.keys())[-1]

    async def send_action(
        self,
        action: str,
        payload: dict[str, Any] | None = None,
        timeout: float = 15.0,
    ) -> dict[str, Any]:
        """Dispatch a chart_action over WebSocket and await the matching action_result ACK."""
        ws = self._active_websocket()
        request_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending[request_id] = fut

        envelope = {
            "type": "chart_action",
            "requestId": request_id,
            "action": action,
            "payload": payload or {},
        }

        try:
            await ws.send_json(envelope)
        except Exception as exc:
            self._pending.pop(request_id, None)
            self.disconnect(ws)
            raise ChartBridgeDisconnectedError(f"Failed to send action over chart WebSocket: {exc}") from exc

        try:
            return await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError as exc:
            self._pending.pop(request_id, None)
            raise ChartBridgeTimeoutError(
                f"Browser chart action '{action}' timed out after {timeout:.1f}s"
            ) from exc

    def handle_message(self, message: dict[str, Any]) -> None:
        """Handle incoming JSON messages from the browser RPC WebSocket."""
        msg_type = message.get("type")
        if msg_type != "action_result":
            return

        request_id = message.get("requestId")
        if not isinstance(request_id, str) or not request_id:
            return

        fut = self._pending.pop(request_id, None)
        if fut is None or fut.done():
            return

        result = {
            "ok": bool(message.get("ok")),
            "data": message.get("data"),
            "error": message.get("error"),
        }
        fut.set_result(result)


chart_bridge = ChartBridge()
