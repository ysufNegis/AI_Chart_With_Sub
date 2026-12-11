# PROJE ŞARTNAMESİ: Yerel Vela Chart + MetaTrader 5 + Antigravity CLI AI Trading Terminali

Sen kıdemli bir full-stack ve nicel finans (quant) yazılım mimarısın. Günlük ve sürekli kullanıma uygun, tamamen yerel (Windows) çalışan, yüksek performanslı bir **Vela Chart + MetaTrader 5 + AI Ajan Trading Terminali** inşa edeceksin.

**Temel kural:** API imzası uydurma, tahmin yürütme, hiçbir yerde `TODO` veya boş stub bırakma. Tüm kararları yüklü paketlerin gerçek dosyalarına dayandır.

---

## 1. TEMEL HEDEF VE KATI KISITLAR

1. **Grafik Motoru:** Açık kaynaklı `@luxalgo/vela`, `@luxalgo/vela/workspace`, `@luxalgo/vela-ui` ve tarayıcı içi Pine Script yürütme için Web Worker tabanlı `@luxalgo/vela-pinets` (`PineWorkerEngine`) kullanılacak.
2. **Piyasa Verisi ve Semboller:** Tüm sembol listesi, geçmiş OHLCV barları, canlı mum güncellemeleri ve enstrüman bilgileri yerel çalışan **MetaTrader 5 (`MetaTrader5` Python paketi)** terminalinden çekilecek.
3. **AI Ajanı ve Google Aboneliği Uyumu (KRİTİK KURAL):**
   - `google-antigravity` Python SDK'sı KULLANILMAYACAK (kişisel Google AI Pro/Ultra aboneliği OAuth'unu desteklemez).
   - Sistem kasasından (keyring) OAuth token çıkarma, tersine mühendislik veya yetkisiz model proxy'si KESİNLİKLE YAPILMAYACAK.
   - AI altyapısı yalnızca **resmi, değiştirilmemiş `agy` CLI ikilisi** (`agy acp` veya `agy -p --output-format stream-json` / kalıcı stream modu) ve yerel **Python MCP Sunucusu (`vela_mcp_server.py`)** üzerinden kurulacak.
4. **Platform:** Windows (PowerShell + Python + Node.js/TypeScript + yerel MT5 terminali).
5. **Sürekli Kullanım:** Yeniden bağlanabilen (auto-reconnect), sohbetleri/scriptleri/watchlist'i/düzenleri SQLite ile kalıcı kaydeden ve tek komutla (`start.ps1`) başlatılabilen bir masaüstü web uygulaması olacak.

---

## 2. HEDEF KLASÖR YAPISI

```text
vela-mt5-ai-terminal/
├── backend/
│   ├── app/
│   │   ├── main.py                 # FastAPI giriş noktası, lifespan (MT5 init/shutdown), static serve
│   │   ├── config.py               # .env ayarları, port, internal token, timezone offset
│   │   ├── mt5_client.py           # Thread-safe MT5 sarmalayıcı (Lock + reconnect + TZ düzeltme)
│   │   ├── mt5_routes.py           # REST (/api/mt5/*) ve Canlı Bar WS (/ws/mt5/stream)
│   │   ├── chart_bridge.py         # Browser WS oturum yöneticisi + Request/Response RPC Futures
│   │   ├── agy_runner.py           # Resmi agy CLI subprocess yöneticisi (stream + model seçimi + kill)
│   │   ├── ai_routes.py            # Sohbet WS (/ws/ai/chat) + bağlam özeti + görsel snapshot
│   │   ├── internal_routes.py      # Yalnızca localhost + INTERNAL_TOKEN ile MCP'nin çağırdığı RPC uçları
│   │   ├── storage.py              # SQLite: sohbet geçmişi, kayıtlı Pine scriptler, watchlist, düzenler
│   │   └── prompts/
│   │       └── vela_agent_system.md # Türkçe sistem istemi + PineTS sözdizimi kuralları
│   ├── mcp_server/
│   │   └── vela_mcp_server.py      # FastMCP tabanlı yerel MCP sunucusu (Grafik + MT5 araçları)
│   ├── tests/
│   │   ├── test_mt5_smoke.py       # Faz 1 doğrulama testleri
│   │   └── test_rpc_bridge.py      # Faz 3 doğrulama testleri
│   └── requirements.txt
├── frontend/
│   ├── src/
│   │   ├── providers/
│   │   │   └── Mt5Provider.ts      # Vela DataProvider implementasyonu (REST + WS)
│   │   ├── engine/
│   │   │   ├── PineManager.ts      # PineWorkerEngine yöneticisi, derleme hatası & backtest raporu yakalama
│   │   │   └── ActionDispatcher.ts # Backend'den gelen chart_action komutlarını doğrula, uygula ve ACK dön
│   │   ├── context/
│   │   │   └── ChartContextBuilder.ts # Son N bar + teknik özet (ATR, swingler, görünür aralık, açık çizimler)
│   │   ├── components/
│   │   │   ├── WorkspaceShell.tsx  # Vela çoklu grafik alanı, üst araç çubuğu, sembol/TF seçici
│   │   │   ├── AiChatPanel.tsx     # Sağ AI sohbet paneli, canlı stream, model seçici, tool rozetleri, stop
│   │   │   ├── ScriptLibrary.tsx   # AI veya kullanıcı scriptlerini kaydet/yükle/düzenle/kaldır
│   │   │   ├── WatchlistPanel.tsx  # MT5 sembol arama, favori listesi, anlık bid/ask/spread
│   │   │   └── DebugDrawer.tsx     # Ham agy olayları, MCP çağrı logları, MT5 gecikme monitörü
│   │   └── App.tsx
│   └── package.json
├── .agents/
│   └── mcp_config.json             # agy CLI için vela-chart MCP yapılandırması
├── start.ps1                       # Tek komutla Windows başlatıcı (kontroller + sunucu + tarayıcı)
├── ARCHITECTURE_NOTES.md           # Faz 0'da tespit edilen gerçek SDK/CLI imzaları
├── PROGRESS.md                     # Faz takip ve test sonuçları
└── README.md
```

---

## 3. KRİTİK MÜHENDİSLİK İNCELİKLERİ

### A. MetaTrader 5 ↔ Vela Veri Köprüsü
1. **Tek Worker & Thread-Safety:** Uvicorn kesinlikle `--workers 1` ile çalışmalı; `mt5_client.py` içindeki tüm MT5 çağrıları tek bir `threading.Lock()` (veya `ThreadPoolExecutor(max_workers=1)`) üzerinden geçmelidir.
2. **Lifespan ve Reconnect:** `mt5.initialize()` FastAPI `lifespan` açılışında, `mt5.shutdown()` kapanışında çağrılır. Bağlantı koparsa istek anında otomatik re-init denenir.
3. **Market Watch Zorunluluğu:** Her bar/tick isteğinden önce `mt5.symbol_select(symbol, True)` çağrılır; başarısızsa `404` dönülür.
4. **Özel Karakterli Semboller:** `XAUUSD.r`, `EURUSD.m`, `#US100`, `BTC/USD` gibi semboller URL path yerine **query parametresi** ile taşınır:
   - `GET /api/mt5/bars?symbol=XAUUSD.r&timeframe=5m&limit=1500&to_ms=...`
   - `WS /ws/mt5/stream?symbol=XAUUSD.r&timeframe=5m`
5. **Zaman Damgası ve Saat Dilimi Düzeltmesi:**
   - MT5 bar zamanları saniye ve broker saatindedir; Vela UTC epoch **milisaniye** (`* 1000`) bekler.
   - `mt5_client.py`, broker sunucu saat farkını (`symbol_info_tick` zamanı ile yerel UTC farkını en yakın 30 dakikaya yuvarlayarak) otomatik hesaplamalı ve `.env` içindeki `MT5_TZ_OFFSET_HOURS=auto` (veya sayısal saat) ayarıyla ezilebilmelidir.
6. **Hacim Fallback:** `real_volume > 0` ise `real_volume`, değilse `tick_volume`.
7. **Canlı Akışta Bar Rollover Garantisi:**
   - ~250 ms aralıkla `copy_rates_from_pos(symbol, tf, 0, 2)` okunur.
   - Yeni bar açıldığında (`rates[-1]["time"] > last_bar_time`), önce kapanan barın (`rates[-2]`) son hali, sonra yeni bar (`rates[-1]`) gönderilir. Bar değişmediyse paket atılmaz.
8. **Geçmişe Kaydırma (Pagination):** `to_ms` geldiğinde broker saatine çevrilip `mt5.copy_rates_from(symbol, tf, dt_to, limit)` çağrılır; duplicate bar olmadan artan zaman sıralı dönülür.

### B. `agy` CLI ↔ MCP Sunucusu ↔ FastAPI ↔ Tarayıcı RPC Köprüsü
1. **Internal RPC Güvenliği:** FastAPI yalnızca `127.0.0.1` üzerinde açılışta üretilen `INTERNAL_TOKEN` (`X-Internal-Token` başlığı) ile korunan `/internal/chart/*` uçları sunar. Token eksik/hatalıysa `401/403` döner.
2. **Request/Response Korelasyonu (ACK):**
   - `vela_mcp_server.py` bir araç çağrısında FastAPI `/internal/chart/action` ucuna POST atar.
   - FastAPI benzersiz `requestId` ve `asyncio.Future` üretip tarayıcıya WS üzerinden `{ type: "chart_action", requestId, action, payload }` yollar.
   - Tarayıcıdaki `ActionDispatcher.ts` işlemi Vela üzerinde yürütüp `{ type: "action_result", requestId, ok, data, error }` döner.
   - FastAPI `Future`'ı çözer (15 sn timeout) ve sonucu MCP sunucusuna, o da `agy`'ye araç çıktısı olarak verir.
3. **Otomatik Pine Script Öz-Düzeltme Döngüsü:**
   - `run_strategy_script`, kodu `PineWorkerEngine` (Web Worker) içinde derler.
   - Hata çıkarsa tarayıcı `ok: false, error: "<tam hata ve satır>"` döner; `agy` hatayı okuyup kodu kendi düzeltir (en fazla 3 deneme).
   - Başarılı olursa strateji performans metrikleri (işlem sayısı, kazanç oranı, net kâr, profit factor, max drawdown) `data` içinde geri döner.
4. **Koordinat Halüsinasyon Doğrulaması:**
   - `ActionDispatcher.ts`, gelen çizim/işaretlerdeki `time` ve `price` değerlerini grafiğin yüklü zaman ve fiyat aralığına göre kontrol eder; geçersizse çizimi basmadan açıklayıcı `ok: false` döner.
5. **AI Katman İzolasyonu:**
   - AI'ın eklediği tüm çizim ve işaretler `source: "ai"` etiketiyle takip edilir. "AI çizimlerini temizle" dendiğinde kullanıcının elle yaptığı çizimler silinmez.

### C. MCP Araçları (`vela_mcp_server.py`)
- `get_chart_context()` → Aktif sembol, TF, görünür zaman/fiyat aralığı, son 150 bar özeti, ATR(14), son swing tepe/dipleri, açık indikatörler ve mevcut çizimler.
- `list_mt5_symbols(query: str, only_visible: bool = False)` → MT5 sembol araması.
- `get_mt5_symbol_info(symbol: str)` → Bid, ask, spread, digits, point, tick_value, contract_size.
- `get_mt5_bars(symbol: str, timeframe: str, count: int = 200)` → Çoklu zaman dilimi (MTF) analizi (max 500 bar).
- `add_timeline_mark(time_ms: int, label: str, color: str, text: str)` → İşaret ekler.
- `clear_ai_marks()` → Yalnızca AI işaretlerini siler.
- `add_chart_drawing(drawing_type: str, points: list[dict], style: dict | None = None, label: str | None = None)` → Destek/direnç, trend çizgisi, kanal, bölge çizer.
- `clear_ai_drawings()` → Yalnızca AI çizimlerini siler.
- `run_strategy_script(title: str, code: str, script_type: str = "pine")` → `PineWorkerEngine` üzerinde çalıştırır; hata veya backtest raporu döner.
- `remove_script(script_id: str)` → İndikatör/stratejiyi kaldırır.
- `get_strategy_report(script_id: str)` → Aktif stratejinin güncel backtest metriklerini ve son 20 işlemini döner.
- `set_chart_symbol_timeframe(symbol: str, timeframe: str)` → Grafiğin sembol veya TF'sini değiştirir.

### D. `agy` CLI Oturum Yönetimi, Kota Kontrolü ve İptal
1. **Protokol Seçimi (Faz 0'da Doğrulanacak):**
   - Öncelik 1: `agy acp` (JSON-RPC üzerinden kalıcı çok turlu oturum, akış ve temiz iptal).
   - Öncelik 2: Kalıcı `--input-format stream-json --output-format stream-json` veya oturum devam ettirme ile `-p --output-format stream-json`.
2. **Model Seçici (Kota Koruması):** AI sohbet panelinde model seçici (varsayılan / hafif hızlı model / yüksek akıl yürütme) bulunsun ve `agy_runner.py` bunu `agy`'nin desteklediği model bayrağıyla iletsin; böylece basit grafik sorularında ağır kota harcanmasın.
3. **İptal (Stop Generation):** Durdur butonuna basıldığında backend aktif `agy` sürecini/isteğini Windows'ta süreç ağacıyla birlikte temiz şekilde sonlandırmalıdır.
4. **Bağlam Optimizasyonu:** 10.000 barı prompt'a gömme; mesajla birlikte hafif özet yolla, detaylı veriyi `agy` MCP araçlarıyla çeksin.
5. **Opsiyonel Grafik Görüntüsü (Snapshot):** Sohbet panelindeki anahtar açıkken grafik canvas PNG olarak geçici dosyaya kaydedilip `agy` istemine eklenir.

---

## 4. FAZLI GELİŞTİRME PLANI

- **FAZ 0:** Ortam kontrolü, Vite + React + TS ve `@luxalgo/*` kurulumu, `node_modules/@luxalgo/*` `.d.ts` imzalarının ve `agy` protokolünün çıkarılarak `ARCHITECTURE_NOTES.md` ve `PROGRESS.md` dosyalarının yazılması.
- **FAZ 1:** Python Backend + thread-safe MT5 veri servisi + SQLite storage + `test_mt5_smoke.py`.
- **FAZ 2:** Vela Workspace + `Mt5Provider` + Watchlist + `PineManager` (`PineWorkerEngine`) + `ScriptLibrary`.
- **FAZ 3:** `chart_bridge.py` + `internal_routes.py` + `vela_mcp_server.py` + `.agents/mcp_config.json` + `ActionDispatcher.ts` + `ChartContextBuilder.ts` + `test_rpc_bridge.py`.
- **FAZ 4:** `agy_runner.py` + `ai_routes.py` + `AiChatPanel.tsx` + `DebugDrawer.tsx` + öz-düzeltme döngüsü ve 3 uçtan uca canlı senaryo.
- **FAZ 5:** `frontend/dist` derlemesinin FastAPI'den servis edilmesi + Windows `start.ps1` + `README.md`.