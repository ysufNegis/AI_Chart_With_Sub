"""FAZ 5 tests: verify FastAPI serves built frontend/dist cleanly without shadowing API/internal routes."""

from __future__ import annotations

import re
import sys
from pathlib import Path

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
ROOT_DIR = BACKEND_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.main import app  # noqa: E402


def test_frontend_dist_served_from_fastapi() -> None:
    """GET / serves frontend/dist HTML and compiled JS bundle assets from FastAPI."""
    dist_index = ROOT_DIR / "frontend" / "dist" / "index.html"
    assert dist_index.is_file(), f"Missing production build at {dist_index}"

    with TestClient(app) as client:
        health_resp = client.get("/api/health")
        assert health_resp.status_code == 200
        health_data = health_resp.json()
        assert health_data["workers"] == 1
        assert health_data["frontend_built"] is True

        root_resp = client.get("/")
        assert root_resp.status_code == 200
        assert "text/html" in root_resp.headers.get("content-type", "")
        assert '<div id="root"></div>' in root_resp.text

        asset_match = re.search(r'src="(/assets/[^"]+\.js)"', root_resp.text)
        assert asset_match is not None, "Expected Vite JS asset script tag in index.html"
        asset_resp = client.get(asset_match.group(1))
        assert asset_resp.status_code == 200

        unauth_internal = client.get("/internal/chart/status")
        assert unauth_internal.status_code == 401
