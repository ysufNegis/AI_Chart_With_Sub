"""Z.AI (Zhipu GLM) OpenAI-compatible SSE runner with chart tool calling."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator
from typing import Any

import httpx

from .cloudflare_runner import (
    _CHART_TOOLS,
    _execute_chart_tool,
    build_agent_system_prompt,
    build_smc_market_brief,
    extract_fallback_chart_actions,
)
from .config import settings

ZAI_MODEL_PREFIX = "zai:"

DEFAULT_ZAI_MODELS: list[dict[str, str]] = [
    {
        "slug": "glm-4.5-flash",
        "label": "Z.AI Free · GLM-4.5 Flash (Tools)",
    },
    {
        "slug": "glm-4.7-flash",
        "label": "Z.AI Free · GLM-4.7 Flash (Tools)",
    },
    {
        "slug": "glm-4.6v-flash",
        "label": "Z.AI Free · GLM-4.6V Flash (Vision)",
    },
]


def is_zai_model(model_id: str | None) -> bool:
    """Return True if model_id targets Z.AI (GLM)."""
    return isinstance(model_id, str) and model_id.strip().startswith(ZAI_MODEL_PREFIX)


def strip_zai_prefix(model_id: str) -> str:
    return model_id.strip()[len(ZAI_MODEL_PREFIX) :].strip()


def is_zai_configured() -> bool:
    return bool(settings.zai_api_key.strip())


def list_zai_models() -> list[dict[str, str]]:
    """Return active free Z.AI GLM models."""
    return [
        {
            "id": f"{ZAI_MODEL_PREFIX}{item['slug']}",
            "label": item["label"],
            "effort": "medium",
            "provider": "zai",
        }
        for item in DEFAULT_ZAI_MODELS
    ]


class ZaiRunner:
    """Streams Z.AI (GLM) responses via OpenAI-compatible SSE with chart tool calling."""

    def __init__(self) -> None:
        self._cancel_events: dict[str, asyncio.Event] = {}

    def is_running(self, session_id: str) -> bool:
        return session_id in self._cancel_events

    async def stop(self, session_id: str) -> bool:
        ev = self._cancel_events.get(session_id)
        if ev is None:
            return False
        ev.set()
        return True

    async def run_turn(
        self,
        session_id: str,
        user_message: str,
        *,
        model: str,
        lang: str = "tr",
        history: list[dict[str, Any]] | None = None,
        context: dict[str, Any] | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        if not is_zai_configured():
            yield {
                "type": "process_error",
                "error": "Z.AI is not configured. Set ZAI_API_KEY in your .env file and restart.",
            }
            return

        cancel_event = asyncio.Event()
        self._cancel_events[session_id] = cancel_event
        started = time.perf_counter()

        zai_model = strip_zai_prefix(model)
        url = f"{settings.zai_base_url.rstrip('/')}/chat/completions"
        headers = {
            "Authorization": f"Bearer {settings.zai_api_key.strip()}",
            "Content-Type": "application/json",
        }

        system_prompt = build_agent_system_prompt(lang)

        messages: list[dict[str, Any]] = [{"role": "system", "content": system_prompt}]
        for prev in (history or [])[-4:]:
            role = prev.get("role")
            content = prev.get("content")
            if role in ("user", "assistant") and isinstance(content, str) and content.strip():
                messages.append({"role": role, "content": content[:1200]})

        user_parts: list[str] = []
        brief = build_smc_market_brief(context)
        if brief:
            user_parts.append(f"[MARKET BRIEF]\n{brief}")
        user_parts.append(user_message.strip())
        messages.append({"role": "user", "content": "\n\n".join(user_parts)})

        step_index = 0
        total_text_parts: list[str] = []
        usage_obj: dict[str, Any] | None = None
        use_tools = "v-" not in zai_model.lower()

        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(90.0, connect=15.0)) as client:
                for _round in range(3):
                    if cancel_event.is_set():
                        yield {"type": "stopped"}
                        return

                    payload: dict[str, Any] = {
                        "model": zai_model,
                        "messages": messages,
                        "stream": True,
                        "temperature": 0.3,
                        "max_tokens": 1536,
                    }
                    if use_tools:
                        payload["tools"] = _CHART_TOOLS

                    tool_calls_acc: dict[int, dict[str, Any]] = {}
                    round_text: list[str] = []
                    retry_without_tools = False

                    async with client.stream("POST", url, headers=headers, json=payload) as resp:
                        if resp.status_code >= 400:
                            raw_err = (await resp.aread()).decode("utf-8", errors="replace")
                            if use_tools and resp.status_code == 400:
                                retry_without_tools = True
                            else:
                                yield {
                                    "type": "process_error",
                                    "error": f"Z.AI HTTP {resp.status_code}: {raw_err[:260]}",
                                }
                                return

                        if not retry_without_tools:
                            async for line in resp.aiter_lines():
                                if cancel_event.is_set():
                                    yield {"type": "stopped"}
                                    return
                                if not line or not line.startswith("data:"):
                                    continue
                                data_str = line[5:].strip()
                                if data_str == "[DONE]":
                                    break
                                try:
                                    chunk = json.loads(data_str)
                                except json.JSONDecodeError:
                                    continue

                                if isinstance(chunk.get("usage"), dict):
                                    usage_obj = chunk["usage"]

                                choices = chunk.get("choices") or []
                                if not choices:
                                    continue
                                delta = choices[0].get("delta") or {}

                                content_delta = delta.get("content")
                                if content_delta is not None:
                                    text_piece = str(content_delta)
                                    if text_piece:
                                        round_text.append(text_piece)
                                        total_text_parts.append(text_piece)
                                        yield {"type": "text_delta", "delta": text_piece}

                                for tc in delta.get("tool_calls") or []:
                                    idx = int(tc.get("index", 0))
                                    entry = tool_calls_acc.setdefault(
                                        idx,
                                        {
                                            "id": tc.get("id") or f"zai_call_{idx}",
                                            "type": "function",
                                            "function": {"name": "", "arguments": ""},
                                        },
                                    )
                                    if tc.get("id"):
                                        entry["id"] = str(tc["id"])
                                    fn = tc.get("function") or {}
                                    if fn.get("name") is not None:
                                        entry["function"]["name"] += str(fn["name"])
                                    if fn.get("arguments") is not None:
                                        entry["function"]["arguments"] += str(fn["arguments"])

                    if retry_without_tools:
                        use_tools = False
                        continue

                    if not tool_calls_acc:
                        fallback_actions = extract_fallback_chart_actions("".join(round_text), user_message)
                        for fn_name, parsed_args in fallback_actions:
                            step_index += 1
                            yield {
                                "type": "tool_step",
                                "step_index": step_index,
                                "step_type": "tool",
                                "state": "RUNNING",
                                "step": {"type": "tool", "tool_call": {"name": fn_name}},
                            }
                            tool_result = await _execute_chart_tool(fn_name, parsed_args, context)
                            ok_flag = bool(tool_result.get("ok", True))
                            yield {
                                "type": "tool_step",
                                "step_index": step_index,
                                "step_type": "tool",
                                "state": "DONE" if ok_flag else "ERROR",
                                "step": {"type": "tool", "tool_call": {"name": fn_name}},
                            }
                            status_note = (
                                f"\n\n✓ `{fn_name}` uygulandı."
                                if ok_flag
                                else f"\n\n⚠ `{fn_name}` hatası: {tool_result.get('error', 'unknown')}"
                            )
                            total_text_parts.append(status_note)
                            yield {"type": "text_delta", "delta": status_note}
                        break

                    ordered_calls = [tool_calls_acc[k] for k in sorted(tool_calls_acc)]
                    messages.append(
                        {
                            "role": "assistant",
                            "content": "".join(round_text) or None,
                            "tool_calls": ordered_calls,
                        }
                    )

                    for call in ordered_calls:
                        fn_name = call["function"]["name"]
                        raw_args = call["function"]["arguments"]
                        try:
                            parsed_args = json.loads(raw_args) if raw_args else {}
                        except json.JSONDecodeError:
                            parsed_args = {}

                        step_index += 1
                        yield {
                            "type": "tool_step",
                            "step_index": step_index,
                            "step_type": "tool",
                            "state": "RUNNING",
                            "step": {"type": "tool", "tool_call": {"name": fn_name}},
                        }
                        tool_result = await _execute_chart_tool(fn_name, parsed_args, context)
                        yield {
                            "type": "tool_step",
                            "step_index": step_index,
                            "step_type": "tool",
                            "state": "DONE" if tool_result.get("ok", True) else "ERROR",
                            "step": {"type": "tool", "tool_call": {"name": fn_name}},
                        }
                        messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": call["id"],
                                "content": json.dumps(tool_result, ensure_ascii=False),
                            }
                        )

            yield {
                "type": "result",
                "status": "SUCCESS",
                "response": "".join(total_text_parts),
                "usage": usage_obj,
                "duration_seconds": round(time.perf_counter() - started, 3),
            }
        except asyncio.CancelledError:
            yield {"type": "stopped"}
        except Exception as exc:
            yield {"type": "process_error", "error": f"Z.AI error: {exc}"}
        finally:
            self._cancel_events.pop(session_id, None)


zai_runner = ZaiRunner()
