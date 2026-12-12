"""Thread-safe MetaTrader 5 client wrapper with lock, reconnect, and UTC conversion."""

from __future__ import annotations

import re
import threading
import time
from datetime import datetime, timezone
from typing import Any

import MetaTrader5 as mt5

from .config import settings
from .tick_accel import (
    ACTIVE_TICK_ENGINE,
    aggregate_mt5_ticks_to_bars,
    filter_and_downsample_mt5_ticks,
)


class MT5Error(Exception):
    """Base error raised by MT5Client."""


class MT5ConnectionError(MT5Error):
    """Raised when the local MetaTrader 5 terminal cannot be initialized or reached."""


class MT5SymbolNotFoundError(MT5Error):
    """Raised when a requested symbol does not exist or cannot be selected."""


class MT5InvalidTimeframeError(MT5Error):
    """Raised when an unsupported timeframe string is supplied."""


TIMEFRAME_MAP: dict[str, int] = {
    # Vela canonical & minute aliases ('1m' = 1 minute, '1M' = 1 month)
    "1": mt5.TIMEFRAME_M1,
    "1m": mt5.TIMEFRAME_M1,
    "M1": mt5.TIMEFRAME_M1,
    "2": mt5.TIMEFRAME_M2,
    "2m": mt5.TIMEFRAME_M2,
    "M2": mt5.TIMEFRAME_M2,
    "3": mt5.TIMEFRAME_M3,
    "3m": mt5.TIMEFRAME_M3,
    "M3": mt5.TIMEFRAME_M3,
    "4": mt5.TIMEFRAME_M4,
    "4m": mt5.TIMEFRAME_M4,
    "M4": mt5.TIMEFRAME_M4,
    "5": mt5.TIMEFRAME_M5,
    "5m": mt5.TIMEFRAME_M5,
    "M5": mt5.TIMEFRAME_M5,
    "6": mt5.TIMEFRAME_M6,
    "6m": mt5.TIMEFRAME_M6,
    "M6": mt5.TIMEFRAME_M6,
    "10": mt5.TIMEFRAME_M10,
    "10m": mt5.TIMEFRAME_M10,
    "M10": mt5.TIMEFRAME_M10,
    "12": mt5.TIMEFRAME_M12,
    "12m": mt5.TIMEFRAME_M12,
    "M12": mt5.TIMEFRAME_M12,
    "15": mt5.TIMEFRAME_M15,
    "15m": mt5.TIMEFRAME_M15,
    "M15": mt5.TIMEFRAME_M15,
    "20": mt5.TIMEFRAME_M20,
    "20m": mt5.TIMEFRAME_M20,
    "M20": mt5.TIMEFRAME_M20,
    "30": mt5.TIMEFRAME_M30,
    "30m": mt5.TIMEFRAME_M30,
    "M30": mt5.TIMEFRAME_M30,
    # Hours
    "60": mt5.TIMEFRAME_H1,
    "1h": mt5.TIMEFRAME_H1,
    "1H": mt5.TIMEFRAME_H1,
    "H1": mt5.TIMEFRAME_H1,
    "120": mt5.TIMEFRAME_H2,
    "2h": mt5.TIMEFRAME_H2,
    "2H": mt5.TIMEFRAME_H2,
    "H2": mt5.TIMEFRAME_H2,
    "180": mt5.TIMEFRAME_H3,
    "3h": mt5.TIMEFRAME_H3,
    "3H": mt5.TIMEFRAME_H3,
    "H3": mt5.TIMEFRAME_H3,
    "240": mt5.TIMEFRAME_H4,
    "4h": mt5.TIMEFRAME_H4,
    "4H": mt5.TIMEFRAME_H4,
    "H4": mt5.TIMEFRAME_H4,
    "360": mt5.TIMEFRAME_H6,
    "6h": mt5.TIMEFRAME_H6,
    "6H": mt5.TIMEFRAME_H6,
    "H6": mt5.TIMEFRAME_H6,
    "480": mt5.TIMEFRAME_H8,
    "8h": mt5.TIMEFRAME_H8,
    "8H": mt5.TIMEFRAME_H8,
    "H8": mt5.TIMEFRAME_H8,
    "720": mt5.TIMEFRAME_H12,
    "12h": mt5.TIMEFRAME_H12,
    "12H": mt5.TIMEFRAME_H12,
    "H12": mt5.TIMEFRAME_H12,
    # Day / Week / Month
    "D": mt5.TIMEFRAME_D1,
    "1D": mt5.TIMEFRAME_D1,
    "1d": mt5.TIMEFRAME_D1,
    "D1": mt5.TIMEFRAME_D1,
    "W": mt5.TIMEFRAME_W1,
    "1W": mt5.TIMEFRAME_W1,
    "1w": mt5.TIMEFRAME_W1,
    "W1": mt5.TIMEFRAME_W1,
    "M": mt5.TIMEFRAME_MN1,
    "1M": mt5.TIMEFRAME_MN1,
    "MN1": mt5.TIMEFRAME_MN1,
}


_TICK_TF_RE = re.compile(r"^(\d*)\s*[tT]$")


def parse_tick_timeframe(timeframe: str) -> int | None:
    """Parse a Vela tick timeframe like '1T', '10T', '100T' into ticks-per-bar count."""
    key = timeframe.strip()
    m = _TICK_TF_RE.match(key)
    if not m:
        return None
    count = 1 if not m.group(1) else int(m.group(1))
    if count < 1 or count > 100_000:
        raise MT5InvalidTimeframeError(f"Unsupported tick timeframe: {timeframe!r}")
    return count


def is_tick_timeframe(timeframe: str) -> bool:
    """Return True if timeframe is a tick-based timeframe (e.g. '1T', '10T', '100T')."""
    try:
        return parse_tick_timeframe(timeframe) is not None
    except MT5InvalidTimeframeError:
        return False


def resolve_mt5_timeframe(timeframe: str) -> int:
    """Resolve a Vela or MT5 timeframe string to a MetaTrader5 TIMEFRAME constant."""
    key = timeframe.strip()
    if key in TIMEFRAME_MAP:
        return TIMEFRAME_MAP[key]
    upper = key.upper()
    if upper in TIMEFRAME_MAP and upper != "M" and key != "1m":
        return TIMEFRAME_MAP[upper]
    raise MT5InvalidTimeframeError(f"Unsupported timeframe: {timeframe!r}")


def _tick_price(row: Any) -> float:
    """Extract canonical trade/quote price from an MT5 tick row (last > 0 else bid else ask)."""
    last = float(row["last"])
    if last > 0.0:
        return last
    bid = float(row["bid"])
    if bid > 0.0:
        return bid
    return float(row["ask"])


def _tick_volume(row: Any) -> float:
    """Extract tick volume (volume_real > 0 else volume > 0 else 1.0)."""
    vol_real = float(row["volume_real"])
    if vol_real > 0.0:
        return vol_real
    vol = float(row["volume"])
    return vol if vol > 0.0 else 1.0


def _tick_to_dict(row: Any, tz_offset_seconds: int) -> dict[str, Any]:
    """Convert an MT5 structured numpy tick row to a UTC-ms tick dict."""
    time_msc = int(row["time_msc"])
    utc_ms = time_msc - tz_offset_seconds * 1000
    bid = float(row["bid"])
    ask = float(row["ask"])
    last = float(row["last"])
    price = last if last > 0.0 else (bid if bid > 0.0 else ask)
    return {
        "time_ms": utc_ms,
        "bid": bid,
        "ask": ask,
        "last": last,
        "price": price,
        "volume": _tick_volume(row),
        "flags": int(row["flags"]),
    }


def _aggregate_ticks_to_bars(
    ticks: list[dict[str, Any]],
    ticks_per_bar: int,
    point: float,
    seq_start: int = 0,
) -> list[dict[str, Any]]:
    """Aggregate chronological UTC-ms tick dicts into N-tick OHLCV bars with monotonic seq."""
    if not ticks or ticks_per_bar < 1:
        return []
    bars: list[dict[str, Any]] = []
    n = len(ticks)
    seq = seq_start
    for start in range(0, n, ticks_per_bar):
        chunk = ticks[start : start + ticks_per_bar]
        if not chunk:
            continue
        first = chunk[0]
        last = chunk[-1]
        o = first["price"]
        h = o
        l = o
        vol = 0.0
        for tk in chunk:
            p = tk["price"]
            if p > h:
                h = p
            if p < l:
                l = p
            vol += tk["volume"]
        c = last["price"]
        spread_pts = (
            int(round((last["ask"] - last["bid"]) / point))
            if point > 0 and last["ask"] >= last["bid"] and (last["ask"] > 0 or last["bid"] > 0)
            else 0
        )
        bars.append(
            {
                "time": first["time_ms"],
                "open": o,
                "high": h,
                "low": l,
                "close": c,
                "volume": vol,
                "spread": spread_pts,
                "seq": seq,
            }
        )
        seq += 1
    return bars


def _rate_to_ohlcv(row: Any, tz_offset_seconds: int) -> dict[str, Any]:
    """Convert an MT5 structured numpy rate row into a Vela OHLCV dict (UTC epoch ms)."""
    utc_sec = int(row["time"]) - tz_offset_seconds
    real_vol = int(row["real_volume"])
    tick_vol = int(row["tick_volume"])
    volume = float(real_vol if real_vol > 0 else tick_vol)
    return {
        "time": utc_sec * 1000,
        "open": float(row["open"]),
        "high": float(row["high"]),
        "low": float(row["low"]),
        "close": float(row["close"]),
        "volume": volume,
        "spread": int(row["spread"]),
    }


class MT5Client:
    """Thread-safe MetaTrader 5 wrapper serialized under a single lock."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._tz_offset_seconds: int | None = None

    @property
    def lock(self) -> threading.Lock:
        """Expose the single synchronization lock for verification and tests."""
        return self._lock

    def initialize(self) -> bool:
        """Initialize the MetaTrader 5 terminal connection."""
        with self._lock:
            self._tz_offset_seconds = None
            ok = bool(mt5.initialize())
            if ok:
                self._get_tz_offset_seconds_unlocked()
            return ok

    def shutdown(self) -> None:
        """Cleanly shut down the MetaTrader 5 connection."""
        with self._lock:
            self._tz_offset_seconds = None
            mt5.shutdown()

    def is_connected(self) -> bool:
        """Return True if the terminal is initialized and responsive."""
        with self._lock:
            return mt5.terminal_info() is not None

    def _ensure_connected_unlocked(self) -> None:
        if mt5.terminal_info() is not None:
            return
        if not mt5.initialize() or mt5.terminal_info() is None:
            raise MT5ConnectionError(
                f"MetaTrader 5 terminal is unavailable: {mt5.last_error()}"
            )

    def _select_symbol_unlocked(self, symbol: str) -> Any:
        clean = symbol.strip()
        if not clean:
            raise MT5SymbolNotFoundError("Symbol cannot be empty")
        selected = mt5.symbol_select(clean, True)
        info = mt5.symbol_info(clean)
        if not selected or info is None:
            raise MT5SymbolNotFoundError(
                f"Symbol {clean!r} not found or could not be selected in Market Watch"
            )
        return info

    def _get_tz_offset_seconds_unlocked(self, reference_symbol: str | None = None) -> int:
        override = settings.get_tz_offset_override_seconds()
        if override is not None:
            self._tz_offset_seconds = override
            return override

        if self._tz_offset_seconds is not None:
            return self._tz_offset_seconds

        now_utc = time.time()
        candidates: list[str] = []
        if reference_symbol:
            candidates.append(reference_symbol)

        symbols = mt5.symbols_get() or ()
        for s in symbols:
            if getattr(s, "visible", False) and s.name not in candidates:
                candidates.append(s.name)
            if len(candidates) >= 15:
                break

        for name in candidates:
            tick = mt5.symbol_info_tick(name)
            if tick is not None and getattr(tick, "time", 0) > 0:
                diff_sec = float(tick.time) - now_utc
                rounded = int(round(diff_sec / 1800.0) * 1800)
                self._tz_offset_seconds = rounded
                return rounded

        return 0

    def get_tz_offset_seconds(self) -> int:
        """Return the active broker server timezone offset from UTC in seconds."""
        with self._lock:
            self._ensure_connected_unlocked()
            return self._get_tz_offset_seconds_unlocked()

    def list_symbols(
        self,
        query: str = "",
        only_visible: bool = False,
        limit: int = 500,
    ) -> list[dict[str, Any]]:
        """List MetaTrader 5 symbols, optionally filtered by query and Market Watch visibility."""
        capped_limit = max(1, min(int(limit), 5000))
        q = query.strip().lower()

        with self._lock:
            self._ensure_connected_unlocked()
            raw_symbols = mt5.symbols_get()
            if raw_symbols is None:
                raise MT5ConnectionError(f"Failed to query MT5 symbols: {mt5.last_error()}")

            results: list[dict[str, Any]] = []
            for sym in raw_symbols:
                if only_visible and not sym.visible:
                    continue
                if q:
                    haystack = f"{sym.name} {sym.description} {sym.path}".lower()
                    if q not in haystack:
                        continue
                group = sym.path.split("\\")[0] if sym.path else ""
                results.append(
                    {
                        "ticker": sym.name,
                        "name": sym.name,
                        "description": sym.description,
                        "path": sym.path,
                        "group": group,
                        "digits": int(sym.digits),
                        "point": float(sym.point),
                        "pipsize": float(sym.point * 10 if sym.digits in (3, 5) else sym.point),
                        "visible": bool(sym.visible),
                    }
                )
                if len(results) >= capped_limit:
                    break
        return results

    def get_symbol_info(self, symbol: str) -> dict[str, Any]:
        """Return instrument specification and latest quote for a symbol."""
        with self._lock:
            self._ensure_connected_unlocked()
            info = self._select_symbol_unlocked(symbol)
            tick = mt5.symbol_info_tick(info.name)
            tz_offset = self._get_tz_offset_seconds_unlocked(info.name)

            bid = float(tick.bid) if tick is not None else float(info.bid)
            ask = float(tick.ask) if tick is not None else float(info.ask)
            digits = int(info.digits)
            point = float(info.point)
            spread_price = round(max(0.0, ask - bid), digits)
            spread_points = (
                int(round((ask - bid) / point))
                if point > 0 and ask >= bid and (ask > 0 or bid > 0)
                else int(info.spread)
            )
            tick_time_ms = (
                (int(tick.time) - tz_offset) * 1000
                if tick is not None and int(tick.time) > 0
                else None
            )
            group = info.path.split("\\")[0] if info.path else ""
            pipsize = float(info.point * 10 if info.digits in (3, 5) else info.point)

            return {
                "ticker": info.name,
                "name": info.name,
                "description": info.description,
                "path": info.path,
                "group": group,
                "digits": digits,
                "point": point,
                "pipsize": pipsize,
                "bid": bid,
                "ask": ask,
                "spread": int(info.spread),
                "spread_points": spread_points,
                "spread_price": spread_price,
                "tick_value": float(info.trade_tick_value),
                "tick_size": float(info.trade_tick_size),
                "contract_size": float(info.trade_contract_size),
                "volume_min": float(info.volume_min),
                "volume_step": float(info.volume_step),
                "visible": bool(info.visible),
                "time_ms": tick_time_ms,
                "tz_offset_seconds": tz_offset,
            }

    def _build_tick_unlocked(self, info: Any, tz_offset: int) -> dict[str, Any]:
        tick = mt5.symbol_info_tick(info.name)
        bid = float(tick.bid) if tick is not None else float(info.bid)
        ask = float(tick.ask) if tick is not None else float(info.ask)
        digits = int(info.digits)
        point = float(info.point)
        spread_price = round(max(0.0, ask - bid), digits)
        spread_points = (
            int(round((ask - bid) / point))
            if point > 0 and ask >= bid and (ask > 0 or bid > 0)
            else int(info.spread)
        )
        time_ms = (
            (int(tick.time) - tz_offset) * 1000
            if tick is not None and int(tick.time) > 0
            else int(time.time() * 1000)
        )
        return {
            "symbol": info.name,
            "bid": bid,
            "ask": ask,
            "spread_points": spread_points,
            "spread_price": spread_price,
            "digits": digits,
            "point": point,
            "time_ms": time_ms,
        }

    def get_latest_tick(self, symbol: str) -> dict[str, Any]:
        """Fetch latest bid, ask, and spread snapshot for a symbol."""
        with self._lock:
            self._ensure_connected_unlocked()
            info = self._select_symbol_unlocked(symbol)
            tz_offset = self._get_tz_offset_seconds_unlocked(info.name)
            return self._build_tick_unlocked(info, tz_offset)

    def get_ticks_range(
        self,
        symbol: str,
        from_ms: int,
        to_ms: int,
        max_ticks: int = 20_000,
    ) -> dict[str, Any]:
        """Fetch historical MT5 ticks in [from_ms, to_ms) UTC ms, preserving OHLC extrema if capped."""
        if to_ms <= from_ms:
            return {"ticks": [], "count": 0, "total_raw": 0}
        capped_max = max(1, min(int(max_ticks), 100_000))

        with self._lock:
            self._ensure_connected_unlocked()
            info = self._select_symbol_unlocked(symbol)
            tz_offset = self._get_tz_offset_seconds_unlocked(info.name)

            # Pad query by 1 second on both ends to avoid boundary truncation, then filter in UTC ms.
            dt_from = datetime.fromtimestamp(int(from_ms // 1000) - 1 + tz_offset, tz=timezone.utc)
            dt_to = datetime.fromtimestamp(int(to_ms // 1000) + 2 + tz_offset, tz=timezone.utc)
            raw = mt5.copy_ticks_range(info.name, dt_from, dt_to, mt5.COPY_TICKS_ALL)

        if raw is None or len(raw) == 0:
            return {"ticks": [], "count": 0, "total_raw": 0, "engine": ACTIVE_TICK_ENGINE}

        ticks_out, total_raw = filter_and_downsample_mt5_ticks(
            raw=raw,
            tz_offset_seconds=tz_offset,
            from_ms=from_ms,
            to_ms=to_ms,
            max_ticks=capped_max,
        )
        return {
            "ticks": ticks_out,
            "count": len(ticks_out),
            "total_raw": total_raw,
            "engine": ACTIVE_TICK_ENGINE,
        }

    def get_ticks_since(
        self,
        symbol: str,
        since_ms: int,
        max_ticks: int = 2000,
    ) -> tuple[list[dict[str, Any]], dict[str, Any], float]:
        """Fetch recent ticks at or after since_ms UTC along with latest tick snapshot and point."""
        capped = max(1, min(int(max_ticks), 10_000))
        with self._lock:
            self._ensure_connected_unlocked()
            info = self._select_symbol_unlocked(symbol)
            tz_offset = self._get_tz_offset_seconds_unlocked(info.name)
            point = float(info.point)
            dt_from = datetime.fromtimestamp(
                max(0, int(since_ms // 1000) - 1 + tz_offset), tz=timezone.utc
            )
            raw = mt5.copy_ticks_from(info.name, dt_from, capped, mt5.COPY_TICKS_ALL)
            latest_tick = self._build_tick_unlocked(info, tz_offset)

        ticks: list[dict[str, Any]] = []
        if raw is not None and len(raw) > 0:
            for row in raw:
                tk = _tick_to_dict(row, tz_offset)
                if tk["time_ms"] >= since_ms and tk["price"] > 0.0:
                    ticks.append(tk)
        return ticks, latest_tick, point

    def get_tick_bars_page(
        self,
        symbol: str,
        ticks_per_bar: int,
        limit: int = 1000,
        to_ms: int | None = None,
        from_ms: int | None = None,
    ) -> dict[str, Any]:
        """Fetch historical MT5 ticks and aggregate them into N-tick OHLCV bars."""
        capped_limit = max(1, min(int(limit), 2000))
        max_raw_ticks = 200_000
        needed_ticks = min(capped_limit * ticks_per_bar, max_raw_ticks)

        with self._lock:
            self._ensure_connected_unlocked()
            info = self._select_symbol_unlocked(symbol)
            tz_offset = self._get_tz_offset_seconds_unlocked(info.name)
            point = float(info.point)
            latest_tick = self._build_tick_unlocked(info, tz_offset)

        if to_ms is not None:
            end_utc_ms = to_ms - 1
        elif latest_tick["time_ms"] > 0:
            end_utc_ms = latest_tick["time_ms"] + 60_000
        else:
            end_utc_ms = int(time.time() * 1000)
        # Expand lookback windows until we gather enough ticks or hit 14 days
        lookback_windows_sec = (3_600, 21_600, 86_400, 3 * 86_400, 7 * 86_400, 14 * 86_400)
        best_raw: Any = None

        for span_sec in lookback_windows_sec:
            start_utc_ms = end_utc_ms - span_sec * 1000
            if from_ms is not None and start_utc_ms < from_ms:
                start_utc_ms = from_ms

            with self._lock:
                self._ensure_connected_unlocked()
                dt_from = datetime.fromtimestamp(
                    max(0, int(start_utc_ms // 1000) - 1 + tz_offset), tz=timezone.utc
                )
                dt_to = datetime.fromtimestamp(
                    max(0, int(end_utc_ms // 1000) + 2 + tz_offset), tz=timezone.utc
                )
                raw = mt5.copy_ticks_range(info.name, dt_from, dt_to, mt5.COPY_TICKS_ALL)

            if raw is not None and len(raw) > 0:
                best_raw = raw
                if len(raw) >= needed_ticks:
                    break
            if from_ms is not None and start_utc_ms <= from_ms:
                break

        if best_raw is None or len(best_raw) == 0:
            return {"bars": [], "has_more": False}

        bars = aggregate_mt5_ticks_to_bars(
            raw=best_raw,
            ticks_per_bar=ticks_per_bar,
            tz_offset_seconds=tz_offset,
            point=point,
            from_ms=from_ms,
            to_ms=to_ms,
            max_bars=capped_limit,
            seq_start=0,
        )

        return {
            "bars": bars,
            "has_more": len(bars) > 0,
        }

    def get_bars_page(
        self,
        symbol: str,
        timeframe: str,
        limit: int = 3000,
        to_ms: int | None = None,
        from_ms: int | None = None,
    ) -> dict[str, Any]:
        """Fetch historical OHLCV bars with retry-on-empty backfill and X-MT5-Has-More flag."""
        ticks_per_bar = parse_tick_timeframe(timeframe)
        if ticks_per_bar is not None:
            return self.get_tick_bars_page(
                symbol=symbol,
                ticks_per_bar=ticks_per_bar,
                limit=limit,
                to_ms=to_ms,
                from_ms=from_ms,
            )
        mt5_tf = resolve_mt5_timeframe(timeframe)
        capped_limit = max(1, min(int(limit), 5000))

        dedup: dict[int, dict[str, Any]] = {}
        max_attempts = 4 if to_ms is not None else 2

        for attempt in range(max_attempts):
            with self._lock:
                self._ensure_connected_unlocked()
                info = self._select_symbol_unlocked(symbol)
                tz_offset = self._get_tz_offset_seconds_unlocked(info.name)

                if to_ms is not None:
                    # Subtract at least 1 second before broker TZ conversion so dt_to_exclusive
                    # lands cleanly prior to `to_ms`, allowing copy_rates_from to skip weekends/holidays.
                    broker_sec = int((to_ms - 1000) // 1000) + tz_offset
                    dt_to_exclusive = datetime.fromtimestamp(broker_sec, tz=timezone.utc)
                    rates = mt5.copy_rates_from(info.name, mt5_tf, dt_to_exclusive, capped_limit)
                else:
                    rates = mt5.copy_rates_from_pos(info.name, mt5_tf, 0, capped_limit)

                dedup.clear()
                if rates is not None and len(rates) > 0:
                    for row in rates:
                        bar = _rate_to_ohlcv(row, tz_offset)
                        ts = bar["time"]
                        if to_ms is not None and ts >= to_ms:
                            continue
                        if from_ms is not None and ts < from_ms:
                            continue
                        dedup[ts] = bar

            if dedup or attempt >= max_attempts - 1:
                break
            # Broker terminal may still be downloading older bars to local disk; wait briefly and retry.
            time.sleep(0.5)

        bars = [dedup[ts] for ts in sorted(dedup)]
        has_more = len(bars) > 0
        return {
            "bars": bars,
            "has_more": has_more,
        }

    def get_bars(
        self,
        symbol: str,
        timeframe: str,
        limit: int = 3000,
        to_ms: int | None = None,
        from_ms: int | None = None,
    ) -> list[dict[str, Any]]:
        """Fetch historical OHLCV bars in ascending UTC epoch milliseconds."""
        return self.get_bars_page(
            symbol=symbol,
            timeframe=timeframe,
            limit=limit,
            to_ms=to_ms,
            from_ms=from_ms,
        )["bars"]

    def get_latest_bars_and_tick(
        self,
        symbol: str,
        timeframe: str,
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        """Fetch the two most recent bars and latest tick under a single lock acquisition."""
        mt5_tf = resolve_mt5_timeframe(timeframe)

        with self._lock:
            self._ensure_connected_unlocked()
            info = self._select_symbol_unlocked(symbol)
            tz_offset = self._get_tz_offset_seconds_unlocked(info.name)
            rates = mt5.copy_rates_from_pos(info.name, mt5_tf, 0, 2)
            bars: list[dict[str, Any]] = []
            if rates is not None and len(rates) > 0:
                bars = [_rate_to_ohlcv(row, tz_offset) for row in rates]
                bars.sort(key=lambda b: b["time"])
            tick = self._build_tick_unlocked(info, tz_offset)
            return bars, tick

    def get_latest_two_bars(self, symbol: str, timeframe: str) -> list[dict[str, Any]]:
        """Fetch the two most recent bars for live polling and rollover detection."""
        bars, _ = self.get_latest_bars_and_tick(symbol, timeframe)
        return bars

    # --- MT5 Broker Account & Order Execution (requires explicit confirmation) ---

    def _resolve_filling_mode_unlocked(self, info: Any) -> int:
        """Select a broker-supported MT5 order filling mode for the symbol."""
        filling_mask = int(getattr(info, "filling_mode", 0))
        if filling_mask & 2:  # SYMBOL_FILLING_IOC
            return mt5.ORDER_FILLING_IOC
        if filling_mask & 1:  # SYMBOL_FILLING_FOK
            return mt5.ORDER_FILLING_FOK
        return mt5.ORDER_FILLING_RETURN

    def _normalize_volume_unlocked(self, info: Any, volume: float) -> float:
        vol_min = float(getattr(info, "volume_min", 0.01) or 0.01)
        vol_max = float(getattr(info, "volume_max", 100.0) or 100.0)
        vol_step = float(getattr(info, "volume_step", 0.01) or 0.01)
        clamped = max(vol_min, min(vol_max, float(volume)))
        steps = round((clamped - vol_min) / vol_step) if vol_step > 0 else 0
        normalized = vol_min + steps * vol_step
        return round(max(vol_min, min(vol_max, normalized)), 8)

    def get_account_info(self) -> dict[str, Any]:
        """Return connected MT5 broker account details and trade mode (DEMO/CONTEST/REAL)."""
        with self._lock:
            self._ensure_connected_unlocked()
            acct = mt5.account_info()
            if acct is None:
                raise MT5ConnectionError(f"Failed to read MT5 account info: {mt5.last_error()}")
            mode_num = int(getattr(acct, "trade_mode", 0))
            mode_map = {
                getattr(mt5, "ACCOUNT_TRADE_MODE_DEMO", 0): "DEMO",
                getattr(mt5, "ACCOUNT_TRADE_MODE_CONTEST", 1): "CONTEST",
                getattr(mt5, "ACCOUNT_TRADE_MODE_REAL", 2): "REAL",
            }
            trade_mode = mode_map.get(mode_num, "DEMO")
            return {
                "login": int(acct.login),
                "server": str(acct.server),
                "company": str(acct.company),
                "currency": str(acct.currency),
                "trade_mode": trade_mode,
                "leverage": int(acct.leverage),
                "balance": float(acct.balance),
                "equity": float(acct.equity),
                "profit": float(acct.profit),
                "margin": float(acct.margin),
                "margin_free": float(acct.margin_free),
                "trade_allowed": bool(acct.trade_allowed),
            }

    def get_open_positions(self, symbol: str | None = None) -> list[dict[str, Any]]:
        """Return open MT5 positions (optionally filtered by symbol)."""
        with self._lock:
            self._ensure_connected_unlocked()
            tz_offset = self._get_tz_offset_seconds_unlocked(symbol)
            raw = mt5.positions_get(symbol=symbol.strip()) if symbol and symbol.strip() else mt5.positions_get()
            if raw is None:
                return []
            out: list[dict[str, Any]] = []
            for pos in raw:
                side = "buy" if int(pos.type) == mt5.POSITION_TYPE_BUY else "sell"
                out.append(
                    {
                        "id": str(pos.ticket),
                        "ticket": int(pos.ticket),
                        "symbol": str(pos.symbol),
                        "side": side,
                        "qty": float(pos.volume),
                        "entryPrice": float(pos.price_open),
                        "currentPrice": float(pos.price_current),
                        "entryTime": (int(pos.time) - tz_offset) * 1000,
                        "sl": float(pos.sl) if float(pos.sl) > 0 else None,
                        "tp": float(pos.tp) if float(pos.tp) > 0 else None,
                        "unrealizedPnl": float(pos.profit) + float(getattr(pos, "swap", 0.0)),
                        "commission": 0.0,
                        "comment": str(getattr(pos, "comment", "")),
                    }
                )
            return out

    def get_pending_orders(self, symbol: str | None = None) -> list[dict[str, Any]]:
        """Return active pending MT5 limit/stop orders."""
        with self._lock:
            self._ensure_connected_unlocked()
            tz_offset = self._get_tz_offset_seconds_unlocked(symbol)
            raw = mt5.orders_get(symbol=symbol.strip()) if symbol and symbol.strip() else mt5.orders_get()
            if raw is None:
                return []
            out: list[dict[str, Any]] = []
            for ord_row in raw:
                otype = int(ord_row.type)
                if otype == mt5.ORDER_TYPE_BUY_LIMIT:
                    side, kind = "buy", "limit"
                elif otype == mt5.ORDER_TYPE_SELL_LIMIT:
                    side, kind = "sell", "limit"
                elif otype == mt5.ORDER_TYPE_BUY_STOP:
                    side, kind = "buy", "stop"
                elif otype == mt5.ORDER_TYPE_SELL_STOP:
                    side, kind = "sell", "stop"
                else:
                    continue
                out.append(
                    {
                        "id": str(ord_row.ticket),
                        "ticket": int(ord_row.ticket),
                        "symbol": str(ord_row.symbol),
                        "side": side,
                        "type": kind,
                        "qty": float(ord_row.volume_current),
                        "price": float(ord_row.price_open),
                        "sl": float(ord_row.sl) if float(ord_row.sl) > 0 else None,
                        "tp": float(ord_row.tp) if float(ord_row.tp) > 0 else None,
                        "createdAt": (int(ord_row.time_setup) - tz_offset) * 1000,
                        "comment": str(getattr(ord_row, "comment", "")),
                    }
                )
            return out

    def get_deal_history(self, days: int = 14) -> list[dict[str, Any]]:
        """Return recent closed exit deals from MT5 account history."""
        with self._lock:
            self._ensure_connected_unlocked()
            tz_offset = self._get_tz_offset_seconds_unlocked()
            now_broker = int(time.time()) + tz_offset
            dt_from = datetime.fromtimestamp(now_broker - max(1, days) * 86_400, tz=timezone.utc)
            dt_to = datetime.fromtimestamp(now_broker + 3600, tz=timezone.utc)
            raw = mt5.history_deals_get(dt_from, dt_to)
            if raw is None:
                return []
            entry_out = getattr(mt5, "DEAL_ENTRY_OUT", 1)
            entry_inout = getattr(mt5, "DEAL_ENTRY_INOUT", 2)
            out: list[dict[str, Any]] = []
            for d in raw:
                if int(getattr(d, "entry", -1)) not in (entry_out, entry_inout):
                    continue
                if not getattr(d, "symbol", ""):
                    continue
                # Exit deal type is opposite of original position side
                side = "sell" if int(d.type) == mt5.DEAL_TYPE_BUY else "buy"
                pnl = float(d.profit) + float(getattr(d, "commission", 0.0)) + float(getattr(d, "swap", 0.0))
                out.append(
                    {
                        "id": str(d.ticket),
                        "symbol": str(d.symbol),
                        "side": side,
                        "qty": float(d.volume),
                        "entryPrice": float(d.price),
                        "exitPrice": float(d.price),
                        "entryTime": (int(d.time) - tz_offset) * 1000,
                        "exitTime": (int(d.time) - tz_offset) * 1000,
                        "pnl": pnl,
                        "pips": 0.0,
                        "exitReason": "manual",
                        "commission": abs(float(getattr(d, "commission", 0.0))),
                    }
                )
            return out[-100:]

    def place_order(
        self,
        symbol: str,
        side: str,
        order_type: str,
        volume: float,
        price: float | None = None,
        sl: float | None = None,
        tp: float | None = None,
        comment: str = "NegisChart",
    ) -> dict[str, Any]:
        """Submit a Market, Limit, or Stop order to the connected MT5 terminal."""
        clean_side = side.strip().lower()
        clean_type = order_type.strip().lower()
        if clean_side not in ("buy", "sell"):
            raise MT5Error(f"Invalid side: {side!r}")
        if clean_type not in ("market", "limit", "stop"):
            raise MT5Error(f"Invalid order_type: {order_type!r}")

        with self._lock:
            self._ensure_connected_unlocked()
            info = self._select_symbol_unlocked(symbol)
            tick = mt5.symbol_info_tick(info.name)
            if tick is None:
                raise MT5Error(f"No live quote available for {info.name}")

            digits = int(info.digits)
            norm_vol = self._normalize_volume_unlocked(info, volume)
            filling = self._resolve_filling_mode_unlocked(info)

            if clean_type == "market":
                action = mt5.TRADE_ACTION_DEAL
                mt5_type = mt5.ORDER_TYPE_BUY if clean_side == "buy" else mt5.ORDER_TYPE_SELL
                exec_price = float(tick.ask) if clean_side == "buy" else float(tick.bid)
            else:
                if price is None or price <= 0:
                    raise MT5Error("Pending limit/stop order requires a positive price")
                action = mt5.TRADE_ACTION_PENDING
                exec_price = round(float(price), digits)
                if clean_type == "limit":
                    mt5_type = (
                        mt5.ORDER_TYPE_BUY_LIMIT if clean_side == "buy" else mt5.ORDER_TYPE_SELL_LIMIT
                    )
                else:
                    mt5_type = (
                        mt5.ORDER_TYPE_BUY_STOP if clean_side == "buy" else mt5.ORDER_TYPE_SELL_STOP
                    )

            req: dict[str, Any] = {
                "action": action,
                "symbol": info.name,
                "volume": norm_vol,
                "type": mt5_type,
                "price": exec_price,
                "deviation": 30,
                "magic": 202612,
                "comment": comment[:31],
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": filling,
            }
            if sl is not None and sl > 0:
                req["sl"] = round(float(sl), digits)
            if tp is not None and tp > 0:
                req["tp"] = round(float(tp), digits)

            result = mt5.order_send(req)
            if result is None:
                raise MT5Error(f"MT5 order_send failed: {mt5.last_error()}")
            if result.retcode not in (mt5.TRADE_RETCODE_DONE, mt5.TRADE_RETCODE_PLACED):
                raise MT5Error(
                    f"MT5 rejected order (retcode={result.retcode}): {result.comment}"
                )
            return {
                "ok": True,
                "retcode": int(result.retcode),
                "order": int(result.order),
                "deal": int(result.deal),
                "price": float(result.price) if float(result.price) > 0 else exec_price,
                "volume": float(result.volume) if float(result.volume) > 0 else norm_vol,
                "comment": str(result.comment),
            }

    def modify_position_sltp(
        self,
        ticket: int,
        sl: float | None = None,
        tp: float | None = None,
        clear_sl: bool = False,
        clear_tp: bool = False,
    ) -> dict[str, Any]:
        """Modify Stop Loss and/or Take Profit on an open MT5 position."""
        with self._lock:
            self._ensure_connected_unlocked()
            positions = mt5.positions_get(ticket=int(ticket))
            if not positions:
                raise MT5Error(f"Position ticket {ticket} not found")
            pos = positions[0]
            info = self._select_symbol_unlocked(pos.symbol)
            digits = int(info.digits)

            new_sl = 0.0 if clear_sl else (round(float(sl), digits) if sl is not None and sl > 0 else float(pos.sl))
            new_tp = 0.0 if clear_tp else (round(float(tp), digits) if tp is not None and tp > 0 else float(pos.tp))

            req = {
                "action": mt5.TRADE_ACTION_SLTP,
                "symbol": pos.symbol,
                "position": int(pos.ticket),
                "sl": new_sl,
                "tp": new_tp,
            }
            result = mt5.order_send(req)
            if result is None:
                raise MT5Error(f"MT5 modify position failed: {mt5.last_error()}")
            if result.retcode != mt5.TRADE_RETCODE_DONE:
                raise MT5Error(
                    f"MT5 rejected SL/TP modify (retcode={result.retcode}): {result.comment}"
                )
            return {"ok": True, "ticket": int(pos.ticket), "sl": new_sl, "tp": new_tp}

    def close_position_by_ticket(self, ticket: int) -> dict[str, Any]:
        """Close an open MT5 position by ticket at current market price."""
        with self._lock:
            self._ensure_connected_unlocked()
            positions = mt5.positions_get(ticket=int(ticket))
            if not positions:
                raise MT5Error(f"Position ticket {ticket} not found")
            pos = positions[0]
            info = self._select_symbol_unlocked(pos.symbol)
            tick = mt5.symbol_info_tick(pos.symbol)
            if tick is None:
                raise MT5Error(f"No live quote for {pos.symbol}")

            is_buy = int(pos.type) == mt5.POSITION_TYPE_BUY
            close_type = mt5.ORDER_TYPE_SELL if is_buy else mt5.ORDER_TYPE_BUY
            close_price = float(tick.bid) if is_buy else float(tick.ask)
            filling = self._resolve_filling_mode_unlocked(info)

            req = {
                "action": mt5.TRADE_ACTION_DEAL,
                "symbol": pos.symbol,
                "volume": float(pos.volume),
                "type": close_type,
                "position": int(pos.ticket),
                "price": close_price,
                "deviation": 30,
                "magic": 202612,
                "comment": "NegisChart Close",
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": filling,
            }
            result = mt5.order_send(req)
            if result is None:
                raise MT5Error(f"MT5 close position failed: {mt5.last_error()}")
            if result.retcode != mt5.TRADE_RETCODE_DONE:
                raise MT5Error(
                    f"MT5 rejected close (retcode={result.retcode}): {result.comment}"
                )
            return {
                "ok": True,
                "ticket": int(pos.ticket),
                "price": float(result.price) if float(result.price) > 0 else close_price,
                "deal": int(result.deal),
            }

    def modify_pending_order(
        self,
        ticket: int,
        price: float | None = None,
        sl: float | None = None,
        tp: float | None = None,
        clear_sl: bool = False,
        clear_tp: bool = False,
    ) -> dict[str, Any]:
        """Modify entry price, SL, or TP on a pending MT5 order."""
        with self._lock:
            self._ensure_connected_unlocked()
            orders = mt5.orders_get(ticket=int(ticket))
            if not orders:
                raise MT5Error(f"Pending order ticket {ticket} not found")
            ord_row = orders[0]
            info = self._select_symbol_unlocked(ord_row.symbol)
            digits = int(info.digits)

            new_price = round(float(price), digits) if price is not None and price > 0 else float(ord_row.price_open)
            new_sl = 0.0 if clear_sl else (round(float(sl), digits) if sl is not None and sl > 0 else float(ord_row.sl))
            new_tp = 0.0 if clear_tp else (round(float(tp), digits) if tp is not None and tp > 0 else float(ord_row.tp))

            req = {
                "action": mt5.TRADE_ACTION_MODIFY,
                "order": int(ord_row.ticket),
                "symbol": ord_row.symbol,
                "price": new_price,
                "sl": new_sl,
                "tp": new_tp,
                "type_time": int(ord_row.type_time),
                "expiration": int(getattr(ord_row, "time_expiration", 0)),
            }
            result = mt5.order_send(req)
            if result is None:
                raise MT5Error(f"MT5 modify order failed: {mt5.last_error()}")
            if result.retcode != mt5.TRADE_RETCODE_DONE:
                raise MT5Error(
                    f"MT5 rejected order modify (retcode={result.retcode}): {result.comment}"
                )
            return {"ok": True, "ticket": int(ord_row.ticket), "price": new_price, "sl": new_sl, "tp": new_tp}

    def cancel_pending_order(self, ticket: int) -> dict[str, Any]:
        """Cancel a pending MT5 order by ticket."""
        with self._lock:
            self._ensure_connected_unlocked()
            req = {
                "action": mt5.TRADE_ACTION_REMOVE,
                "order": int(ticket),
            }
            result = mt5.order_send(req)
            if result is None:
                raise MT5Error(f"MT5 cancel order failed: {mt5.last_error()}")
            if result.retcode != mt5.TRADE_RETCODE_DONE:
                raise MT5Error(
                    f"MT5 rejected order cancel (retcode={result.retcode}): {result.comment}"
                )
            return {"ok": True, "ticket": int(ticket)}


mt5_client = MT5Client()
