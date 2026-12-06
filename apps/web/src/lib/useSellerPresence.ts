import { useEffect, useRef, useState } from 'react';
import { SELLER_HEARTBEAT_INTERVAL_MS } from './liveApi';
import {
  hasSellerPayoutConfigured,
  sendBrowserSellerHeartbeat,
  type SellerVault,
} from './sellerVault';

export interface SellerPresenceState {
  advertising: boolean;
  online: boolean;
  listingsUpdated: number;
  lastHeartbeatAt: number | null;
  error: string | null;
}

/** Keep browser sellers in the same signed presence protocol as servers and custom clients. */
export function useSellerPresence(
  vault: SellerVault | null,
  enabled: boolean,
): SellerPresenceState {
  const [state, setState] = useState<SellerPresenceState>({
    advertising: false,
    online: false,
    listingsUpdated: 0,
    lastHeartbeatAt: null,
    error: null,
  });
  const inFlightRef = useRef(false);
  const listingCount = vault ? Object.keys(vault.catalog).length : 0;
  const ready = Boolean(enabled && vault && listingCount > 0 && hasSellerPayoutConfigured(vault));

  useEffect(() => {
    if (!ready || !vault) {
      setState({
        advertising: false,
        online: false,
        listingsUpdated: 0,
        lastHeartbeatAt: null,
        error: null,
      });
      return;
    }

    let active = true;
    const beat = async () => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      try {
        const result = await sendBrowserSellerHeartbeat(vault);
        if (!active) return;
        setState({
          advertising: true,
          online: true,
          listingsUpdated: result.listingsUpdated,
          lastHeartbeatAt: Date.now(),
          error: null,
        });
      } catch (error) {
        if (!active) return;
        setState((previous) => ({
          ...previous,
          advertising: true,
          online: false,
          error: error instanceof Error ? error.message : String(error),
        }));
      } finally {
        inFlightRef.current = false;
      }
    };

    setState((previous) => ({ ...previous, advertising: true, error: null }));
    void beat();
    const timer = window.setInterval(() => void beat(), SELLER_HEARTBEAT_INTERVAL_MS);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') void beat();
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
      // A best-effort offline notice supplements the indexer's 45-second lease expiry.
      void sendBrowserSellerHeartbeat(vault, true).catch(() => {});
    };
  }, [ready, vault]);

  return state;
}
