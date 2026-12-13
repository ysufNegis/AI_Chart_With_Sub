import { registerIcon, registerSidePanel, type Vela, type WidgetContext } from '@luxalgo/vela';
import { createAiConversation, type AiConversationHandle } from '@luxalgo/vela-ui/ai-conversation';
import { createAiMessage, type AiMessageHandle } from '@luxalgo/vela-ui/ai-message';
import {
  createAiModelSelector,
  type AiModel,
  type AiModelSelectorHandle,
} from '@luxalgo/vela-ui/ai-model-selector';
import {
  createAiPromptInput,
  type AiPromptInputHandle,
} from '@luxalgo/vela-ui/ai-prompt-input';
import { createAiResponse, type AiResponseHandle } from '@luxalgo/vela-ui/ai-response';
import { createAiTool, type AiToolHandle } from '@luxalgo/vela-ui/ai-tool';
import { buildChartContext } from '../context/ChartContextBuilder';
import type { ActionDispatcher } from '../engine/ActionDispatcher';
import type { PineManager } from '../engine/PineManager';
import { tradeSignalStore, type TradeSignalRecord } from '../engine/TradeSignalStore';
import { getLang, L } from '../i18n';
import type { Mt5Provider } from '../providers/Mt5Provider';

export interface AiSidePanelDeps {
  provider: Mt5Provider;
  pineManager: PineManager;
  getDispatcher: () => ActionDispatcher | null;
  onClaimRpcFocus?: () => void;
}

interface BackendModelItem {
  id: string;
  label: string;
  effort?: string;
}

interface BackendChatSession {
  id: string;
  title: string;
  model?: string | null;
  created_at?: number;
  updated_at?: number;
}

interface BackendChatMessage {
  id?: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  metadata?: Record<string, unknown> | null;
  created_at?: number;
}

const LAST_SESSION_STORAGE_KEY = 'vela_ai_last_session_id';

interface WsChatFrame {
  type?: string;
  session_id?: string;
  delta?: string;
  step_index?: number;
  step_type?: string;
  state?: string;
  label?: string;
  status?: string;
  error?: string;
  duration_seconds?: number;
}

let panelRegistered = false;
let currentDeps: AiSidePanelDeps | null = null;

function wsUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${path}`;
}

function renderSignalCard(
  sig: TradeSignalRecord,
  onRemove: (id: string) => void,
): HTMLElement {
  const card = document.createElement('div');
  const dirLower = sig.direction.toLowerCase();
  card.className = `vela-ai-signal-card is-${dirLower}`;
  card.setAttribute('data-testid', `ai-signal-card-${sig.id}`);

  const top = document.createElement('div');
  top.className = 'vela-ai-signal-top';

  const left = document.createElement('div');
  left.className = 'vela-ai-signal-title';

  const dirBadge = document.createElement('span');
  dirBadge.className = `vela-ai-signal-dir is-${dirLower}`;
  dirBadge.textContent = sig.direction;

  const symSpan = document.createElement('span');
  symSpan.className = 'vela-ai-signal-sym';
  symSpan.textContent = `${sig.symbol} · ${sig.timeframe}`;

  const statusBadge = document.createElement('span');
  statusBadge.className = `vela-ai-signal-status is-${sig.status.toLowerCase()}`;
  statusBadge.textContent = sig.status;

  left.append(dirBadge, symSpan, statusBadge);

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'vela-ai-signal-remove';
  removeBtn.textContent = L('Kaldır', 'Remove');
  removeBtn.addEventListener('click', () => onRemove(sig.id));

  top.append(left, removeBtn);
  card.appendChild(top);

  if (sig.direction !== 'NEUTRAL') {
    const grid = document.createElement('div');
    grid.className = 'vela-ai-signal-grid';
    const tpStr = sig.take_profits.map((tp, idx) => `TP${idx + 1}: ${tp}`).join(' / ');
    const rows: Array<[string, string]> = [
      ['Entry', `${sig.entry_price}`],
      ['SL', `${sig.stop_loss}`],
      [L('Hedef', 'Target'), tpStr || '-'],
      ['Net R:R', `${sig.net_rr} (${sig.spread_points} pts)`],
    ];
    for (const [k, v] of rows) {
      const cell = document.createElement('div');
      cell.className = 'vela-ai-signal-kv';
      const label = document.createElement('span');
      label.className = 'vela-ai-signal-k';
      label.textContent = k;
      const val = document.createElement('span');
      val.className = 'vela-ai-signal-v';
      val.textContent = v;
      cell.append(label, val);
      grid.appendChild(cell);
    }
    card.appendChild(grid);
  }

  if (sig.spread_warning) {
    const warn = document.createElement('div');
    warn.className = 'vela-ai-signal-warn';
    warn.textContent = L('Spread risk oranı yüksek (>= %35)', 'High spread risk ratio (>= 35%)');
    card.appendChild(warn);
  }

  if (sig.invalidation) {
    const inv = document.createElement('div');
    inv.className = 'vela-ai-signal-inv';
    inv.textContent = `${L('İptal', 'Invalidation')}: ${sig.invalidation}`;
    card.appendChild(inv);
  }

  return card;
}

export function registerAiSidePanel(deps: AiSidePanelDeps): void {
  currentDeps = deps;
  if (panelRegistered) {
    return;
  }
  panelRegistered = true;

  registerIcon(
    'vela-ai-sparkle',
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.5l1.6 3.9L13.5 7l-3.9 1.6L8 12.5 6.4 8.6 2.5 7l3.9-1.6L8 1.5z"/><path d="M13 11.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z"/></svg>',
  );

  registerSidePanel({
    id: 'ai-assistant',
    title: L('AI Asistan', 'AI Assistant'),
    icon: 'vela-ai-sparkle',
    order: 1,
    width: 380,
    resizable: true,
    minWidth: 320,
    maxWidth: 640,
    maximizable: true,
    placement: 'column',
    mount(ctx: WidgetContext, body: HTMLElement, header) {
      let currentChart: Vela | null = null;
      let sessionId = crypto.randomUUID().replace(/-/g, '');
      let modelEffortMap = new Map<string, string>();
      let selectedModel = 'gemini-4-hydrogen-medium';
      let includeScreenshot = false;
      let isStreaming = false;
      let ws: WebSocket | null = null;
      let wsReconnectTimer: number | null = null;
      let closed = false;

      let activeMsg: AiMessageHandle | null = null;
      let activeResponse: AiResponseHandle | null = null;
      let activeTypingEl: HTMLElement | null = null;
      let activeToolsGroup: HTMLDetailsElement | null = null;
      let activeToolsSummary: HTMLElement | null = null;
      let activeToolsBody: HTMLElement | null = null;
      const activeTools = new Map<string, AiToolHandle>();

      const updateToolsSummary = (finished: boolean) => {
        if (!activeToolsSummary || !activeToolsGroup) return;
        const count = activeTools.size;
        if (finished) {
          activeToolsGroup.classList.remove('is-running');
          activeToolsSummary.textContent = L(
            `${count} araç adımı tamamlandı`,
            `${count} tool step${count === 1 ? '' : 's'} completed`,
          );
        } else {
          activeToolsGroup.classList.add('is-running');
          activeToolsSummary.textContent = L(
            `Araçlar çalıştırılıyor (${count})...`,
            `Running tools (${count})...`,
          );
        }
      };

      const createChatMessage = (
        from: 'user' | 'assistant' | 'system',
        content: string | HTMLElement,
      ): AiMessageHandle => {
        const msgHandle = createAiMessage({ from, content });
        if (from === 'user' || from === 'assistant') {
          const meta = document.createElement('div');
          meta.className = `nc-ai-msg-meta is-${from}`;
          if (from === 'assistant') {
            const dot = document.createElement('span');
            dot.className = 'nc-ai-msg-dot';
            const label = document.createElement('span');
            label.textContent = 'NegisChart AI';
            meta.append(dot, label);
          } else {
            const label = document.createElement('span');
            label.textContent = L('Sen', 'You');
            meta.appendChild(label);
          }
          msgHandle.el.insertBefore(meta, msgHandle.content);
        }
        return msgHandle;
      };

      const clearTypingIndicator = () => {
        if (activeTypingEl) {
          activeTypingEl.remove();
          activeTypingEl = null;
        }
      };

      const attachTypingIndicator = (msgHandle: AiMessageHandle) => {
        clearTypingIndicator();
        const typing = document.createElement('div');
        typing.className = 'nc-ai-typing';
        typing.innerHTML =
          `<span class="nc-ai-typing-dots"><span></span><span></span><span></span></span><span class="nc-ai-typing-label">${L('Düşünüyor...', 'Thinking...')}</span>`;
        msgHandle.content.appendChild(typing);
        activeTypingEl = typing;
      };

      // Build panel DOM skeleton using Vela UI tokens & native AI components
      body.classList.add('vela-ai-panel-body');
      body.replaceChildren();

      // Header slot: status pill + snapshot toggle + new chat button
      const headerControls = document.createElement('div');
      headerControls.className = 'vela-ai-header-controls';

      const connPill = document.createElement('span');
      connPill.className = 'vela-ai-conn-pill';
      connPill.setAttribute('data-testid', 'ai-ws-status');
      connPill.textContent = L('Bağlanıyor', 'Connecting');

      const snapBtn = document.createElement('button');
      snapBtn.type = 'button';
      snapBtn.className = 'vela-ai-hdr-btn';
      snapBtn.title = L('Grafik PNG görüntüsünü isteme ekle', 'Attach chart PNG screenshot to prompt');
      snapBtn.textContent = 'PNG';
      snapBtn.addEventListener('click', () => {
        includeScreenshot = !includeScreenshot;
        snapBtn.classList.toggle('is-active', includeScreenshot);
      });

      const newChatBtn = document.createElement('button');
      newChatBtn.type = 'button';
      newChatBtn.className = 'vela-ai-hdr-btn';
      newChatBtn.setAttribute('data-testid', 'ai-new-chat-btn');
      newChatBtn.textContent = L('+ Yeni', '+ New');

      headerControls.append(connPill, snapBtn, newChatBtn);
      header.slot.replaceChildren(headerControls);

      // Segmented top tabs: "Sohbet" | "Tüm sohbetler" (matches dark Quant/NegisChart layout)
      const tabBarWrap = document.createElement('div');
      tabBarWrap.className = 'nc-ai-tabs-wrap';

      const tabBar = document.createElement('div');
      tabBar.className = 'nc-ai-tabs';
      tabBar.setAttribute('role', 'tablist');

      const chatTabBtn = document.createElement('button');
      chatTabBtn.type = 'button';
      chatTabBtn.className = 'nc-ai-tab is-active';
      chatTabBtn.setAttribute('role', 'tab');
      chatTabBtn.setAttribute('aria-selected', 'true');
      chatTabBtn.innerHTML =
        `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.5l1.4 3.5L13 6.5l-3.6 1.5L8 11.5 6.6 8 3 6.5l3.6-1.5L8 1.5z"/></svg><span>${L('Sohbet', 'Chat')}</span>`;

      const historyTabBtn = document.createElement('button');
      historyTabBtn.type = 'button';
      historyTabBtn.className = 'nc-ai-tab';
      historyTabBtn.setAttribute('role', 'tab');
      historyTabBtn.setAttribute('aria-selected', 'false');
      historyTabBtn.innerHTML =
        `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h7"/></svg><span>${L('Tüm sohbetler', 'All chats')}</span>`;

      tabBar.append(chatTabBtn, historyTabBtn);
      tabBarWrap.appendChild(tabBar);

      // "Tüm sohbetler" view (matches Vela All Chats screenshot 1:1)
      const historyView = document.createElement('div');
      historyView.className = 'nc-ai-history-view';
      historyView.hidden = true;

      const historySearchWrap = document.createElement('div');
      historySearchWrap.className = 'nc-ai-hist-search-wrap';
      historySearchWrap.innerHTML =
        '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="7" cy="7" r="4.8"/><path d="M10.6 10.6L14 14"/></svg>';
      const historySearchInput = document.createElement('input');
      historySearchInput.type = 'search';
      historySearchInput.className = 'nc-ai-hist-search';
      historySearchInput.placeholder = L(
        "Sohbetlerde ve script'lerde ara...",
        'Search chats and scripts...',
      );
      historySearchWrap.appendChild(historySearchInput);

      const historyNewBtn = document.createElement('button');
      historyNewBtn.type = 'button';
      historyNewBtn.className = 'nc-ai-hist-new-row';
      historyNewBtn.innerHTML = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 2.5l2 2-7.5 7.5H4v-2l7.5-7.5z"/><path d="M2.5 13.5h11"/></svg><span>${L('Yeni sohbet', 'New chat')}</span>`;

      const foldersHead = document.createElement('div');
      foldersHead.className = 'nc-ai-hist-section-head';
      foldersHead.innerHTML = `<span>${L('KLASÖRLER', 'FOLDERS')}</span><span class="nc-ai-hist-plus">+</span>`;

      const historyList = document.createElement('div');
      historyList.className = 'nc-ai-history-list';
      historyList.setAttribute('data-testid', 'ai-session-select');

      historyView.append(historySearchWrap, historyNewBtn, foldersHead, historyList);

      let activeTab: 'chat' | 'history' = 'chat';
      const setActiveTab = (tab: 'chat' | 'history') => {
        activeTab = tab;
        const isChat = tab === 'chat';
        chatTabBtn.classList.toggle('is-active', isChat);
        chatTabBtn.setAttribute('aria-selected', isChat ? 'true' : 'false');
        historyTabBtn.classList.toggle('is-active', !isChat);
        historyTabBtn.setAttribute('aria-selected', !isChat ? 'true' : 'false');
        usageStrip.hidden = !isChat;
        conversation.el.hidden = !isChat;
        promptHost.hidden = !isChat;
        historyView.hidden = isChat;
        syncEmptyLayout();
      };

      chatTabBtn.addEventListener('click', () => setActiveTab('chat'));
      historyTabBtn.addEventListener('click', () => {
        setActiveTab('history');
        void refreshSessions();
      });

      let sessions: BackendChatSession[] = [];
      const setLastSessionId = (id: string | null) => {
        try {
          if (id) {
            window.localStorage.setItem(LAST_SESSION_STORAGE_KEY, id);
          } else {
            window.localStorage.removeItem(LAST_SESSION_STORAGE_KEY);
          }
        } catch {
          // Ignore storage errors
        }
      };

      const getLastSessionId = (): string | null => {
        try {
          return window.localStorage.getItem(LAST_SESSION_STORAGE_KEY);
        } catch {
          return null;
        }
      };

      const recentCard = document.createElement('button');
      recentCard.type = 'button';
      recentCard.className = 'nc-ai-recent-card';
      recentCard.hidden = true;

      const updateRecentCard = () => {
        const activeScripts = currentDeps?.pineManager.listActive() ?? [];
        const latestScript = activeScripts[activeScripts.length - 1];
        const latestChat = sessions[0];
        if (!latestScript && !latestChat) {
          recentCard.hidden = true;
          return;
        }
        recentCard.replaceChildren();
        const k = document.createElement('span');
        k.className = 'nc-ai-recent-k';
        const v = document.createElement('span');
        v.className = 'nc-ai-recent-v';
        if (latestScript) {
          k.textContent = L('Son oluşturduğunuz script', 'Last created script');
          const t = latestScript.title.trim();
          v.textContent = t.length > 42 ? `${t.slice(0, 42)}…` : t;
          recentCard.onclick = () => {
            ctx.togglePanel('pine-editor', true);
          };
        } else if (latestChat) {
          k.textContent = L('Son sohbetiniz', 'Recent chat');
          const cleanTitle = (latestChat.title || L('Sohbet', 'Chat')).trim().replace(/\s+/g, ' ');
          v.textContent = cleanTitle.length > 42 ? `${cleanTitle.slice(0, 42)}…` : cleanTitle;
          recentCard.onclick = () => {
            void loadSessionMessages(latestChat.id);
          };
        }
        const arrow = document.createElement('span');
        arrow.className = 'nc-ai-recent-arrow';
        arrow.textContent = '›';
        const contentCol = document.createElement('div');
        contentCol.className = 'nc-ai-recent-col';
        contentCol.append(k, v);
        recentCard.append(contentCol, arrow);
        recentCard.hidden = false;
      };

      const bucketLabelForSession = (rawDate?: number | string): string => {
        if (rawDate === undefined || rawDate === null) return L('GEÇEN HAFTA', 'LAST WEEK');
        const ts = typeof rawDate === 'number' ? (rawDate < 1e12 ? rawDate * 1000 : rawDate) : Date.parse(rawDate);
        if (!Number.isFinite(ts)) return L('GEÇEN HAFTA', 'LAST WEEK');
        const diffDays = (Date.now() - ts) / 86_400_000;
        if (diffDays < 1) return L('BUGÜN', 'TODAY');
        if (diffDays < 2) return L('DÜN', 'YESTERDAY');
        if (diffDays < 8) return L('GEÇEN HAFTA', 'LAST WEEK');
        return L('DAHA ESKİ', 'OLDER');
      };

      const renderSessionOptions = (activeId: string) => {
        historyList.replaceChildren();
        updateRecentCard();

        const q = historySearchInput.value.trim().toLowerCase();
        const filtered = q
          ? sessions.filter((s) => (s.title || '').toLowerCase().includes(q))
          : sessions;

        if (filtered.length === 0) {
          const emptyList = document.createElement('div');
          emptyList.className = 'nc-ai-history-empty';
          emptyList.textContent = q
            ? L('Aramanızla eşleşen sohbet yok.', 'No matching chats found.')
            : L('Henüz kayıtlı sohbet yok.', 'No saved chats yet.');
          historyList.appendChild(emptyList);
          return;
        }

        const groups = new Map<string, BackendChatSession[]>();
        for (const s of filtered) {
          const bucket = bucketLabelForSession(s.updated_at);
          const arr = groups.get(bucket) ?? [];
          arr.push(s);
          groups.set(bucket, arr);
        }

        for (const [label, items] of groups.entries()) {
          const groupTitle = document.createElement('div');
          groupTitle.className = 'nc-ai-hist-group-lbl';
          groupTitle.textContent = label;
          historyList.appendChild(groupTitle);

          for (const s of items) {
            const row = document.createElement('div');
            row.className = `nc-ai-history-item${s.id === activeId ? ' is-active' : ''}`;

            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.className = 'nc-ai-history-open';
            const cleanTitle = (s.title || L('Sohbet', 'Chat')).trim().replace(/\s+/g, ' ');
            const titleDiv = document.createElement('div');
            titleDiv.className = 'nc-ai-hist-item-title';
            titleDiv.textContent = cleanTitle.length > 48 ? `${cleanTitle.slice(0, 48)}…` : cleanTitle;
            openBtn.appendChild(titleDiv);

            if (s.model) {
              const subDiv = document.createElement('div');
              subDiv.className = 'nc-ai-hist-item-sub';
              subDiv.textContent = s.model;
              openBtn.appendChild(subDiv);
            }

            openBtn.addEventListener('click', () => {
              void loadSessionMessages(s.id);
              setActiveTab('chat');
            });

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'nc-ai-history-del';
            delBtn.title = L('Sohbeti sil', 'Delete chat');
            delBtn.innerHTML =
              '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3.5 4.5h9M6 4.5V3h4v1.5M5 4.5l.5 8h5l.5-8"/></svg>';
            delBtn.addEventListener('click', (ev) => {
              ev.stopPropagation();
              void (async () => {
                try {
                  const resp = await fetch(`/api/ai/sessions/${encodeURIComponent(s.id)}`, {
                    method: 'DELETE',
                  });
                  if (resp.ok) {
                    if (s.id === sessionId) {
                      startNewChat();
                    }
                    await refreshSessions();
                  }
                } catch {
                  ctx.toast(L('Sohbet silinemedi.', 'Failed to delete chat.'), 'error');
                }
              })();
            });

            row.append(openBtn, delBtn);
            historyList.appendChild(row);
          }
        }
      };

      historySearchInput.addEventListener('input', () => renderSessionOptions(sessionId));

      const refreshSessions = async (): Promise<BackendChatSession[]> => {
        try {
          const resp = await fetch('/api/ai/sessions');
          if (!resp.ok) return sessions;
          const data = (await resp.json()) as { sessions?: BackendChatSession[] };
          sessions = Array.isArray(data.sessions) ? data.sessions : [];
          renderSessionOptions(sessionId);
          return sessions;
        } catch {
          return sessions;
        }
      };

      const loadSessionMessages = async (targetSessionId: string) => {
        if (!targetSessionId) return;
        if (isStreaming) {
          sendStop();
        }
        try {
          const resp = await fetch(
            `/api/ai/sessions/${encodeURIComponent(targetSessionId)}/messages`,
          );
          if (!resp.ok) return;
          const data = (await resp.json()) as { messages?: BackendChatMessage[] };
          const msgs = Array.isArray(data.messages) ? data.messages : [];
          sessionId = targetSessionId;
          setLastSessionId(targetSessionId);
          clearTypingIndicator();
          conversation.clear();
          activeMsg = null;
          activeResponse = null;
          activeToolsGroup = null;
          activeToolsSummary = null;
          activeToolsBody = null;
          activeTools.clear();
          setStreamingState(false);

          for (const m of msgs) {
            if (!m.content && m.role !== 'assistant') continue;
            if (m.role === 'assistant') {
              const r = createAiResponse({ text: m.content ?? '', streaming: false, size: 'sm' });
              const msgHandle = createChatMessage('assistant', r.el);
              conversation.append(msgHandle.el);
            } else {
              const msgHandle = createChatMessage(
                m.role === 'system' ? 'system' : 'user',
                m.content,
              );
              conversation.append(msgHandle.el);
            }
          }
          renderSessionOptions(sessionId);
          hasMessages = msgs.length > 0;
          syncEmptyLayout();
          conversation.scrollToEnd();
        } catch {
          ctx.toast(L('Sohbet geçmişi yüklenemedi.', 'Failed to load chat history.'), 'error');
        }
      };

      // Signal cards dock at top of body (rendered whenever tradeSignalStore has signals)
      const signalsHost = document.createElement('div');
      signalsHost.className = 'vela-ai-signals-host';
      signalsHost.setAttribute('data-testid', 'ai-signals-host');

      // Vela-exact Empty Hero (centered V mark + greeting; composer centers cleanly below it)
      const emptyStateEl = document.createElement('div');
      emptyStateEl.className = 'nc-ai-empty';

      const emptyIcon = document.createElement('div');
      emptyIcon.className = 'nc-ai-empty-mark';
      emptyIcon.innerHTML =
        '<svg viewBox="0 0 28 28" width="30" height="30" fill="none"><path d="M4.5 5.5L14 23l9.5-17.5h-4.4L14 15.2 8.9 5.5H4.5z" fill="currentColor"/><path d="M14 4.5l1.3 2.5h-2.6L14 4.5z" fill="currentColor" opacity="0.7"/></svg>';

      const emptyTitle = document.createElement('div');
      emptyTitle.className = 'nc-ai-empty-title';
      emptyTitle.textContent = L('Hazır olduğunuzda\nburadayım', 'Ready when\nyou are');

      emptyStateEl.append(emptyIcon, emptyTitle);

      // "Deneyin: Strateji" pill + "Son oluşturduğunuz script" card (shown under centered composer when empty)
      const heroFooter = document.createElement('div');
      heroFooter.className = 'nc-ai-hero-footer';

      const tryPresets: Array<{ label: string; prompt: string }> = [
        {
          label: L('Strateji', 'Strategy'),
          prompt: L('RSI + EMA kesişim stratejisi yaz ve backtest et', 'Write and backtest an RSI + EMA crossover strategy'),
        },
        {
          label: L('TP/SL Analiz', 'TP/SL Analysis'),
          prompt: L('Grafiği analiz et, long/short sinyal ve TP/SL çiz', 'Analyze the chart and draw a long/short TP/SL setup'),
        },
        {
          label: L('Destek / Direnç', 'Support / Resistance'),
          prompt: L('Grafikteki en önemli destek ve direnç seviyelerini çiz', 'Draw the key support and resistance levels on the chart'),
        },
      ];
      let tryIdx = 0;

      const tryPill = document.createElement('div');
      tryPill.className = 'nc-ai-try-pill';

      const tryMainBtn = document.createElement('button');
      tryMainBtn.type = 'button';
      tryMainBtn.className = 'nc-ai-try-main';

      const tryCycleBtn = document.createElement('button');
      tryCycleBtn.type = 'button';
      tryCycleBtn.className = 'nc-ai-try-cycle';
      tryCycleBtn.title = L('Diğer öneri', 'Next suggestion');
      tryCycleBtn.textContent = '⌄';

      const renderTryPill = () => {
        const item = tryPresets[tryIdx];
        tryMainBtn.innerHTML = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="5.5"/><path d="M8 2.5v2M8 11.5v2M2.5 8h2M11.5 8h2"/></svg><span>${L('Deneyin:', 'Try:')} <strong>${item.label}</strong></span>`;
      };
      renderTryPill();

      tryMainBtn.addEventListener('click', () => {
        const item = tryPresets[tryIdx];
        promptInput.textarea.value = item.prompt;
        promptInput.textarea.dispatchEvent(new Event('input', { bubbles: true }));
        promptInput.textarea.focus();
      });
      tryCycleBtn.addEventListener('click', () => {
        tryIdx = (tryIdx + 1) % tryPresets.length;
        renderTryPill();
      });

      tryPill.append(tryMainBtn, tryCycleBtn);
      heroFooter.append(tryPill, recentCard);

      let hasMessages = false;
      const syncEmptyLayout = () => {
        const isEmptyChat = activeTab === 'chat' && !hasMessages;
        body.classList.toggle('is-empty-chat', isEmptyChat);
        heroFooter.hidden = !isEmptyChat;
      };

      // Native @luxalgo/vela-ui AI Conversation
      const conversation: AiConversationHandle = createAiConversation({
        label: L('NegisChart AI Asistan Sohbeti', 'NegisChart AI Assistant Chat'),
        className: 'vela-ai-native-conversation',
        empty: emptyStateEl,
      });

      // Native @luxalgo/vela-ui AI Model Selector
      const modelSelector: AiModelSelectorHandle = createAiModelSelector({
        models: [
          {
            id: 'gemini-4-hydrogen-medium',
            name: 'Gemini 4 Hydrogen (Medium)',
            group: 'Google',
          },
        ],
        defaultValue: selectedModel,
        host: ctx.host,
        onValueChange(id) {
          selectedModel = id;
        },
      });

      // Native @luxalgo/vela-ui AI Prompt Input
      const promptHost = document.createElement('div');
      promptHost.className = 'vela-ai-prompt-host';

      const setStreamingState = (streaming: boolean) => {
        isStreaming = streaming;
        promptInput.setStatus(streaming ? 'streaming' : 'ready');
      };

      const sendStop = () => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'stop', session_id: sessionId }));
        }
      };

      const sendMessageToAi = async (cleanText: string) => {
        if (!cleanText) return;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          ctx.toast(
            L('AI WebSocket bağlantısı henüz hazır değil.', 'AI WebSocket connection is not ready yet.'),
            'error',
          );
          throw new Error('AI WebSocket disconnected');
        }

        currentDeps?.onClaimRpcFocus?.();

        const userMsg = createChatMessage('user', cleanText);
        conversation.append(userMsg.el);
        hasMessages = true;
        syncEmptyLayout();

        activeTools.clear();
        activeToolsGroup = null;
        activeToolsSummary = null;
        activeToolsBody = null;
        activeResponse = createAiResponse({ text: '', streaming: true, size: 'sm' });
        activeMsg = createChatMessage('assistant', activeResponse.el);
        attachTypingIndicator(activeMsg);
        conversation.append(activeMsg.el);
        conversation.scrollToEnd('smooth');
        setStreamingState(true);

        let chartContext: Record<string, unknown> | null = null;
        const activeChart = currentChart ?? (() => {
          try {
            return ctx.chart;
          } catch {
            return null;
          }
        })();
        if (currentDeps && activeChart) {
          try {
            const full = buildChartContext(
              activeChart,
              currentDeps.provider,
              currentDeps.pineManager,
            );
            chartContext = {
              symbol: full.symbol,
              timeframe: full.timeframe,
              replay: full.replay,
              bid: full.bid,
              ask: full.ask,
              spread_points: full.spread_points,
              spread_price: full.spread_price,
              atr14: full.atr14,
              lastBar: full.lastBar,
              swings: full.swings,
              recentBars: full.recentBars.slice(-40),
              visibleRange: full.visibleRange,
              loadedRange: full.loadedRange,
              activeScripts: full.activeScripts,
            };
          } catch {
            chartContext = null;
          }
        }

        let screenshotDataUrl: string | null = null;
        if (includeScreenshot && activeChart) {
          try {
            screenshotDataUrl = activeChart.renderer.screenshot();
          } catch {
            screenshotDataUrl = null;
          }
        }

        ws.send(
          JSON.stringify({
            type: 'send',
            session_id: sessionId,
            message: cleanText,
            model: selectedModel,
            effort: modelEffortMap.get(selectedModel) ?? 'medium',
            lang: getLang(),
            context: chartContext,
            screenshot_data_url: screenshotDataUrl,
          }),
        );
      };

      const promptInput: AiPromptInputHandle = createAiPromptInput({
        placeholder: L(
          'İndikatör/strateji yazdır veya analiz + TP/SL iste...',
          'Write an indicator/strategy or ask for analysis + TP/SL...',
        ),
        files: false,
        tools: modelSelector.el,
        onStop: () => {
          sendStop();
        },
        onSubmit: async ({ text }) => {
          await sendMessageToAi(text.trim());
        },
      });

      // Expose stable test hooks on native elements without altering behavior
      promptInput.textarea.setAttribute('data-testid', 'ai-prompt-textarea');
      const submitBtn = promptInput.el.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.setAttribute('data-testid', 'ai-prompt-submit');
      }

      // Native Continuous Auto-Watch Bar (Live & Bar Replay — zero hanging timers)
      const watchBar = document.createElement('div');
      watchBar.className = 'nc-ai-watch-bar';

      const watchToggleBtn = document.createElement('button');
      watchToggleBtn.type = 'button';
      watchToggleBtn.className = 'nc-ai-watch-btn';
      watchToggleBtn.setAttribute('data-testid', 'ai-autowatch-toggle');
      watchToggleBtn.textContent = L('● Canlı/Replay Takip: KAPALI', '● Auto-Watch: OFF');

      const watchModeSelect = document.createElement('select');
      watchModeSelect.className = 'nc-ai-watch-select';
      watchModeSelect.setAttribute('aria-label', L('Takip Sıklığı', 'Watch Frequency'));
      const watchOptions: Array<{ value: string; label: string }> = [
        { value: 'smart', label: L('Akıllı Tetik (0 Token)', 'Smart Trigger (0 Token)') },
        { value: 'bar-5', label: L('Her 5 Mum', 'Every 5 Bars') },
        { value: 'bar-10', label: L('Her 10 Mum', 'Every 10 Bars') },
        { value: 'sec-30', label: L('Her 30 sn', 'Every 30s') },
      ];
      for (const optDef of watchOptions) {
        const opt = document.createElement('option');
        opt.value = optDef.value;
        opt.textContent = optDef.label;
        watchModeSelect.appendChild(opt);
      }

      watchBar.append(watchToggleBtn, watchModeSelect);

      let autoWatchOn = false;
      let watchBarCounter = 0;
      let watchScannedBars = 0;
      let watchCooldownBars = 0;
      let watchLastBarTime = 0;
      let watchTimer: number | null = null;
      let unsubWatchReplayStep: (() => void) | null = null;
      let unsubWatchBar: (() => void) | null = null;

      const updateWatchLabel = () => {
        if (!autoWatchOn) {
          watchToggleBtn.textContent = L('● Canlı/Replay Takip: KAPALI', '● Auto-Watch: OFF');
          return;
        }
        if (watchModeSelect.value === 'smart') {
          watchToggleBtn.textContent = L(
            `● Takip Aktif · ${watchScannedBars} mum (0 token)`,
            `● Watching · ${watchScannedBars} bars (0 tokens)`,
          );
        } else {
          watchToggleBtn.textContent = L('● Canlı/Replay Takip: AKTİF', '● Auto-Watch: ON');
        }
      };

      /**
       * Zero-token local market-structure trigger detector.
       * Returns a trigger reason only when a meaningful breakout, displacement,
       * or key-level touch occurs—avoiding LLM calls on quiet sideways bars.
       */
      const detectLocalSmartTrigger = (): string | null => {
        if (!currentDeps) return null;
        const ch = currentChart ?? (() => {
          try {
            return ctx.chart;
          } catch {
            return null;
          }
        })();
        if (!ch) return null;
        const snap = buildChartContext(ch, currentDeps.provider, currentDeps.pineManager);
        const bars = snap.recentBars;
        if (bars.length < 15) return null;

        const curr = bars[bars.length - 1];
        const prev = bars[bars.length - 2];
        const atr = snap.atr14 && snap.atr14 > 0 ? snap.atr14 : Math.max(curr.high - curr.low, 1e-6);

        // 1. Swing High / Swing Low Breakout (BOS / CHoCH)
        const lastSwingHigh = snap.swings.highs[snap.swings.highs.length - 1];
        if (lastSwingHigh && prev.close <= lastSwingHigh.price && curr.close > lastSwingHigh.price) {
          return L(
            `Swing High kırılımı (${lastSwingHigh.price.toFixed(5)})`,
            `Swing High breakout (${lastSwingHigh.price.toFixed(5)})`,
          );
        }
        const lastSwingLow = snap.swings.lows[snap.swings.lows.length - 1];
        if (lastSwingLow && prev.close >= lastSwingLow.price && curr.close < lastSwingLow.price) {
          return L(
            `Swing Low kırılımı (${lastSwingLow.price.toFixed(5)})`,
            `Swing Low breakdown (${lastSwingLow.price.toFixed(5)})`,
          );
        }

        // 2. Strong Displacement / Impulse Candle (body >= 1.6 * ATR14)
        const body = Math.abs(curr.close - curr.open);
        if (body >= atr * 1.6) {
          const dir = curr.close >= curr.open ? L('Yükseliş', 'Bullish') : L('Düşüş', 'Bearish');
          return L(
            `Güçlü ${dir} impuls mumu (${(body / atr).toFixed(1)}x ATR)`,
            `Strong ${dir} displacement candle (${(body / atr).toFixed(1)}x ATR)`,
          );
        }

        // 3. Key horizontal drawing level touch (within 0.35 * ATR14)
        for (const d of snap.drawings) {
          if (d.type === 'hline' && d.anchors[0]) {
            const lvl = d.anchors[0].price;
            if (Math.abs(curr.close - lvl) <= atr * 0.35 && Math.abs(prev.close - lvl) > atr * 0.35) {
              return L(
                `Önemli seviye teması (${d.label || lvl.toFixed(5)})`,
                `Key level touch (${d.label || lvl.toFixed(5)})`,
              );
            }
          }
        }

        return null;
      };

      const triggerAutoWatchTurn = (reason?: string) => {
        if (!autoWatchOn || isStreaming || !ws || ws.readyState !== WebSocket.OPEN) {
          return;
        }
        const tag = reason ? `[AKILLI TETİK: ${reason}] ` : '[OTO-TAKİP] ';
        const promptText = L(
          `${tag}Güncel grafik/replay durumunu hemen analiz et. Geçerli yeni bir kurulum varsa grafiğe Entry/SL/TP çiz; yoksa mevcut durumu 2 kısa cümlede özetle.`,
          `${tag}Analyze the current chart/replay snapshot immediately. If a valid setup exists, draw Entry/SL/TP on the chart; otherwise summarize in 2 short sentences.`,
        );
        void sendMessageToAi(promptText).catch(() => {
          // Ignore transient disconnect
        });
      };

      const handleWatchNewBar = () => {
        if (!autoWatchOn) return;
        const mode = watchModeSelect.value;
        if (mode === 'smart') {
          watchScannedBars += 1;
          updateWatchLabel();
          if (watchCooldownBars > 0) {
            watchCooldownBars -= 1;
            return;
          }
          const triggerReason = detectLocalSmartTrigger();
          if (triggerReason) {
            watchCooldownBars = 3;
            triggerAutoWatchTurn(triggerReason);
          }
          return;
        }

        const everyN = Math.max(1, parseInt(mode.slice(4), 10) || 5);
        watchBarCounter += 1;
        if (watchBarCounter >= everyN) {
          watchBarCounter = 0;
          triggerAutoWatchTurn();
        }
      };

      const stopAutoWatchListeners = () => {
        if (watchTimer !== null) {
          window.clearInterval(watchTimer);
          watchTimer = null;
        }
        unsubWatchReplayStep?.();
        unsubWatchReplayStep = null;
        unsubWatchBar?.();
        unsubWatchBar = null;
      };

      const bindAutoWatch = () => {
        stopAutoWatchListeners();
        if (!autoWatchOn) return;

        const mode = watchModeSelect.value;
        if (mode.startsWith('sec-')) {
          const secs = Math.max(5, parseInt(mode.slice(4), 10) || 30);
          watchTimer = window.setInterval(() => triggerAutoWatchTurn(), secs * 1000);
          return;
        }

        const ch = currentChart ?? (() => {
          try {
            return ctx.chart;
          } catch {
            return null;
          }
        })();
        if (!ch) return;

        unsubWatchReplayStep = ch.on('replay:step', () => {
          handleWatchNewBar();
        });

        unsubWatchBar = ch.on('bar', (bar) => {
          if (ch.replay?.state.active) return; // replay:step handles replay mode
          if (bar.time > watchLastBarTime) {
            const hadPrev = watchLastBarTime > 0;
            watchLastBarTime = bar.time;
            if (hadPrev) {
              handleWatchNewBar();
            }
          }
        });
      };

      const setAutoWatch = (next: boolean) => {
        autoWatchOn = next;
        watchBarCounter = 0;
        watchScannedBars = 0;
        watchCooldownBars = 0;
        watchToggleBtn.classList.toggle('is-active', next);
        updateWatchLabel();
        if (next) {
          bindAutoWatch();
          // In smart mode, wait silently for the first structural trigger (0 tokens until an event hits)
          if (watchModeSelect.value !== 'smart') {
            triggerAutoWatchTurn();
          }
        } else {
          stopAutoWatchListeners();
        }
      };

      watchToggleBtn.addEventListener('click', () => setAutoWatch(!autoWatchOn));
      watchModeSelect.addEventListener('change', () => {
        if (autoWatchOn) {
          bindAutoWatch();
        }
      });

      const disclaimer = document.createElement('div');
      disclaimer.className = 'nc-ai-disclaimer';
      disclaimer.textContent = L(
        'NegisChart AI hata yapabilir. İşlem yapmadan önce önemli sonuçları kontrol edin.',
        'NegisChart AI can make mistakes. Verify important results before trading.',
      );

      // Antigravity Account Quota / Usage Strip
      const usageStrip = document.createElement('div');
      usageStrip.className = 'nc-ai-usage-strip';
      usageStrip.setAttribute('data-testid', 'ai-usage-strip');

      const usageItems = document.createElement('div');
      usageItems.className = 'nc-ai-usage-items';
      usageItems.textContent = L('Limitler yükleniyor...', 'Loading quota...');

      const usageRefreshBtn = document.createElement('button');
      usageRefreshBtn.type = 'button';
      usageRefreshBtn.className = 'nc-ai-usage-refresh';
      usageRefreshBtn.title = L('Antigravity limitlerini yenile', 'Refresh Antigravity quota');
      usageRefreshBtn.textContent = '↻';

      usageStrip.append(usageItems, usageRefreshBtn);

      interface UsageBucket {
        id?: string;
        name?: string;
        description?: string;
        window?: string;
        remaining_fraction?: number;
        reset_time?: string;
        disabled?: boolean;
      }
      interface UsageGroup {
        name?: string;
        description?: string;
        buckets?: UsageBucket[];
      }

      const loadUsageQuota = async (force = false) => {
        usageRefreshBtn.disabled = true;
        try {
          const resp = await fetch(`/api/ai/usage${force ? '?refresh=true' : ''}`);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const data = (await resp.json()) as {
            ok?: boolean;
            groups?: UsageGroup[];
            error?: string;
          };
          usageItems.replaceChildren();
          const groups = Array.isArray(data.groups) ? data.groups : [];
          if (!data.ok || groups.length === 0) {
            usageItems.textContent = L('Kota bilgisi alınamadı', 'Quota unavailable');
            return;
          }

          for (const grp of groups) {
            const shortGrp = (grp.name ?? '')
              .replace(/\s*Models\s*/i, '')
              .replace(/Claude and GPT/i, 'Claude/GPT')
              .trim();
            for (const b of grp.buckets ?? []) {
              if (b.disabled) continue;
              const pct = Math.max(0, Math.min(100, Math.round((b.remaining_fraction ?? 0) * 100)));
              const winTag = b.window === '5h' ? '5h' : b.window === 'weekly' ? L('Hafta', 'Wk') : (b.window ?? '');
              const chip = document.createElement('div');
              chip.className = 'nc-ai-usage-chip';
              const resetStr = b.reset_time
                ? new Date(b.reset_time).toLocaleString([], {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })
                : '';
              chip.title = `${grp.name ?? ''} — ${b.name ?? ''}: ${pct}%${resetStr ? ` (Reset: ${resetStr})` : ''}${b.description ? `\n${b.description}` : ''}`;

              const toneClass = pct >= 50 ? 'is-ok' : pct >= 20 ? 'is-warn' : 'is-low';
              chip.innerHTML = `<span class="nc-ai-usage-lbl">${shortGrp} ${winTag}</span><span class="nc-ai-usage-bar"><span class="nc-ai-usage-fill ${toneClass}" style="width:${pct}%"></span></span><span class="nc-ai-usage-pct ${toneClass}">${pct}%</span>`;
              usageItems.appendChild(chip);
            }
          }
        } catch {
          usageItems.textContent = L('Kota alınamadı', 'Quota error');
        } finally {
          usageRefreshBtn.disabled = false;
        }
      };

      usageRefreshBtn.addEventListener('click', () => {
        void loadUsageQuota(true);
      });
      void loadUsageQuota(false);

      promptHost.append(watchBar, promptInput.el, heroFooter, disclaimer);
      body.append(tabBarWrap, usageStrip, signalsHost, historyView, conversation.el, promptHost);
      syncEmptyLayout();

      const startNewChat = () => {
        if (isStreaming) {
          sendStop();
        }
        sessionId = crypto.randomUUID().replace(/-/g, '');
        setLastSessionId(null);
        clearTypingIndicator();
        conversation.clear();
        hasMessages = false;
        syncEmptyLayout();
        activeMsg = null;
        activeResponse = null;
        activeToolsGroup = null;
        activeToolsSummary = null;
        activeToolsBody = null;
        activeTools.clear();
        setStreamingState(false);
        renderSessionOptions('');
        if (activeTab !== 'chat') {
          setActiveTab('chat');
        }
      };

      newChatBtn.addEventListener('click', startNewChat);
      historyNewBtn.addEventListener('click', startNewChat);

      const handleRemoveSignal = async (signalId: string) => {
        const dispatcher = currentDeps?.getDispatcher();
        if (dispatcher) {
          await dispatcher.dispatch('clear_ai_signals', { signal_id: signalId });
        } else {
          tradeSignalStore.remove(signalId);
        }
        try {
          await fetch(`/api/signals/${encodeURIComponent(signalId)}`, { method: 'DELETE' });
        } catch {
          // Best-effort backend delete
        }
      };

      const renderSignals = (signals: TradeSignalRecord[]) => {
        signalsHost.replaceChildren();
        const visible = signals.slice(0, 4);
        signalsHost.style.display = visible.length > 0 ? 'flex' : 'none';
        for (const sig of visible) {
          signalsHost.appendChild(renderSignalCard(sig, (id) => void handleRemoveSignal(id)));
        }
      };

      const unsubSignals = tradeSignalStore.subscribe(renderSignals);
      void tradeSignalStore.loadFromBackend();

      // Hydrate persisted chat sessions and restore the last active chat if present
      void (async () => {
        const list = await refreshSessions();
        const savedId = getLastSessionId();
        if (savedId && list.some((s) => s.id === savedId)) {
          await loadSessionMessages(savedId);
        }
      })();

      const inferModelGroup = (id: string): string => {
        const lower = id.toLowerCase();
        if (lower.startsWith('cf:')) return 'Cloudflare Workers AI';
        if (lower.startsWith('zai:')) return 'Z.AI (GLM Free)';
        if (lower.startsWith('claude')) return 'Anthropic';
        if (lower.startsWith('gemini')) return 'Google';
        if (lower.startsWith('gpt') || lower.startsWith('o1') || lower.startsWith('o3') || lower.startsWith('o4')) {
          return 'OpenAI';
        }
        return 'AGY';
      };

      const loadAgyModels = async (forceRefresh = false) => {
        try {
          const url = forceRefresh ? '/api/ai/models?refresh=1' : '/api/ai/models';
          const resp = await fetch(url);
          if (!resp.ok) return;
          const data = (await resp.json()) as {
            default?: string;
            models?: BackendModelItem[];
          };
          if (data.models && data.models.length > 0) {
            modelEffortMap = new Map(
              data.models.map((m) => [m.id, m.effort ?? 'medium']),
            );
            const mapped: AiModel[] = data.models.map((m) => ({
              id: m.id,
              name: m.label,
              group: inferModelGroup(m.id),
              hint: m.effort,
            }));
            modelSelector.setModels(mapped);
            const stillAvailable = data.models.some((m) => m.id === selectedModel);
            const nextModel = stillAvailable
              ? selectedModel
              : (data.default ?? data.models[0].id);
            selectedModel = nextModel;
            modelSelector.setValue(nextModel);
          }
        } catch {
          // Keep current model list on transient errors
        }
      };

      // Load live models from `agy models` via backend /api/ai/models?refresh=1
      void loadAgyModels(true);

      const connectWs = () => {
        if (closed) return;
        const socket = new WebSocket(wsUrl('/ws/ai/chat'));
        ws = socket;

        socket.onopen = () => {
          connPill.textContent = L('Hazır', 'Ready');
          connPill.classList.add('is-ok');
        };

        socket.onmessage = (ev: MessageEvent<string>) => {
          let frame: WsChatFrame;
          try {
            frame = JSON.parse(ev.data) as WsChatFrame;
          } catch {
            return;
          }
          if (frame.session_id && frame.session_id !== sessionId) {
            return;
          }

          if (frame.type === 'assistant_start') {
            setStreamingState(true);
            return;
          }

          if (frame.type === 'text_delta' && typeof frame.delta === 'string') {
            clearTypingIndicator();
            if (!activeResponse) {
              activeResponse = createAiResponse({ text: '', streaming: true, size: 'sm' });
              activeMsg = createChatMessage('assistant', activeResponse.el);
              conversation.append(activeMsg.el);
            }
            activeResponse.append(frame.delta);
            if (conversation.atEnd) {
              conversation.scrollToEnd();
            }
            return;
          }

          if (frame.type === 'tool_step') {
            clearTypingIndicator();
            const key = `${frame.step_index ?? frame.label ?? activeTools.size}`;
            const label = frame.label || frame.step_type || 'MCP Tool';
            let tool = activeTools.get(key);
            if (!tool) {
              tool = createAiTool({
                name: label,
                state: frame.state === 'error' ? 'error' : 'running',
              });
              activeTools.set(key, tool);
              if (activeMsg) {
                if (!activeToolsGroup) {
                  activeToolsGroup = document.createElement('details');
                  activeToolsGroup.className = 'nc-ai-tools-group is-running';
                  activeToolsSummary = document.createElement('summary');
                  activeToolsSummary.className = 'nc-ai-tools-summary';
                  activeToolsBody = document.createElement('div');
                  activeToolsBody.className = 'nc-ai-tools-body';
                  activeToolsGroup.append(activeToolsSummary, activeToolsBody);
                  if (activeResponse) {
                    activeMsg.content.insertBefore(activeToolsGroup, activeResponse.el);
                  } else {
                    activeMsg.append(activeToolsGroup);
                  }
                }
                activeToolsBody?.appendChild(tool.el);
              }
              updateToolsSummary(false);
            }
            const stateLower = (frame.state || '').toLowerCase();
            if (stateLower === 'completed' || stateLower === 'done' || stateLower === 'success' || stateLower === 'succeeded') {
              tool.setState('completed');
            } else if (stateLower === 'error' || stateLower === 'failed') {
              tool.setError(L('Araç hatası', 'Tool error'));
            }
            return;
          }

          if (frame.type === 'assistant_done' || frame.type === 'stopped') {
            clearTypingIndicator();
            for (const tool of activeTools.values()) {
              if (tool.state === 'running' || tool.state === 'pending') {
                tool.setState('completed');
              }
            }
            if (activeToolsGroup) {
              updateToolsSummary(true);
            }
            if (activeResponse) {
              if (frame.type === 'stopped' && !activeResponse.text.trim()) {
                activeResponse.setText(L('[Yanıt durduruldu]', '[Response stopped]'));
              } else if (frame.error && !activeResponse.text.trim()) {
                activeResponse.setText(`${L('Hata', 'Error')}: ${frame.error}`);
              }
              activeResponse.setStreaming(false);
              activeResponse.flush();
            }
            setStreamingState(false);
            activeMsg = null;
            activeResponse = null;
            activeToolsGroup = null;
            activeToolsSummary = null;
            activeToolsBody = null;
            activeTools.clear();
            setLastSessionId(sessionId);
            void refreshSessions();
            void tradeSignalStore.loadFromBackend();
            return;
          }

          if (frame.type === 'error') {
            clearTypingIndicator();
            const errPrefix = L('Hata', 'Error');
            const unknownErr = L('Bilinmeyen hata', 'Unknown error');
            if (activeResponse) {
              activeResponse.setText(`${errPrefix}: ${frame.error ?? unknownErr}`);
              activeResponse.setStreaming(false);
              activeResponse.flush();
            } else {
              const errMsg = createChatMessage(
                'system',
                `${errPrefix}: ${frame.error ?? unknownErr}`,
              );
              conversation.append(errMsg.el);
            }
            setStreamingState(false);
            activeMsg = null;
            activeResponse = null;
            activeTools.clear();
          }
        };

        socket.onclose = () => {
          connPill.textContent = L('Yeniden bağlanıyor...', 'Reconnecting...');
          connPill.classList.remove('is-ok');
          if (isStreaming) {
            setStreamingState(false);
          }
          if (!closed) {
            wsReconnectTimer = window.setTimeout(connectWs, 1500);
          }
        };

        socket.onerror = () => {
          socket.close();
        };
      };

      connectWs();

      return {
        onChart(nextChart) {
          currentChart = nextChart;
          if (autoWatchOn) {
            bindAutoWatch();
          }
        },
        onOpen() {
          conversation.scrollToEnd();
          void loadAgyModels(true);
          void loadUsageQuota(false);
        },
        destroy() {
          closed = true;
          stopAutoWatchListeners();
          unsubSignals();
          if (wsReconnectTimer !== null) {
            window.clearTimeout(wsReconnectTimer);
          }
          ws?.close();
          conversation.destroy();
          modelSelector.destroy();
          promptInput.destroy();
        },
      };
    },
  });
}
