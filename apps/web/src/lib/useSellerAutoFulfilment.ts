// Background fulfilment for browser-vault (and manual/offline bridge) sellers.
//
// While the Seller Dashboard is open, unfunded requests are sealed automatically and funded
// escrows are claimed automatically — no manual approval/claim clicks. The seller daemon keeps
// its own always-online responsibilities; this hook disables itself whenever that server is up
// so both paths never compete for the same request.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrowserBchNetwork } from '@hashwick/contracts/browser';
import { chainTicker, getActiveChain, type HashwickChain } from './chainConfig';
import {
  approveManualRequestLive,
  claimManualRequestLive,
  fetchPurchaseRequestLive,
  type LivePurchaseRequest,
  type LiveWalletStatus,
} from './liveApi';
import {
  approveRequestFromBrowserVault,
  claimRequestFromBrowserVault,
  hasSellerPayoutConfigured,
  loadSellerVault,
  type SellerOfferSession,
  type SellerVault,
} from './sellerVault';

/** Maximum automatic network attempts for one request status before asking the seller. */
const MAX_AUTO_ATTEMPTS = 5;
/** `waiting_confirm` means funds exist but may need a block; allow a longer automatic window. */
const MAX_WAITING_CONFIRM_ATTEMPTS = 30;
/** Minimum gap between automatic retries for the same request status. */
const RETRY_COOLDOWN_MS = 60_000;
/** Keep this many recent success entries in the activity list. */
const MAX_DONE_ENTRIES = 6;

export type SellerFulfilmentAction = 'seal-offer' | 'claim-escrow';
export type SellerFulfilmentPhase = 'working' | 'done' | 'error' | 'blocked';

export interface SellerFulfilmentEntry {
  /** `requestId:status`; a status transition creates a fresh entry. */
  key: string;
  requestId: string;
  listingId: string;
  action: SellerFulfilmentAction;
  phase: SellerFulfilmentPhase;
  /** Optional short error name shown above `message` (e.g. "Missing payout address"). */
  title?: string;
  message: string;
  attempts: number;
  updatedAt: number;
}

interface FulfilmentAttempt {
  count: number;
  lastAt: number;
}

interface PendingAction {
  request: LivePurchaseRequest;
  kind: 'offer-browser' | 'offer-bridge' | 'claim-browser' | 'claim-bridge';
}

interface BlockedAction {
  request: LivePurchaseRequest;
  action: SellerFulfilmentAction;
  title?: string;
  message: string;
}

export interface SellerAutoFulfilment {
  entries: SellerFulfilmentEntry[];
  working: SellerFulfilmentEntry[];
  errors: SellerFulfilmentEntry[];
  blocked: SellerFulfilmentEntry[];
  done: SellerFulfilmentEntry[];
  retry: (entry: SellerFulfilmentEntry) => void;
}

export interface SellerAutoFulfilmentOptions {
  enabled: boolean;
  requests: LivePurchaseRequest[];
  walletStatus: LiveWalletStatus | null;
  network: BrowserBchNetwork;
  chain?: HashwickChain;
  onRefresh: () => Promise<void>;
  /** Called after a browser-vault action persists a new offer session / claim state. */
  onVaultChanged?: () => void;
}

function findSession(
  vault: SellerVault | null,
  request: LivePurchaseRequest,
): SellerOfferSession | null {
  if (!vault) return null;
  return (
    vault.sessions[request.requestId] ??
    Object.values(vault.sessions).find(
      (session) =>
        (request.offerId != null && session.offerId === request.offerId) ||
        (request.hashLockHex != null && session.hashLockHex === request.hashLockHex),
    ) ??
    null
  );
}

function entryKey(request: LivePurchaseRequest): string {
  return `${request.requestId}:${request.status}`;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function maxAttemptsFor(request: LivePurchaseRequest): number {
  return request.status === 'waiting_confirm'
    ? MAX_WAITING_CONFIRM_ATTEMPTS
    : MAX_AUTO_ATTEMPTS;
}

/**
 * Drive automatic fulfilment from the currently known request list.
 * Returns the live activity/error feed so the dashboard can explain what is happening.
 */
export function useSellerAutoFulfilment({
  enabled,
  requests,
  walletStatus,
  network,
  chain = getActiveChain(),
  onRefresh,
  onVaultChanged,
}: SellerAutoFulfilmentOptions): SellerAutoFulfilment {
  const ticker = chainTicker(chain);
  const [entriesByKey, setEntriesByKey] = useState<Record<string, SellerFulfilmentEntry>>({});
  const [retryNonce, setRetryNonce] = useState(0);

  const mountedRef = useRef(true);
  const attemptsRef = useRef(new Map<string, FulfilmentAttempt>());
  const completedRef = useRef(new Set<string>());
  const inFlightRef = useRef(new Set<string>());
  const runningRef = useRef(false);
  const rerunRef = useRef(false);
  const processRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // The always-online seller server owns fulfilment while it is running.
  useEffect(() => {
    if (enabled) return;
    attemptsRef.current.clear();
    completedRef.current.clear();
    setEntriesByKey({});
  }, [enabled]);

  const recordEntry = useCallback((entry: SellerFulfilmentEntry) => {
    if (!mountedRef.current) return;
    setEntriesByKey((previous) => {
      const next = { ...previous, [entry.key]: entry };
      const finished = Object.values(next)
        .filter((candidate) => candidate.phase === 'done')
        .sort((a, b) => b.updatedAt - a.updatedAt);
      for (const stale of finished.slice(MAX_DONE_ENTRIES)) {
        delete next[stale.key];
      }
      return next;
    });
  }, []);

  const removeEntry = useCallback((key: string) => {
    if (!mountedRef.current) return;
    setEntriesByKey((previous) => {
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }, []);

  const processPending = useCallback(async () => {
    if (!enabled) return;

    // Re-read the vault on every pass: another tab (or an import) may have updated it.
    const vault = loadSellerVault();
    const actions: PendingAction[] = [];
    const blocked: BlockedAction[] = [];
    const requestsById = new Map(requests.map((request) => [request.requestId, request]));

    for (const request of requests) {
      if (request.status === 'requested') {
        // A buyer who let the Instant window close is not seller work.
        const instantWindowClosed =
          request.purchaseMode === 'instant' &&
          Boolean(request.offerDeadlineAt) &&
          Date.now() >= Date.parse(request.offerDeadlineAt!);
        if (instantWindowClosed) continue;

        if (vault && vault.identity.creator_id === request.creatorId) {
          // Deterministic K_master derivation also unlocks listings missing from this catalog
          // (e.g. an export-once backup imported on a second device).
          actions.push({ request, kind: 'offer-browser' });
        } else if (walletStatus) {
          actions.push({ request, kind: 'offer-bridge' });
        } else {
          blocked.push({
            request,
            action: 'seal-offer',
            message: `Master key (K_master) for "${request.listingId}" is not in this browser's Seller Vault. Import the keyfile used to add it, then this request will be sealed automatically.`,
          });
        }
      } else if (request.status === 'funded' || request.status === 'waiting_confirm') {
        const session = findSession(vault, request);
        if (session && vault) {
          if (!hasSellerPayoutConfigured(vault) && !session.payoutAddress) {
            blocked.push({
              request,
              action: 'claim-escrow',
              title: 'Missing payout address',
              message:
                `Add a ${ticker === 'KAS' ? 'Kaspa' : 'BCH'} payout xpub or address in Settings & Backup so funded escrows can be claimed automatically.`,
            });
          } else {
            actions.push({ request, kind: 'claim-browser' });
          }
        } else if (walletStatus) {
          actions.push({ request, kind: 'claim-bridge' });
        } else {
          blocked.push({
            request,
            action: 'claim-escrow',
            message: `Preimage for a funded escrow is not in this browser's Seller Vault. Import the keyfile that accepted the order.`,
          });
        }
      }
    }

    // Cancelled or already-transitioned requests must never look like pending work.
    if (mountedRef.current) {
      setEntriesByKey((previous) => {
        let changed = false;
        const next = { ...previous };
        for (const [key, entry] of Object.entries(next)) {
          const request = requestsById.get(entry.requestId);
          if (
            request &&
            (request.status === 'cancelled' ||
              (entry.phase !== 'done' && key !== entryKey(request)))
          ) {
            delete next[key];
            changed = true;
          }
        }
        return changed ? next : previous;
      });
    }

    for (const item of blocked) {
      const key = entryKey(item.request);
      recordEntry({
        key,
        requestId: item.request.requestId,
        listingId: item.request.listingId,
        action: item.action,
        phase: 'blocked',
        title: item.title,
        message: item.message,
        attempts: 0,
        updatedAt: Date.now(),
      });
    }

    for (const action of actions) {
      if (!mountedRef.current) return;

      const { request } = action;
      const key = entryKey(request);
      if (completedRef.current.has(key) || inFlightRef.current.has(request.requestId)) continue;

      const attempts = attemptsRef.current.get(key);
      if (attempts) {
        if (attempts.count >= maxAttemptsFor(request)) continue;
        if (Date.now() - attempts.lastAt < RETRY_COOLDOWN_MS) continue;
      }

      // The 30s poll can be stale; never act on a request that just changed state.
      const fresh = await fetchPurchaseRequestLive(request.requestId);
      if (!mountedRef.current) return;
      const isClaimAction = action.kind === 'claim-browser' || action.kind === 'claim-bridge';
      const freshStatusMatches = isClaimAction
        ? fresh?.status === 'funded' || fresh?.status === 'waiting_confirm'
        : fresh?.status === 'requested';
      if (!freshStatusMatches) continue;

      inFlightRef.current.add(request.requestId);
      const isClaim = isClaimAction;
      recordEntry({
        key,
        requestId: request.requestId,
        listingId: request.listingId,
        action: isClaim ? 'claim-escrow' : 'seal-offer',
        phase: 'working',
        message: isClaim
          ? 'Claiming funded escrow and releasing the decryption key…'
          : 'Sealing the PQ offer to the buyer’s ML-KEM-768 key…',
        attempts: attempts?.count ?? 0,
        updatedAt: Date.now(),
      });

      try {
        let message = '';
        if (action.kind === 'offer-browser') {
          if (!vault) throw new Error('Browser Seller Vault is unavailable.');
          const updated = await approveRequestFromBrowserVault(vault, request, chain, network);
          message = `Sealed offer for "${request.listingId}" and sent it to the buyer${
            updated.offerId ? ` (${updated.offerId.slice(0, 8)}…)` : ''
          }.`;
        } else if (action.kind === 'offer-bridge') {
          await approveManualRequestLive(request.requestId);
          message = `Sealed offer for "${request.listingId}" and sent it to the buyer.`;
        } else if (action.kind === 'claim-browser') {
          if (!vault) throw new Error('Browser Seller Vault is unavailable.');
          const result = await claimRequestFromBrowserVault(vault, request, chain, network);
          message = `Claimed ${(result.payoutSats / 1e8).toFixed(6)} ${ticker} for "${request.listingId}" · txid: ${result.claimTxId}`;
        } else {
          const result = await claimManualRequestLive(request.requestId);
          message = `Claimed "${request.listingId}" on ${ticker} · txid: ${result.claimTxId}`;
        }

        completedRef.current.add(key);
        attemptsRef.current.delete(key);
        if (action.kind === 'offer-browser' || action.kind === 'claim-browser') {
          onVaultChanged?.();
        }
        recordEntry({
          key,
          requestId: request.requestId,
          listingId: request.listingId,
          action: isClaim ? 'claim-escrow' : 'seal-offer',
          phase: 'done',
          message,
          attempts: 0,
          updatedAt: Date.now(),
        });
        await onRefresh();
      } catch (err) {
        // Another tab/server may have completed (or the buyer cancelled) while we tried.
        const fresh = await fetchPurchaseRequestLive(request.requestId);
        if (!mountedRef.current) return;
        if (fresh?.status === 'cancelled') {
          removeEntry(key);
          attemptsRef.current.delete(key);
          continue;
        }
        // The buyer's Instant window closed before the seal landed. That is an expected race,
        // not a seller failure, so stay silent instead of asking the seller to retry.
        const expiredDuringSeal =
          !isClaim &&
          fresh?.status === 'requested' &&
          fresh.purchaseMode === 'instant' &&
          Boolean(fresh.offerDeadlineAt) &&
          Date.now() >= Date.parse(fresh.offerDeadlineAt!);
        if (expiredDuringSeal) {
          removeEntry(key);
          attemptsRef.current.delete(key);
          continue;
        }
        const alreadyFulfilled = fresh
          ? isClaim
            ? fresh.status === 'claimed'
            : fresh.status === 'offered'
          : false;
        if (alreadyFulfilled) {
          completedRef.current.add(key);
          attemptsRef.current.delete(key);
          recordEntry({
            key,
            requestId: request.requestId,
            listingId: request.listingId,
            action: isClaim ? 'claim-escrow' : 'seal-offer',
            phase: 'done',
            message: isClaim
              ? `"${request.listingId}" was already claimed by another session.`
              : `"${request.listingId}" was already sealed by another session.`,
            attempts: 0,
            updatedAt: Date.now(),
          });
          continue;
        }

        const nextAttempt = (attempts?.count ?? 0) + 1;
        attemptsRef.current.set(key, { count: nextAttempt, lastAt: Date.now() });
        const retrying = nextAttempt < maxAttemptsFor(request);
        recordEntry({
          key,
          requestId: request.requestId,
          listingId: request.listingId,
          action: isClaim ? 'claim-escrow' : 'seal-offer',
          phase: 'error',
          message: `${describeError(err)}${
            retrying ? ' Retrying automatically in about a minute.' : ' Automatic retries paused.'
          }`,
          attempts: nextAttempt,
          updatedAt: Date.now(),
        });
      } finally {
        inFlightRef.current.delete(request.requestId);
      }
    }
  }, [enabled, network, chain, ticker, onRefresh, onVaultChanged, recordEntry, removeEntry, requests, walletStatus]);

  processRef.current = processPending;

  const pump = useCallback(() => {
    if (runningRef.current) {
      rerunRef.current = true;
      return;
    }
    runningRef.current = true;
    void (async () => {
      try {
        do {
          rerunRef.current = false;
          await processRef.current();
        } while (rerunRef.current && mountedRef.current);
      } finally {
        runningRef.current = false;
      }
    })();
  }, []);

  useEffect(() => {
    pump();
  }, [pump, requests, walletStatus, network, chain, enabled, retryNonce]);

  const retry = useCallback((entry: SellerFulfilmentEntry) => {
    attemptsRef.current.delete(entry.key);
    completedRef.current.delete(entry.key);
    setEntriesByKey((previous) => {
      if (!previous[entry.key]) return previous;
      const next = { ...previous };
      delete next[entry.key];
      return next;
    });
    setRetryNonce((nonce) => nonce + 1);
  }, []);

  const entries = Object.values(entriesByKey).sort((a, b) => b.updatedAt - a.updatedAt);

  return {
    entries,
    working: entries.filter((entry) => entry.phase === 'working'),
    errors: entries.filter((entry) => entry.phase === 'error'),
    blocked: entries.filter((entry) => entry.phase === 'blocked'),
    done: entries.filter((entry) => entry.phase === 'done'),
    retry,
  };
}
