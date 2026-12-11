# PROJE İLERLEME TAKİBİ (`PROGRESS.md`)

**Proje:** Yerel Vela Chart + MetaTrader 5 + Antigravity CLI AI Trading Terminali  
**Şartname:** [`PROJECT_SPEC.md`](PROJECT_SPEC.md)  
**Genel Durum:** Tamamlandı (FAZ 0–5)

---

## Faz Durumu

- [x] **FAZ 0 — Ortam Kontrolü, Frontend İskeleti, SDK/CLI İmza Çıkarımı** *(Tamamlandı: 2026-12-12)*
  - Araç sürümleri doğrulandı: `Python 3.12.4`, `Node v26.13.1`, `npm.cmd 11.20.0` (`npm.ps1` ExecutionPolicy nedeniyle engelli), `agy 1.5.29`.
  - `frontend/` altında Vite + React + TypeScript iskeleti oluşturuldu ve `@luxalgo/vela@0.11.2`, `@luxalgo/vela-ui@0.4.7`, `@luxalgo/vela-pinets@0.3.6` paketleri kuruldu.
  - Gerçek `.d.ts` dosyalarından `DataProvider`, `Vela`, `VelaWorkspace`, `DrawingsControl` (`chart.drawings`), `MarksControl` (`chart.marks`) ve `PineWorkerEngine` imzaları çıkarıldı.
  - `agy` protokolü (`agy -p --input-format stream-json --output-format stream-json` vs `agy acp`) ve `--model` / `--effort` bayrakları doğrulandı.
  - Bulgular [`ARCHITECTURE_NOTES.md`](ARCHITECTURE_NOTES.md) dosyasına kaydedildi.
- [x] **FAZ 1 — Python Backend + Thread-Safe MT5 Veri Servisi + SQLite Storage + `test_mt5_smoke.py`** *(Tamamlandı: 2026-12-12)*
  - `backend/requirements.txt` oluşturuldu ve bağımlılıklar kuruldu (`fastapi`, `uvicorn[standard]`, `pydantic`, `pydantic-settings`, `python-dotenv`, `MetaTrader5`, `httpx`, `pytest`, `websockets`).
  - `backend/app/config.py`, `backend/app/storage.py`, `backend/app/mt5_client.py`, `backend/app/mt5_routes.py` ve `backend/app/main.py` dosyaları eksiksiz (stub/`TODO` olmadan) yazıldı.
  - **Tek Lock & `--workers 1` Doğrulaması:** `MT5Client` içindeki tüm `MetaTrader5` API çağrıları (`initialize`, `shutdown`, `terminal_info`, `symbols_get`, `symbol_select`, `symbol_info`, `symbol_info_tick`, `copy_rates_from_pos`, `copy_rates_from`) tek bir `threading.Lock()` (`mt5_client.lock`) altında serileştirildi; `backend/app/main.py` `uvicorn.run(..., workers=1)` ile yapılandırıldı ve `/api/health` çıktısı `"workers": 1` döndürüyor.
  - **Test Çıktısı (`python -m pytest backend/tests/test_mt5_smoke.py -v`):**
    ```text
    backend/tests/test_mt5_smoke.py::test_mt5_symbols_not_empty PASSED       [ 16%]
    backend/tests/test_mt5_smoke.py::test_mt5_bars_ascending_utc_ms_and_pagination PASSED [ 33%]
    backend/tests/test_mt5_smoke.py::test_mt5_symbol_not_found_and_info PASSED [ 50%]
    backend/tests/test_mt5_smoke.py::test_mt5_ws_stream_delivers_bar PASSED  [ 66%]
    backend/tests/test_mt5_smoke.py::test_single_lock_concurrency_and_workers_config PASSED [ 83%]
    backend/tests/test_mt5_smoke.py::test_sqlite_storage_crud PASSED         [100%]
    ======================== 6 passed, 1 warning in 1.54s =========================
    ```
- [x] **FAZ 2 — Vela Workspace + `Mt5Provider` + Watchlist + `PineManager` (`PineWorkerEngine`) + `ScriptLibrary`** *(Tamamlandı: 2026-12-12)*
  - **Backend Persistence & Vite Proxy:** `backend/app/storage_routes.py` eklendi (`/api/watchlist`, `/api/scripts`) ve `backend/app/main.py` içine bağlandı; `frontend/vite.config.ts` `/api` ve `/ws` proxy kurallarıyla yapılandırıldı.
  - **Vela + MT5 + Pine Entegrasyonu (`ARCHITECTURE_NOTES.md` doğrulanmış imzalarıyla):**
    - `frontend/src/providers/Mt5Provider.ts`: `DataProvider` (`info`, `listSymbols`, `getSymbolInfo`, `getBars`, WebSocket `subscribe`).
    - `frontend/src/engine/PineManager.ts`: `PineWorkerEngine` + `chart.runScript` sarmalayıcısı (`STARTER_SCRIPTS`, `runScript`, `removeScript`, `clearAll`, strateji/hata raporlama).
    - `frontend/src/components/WorkspaceShell.tsx`, `WatchlistPanel.tsx`, `ScriptLibrary.tsx`, `frontend/src/App.tsx`, `frontend/src/index.css`: `VelaWorkspace` + `viewport:changed` / `history:complete` tabanlı sola kaydırma (`chart.setMarket({ bars: barsLoaded + 500 })`) geçmiş bar yükleme, izleme listesi ve Pine editör/strateji paneli oluşturuldu.
  - **Derleme ve Test Çıktıları:**
    - `frontend/` (`npx.cmd tsc --noEmit` ve `npm.cmd run build`): `tsc=0 build=0`, `dist/assets/index-DI6FATLo.js` (3,887.90 kB), `built in 948ms`.
    - `python -m pytest backend/tests/test_mt5_smoke.py -v`: `6 passed, 1 warning in 1.18s`.
  - **Canlı Tarayıcı Doğrulaması (`http://127.0.0.1:5173/`):**
    - Canlı MT5 grafiği (`MT5 Bagli`, `AUDUSD.r`, 7 canvas, 6 sembollü Watchlist) sıfır konsol hatasıyla açıldı.
    - Watchlist sembol geçişi (`AUDUSD.r` → `EURUSD.r`) ve zaman dilimi geçişi (`15m`) doğrulandı.
    - Sola kaydırmada `15m` görünümü `"500 bar • 0 gecmis • 2026-12-04 16:30"` durumundan `"501 bar • 2 gecmis • 2026-11-20 06:00"` durumuna ilerledi (`to_ms=1796401800000` ve `to_ms=1795778100000` istekleri HTTP 200 döndü).
    - `PineWorkerEngine` üzerinde geçerli `EMA 20/50 Crossover` stratejisi 1502 bar üzerinde çalıştı (`Net PnL: -0.01`, `Equity: 9999.99`, `W / L: 3 / 14`, `Max DD: 0.01`, `Islem: 18`); bilerek hatalı Pine Script (`plot(nonexistent_symbol_xyz + )`) için `"Failed to transpile Pine Script version 5: Unexpected token RPAREN ')' at 3:32"` derleme hatası yakalanıp arayüzde gösterildi.
- [x] **FAZ 3 — `chart_bridge.py` + `internal_routes.py` + `vela_mcp_server.py` + `.agents/mcp_config.json` + `ActionDispatcher.ts` + `ChartContextBuilder.ts` + `test_rpc_bridge.py`** *(Tamamlandı: 2026-12-12)*
  - **Backend RPC Köprüsü & MCP SDK (`mcp>=2.0.0`, `mcp-2.3.0`):**
    - [`backend/app/chart_bridge.py`](backend/app/chart_bridge.py): Tek-worker async WebSocket oturum yönetimi (`ChartBridge`) ve `requestId` tabanlı `asyncio.Future` korelasyonu (`send_action`, `handle_message`, timeout ve disconnect hataları).
    - [`backend/app/internal_routes.py`](backend/app/internal_routes.py) ve [`backend/app/main.py`](backend/app/main.py): Yalnızca localhost + `X-Internal-Token` ile korunan `/internal/chart/status`, `/internal/chart/action`, `/internal/chart/context` uçları ile `/ws/chart/rpc` WebSocket ucu eklendi (`/api/health` içine `chart_rpc_connected` eklendi).
    - [`backend/mcp_server/vela_mcp_server.py`](backend/mcp_server/vela_mcp_server.py): `mcp.server.mcpserver.MCPServer` (`vela-chart`) ile 12 MCP aracının (`get_chart_context`, `list_mt5_symbols`, `get_mt5_symbol_info`, `get_mt5_bars`, `add_timeline_mark`, `clear_ai_marks`, `add_chart_drawing`, `clear_ai_drawings`, `run_strategy_script`, `remove_script`, `get_strategy_report`, `set_chart_symbol_timeframe`) şemaları tanımlandı ve MT5/RPC çağrıları FastAPI köprüsüne yönlendirildi.
    - [`.agents/mcp_config.json`](.agents/mcp_config.json): Windows Python yolu (`C:\Users\Asus\AppData\Local\Programs\Python\Python312\python.exe`) ile `vela-chart` MCP sunucusu yapılandırıldı.
  - **Frontend RPC & Bağlam Katmanı:**
    - [`frontend/src/providers/Mt5Provider.ts`](frontend/src/providers/Mt5Provider.ts): Sembol+TF bazlı sıralı OHLCV önbelleği (`getCachedBars`, `mergeBars`).
    - [`frontend/src/engine/PineManager.ts`](frontend/src/engine/PineManager.ts): `getStrategyReport(scriptId)` (strateji metrikleri ve son 20 işlem).
    - [`frontend/src/context/ChartContextBuilder.ts`](frontend/src/context/ChartContextBuilder.ts): `computeAtr14`, `detectSwings` ve `buildChartContext` (son 150 bar, görünür/yüklü aralık, indikatörler, AI/kullanıcı çizimleri ve işaretler).
    - [`frontend/src/engine/ActionDispatcher.ts`](frontend/src/engine/ActionDispatcher.ts), [`frontend/src/engine/ChartRpcClient.ts`](frontend/src/engine/ChartRpcClient.ts) ve [`frontend/src/App.tsx`](frontend/src/App.tsx): Zaman/fiyat halüsinasyon doğrulaması, `props: { source: 'ai' }` / `group: 'ai'` izolasyonu, otomatik yeniden bağlanan `/ws/chart/rpc` istemcisi ve üst çubukta `RPC` durum rozeti eklendi.
  - **Doğrulama Çıktıları:**
    - `C:\Users\Asus\AppData\Local\Programs\Python\Python312\python.exe -m pytest backend/tests/test_rpc_bridge.py backend/tests/test_mt5_smoke.py -v`: `12 passed in 2.72s` (`test_rpc_bridge.py` 6/6, `test_mt5_smoke.py` 6/6; eksik token → `401`, hatalı token → `403`, uçtan uca `/ws/chart/rpc` korelasyonu, Node v26 üzerinden gerçek `ActionDispatcher.ts` koordinat doğrulaması ve `source: "ai"`/`group: "ai"` izolasyonu, 12 MCP aracının şema yüklemesi, `.agents/mcp_config.json` doğrulaması geçti).
    - `frontend/` (`npx.cmd tsc --noEmit` ve `npm.cmd run build`): `0` hata (`dist/assets/index-BoV2AIIU.js`, `3,900.54 kB`, `built in 758ms`).
- [x] **FAZ 4 — `agy_runner.py` + `ai_routes.py` + `AiChatPanel.tsx` + `DebugDrawer.tsx` + Öz-Düzeltme Döngüsü ve 3 Canlı Senaryo** *(Tamamlandı: 2026-12-12)*
  - **Backend `agy` CLI & Telemetri Katmanı:**
    - [`backend/app/prompts/vela_agent_system.md`](backend/app/prompts/vela_agent_system.md): Türkçe sistem istemi, yalnızca `vela-chart` MCP araçları kuralı, UTC ms koordinat kuralları, Pine Script v5 / PineTS uyumluluk kuralları ve en fazla 3 denemelik öz-düzeltme döngüsü eklendi.
    - [`backend/app/agy_runner.py`](backend/app/agy_runner.py): Resmi `agy` CLI ikilisini `stream-json` NDJSON protokolüyle (`--output-format stream-json --model <id> [--effort <effort>] [--conversation <id>] --disable-slash-commands --dangerously-skip-permissions -p <prompt>`) çalıştıran, model önayarlarını sunan (`gemini-4-neon-low/medium/high`, `claude-sonnet-5-5-medium`, `claude-opus-5-5-high`) ve Stop çağrısında Windows süreç ağacını `taskkill /F /T /PID` ile temiz sonlandıran `AgyRunner` yazıldı.
    - [`backend/app/telemetry.py`](backend/app/telemetry.py), [`backend/app/ai_routes.py`](backend/app/ai_routes.py), [`backend/app/chart_bridge.py`](backend/app/chart_bridge.py), [`backend/app/internal_routes.py`](backend/app/internal_routes.py), [`backend/app/mt5_routes.py`](backend/app/mt5_routes.py), [`backend/mcp_server/vela_mcp_server.py`](backend/mcp_server/vela_mcp_server.py) ve [`backend/app/main.py`](backend/app/main.py): `/ws/ai/chat`, `/ws/debug/stream`, `/api/ai/*`, `/api/debug/events`, aktif sekme RPC odak yönlendirmesi (`mark_active` / `focus`), MCP `X-Internal-Token` dosya aktarımı (`backend/data/.internal_token`) ve MCP/MT5/AGY canlı telemetri akışı eklendi.
  - **Frontend AI Sohbet & DebugDrawer:**
    - [`frontend/src/components/AiChatPanel.tsx`](frontend/src/components/AiChatPanel.tsx), [`frontend/src/components/DebugDrawer.tsx`](frontend/src/components/DebugDrawer.tsx), [`frontend/src/engine/ChartRpcClient.ts`](frontend/src/engine/ChartRpcClient.ts), [`frontend/src/App.tsx`](frontend/src/App.tsx), [`frontend/src/index.css`](frontend/src/index.css): Akan sohbet paneli, model seçici, Durdur butonu, opsiyonel PNG ekran görüntüsü eki, gönderimde aktif sekme `claimFocus()` bildirimi ve `Tumu / MCP / agy / MT5` filtreli alt `DebugDrawer` eklendi.
  - **Doğrulama Çıktıları:**
    - `C:\Users\Asus\AppData\Local\Programs\Python\Python312\python.exe -m pytest backend/tests/test_mt5_smoke.py backend/tests/test_rpc_bridge.py backend/tests/test_agy_runner.py -v`: `16 passed in 2.73s` (`build_agy_command` `-p` sıralaması, ilk/devam turu istemi, `AgyRunner.stop` süreç sonlandırma, `/api/ai/models`, `/api/debug/events`, `.internal_token`).
    - `frontend/` (`npx.cmd tsc --noEmit` ve `npm.cmd run build`): `0` hata (`dist/assets/index-DTvjS4xR.js`, `3,914.59 kB`, `built in 762ms`).
    - **Canlı 3 Senaryo Doğrulaması (`http://127.0.0.1:5173/`, `AUDUSD.r · 1h`, model `gemini-4-neon-low`):**
      - *Senaryo 1 (MTF Analiz & Destek/Direnç Çizimi):* `DebugDrawer` `MCP` sekmesinde `get_chart_context` (`OK`), `get_mt5_bars` x2 (`OK`, 1H `150` bar ve 4H `100` bar) ve `add_chart_drawing` x4 (`OK`) doğrulandı; 3 bölge kutusu ve 1 yatay direnç çizgisi hem grafik üzerinde hem Vela `Object tree` içinde görüntülendi.
      - *Senaryo 2 (RSI + EMA Strateji & Backtest):* `DebugDrawer` `MCP` sekmesinde `run_strategy_script` (`OK`, `129.5ms`, `5,008` bar) ve `get_strategy_report` (`OK`, `2.2ms`) doğrulandı; AI backtest metriklerini (`$10,000.00 -> $9,852.25`, `44` işlem, `13.64%` win rate, PF `0.66`, MaxDD `1.73%`) Türkçe yorumladı.
      - *Senaryo 3 (AI Çizim İzolasyonu):* Öncesinde Vela sol araç çubuğundan eklenen manuel `Horizontal Line` (~`0.6601`) korunurken `clear_ai_drawings` (`OK`, `3.5ms`) yalnızca 4 AI çizimini (`dw-2`..`dw-5`) temizledi; manuel çizimin grafikte ve `Object tree` içinde kaldığı doğrulandı.
- [x] **FAZ 5 — `frontend/dist` Statik Servis + Windows `start.ps1` + `README.md`** *(Tamamlandı: 2026-12-12)*
  - **Üretim Derlemesi & FastAPI Statik Servis:**
    - [`backend/app/main.py`](backend/app/main.py): Tüm `/api/*`, `/internal/*` ve `/ws/*` yönlendiricilerinden sonra `frontend/dist` (`StaticFiles(directory=..., html=True)`) bağlandı; `/api/health` çıktısına `frontend_built` eklendi ve `dist` eksikliğinde `503` bilgilendirme yanıtı tanımlandı.
    - `frontend/` (`npx.cmd tsc --noEmit` ve `npm.cmd run build`): `0` hata (`dist/index.html` `0.48 kB`, `dist/assets/index-DJfb8UlO.css` `12.09 kB`, `dist/assets/index-DTvjS4xR.js` `3,914.59 kB`, `built in 861ms`).
  - **Windows Başlatıcı (`start.ps1`) & Dokümantasyon (`README.md`):**
    - [`start.ps1`](start.ps1): Windows PowerShell 5.1 uyumlu olarak Python (`3.12.4`), `agy --version` (`1.5.29`), canlı MetaTrader 5 (`mt5.initialize()`), `INTERNAL_TOKEN` senkronizasyonu (`.env`, `backend/data/.internal_token`, `.agents/mcp_config.json` UTF-8 BOM'suz), `frontend/dist` kontrolü/`-Rebuild`, `-CheckOnly`, `-NoBrowser` ve `uvicorn app.main:app --workers 1` + tarayıcı açılışı eklendi.
    - [`README.md`](README.md): Mimari özet, sistem gereksinimleri, kurulum, günlük `.\start.ps1` kullanımı, `.env` ve `INTERNAL_TOKEN` senkronizasyonu, 12 MCP aracı, testler ve sorun giderme rehberi yazıldı.
  - **Doğrulama Çıktıları:**
    - `powershell -NoProfile -ExecutionPolicy Bypass -File ".\start.ps1" -CheckOnly`: exit `0` (`Python 3.12.4`, `agy CLI: 1.5.29`, `MT5 OK: FP Markets MT5 Terminal`, `INTERNAL_TOKEN` senkronizasyonu ve `frontend/dist/index.html` doğrulandı; `TOKEN_SYNC_EQUAL: True BACKEND_URL: http://127.0.0.1:8000`).
    - `C:\Users\Asus\AppData\Local\Programs\Python\Python312\python.exe -m pytest backend/tests/test_mt5_smoke.py backend/tests/test_rpc_bridge.py backend/tests/test_agy_runner.py backend/tests/test_production_serve.py -v`: `17 passed in 2.87s`.
    - **Canlı Üretim Doğrulaması (`http://127.0.0.1:8000/`, ayrı Node/Vite süreci olmadan `.\start.ps1 -NoBrowser` üzerinden):**
      - `/api/health`: `status="ok"`, `mt5_connected=true`, `tz_offset_hours=2.0`, `workers=1`, `frontend_built=true`.
      - Tarayıcıda Vela `AUDUSD.r · MT5 · 1h` canlı mum grafiği (`500 bar`), `AI Asistan` model seçicisi (`Dengeli — Gemini 4 Neon Medium` dahil 5 model, `agy hazir`), `MT5 Bagli` / `RPC Bagli` durumları ve `Debug & Telemetri` (`MT5 (3)`: `/api/mt5/bars 4.9ms`, `/api/mt5/symbol-info 1.7ms`, `/api/mt5/symbols 14.8ms count=933`) 0 konsol/ağ hatasıyla doğrulandı; test sonunda port `8000` temiz kapatıldı (`PORT_8000_OPEN:False`).

- [x] **GÜNCELLEME 1–4 — Vela Native UI & Yerleşik AI Alanı + Derin MT5 Geçmişi + Canlı Bid/Ask & Spread + Sıfır-Onaylı Oto AI** *(Tamamlandı: 2026-12-12)*
  - **1. Vela Native Arayüz & Yerleşik AI Paneli (`registerSidePanel` + `@luxalgo/vela-ui/ai-*`):**
    - Özel React sarmalayıcıları (`WatchlistPanel.tsx`, `ScriptLibrary.tsx`, `DebugDrawer.tsx`, `AiChatPanel.tsx`, `App.css`) kaldırıldı.
    - [`frontend/src/adapters/AiSidePanel.ts`](frontend/src/adapters/AiSidePanel.ts): `VelaWorkspace` `sidebar: true` slotuna `ai-assistant` yan paneli doğrudan `@luxalgo/vela-ui/ai-*` bileşenleriyle (`createAiConversation`, `createAiMessage`, `createAiResponse`, `createAiPromptInput`, `createAiModelSelector`, `createAiTool`) bağlandı; `PanelDock.refresh()` sırasında `ctx.chart` henüz oluşmadığı için `onChart(nextChart)` ile güvenli başlatma düzeltildi.
    - [`backend/app/agy_runner.py`](backend/app/agy_runner.py) ve [`backend/app/ai_routes.py`](backend/app/ai_routes.py): `agy models` üzerinden dinamik model keşfi (60s önbellek, `-low`/`-medium`/`-high`/`-xhigh`/`-none`/`-max` son ekli modellerde `--effort` bayrağının atlanması) eklendi.
  - **2. MT5 Derin Geçmiş (Kesintisiz Geriye Kaydırma):**
    - [`backend/app/mt5_client.py`](backend/app/mt5_client.py) & [`backend/app/mt5_routes.py`](backend/app/mt5_routes.py): Tek `threading.Lock()` + `--workers 1`, her sorguda `mt5.symbol_select(symbol, True)`, `to_ms` öncesi ≥1s geri düşülerek `mt5.copy_rates_from` çağrısı, duplicate temizliği, kesin artan sıra, kilit bırakarak 2× `0.4s` retry, `X-MT5-Has-More` başlığı ve varsayılan `limit=3000` (`max=5000`).
    - [`frontend/src/providers/Mt5Provider.ts`](frontend/src/providers/Mt5Provider.ts) & [`frontend/src/components/WorkspaceShell.tsx`](frontend/src/components/WorkspaceShell.tsx): `50000` bar önbelleği, `viewport:changed` üzerinde sol kenar ilk ~%15 / 150 bar eşiğinde in-flight kilitli otomatik `barsLoaded + 3000` geriye yükleme ve `En eski MT5 barına ulaşıldı` durumu.
  - **3. MT5 Canlı Bid/Ask Çizgileri ve Spread Desteği:**
    - Her bar JSON nesnesine `"spread": int(row["spread"])` eklendi; `/ws/mt5/stream` `bar` olayının ardından değişim bazlı `{ type: "tick", bid, ask, spread_points, spread_price, digits, time_ms }` yayını yapıyor.
    - [`frontend/src/adapters/Mt5Indicators.ts`](frontend/src/adapters/Mt5Indicators.ts): Varsayılan açık, AI temizliğinden izole `mt5.bidask` (`legend: false` `PriceLine`), açılıp kapatılabilen `mt5.spread` histogram alt paneli, canlı `mt5-live-hud` (`Bid | Ask | Spread`) ve crosshair mum `Bar Spread` değeri.
  - **4. Sıfır-Onaylı Oto AI (`publish_trade_signal`, `list_trade_signals`, `clear_ai_signals`):**
    - [`backend/app/trade_signals.py`](backend/app/trade_signals.py), [`backend/app/storage.py`](backend/app/storage.py), [`backend/app/internal_routes.py`](backend/app/internal_routes.py), [`backend/mcp_server/vela_mcp_server.py`](backend/mcp_server/vela_mcp_server.py) (15 MCP aracı) ve [`backend/app/prompts/vela_agent_system.md`](backend/app/prompts/vela_agent_system.md): Yön geometrisi + `15 * ATR(14)` + spread düşülmüş Net R:R guardrail'leri, SQLite `trade_signals` kalıcılığı ve yerel `PENDING -> ACTIVE -> TP1/TP2/SL` paper-trade takibi (gerçek MT5 emri gönderilmez).
    - [`frontend/src/engine/ActionDispatcher.ts`](frontend/src/engine/ActionDispatcher.ts): `render_trade_signal` için Vela `HorizontalRay` şemasına uygun olarak `hray` çizimlerinde **1 anchor** kullanıldı ve 0 overlay oluşursa açık `ok: false` hatası dönecek şekilde düzeltildi.
  - **Doğrulama Çıktıları:**
    - `frontend/`: `npx.cmd tsc --noEmit` ve `npm.cmd run build` → `0` hata (`dist/index.html 0.48 kB`, `dist/assets/index-B1rZUSEw.css 4.87 kB`, `dist/assets/index-BI90ako6.js 4,002.48 kB`, `built in 821ms`).
    - `C:\Users\Asus\AppData\Local\Programs\Python\Python312\python.exe -m pytest backend/tests/ -v` → **`20 passed in 5.84s`** (`test_update_verification.py`: gerçek FP Markets MT5 üzerinde 3 ardışık sayfa geriye pagination & hafta sonu→Cuma geçişi & `spread` alanı, `/ws/mt5/stream` `bar`+`tick`, `publish_trade_signal` guardrail'leri ve `PENDING -> ACTIVE -> TP1/SL` yaşam döngüsü).
    - **Canlı Tarayıcı Doğrulaması (`http://127.0.0.1:8000/`):**
      - Vela yerel arayüzü, `AI Asistan` yan paneli (`agy hazır`, `Gemini 4 Hydrogen (Low)`), `mt5-live-hud` (`Bid: 0.65183 | Ask: 0.65285 | Spread: 102 pts`), crosshair `Bar Spread` (`16 pts`), `MT5 Spread` alt paneli ve derin sola kaydırma (`3000 bar • 2026-06-21 22:00` → `5438 bar • 2026-01-29 07:00 • En eski MT5 barına ulaşıldı`) doğrulandı.
      - **MOD 1** (*"EMA 20/50 kesişim stratejisi yaz"*): Onay sormadan `EMA 20/50 Kesişim Stratejisi (ind-3)` grafiğe eklendi ve backtest metrikleri döndürüldü.
      - **MOD 2** (*"Sadece grafiği analiz et ve long veya short sinyal üret"*): Pine Script eklenmeden (`Volume · 1.74K · AUDUSD.r · 1h` korundu) hem `AI Asistan` sinyal kartı (`sig-72441a2b95d0`, `SHORT · AUDUSD.r · 60 · ACTIVE`, `Entry: 0.65183`, `SL: 0.6548`, `TP1: 0.6485 / TP2: 0.646`, `Net R:R: 0.778 (102 pts)`) hem de grafik üzerinde ve `Object tree` içinde **4 görsel çizim** (`Rectangle — SL 0.6548`, `Rectangle — TP1 0.6485`, `Horizontal Ray — SHORT @ 0.65183 | Net R:R 0.778`, `Horizontal Ray — TP2 0.646`) doğrulandı.
      - **`AI sinyallerini temizle`:** Yalnızca 1 sinyal kartı ve 4 AI sinyal çizimi kaldırıldı (`GET /api/signals?limit=20` → `{"signals":[],"count":0}`); canlı `Bid/Ask` çizgileri ve manuel `Horizontal Line` (`~0.6570`) korundu (`0` başarısız ağ isteği).
