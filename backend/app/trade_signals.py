"""Trade signal mathematical & spread guardrails plus local paper-trade evaluation."""

from __future__ import annotations

import math
import time
from typing import Any


def compute_atr14_from_bars(bars: list[dict[str, Any]]) -> float | None:
    """Compute Wilder ATR(14) from ascending OHLCV bar dicts."""
    if len(bars) < 2:
        return None
    true_ranges: list[float] = []
    for i in range(1, len(bars)):
        curr = bars[i]
        prev_close = float(bars[i - 1]["close"])
        high = float(curr["high"])
        low = float(curr["low"])
        tr = max(high - low, abs(high - prev_close), abs(low - prev_close))
        if math.isfinite(tr):
            true_ranges.append(tr)
    if not true_ranges:
        return None
    period = min(14, len(true_ranges))
    atr = sum(true_ranges[:period]) / period
    for tr in true_ranges[period:]:
        atr = (atr * (period - 1) + tr) / period
    return float(atr)


def validate_trade_signal(
    *,
    direction: str,
    entry_price: float,
    stop_loss: float,
    take_profits: list[float],
    current_price: float | None = None,
    atr14: float | None = None,
    spread_price: float = 0.0,
    entry_type: str = "market",
) -> dict[str, Any]:
    """Validate direction geometry, ATR(14) proximity, and spread-adjusted Net R:R."""
    norm_dir = direction.strip().upper()
    if norm_dir not in ("LONG", "SHORT", "NEUTRAL"):
        return {
            "ok": False,
            "error": f"Invalid direction '{direction}'. Must be 'LONG', 'SHORT', or 'NEUTRAL'.",
        }

    norm_entry_type = entry_type.strip().lower() if entry_type else "market"
    if norm_entry_type not in ("market", "limit", "stop"):
        return {
            "ok": False,
            "error": f"Invalid entry_type '{entry_type}'. Must be 'market', 'limit', or 'stop'.",
        }

    if norm_dir == "NEUTRAL":
        return {
            "ok": True,
            "direction": "NEUTRAL",
            "entry_type": norm_entry_type,
            "net_rr": 0.0,
            "spread_warning": False,
            "risk": 0.0,
            "reward": 0.0,
        }

    if not take_profits:
        return {
            "ok": False,
            "error": "take_profits must contain at least one target price (TP1) for LONG/SHORT signals.",
        }

    nums = [entry_price, stop_loss, *take_profits]
    if any(not isinstance(v, (int, float)) or not math.isfinite(v) or v <= 0 for v in nums):
        return {
            "ok": False,
            "error": "All prices (entry_price, stop_loss, take_profits) must be finite positive numbers.",
        }

    tp1 = float(take_profits[0])
    if norm_dir == "LONG":
        if not (stop_loss < entry_price < tp1):
            return {
                "ok": False,
                "error": (
                    f"LONG signal violates stop_loss < entry_price < take_profits[0]: "
                    f"SL={stop_loss}, Entry={entry_price}, TP1={tp1}."
                ),
            }
        for i in range(1, len(take_profits)):
            if take_profits[i] <= take_profits[i - 1]:
                return {
                    "ok": False,
                    "error": f"LONG take_profits must be strictly ascending: {take_profits}.",
                }
    else:  # SHORT
        if not (stop_loss > entry_price > tp1):
            return {
                "ok": False,
                "error": (
                    f"SHORT signal violates stop_loss > entry_price > take_profits[0]: "
                    f"SL={stop_loss}, Entry={entry_price}, TP1={tp1}."
                ),
            }
        for i in range(1, len(take_profits)):
            if take_profits[i] >= take_profits[i - 1]:
                return {
                    "ok": False,
                    "error": f"SHORT take_profits must be strictly descending: {take_profits}.",
                }

    if (
        current_price is not None
        and atr14 is not None
        and math.isfinite(current_price)
        and math.isfinite(atr14)
        and atr14 > 0
    ):
        max_dist = 15.0 * atr14
        dist = abs(entry_price - current_price)
        if dist > max_dist:
            return {
                "ok": False,
                "error": (
                    f"entry_price ({entry_price}) is {dist:.6f} away from current price "
                    f"({current_price}), exceeding 15 * ATR(14) ({max_dist:.6f})."
                ),
            }

    risk = abs(entry_price - stop_loss)
    reward = abs(tp1 - entry_price)
    eff_spread = max(0.0, float(spread_price or 0.0))
    net_reward = max(0.0, reward - eff_spread)
    net_rr = round(net_reward / risk, 3) if risk > 0 else 0.0
    spread_warning = bool(risk > 0 and eff_spread >= risk * 0.35)

    return {
        "ok": True,
        "direction": norm_dir,
        "entry_type": norm_entry_type,
        "net_rr": net_rr,
        "spread_warning": spread_warning,
        "risk": risk,
        "reward": reward,
    }


def evaluate_signal_tick(
    signal: dict[str, Any],
    bid: float,
    ask: float,
    now_ms: int | None = None,
) -> tuple[str, float | None]:
    """Evaluate local paper-trade state transitions from live bid/ask ticks (no broker orders)."""
    status = str(signal.get("status") or "PENDING").upper()
    direction = str(signal.get("direction") or "").upper()
    if direction not in ("LONG", "SHORT"):
        return status, None
    if status in ("TP1", "TP2", "TP3", "SL", "EXPIRED", "CANCELLED"):
        return status, None

    ts = now_ms if now_ms is not None else int(time.time() * 1000)
    valid_until = signal.get("valid_until_ms")
    if status == "PENDING" and isinstance(valid_until, (int, float)) and ts > valid_until:
        return "EXPIRED", None

    entry_price = float(signal["entry_price"])
    stop_loss = float(signal["stop_loss"])
    take_profits = [float(x) for x in (signal.get("take_profits") or [])]
    entry_type = str(signal.get("entry_type") or "market").lower()

    if status == "PENDING":
        if entry_type == "market":
            return "ACTIVE", (ask if direction == "LONG" else bid)
        if direction == "LONG":
            triggered = ask <= entry_price if entry_type == "limit" else ask >= entry_price
            if triggered:
                return "ACTIVE", ask
        else:
            triggered = bid >= entry_price if entry_type == "limit" else bid <= entry_price
            if triggered:
                return "ACTIVE", bid
        return "PENDING", None

    # ACTIVE evaluation using conservative execution side:
    # LONG exits at bid; SHORT exits at ask.
    if direction == "LONG":
        if bid <= stop_loss:
            return "SL", bid
        for idx in range(len(take_profits) - 1, -1, -1):
            if bid >= take_profits[idx]:
                return f"TP{idx + 1}", bid
    else:
        if ask >= stop_loss:
            return "SL", ask
        for idx in range(len(take_profits) - 1, -1, -1):
            if ask <= take_profits[idx]:
                return f"TP{idx + 1}", ask

    return "ACTIVE", None
