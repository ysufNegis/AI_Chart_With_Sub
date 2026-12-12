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


mt5_client = MT5Client()
