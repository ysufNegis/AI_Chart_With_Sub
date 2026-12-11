"""Thread-safe SQLite persistence for chats, Pine scripts, watchlist, and layouts."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from .config import settings


def _now_ms() -> int:
    return int(time.time() * 1000)


class TerminalStorage:
    """SQLite storage manager serialized with a dedicated lock."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self._lock = threading.Lock()
        self._conn: sqlite3.Connection | None = None

    def _get_conn_unlocked(self) -> sqlite3.Connection:
        if self._conn is None:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA foreign_keys=ON;")
            self._conn = conn
        return self._conn

    def init_db(self) -> None:
        """Create schema tables if they do not exist yet."""
        with self._lock:
            conn = self._get_conn_unlocked()
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS chat_sessions (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    model TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS chat_messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id TEXT NOT NULL,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    metadata_json TEXT,
                    created_at INTEGER NOT NULL,
                    FOREIGN KEY(session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS idx_chat_messages_session_created
                    ON chat_messages(session_id, created_at, id);

                CREATE TABLE IF NOT EXISTS pine_scripts (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    code TEXT NOT NULL,
                    script_type TEXT NOT NULL DEFAULT 'pine',
                    description TEXT NOT NULL DEFAULT '',
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS watchlist (
                    symbol TEXT PRIMARY KEY,
                    display_order INTEGER NOT NULL DEFAULT 0,
                    added_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS layouts (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    state_json TEXT NOT NULL,
                    is_active INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS trade_signals (
                    id TEXT PRIMARY KEY,
                    symbol TEXT NOT NULL,
                    timeframe TEXT NOT NULL,
                    direction TEXT NOT NULL,
                    entry_type TEXT NOT NULL DEFAULT 'market',
                    entry_price REAL NOT NULL,
                    stop_loss REAL NOT NULL,
                    take_profits_json TEXT NOT NULL,
                    confidence REAL NOT NULL DEFAULT 0.0,
                    rationale TEXT NOT NULL DEFAULT '',
                    invalidation TEXT NOT NULL DEFAULT '',
                    spread_points INTEGER NOT NULL DEFAULT 0,
                    spread_price REAL NOT NULL DEFAULT 0.0,
                    net_rr REAL NOT NULL DEFAULT 0.0,
                    spread_warning INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'PENDING',
                    valid_until_ms INTEGER,
                    activated_at INTEGER,
                    closed_at INTEGER,
                    exit_price REAL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_trade_signals_symbol_status
                    ON trade_signals(symbol, status, created_at DESC);
                """
            )
            conn.commit()

    def close(self) -> None:
        """Close the underlying SQLite connection if open."""
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    # ------------------------------------------------------------------
    # Chat sessions & messages
    # ------------------------------------------------------------------

    def create_chat_session(
        self,
        title: str = "Yeni Sohbet",
        model: str | None = None,
        session_id: str | None = None,
    ) -> dict[str, Any]:
        sid = session_id or uuid.uuid4().hex
        now = _now_ms()
        with self._lock:
            conn = self._get_conn_unlocked()
            conn.execute(
                """
                INSERT INTO chat_sessions (id, title, model, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (sid, title, model, now, now),
            )
            conn.commit()
        return {
            "id": sid,
            "title": title,
            "model": model,
            "created_at": now,
            "updated_at": now,
        }

    def list_chat_sessions(self) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._get_conn_unlocked()
            rows = conn.execute(
                "SELECT id, title, model, created_at, updated_at FROM chat_sessions ORDER BY updated_at DESC"
            ).fetchall()
        return [dict(r) for r in rows]

    def add_chat_message(
        self,
        session_id: str,
        role: str,
        content: str,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        now = _now_ms()
        meta_json = json.dumps(metadata, ensure_ascii=False) if metadata is not None else None
        with self._lock:
            conn = self._get_conn_unlocked()
            exists = conn.execute(
                "SELECT 1 FROM chat_sessions WHERE id = ?", (session_id,)
            ).fetchone()
            if exists is None:
                conn.execute(
                    """
                    INSERT INTO chat_sessions (id, title, model, created_at, updated_at)
                    VALUES (?, ?, NULL, ?, ?)
                    """,
                    (session_id, "Yeni Sohbet", now, now),
                )
            cur = conn.execute(
                """
                INSERT INTO chat_messages (session_id, role, content, metadata_json, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (session_id, role, content, meta_json, now),
            )
            conn.execute(
                "UPDATE chat_sessions SET updated_at = ? WHERE id = ?",
                (now, session_id),
            )
            conn.commit()
            msg_id = int(cur.lastrowid)
        return {
            "id": msg_id,
            "session_id": session_id,
            "role": role,
            "content": content,
            "metadata": metadata,
            "created_at": now,
        }

    def get_chat_messages(self, session_id: str) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._get_conn_unlocked()
            rows = conn.execute(
                """
                SELECT id, session_id, role, content, metadata_json, created_at
                FROM chat_messages
                WHERE session_id = ?
                ORDER BY created_at ASC, id ASC
                """,
                (session_id,),
            ).fetchall()
        result: list[dict[str, Any]] = []
        for row in rows:
            item = dict(row)
            raw_meta = item.pop("metadata_json")
            item["metadata"] = json.loads(raw_meta) if raw_meta else None
            result.append(item)
        return result

    def delete_chat_session(self, session_id: str) -> bool:
        with self._lock:
            conn = self._get_conn_unlocked()
            cur = conn.execute("DELETE FROM chat_sessions WHERE id = ?", (session_id,))
            conn.commit()
            return cur.rowcount > 0

    # ------------------------------------------------------------------
    # Pine scripts
    # ------------------------------------------------------------------

    def save_pine_script(
        self,
        title: str,
        code: str,
        script_type: str = "pine",
        description: str = "",
        script_id: str | None = None,
    ) -> dict[str, Any]:
        sid = script_id or uuid.uuid4().hex
        now = _now_ms()
        with self._lock:
            conn = self._get_conn_unlocked()
            existing = conn.execute(
                "SELECT created_at FROM pine_scripts WHERE id = ?", (sid,)
            ).fetchone()
            created_at = int(existing["created_at"]) if existing is not None else now
            conn.execute(
                """
                INSERT INTO pine_scripts (id, title, code, script_type, description, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title,
                    code = excluded.code,
                    script_type = excluded.script_type,
                    description = excluded.description,
                    updated_at = excluded.updated_at
                """,
                (sid, title, code, script_type, description, created_at, now),
            )
            conn.commit()
        return {
            "id": sid,
            "title": title,
            "code": code,
            "script_type": script_type,
            "description": description,
            "created_at": created_at,
            "updated_at": now,
        }

    def list_pine_scripts(self) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._get_conn_unlocked()
            rows = conn.execute(
                """
                SELECT id, title, code, script_type, description, created_at, updated_at
                FROM pine_scripts
                ORDER BY updated_at DESC
                """
            ).fetchall()
        return [dict(r) for r in rows]

    def get_pine_script(self, script_id: str) -> dict[str, Any] | None:
        with self._lock:
            conn = self._get_conn_unlocked()
            row = conn.execute(
                """
                SELECT id, title, code, script_type, description, created_at, updated_at
                FROM pine_scripts
                WHERE id = ?
                """,
                (script_id,),
            ).fetchone()
        return dict(row) if row is not None else None

    def delete_pine_script(self, script_id: str) -> bool:
        with self._lock:
            conn = self._get_conn_unlocked()
            cur = conn.execute("DELETE FROM pine_scripts WHERE id = ?", (script_id,))
            conn.commit()
            return cur.rowcount > 0

    # ------------------------------------------------------------------
    # Watchlist
    # ------------------------------------------------------------------

    def set_watchlist(self, symbols: list[str]) -> list[dict[str, Any]]:
        now = _now_ms()
        seen: set[str] = set()
        ordered: list[str] = []
        for sym in symbols:
            clean = sym.strip()
            if clean and clean not in seen:
                seen.add(clean)
                ordered.append(clean)
        with self._lock:
            conn = self._get_conn_unlocked()
            conn.execute("DELETE FROM watchlist")
            for idx, sym in enumerate(ordered):
                conn.execute(
                    "INSERT INTO watchlist (symbol, display_order, added_at) VALUES (?, ?, ?)",
                    (sym, idx, now),
                )
            conn.commit()
        return self.get_watchlist()

    def add_watchlist_symbol(self, symbol: str) -> dict[str, Any]:
        clean = symbol.strip()
        if not clean:
            raise ValueError("Symbol cannot be empty")
        now = _now_ms()
        with self._lock:
            conn = self._get_conn_unlocked()
            existing = conn.execute(
                "SELECT symbol, display_order, added_at FROM watchlist WHERE symbol = ?",
                (clean,),
            ).fetchone()
            if existing is not None:
                return dict(existing)
            row = conn.execute(
                "SELECT COALESCE(MAX(display_order), -1) AS max_order FROM watchlist"
            ).fetchone()
            next_order = int(row["max_order"]) + 1
            conn.execute(
                "INSERT INTO watchlist (symbol, display_order, added_at) VALUES (?, ?, ?)",
                (clean, next_order, now),
            )
            conn.commit()
        return {"symbol": clean, "display_order": next_order, "added_at": now}

    def remove_watchlist_symbol(self, symbol: str) -> bool:
        with self._lock:
            conn = self._get_conn_unlocked()
            cur = conn.execute("DELETE FROM watchlist WHERE symbol = ?", (symbol,))
            conn.commit()
            return cur.rowcount > 0

    def get_watchlist(self) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._get_conn_unlocked()
            rows = conn.execute(
                "SELECT symbol, display_order, added_at FROM watchlist ORDER BY display_order ASC, added_at ASC"
            ).fetchall()
        return [dict(r) for r in rows]

    # ------------------------------------------------------------------
    # Workspace layouts
    # ------------------------------------------------------------------

    def save_layout(
        self,
        name: str,
        state: dict[str, Any],
        layout_id: str | None = None,
        is_active: bool = True,
    ) -> dict[str, Any]:
        lid = layout_id or uuid.uuid4().hex
        now = _now_ms()
        state_json = json.dumps(state, ensure_ascii=False)
        active_flag = 1 if is_active else 0
        with self._lock:
            conn = self._get_conn_unlocked()
            if is_active:
                conn.execute("UPDATE layouts SET is_active = 0")
            existing = conn.execute(
                "SELECT created_at FROM layouts WHERE id = ?", (lid,)
            ).fetchone()
            created_at = int(existing["created_at"]) if existing is not None else now
            conn.execute(
                """
                INSERT INTO layouts (id, name, state_json, is_active, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    state_json = excluded.state_json,
                    is_active = excluded.is_active,
                    updated_at = excluded.updated_at
                """,
                (lid, name, state_json, active_flag, created_at, now),
            )
            conn.commit()
        return {
            "id": lid,
            "name": name,
            "state": state,
            "is_active": bool(active_flag),
            "created_at": created_at,
            "updated_at": now,
        }

    def list_layouts(self) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._get_conn_unlocked()
            rows = conn.execute(
                """
                SELECT id, name, state_json, is_active, created_at, updated_at
                FROM layouts
                ORDER BY is_active DESC, updated_at DESC
                """
            ).fetchall()
        result: list[dict[str, Any]] = []
        for row in rows:
            item = dict(row)
            item["state"] = json.loads(item.pop("state_json"))
            item["is_active"] = bool(item["is_active"])
            result.append(item)
        return result

    def get_layout(self, layout_id: str) -> dict[str, Any] | None:
        with self._lock:
            conn = self._get_conn_unlocked()
            row = conn.execute(
                """
                SELECT id, name, state_json, is_active, created_at, updated_at
                FROM layouts
                WHERE id = ?
                """,
                (layout_id,),
            ).fetchone()
        if row is None:
            return None
        item = dict(row)
        item["state"] = json.loads(item.pop("state_json"))
        item["is_active"] = bool(item["is_active"])
        return item

    def delete_layout(self, layout_id: str) -> bool:
        with self._lock:
            conn = self._get_conn_unlocked()
            cur = conn.execute("DELETE FROM layouts WHERE id = ?", (layout_id,))
            conn.commit()
            return cur.rowcount > 0

    # ------------------------------------------------------------------
    # AI Trade Signals (local paper-trade tracking only)
    # ------------------------------------------------------------------

    @staticmethod
    def _row_to_signal(row: sqlite3.Row) -> dict[str, Any]:
        item = dict(row)
        item["take_profits"] = json.loads(item.pop("take_profits_json"))
        item["spread_warning"] = bool(item["spread_warning"])
        return item

    def create_trade_signal(self, record: dict[str, Any]) -> dict[str, Any]:
        sid = str(record.get("id") or f"sig-{uuid.uuid4().hex[:12]}")
        now = _now_ms()
        tp_json = json.dumps(list(record.get("take_profits") or []))
        status = str(record.get("status") or "PENDING")
        activated_at = record.get("activated_at")
        if status == "ACTIVE" and activated_at is None:
            activated_at = now
        with self._lock:
            conn = self._get_conn_unlocked()
            conn.execute(
                """
                INSERT INTO trade_signals (
                    id, symbol, timeframe, direction, entry_type,
                    entry_price, stop_loss, take_profits_json,
                    confidence, rationale, invalidation,
                    spread_points, spread_price, net_rr, spread_warning,
                    status, valid_until_ms, activated_at, closed_at, exit_price,
                    created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    sid,
                    str(record["symbol"]),
                    str(record["timeframe"]),
                    str(record["direction"]),
                    str(record.get("entry_type") or "market"),
                    float(record["entry_price"]),
                    float(record["stop_loss"]),
                    tp_json,
                    float(record.get("confidence") or 0.0),
                    str(record.get("rationale") or ""),
                    str(record.get("invalidation") or ""),
                    int(record.get("spread_points") or 0),
                    float(record.get("spread_price") or 0.0),
                    float(record.get("net_rr") or 0.0),
                    1 if record.get("spread_warning") else 0,
                    status,
                    record.get("valid_until_ms"),
                    activated_at,
                    record.get("closed_at"),
                    record.get("exit_price"),
                    now,
                    now,
                ),
            )
            conn.commit()
            row = conn.execute(
                "SELECT * FROM trade_signals WHERE id = ?",
                (sid,),
            ).fetchone()
        assert row is not None
        return self._row_to_signal(row)

    def list_trade_signals(
        self,
        symbol: str | None = None,
        status: str | None = None,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        capped = max(1, min(int(limit), 200))
        clauses: list[str] = []
        params: list[Any] = []
        if symbol:
            clauses.append("UPPER(symbol) = UPPER(?)")
            params.append(symbol.strip())
        if status:
            clauses.append("UPPER(status) = UPPER(?)")
            params.append(status.strip())
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(capped)
        with self._lock:
            conn = self._get_conn_unlocked()
            rows = conn.execute(
                f"SELECT * FROM trade_signals {where_sql} ORDER BY created_at DESC LIMIT ?",
                params,
            ).fetchall()
        return [self._row_to_signal(r) for r in rows]

    def get_trade_signal(self, signal_id: str) -> dict[str, Any] | None:
        with self._lock:
            conn = self._get_conn_unlocked()
            row = conn.execute(
                "SELECT * FROM trade_signals WHERE id = ?",
                (signal_id,),
            ).fetchone()
        return self._row_to_signal(row) if row is not None else None

    def update_trade_signal_status(
        self,
        signal_id: str,
        status: str,
        exit_price: float | None = None,
    ) -> dict[str, Any] | None:
        now = _now_ms()
        norm_status = status.strip().upper()
        with self._lock:
            conn = self._get_conn_unlocked()
            existing = conn.execute(
                "SELECT * FROM trade_signals WHERE id = ?",
                (signal_id,),
            ).fetchone()
            if existing is None:
                return None
            activated_at = existing["activated_at"]
            closed_at = existing["closed_at"]
            final_exit = existing["exit_price"]
            if norm_status == "ACTIVE" and activated_at is None:
                activated_at = now
            if norm_status in ("TP1", "TP2", "TP3", "SL", "EXPIRED", "CANCELLED"):
                if closed_at is None:
                    closed_at = now
                if exit_price is not None:
                    final_exit = float(exit_price)
            conn.execute(
                """
                UPDATE trade_signals
                SET status = ?, activated_at = ?, closed_at = ?, exit_price = ?, updated_at = ?
                WHERE id = ?
                """,
                (norm_status, activated_at, closed_at, final_exit, now, signal_id),
            )
            conn.commit()
            row = conn.execute(
                "SELECT * FROM trade_signals WHERE id = ?",
                (signal_id,),
            ).fetchone()
        return self._row_to_signal(row) if row is not None else None

    def delete_trade_signals(self, signal_id: str | None = None) -> list[str]:
        with self._lock:
            conn = self._get_conn_unlocked()
            if signal_id:
                row = conn.execute(
                    "SELECT id FROM trade_signals WHERE id = ?",
                    (signal_id,),
                ).fetchone()
                if row is None:
                    return []
                conn.execute("DELETE FROM trade_signals WHERE id = ?", (signal_id,))
                conn.commit()
                return [str(row["id"])]
            rows = conn.execute("SELECT id FROM trade_signals").fetchall()
            ids = [str(r["id"]) for r in rows]
            conn.execute("DELETE FROM trade_signals")
            conn.commit()
            return ids


storage = TerminalStorage(settings.sqlite_path)
