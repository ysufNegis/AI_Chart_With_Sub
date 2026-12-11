Mevcut `backend/`, `frontend/`, `PROJECT\_SPEC.md`, `ARCHITECTURE\_NOTES.md` ve `PROGRESS.md` dosyalarını incele.

Çalışan sistemi bozmadan projeyi \*\*Vela'nın kendi yerel arayüzüne (native UI + yerleşik AI alanı)\*\* geçirip aşağıdaki güncellemeleri uygula.



\*\*TEMEL KURAL (SIFIRDAN YAZMA / TAHMİN ETME):\*\*

1\. `@luxalgo/vela`, `@luxalgo/vela/workspace`, `@luxalgo/vela-ui` ve `@luxalgo/vela-pinets` paketlerinin hazır sunduğu hiçbir bileşeni (grafik araç çubuğu, sembol/TF seçici, çizim araçları, tema, script motoru, yerleşik AI alanı/slotu) özel React bileşeni olarak baştan YAZMA.

2\. Kod yazmadan önce `node\_modules/@luxalgo/\*` içindeki gerçek `.d.ts` tip tanımlarını oku; özellikle yerleşik AI paneli/slotu, `DataProvider` pagination/prepend ve fiyat çizgisi/overlay imzalarını `ARCHITECTURE\_NOTES.md` dosyasına ekle.

3\. Mevcut frontend'de Vela'nın zaten verdiği özellikleri kopyalayan gereksiz özel UI sarmalayıcılarını temizle; uygulama yalnızca \*\*Vela'nın kendi arayüzü + 2 ince adaptör (MT5 Adaptörü ve `agy`/MCP AI Adaptörü)\*\* yapısında sadeleşsin.

4\. \*\*Abonelik \& Güvenlik Kuralı:\*\* `google-antigravity` SDK, token çekme veya proxy KESİNLİKLE yok; yalnızca `127.0.0.1` üzerinde, yalnızca kullanıcı mesaj gönderdiğinde tetiklenen resmi `agy` CLI + yerel MCP sunucusu kullanılacak.



\---



\### GÜNCELLEME 1: Vela Native Arayüz ve Yerleşik AI Alanı Entegrasyonu



1\. `node\_modules/@luxalgo/vela`, `node\_modules/@luxalgo/vela/workspace` ve `node\_modules/@luxalgo/vela-ui` içindeki yerleşik AI / Assistant / Copilot panelini, sidebar slotunu veya adapter arayüzünü doğrula.

2\. Mevcut dış AI yan panelini kaldırıp backend'deki `/ws/ai/chat` WebSocket akışını doğrudan \*\*Vela'nın kendi yerleşik AI alanına\*\* bağla:

&#x20;  - Yerleşik bileşen custom provider/stream kabul ediyorsa doğrudan bağla.

&#x20;  - Yalnızca panel/dock mount noktası veriyorsa sade sohbet akışını (canlı stream, model seçici, Durdur/Stop butonu, Long/Short sinyal kartı) bu yerleşik alanın içine mount et.

&#x20;  - O sürümde yalnızca kilitli/boş yer tutucu varsa sebebini `ARCHITECTURE\_NOTES.md`'ye not düşüp minimal sohbet panelini Vela tema token'larıyla birebir hizala.



\---



\### GÜNCELLEME 2: MT5 Derin Geçmiş (Kesintisiz Geriye Kaydırma)



Grafiğin MT5 terminalindeki gibi derin ve akıcı şekilde geriye gitmesini sağla:



1\. \*\*Backend (`mt5\_client.py` \& `mt5\_routes.py`):\*\*

&#x20;  - Tüm MT5 çağrıları tek `threading.Lock()` ve `--workers 1` ile çalışsın; her sorgu öncesi `mt5.symbol\_select(symbol, True)` çağrılsın.

&#x20;  - Geçmişe kaydırma (`to\_ms` parametresi geldiğinde) için `copy\_rates\_range` yerine hafta sonu ve tatil boşluklarını otomatik atlayan \*\*`mt5.copy\_rates\_from(symbol, tf, dt\_to\_exclusive, limit)`\*\* kullan.

&#x20;  - `dt\_to\_exclusive` değerini broker saat dilimine çevirirken `to\_ms` değerinden \*\*en az 1 saniye (veya 1 bar öncesi)\*\* düş; güvenlik ağı olarak `time >= to\_ms` olanları filtrele, duplicate zaman damgalarını sil ve kesin artan (`ascending`) sırada dön.

&#x20;  - Aracı kurum eski veriyi diske yeni indiriyorsa boş/eksik yanıtta 300–500 ms bekleyip en fazla 2 kez retry yap; gerçekten daha eski bar yoksa `X-MT5-Has-More: false` header'ı dön.

&#x20;  - Varsayılan paket boyutunu ilk açılışta ve her geri kaydırmada `limit=3000` (üst sınır `5000`) yap.

2\. \*\*Frontend (`Mt5Provider.ts`):\*\*

&#x20;  - Vela'nın gerçek `DataProvider` pagination / geçmiş bar ekleme (`prepend`) mekanizmasını bağla.

&#x20;  - Görünür sol kenar yüklü barların ilk \~%15'ine (veya son 150 barına) yaklaştığında otomatik olarak bir önceki 3000 barlık paketi çekip başa ekle.

&#x20;  - \*\*In-flight Lock:\*\* Aynı anda en fazla 1 geçmiş yükleme isteği aktif olsun; en eski MT5 barına ulaşıldığında (`X-MT5-Has-More: false`) gereksiz yeni istekleri durdur ve küçük bir durum bilgisi göster.



\---



\### GÜNCELLEME 3: MT5 Canlı Bid/Ask Çizgileri ve Spread Desteği



1\. \*\*Backend (`mt5\_client.py`, `mt5\_routes.py`, `vela\_mcp\_server.py`):\*\*

&#x20;  - Her bar JSON nesnesine MT5'in yerleşik \*\*`"spread": int(r\["spread"])`\*\* (puan cinsinden) alanını ekle.

&#x20;  - Canlı WebSocket (`/ws/mt5/stream`), bar rollover güncellemelerine ek olarak `mt5.symbol\_info\_tick(symbol)` üzerinden \*\*`{ type: "tick", bid, ask, spread\_points, spread\_price, digits, time\_ms }`\*\* olayını yayınlasın (`spread\_points = round((ask - bid) / point)`). Yalnızca `bid` veya `ask` değiştiğinde yayın yap.

&#x20;  - `get\_chart\_context()` ve `get\_mt5\_bars()` MCP araçları da güncel `bid`, `ask`, `spread\_points` ve bar bazlı `spread` verisini dönsün.

2\. \*\*Frontend (`Mt5Provider.ts` / Grafik Overlay Katmanı):\*\*

&#x20;  - Açılıp kapatılabilen \*\*"Bid / Ask Çizgileri"\*\* anahtarı ekle (varsayılan açık). Açıkken Vela üzerinde canlı \*\*Bid ve Ask yatay fiyat çizgileri\*\* anlık güncellensin; bu çizgiler kullanıcı/AI katmanlarından tamamen izole olsun (`"AI çizimlerini/sinyallerini temizle"` ile silinmesin).

&#x20;  - Canlı \*\*Spread rozeti\*\* (`Bid | Ask | Spread pts`), crosshair'da mumun geçmiş MT5 `spread` değeri ve açılıp kapatılabilen \*\*"MT5 Spread"\*\* alt paneli ekle.



\---



\### GÜNCELLEME 4: VelaChart Tarzı Sıfır-Onaylı Otomatik AI (Oto Pine Script + Oto Long/Short TP-SL)



AI, kullanıcının mesajından niyeti otomatik ayırıp \*\*"Grafiğe ekleyeyim mi?" / "Çizeyim mi?" diye sormadan\*\* doğrudan grafiğe uygulayacak:



1\. \*\*Yeni/Güncel MCP Araçları (`vela\_mcp\_server.py`, `internal\_routes.py`, `storage.py`):\*\*

&#x20;  - `publish\_trade\_signal(symbol, timeframe, direction, entry\_price, stop\_loss, take\_profits, confidence, rationale, invalidation, entry\_type="market", valid\_until\_ms=None)`:

&#x20;    - `direction`: `"LONG"`, `"SHORT"` veya `"NEUTRAL"`.

&#x20;    - \*\*Matematik \& Spread Guardrail:\*\* `LONG` için `stop\_loss < entry\_price < take\_profits\[0]`, `SHORT` için `stop\_loss > entry\_price > take\_profits\[0]` zorunlu; `entry\_price` güncel fiyat ± 15 \* ATR(14) içinde olmalı. Gerçek MT5 spread'ine göre spread düşülmüş \*\*Net R:R\*\* hesapla (`spread\_price >= risk \* 0.35` ise `spread\_warning: true`). Hatalı mantıkta çizim basmadan açıklayıcı `ok: false, error` dön ki `agy` kendi düzeltip tekrar çağırsın.

&#x20;    - Geçerli sinyali SQLite `trade\_signals` tablosuna kaydet ve tarayıcıya `action: "render\_trade\_signal"` gönder.

&#x20;  - `list\_trade\_signals(symbol=None, status=None, limit=20)` ve `clear\_ai\_signals(signal\_id=None)` (yalnızca `source: "ai\_signal"` katmanını temizler).

2\. \*\*Otomatik TP/SL Görselleştirme ve Yerel Paper-Trade (`ActionDispatcher.ts`):\*\*

&#x20;  - `render\_trade\_signal` geldiğinde Vela üzerinde \*\*TP bölgesi (yeşil)\*\*, \*\*SL bölgesi (kırmızı)\*\*, \*\*Entry çizgisi\*\* ve yön etiketi (`LONG/SHORT @ ... | Net R:R`) anında görünür şekilde çizilsin.

&#x20;  - Sohbette sinyalin özet kartı (\*\*Entry / SL / TP1-TP2 / Net R:R / Invalidation / Kaldır\*\*) gösterilsin.

&#x20;  - Takip edilen sinyaller canlı MT5 `tick` (`bid`/`ask`) verisiyle tamamen yerel olarak izlensin (`LONG`: `ask` giriş / `bid` SL-TP; `SHORT`: `bid` giriş / `ask` SL-TP; durumlar `PENDING -> ACTIVE -> TP1/TP2/SL` SQLite'a kaydedilir; kesinlikle gerçek MT5 emri gönderilmez).

3\. \*\*Sıfır-Onaylı Niyet Yönlendirmesi (`backend/app/prompts/vela\_agent\_system.md`):\*\*

&#x20;  - \*\*MOD 1 — İndikatör / Strateji İsteği\*\* (\*"şunu yaz"\*, \*"indikatör/strateji ekle"\*, \*"backtest yap"\*):

&#x20;    - Kodu sadece sohbete yapıştırıp bırakmak YASAK. Doğrudan `run\_strategy\_script` ile `PineWorkerEngine` üzerinde grafiğe ekle; derleme hatası çıkarsa kullanıcıya sormadan arka planda düzeltip tekrar dene (max 3 deneme), ardından kısa özet ve backtest metriklerini yaz.

&#x20;  - \*\*MOD 2 — Sadece Grafik Analizi \& Long/Short Sinyal İsteği\*\* (\*"sadece grafiği analiz et, long veya short sinyal üret"\*, \*"TP SL çiz"\*):

&#x20;    - Kullanıcı açıkça istemedikçe \*\*kesinlikle Pine Script yazma ve `run\_strategy\_script` çağırma\*\*.

&#x20;    - Önce `get\_chart\_context()`, `get\_mt5\_symbol\_info()` ve en az bir üst zaman dilimini (`get\_mt5\_bars`) sessizce oku.

&#x20;    - Seviyeleri sadece metin yazıp bırakmak YASAK; geçerli kurulum için doğrudan `publish\_trade\_signal` çağırıp grafiğe \*\*Entry, SL, TP1/TP2 kutusunu otomatik çiz\*\* (çoğul istendiyse en fazla 1 birincil + 1 alternatif kurulum; piyasa kararsızsa zorla işlem uydurma, `NEUTRAL` de ve kırılım seviyelerini `add\_chart\_drawing` ile çiz).



\---



\### ZORUNLU DOĞRULAMA KAPISI (Hepsi geçmeden bitirme)



1\. Gereksiz özel React terminal bileşenlerinin temizlendiğini, Vela'nın kendi arayüzünün ve AI alanının doğrudan çalıştığını doğrula.

2\. `backend/tests/test\_update\_verification.py` yaz ve gerçek MT5 bağlantısıyla geçir:

&#x20;  - Aktif bir sembolde en az 3 ardışık sayfa geriye (`to\_ms` zincirleyerek) pagination yap: `oldest\_time` her sayfada kesin daha eskiye gitmeli, 0 duplicate olmalı, artan sırada olmalı, hafta sonundan Cuma barlarına kesintisiz geçmeli ve her barda `spread` integer alanı bulunmalı.

&#x20;  - `/ws/mt5/stream` üzerinden hem bar hem `type: "tick"` (`bid`, `ask`, `spread\_points`) geldiğini doğrula.

&#x20;  - `publish\_trade\_signal` guardrail testini (hatalı yön reddi, geçerli LONG/SHORT kaydı ve Net R:R hesabı) ve simüle tick'lerle `PENDING -> ACTIVE -> TP1/SL` geçişini doğrula.

3\. `frontend/` içinde `npx tsc --noEmit` ve `npm run build` sıfır hatayla geçsin; güncel `frontend/dist` derlemesi FastAPI (`http://127.0.0.1:8000`) üzerinden servis edilsin.

4\. Tarayıcıda canlı doğrula:

&#x20;  - Sola kaydırarak birden fazla kez eski MT5 barlarının akıcı yüklendiğini,

&#x20;  - Bid/Ask çizgileri, canlı Spread rozeti ve MT5 Spread alt panelinin çalıştığını,

&#x20;  - \*"EMA 20/50 kesişim stratejisi yaz"\* dendiğinde onay sormadan oto Pine Script eklendiğini,

&#x20;  - \*"Sadece grafiği analiz et ve long veya short sinyal üret"\* dendiğinde Pine Script yazmadan oto TP/SL çizildiğini,

&#x20;  - \*"AI sinyallerini temizle"\* dendiğinde Bid/Ask çizgilerinin ve manuel çizimlerin korunduğunu doğrula.

5\. `ARCHITECTURE\_NOTES.md` ve `PROGRESS.md` dosyalarını güncelleyip dur.

