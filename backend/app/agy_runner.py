"""Official `agy` CLI subprocess manager using stream-json NDJSON protocol."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import sys
import time
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

from .config import settings
from .telemetry import telemetry

PROJECT_ROOT = Path(__file__).resolve().parents[2]
SYSTEM_PROMPT_PATH = Path(__file__).resolve().parent / "prompts" / "vela_agent_system.md"

DEFAULT_MODEL = "gemini-4-hydrogen-medium"

AVAILABLE_MODELS: list[dict[str, str]] = [
    {
        "id": "gemini-4-hydrogen-low",
        "label": "Hizli / Hafif — Gemini 4 Hydrogen (Low)",
    },
    {
        "id": "gemini-4-hydrogen-medium",
        "label": "Dengeli — Gemini 4 Hydrogen (Medium)",
    },
    {
        "id": "gemini-4-hydrogen-high",
        "label": "Yuksek Akil Yurutme — Gemini 4 Hydrogen (High)",
    },
    {
        "id": "gemini-4-hydrogen-xhigh",
        "label": "Maksimum — Gemini 4 Hydrogen (XHigh)",
    },
]

_TIER_SUFFIXES = ("-none", "-low", "-medium", "-high", "-xhigh", "-max")
_cached_models: tuple[float, list[dict[str, str]]] | None = None
_cached_usage: tuple[float, dict[str, Any]] | None = None


def get_agy_usage(force_refresh: bool = False) -> dict[str, Any]:
    """Query `agy usage --json` (cached 30s) and return normalized quota groups."""
    global _cached_usage
    now = time.monotonic()
    if not force_refresh and _cached_usage is not None and (now - _cached_usage[0]) < 30.0:
        return _cached_usage[1]

    try:
        agy_exe = resolve_agy_executable()
        proc = subprocess.run(
            [agy_exe, "usage", "--json"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            payload = json.loads(proc.stdout)
            cmd_data = payload.get("command", {}).get("data", {})
            groups = cmd_data.get("groups", [])
            result = {
                "ok": True,
                "description": cmd_data.get("description", ""),
                "groups": groups,
                "fetched_at": int(time.time() * 1000),
            }
            _cached_usage = (now, result)
            return result
        err_msg = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        return {"ok": False, "error": err_msg[:200], "groups": []}
    except Exception as exc:
        return {"ok": False, "error": str(exc), "groups": []}


def discover_agy_models(force_refresh: bool = False) -> list[dict[str, str]]:
    """Query `agy models` (cached 15s) so /api/ai/models matches live subscription models."""
    global _cached_models
    now = time.monotonic()
    if not force_refresh and _cached_models is not None and (now - _cached_models[0]) < 15.0:
        return _cached_models[1]

    try:
        agy_exe = resolve_agy_executable()
        proc = subprocess.run(
            [agy_exe, "models"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if proc.returncode == 0:
            parsed: list[dict[str, str]] = []
            for raw_line in proc.stdout.splitlines():
                line = raw_line.strip()
                if not line:
                    continue
                lower = line.lower()
                if (
                    lower.startswith("fetching ")
                    or lower.startswith("loading ")
                    or lower.startswith("available ")
                    or set(line) <= {"-", "=", " "}
                ):
                    continue
                if "\t" in line:
                    mid, label = line.split("\t", 1)
                else:
                    parts = line.split(None, 1)
                    if not parts:
                        continue
                    mid = parts[0]
                    label = parts[1] if len(parts) > 1 else parts[0]
                mid = mid.strip()
                label = label.strip()
                if mid and not mid.startswith("#"):
                    effort = "medium"
                    for suffix in _TIER_SUFFIXES:
                        if mid.endswith(suffix):
                            effort = suffix.lstrip("-")
                            break
                    parsed.append({"id": mid, "label": label, "effort": effort})
            if parsed:
                _cached_models = (now, parsed)
                return parsed
    except Exception:
        pass

    return list(AVAILABLE_MODELS)


def pick_default_model(models: list[dict[str, str]]) -> str:
    ids = [m["id"] for m in models]
    if DEFAULT_MODEL in ids:
        return DEFAULT_MODEL
    for mid in ids:
        if mid.endswith("-medium"):
            return mid
    return ids[0] if ids else DEFAULT_MODEL


def resolve_agy_executable() -> str:
    """Resolve the official `agy` binary on PATH without wrappers or proxies."""
    found = shutil.which("agy")
    if found:
        return found
    if sys.platform == "win32":
        found_exe = shutil.which("agy.exe")
        if found_exe:
            return found_exe
    raise FileNotFoundError("Official `agy` CLI binary was not found on PATH.")


def load_system_prompt() -> str:
    """Read the Turkish NegisChart + MT5 system prompt from disk."""
    try:
        return SYSTEM_PROMPT_PATH.read_text(encoding="utf-8").strip()
    except OSError:
        return (
            "Sen NegisChart + MetaTrader 5 alim-satim terminali AI asistanisin. "
            "Yalnizca vela-chart MCP araclarini kullanarak yanit ver."
        )


def build_prompt(
    user_message: str,
    *,
    is_first_turn: bool,
    lang: str = "tr",
    context: dict[str, Any] | None = None,
    screenshot_path: Path | None = None,
) -> str:
    """Build a compact prompt for either the initial or resumed conversation turn."""
    parts: list[str] = []
    if is_first_turn:
        parts.append(load_system_prompt())
    else:
        parts.append(
            "[RULE] NEVER call schedule, manage_task, read_file, write_file, edit_file, run_command, or subagents. "
            "Use [GUNCEL GRAFIK BAGLAMI] directly without redundant context/symbol fetches; "
            "call chart MCP tools directly via call_mcp_tool in 1 step."
            if lang == "en"
            else "[KURAL] ASLA schedule, manage_task, read_file, write_file, edit_file, run_command veya alt ajan cagirma. "
            "[GUNCEL GRAFIK BAGLAMI] zaten verildigi icin gereksiz tekrar okuma yapma; "
            "gerekli grafik MCP aracini tek seferde call_mcp_tool ile cagir."
        )

    if lang == "en":
        parts.append(
            "[LANGUAGE INSTRUCTION] The user's active UI language is English. "
            "Respond strictly in English (overriding any Turkish-only response language rule)."
        )

    if context:
        compact_ctx = json.dumps(context, ensure_ascii=False, separators=(",", ":"))
        parts.append(f"[GUNCEL GRAFIK BAGLAMI]\n{compact_ctx}")

    if screenshot_path is not None:
        parts.append(
            f"[GRAFIK EKRAN GORUNTUSU]\nDosya yolu: {screenshot_path}\n"
            "(Gerekirse bu gorseli inceleyebilirsin.)"
        )

    parts.append(f"[KULLANICI ISTEGI]\n{user_message.strip()}")
    return "\n\n".join(parts)


def build_agy_command(
    agy_exe: str,
    prompt: str,
    *,
    model: str | None = None,
    effort: str | None = None,
    agy_conversation_id: str | None = None,
) -> list[str]:
    """Build the verified `agy --output-format stream-json` CLI argument list.

    Note: `-p` must immediately precede `<prompt>` so flags are never swallowed by `-p`,
    and `--effort` must not be passed for models whose ID already encodes a tier suffix.
    """
    models = discover_agy_models()
    valid_ids = {m["id"] for m in models}
    selected_model = model if model and model in valid_ids else pick_default_model(models)
    cmd: list[str] = [
        agy_exe,
        "--output-format",
        "stream-json",
        "--model",
        selected_model,
    ]
    if (
        effort in {"none", "low", "medium", "high", "xhigh", "max"}
        and not selected_model.endswith(_TIER_SUFFIXES)
    ):
        cmd.extend(["--effort", effort])
    if agy_conversation_id:
        cmd.extend(["--conversation", agy_conversation_id])
    cmd.extend(
        [
            "--disable-slash-commands",
            "--dangerously-skip-permissions",
            "--print-timeout",
            "90s",
            "-p",
            prompt,
        ]
    )
    return cmd


class AgyRunner:
    """Manages active `agy` subprocess turns, NDJSON streaming, and clean tree termination."""

    def __init__(self) -> None:
        self._active_procs: dict[str, asyncio.subprocess.Process] = {}
        self._stopped_sessions: set[str] = set()

    def is_running(self, session_id: str) -> bool:
        proc = self._active_procs.get(session_id)
        return proc is not None and proc.returncode is None

    async def stop(self, session_id: str) -> bool:
        """Terminate the active `agy` subprocess tree cleanly on Windows/POSIX."""
        self._stopped_sessions.add(session_id)
        proc = self._active_procs.get(session_id)
        if proc is None or proc.returncode is not None:
            return False

        pid = proc.pid
        if sys.platform == "win32" and pid:
            try:
                killer = await asyncio.create_subprocess_exec(
                    "taskkill",
                    "/F",
                    "/T",
                    "/PID",
                    str(pid),
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
                )
                await asyncio.wait_for(killer.wait(), timeout=5.0)
            except (OSError, asyncio.TimeoutError):
                pass

        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=5.0)
        except asyncio.TimeoutError:
            pass
        return True

    async def run_turn(
        self,
        session_id: str,
        user_message: str,
        *,
        model: str | None = None,
        effort: str | None = None,
        lang: str = "tr",
        agy_conversation_id: str | None = None,
        context: dict[str, Any] | None = None,
        screenshot_path: Path | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        """Execute one `agy` CLI turn and yield normalized UI/debug events."""
        self._stopped_sessions.discard(session_id)

        # Ensure only one turn runs per session at a time.
        if self.is_running(session_id):
            await self.stop(session_id)
            self._stopped_sessions.discard(session_id)

        agy_exe = resolve_agy_executable()
        prompt = build_prompt(
            user_message,
            is_first_turn=not bool(agy_conversation_id),
            lang=lang,
            context=context,
            screenshot_path=screenshot_path,
        )
        cmd = build_agy_command(
            agy_exe,
            prompt,
            model=model,
            effort=effort,
            agy_conversation_id=agy_conversation_id,
        )

        child_env = os.environ.copy()
        child_env["INTERNAL_TOKEN"] = settings.internal_token
        backend_host = "127.0.0.1" if settings.host in ("0.0.0.0", "::", "") else settings.host
        child_env["VELA_BACKEND_URL"] = f"http://{backend_host}:{settings.port}"

        creationflags = (
            subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0
        )

        proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=str(PROJECT_ROOT),
            env=child_env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=4 * 1024 * 1024,
            creationflags=creationflags,
        )
        self._active_procs[session_id] = proc
        stderr_lines: list[str] = []

        async def _drain_stderr() -> None:
            if proc.stderr is None:
                return
            while True:
                line = await proc.stderr.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if text:
                    stderr_lines.append(text)
                    telemetry.record_agy(session_id, {"event": "stderr", "line": text})

        stderr_task = asyncio.create_task(_drain_stderr())

        try:
            assert proc.stdout is not None
            while True:
                raw_line = await proc.stdout.readline()
                if not raw_line:
                    break
                line_str = raw_line.decode("utf-8", errors="replace").strip()
                if not line_str:
                    continue

                try:
                    obj = json.loads(line_str)
                except json.JSONDecodeError:
                    telemetry.record_agy(session_id, {"event": "raw", "line": line_str})
                    continue

                if not isinstance(obj, dict):
                    continue

                telemetry.record_agy(session_id, obj)
                ev_type = obj.get("event")

                if ev_type == "init":
                    init_info = obj.get("init") or {}
                    conv_id = obj.get("conversation_id")
                    yield {
                        "type": "init",
                        "agy_conversation_id": conv_id,
                        "model": init_info.get("model"),
                    }
                elif ev_type == "step_update":
                    step = obj.get("step_update") or {}
                    step_type = step.get("step_type", "")
                    state = step.get("state", "")
                    text_delta = step.get("text_delta") or ""
                    if step_type == "agent_response":
                        if text_delta:
                            yield {
                                "type": "text_delta",
                                "delta": text_delta,
                                "state": state,
                            }
                    elif step_type and step_type != "user_input":
                        yield {
                            "type": "tool_step",
                            "step_index": step.get("step_index"),
                            "step_type": step_type,
                            "state": state,
                            "step": step,
                        }
                elif ev_type == "result":
                    result = obj.get("result") or {}
                    yield {
                        "type": "result",
                        "agy_conversation_id": result.get("conversation_id")
                        or obj.get("conversation_id"),
                        "status": result.get("status", "UNKNOWN"),
                        "response": result.get("response", ""),
                        "error": result.get("error"),
                        "duration_seconds": result.get("duration_seconds"),
                        "usage": result.get("usage"),
                    }

            await proc.wait()
            await stderr_task

            if session_id in self._stopped_sessions:
                yield {"type": "stopped"}
            elif proc.returncode != 0 and stderr_lines:
                yield {
                    "type": "process_error",
                    "returncode": proc.returncode,
                    "error": "\n".join(stderr_lines[-5:]),
                }
        finally:
            if not stderr_task.done():
                stderr_task.cancel()
            if self._active_procs.get(session_id) is proc:
                self._active_procs.pop(session_id, None)


agy_runner = AgyRunner()
