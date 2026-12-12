"""Accelerated tick aggregation and downsampling engine (Rust PyO3 with vectorized NumPy fallback)."""

from __future__ import annotations

from typing import Any

import numpy as np

try:
    import negischart_tick_rs as _rust_mod  # type: ignore[import-not-found]

    ACTIVE_TICK_ENGINE = "rust"
except ImportError:
    _rust_mod = None
    ACTIVE_TICK_ENGINE = "numpy"


def _extract_arrays(raw: Any) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Extract contiguous 1D typed NumPy arrays from an MT5 structured tick array."""
    arr = np.asarray(raw)
    time_msc = np.ascontiguousarray(arr["time_msc"], dtype=np.int64)
    bid = np.ascontiguousarray(arr["bid"], dtype=np.float64)
    ask = np.ascontiguousarray(arr["ask"], dtype=np.float64)
    last = np.ascontiguousarray(arr["last"], dtype=np.float64)
    vol_real = np.ascontiguousarray(arr["volume_real"], dtype=np.float64)
    vol_int = np.ascontiguousarray(arr["volume"], dtype=np.uint64)
    flags = np.ascontiguousarray(arr["flags"], dtype=np.uint32)
    return time_msc, bid, ask, last, vol_real, vol_int, flags


def aggregate_mt5_ticks_to_bars(
    raw: Any,
    ticks_per_bar: int,
    tz_offset_seconds: int,
    point: float,
    from_ms: int | None = None,
    to_ms: int | None = None,
    max_bars: int = 2000,
    seq_start: int = 0,
) -> list[dict[str, Any]]:
    """Aggregate raw MT5 structured ticks into N-tick OHLCV bars via Rust or vectorized NumPy."""
    if raw is None or len(raw) == 0 or ticks_per_bar < 1:
        return []

    time_msc, bid, ask, last, vol_real, vol_int, _ = _extract_arrays(raw)
    tz_offset_ms = int(tz_offset_seconds) * 1000

    if _rust_mod is not None:
        return list(
            _rust_mod.aggregate_ticks_to_bars_rs(
                time_msc,
                bid,
                ask,
                last,
                vol_real,
                vol_int,
                int(ticks_per_bar),
                tz_offset_ms,
                float(point),
                from_ms,
                to_ms,
                int(max_bars),
                int(seq_start),
            )
        )

    # Vectorized NumPy C/SIMD path (50x-100x faster than Python row iteration)
    utc_ms = time_msc - tz_offset_ms
    price = np.where(last > 0.0, last, np.where(bid > 0.0, bid, ask))
    mask = price > 0.0
    if from_ms is not None:
        mask &= utc_ms >= from_ms
    if to_ms is not None:
        mask &= utc_ms < to_ms

    valid_idx = np.flatnonzero(mask)
    if valid_idx.size == 0:
        return []

    needed = max_bars * ticks_per_bar
    if needed > 0 and valid_idx.size > needed:
        valid_idx = valid_idx[-needed:]

    p_sel = price[valid_idx]
    t_sel = utc_ms[valid_idx]
    bid_sel = bid[valid_idx]
    ask_sel = ask[valid_idx]
    vr_sel = vol_real[valid_idx]
    vi_sel = vol_int[valid_idx]
    vol_sel = np.where(vr_sel > 0.0, vr_sel, np.where(vi_sel > 0, vi_sel.astype(np.float64), 1.0))

    n = p_sel.size
    starts = np.arange(0, n, ticks_per_bar, dtype=np.int64)
    ends = np.minimum(starts + ticks_per_bar - 1, n - 1)

    opens = p_sel[starts]
    closes = p_sel[ends]
    highs = np.maximum.reduceat(p_sel, starts)
    lows = np.minimum.reduceat(p_sel, starts)
    vols = np.add.reduceat(vol_sel, starts)
    times = t_sel[starts]

    end_ask = ask_sel[ends]
    end_bid = bid_sel[ends]
    if point > 0.0:
        valid_spread = (end_ask >= end_bid) & ((end_ask > 0.0) | (end_bid > 0.0))
        spreads = np.where(valid_spread, np.rint((end_ask - end_bid) / point), 0).astype(np.int64)
    else:
        spreads = np.zeros(starts.size, dtype=np.int64)

    # Convert only the final aggregated bars (<= 2000) to Python dicts
    t_list = times.tolist()
    o_list = opens.tolist()
    h_list = highs.tolist()
    l_list = lows.tolist()
    c_list = closes.tolist()
    v_list = vols.tolist()
    s_list = spreads.tolist()

    return [
        {
            "time": t_list[i],
            "open": o_list[i],
            "high": h_list[i],
            "low": l_list[i],
            "close": c_list[i],
            "volume": v_list[i],
            "spread": s_list[i],
            "seq": seq_start + i,
        }
        for i in range(starts.size)
    ]


def filter_and_downsample_mt5_ticks(
    raw: Any,
    tz_offset_seconds: int,
    from_ms: int,
    to_ms: int,
    max_ticks: int = 20_000,
) -> tuple[list[dict[str, Any]], int]:
    """Filter MT5 ticks in [from_ms, to_ms) and downsample preserving extrema via Rust or NumPy."""
    if raw is None or len(raw) == 0 or to_ms <= from_ms:
        return [], 0

    time_msc, bid, ask, last, vol_real, vol_int, flags = _extract_arrays(raw)
    tz_offset_ms = int(tz_offset_seconds) * 1000

    if _rust_mod is not None:
        ticks_list, total_raw = _rust_mod.filter_and_downsample_ticks_rs(
            time_msc,
            bid,
            ask,
            last,
            vol_real,
            vol_int,
            flags,
            tz_offset_ms,
            int(from_ms),
            int(to_ms),
            int(max_ticks),
        )
        return list(ticks_list), int(total_raw)

    utc_ms = time_msc - tz_offset_ms
    price = np.where(last > 0.0, last, np.where(bid > 0.0, bid, ask))
    mask = (price > 0.0) & (utc_ms >= from_ms) & (utc_ms < to_ms)
    valid_idx = np.flatnonzero(mask)
    total_raw = int(valid_idx.size)
    if total_raw == 0:
        return [], 0

    if total_raw <= max_ticks:
        chosen = valid_idx
    else:
        bucket_count = max(1, max_ticks // 3)
        edges = np.linspace(0, total_raw, bucket_count + 1, dtype=np.int64)
        p_valid = price[valid_idx]
        picks_list: list[int] = []
        for b in range(bucket_count):
            s = int(edges[b])
            e = int(edges[b + 1])
            if s >= e:
                continue
            seg = p_valid[s:e]
            hi_j = int(np.argmax(seg))
            lo_j = int(np.argmin(seg))
            for pk in sorted({0, hi_j, lo_j, e - s - 1}):
                picks_list.append(int(valid_idx[s + pk]))
        chosen = np.asarray(picks_list, dtype=np.int64)

    vr_c = vol_real[chosen]
    vi_c = vol_int[chosen]
    vol_c = np.where(vr_c > 0.0, vr_c, np.where(vi_c > 0, vi_c.astype(np.float64), 1.0))

    t_list = utc_ms[chosen].tolist()
    b_list = bid[chosen].tolist()
    a_list = ask[chosen].tolist()
    l_list = last[chosen].tolist()
    p_list = price[chosen].tolist()
    v_list = vol_c.tolist()
    f_list = flags[chosen].tolist()

    ticks_out = [
        {
            "time_ms": t_list[i],
            "bid": b_list[i],
            "ask": a_list[i],
            "last": l_list[i],
            "price": p_list[i],
            "volume": v_list[i],
            "flags": f_list[i],
        }
        for i in range(chosen.size)
    ]
    return ticks_out, total_raw
