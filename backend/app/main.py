"""FastAPI entry point for the local Vela Chart + MetaTrader 5 + AGY terminal."""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles

from .ai_routes import router as ai_router
from .chart_bridge import chart_bridge
from .config import settings
from .internal_routes import router as internal_router
from .mt5_client import MT5ConnectionError, mt5_client
from .mt5_routes import router as mt5_router
from .storage import storage
from .storage_routes import router as storage_router

logger = logging.getLogger(__name__)
_FRONTEND_DIST_DIR = Path(__file__).resolve().parents[2] / "frontend" / "dist"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Initialize SQLite storage, internal MCP token file, and MT5 connection."""
    storage.init_db()
    token_file = Path(settings.sqlite_path).resolve().parent / ".internal_token"
    token_file.parent.mkdir(parents=True, exist_ok=True)
    token_file.write_text(settings.internal_token, encoding="utf-8")
    connected = await asyncio.to_thread(mt5_client.initialize)
    if not connected:
        logger.warning("MetaTrader 5 did not initialize during startup; will retry on demand.")
    try:
        yield
    finally:
        await asyncio.to_thread(mt5_client.shutdown)
        storage.close()


app = FastAPI(
    title="NegisChart — MT5 + AGY Terminal",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(mt5_router)
app.include_router(storage_router)
app.include_router(internal_router)
app.include_router(ai_router)


@app.get("/api/health")
async def health_check() -> dict[str, Any]:
    """Return service health, MT5 connection status, and single-worker enforcement flag."""
    connected = await asyncio.to_thread(mt5_client.is_connected)
    tz_hours: float | None = None
    if connected:
        try:
            tz_sec = await asyncio.to_thread(mt5_client.get_tz_offset_seconds)
            tz_hours = round(tz_sec / 3600.0, 2)
        except MT5ConnectionError:
            connected = False
    return {
        "status": "ok" if connected else "degraded",
        "mt5_connected": connected,
        "chart_rpc_connected": chart_bridge.is_connected,
        "tz_offset_hours": tz_hours,
        "workers": 1,
        "frontend_built": (_FRONTEND_DIST_DIR / "index.html").is_file(),
    }


if (_FRONTEND_DIST_DIR / "index.html").is_file():
    app.mount(
        "/",
        StaticFiles(directory=str(_FRONTEND_DIST_DIR), html=True),
        name="frontend",
    )
else:

    @app.get("/", response_class=HTMLResponse, include_in_schema=False)
    async def frontend_not_built() -> HTMLResponse:
        """Inform the user when production frontend assets have not been built yet."""
        return HTMLResponse(
            status_code=503,
            content=(
                "<html><body><h1>Frontend build missing</h1>"
                "<p><code>frontend/dist</code> bulunamadi. "
                "<code>cd frontend; npm.cmd run build</code> veya "
                "<code>.\\start.ps1 -Rebuild</code> calistirin.</p></body></html>"
            ),
        )


if __name__ == "__main__":
    uvicorn.run(
        "app.main:app",
        host=settings.host,
        port=settings.port,
        workers=1,
    )
