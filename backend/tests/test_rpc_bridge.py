"""FAZ 3 verification tests: Internal RPC auth, WS correlation, TS ActionDispatcher, and MCP schemas."""

from __future__ import annotations

import asyncio
import json
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import httpx
import uvicorn
import websockets
from fastapi import FastAPI
from fastapi.testclient import TestClient

_ROOT_DIR = Path(__file__).resolve().parents[2]
_BACKEND_DIR = _ROOT_DIR / "backend"
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from app.chart_bridge import chart_bridge  # noqa: E402
from app.config import settings  # noqa: E402
from app.internal_routes import router as internal_router  # noqa: E402
from app.main import app  # noqa: E402
from mcp_server import vela_mcp_server  # noqa: E402


EXPECTED_MCP_TOOLS = {
    "get_chart_context",
    "list_mt5_symbols",
    "get_mt5_symbol_info",
    "get_mt5_bars",
    "add_timeline_mark",
    "clear_ai_marks",
    "add_chart_drawing",
    "clear_ai_drawings",
    "run_strategy_script",
    "remove_script",
    "get_strategy_report",
    "set_chart_symbol_timeframe",
    "publish_trade_signal",
    "list_trade_signals",
    "clear_ai_signals",
    "execute_paper_trade",
}


def test_internal_endpoints_require_valid_token() -> None:
    """Missing INTERNAL_TOKEN returns 401; invalid token returns 403; valid token succeeds."""
    client = TestClient(app)

    for method, path, kwargs in [
        ("GET", "/internal/chart/status", {}),
        ("GET", "/internal/chart/context", {}),
        ("POST", "/internal/chart/action", {"json": {"action": "get_chart_context", "payload": {}}}),
    ]:
        resp_missing = client.request(method, path, **kwargs)
        assert resp_missing.status_code == 401, f"Expected 401 on {path}, got {resp_missing.status_code}"

        resp_wrong = client.request(
            method,
            path,
            headers={"X-Internal-Token": "wrong-token-value"},
            **kwargs,
        )
        assert resp_wrong.status_code == 403, f"Expected 403 on {path}, got {resp_wrong.status_code}"

    resp_ok = client.get(
        "/internal/chart/status",
        headers={"X-Internal-Token": settings.internal_token},
    )
    assert resp_ok.status_code == 200
    body = resp_ok.json()
    assert body["connected"] is False
    assert body["active_clients"] == 0


def test_internal_action_returns_503_when_disconnected() -> None:
    """Calling /internal/chart/action when no browser WS is connected returns 503."""
    assert chart_bridge.client_count == 0
    client = TestClient(app)
    resp = client.post(
        "/internal/chart/action",
        headers={"X-Internal-Token": settings.internal_token},
        json={"action": "get_chart_context", "payload": {}},
    )
    assert resp.status_code == 503


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def test_rpc_bridge_end_to_end_correlation() -> None:
    """WS /ws/chart/rpc correlates requestId between FastAPI /internal/chart/action and browser ACK."""
    port = _find_free_port()
    bridge_app = FastAPI()
    bridge_app.include_router(internal_router)

    config = uvicorn.Config(bridge_app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    deadline = time.time() + 5.0
    while not server.started and time.time() < deadline:
        time.sleep(0.02)
    assert server.started, "Ephemeral uvicorn bridge server failed to start"

    async def _exercise() -> None:
        ws_url = f"ws://127.0.0.1:{port}/ws/chart/rpc"
        base_url = f"http://127.0.0.1:{port}"
        headers = {"X-Internal-Token": settings.internal_token}

        async with websockets.connect(ws_url) as ws:
            hello = json.loads(await ws.recv())
            assert hello["type"] == "hello"
            assert hello["clientId"]

            async with httpx.AsyncClient(timeout=5.0) as client:
                status_resp = await client.get(f"{base_url}/internal/chart/status", headers=headers)
                assert status_resp.status_code == 200
                assert status_resp.json()["connected"] is True

                async def browser_responder() -> dict[str, Any]:
                    raw_frame = await ws.recv()
                    frame = json.loads(raw_frame)
                    await ws.send(
                        json.dumps(
                            {
                                "type": "action_result",
                                "requestId": frame["requestId"],
                                "ok": True,
                                "data": {
                                    "handledAction": frame["action"],
                                    "echoPayload": frame["payload"],
                                },
                                "error": None,
                            }
                        )
                    )
                    return frame

                responder_task = asyncio.create_task(browser_responder())
                action_resp = await client.post(
                    f"{base_url}/internal/chart/action",
                    headers=headers,
                    json={
                        "action": "add_chart_drawing",
                        "payload": {
                            "drawing_type": "hline",
                            "points": [{"time": 1730000000000, "price": 1.085}],
                        },
                    },
                )
                envelope = await responder_task

                assert action_resp.status_code == 200
                body = action_resp.json()
                assert body["ok"] is True
                assert envelope["action"] == "add_chart_drawing"
                assert body["data"]["handledAction"] == "add_chart_drawing"
                assert body["data"]["echoPayload"]["drawing_type"] == "hline"

    try:
        asyncio.run(_exercise())
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)

    assert chart_bridge.is_connected is False


def test_action_dispatcher_validation_and_ai_isolation() -> None:
    """Run real frontend ActionDispatcher.ts under Node to verify validation and source='ai' isolation."""
    dispatcher_path = _ROOT_DIR / "frontend" / "src" / "engine" / "ActionDispatcher.ts"
    assert dispatcher_path.exists()

    script = f"""
import assert from 'node:assert/strict';
import {{ pathToFileURL }} from 'node:url';

const {{ ActionDispatcher }} = await import(pathToFileURL({json.dumps(str(dispatcher_path))}).href);

const baseTime = 1730000000000;
const bars = Array.from({{ length: 24 }}, (_, i) => ({{
  time: baseTime + i * 3600_000,
  open: 1.0820 + i * 0.0002,
  high: 1.0860 + i * 0.0002,
  low: 1.0800 + i * 0.0002,
  close: 1.0840 + i * 0.0002,
  volume: 100 + i,
}}));

const drawings = [
  {{
    id: 'user-drawing-1',
    type: 'trendline',
    paneId: 'price',
    anchors: [{{ time: bars[1].time, price: 1.082 }}, {{ time: bars[5].time, price: 1.085 }}],
    style: {{ lineColor: '#ffffff', lineWidth: 2, lineStyle: 'solid' }},
    locked: false,
    visible: true,
    zIndex: 1,
    createdAt: baseTime,
  }},
];

const marks = [
  {{
    id: 'user-mark-1',
    time: bars[2].time,
    title: 'User Event',
    glyph: {{ shape: 'circle', color: '#22c55e', letter: 'U' }},
    group: 'user',
  }},
];
const groups = [];
let aiIdSeq = 0;

const mockChart = {{
  market: {{ symbol: 'EURUSD.r', provider: 'mt5', timeframe: '60', bars: bars.length, offline: false }},
  getVisibleRange: () => ({{ from: bars[0].time, to: bars[bars.length - 1].time }}),
  indicators: () => [],
  setMarket: async (next) => {{
    if (next.symbol) mockChart.market.symbol = next.symbol;
    if (next.timeframe) mockChart.market.timeframe = next.timeframe;
  }},
  drawings: {{
    add(type, init = {{}}) {{
      aiIdSeq += 1;
      const item = {{
        id: `ai-drawing-${{aiIdSeq}}`,
        type,
        paneId: init.paneId ?? 'price',
        anchors: init.anchors ?? [],
        style: init.style ?? {{ lineColor: '#38bdf8', lineWidth: 2, lineStyle: 'solid' }},
        text: init.text,
        locked: false,
        visible: true,
        zIndex: init.zIndex ?? 10,
        createdAt: Date.now(),
        props: init.props,
      }};
      drawings.push(item);
      return {{ id: item.id }};
    }},
    removeMany(ids) {{
      const rm = new Set(ids);
      for (let i = drawings.length - 1; i >= 0; i -= 1) {{
        if (rm.has(drawings[i].id)) drawings.splice(i, 1);
      }}
      return this;
    }},
    all: () => drawings.map((d) => ({{ ...d }})),
  }},
  marks: {{
    add(mark) {{
      marks.push(mark);
      return this;
    }},
    remove(id) {{
      const idx = marks.findIndex((m) => m.id === id);
      if (idx >= 0) marks.splice(idx, 1);
      return this;
    }},
    all: () => marks.map((m) => ({{ ...m }})),
    defineGroup(group) {{
      groups.push(group);
      return this;
    }},
    groups: () => [...groups],
  }},
}};

const mockProvider = {{
  getCachedBars: (symbol, tf) => (symbol === 'EURUSD.r' && tf === '60' ? bars : []),
}};

const mockPineManager = {{
  listActive: () => [],
  runScript: async () => ({{ ok: false, title: 'mock', error: 'unused', warnings: [], executedAt: Date.now() }}),
  removeScript: () => false,
  getStrategyReport: async () => null,
}};

const dispatcher = new ActionDispatcher({{
  getChart: () => mockChart,
  provider: mockProvider,
  pineManager: mockPineManager,
}});

// 1. Invalid negative / zero / absurd price must be rejected with clear error
const badNegPrice = await dispatcher.dispatch('add_chart_drawing', {{
  drawing_type: 'hline',
  points: [{{ time: bars[5].time, price: -5 }}],
}});
assert.equal(badNegPrice.ok, false);
assert.match(badNegPrice.error ?? '', /price|finite positive/i);

const badFarPrice = await dispatcher.dispatch('add_chart_drawing', {{
  drawing_type: 'hline',
  points: [{{ time: bars[5].time, price: 9999 }}],
}});
assert.equal(badFarPrice.ok, false);
assert.match(badFarPrice.error ?? '', /outside loaded chart price range/i);

// 2. Invalid time (seconds instead of ms, or year 2100) must be rejected with clear error
const badSecTime = await dispatcher.dispatch('add_chart_drawing', {{
  drawing_type: 'hline',
  points: [{{ time: 1730000000, price: 1.084 }}],
}});
assert.equal(badSecTime.ok, false);
assert.match(badSecTime.error ?? '', /seconds rather than UTC epoch milliseconds/i);

const badFutureTime = await dispatcher.dispatch('add_timeline_mark', {{
  time_ms: 4102444800000,
  label: 'Bad',
  color: '#ff0000',
  text: 'Out of range',
}});
assert.equal(badFutureTime.ok, false);
assert.match(badFutureTime.error ?? '', /outside loaded chart time range/i);

// Confirm user drawing/mark untouched and nothing invalid was persisted
assert.equal(drawings.length, 1);
assert.equal(marks.length, 1);

// 3. Valid AI drawing + clear_ai_drawings keeps user drawing untouched
const goodDraw = await dispatcher.dispatch('add_chart_drawing', {{
  drawing_type: 'hline',
  points: [{{ time: bars[10].time, price: 1.085 }}],
  label: 'AI Support',
}});
assert.equal(goodDraw.ok, true);
assert.equal(drawings.length, 2);
assert.equal(drawings[1].props?.source, 'ai');

const ctxRes = await dispatcher.dispatch('get_chart_context', {{}});
assert.equal(ctxRes.ok, true);
assert.ok(ctxRes.data.atr14 > 0);
assert.equal(ctxRes.data.drawings.filter((d) => d.source === 'ai').length, 1);
assert.equal(ctxRes.data.drawings.filter((d) => d.source === 'user').length, 1);

const clearDrawRes = await dispatcher.dispatch('clear_ai_drawings', {{}});
assert.equal(clearDrawRes.ok, true);
assert.equal(clearDrawRes.data.removedCount, 1);
assert.equal(drawings.length, 1);
assert.equal(drawings[0].id, 'user-drawing-1');

// 4. Valid AI mark + clear_ai_marks keeps user mark untouched
const goodMark = await dispatcher.dispatch('add_timeline_mark', {{
  time_ms: bars[12].time,
  label: 'BOS',
  color: '#38bdf8',
  text: 'Break of structure',
}});
assert.equal(goodMark.ok, true);
assert.equal(marks.length, 2);
assert.equal(marks[1].group, 'ai');

const clearMarkRes = await dispatcher.dispatch('clear_ai_marks', {{}});
assert.equal(clearMarkRes.ok, true);
assert.equal(clearMarkRes.data.removedCount, 1);
assert.equal(marks.length, 1);
assert.equal(marks[0].id, 'user-mark-1');

console.log('ACTION_DISPATCHER_TS_OK');
"""

    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=str(_ROOT_DIR),
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0, f"Node TS verification failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    assert "ACTION_DISPATCHER_TS_OK" in proc.stdout


def test_mcp_server_loads_all_tools_and_schemas() -> None:
    """All 12 MCP tools in vela_mcp_server.py must load cleanly with valid schemas."""
    tools = asyncio.run(vela_mcp_server.mcp.list_tools())
    tool_map = {t.name: t for t in tools}

    assert set(tool_map.keys()) == EXPECTED_MCP_TOOLS
    for name, tool in tool_map.items():
        schema = getattr(tool, "inputSchema", None) or getattr(tool, "input_schema", None)
        assert isinstance(schema, dict), f"Tool {name} missing inputSchema dict"
        assert schema.get("type") == "object", f"Tool {name} schema must have type='object'"


def test_mcp_config_json_valid_windows_python() -> None:
    """.agents/mcp_config.json must configure vela-chart with valid Windows python.exe and server path."""
    cfg_path = _ROOT_DIR / ".agents" / "mcp_config.json"
    assert cfg_path.exists(), f"Missing {cfg_path}"

    raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    servers = raw.get("mcpServers", {})
    assert "vela-chart" in servers

    entry = servers["vela-chart"]
    python_exe = Path(entry["command"])
    assert python_exe.is_absolute()
    assert python_exe.name.lower() == "python.exe"
    assert python_exe.exists(), f"Configured python executable does not exist: {python_exe}"

    script_path = Path(entry["args"][0])
    assert script_path.is_absolute()
    assert script_path.exists(), f"Configured MCP server script does not exist: {script_path}"
