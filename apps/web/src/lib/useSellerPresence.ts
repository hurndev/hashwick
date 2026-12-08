import { useCallback, useEffect, useRef, useState } from 'react';
import { SELLER_HEARTBEAT_INTERVAL_MS } from './liveApi';
import {
  hasSellerPayoutConfigured,
  sendBrowserSellerHeartbeat,
  type SellerVault,
} from './sellerVault';

export interface RestoredInactivityNotice {
  count: number;
  thresholdHours: number;
}

export interface SellerPresenceState {
  advertising: boolean;
  online: boolean;
  listingsUpdated: number;
  lastHeartbeatAt: number | null;
  error: string | null;
  /** Set when a heartbeat brought auto-hidden listings back online; cleared by dismissal or identity change. */
  restoredFromInactivity: RestoredInactivityNotice | null;
}

export interface SellerPresenceResult extends SellerPresenceState {
  /** Clear the restored-from-inactivity notice without waiting for an identity change. */
  dismissRestoredNotice: () => void;
}

/** Keep browser sellers in the same signed presence protocol as servers and custom clients. */
export function useSellerPresence(
  vault: SellerVault | null,
  enabled: boolean,
  listingIds?: string[],
  onOnline?: () => void,
): SellerPresenceResult {
  const [state, setState] = useState<SellerPresenceState>({
    advertising: false,
    online: false,
    listingsUpdated: 0,
    lastHeartbeatAt: null,
    error: null,
    restoredFromInactivity: null,
  });
  const inFlightRef = useRef(false);
  const wasOnlineRef = useRef(false);
  const resolvedIds = listingIds ?? (vault ? Object.keys(vault.catalog) : []);
  const listingIdsKey = resolvedIds.join(',');
  const creatorId = vault?.identity.creator_id ?? '';
  const ready = Boolean(
    enabled && vault && resolvedIds.length > 0 && hasSellerPayoutConfigured(vault),
  );

  // Keep latest vault/listingIds/callback in refs so routine vault updates (saving a session or
  // profile) never fire a spurious `offline: true` cleanup heartbeat that races with the next beat.
  const latestRef = useRef({ vault, resolvedIds, onOnline });
  latestRef.current = { vault, resolvedIds, onOnline };

  useEffect(() => {
    if (!ready || !creatorId) {
      wasOnlineRef.current = false;
      setState({
        advertising: false,
        online: false,
        listingsUpdated: 0,
        lastHeartbeatAt: null,
        error: null,
        restoredFromInactivity: null,
      });
      return;
    }

    let active = true;
    const beat = async () => {
      const currentVault = latestRef.current.vault;
      const currentIds = latestRef.current.resolvedIds;
      if (!currentVault || currentIds.length === 0 || inFlightRef.current) return;
      inFlightRef.current = true;
      try {
        const result = await sendBrowserSellerHeartbeat(currentVault, false, currentIds);
        if (!active) return;
        const justCameOnline = !wasOnlineRef.current;
        wasOnlineRef.current = true;
        setState((previous) => ({
          advertising: true,
          online: true,
          listingsUpdated: result.listingsUpdated,
          lastHeartbeatAt: Date.now(),
          error: null,
          // A fresh "restored from inactivity" notice replaces any stale one; periodic beats
          // without a notice preserve whatever is already showing until dismissed.
          restoredFromInactivity:
            result.restoredFromInactivity ?? previous.restoredFromInactivity,
        }));
        if (justCameOnline) {
          latestRef.current.onOnline?.();
        }
      } catch (error) {
        if (!active) return;
        wasOnlineRef.current = false;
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
      wasOnlineRef.current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
      // A best-effort offline notice supplements the indexer's 45-second lease expiry.
      const lastVault = latestRef.current.vault;
      const lastIds = latestRef.current.resolvedIds;
      if (lastVault && lastIds.length > 0) {
        void sendBrowserSellerHeartbeat(lastVault, true, lastIds).catch(() => {});
      }
    };
  }, [ready, creatorId]);

  // If the seller's active listing set changes while already online, immediately beat with the new IDs.
  useEffect(() => {
    if (!ready || !listingIdsKey) return;
    const currentVault = latestRef.current.vault;
    const currentIds = latestRef.current.resolvedIds;
    if (!currentVault || currentIds.length === 0 || inFlightRef.current) return;
    let active = true;
    void sendBrowserSellerHeartbeat(currentVault, false, currentIds)
      .then((result) => {
        if (!active || !result.restoredFromInactivity) return;
        setState((previous) => ({
          ...previous,
          restoredFromInactivity: result.restoredFromInactivity ?? previous.restoredFromInactivity,
        }));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [ready, listingIdsKey]);

  const dismissRestoredNotice = useCallback(() => {
    setState((previous) =>
      previous.restoredFromInactivity ? { ...previous, restoredFromInactivity: null } : previous,
    );
  }, []);

  return { ...state, dismissRestoredNotice };
}
