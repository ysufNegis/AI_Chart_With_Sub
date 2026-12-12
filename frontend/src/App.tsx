import { useEffect, useMemo, useState } from 'react';
import { WorkspaceShell } from './components/WorkspaceShell';
import { PineManager } from './engine/PineManager';
import { L } from './i18n';
import { Mt5Provider } from './providers/Mt5Provider';

export function App() {
  const provider = useMemo(() => new Mt5Provider(), []);
  const pineManager = useMemo(() => new PineManager(), []);

  const [booting, setBooting] = useState<boolean>(true);
  const [initialSymbol, setInitialSymbol] = useState<string>('EURUSD.r');

  useEffect(() => {
    let cancelled = false;

    const bootstrap = async () => {
      let chosenSymbol = 'EURUSD.r';
      try {
        const wlResp = await fetch('/api/watchlist');
        if (wlResp.ok) {
          const wl = (await wlResp.json()) as { items?: Array<{ symbol: string }> };
          if (wl.items && wl.items.length > 0) {
            chosenSymbol = wl.items[0].symbol;
          } else {
            const symResp = await fetch('/api/mt5/symbols?only_visible=true&limit=10');
            if (symResp.ok) {
              const syms = (await symResp.json()) as {
                symbols?: Array<{ ticker: string }>;
              };
              if (syms.symbols && syms.symbols.length > 0) {
                chosenSymbol = syms.symbols[0].ticker;
              }
            }
          }
        }
      } catch {
        // Keep default fallback symbol
      }

      if (!cancelled) {
        setInitialSymbol(chosenSymbol);
        setBooting(false);
      }
    };

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  if (booting) {
    return (
      <div className="boot-placeholder" data-testid="boot-placeholder">
        {L('MT5 bağlantısı hazırlanıyor...', 'Preparing MT5 connection...')}
      </div>
    );
  }

  return (
    <WorkspaceShell
      provider={provider}
      pineManager={pineManager}
      initialSymbol={initialSymbol}
      initialTimeframe="60"
    />
  );
}

export default App;
