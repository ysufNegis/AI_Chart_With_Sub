import {
  registerIcon,
  registerWidgetAction,
  type ReplayState,
} from '@luxalgo/vela';
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import {
  createMt5ReplayTickSource,
  type ReplayTickSourceInfo,
  type TickResolutionMode,
} from '../engine/TickPathEngine';
import { L } from '../i18n';
import { isTickTimeframe, stripPrefix, type Mt5Provider } from '../providers/Mt5Provider';

type ReplayMode = 'tick-smart' | 'tick-raw' | 'bar';

interface SpeedPreset {
  id: string;
  label: string;
  tickMs: number;
  barMs: number;
}

const SPEED_PRESETS: readonly SpeedPreset[] = [
  { id: '0.5x', label: '0.5x', tickMs: 140, barMs: 1500 },
  { id: '1x', label: '1x', tickMs: 65, barMs: 900 },
  { id: '2x', label: '2x', tickMs: 32, barMs: 450 },
  { id: '5x', label: '5x', tickMs: 16, barMs: 200 },
  { id: '10x', label: '10x', tickMs: 8, barMs: 100 },
  { id: '25x', label: '25x', tickMs: 3, barMs: 45 },
  { id: 'max', label: 'Max', tickMs: 1, barMs: 16 },
];

let replayActionRegistered = false;
let activeTriggerCallback: (() => void) | null = null;
let replayActiveFlag = false;

export function isReplayModeActive(): boolean {
  return replayActiveFlag;
}

function formatUtcCursor(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '--';
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
}

export function registerReplayTopbarAction(): void {
  if (replayActionRegistered) {
    return;
  }
  replayActionRegistered = true;

  registerIcon(
    'nc-replay',
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 3.5L4 8l4.5 4.5"/><path d="M13 3.5L8.5 8 13 12.5"/><path d="M2.5 3.5v9"/></svg>',
  );

  registerWidgetAction({
    id: 'nc-toggle-replay',
    target: 'topbar',
    align: 'left',
    order: 9,
    icon: 'nc-replay',
    label: L('Replay', 'Replay'),
    run: () => {
      activeTriggerCallback?.();
    },
  });
}

export interface ReplayOverlayHandle {
  enterPickMode(): void;
  startFromTime(fromMs: number): Promise<void>;
  stop(): void;
  isActive(): boolean;
  destroy(): void;
}

export function mountReplayOverlay(
  workspace: VelaWorkspace,
  hostEl: HTMLElement,
  provider: Mt5Provider,
): ReplayOverlayHandle {
  let pickMode = false;
  let replayMode: ReplayMode = 'tick-smart';
  let speedPreset: SpeedPreset = SPEED_PRESETS[1]; // 1x default
  let lastCrossTime: number | null = null;
  let lastTickInfo: ReplayTickSourceInfo | null = null;
  let tickProgressText = '';
  let destroyed = false;

  const getActiveSymbol = () => stripPrefix(workspace.chart.market.symbol ?? '');
  const getActiveTimeframe = () => workspace.chart.market.timeframe ?? '';

  const getIntervalMs = (): number => {
    const tf = getActiveTimeframe();
    const effectiveTickMode = replayMode !== 'bar' && !isTickTimeframe(tf);
    return effectiveTickMode ? speedPreset.tickMs : speedPreset.barMs;
  };

  const applyTickSource = () => {
    const chart = workspace.chart;
    const tf = getActiveTimeframe();
    // On tick charts (e.g. 1T, 10T), bars are already ticks; play them cleanly without nested tick synthesis.
    if (replayMode === 'bar' || isTickTimeframe(tf)) {
      chart.replay.setTicks(null);
      return;
    }
    const source = createMt5ReplayTickSource(provider, getActiveSymbol, {
      getResolution: (): TickResolutionMode => (replayMode === 'tick-raw' ? 'raw' : 'smart'),
      onSourceUsed: (info) => {
        lastTickInfo = info;
        updateBadge();
      },
    });
    chart.replay.setTicks(source);
  };

  // --- Cut-Point Selection Overlay ---
  const pickBanner = document.createElement('div');
  pickBanner.className = 'nc-replay-pick-banner';
  pickBanner.hidden = true;

  const pickLabel = document.createElement('span');
  pickLabel.className = 'nc-replay-pick-text';
  pickLabel.textContent = L(
    'Replay: Başlamak istediğiniz muma tıklayın',
    'Replay: Click any bar on the chart to cut',
  );

  const quick50Btn = document.createElement('button');
  quick50Btn.type = 'button';
  quick50Btn.className = 'nc-replay-pill-btn';
  quick50Btn.textContent = L('Son 50 Bar', 'Last 50 Bars');

  const quick150Btn = document.createElement('button');
  quick150Btn.type = 'button';
  quick150Btn.className = 'nc-replay-pill-btn';
  quick150Btn.textContent = L('Son 150 Bar', 'Last 150 Bars');

  const cancelPickBtn = document.createElement('button');
  cancelPickBtn.type = 'button';
  cancelPickBtn.className = 'nc-replay-pill-btn is-danger';
  cancelPickBtn.textContent = L('İptal (ESC)', 'Cancel (ESC)');

  pickBanner.append(pickLabel, quick50Btn, quick150Btn, cancelPickBtn);

  const cutLine = document.createElement('div');
  cutLine.className = 'nc-replay-cutline';
  cutLine.hidden = true;

  const cutTag = document.createElement('div');
  cutTag.className = 'nc-replay-cutline-tag';
  cutTag.textContent = L('Başlangıç', 'Cut Here');
  cutLine.appendChild(cutTag);

  // --- Floating Replay Control Bar ---
  const barEl = document.createElement('div');
  barEl.className = 'nc-replay-bar';
  barEl.setAttribute('data-testid', 'replay-control-bar');
  barEl.hidden = true;

  const dragHandle = document.createElement('div');
  dragHandle.className = 'nc-replay-drag';
  dragHandle.title = L('Sürükle', 'Drag');
  dragHandle.innerHTML = '⋮⋮';

  const selectBarBtn = document.createElement('button');
  selectBarBtn.type = 'button';
  selectBarBtn.className = 'nc-replay-btn';
  selectBarBtn.title = L('Yeni başlangıç mumu seç', 'Select new start bar');
  selectBarBtn.innerHTML =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="4.5" cy="4.5" r="2"/><circle cx="4.5" cy="11.5" r="2"/><path d="M6.2 5.8L13.5 11.5"/><path d="M6.2 10.2L13.5 4.5"/></svg>';

  const playPauseBtn = document.createElement('button');
  playPauseBtn.type = 'button';
  playPauseBtn.className = 'nc-replay-btn is-primary';
  playPauseBtn.setAttribute('data-testid', 'replay-play-btn');
  playPauseBtn.title = L('Oynat / Duraklat (Space)', 'Play / Pause (Space)');

  const stepTickBtn = document.createElement('button');
  stepTickBtn.type = 'button';
  stepTickBtn.className = 'nc-replay-btn';
  stepTickBtn.setAttribute('data-testid', 'replay-step-tick-btn');
  stepTickBtn.title = L('Sonraki Tick (Shift+→)', 'Next Tick (Shift+→)');
  stepTickBtn.innerHTML =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 3.5l5 4.5-5 4.5V3.5z"/><circle cx="12" cy="8" r="1.4" fill="currentColor"/></svg>';

  const stepBarBtn = document.createElement('button');
  stepBarBtn.type = 'button';
  stepBarBtn.className = 'nc-replay-btn';
  stepBarBtn.setAttribute('data-testid', 'replay-step-bar-btn');
  stepBarBtn.title = L('Sonraki Mum (→)', 'Next Bar (→)');
  stepBarBtn.innerHTML =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 3.5L9.5 8l-6 4.5V3.5z"/><path d="M12 3.5v9"/></svg>';

  const speedSelect = document.createElement('select');
  speedSelect.className = 'nc-replay-select';
  speedSelect.setAttribute('aria-label', L('Replay Hızı', 'Replay Speed'));
  for (const preset of SPEED_PRESETS) {
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = preset.label;
    if (preset.id === speedPreset.id) opt.selected = true;
    speedSelect.appendChild(opt);
  }

  const modeSelect = document.createElement('select');
  modeSelect.className = 'nc-replay-select';
  modeSelect.setAttribute('aria-label', L('Mum Hareketi', 'Candle Replay Mode'));
  const modeOptions: Array<{ value: ReplayMode; label: string }> = [
    { value: 'tick-smart', label: L('Tick (Akıllı)', 'Ticks (Smart)') },
    { value: 'tick-raw', label: L('Tick (Ham)', 'Ticks (Raw)') },
    { value: 'bar', label: L('Mum Mum', 'Bar-by-Bar') },
  ];
  for (const m of modeOptions) {
    const opt = document.createElement('option');
    opt.value = m.value;
    opt.textContent = m.label;
    modeSelect.appendChild(opt);
  }

  const sourceBadge = document.createElement('span');
  sourceBadge.className = 'nc-replay-badge';
  sourceBadge.textContent = 'Tick';

  const statusText = document.createElement('span');
  statusText.className = 'nc-replay-status';
  statusText.textContent = '--';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'nc-replay-btn is-danger';
  closeBtn.setAttribute('data-testid', 'replay-stop-btn');
  closeBtn.title = L('Replay Modundan Çık', 'Exit Replay');
  closeBtn.innerHTML =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

  barEl.append(
    dragHandle,
    selectBarBtn,
    playPauseBtn,
    stepTickBtn,
    stepBarBtn,
    speedSelect,
    modeSelect,
    sourceBadge,
    statusText,
    closeBtn,
  );

  hostEl.style.position = 'relative';
  hostEl.append(pickBanner, cutLine, barEl);

  const PLAY_SVG =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M4.5 3.2L12.5 8l-8 4.8V3.2z"/></svg>';
  const PAUSE_SVG =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><rect x="4" y="3.2" width="3" height="9.6" rx="0.8"/><rect x="9.5" y="3.2" width="3" height="9.6" rx="0.8"/></svg>';

  const updateBadge = () => {
    const tf = getActiveTimeframe();
    sourceBadge.classList.remove('is-real', 'is-synth');
    if (replayMode === 'bar' || isTickTimeframe(tf)) {
      sourceBadge.textContent = isTickTimeframe(tf) ? tf : L('Mum', 'Bar');
      return;
    }
    if (lastTickInfo?.mode === 'real') {
      sourceBadge.classList.add('is-real');
      const extra = tickProgressText ? ` ${tickProgressText}` : '';
      sourceBadge.textContent = `MT5 Tick${extra}`;
      sourceBadge.title = L(
        `Gerçek MT5 tick verisi (${lastTickInfo.rawCount} ham tick -> ${lastTickInfo.stepCount} adım)`,
        `Real MT5 ticks (${lastTickInfo.rawCount} raw ticks -> ${lastTickInfo.stepCount} steps)`,
      );
    } else if (lastTickInfo?.mode === 'synthetic') {
      sourceBadge.classList.add('is-synth');
      const extra = tickProgressText ? ` ${tickProgressText}` : '';
      sourceBadge.textContent = `${L('Sentetik', 'Synthetic')}${extra}`;
      sourceBadge.title = L(
        'Bu tarih için MT5 tick geçmişi yok; gerçekçi sentetik tick yolu kullanılıyor.',
        'No MT5 tick history for this date; using realistic synthetic tick path.',
      );
    } else {
      sourceBadge.textContent = L('Tick Hazır', 'Tick Ready');
    }
  };

  const syncUi = (st?: ReplayState) => {
    const state = st ?? workspace.replay.state;
    replayActiveFlag = state.active;
    barEl.hidden = !state.active;
    playPauseBtn.innerHTML = state.playing ? PAUSE_SVG : PLAY_SVG;
    stepTickBtn.disabled = replayMode === 'bar';
    statusText.textContent = `${formatUtcCursor(state.cursorTime)} · ${state.remaining} ${L('bar', 'bars')}`;
    updateBadge();
  };

  const setPickMode = (active: boolean) => {
    pickMode = active;
    pickBanner.hidden = !active;
    cutLine.hidden = !active;
    hostEl.classList.toggle('is-replay-picking', active);
  };

  const startFromTime = async (fromMs: number) => {
    setPickMode(false);
    lastTickInfo = null;
    tickProgressText = '';
    applyTickSource();
    await workspace.replay.start({ from: fromMs });
    syncUi();
  };

  const startFromBarsBack = async (barsBack: number) => {
    const sym = getActiveSymbol();
    const tf = getActiveTimeframe();
    const cached = provider.getCachedBars(sym, tf);
    if (cached.length >= 2) {
      const idx = Math.max(0, cached.length - 1 - barsBack);
      await startFromTime(cached[idx].time);
      return;
    }
    const bounds = workspace.replay.bounds;
    if (bounds) {
      const target = bounds.first + Math.floor((bounds.last - bounds.first) * 0.7);
      await startFromTime(target);
    }
  };

  // --- Pointer handling for Cut-Point selection ---
  const onHostPointerMove = (ev: PointerEvent) => {
    if (!pickMode) return;
    const rect = hostEl.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
    cutLine.style.left = `${x}px`;
    if (lastCrossTime !== null) {
      cutTag.textContent = formatUtcCursor(lastCrossTime);
    }
  };

  const onHostClickCapture = (ev: MouseEvent) => {
    if (!pickMode) return;
    const target = ev.target as HTMLElement | null;
    if (target && (pickBanner.contains(target) || barEl.contains(target))) {
      return;
    }
    // Ignore topbar clicks
    const rect = hostEl.getBoundingClientRect();
    if (ev.clientY - rect.top < 42) {
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();

    let chosenTime = lastCrossTime;
    if (chosenTime === null) {
      const vr = workspace.chart.getVisibleRange();
      if (vr && Number.isFinite(vr.from) && Number.isFinite(vr.to) && vr.to > vr.from) {
        const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
        chosenTime = Math.floor(vr.from + (vr.to - vr.from) * frac);
      }
    }
    if (chosenTime !== null && Number.isFinite(chosenTime)) {
      void startFromTime(chosenTime);
    } else {
      setPickMode(false);
    }
  };

  hostEl.addEventListener('pointermove', onHostPointerMove);
  hostEl.addEventListener('click', onHostClickCapture, true);

  // --- Draggable Replay Bar ---
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let barStartLeft = 0;
  let barStartTop = 0;

  const onDragStart = (ev: PointerEvent) => {
    dragging = true;
    const hostRect = hostEl.getBoundingClientRect();
    const barRect = barEl.getBoundingClientRect();
    dragStartX = ev.clientX;
    dragStartY = ev.clientY;
    barStartLeft = barRect.left - hostRect.left;
    barStartTop = barRect.top - hostRect.top;
    barEl.style.bottom = 'auto';
    barEl.style.transform = 'none';
    barEl.style.left = `${barStartLeft}px`;
    barEl.style.top = `${barStartTop}px`;
    dragHandle.setPointerCapture(ev.pointerId);
  };

  const onDragMove = (ev: PointerEvent) => {
    if (!dragging) return;
    const hostRect = hostEl.getBoundingClientRect();
    const maxLeft = Math.max(8, hostRect.width - barEl.offsetWidth - 8);
    const maxTop = Math.max(44, hostRect.height - barEl.offsetHeight - 8);
    const nextLeft = Math.max(8, Math.min(maxLeft, barStartLeft + (ev.clientX - dragStartX)));
    const nextTop = Math.max(44, Math.min(maxTop, barStartTop + (ev.clientY - dragStartY)));
    barEl.style.left = `${nextLeft}px`;
    barEl.style.top = `${nextTop}px`;
  };

  const onDragEnd = (ev: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    try {
      dragHandle.releasePointerCapture(ev.pointerId);
    } catch {
      // Ignore
    }
  };

  dragHandle.addEventListener('pointerdown', onDragStart);
  dragHandle.addEventListener('pointermove', onDragMove);
  dragHandle.addEventListener('pointerup', onDragEnd);

  // --- Button & Control Listeners ---
  quick50Btn.addEventListener('click', () => void startFromBarsBack(50));
  quick150Btn.addEventListener('click', () => void startFromBarsBack(150));
  cancelPickBtn.addEventListener('click', () => setPickMode(false));

  selectBarBtn.addEventListener('click', () => {
    if (workspace.replay.state.playing) {
      workspace.replay.pause();
    }
    setPickMode(true);
  });

  playPauseBtn.addEventListener('click', () => {
    if (workspace.replay.state.playing) {
      workspace.replay.pause();
    } else {
      workspace.replay.play(getIntervalMs());
    }
    syncUi();
  });

  stepTickBtn.addEventListener('click', () => {
    workspace.replay.stepUpdate();
    syncUi();
  });

  stepBarBtn.addEventListener('click', () => {
    workspace.replay.step();
    syncUi();
  });

  speedSelect.addEventListener('change', () => {
    const found = SPEED_PRESETS.find((p) => p.id === speedSelect.value);
    if (found) {
      speedPreset = found;
      if (workspace.replay.state.playing) {
        workspace.replay.play(getIntervalMs());
      }
    }
  });

  modeSelect.addEventListener('change', () => {
    replayMode = modeSelect.value as ReplayMode;
    lastTickInfo = null;
    tickProgressText = '';
    applyTickSource();
    if (workspace.replay.state.playing) {
      workspace.replay.play(getIntervalMs());
    }
    syncUi();
  });

  closeBtn.addEventListener('click', () => {
    setPickMode(false);
    workspace.replay.stop();
    syncUi();
  });

  // --- Keyboard shortcuts ---
  const onKeyDown = (ev: KeyboardEvent) => {
    const tag = (ev.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      return;
    }
    if (ev.key === 'Escape' && pickMode) {
      ev.preventDefault();
      setPickMode(false);
      return;
    }
    if (!workspace.replay.state.active) {
      return;
    }
    if (ev.key === ' ') {
      ev.preventDefault();
      if (workspace.replay.state.playing) {
        workspace.replay.pause();
      } else {
        workspace.replay.play(getIntervalMs());
      }
      syncUi();
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      if (ev.shiftKey) {
        workspace.replay.stepUpdate();
      } else {
        workspace.replay.step();
      }
      syncUi();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  // --- Vela Chart & Replay Subscriptions ---
  const unsubCrosshair = workspace.chart.renderer.onCrosshairMove((ev) => {
    if (typeof ev.time === 'number' && Number.isFinite(ev.time)) {
      lastCrossTime = ev.time;
    }
  });

  const unsubReplayStart = workspace.replay.on('replay:start', () => syncUi());
  const unsubReplayStep = workspace.replay.on('replay:step', () => {
    tickProgressText = '';
    syncUi();
  });
  const unsubReplayTick = workspace.chart.on('replay:tick', (payload) => {
    tickProgressText = `${payload.index + 1}/${payload.count}`;
    updateBadge();
  });
  const unsubReplayPlay = workspace.replay.on('replay:play', () => syncUi());
  const unsubReplayPause = workspace.replay.on('replay:pause', () => syncUi());
  const unsubReplayEnd = workspace.replay.on('replay:end', () => {
    lastTickInfo = null;
    tickProgressText = '';
    syncUi();
  });

  // Re-apply tick source if timeframe switches while in replay
  const unsubMarket = workspace.chart.on('market:changed', () => {
    if (workspace.replay.state.active) {
      applyTickSource();
      syncUi();
    }
  });

  activeTriggerCallback = () => {
    if (destroyed) return;
    if (workspace.replay.state.active) {
      if (workspace.replay.state.playing) {
        workspace.replay.pause();
      }
      setPickMode(!pickMode);
    } else {
      setPickMode(!pickMode);
    }
  };

  syncUi();

  return {
    enterPickMode() {
      setPickMode(true);
    },
    startFromTime,
    stop() {
      setPickMode(false);
      workspace.replay.stop();
      syncUi();
    },
    isActive() {
      return workspace.replay.state.active;
    },
    destroy() {
      destroyed = true;
      replayActiveFlag = false;
      activeTriggerCallback = null;
      hostEl.removeEventListener('pointermove', onHostPointerMove);
      hostEl.removeEventListener('click', onHostClickCapture, true);
      window.removeEventListener('keydown', onKeyDown);
      unsubCrosshair();
      unsubReplayStart();
      unsubReplayStep();
      unsubReplayTick();
      unsubReplayPlay();
      unsubReplayPause();
      unsubReplayEnd();
      unsubMarket();
      pickBanner.remove();
      cutLine.remove();
      barEl.remove();
    },
  };
}
