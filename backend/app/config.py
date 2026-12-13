"""Application configuration loaded from environment variables and `.env`."""

from __future__ import annotations

import secrets
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

_BACKEND_DIR = Path(__file__).resolve().parents[1]
_ROOT_DIR = _BACKEND_DIR.parent


class Settings(BaseSettings):
    """Runtime settings for the local Vela + MT5 + AGY terminal backend."""

    model_config = SettingsConfigDict(
        env_file=(str(_ROOT_DIR / ".env"), str(_BACKEND_DIR / ".env")),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    host: str = "127.0.0.1"
    port: int = 8000
    internal_token: str = Field(default_factory=lambda: secrets.token_urlsafe(32))
    mt5_tz_offset_hours: str = "auto"
    mt5_poll_interval_ms: int = 250
    sqlite_path: str = str(_BACKEND_DIR / "data" / "terminal.db")
    cloudflare_account_id: str = ""
    cloudflare_api_token: str = ""
    cloudflare_ai_models: str = ""
    zai_api_key: str = ""
    zai_base_url: str = "https://api.z.ai/api/paas/v4"
    cors_origins: list[str] = Field(
        default_factory=lambda: [
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://localhost:8000",
            "http://127.0.0.1:8000",
        ]
    )

    def get_tz_offset_override_seconds(self) -> int | None:
        """Return configured MT5 broker timezone offset in seconds, or None for auto."""
        raw = self.mt5_tz_offset_hours.strip().lower()
        if not raw or raw == "auto":
            return None
        hours = float(raw)
        return int(round(hours * 3600))


settings = Settings()
