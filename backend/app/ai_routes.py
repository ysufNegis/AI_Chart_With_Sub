"""REST and WebSocket routes for AI chat turns (`agy` CLI) and DebugDrawer telemetry."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import uuid
from pathlib import Path
from typing import Any

from fastapi import (
    APIRouter,
    HTTPException,
    Query,
    WebSocket,
    WebSocketDisconnect,
)
from pydantic import BaseModel, Field

from .agy_runner import (
    DEFAULT_MODEL,
    agy_runner,
    discover_agy_models,
    get_agy_usage,
    pick_default_model,
)
from .cloudflare_runner import (
    add_custom_cloudflare_model,
    cloudflare_runner,
    get_cloudflare_status,
    is_cloudflare_model,
    list_cloudflare_models,
    remove_custom_cloudflare_model,
)
from .zai_runner import is_zai_model, list_zai_models, zai_runner
from .config import settings
from .storage import storage
from .telemetry import telemetry

router = APIRouter(tags=["ai"])

_TMP_SNAPSHOT_DIR = Path(settings.sqlite_path).resolve().parent / "tmp_snapshots"
_agy_conversations: dict[str, str] = {}


class CreateSessionRequest(BaseModel):
    """Payload to create a persisted AI chat session."""

    title: str = Field(default="Yeni Sohbet", min_length=1, max_length=120)
    model: str | None = Field(default=DEFAULT_MODEL)


def _save_temp_screenshot(data_url: str | None) -> Path | None:
    if not data_url or not data_url.startswith("data:image/"):
        return None
    header, _, b64_payload = data_url.partition(",")
    if ";base64" not in header or not b64_payload:
        return None
    try:
        raw = base64.b64decode(b64_payload, validate=True)
    except Exception:
        return None
    _TMP_SNAPSHOT_DIR.mkdir(parents=True, exist_ok=True)
    target = _TMP_SNAPSHOT_DIR / f"chart_{uuid.uuid4().hex}.png"
    target.write_bytes(raw)
    return target


def _resolve_agy_conversation_id(session_id: str) -> str | None:
    if session_id in _agy_conversations:
        return _agy_conversations[session_id]
    messages = storage.get_chat_messages(session_id)
    for msg in reversed(messages):
        meta = msg.get("metadata") or {}
        conv_id = meta.get("agy_conversation_id")
        if isinstance(conv_id, str) and conv_id.strip():
            _agy_conversations[session_id] = conv_id
            return conv_id
    return None


def _summarize_tool_step(step: dict[str, Any]) -> str:
    """Create a concise human-readable label for a non-text `agy` step_update."""
    step_type = str(step.get("step_type") or "step")
    for key in ("tool_name", "name", "tool"):
        val = step.get(key)
        if isinstance(val, str) and val:
            return f"{step_type}: {val}"
    tool_call = step.get("tool_call") or step.get("mcp_tool")
    if isinstance(tool_call, dict):
        name = tool_call.get("name") or tool_call.get("tool_name")
        if name:
            return f"{step_type}: {name}"
    return step_type


class CloudflareModelRequest(BaseModel):
    """Payload to register a custom Cloudflare Workers AI model slug."""

    slug: str = Field(..., min_length=3, max_length=160)
    label: str | None = Field(default=None, max_length=120)


@router.get("/api/ai/models")
async def list_ai_models(refresh: bool = Query(default=False)) -> dict[str, Any]:
    """Return available `agy`, Cloudflare Workers AI, and Z.AI (GLM) models."""
    agy_models = await asyncio.to_thread(discover_agy_models, refresh)
    cf_models = list_cloudflare_models()
    zai_models = list_zai_models()
    return {
        "default": pick_default_model(agy_models),
        "models": [*agy_models, *cf_models, *zai_models],
    }


@router.get("/api/ai/cloudflare/status")
async def get_ai_cloudflare_status() -> dict[str, Any]:
    """Return Cloudflare Workers AI configuration status and registered models (never leaks token)."""
    return get_cloudflare_status()


@router.post("/api/ai/cloudflare/models")
async def add_ai_cloudflare_model(req: CloudflareModelRequest) -> dict[str, Any]:
    """Add a custom Cloudflare Workers AI model slug (e.g. @cf/meta/llama-3.3-70b-instruct-fp8-fast)."""
    try:
        models = await asyncio.to_thread(add_custom_cloudflare_model, req.slug, req.label)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"ok": True, "models": models}


@router.delete("/api/ai/cloudflare/models")
async def delete_ai_cloudflare_model(slug: str = Query(..., min_length=3)) -> dict[str, Any]:
    """Remove a custom Cloudflare Workers AI model slug."""
    models = await asyncio.to_thread(remove_custom_cloudflare_model, slug)
    return {"ok": True, "models": models}


@router.get("/api/ai/usage")
async def get_ai_usage(refresh: bool = Query(default=False)) -> dict[str, Any]:
    """Return Antigravity (`agy usage --json`) account quota limits."""
    return await asyncio.to_thread(get_agy_usage, refresh)


@router.get("/api/ai/sessions")
async def list_ai_sessions() -> dict[str, Any]:
    """List persisted chat sessions ordered by most recently updated."""
    sessions = await asyncio.to_thread(storage.list_chat_sessions)
    return {"sessions": sessions}


@router.post("/api/ai/sessions")
async def create_ai_session(req: CreateSessionRequest) -> dict[str, Any]:
    """Create a new AI chat session."""
    session = await asyncio.to_thread(
        storage.create_chat_session,
        title=req.title,
        model=req.model or DEFAULT_MODEL,
    )
    return {"session": session}


@router.get("/api/ai/sessions/{session_id}/messages")
async def get_ai_session_messages(session_id: str) -> dict[str, Any]:
    """Return chronological messages for a chat session."""
    messages = await asyncio.to_thread(storage.get_chat_messages, session_id)
    return {"session_id": session_id, "messages": messages}


@router.delete("/api/ai/sessions/{session_id}")
async def delete_ai_session(session_id: str) -> dict[str, Any]:
    """Stop any running subprocess for a session and delete its history."""
    await agy_runner.stop(session_id)
    _agy_conversations.pop(session_id, None)
    deleted = await asyncio.to_thread(storage.delete_chat_session, session_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Chat session not found.")
    return {"deleted": True, "session_id": session_id}


@router.get("/api/debug/events")
async def get_debug_events(limit: int = Query(default=150, ge=1, le=200)) -> dict[str, Any]:
    """Return recent telemetry events for the DebugDrawer."""
    return {"events": telemetry.recent(limit=limit)}


@router.websocket("/ws/debug/stream")
async def debug_telemetry_stream(websocket: WebSocket) -> None:
    """Stream real-time MCP, agy CLI, and MT5 latency events to DebugDrawer."""
    await websocket.accept()
    queue = telemetry.subscribe()
    try:
        await websocket.send_json(
            {"type": "snapshot", "events": telemetry.recent(limit=120)}
        )
        while True:
            event = await queue.get()
            await websocket.send_json({"type": "event", "event": event})
    except WebSocketDisconnect:
        return
    finally:
        telemetry.unsubscribe(queue)


@router.websocket("/ws/ai/chat")
async def ai_chat_websocket(websocket: WebSocket) -> None:
    """Interactive WebSocket streaming `agy` CLI responses and handling clean Stop."""
    await websocket.accept()
    send_lock = asyncio.Lock()
    active_tasks: dict[str, asyncio.Task[None]] = {}

    async def safe_send(payload: dict[str, Any]) -> None:
        async with send_lock:
            await websocket.send_json(payload)

    async def run_chat_turn(frame: dict[str, Any]) -> None:
        session_id = str(frame.get("session_id") or uuid.uuid4().hex)
        user_text = str(frame.get("message") or "").strip()
        model = frame.get("model") or DEFAULT_MODEL
        effort = frame.get("effort")
        lang = "en" if str(frame.get("lang") or "tr").lower().startswith("en") else "tr"
        context = frame.get("context")
        screenshot_data_url = frame.get("screenshot_data_url")

        if not user_text:
            await safe_send(
                {
                    "type": "error",
                    "session_id": session_id,
                    "error": "Message cannot be empty." if lang == "en" else "Boş mesaj gönderilemez.",
                }
            )
            return

        # Auto-derive session title from first message if session doesn't exist yet.
        existing_msgs = await asyncio.to_thread(storage.get_chat_messages, session_id)
        if not existing_msgs:
            short_title = user_text[:48] + ("..." if len(user_text) > 48 else "")
            sessions = await asyncio.to_thread(storage.list_chat_sessions)
            if not any(s["id"] == session_id for s in sessions):
                await asyncio.to_thread(
                    storage.create_chat_session,
                    title=short_title,
                    model=model,
                    session_id=session_id,
                )

        user_msg = await asyncio.to_thread(
            storage.add_chat_message,
            session_id,
            "user",
            user_text,
            {"model": model, "has_screenshot": bool(screenshot_data_url)},
        )
        await safe_send(
            {
                "type": "assistant_start",
                "session_id": session_id,
                "user_message": user_msg,
                "model": model,
            }
        )

        screenshot_path = _save_temp_screenshot(
            screenshot_data_url if isinstance(screenshot_data_url, str) else None
        )
        agy_conv_id = _resolve_agy_conversation_id(session_id)
        chunks: list[str] = []
        tool_steps: list[dict[str, Any]] = []
        final_status = "UNKNOWN"
        final_error: str | None = None
        usage: dict[str, Any] | None = None
        duration_seconds: float | None = None
        was_stopped = False

        try:
            if is_cloudflare_model(model):
                event_stream = cloudflare_runner.run_turn(
                    session_id,
                    user_text,
                    model=model,
                    lang=lang,
                    history=existing_msgs,
                    context=context if isinstance(context, dict) else None,
                )
            elif is_zai_model(model):
                event_stream = zai_runner.run_turn(
                    session_id,
                    user_text,
                    model=model,
                    lang=lang,
                    history=existing_msgs,
                    context=context if isinstance(context, dict) else None,
                )
            else:
                event_stream = agy_runner.run_turn(
                    session_id,
                    user_text,
                    model=model,
                    effort=effort,
                    lang=lang,
                    agy_conversation_id=agy_conv_id,
                    context=context if isinstance(context, dict) else None,
                    screenshot_path=screenshot_path,
                )

            async for ev in event_stream:
                kind = ev.get("type")
                if kind == "init":
                    cid = ev.get("agy_conversation_id")
                    if isinstance(cid, str) and cid:
                        _agy_conversations[session_id] = cid
                elif kind == "text_delta":
                    delta = str(ev.get("delta") or "")
                    if delta:
                        chunks.append(delta)
                        await safe_send(
                            {
                                "type": "text_delta",
                                "session_id": session_id,
                                "delta": delta,
                            }
                        )
                elif kind == "tool_step":
                    step_payload = ev.get("step") or {}
                    summary = _summarize_tool_step(step_payload)
                    info = {
                        "step_index": ev.get("step_index"),
                        "step_type": ev.get("step_type"),
                        "state": ev.get("state"),
                        "label": summary,
                    }
                    tool_steps.append(info)
                    await safe_send(
                        {
                            "type": "tool_step",
                            "session_id": session_id,
                            **info,
                        }
                    )
                elif kind == "result":
                    cid = ev.get("agy_conversation_id")
                    if isinstance(cid, str) and cid:
                        _agy_conversations[session_id] = cid
                    final_status = str(ev.get("status") or "SUCCESS")
                    final_error = ev.get("error")
                    usage = ev.get("usage")
                    duration_seconds = ev.get("duration_seconds")
                    final_text = ev.get("response")
                    if not chunks and isinstance(final_text, str) and final_text:
                        chunks.append(final_text)
                        await safe_send(
                            {
                                "type": "text_delta",
                                "session_id": session_id,
                                "delta": final_text,
                            }
                        )
                elif kind == "stopped":
                    was_stopped = True
                elif kind == "process_error":
                    final_error = ev.get("error") or final_error
                    final_status = "ERROR"

            full_reply = "".join(chunks).strip()
            if was_stopped and not full_reply:
                full_reply = "[Yanit kullanici tarafindan durduruldu.]"
            elif was_stopped:
                full_reply = f"{full_reply}\n\n[Durduruldu]"
            elif final_error and not full_reply:
                full_reply = f"Hata: {final_error}"

            assistant_msg = None
            if full_reply:
                assistant_msg = await asyncio.to_thread(
                    storage.add_chat_message,
                    session_id,
                    "assistant",
                    full_reply,
                    {
                        "model": model,
                        "agy_conversation_id": _agy_conversations.get(session_id),
                        "status": "STOPPED" if was_stopped else final_status,
                        "error": final_error,
                        "duration_seconds": duration_seconds,
                        "usage": usage,
                        "tool_steps": tool_steps,
                    },
                )

            await safe_send(
                {
                    "type": "stopped" if was_stopped else "assistant_done",
                    "session_id": session_id,
                    "status": "STOPPED" if was_stopped else final_status,
                    "error": final_error,
                    "duration_seconds": duration_seconds,
                    "usage": usage,
                    "assistant_message": assistant_msg,
                }
            )
        except asyncio.CancelledError:
            await agy_runner.stop(session_id)
            await cloudflare_runner.stop(session_id)
            await zai_runner.stop(session_id)
            raise
        except Exception as exc:
            await safe_send(
                {
                    "type": "error",
                    "session_id": session_id,
                    "error": str(exc),
                }
            )
        finally:
            if screenshot_path is not None:
                with contextlib.suppress(OSError):
                    screenshot_path.unlink(missing_ok=True)
            active_tasks.pop(session_id, None)

    try:
        while True:
            frame = await websocket.receive_json()
            if not isinstance(frame, dict):
                continue
            msg_type = frame.get("type")
            session_id = str(frame.get("session_id") or "")
            if msg_type == "stop":
                await agy_runner.stop(session_id)
                await cloudflare_runner.stop(session_id)
                await zai_runner.stop(session_id)
            elif msg_type == "send":
                prev = active_tasks.get(session_id)
                if prev is not None and not prev.done():
                    await agy_runner.stop(session_id)
                    await cloudflare_runner.stop(session_id)
                    await zai_runner.stop(session_id)
                    with contextlib.suppress(Exception):
                        await prev
                task = asyncio.create_task(run_chat_turn(frame))
                if session_id:
                    active_tasks[session_id] = task
    except WebSocketDisconnect:
        for sid, task in list(active_tasks.items()):
            await agy_runner.stop(sid)
            await cloudflare_runner.stop(sid)
            await zai_runner.stop(sid)
            task.cancel()
