"""Cloudflare Workers AI OpenAI-compatible SSE runner with chart tool calling."""

from __future__ import annotations

import asyncio
import json
import re
import time
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx

from .agy_runner import load_system_prompt
from .chart_bridge import ChartBridgeDisconnectedError, ChartBridgeTimeoutError, chart_bridge
from .config import settings
from .storage import storage
from .trade_signals import validate_trade_signal

CF_MODEL_PREFIX = "cf:"
_CUSTOM_MODELS_PATH = Path(settings.sqlite_path).resolve().parent / "cf_models.json"

DEFAULT_CLOUDFLARE_MODELS: list[dict[str, str]] = [
    {
        "slug": "@cf/meta/llama-3.1-8b-instruct-fast",
        "label": "CF Free · Llama 3.1 8B Fast (Low Neurons)",
    },
    {
        "slug": "@cf/meta/llama-3.2-3b-instruct",
        "label": "CF Free · Llama 3.2 3B (Ultra-Low Neurons)",
    },
    {
        "slug": "@cf/meta/llama-4-scout-17b-16e-instruct",
        "label": "CF Free · Llama 4 Scout 17B",
    },
    {
        "slug": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        "label": "CF Free · Llama 3.3 70B Fast (Tools)",
    },
    {
        "slug": "@cf/openai/gpt-oss-20b",
        "label": "CF Free · OpenAI GPT-OSS 20B",
    },
    {
        "slug": "@cf/qwen/qwen2.5-coder-32b-instruct",
        "label": "CF Free · Qwen 2.5 Coder 32B (Pine Script)",
    },
    {
        "slug": "@cf/mistralai/mistral-small-3.1-24b-instruct",
        "label": "CF Free · Mistral Small 3.1 24B (Tools)",
    },
]

_TOOL_CAPABLE_SLUGS: set[str] = {
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/meta/llama-4-scout-17b-16e-instruct",
    "@cf/mistralai/mistral-small-3.1-24b-instruct",
    "@cf/qwen/qwen2.5-coder-32b-instruct",
}

_CHART_TOOLS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "publish_trade_signal",
            "description": "Publish a validated LONG/SHORT/NEUTRAL trade setup and draw Entry/SL/TP boxes on the active chart.",
            "parameters": {
                "type": "object",
                "properties": {
                    "symbol": {"type": "string"},
                    "timeframe": {"type": "string"},
                    "direction": {"type": "string", "enum": ["LONG", "SHORT", "NEUTRAL"]},
                    "entry_price": {"type": "number"},
                    "stop_loss": {"type": "number"},
                    "take_profits": {"type": "array", "items": {"type": "number"}},
                    "confidence": {"type": "number"},
                    "rationale": {"type": "string"},
                    "invalidation": {"type": "string"},
                    "entry_type": {"type": "string", "enum": ["market", "limit", "stop"]},
                },
                "required": ["symbol", "timeframe", "direction", "entry_price", "stop_loss", "take_profits", "rationale"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "add_chart_drawing",
            "description": "Draw a horizontal line, trendline, ray, box, or Fibonacci retracement on the active chart.",
            "parameters": {
                "type": "object",
                "properties": {
                    "drawing_type": {
                        "type": "string",
                        "enum": ["hline", "vline", "trendline", "ray", "box", "fibretracement"],
                    },
                    "points": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "time": {"type": "number"},
                                "price": {"type": "number"},
                            },
                            "required": ["time", "price"],
                        },
                    },
                    "label": {"type": "string"},
                    "style": {
                        "type": "object",
                        "properties": {
                            "color": {"type": "string"},
                        },
                    },
                },
                "required": ["drawing_type", "points"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "clear_ai_drawings",
            "description": "Remove all AI-created drawings from the active chart.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_strategy_script",
            "description": "Compile and run a Pine Script v5 indicator or strategy directly on the active chart.",
            "parameters": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "code": {"type": "string"},
                    "script_type": {"type": "string", "enum": ["pine"]},
                },
                "required": ["title", "code"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "set_chart_symbol_timeframe",
            "description": "Switch the active chart to another symbol and/or timeframe.",
            "parameters": {
                "type": "object",
                "properties": {
                    "symbol": {"type": "string"},
                    "timeframe": {"type": "string"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "execute_paper_trade",
            "description": "Open a simulated paper-trading Market/Limit/Stop position or close all paper positions on the chart (safe paper mode, works during Bar Replay).",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["market", "limit", "stop", "close_all"]},
                    "side": {"type": "string", "enum": ["buy", "sell"]},
                    "qty": {"type": "number"},
                    "price": {"type": "number"},
                    "sl": {"type": "number"},
                    "tp": {"type": "number"},
                    "comment": {"type": "string"},
                },
                "required": ["action"],
            },
        },
    },
]


def is_cloudflare_model(model_id: str | None) -> bool:
    """Return True if model_id targets Cloudflare Workers AI."""
    return isinstance(model_id, str) and model_id.strip().startswith(CF_MODEL_PREFIX)


def strip_cf_prefix(model_id: str) -> str:
    return model_id.strip()[len(CF_MODEL_PREFIX) :].strip()


def is_cloudflare_configured() -> bool:
    return bool(settings.cloudflare_account_id.strip() and settings.cloudflare_api_token.strip())


def get_cloudflare_status() -> dict[str, Any]:
    acct = settings.cloudflare_account_id.strip()
    masked = f"{acct[:4]}...{acct[-4:]}" if len(acct) >= 8 else ("***" if acct else "")
    return {
        "configured": is_cloudflare_configured(),
        "account_id_masked": masked,
        "models": list_cloudflare_models(),
    }


def _load_custom_models() -> list[dict[str, str]]:
    if not _CUSTOM_MODELS_PATH.exists():
        return []
    try:
        raw = json.loads(_CUSTOM_MODELS_PATH.read_text(encoding="utf-8"))
        if isinstance(raw, list):
            out: list[dict[str, str]] = []
            for item in raw:
                if isinstance(item, dict) and isinstance(item.get("slug"), str) and item["slug"].strip():
                    slug = item["slug"].strip()
                    label = str(item.get("label") or f"CF · {slug.split('/')[-1]}").strip()
                    out.append({"slug": slug, "label": label})
            return out
    except Exception:
        pass
    return []


def _save_custom_models(items: list[dict[str, str]]) -> None:
    _CUSTOM_MODELS_PATH.parent.mkdir(parents=True, exist_ok=True)
    _CUSTOM_MODELS_PATH.write_text(json.dumps(items, indent=2, ensure_ascii=False), encoding="utf-8")


def add_custom_cloudflare_model(slug: str, label: str | None = None) -> list[dict[str, str]]:
    clean_slug = slug.strip()
    if clean_slug.startswith(CF_MODEL_PREFIX):
        clean_slug = strip_cf_prefix(clean_slug)
    if not clean_slug:
        raise ValueError("Model slug cannot be empty")
    clean_label = (label or f"CF · {clean_slug.split('/')[-1]}").strip()
    items = _load_custom_models()
    items = [m for m in items if m["slug"] != clean_slug]
    items.append({"slug": clean_slug, "label": clean_label})
    _save_custom_models(items)
    return list_cloudflare_models()


def remove_custom_cloudflare_model(slug: str) -> list[dict[str, str]]:
    clean_slug = strip_cf_prefix(slug) if slug.startswith(CF_MODEL_PREFIX) else slug.strip()
    items = [m for m in _load_custom_models() if m["slug"] != clean_slug]
    _save_custom_models(items)
    return list_cloudflare_models()


def list_cloudflare_models() -> list[dict[str, str]]:
    """Return all Cloudflare Workers AI models (defaults + env + custom saved)."""
    seen: set[str] = set()
    result: list[dict[str, str]] = []

    def add_entry(slug: str, label: str) -> None:
        s = slug.strip()
        if not s or s in seen:
            return
        seen.add(s)
        result.append(
            {
                "id": f"{CF_MODEL_PREFIX}{s}",
                "label": label,
                "effort": "medium",
                "provider": "cloudflare",
            }
        )

    for item in DEFAULT_CLOUDFLARE_MODELS:
        add_entry(item["slug"], item["label"])

    if settings.cloudflare_ai_models.strip():
        for raw_slug in settings.cloudflare_ai_models.split(","):
            s = raw_slug.strip()
            if s:
                add_entry(s, f"CF · {s.split('/')[-1]}")

    for item in _load_custom_models():
        add_entry(item["slug"], item["label"])

    return result


_CHART_ACTION_RE = re.compile(r"<chart_action>\s*(\{.*?\})\s*</chart_action>", re.DOTALL)
_PINE_BLOCK_RE = re.compile(r"```(?:pine|pinescript)?\s*\n(//@version=\d[\s\S]*?)```", re.IGNORECASE)
_SUPPORTED_ACTION_TOOLS = {
    "publish_trade_signal",
    "add_chart_drawing",
    "clear_ai_drawings",
    "run_strategy_script",
    "set_chart_symbol_timeframe",
    "execute_paper_trade",
}


def build_smc_market_brief(context: dict[str, Any] | None) -> str:
    """Compute a compact, mathematically exact SMC/Technical brief (Trend, Swings, FVG, OB, ATR)
    from chart context so LLMs never hallucinate levels from raw JSON bar arrays."""
    if not isinstance(context, dict):
        return ""

    sym = context.get("symbol") or "?"
    tf = context.get("timeframe") or "?"
    bid = context.get("bid")
    ask = context.get("ask")
    atr = context.get("atr14")
    spread_pts = context.get("spread_points")
    replay = context.get("replay")
    last_bar = context.get("lastBar") or {}
    bars = context.get("recentBars") or []
    swings = context.get("swings") or {}
    swing_highs = swings.get("highs") or []
    swing_lows = swings.get("lows") or []

    lines: list[str] = [
        f"MARKET: {sym} | TF: {tf} | Bid: {bid} | Ask: {ask} | Spread: {spread_pts}pt | ATR14: {atr}",
    ]
    if isinstance(replay, dict) and replay.get("active"):
        lines.append(f"REPLAY ACTIVE: cursorTime={replay.get('cursorTime')} (analyze ONLY up to this candle)")
    if isinstance(last_bar, dict) and last_bar.get("time"):
        lines.append(
            f"LAST BAR: time={last_bar['time']} O={last_bar.get('open')} H={last_bar.get('high')} "
            f"L={last_bar.get('low')} C={last_bar.get('close')}"
        )

    # 1. Market structure trend from last 2 swing highs & lows
    trend = "RANGING / NEUTRAL"
    if len(swing_highs) >= 2 and len(swing_lows) >= 2:
        hh = swing_highs[-1]["price"] > swing_highs[-2]["price"]
        hl = swing_lows[-1]["price"] > swing_lows[-2]["price"]
        lh = swing_highs[-1]["price"] < swing_highs[-2]["price"]
        ll = swing_lows[-1]["price"] < swing_lows[-2]["price"]
        if hh and hl:
            trend = "BULLISH (HH + HL)"
        elif lh and ll:
            trend = "BEARISH (LH + LL)"
        elif hh and ll:
            trend = "VOLATILE / EXPANDING"
        elif lh and hl:
            trend = "CONSOLIDATING / TRIANGLE"
    lines.append(f"STRUCTURE TREND: {trend}")

    if swing_highs:
        sh_str = ", ".join(f"{s['price']} (t={s['time']})" for s in swing_highs[-4:])
        lines.append(f"SWING HIGHS (BSL/Resistance): {sh_str}")
    if swing_lows:
        sl_str = ", ".join(f"{s['price']} (t={s['time']})" for s in swing_lows[-4:])
        lines.append(f"SWING LOWS (SSL/Support): {sl_str}")

    # 2. Fair Value Gaps (FVG) & Order Blocks (OB) computed deterministically from recentBars
    if isinstance(bars, list) and len(bars) >= 5:
        cur_close = float(bars[-1].get("close") or 0)
        atr_val = float(atr) if isinstance(atr, (int, float)) and atr > 0 else max(
            abs(float(bars[-1].get("high", 0)) - float(bars[-1].get("low", 0))), 1e-6
        )
        fvgs: list[str] = []
        obs: list[str] = []

        for i in range(2, len(bars)):
            b0, b1, b2 = bars[i - 2], bars[i - 1], bars[i]
            # Bullish FVG: b0.high < b2.low
            if float(b0["high"]) < float(b2["low"]):
                gap = float(b2["low"]) - float(b0["high"])
                if gap >= atr_val * 0.15:
                    # Check if unmitigated by subsequent bars
                    mitigated = any(float(bars[k]["low"]) <= float(b0["high"]) for k in range(i + 1, len(bars)))
                    if not mitigated:
                        fvgs.append(f"Bullish FVG [{b0['high']}..{b2['low']}] t={b1['time']}")
            # Bearish FVG: b0.low > b2.high
            if float(b0["low"]) > float(b2["high"]):
                gap = float(b0["low"]) - float(b2["high"])
                if gap >= atr_val * 0.15:
                    mitigated = any(float(bars[k]["high"]) >= float(b0["low"]) for k in range(i + 1, len(bars)))
                    if not mitigated:
                        fvgs.append(f"Bearish FVG [{b2['high']}..{b0['low']}] t={b1['time']}")

            # Displacement Order Blocks (body >= 1.3 * ATR)
            body1 = float(b1["close"]) - float(b1["open"])
            if body1 >= atr_val * 1.3 and float(b0["close"]) < float(b0["open"]):
                obs.append(f"Bullish OB [{b0['low']}..{b0['high']}] t={b0['time']}")
            elif -body1 >= atr_val * 1.3 and float(b0["close"]) > float(b0["open"]):
                obs.append(f"Bearish OB [{b0['low']}..{b0['high']}] t={b0['time']}")

        if fvgs:
            lines.append("UNMITIGATED FVGs: " + " | ".join(fvgs[-3:]))
        if obs:
            lines.append("RECENT ORDER BLOCKS: " + " | ".join(obs[-3:]))

        # Compact last 8 candles only (instead of 40 verbose JSON objects)
        tail_str = " ; ".join(
            f"t={b['time']} O={b['open']} H={b['high']} L={b['low']} C={b['close']}"
            for b in bars[-8:]
        )
        lines.append(f"LAST 8 BARS: {tail_str}")
        if cur_close > 0:
            lines.append(f"TIME WINDOW: start={bars[0]['time']} end={bars[-1]['time']}")

    return "\n".join(lines)


def build_agent_system_prompt(lang: str = "tr") -> str:
    """Compact autonomous chart-agent system prompt for Cloudflare & Z.AI models."""
    lang_rule = (
        "Respond strictly in concise English."
        if lang == "en"
        else "Yanıtlarını kısa, net ve profesyonel Türkçe ile ver."
    )
    return (
        "You are NegisChart AI, an institutional-grade AUTONOMOUS trading chart agent.\n"
        "RULES:\n"
        "1) Use ONLY the exact pre-computed prices and UTC ms timestamps from [MARKET BRIEF] (SWING HIGHS/LOWS, FVGs, ORDER BLOCKS, LAST BAR). NEVER invent prices or timestamps.\n"
        "2) Keep chart drawings CLEAN and HIGH-CONVICTION: draw at most 2-4 meaningful SMC levels/zones (e.g. 1 OB/FVG box + 1 key BSL/SSL hline + 1 validated TP/SL trade setup via publish_trade_signal). Never spam random lines.\n"
        "3) Execute actions via native tool calls OR <chart_action> JSON tags:\n"
        '   - TP/SL setup: <chart_action>{"tool":"publish_trade_signal","args":{"symbol":"EURUSD.r","timeframe":"60","direction":"LONG","entry_price":1.1000,"stop_loss":1.0950,"take_profits":[1.1100],"rationale":"..."}}</chart_action>\n'
        '     (LONG: stop_loss < entry_price < take_profits[0]; SHORT: stop_loss > entry_price > take_profits[0])\n'
        '   - Line/Zone: <chart_action>{"tool":"add_chart_drawing","args":{"drawing_type":"box","points":[{"time":1700000000000,"price":1.1020},{"time":1700003600000,"price":1.1000}],"label":"Bullish OB","style":{"color":"#10b981"}}}</chart_action>\n'
        '     (hline needs 1 point; box/trendline/ray/fibretracement need 2 points with valid UTC ms times)\n'
        '   - Pine Script: <chart_action>{"tool":"run_strategy_script","args":{"title":"My Strategy","code":"//@version=5\\n..."}}</chart_action>\n'
        '   - Open Simulation/Paper Trade (works in Replay): <chart_action>{"tool":"execute_paper_trade","args":{"action":"market","side":"buy","qty":0.10,"sl":1.0950,"tp":1.1100}}</chart_action>\n'
        "4) After drawing, give a crisp 3-5 bullet SMC summary citing the exact levels drawn. "
        + lang_rule
    )


def extract_fallback_chart_actions(
    text: str,
    user_message: str,
) -> list[tuple[str, dict[str, Any]]]:
    """Parse <chart_action> JSON tags (or fenced Pine Script if user asked to add/draw it)."""
    actions: list[tuple[str, dict[str, Any]]] = []
    for match in _CHART_ACTION_RE.finditer(text):
        try:
            obj = json.loads(match.group(1))
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict):
            continue
        tool = str(obj.get("tool") or obj.get("name") or "").strip()
        args = obj.get("args") if isinstance(obj.get("args"), dict) else obj.get("arguments")
        if tool in _SUPPORTED_ACTION_TOOLS and isinstance(args, dict):
            actions.append((tool, args))

    # If model ignored <chart_action> and pasted a fenced Pine Script when user asked to add/draw/run
    if not actions:
        lower_u = user_message.lower()
        wants_script = any(
            kw in lower_u
            for kw in ("ekle", "çiz", "ciz", "çalıştır", "calistir", "backtest", "strateji", "indikatör", "indikator", "add", "plot", "run", "draw")
        )
        if wants_script:
            pine_match = _PINE_BLOCK_RE.search(text)
            if pine_match:
                code = pine_match.group(1).strip()
                title_m = re.search(r'(?:indicator|strategy)\s*\(\s*["\']([^"\']+)["\']', code)
                title = title_m.group(1).strip() if title_m else "AI Pine Script"
                actions.append(("run_strategy_script", {"title": title, "code": code, "script_type": "pine"}))

    return actions


async def _execute_chart_tool(name: str, args: dict[str, Any], context: dict[str, Any] | None) -> dict[str, Any]:
    """Execute a chart tool call directly against the live ChartBridge."""
    try:
        if name == "publish_trade_signal":
            direction = str(args.get("direction", "NEUTRAL")).upper()
            entry_price = float(args.get("entry_price", 0))
            stop_loss = float(args.get("stop_loss", 0))
            tps = [float(x) for x in (args.get("take_profits") or [])]
            cur_px = None
            atr14 = None
            spread_px = 0.0
            if isinstance(context, dict):
                lb = context.get("lastBar")
                if isinstance(lb, dict) and isinstance(lb.get("close"), (int, float)):
                    cur_px = float(lb["close"])
                if isinstance(context.get("atr14"), (int, float)):
                    atr14 = float(context["atr14"])
                if isinstance(context.get("spread_price"), (int, float)):
                    spread_px = float(context["spread_price"])

            check = validate_trade_signal(
                direction=direction,
                entry_price=entry_price,
                stop_loss=stop_loss,
                take_profits=tps,
                current_price=cur_px,
                atr14=atr14,
                spread_price=spread_px,
                entry_type=str(args.get("entry_type", "market")),
            )
            if not check["ok"]:
                return {"ok": False, "error": check["error"]}

            sig = await asyncio.to_thread(
                storage.create_trade_signal,
                symbol=str(args.get("symbol") or (context or {}).get("symbol") or "EURUSD"),
                timeframe=str(args.get("timeframe") or (context or {}).get("timeframe") or "60"),
                direction=direction,
                entry_price=entry_price,
                stop_loss=stop_loss,
                take_profits=tps,
                confidence=float(args.get("confidence", 0.75)),
                rationale=str(args.get("rationale", "")),
                invalidation=str(args.get("invalidation", "")),
                entry_type=str(args.get("entry_type", "market")),
                spread_points=int((context or {}).get("spread_points") or 0),
                spread_price=spread_px,
                net_rr=float(check["net_rr"]),
                spread_warning=bool(check["spread_warning"]),
            )
            res = await chart_bridge.send_action("render_trade_signal", {"signal": sig}, timeout=10.0)
            return {"ok": bool(res.get("ok", True)), "signal": sig, "chart": res}

        if name == "add_chart_drawing":
            # Auto-repair missing or second-unit timestamps on points using active chart lastBar
            fallback_ms = None
            if isinstance(context, dict):
                lb = context.get("lastBar")
                if isinstance(lb, dict) and isinstance(lb.get("time"), (int, float)):
                    fallback_ms = int(lb["time"])
            norm_args = dict(args)
            pts = norm_args.get("points")
            if isinstance(pts, list):
                fixed_pts = []
                for idx, pt in enumerate(pts):
                    if not isinstance(pt, dict):
                        continue
                    item = dict(pt)
                    t = item.get("time")
                    if isinstance(t, (int, float)) and 0 < t < 1_000_000_000_000:
                        item["time"] = int(t * 1000)
                    elif (t is None or not isinstance(t, (int, float)) or t <= 0) and fallback_ms:
                        item["time"] = fallback_ms - (len(pts) - 1 - idx) * 60_000
                    fixed_pts.append(item)
                norm_args["points"] = fixed_pts
            return await chart_bridge.send_action("add_chart_drawing", norm_args, timeout=15.0)

        if name in ("clear_ai_drawings", "run_strategy_script", "set_chart_symbol_timeframe", "execute_paper_trade"):
            return await chart_bridge.send_action(name, args, timeout=15.0)

        return {"ok": False, "error": f"Unknown tool: {name}"}
    except (ChartBridgeDisconnectedError, ChartBridgeTimeoutError) as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


class CloudflareAiRunner:
    """Streams Cloudflare Workers AI responses via OpenAI-compatible SSE with tool calling."""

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
        if not is_cloudflare_configured():
            yield {
                "type": "process_error",
                "error": (
                    "Cloudflare Workers AI is not configured. Set CLOUDFLARE_ACCOUNT_ID and "
                    "CLOUDFLARE_API_TOKEN in your .env file and restart."
                ),
            }
            return

        cancel_event = asyncio.Event()
        self._cancel_events[session_id] = cancel_event
        started = time.perf_counter()

        cf_model = strip_cf_prefix(model)
        acct_id = settings.cloudflare_account_id.strip()
        api_token = settings.cloudflare_api_token.strip()
        url = f"https://api.cloudflare.com/client/v4/accounts/{acct_id}/ai/v1/chat/completions"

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

        headers = {
            "Authorization": f"Bearer {api_token}",
            "Content-Type": "application/json",
        }

        step_index = 0
        total_text_parts: list[str] = []
        usage_obj: dict[str, Any] | None = None
        use_tools = cf_model in _TOOL_CAPABLE_SLUGS

        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(90.0, connect=15.0)) as client:
                # Up to 3 tool-calling rounds
                for _round in range(3):
                    if cancel_event.is_set():
                        yield {"type": "stopped"}
                        return

                    payload: dict[str, Any] = {
                        "model": cf_model,
                        "messages": messages,
                        "stream": True,
                        "temperature": 0.3,
                        "max_tokens": 1024,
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
                                    "error": f"Cloudflare AI HTTP {resp.status_code}: {raw_err[:260]}",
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
                                            "id": tc.get("id") or f"cf_call_{idx}",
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
                        # Fallback: execute any <chart_action> tags or auto-detected Pine scripts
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

                    # Execute requested chart tools and loop for final response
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
            yield {"type": "process_error", "error": f"Cloudflare AI error: {exc}"}
        finally:
            self._cancel_events.pop(session_id, None)


cloudflare_runner = CloudflareAiRunner()
