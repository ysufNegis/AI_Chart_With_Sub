# MİMARİ NOTLAR VE DOĞRULANMIŞ İMZALAR (`ARCHITECTURE_NOTES.md`)

> **Faz:** FAZ 0 (Ortam, Bağımlılıklar, Gerçek `.d.ts` SDK İmzaları ve `agy` CLI Protokol Doğrulaması)  
> **Tarih:** 2026-12-12  
> **Kural:** Bu belgedeki her sürüm, CLI bayrağı ve TypeScript API imzası, doğrudan yerel araç çıktılarından ve yüklü `node_modules/@luxalgo/*` `.d.ts` dosyalarından alınmıştır.

---

## 1. ORTAM VE ARAÇ DOĞRULAMASI

| Araç / Çalışma Zamanı | Doğrulanan Çıktı | Not |
|---|---|---|
| `python --version` | `Python 3.12.4` | — |
| `node --version` | `v26.13.1` | — |
| `npm.cmd --version` | `11.20.0` | Windows PowerShell'de `npm.ps1` ExecutionPolicy nedeniyle engellidir (`PSSecurityException`). Tüm komutlarda **`npm.cmd`** ve **`npx.cmd`** kullanılmalıdır. |
| `agy --version` | `1.5.29` | Resmi Antigravity CLI ikilisi (`agy.exe`) |

---

## 2. `frontend/` İSKELETİ VE YÜKLÜ PAKET SÜRÜMLERİ

Kaynak: [`frontend/package.json`](frontend/package.json)

- `vite`: `^8.4.0`
- `react`: `^19.3.1`
- `react-dom`: `^19.3.1`
- `typescript`: `~7.0.2`
- `@luxalgo/vela`: `^0.11.2` (kurulu paket sürümü: `0.11.2` — [`frontend/node_modules/@luxalgo/vela/package.json`](frontend/node_modules/@luxalgo/vela/package.json))
- `@luxalgo/vela-ui`: `^0.4.7` (kurulu paket sürümü: `0.4.7` — [`frontend/node_modules/@luxalgo/vela-ui/package.json`](frontend/node_modules/@luxalgo/vela-ui/package.json))
- `@luxalgo/vela-pinets`: `^0.3.6` (kurulu paket sürümü: `0.3.6` — [`frontend/node_modules/@luxalgo/vela-pinets/package.json`](frontend/node_modules/@luxalgo/vela-pinets/package.json))

### Paket Alt-Export Haritası

Kaynak: [`frontend/node_modules/@luxalgo/vela/package.json`](frontend/node_modules/@luxalgo/vela/package.json#L38-L83)

- `@luxalgo/vela` → `./dist/index.d.ts`
- `@luxalgo/vela/workspace` → `./dist/workspace.d.ts`
- `@luxalgo/vela/widget` → `./dist/widget.d.ts` (`VelaWidget` sınıfı `@deprecated`; yerine `layout: false` ile `VelaWorkspace` önerilmektedir)
- `@luxalgo/vela/plugin` → `./dist/plugin.d.ts`
- `@luxalgo/vela/ui` → `./dist/ui.d.ts`

Kaynak: [`frontend/node_modules/@luxalgo/vela-pinets/package.json`](frontend/node_modules/@luxalgo/vela-pinets/package.json#L21-L26)

- `@luxalgo/vela-pinets` → `./dist/index.d.ts` (`peerDependencies`: `@luxalgo/vela`, `pinets >=0.13.0`)

Kaynak: [`frontend/node_modules/@luxalgo/vela-ui/package.json`](frontend/node_modules/@luxalgo/vela-ui/package.json#L15-L30)

- `@luxalgo/vela-ui` → `./dist/index.d.ts` (Zag.js tabanlı **vanilla DOM** bileşen kiti; React bileşeni değildir, `Vela` ve `VelaWorkspace` imperative DOM sınıflarıdır).

---

## 3. DOĞRULANMIŞ `@luxalgo/*` ARAYÜZ İMZALARI

### 3.1. Zaman Birimi, Bar ve Zaman Dilimi Sözleşmesi

Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L4-L32)

```ts
type Millis = number; // Unix epoch milisaniye (ms)

interface OHLCV {
    time: Millis;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
    seq?: number;
}
```

Zaman dilimi biçimi (`SymbolInfo.timeframes` ve `ProviderInfo.supportedTimeframes` dokümantasyonu):  
Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L3163-L3166), [`L3346-L3350`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L3346-L3350)

- Kanonik zaman dilimi stringleri TradingView/Pine biçimindedir: `'1D'` (veya `'D'`), `'W'`, `'1M'` (veya `'M'`), `'3M'`, `'12M'` veya çıplak dakika sayısı (`'1'`, `'5'`, `'15'`, `'60'`, `'240'`).
- Küçük harf `'1m'` **1 ay değil 1 dakika** anlamına gelir; aylık bar için `'1M'` kullanılmalıdır.

---

### 3.2. `DataProvider` ve İlgili Veri Tipleri

Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L3133-L3449)

```ts
interface BarRange {
    from?: number;    // Epoch ms (dahil)
    to?: number;      // Epoch ms (varsayılan: "now")
    limit?: number;   // Maksimum bar sayısı
    session?: string; // 'regular' | 'extended' | 'all'
}

interface SymbolDescriptor {
    ticker: string;
    description?: string;
    type?: string;
    group?: string;
    default?: boolean;
    market?: string;
    prefix?: string;
    provider?: string;
}

interface SymbolInfo {
    ticker: string;
    timezone?: string;          // Örn. 'America/New_York', 'Etc/UTC'
    session?: string;           // 'HHMM-HHMM' veya '24x7'
    session_extended?: string;
    session_all?: string;
    timeframes?: {
        finest: string;
        default?: string;
        list?: readonly string[];
        ticks?: boolean;
    };
    volume?: boolean;
    ohlc?: boolean;
    pipsize?: number;
    [key: string]: unknown;
}

interface ProviderCapabilities {
    enumerate: boolean;
    stream: boolean;
    symbolInfo: boolean;
}

interface ProviderInfo {
    name: string;
    displayName?: string;
    requiresApiKey?: boolean;
    supportedTimeframes?: readonly string[];
    capabilities: ProviderCapabilities;
}

interface DataProvider {
    getBars(ticker: string, timeframe: string, range: BarRange): Promise<OHLCV[]>;
    getBarsProgressive?(
        ticker: string,
        timeframe: string,
        range: BarRange,
        onBatch: (bars: OHLCV[]) => void,
        opts?: { signal?: AbortSignal }
    ): Promise<OHLCV[]>;
    info?(): ProviderInfo;
    listSymbols?(): Promise<SymbolDescriptor[]>;
    getSymbolInfo?(ticker: string): Promise<SymbolInfo | undefined>;
    resolveSymbolIcon?(symbol: SymbolDescriptor): string | undefined;
    subscribe?(
        ticker: string,
        timeframe: string,
        onBar: (bar: OHLCV) => void,
        opts?: { session?: string }
    ): Unsubscribe; // type Unsubscribe = () => void
    getCalendar?(
        ticker: string,
        range: { from: number; to: number; session?: string }
    ): Promise<ReadonlyArray<readonly [number, number]>>;
    configure?(config: unknown): void;
    capabilitiesFor?(ticker: string): ProviderCapabilities;
}
```

- Hata bildirimi için `DataUnavailableError` (`reason`, `symbol?`, `timeframe?`, `finest?`, `default?`): [`frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L952-L983).

---

### 3.3. `Vela` (Ana Grafik Sınıfı) ve `IndicatorHandle` / `ScriptRun`

Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L2092-L2308)

```ts
declare class Vela {
    constructor(container: HTMLElement | string, options?: VelaOptions, deps?: VelaDeps);
    get i18n(): Translator;
    setLocale(next: string | LocalizationOptions): this;
    registerEngine(language: string, engine: ScriptingEngine): this;
    addIndicator(source: string, options?: AddIndicatorOptions): IndicatorHandle;
    addNativeIndicator(type: string, options?: { inputs?: Record<string, InputValue> }): IndicatorHandle;
    availableNativeIndicators(): Promise<NativeIndicatorInfo[]>;
    presentNativeIndicators(): string[];
    pendingNativeIndicators(): string[];
    symbolFacts(): SymbolFacts | null;
    indicators(): IndicatorHandle[];
    runScript(source: string, options?: AddIndicatorOptions): Promise<ScriptRunResult>;
    runIndicator(source: string, options?: AddIndicatorOptions): Promise<RunIndicatorResult>;
    setMarket(next: MarketSwitch): Promise<void>;
    get market(): MarketSnapshot;
    ready(): Promise<void>;
    historyComplete(): Promise<void>;
    inspect(): SceneInspection;
    get renderer(): RendererControl;
    get panes(): PanesControl;
    get data(): DataControl;
    get drawings(): DrawingsControl;
    get marks(): MarksControl;
    get replay(): ReplayControl;
    on<K extends keyof VelaEventMap>(event: K, handler: (payload: VelaEventMap[K]) => void): () => void;
    getVisibleRange(): VisibleRange | null; // { from: Millis; to: Millis }
    setVisibleRange(range: VisibleRange): this;
    panBy(fraction: number): this;
    setVisibleRangePreset(preset: VisibleRangePreset): this;
    resize(): void;
    setTheme(theme: NonNullable<VelaOptions['theme']>): this;
    destroy(): void;
}
```

#### `VelaOptions`, `MarketSwitch`, `AddIndicatorOptions`

Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L2760-L2907), [`L3099-L3124`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L3099-L3124)

```ts
interface VelaOptions extends MarketConfig, LocalizationOptions {
    live?: boolean;
    theme?: ThemeId | VelaTheme | UiTheme;
    height?: number | string;
    renderer?: RendererConstructor;
    defaultLanguage?: string;
    currentPriceLine?: boolean;
    logScale?: boolean;
    nativeBackend?: NativeBackend; // 'auto' | 'canvas2d' | 'webgl2'
    animations?: boolean | AnimationConfig;
    glow?: number;
    upColor?: string;
    downColor?: string;
    priceStyle?: PriceStyle;
    drawings?: DrawingsOption;
    volume?: boolean;
    settings?: SettingsVisibilityPolicy;
    priceAxis?: PriceAxisOptions;
    freePan?: FreePanTrigger;
}

interface MarketSwitch {
    symbol?: string;
    timeframe?: string;
    bars?: number;
    session?: MarketSession; // 'regular' | 'extended' | 'all'
    data?: OHLCV[];
    visibleRange?: VisibleRangePreset | VisibleRange;
    force?: boolean;
}

interface AddIndicatorOptions {
    id?: string;
    language?: string;
    inputs?: Record<string, InputValue>;
    props?: Record<string, InputValue>;
    overlay?: boolean;
    pane?: 'price' | 'new';
    title?: string;
}
```

#### `runScript`, `runIndicator`, `IndicatorHandle`, `ScriptRun`, `StrategyState`

Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L12-L99), [`L341-L420`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L341-L420), [`L750-L803`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L750-L803), [`L2066-L2074`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L2066-L2074)

```ts
interface ScriptRunResult {
    ok: boolean;
    run: ScriptRun | null;
    error: Error | null;
    onUpdate(handler: (run: ScriptRun) => void): () => void;
    remove(): void;
}

interface RunIndicatorResult {
    ok: boolean;
    handle: IndicatorHandle | null;
    error: Error | null;
    context: EngineContextSnapshot | null;
}

interface ScriptRun {
    readonly id: string;
    readonly title: string;
    readonly kind: 'indicator' | 'strategy';
    readonly cause: ScriptRunCause;
    readonly first: boolean;
    readonly bar: number;
    readonly time: Millis;
    readonly forming: boolean;
    readonly complete: boolean;
    readonly plots: Readonly<Record<string, number | null>>;
    readonly vars: Readonly<Record<string, unknown>>;
    readonly strategy?: StrategyState;
    readonly warnings: readonly EngineWarning[];
    trades(): Promise<readonly StrategyTrade[]>;
    series(key: string): Promise<ReadonlyArray<{ time: Millis; value: number | null }>>;
}

interface StrategyState {
    position: number;
    avgPrice: number;
    equity: number;
    openPnl: number;
    netPnl: number;
    grossProfit: number;
    grossLoss: number;
    wins: number;
    losses: number;
    even: number;
    maxDrawdown: number;
    maxRunup: number;
    initialCapital: number;
    cagr?: number;
    sharpe?: number;
    sortino?: number;
    buyHoldPnl?: number;
    buyHoldPct?: number;
    outperformance?: number;
}
```

- `chart.renderer` (`RendererControl`): `screenshot(): string | null`, `screenshotCanvas(): HTMLCanvasElement | null`, `dataWindowReadout(): DataWindowReadout | null`, `getConfig()`, `applyConfig(config)`. Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L1377-L1550).
- `chart.data` (`DataControl`): `registerProvider(name: string, provider: DataProvider): this`. Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L449-L460).

---

### 3.4. `VelaWorkspace` ve `ChartCell` (`@luxalgo/vela/workspace`)

Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/workspace.d.ts`](frontend/node_modules/@luxalgo/vela/dist/workspace.d.ts#L174-L566), [`L780-L819`](frontend/node_modules/@luxalgo/vela/dist/workspace.d.ts#L780-L819), [`L875-L1260`](frontend/node_modules/@luxalgo/vela/dist/workspace.d.ts#L875-L1260); `VelaShellOptions` kaynağı: [`frontend/node_modules/@luxalgo/vela/dist/statusline-model--028gMkz.d.ts`](frontend/node_modules/@luxalgo/vela/dist/statusline-model--028gMkz.d.ts#L227-L305).

```ts
interface VelaWorkspaceOptions extends Omit<VelaOptions, 'height'>, VelaShellOptions {
    layout?: string | LayoutDefinition | false;
    cells?: Record<string, CellSeed>;
    drawingToolbar?: boolean;
    sync?: SyncOptions;
    maxWebglCells?: number;
    alertCap?: number;
}

declare class VelaWorkspace {
    readonly root: HTMLElement;
    readonly keymap: KeymapManager;
    readonly replay: WorkspaceReplay;
    constructor(container: HTMLElement | string, opts?: VelaWorkspaceOptions);
    cell(id: string): ChartCell | undefined;
    cells(): ChartCell[];
    get active(): ChartCell;
    get chart(): Vela; // active.chart kısayolu
    screenshot(): string | null; // PNG data URL
    downloadScreenshot(): void;
    setActiveCell(id: string | null): void;
    on<K extends keyof WorkspaceEventMap>(event: K, handler: (payload: WorkspaceEventMap[K]) => void): () => void;
    get i18n(): Translator;
    setLocale(next: string | LocalizationOptions): void;
    context(): WorkspaceWidgetContext;
    refreshActions(): void;
    readonly sync: {
        set: (kind: SyncKind, setting: SyncSetting | false | undefined) => void;
        get: (kind: SyncKind) => SyncSetting | undefined;
        state: () => SyncOptions;
    };
    getState(): WorkspaceState;
    applyState(state: unknown): void;
    setTimezone(zone: string): void;
    setTheme(theme: NonNullable<VelaWorkspaceOptions['theme']>): void;
    get layout(): LayoutDefinition;
    setLayout(layout: string | LayoutDefinition): void;
    get maximizedCell(): string | null;
    maximizeCell(id: string | null): void;
    get fullscreen(): boolean;
    setFullscreen(on: boolean): void;
    swapCells(a: string, b: string): void;
    resize(): void;
    toast(message: string, kind?: 'info' | 'success' | 'error', durationMs?: number): void;
    destroy(): void;
}
```

- `VelaShellOptions` önemli alanları (`statusline-model--028gMkz.d.ts#L227-L305`): `providers?: Record<string, () => DataProvider>`, `engines?: Record<string, () => ScriptingEngine>`, `indicators?: string | IndicatorManifest | IndicatorLoader`, `timeframes?: string[]`, `timezone?: string`, `statusline?: boolean`, `watermark?: boolean`, `bottombar?: boolean`, `topbar?: TopbarComposition`, `sidebar?: boolean | SidebarComposition`, `persist?: boolean | string`, `storage?: VelaStorage`.
- `ChartCell` (`workspace.d.ts#L174-L566`): `get chart(): Vela`, `setSymbol(symbol: string): void`, `setTimeframe(timeframe: string): void`, `setPriceStyle(style: string): void`, `screenshotCanvas(): HTMLCanvasElement | null`, `addExternalIndicator(entry: ExternalIndicatorEntry): void`, `destroy(): void`.

---

### 3.5. `chart.drawings` (`DrawingsControl`)

Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L1610-L1621), [`L1835-L1983`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L1835-L1983); çizim tipleri: [`frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L990-L995), [`L1093-L1123`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L1093-L1123), [`L1528-L1564`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L1528-L1564)

```ts
interface DrawingPoint {
    time: number;  // Epoch ms
    price: number;
}

interface DrawingStyle {
    lineColor: string;
    lineWidth: number;
    lineStyle: LineStyle; // 'solid' | 'dashed' | 'dotted'
    fillColor?: string;
    fillOpacity?: number;
    arrowLeft?: boolean;
    arrowRight?: boolean;
    extendLeft?: boolean;
    extendRight?: boolean;
}

interface SerializedDrawing {
    id: string;
    type: DrawingTypeKey; // BuiltinDrawingType | (string & {})
    paneId: string;
    anchors: DrawingPoint[];
    style: DrawingStyle;
    text?: DrawingText;
    locked: boolean;
    visible: boolean;
    zIndex: number;
    createdAt: number;
    props?: Record<string, unknown>;
    showOn?: string[];
}

interface AddInit {
    paneId?: string;
    anchors?: SerializedDrawing['anchors'];
    style?: Partial<SerializedDrawing['style']>;
    text?: SerializedDrawing['text'];
    props?: SerializedDrawing['props'];
    zIndex?: number;
}

declare class DrawingsControl {
    get supported(): boolean;
    setTool(type: DrawingTypeKey | null): this;
    getTool(): DrawingTypeKey | null;
    add(type: DrawingTypeKey, init?: AddInit): Drawing | null;
    remove(id: string): this;
    update(id: string, patch: Partial<SerializedDrawing>): this;
    updateMany(patches: ReadonlyArray<{ id: string; patch: Partial<SerializedDrawing> }>): this;
    removeMany(ids: readonly string[]): this;
    clear(): this;
    lock(id: string, v?: boolean): this;
    show(id: string, v?: boolean): this;
    select(ids: string | readonly string[] | null): this;
    all(): SerializedDrawing[];
    toJSON(): DrawingsDocument;
    fromJSON(doc: unknown): this;
    // (ayrıca snap, stay, mode, toolbar, groups, favorites, toolDefaults, toolTemplates, undo/redo)
}
```

- **AI Katman İzolasyonu Notu:** `SerializedDrawing` içinde yerleşik bir `source` alanı yoktur; `props?: Record<string, unknown>` alanı serbest ek veriler için tanımlıdır (`DataProvider-m9BUBpii.d.ts#L1561`) ve `Drawing` örneği `id` döndürür (`add(...) => Drawing | null`). AI çizimleri `props: { source: 'ai' }` ve/veya `ActionDispatcher.ts` içindeki `Set<string>` ile takip edilip yalnızca `removeMany(aiIds)` ile silinmelidir.
- Yerleşik `BuiltinDrawingType` örnekleri (`DataProvider-m9BUBpii.d.ts#L1528`): `'trendline'`, `'hline'`, `'ray'`, `'extendedline'`, `'vline'`, `'hray'`, `'crossline'`, `'box'`, `'text'`, `'parallelchannel'`, `'regressionchannel'`, `'fibretracement'`, `'fibextension'`, `'position'`, `'fairvaluegap'`, `'orderblock'`, `'liquidity'` vb.

---

### 3.6. `chart.marks` (`MarksControl`)

Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L2038-L2063); tipler: [`frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L2038-L2141)

```ts
type MarkShape = 'circle' | 'square' | 'diamond' | 'pin';

interface MarkGlyph {
    shape?: MarkShape;
    color: string;
    letter?: string;
    icon?: string;
}

type MarkContent =
    | { text: string }
    | { html: string }
    | { panel: { items: MarkPanelItem[] } };

type MarkContentSource = MarkContent | (() => MarkContent | Promise<MarkContent>);

interface TimelineMark {
    id: string;
    time: Millis;
    title?: string;
    glyph: MarkGlyph;
    tooltip?: string;
    group?: string;
    content?: MarkContentSource;
}

interface MarkGroup {
    id: string;
    label: string;
    visible?: boolean;
    parent?: string;
}

declare class MarksControl {
    get supported(): boolean;
    add(mark: TimelineMark): this;
    set(marks: readonly TimelineMark[]): this;
    remove(id: string): this;
    clear(): this;
    all(): TimelineMark[];
    defineGroup(group: MarkGroup): this;
    groups(): MarkGroup[];
    setGroupVisible(id: string, visible?: boolean): this;
    isGroupVisible(id: string): boolean;
}
```

- **AI İşaret İzolasyonu Notu:** `TimelineMark.group` (`group: 'ai'`) yerleşik olarak desteklenmektedir; `all()` çıktısı üzerinden `group === 'ai'` filtrelenip `remove(id)` ile yalnızca AI işaretleri temizlenebilir.

---

### 3.7. `PineWorkerEngine` (`@luxalgo/vela-pinets`)

Kaynak: [`frontend/node_modules/@luxalgo/vela-pinets/dist/index.d.ts`](frontend/node_modules/@luxalgo/vela-pinets/dist/index.d.ts#L174-L286); uyguladığı `ScriptingEngine` portu: [`frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L134-L315)

```ts
interface PineWorkerOptions {
    workerUrl?: string;
    createWorker?: () => WorkerLike;
    defaultProps?: Record<string, InputValue>;
    props?: PropsFilter; // 'all' | 'strategy' | 'none' | readonly string[]
    footprints?: FootprintSource;
    importResolver?: PineLibraryResolver;
}

declare class PineWorkerEngine implements ScriptingEngine {
    readonly language = "pine";
    readonly capabilities: EngineCapabilities;
    constructor(opts?: PineWorkerOptions);
    prepare(source: string, instanceId: string): Promise<PreparedScript>;
    execute(req: ExecutionRequest, handlers: ExecutionHandlers): ExecutionSession;
    terminate(): void;
}
```

- **Worker Kurulum Notu (`index.d.ts#L176-L178`):** Varsayılan olarak worker bundle içine gömülüdür ve bir **Blob URL** üzerinden başlatılır; ekstra Vite worker dosya yapılandırması gerekmez (yalnızca `blob:`'ı engelleyen bir CSP varsa `workerUrl` gerekir).
- **Kayıt:** `new Vela(el, opts)` için `chart.registerEngine('pine', new PineWorkerEngine())`, `new VelaWorkspace(el, opts)` için `engines: { pine: () => new PineWorkerEngine() }`.

---

## 4. `agy` CLI PROTOKOL VE MODEL SEÇİMİ KARARI

Doğrudan `agy --help`, `agy acp --help`, `agy models` ve `agy mcp add --help` çıktılarından doğrulanan bulgular:

### 4.1. Protokol Karşılaştırması

1. **Stream-JSON Modu (`agy -p --input-format stream-json --output-format stream-json`):**
   - `agy --help` açıklaması: *"stream-json reads one NDJSON message per line from stdin and runs a turn for each; it requires --output-format stream-json"*.
   - Desteklenen oturum ve kontrol bayrakları (`agy --help`):
     - `--model`: Oturum için model seçimi
     - `--effort`: Akıl yürütme eforu (`none|low|medium|high|xhigh|max`)
     - `--mode`: Yürütme modu (`accept-edits`, `auto`, `plan`)
     - `--dangerously-skip-permissions`: Araç izin istemlerini otomatik onayla
     - `--conversation` / `-r` / `--resume`: Konuşma ID ile devam etme
     - `--continue` / `-c`: En son konuşmadan devam etme
     - `--add-dir`: Çalışma alanına dizin ekleme
     - `--print-timeout`: 0 varsayılan (tur bitene kadar bekler)
2. **ACP Modu (`agy acp`):**
   - `agy acp --help` açıklaması: *"Start the Agent Client Protocol (ACP) stdio server"*.
   - Bayraklar: `--stdio` (varsayılan), `--dangerously-skip-permissions`, `--process-per-session`, `--add-dir`, `--agent`, `--sandbox`.
   - **Kritik Eksik:** `agy acp --help` çıktısında CLI düzeyinde `--model` veya `--effort` bayrağı yer almamaktadır.

### 4.2. Karar

- **Birincil Protokol:** **`agy -p --input-format stream-json --output-format stream-json`** (kalıcı NDJSON stdin/stdout akışı).
  - *Gerekçe:* Hem kalıcı tek süreç üzerinden çok turlu NDJSON akışı sağlar hem de doğrudan `--model` ve `--effort` bayraklarıyla kota kontrolü yapılmasına ve Windows'ta alt süreç ağacının (`taskkill /T /F` veya Job Object) temiz sonlandırılmasına olanak tanır.
- **Yedek / Alternatif Protokol:** `agy acp --stdio` (model seçimi gerekmediği veya ACP istemcisi tercih edildiği senaryolar için ikincil seçenek).

### 4.3. Doğrulanmış Model Seçme Bayrağı ve Model Kimlikleri (`agy models`)

- **Model Bayrağı:** `--model <model_id>` (ve opsiyonel `--effort <none|low|medium|high|xhigh|max>`).
- `agy models` çıktısından doğrulanan model kimliklerinden örnekler:
  - Hafif / Hızlı: `gemini-4-neon-low`, `gemini-4-carbon-low`, `gemini-4-hydrogen-low`
  - Dengeli / Varsayılan: `gemini-4-neon-medium`, `gemini-4-carbon-medium`, `claude-sonnet-5-5-medium`
  - Yüksek Akıl Yürütme: `gemini-4-neon-high`, `gemini-4-neon-xhigh`, `claude-opus-5-5-high`, `claude-sonnet-5-5-high`

### 4.4. MCP Sunucusu Kaydı (`agy mcp add --help`)

- Kullanım: `agy.exe mcp add [flags] <name> <commandOrUrl> [args...]`
- Bayraklar: `-t / --type` (`stdio` | `http`, varsayılan `stdio`), `-e / --env KEY=value`, `-H / --header "Key: Value"`.
- Not: Bayraklar `<name>` argümanından **önce** verilmelidir.

---

## 5. VELA NATIVE UI, AI BİLEŞENLERİ, DERİN GEÇMİŞ VE OVERLAY İMZALARI

> **Güncelleme:** Native UI + Yerleşik AI Alanı + Derin Geçmiş + Bid/Ask & Spread + Oto AI Sinyal Refactoring

### 5.1. Vela Yerleşik Sidebar ve Side Panel (`@luxalgo/vela` / `@luxalgo/vela/workspace`)

`@luxalgo/vela` içinde önceden tanımlı bir Copilot/LLM backend'i bulunmaz; bunun yerine `VelaWorkspace` doğrudan kendi tema ve dock sistemine entegre edilen **yerleşik side panel slotu**, **sidebar araç çubuğu** ve **`@luxalgo/vela-ui/ai-*`** bileşen setini sunar.

Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L2372-L2758), [`frontend/node_modules/@luxalgo/vela/dist/statusline-model--028gMkz.d.ts`](frontend/node_modules/@luxalgo/vela/dist/statusline-model--028gMkz.d.ts#L263-L272).

```ts
// VelaShellOptions.sidebar:
// true → masaüstünde sağ kenar araç çubuğunu açar (top: ['panels'], bottom: ['objects', 'dataWindow', '|', 'actions'])
sidebar?: boolean | SidebarComposition;

interface SidePanelDescriptor {
    id: string;
    title: MessageLike;
    icon: string; // @luxalgo/vela'nın registerIcon ile kaydedilen SVG id'si
    order?: number;
    width?: number;
    resizable?: boolean;
    minWidth?: number;
    maxWidth?: number;
    overlay?: boolean;
    maximizable?: boolean;
    header?: 'default' | 'none';
    placement?: 'chart' | 'column'; // 'column': topbar + chart + bottombar boyunca tam yükseklikte sağ kolon
    mount(ctx: WidgetContext, body: HTMLElement, header: SidePanelHeader): SidePanelHandle | void;
}

declare function registerSidePanel(desc: SidePanelDescriptor): () => void;
declare function registerWidgetAction(desc: WidgetActionDescriptor): () => void; // target: 'topbar' | 'sidebar' | ...
declare function registerWidgetAttachment(att: WidgetAttachment): () => void; // ctx.dockStrip(el, { position })
```

- `WidgetContext.togglePanel(id, open?)`: Kayıtlı side paneli programatik olarak açar/kapatır (dock tekildir).
- `SidePanelHeader`: `slot: HTMLElement` (başlık ile kapat düğmesi arası), `setTitle(title)`, `close()`, `setMaximized(bool)`.

### 5.2. `@luxalgo/vela-ui` Yerleşik AI Bileşen Kitaplığı

Kaynak: `frontend/node_modules/@luxalgo/vela-ui/dist/ai-*.d.ts` (`ai-conversation`, `ai-message`, `ai-response`, `ai-prompt-input`, `ai-model-selector`, `ai-tool`).

- `createAiConversation(props?)`: Otomatik scroll-to-end destekli mesaj konteyneri (`append(...children)`, `clear()`, `scrollToEnd()`, `destroy()`).
- `createAiMessage(props)`: `from: 'user' | 'assistant' | 'system'`, `content`, `attachments`, `actions`, `append(...children)`.
- `createAiResponse(props?)`: Canlı akış markdown bileşeni (`append(delta)`, `setText(text)`, `setStreaming(bool)`, `flush()`).
- `createAiPromptInput(props?)`: `status: 'ready' | 'submitted' | 'streaming' | 'error'`, `tools: Child`, `onSubmit(message)`, `onStop()`, `setStatus(status)`.
- `createAiModelSelector(props)`: `models: AiModel[]`, `defaultValue`, `onValueChange(id, model)`, `setModels(models)`, `setValue(id)`.
- `createAiTool(props)`: `name`, `state: 'pending' | 'running' | 'completed' | 'error'`, `input`, `output`, `error`.
- Tüm bileşenler `document` üzerine `@layer vela.ui` altında `--vela-*` tema token'larıyla stillerini kendiliğinden enjekte eder.

### 5.3. Derin Geçmiş Pagination ve Prepend Mekanizması

Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L3374-L3392), [`frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L1255-L1274), [`frontend/node_modules/@luxalgo/vela/dist/chunk-AOOH4S6Z.js`](frontend/node_modules/@luxalgo/vela/dist/chunk-AOOH4S6Z.js#L26884-L26955).

- Aynı sembol/TF üzerinde `chart.setMarket({ bars: requested })` çağrısı Vela çekirdeğinde `extendDepth(gen, requested)` -> `backfillHistory(gen, requested)` akışını tetikler.
- `backfillHistory`, `DataProvider.getBars(ticker, timeframe, { to: this.rawBars[0].time, limit })` çağrısını yapar, `b.time < oldest` filtreleyip monotonikliği doğrular ve `this.setBarSeries([...head, ...this.rawBars], { preserveView: true })` ile görünümü sıçratmadan başa ekler (`prepend`).
- İlerleme ve bitiş olayları: `"history:progress"` (`{ loaded, target }`) ve `"history:complete"` (`{ reason: 'depth' | 'genesis' | 'aborted', oldestTime, barsLoaded }`).
- `"viewport:changed"` (`{ from, to }`) olayı sola kaydırma eşiğini (ilk ~%15 veya en soldaki 150 bar) takip etmek için kullanılır.

### 5.4. Fiyat Çizgileri (`PriceLine`), Native Göstergeler ve Crosshair Okuması

Kaynak: [`frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L35-L57), [`L394-L404`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L394-L404), [`L2265-L2290`](frontend/node_modules/@luxalgo/vela/dist/DataProvider-m9BUBpii.d.ts#L2265-L2290), [`frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L507-L702), [`L1471`](frontend/node_modules/@luxalgo/vela/dist/contributions-Ud9Rrmwr.d.ts#L1471).

```ts
interface PriceLine {
    id: string;
    paneId: string;   // 'price'
    price: number;
    color?: string;
    lineStyle?: LineStyle; // 'solid' | 'dashed' | 'dotted'
    width?: number;
    title?: string;
    displayTitle?: MessageLike;
}

interface NativeIndicatorDescriptor {
    readonly type: string;
    readonly title: MessageLike;
    readonly shortTitle?: MessageLike;
    readonly paneHint: 'price' | 'new';
    readonly overlay: boolean;
    readonly legend?: boolean; // false => legend/panes listesinde gizli, chart.drawings'ten tamamen izole
    readonly catalog?: boolean;
    inputsSchema(): InputSchema[];
    defaultInputs(): Record<string, InputValue>;
    create(): NativeIndicator;
}
```

- `registerNativeIndicator({ type: 'mt5.bidask', legend: false, paneHint: 'price', overlay: true, ... })` ve `ctx.emit({ priceLines: [...] })`: Canlı Bid/Ask yatay çizgilerini `chart.drawings` katmanından tamamen izole şekilde çizer (`clear_ai_drawings` / `clear_ai_signals` bunlara dokunmaz).
- `registerNativeIndicator({ type: 'mt5.spread', paneHint: 'new', overlay: false, ... })` ve `ctx.emit({ series: [{ id, title, paneId: 'study', kind: 'histogram', points, style }] })`: Alt pencerede bar bazlı MT5 spread grafiğini çizer.
- `chart.renderer.onCrosshairMove((e: CrosshairEvent) => ...)`: İmleç altındaki barın `e.ohlc?.time` değerini verir; `Mt5Provider` önbelleğinden o barın MT5 `spread` değeri okunur.
