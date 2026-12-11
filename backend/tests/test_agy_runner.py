"""Focused tests for agy_runner CLI arguments, prompt construction, and clean Stop cleanup."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

from fastapi.testclient import TestClient

from backend.app.agy_runner import AgyRunner, build_agy_command, build_prompt
from backend.app.main import app


def test_build_agy_command_places_prompt_right_after_dash_p() -> None:
    cmd = build_agy_command(
        "agy.exe",
        "Merhaba",
        model="gemini-4-hydrogen-low",
        effort="low",
        agy_conversation_id="conv-123",
    )
    assert cmd[:5] == [
        "agy.exe",
        "--output-format",
        "stream-json",
        "--model",
        "gemini-4-hydrogen-low",
    ]
    assert "--effort" not in cmd
    assert "--conversation" in cmd
    assert cmd[cmd.index("--conversation") + 1] == "conv-123"
    assert cmd[-2:] == ["-p", "Merhaba"]


def test_build_prompt_first_turn_vs_followup() -> None:
    first = build_prompt(
        "Destek ciz",
        is_first_turn=True,
        context={"symbol": "EURUSD.r"},
    )
    follow = build_prompt(
        "Temizle",
        is_first_turn=False,
        context={"symbol": "EURUSD.r"},
    )
    assert "vela-chart" in first
    assert "[GUNCEL GRAFIK BAGLAMI]" in first
    assert "vela-chart" not in follow
    assert "[KULLANICI ISTEGI]\nTemizle" in follow


def test_agy_runner_stop_kills_subprocess_tree() -> None:
    async def _exercise() -> None:
        runner = AgyRunner()
        proc = await asyncio.create_subprocess_exec(
            sys.executable,
            "-c",
            "import time; time.sleep(30)",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        runner._active_procs["sess-test"] = proc
        assert runner.is_running("sess-test")
        stopped = await runner.stop("sess-test")
        assert stopped is True
        assert proc.returncode is not None

    asyncio.run(_exercise())


def test_ai_models_and_debug_events_endpoints() -> None:
    with TestClient(app, base_url="http://127.0.0.1:8000") as client:
        models_resp = client.get("/api/ai/models")
        assert models_resp.status_code == 200
        models_data = models_resp.json()
        assert models_data["default"]
        assert any(m["id"] == models_data["default"] for m in models_data["models"])
        assert len(models_data["models"]) >= 3

        debug_resp = client.get("/api/debug/events")
        assert debug_resp.status_code == 200
        assert "events" in debug_resp.json()

        token_file = Path(__file__).resolve().parents[1] / "data" / ".internal_token"
        assert token_file.is_file()
        assert len(token_file.read_text(encoding="utf-8").strip()) > 10
