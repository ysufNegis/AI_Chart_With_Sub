<div align="center">

<p><a href="README.md">🇹🇷 Türkçe</a> | <strong>🇬🇧 English</strong></p>

<img src="docs/images/negischart-banner.jpg" alt="NegisChart — Free Pro Charting, Broker-Agnostic Data & Zero-API-Key AI Terminal" width="100%" />

# NegisChart

**All TradingView-grade charting & Pine Script features completely free. Analyze with your own broker data without being locked into MT5. Run on-chart AI analysis and strategy development via FastAPI + `agy` (Antigravity CLI) + MCP using only your subscription — no extra API keys required.**

[![Python 3.12+](https://img.shields.io/badge/Python-3.12+-3776AB?logo=python&logoColor=white)](#system-requirements)
[![FastAPI](https://img.shields.io/badge/FastAPI-Backend-009688?logo=fastapi&logoColor=white)](#architecture--indirect-api-flow)
[![TypeScript](https://img.shields.io/badge/TypeScript-Frontend-3178C6?logo=typescript&logoColor=white)](#installation--running)
[![MCP](https://img.shields.io/badge/MCP-12_Tools-089981)](#mcp-tools--ai-models)

</div>

---

## Why NegisChart? (3 Core Pillars)

### 1. All TradingView Features — 100% Free
- Multi-chart layouts, candlestick/bar/area styles, deep history pagination (automatic chained 5,000-bar chunks as you scroll back), drawing toolbar (`trendline`, `ray`, `box`, `fibretracement`, `hline`, `vline`), replay mode, a built-in **Pine Script v5 Code Editor**, and a **Strategy Tester (Backtest Report)** with zero paid subscription limits.
- *Core Attribution:* Built on top of the **VelaChart (`@luxalgo/vela` & `@luxalgo/vela-ui`)** charting and UI engine.

### 2. Analyze With Your Own Broker Data — Without Being Tied to MT5
- Streams real-time **Bid / Ask / Spread** and historical bars directly from your own broker account.
- The frontend data layer is abstracted behind the **`DataProvider`** interface (`frontend/src/providers/Mt5Provider.ts`). While MetaTrader 5 works out of the box today, the charting engine and AI agent are not coupled to MT5 — any custom provider (REST/WebSocket, exchange APIs, CSV/Parquet) can be plugged in seamlessly.

### 3. On-Chart AI Without API Keys — Subscription-Powered via FastAPI + `agy` + MCP
- No extra LLM API key billing or third-party wrappers: **FastAPI** spawns the official **Antigravity CLI (`agy`)** as a subprocess connected to a local **MCP (`vela-chart`)** server.
- Through this indirect local API bridge, the AI agent reads your live chart context (price, spread, ATR, swings), draws **Entry / Stop-Loss / TP1-TP2** signal boxes directly on the chart, or writes and backtests **Pine Script v5** strategies in the browser Web Worker.

---

## In-App Screenshots

### Terminal Overview (Dark Obsidian Theme + Live MT5 Spread + AI Assistant)
<img src="docs/images/negischart-terminal.png" alt="NegisChart Terminal Overview" width="100%" />

### Chat Bubbles, Tool Steps & Multi-Session History
<img src="docs/images/negischart-chat-bubbles.png" alt="NegisChart AI Chat Bubbles" width="100%" />

---

## Architecture & Indirect API Flow

<img src="docs/images/negischart-architecture.jpg" alt="NegisChart Architecture" width="100%" />

```text
Browser (http://127.0.0.1:8000 — frontend/dist served by FastAPI)
  ├── VelaChart Engine + PineWorkerEngine (Web Worker) + DataProvider (MT5 / Custom)
  ├── /api/mt5/* & /ws/mt5/stream  ───► FastAPI (--workers 1) ───► MetaTrader5 (single Lock)
  ├── /ws/chart/rpc                 ◄──► ChartBridge (RPC Futures + ACK)
  └── /ws/ai/chat & /ws/debug/stream ──► AgyRunner (subprocess: agy --output-format stream-json)
                                               │
                                               ▼ (.agents/mcp_config.json)
                                         vela_mcp_server.py (12 MCP Tools)
                                               │ (X-Internal-Token)
                                               ▼
                                         /internal/chart/* ──► Browser ActionDispatcher
```

- **Single Server in Production:** `frontend/dist` is served directly by FastAPI (`backend/app/main.py`); no separate Node.js/Vite process is needed for daily use.
- **Zero-Confirmation Autonomous Routing:** Ask *"write an RSI + EMA strategy"* and the AI compiles it on the chart and reports backtest metrics; ask *"analyze the chart and generate a signal"* and it checks higher timeframes and spread before plotting TP/SL boxes.

---

## Key Features

- **Pine Script v5 Editor & Strategy Tester:** Line-numbered code editor with templates and a TradingView/VelaChart-compatible Backtest Report tab (Net Profit, Win Rate, Profit Factor, Max Drawdown, Sharpe, and clickable trade history).
- **Go to Date & Time:** Type `YYYY-MM-DD HH:MM` in the bottom HUD to jump directly to any historical timestamp (automatically backfilling missing bars).
- **Live Spread & Per-Bar Spread:** Real-time Bid/Ask price lines, live spread HUD, and historical per-bar spread values (`mt5.spread` sub-pane).
- **Deep History Backfill:** Automatically loads 5,000-bar chunks as you scroll back, with up to 200,000 bars cached in the frontend.
- **Bilingual UI (TR / EN), SQLite Chat History & LAN Access:** One-click `TR / EN` language toggle in the topbar, persistent `Chat` / `All chats` tabs, and local-network (`0.0.0.0`) access from other devices.

---

## MCP Tools & AI Models

The local `vela-chart` MCP server (`backend/mcp_server/vela_mcp_server.py`) exposes 12 tools to `agy`:
- **Context & Market Data:** `get_chart_context`, `list_mt5_symbols`, `get_mt5_symbol_info`, `get_mt5_bars`
- **Chart Drawings & Signals:** `add_chart_drawing`, `clear_ai_drawings`, `add_timeline_mark`, `clear_ai_marks`, `set_chart_symbol_timeframe`
- **Pine Script & Backtest:** `run_strategy_script`, `remove_script`, `get_strategy_report`

---

## System Requirements

- **OS:** Windows 10 / 11 (PowerShell 5.1+)
- **Python:** 3.12+ (for `MetaTrader5`, `fastapi`, `uvicorn`, `mcp`, etc.)
- **MetaTrader 5:** Desktop terminal installed, running, and logged into a broker account *(unless using a custom non-MT5 `DataProvider`)*
- **Antigravity CLI (`agy`):** Official `agy` binary installed on PATH and authenticated (`agy --version`)
- **Node.js (v20+):** Only required for initial setup or rebuilding `frontend/dist`.

---

## Installation & Running

1. **Install Python dependencies:**
   ```powershell
   python -m pip install -r backend\requirements.txt
   ```

2. **Build the frontend production bundle:**
   ```powershell
   cd frontend
   npm.cmd install
   npm.cmd run build
   cd ..
   ```

3. **Start the terminal:**
   ```powershell
   .\start.ps1
   ```
   `start.ps1` verifies Python, `agy --version`, MT5 connectivity, synchronizes `INTERNAL_TOKEN` across `.env` and `.agents/mcp_config.json`, and opens `http://127.0.0.1:8000` (while also exposing LAN access on `0.0.0.0:8000`).

   ```powershell
   .\start.ps1 -CheckOnly   # Run preflight checks without starting the server
   .\start.ps1 -Rebuild     # Rebuild frontend/dist before starting
   .\start.ps1 -NoBrowser   # Start server without opening browser
   .\start.ps1 -Port 8010   # Use a custom port
   ```

---

## Tests

```powershell
python -m pytest backend\tests\test_mt5_smoke.py backend\tests\test_rpc_bridge.py backend\tests\test_agy_runner.py backend\tests\test_production_serve.py -v
```
