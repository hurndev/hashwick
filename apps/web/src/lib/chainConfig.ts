// Single source of truth for the storefront's active chain/network configuration.
//
// The build-time default comes from Vite env vars, then live indexer responses sync the runtime
// state through `setActiveChain` so chain-aware UI never guesses from a hardcoded ticker.

import { isValidKaspaAddress, type KaspaNetwork } from '@hashwick/contracts/browser';

export type HashwickChain = 'bch' | 'kaspa';
export type HashwickNetwork = 'chipnet' | 'testnet-10' | 'mainnet';

const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};

function initialChain(): HashwickChain {
  return env.VITE_HASHWICK_CHAIN === 'kaspa' ? 'kaspa' : 'bch';
}

/**
 * True for Kaspa storefront deployments (the kas.hashwick.org build). The chain
 * switcher dropdown is only rendered there; the BCH deployment shows no chain
 * control in the top bar at all. Based on the build-time chain, not the
 * runtime-synced active chain.
 */
export function isKaspaDeployment(): boolean {
  return initialChain() === 'kaspa';
}

function defaultNetworkFor(chain: HashwickChain): HashwickNetwork {
  if (chain === 'kaspa') return 'testnet-10';
  return 'chipnet';
}

function initialNetwork(chain: HashwickChain): HashwickNetwork {
  const raw = env.VITE_HASHWICK_NETWORK;
  if (raw === 'mainnet' || raw === 'testnet-10' || raw === 'chipnet') {
    // Never let a BCH network leak onto a Kaspa build (and vice versa).
    if (chain === 'kaspa' && raw === 'chipnet') return 'testnet-10';
    if (chain === 'bch' && raw === 'testnet-10') return 'chipnet';
    return raw;
  }
  return defaultNetworkFor(chain);
}

let activeChain: HashwickChain = initialChain();
let activeNetwork: HashwickNetwork = initialNetwork(activeChain);

/** Update the runtime chain/network after a successful indexer probe. */
export function setActiveChain(chain: HashwickChain, network?: HashwickNetwork): void {
  activeChain = chain;
  if (network) {
    activeNetwork = network;
  } else if (chain === 'kaspa' && activeNetwork === 'chipnet') {
    activeNetwork = 'testnet-10';
  } else if (chain === 'bch' && activeNetwork === 'testnet-10') {
    activeNetwork = 'chipnet';
  }
}

export function getActiveChain(): HashwickChain {
  return activeChain;
}

export function getActiveNetwork(): HashwickNetwork {
  return activeNetwork;
}

export function isKaspaChain(chain: HashwickChain = activeChain): boolean {
  return chain === 'kaspa';
}

export function getActiveKaspaNetwork(): KaspaNetwork {
  return activeNetwork === 'mainnet' ? 'mainnet' : 'testnet-10';
}

export function chainTicker(chain: HashwickChain = activeChain): 'KAS' | 'BCH' {
  return chain === 'kaspa' ? 'KAS' : 'BCH';
}

/**
 * Display unit for amounts on this deployment: testnets read `tBCH`/`tKAS`
 * so nobody mistakes test coins for real money. Derived purely from the
 * active network — a mainnet deployment (VITE_HASHWICK_NETWORK=mainnet +
 * indexer on mainnet) flips every label to `BCH`/`KAS` automatically, no
 * code changes needed. Chain *names* in prose ("BCH wallet", "BCH block
 * hash") deliberately stay `chainTicker`/`chainName`: tBCH is a unit, not
 * a different chain.
 */
export function chainUnit(
  chain: HashwickChain = activeChain,
  network: HashwickNetwork = activeNetwork,
): 'tBCH' | 'BCH' | 'tKAS' | 'KAS' {
  if (chain === 'kaspa') return network === 'mainnet' ? 'KAS' : 'tKAS';
  return network === 'mainnet' ? 'BCH' : 'tBCH';
}

export function chainName(chain: HashwickChain = activeChain): 'Kaspa' | 'Bitcoin Cash' {
  return chain === 'kaspa' ? 'Kaspa' : 'Bitcoin Cash';
}

export function chainSmallestUnit(chain: HashwickChain = activeChain): 'sompi' | 'sats' {
  return chain === 'kaspa' ? 'sompi' : 'sats';
}

/** Human badge shown next to wallet/payment UI. */
export function chainNetworkBadgeLabel(
  chain: HashwickChain = activeChain,
  network: HashwickNetwork = activeNetwork,
): string {
  if (chain === 'kaspa') {
    return network === 'mainnet' ? 'Kaspa Mainnet' : 'KAS Testnet-10';
  }
  return network === 'mainnet' ? 'BCH Mainnet' : 'BCH Chipnet';
}

/** Kaspa instant-purchase relative DAA-score timeout (~20 min at 10 BPS). */
export const KASPA_INSTANT_REFUND_TIMEOUT_DAA = 12_000;
/** Kaspa default manual refund timeout (~24 h at 10 BPS). */
export const KASPA_DEFAULT_MANUAL_REFUND_TIMEOUT_DAA = 864_000;
/** Legacy BCH instant-purchase refund timeout (2 blocks, ~20 min). */
export const BCH_INSTANT_REFUND_TIMEOUT_BLOCKS = 2;

export function getInstantRefundTimeoutBlocks(chain: HashwickChain = activeChain): number {
  return chain === 'kaspa' ? KASPA_INSTANT_REFUND_TIMEOUT_DAA : BCH_INSTANT_REFUND_TIMEOUT_BLOCKS;
}

/** Convert human refund hours to chain-native relative-lock units. */
export function hoursToRefundBlocks(hours: number, chain: HashwickChain = activeChain): number {
  const safe = Number.isFinite(hours) ? Math.max(0, hours) : 0;
  if (chain === 'kaspa') {
    return Math.max(600, Math.round(safe * 36_000));
  }
  return Math.max(6, Math.round(safe * 6));
}

/** Convert chain-native relative-lock units back to whole hours (minimum 1). */
export function refundBlocksToHours(blocks: number, chain: HashwickChain = activeChain): number {
  const safe = Number.isFinite(blocks) ? Math.max(0, blocks) : 0;
  if (chain === 'kaspa') {
    return Math.max(1, Math.round(safe / 36_000));
  }
  return Math.max(1, Math.round(safe / 6));
}

export function getExplorerTxUrl(
  txid: string,
  chain: HashwickChain = activeChain,
  network: HashwickNetwork = activeNetwork,
): string {
  if (chain === 'kaspa') {
    return network === 'mainnet'
      ? `https://explorer.kaspa.org/txs/${txid}`
      : `https://explorer-tn10.kaspa.org/txs/${txid}`;
  }
  return network === 'mainnet'
    ? `https://blockchair.com/bitcoin-cash/transaction/${txid}`
    : `https://chipnet.chaingraph.cash/tx/${txid}`;
}

const BCH_CASHADDR_RE = /^(?:bitcoincash|bchtest):[qp][a-z0-9]{20,}$/i;

export function isValidChainAddress(
  address: string,
  chain: HashwickChain = activeChain,
  network: HashwickNetwork = activeNetwork,
): boolean {
  const trimmed = address.trim();
  if (!trimmed) return false;
  if (chain === 'kaspa') {
    return isValidKaspaAddress(
      trimmed,
      network === 'mainnet' ? 'mainnet' : 'testnet-10',
    );
  }
  return BCH_CASHADDR_RE.test(trimmed);
}

/** Payment URI / QR payload. Works for `kaspa:`/`kaspatest:` and `bitcoincash:`/`bchtest:`. */
export function buildPaymentUri(address: string, amountCoins: number): string {
  return `${address}?amount=${amountCoins}`;
}

export const DEFAULT_CHAIN_STOREFRONT_URLS: Record<HashwickChain, string> = {
  bch: 'https://hashwick.org',
  kaspa: 'https://kas.hashwick.org',
};

/**
 * Resolve the storefront URL for switching between BCH and Kaspa deployments.
 *
 * Precedence:
 * 1. Explicit `VITE_HASHWICK_BCH_URL` / `VITE_HASHWICK_KASPA_URL` build-time env vars.
 * 2. When running locally on `localhost` / `127.0.0.1`, pair the standard local dev ports
 *    (`:5173` BCH ↔ `:5174` Kaspa) or Docker preview ports (`:4173` BCH ↔ `:4183` Kaspa).
 * 3. Canonical production URLs (`https://hashwick.org` / `https://kas.hashwick.org`).
 */
export function getChainStorefrontUrl(
  chain: HashwickChain,
  currentLocation?: { protocol?: string; hostname?: string; port?: string },
): string {
  const configured =
    chain === 'kaspa' ? env.VITE_HASHWICK_KASPA_URL : env.VITE_HASHWICK_BCH_URL;
  const trimmed = configured?.trim();
  if (trimmed && /^https?:\/\//i.test(trimmed)) return trimmed;

  const loc =
    currentLocation ?? (typeof window !== 'undefined' ? window.location : undefined);
  const host = loc?.hostname?.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1') {
    const proto = loc?.protocol === 'https:' ? 'https:' : 'http:';
    const port = loc?.port ?? '';
    if (port === '4173' || port === '4183') {
      return `${proto}//${loc?.hostname}:${chain === 'kaspa' ? '4183' : '4173'}`;
    }
    if (port === '5173' || port === '5174') {
      return `${proto}//${loc?.hostname}:${chain === 'kaspa' ? '5174' : '5173'}`;
    }
  }

  return DEFAULT_CHAIN_STOREFRONT_URLS[chain];
}
