<div align="center">

<p><strong>🇹🇷 Türkçe</strong> | <a href="README.en.md">🇬🇧 English</a></p>

<img src="docs/images/negischart-banner.jpg" alt="NegisChart — Ücretsiz Pro Grafik, Bağımsız Aracı Kurum Verisi ve API Key'siz AI Trading Terminali" width="100%" />

# NegisChart

**TradingView seviyesinde tüm grafik & Pine Script özellikleri tamamen ücretsiz. Kendi aracı kurum verinizle MT5'e bağımlı olmadan analiz yapın. FastAPI + `agy` (Antigravity CLI) + MCP ile API Key ödemeden, yalnızca aboneliğinizle grafik üzerinde AI analizi ve strateji geliştirin.**

[![Python 3.12+](https://img.shields.io/badge/Python-3.12+-3776AB?logo=python&logoColor=white)](#sistem-gereksinimleri)
[![FastAPI](https://img.shields.io/badge/FastAPI-Backend-009688?logo=fastapi&logoColor=white)](#mimari-ve-dolaylı-api-akışı)
[![TypeScript](https://img.shields.io/badge/TypeScript-Frontend-3178C6?logo=typescript&logoColor=white)](#kurulum)
[![MCP](https://img.shields.io/badge/MCP-12_Araç-089981)](#mcp-araçları-ve-ai-modelleri)

</div>

---

## Neden NegisChart? (3 Temel Fark)

### 1. TradingView'daki Bütün Özellikler — Tamamen Ücretsiz
- Çoklu grafik düzenleri, gelişmiş mum/çubuk/alan stilleri, derin geçmiş yükleme (geriye kaydırdıkça otomatik 5.000'er bar zincirleme yükleme), çizim araç çubuğu (`trendline`, `ray`, `box`, `fibretracement`, `hline`, `vline`), replay modu ve yerleşik **Pine Script v5 (`PineWorkerEngine`)** strateji/indikatör çalıştırıcısı ile backtest raporları — herhangi bir ücretli abonelik kısıtlaması olmadan yerel olarak çalışır.
- *Altyapı Notu:* Grafik ve arayüz çekirdeğinde açık/modern **VelaChart (`@luxalgo/vela` & `@luxalgo/vela-ui`)** altyapısından yararlanılmıştır.

### 2. Kendi Aracı Kurum Verinizle Analiz — MT5'e Bağımlı Olmayan Modüler Veri Katmanı
- Doğrudan kendi broker hesabınızın gerçek zamanlı **Bid / Ask / Spread** ve geçmiş bar verilerini grafiğe taşır.
- Veri katmanı arayüzde soyutlanmış **`DataProvider`** sözleşmesi (`frontend/src/providers/Mt5Provider.ts`) üzerine kuruludur. Bugün MetaTrader 5 ile kutudan çıktığı gibi çalışırken, grafik motoru ve AI ajan katmanı MT5'e sıkı bağlı değildir; aynı arayüzü uygulayan herhangi bir özel veri sağlayıcı (REST/WebSocket, borsa API'si, CSV/Parquet vb.) tak-çalıştır şekilde bağlanabilir.

### 3. API Key Olmadan, Yalnızca Abonelikle Grafik Üzerinde AI (FastAPI + `agy` + MCP)
- Ekstra LLM API anahtarı satın almadan veya dışa bağımlı kalmadan: **FastAPI** içinde çalışan bir subprocess üzerinden resmi **Antigravity CLI (`agy`)** başlatılır ve yerel **MCP (`vela-chart`)** sunucusuna bağlanır.
- Bu dolaylı yerel API köprüsü sayesinde AI ajanı doğrudan grafiğinizi görür, fiyat/spread/ATR bağlamını okur, grafiğe **Entry / Stop-Loss / TP1-TP2** sinyal kutuları çizer veya **Pine Script v5** stratejisi yazıp tarayıcıdaki Web Worker üzerinde derleyip backtest sonucunu sunar.

---

## Uygulama İçi Görünümler

### Terminal Genel Görünümü (Koyu Obsidyen Tema + Canlı MT5 Spread + AI Asistan)
<img src="docs/images/negischart-terminal.png" alt="NegisChart Terminal Genel Görünümü" width="100%" />

### Sohbet Balonları, Araç Adımları ve Çoklu Oturum Yönetimi
<img src="docs/images/negischart-chat-bubbles.png" alt="NegisChart AI Sohbet Balonları" width="100%" />

---

## Mimari ve Dolaylı API Akışı

<img src="docs/images/negischart-architecture.jpg" alt="NegisChart Mimarisi" width="100%" />

```text
Tarayıcı (http://127.0.0.1:8000 — FastAPI tarafından servis edilen frontend/dist)
  ├── VelaChart Motoru + PineWorkerEngine (Web Worker) + DataProvider (MT5 / Özel Sağlayıcı)
  ├── /api/mt5/* & /ws/mt5/stream  ───► FastAPI (--workers 1) ───► MetaTrader5 (tek Lock)
  ├── /ws/chart/rpc                 ◄──► ChartBridge (RPC Futures + ACK)
  └── /ws/ai/chat & /ws/debug/stream ──► AgyRunner (subprocess: agy --output-format stream-json)
                                               │
                                               ▼ (.agents/mcp_config.json)
                                         vela_mcp_server.py (12 MCP Aracı)
                                               │ (X-Internal-Token)
                                               ▼
                                         /internal/chart/* ──► Tarayıcı ActionDispatcher
```

- **Üretim Modunda Tek Sunucu:** `frontend/dist` doğrudan FastAPI (`backend/app/main.py`) üzerinden servis edilir; günlük kullanımda ayrı bir Node.js / Vite süreci çalıştırmak gerekmez.
- **Sıfır-Onaylı Otonom Yönlendirme:** Kullanıcı *"RSI + EMA stratejisi yaz"* dediğinde AI doğrudan kodu derleyip grafiğe ekler ve backtest raporu üretir; *"grafiği analiz et, sinyal üret"* dediğinde ise üst zaman dilimlerini ve spread'i kontrol edip grafiğe TP/SL kutularını çizer.

---

## Öne Çıkan Özellikler

- **Pine Editör & Backtest Raporu:** Satır numaralı yerleşik Pine Script v5 kod editörü, hazır şablonlar ve TradingView/VelaChart uyumlu Strateji Testi sekmesi (Net Kar, Win Rate, Profit Factor, Max Drawdown, Sharpe ve tıklanabilir işlem geçmişi tablosu).
- **Tarihe & Saate Git:** Alt çubuktan `YYYY-AA-GG SS:DD` yazarak grafikte doğrudan o zamana odaklanma (eksik barları otomatik indirir).
- **Canlı Spread & Bar Bazlı Spread:** Üstte canlı Bid/Ask çizgileri, alt HUD şeridinde anlık spread ve imleç altındaki barın tarihsel spread değeri (`mt5.spread` alt paneli dahil).
- **Derin Geçmiş Yükleme:** Geriye doğru kaydırdıkça 5.000 barlık bloklar halinde otomatik zincirleme geçmiş yükleme ve 200.000 bara kadar ön yüz önbelleği.
- **Sohbet Geçmişi, Çoklu Dil (TR/EN) & LAN Erişimi:** `Sohbet` / `Tüm sohbetler` sekmeleriyle SQLite kalıcılığı, üst çubuktan tek tıkla Türkçe/İngilizce geçişi ve aynı yerel ağdaki cihazlardan erişim.

---

## MCP Araçları ve AI Modelleri

Yerel `vela-chart` MCP sunucusu (`backend/mcp_server/vela_mcp_server.py`) `agy` ajanına 12 araç sunar:
- **Bağlam & Piyasa Verisi:** `get_chart_context`, `list_mt5_symbols`, `get_mt5_symbol_info`, `get_mt5_bars`
- **Grafik Çizimi & Sinyal:** `add_chart_drawing`, `clear_ai_drawings`, `add_timeline_mark`, `clear_ai_marks`, `set_chart_symbol_timeframe`
- **Pine Script & Backtest:** `run_strategy_script`, `remove_script`, `get_strategy_report`

---

## Sistem Gereksinimleri

- **İşletim Sistemi:** Windows 10 / 11 (PowerShell 5.1+)
- **Python:** 3.12+ (`MetaTrader5`, `fastapi`, `uvicorn`, `mcp` vb. için)
- **MetaTrader 5:** Windows masaüstü terminali kurulu, açık ve bir broker hesabına giriş yapılmış olmalı *(MT5 dışı özel `DataProvider` kullanılmıyorsa)*
- **Antigravity CLI (`agy`):** Resmi `agy` ikilisi kurulu, `PATH`'e ekli ve abonelikle oturum açılmış olmalı (`agy --version` ile doğrulanır)
- **Node.js (v20+):** Yalnızca ilk kurulumda veya arayüz güncellendiğinde `frontend/dist` paketini derlemek için gerekir.

---

## Kurulum ve Çalıştırma

1. **Python bağımlılıklarını yükleyin:**
   ```powershell
   python -m pip install -r backend\requirements.txt
   ```

2. **Frontend üretim paketini oluşturun:**
   ```powershell
   cd frontend
   npm.cmd install
   npm.cmd run build
   cd ..
   ```

3. **Terminali başlatın:**
   ```powershell
   .\start.ps1
   ```
   `start.ps1` otomatik olarak Python, `agy --version`, MT5 bağlantısı, `INTERNAL_TOKEN` senkronizasyonu (`.env` / `.agents/mcp_config.json`) adımlarını doğrular ve `http://127.0.0.1:8000` adresinde uygulamayı açar.

   ```powershell
   .\start.ps1 -CheckOnly   # Sunucuyu başlatmadan ön kontrolleri çalıştır
   .\start.ps1 -Rebuild     # Başlatmadan önce frontend/dist paketini yeniden derle
   .\start.ps1 -NoBrowser   # Sunucuyu başlat ama tarayıcıyı otomatik açma
   .\start.ps1 -Port 8010   # Farklı port kullan
   ```

---

## Testler

```powershell
python -m pytest backend\tests\test_mt5_smoke.py backend\tests\test_rpc_bridge.py backend\tests\test_agy_runner.py backend\tests\test_production_serve.py -v
```
