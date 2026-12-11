import { resolve } from 'node:path';
import { decodePrivateKeyWif } from '@bitauth/libauth';
import { ElectrumNetworkProvider } from 'cashscript';
import { KaspaRestClient, type KaspaNetwork } from '@hashwick/contracts';
import type { HashwickChain, HashwickNetwork } from '@hashwick/protocol';
import { startIndexerServer } from './server.js';

const port = Number(process.env.HASHWICK_INDEXER_PORT ?? 4787);
const host = process.env.HASHWICK_HOST ?? '127.0.0.1';
const dataDir = resolve(process.env.HASHWICK_DATA_DIR ?? './data/indexer');

const chain: HashwickChain = process.env.HASHWICK_CHAIN === 'kaspa' ? 'kaspa' : 'bch';
const network: HashwickNetwork =
  chain === 'kaspa'
    ? process.env.HASHWICK_NETWORK === 'mainnet'
      ? 'mainnet'
      : 'testnet-10'
    : process.env.HASHWICK_NETWORK === 'mainnet'
      ? 'mainnet'
      : 'chipnet';

const electrumHost = process.env.HASHWICK_ELECTRUM_HOST?.trim();
const provider =
  chain === 'kaspa'
    ? undefined
    : new ElectrumNetworkProvider(
        network as 'chipnet' | 'mainnet',
        electrumHost ? { hostname: electrumHost } : {},
      );
// Kaspa storefronts use the public REST API; never instantiate a BCH Electrum provider for Kaspa.
const kaspaClient =
  chain === 'kaspa'
    ? new KaspaRestClient({
        network: network as KaspaNetwork,
        baseUrl: process.env.HASHWICK_KASPA_API_URL?.trim() || undefined,
      })
    : undefined;

const adminTokenEnv = process.env.HASHWICK_ADMIN_TOKEN;
const INSECURE_ADMIN_TOKENS = new Set([
  'dev-admin-token',
  'change-me-admin',
  'change-me-to-a-strong-random-secret',
]);
if (
  process.env.NODE_ENV === 'production' &&
  (!adminTokenEnv || INSECURE_ADMIN_TOKENS.has(adminTokenEnv))
) {
  console.error(
    '[hashwick-indexer] Refusing to start in production with a missing or insecure HASHWICK_ADMIN_TOKEN. Set a strong random secret.',
  );
  process.exit(1);
}

const adminToken = adminTokenEnv ?? 'dev-admin-token';
const maxUploadBytes = Number(
  process.env.HASHWICK_MAX_UPLOAD_BYTES ?? 2 * 1024 * 1024 * 1024,
);
const maxTotalBlobBytes = Number(
  process.env.HASHWICK_MAX_TOTAL_BLOB_BYTES ?? 0,
);
const requestRatePerMinute = Number(
  process.env.HASHWICK_REQUEST_RATE_PER_MINUTE ?? 30,
);
const blobUploadRatePerMinute = Number(
  process.env.HASHWICK_BLOB_UPLOAD_RATE_PER_MINUTE ?? 2400,
);

const feePolicyEnv = process.env.HASHWICK_FEE_POLICY as
  | 'fee'
  | 'free'
  | 'burn'
  | undefined;
// Listing fees are ON by default: unauthenticated free uploads are an abuse vector, so an
// operator must set the receiving address (or explicitly opt out with HASHWICK_FEE_POLICY=free).
const policy: 'fee' | 'free' | 'burn' = feePolicyEnv ?? 'fee';
const feeAddress = process.env.HASHWICK_FEE_ADDRESS?.trim() ?? null;
if (policy !== 'free' && !feeAddress) {
  console.error(
    '[hashwick-indexer] Refusing to start: listing fees are enabled by default, so set HASHWICK_FEE_ADDRESS to the address that receives them. To allow free uploads instead, explicitly set HASHWICK_FEE_POLICY=free.',
  );
  process.exit(1);
}

// Optional testnet faucet (BCH only): hot wallet key from env. Keep the
// float small — this key lives on the server. Drip defaults to 500,000 sats.
const faucetWif = process.env.HASHWICK_FAUCET_WIF?.trim() ?? '';
let faucet: { privateKey: Uint8Array; dripSats: number } | undefined;
if (faucetWif) {
  if (chain !== 'bch') {
    console.error('[hashwick-indexer] HASHWICK_FAUCET_WIF set but chain is not bch; ignoring faucet.');
  } else {
    const decoded = decodePrivateKeyWif(faucetWif);
    if (typeof decoded === 'string') {
      console.error(`[hashwick-indexer] Invalid HASHWICK_FAUCET_WIF: ${decoded}`);
      process.exit(1);
    }
    const dripSats = Number(process.env.HASHWICK_FAUCET_DRIP_SATS ?? 500_000);
    if (!Number.isInteger(dripSats) || dripSats <= 0) {
      console.error('[hashwick-indexer] HASHWICK_FAUCET_DRIP_SATS must be a positive integer.');
      process.exit(1);
    }
    faucet = { privateKey: decoded.privateKey, dripSats };
  }
}

const running = await startIndexerServer(
  {
    dbPath: resolve(dataDir, 'indexer.sqlite'),
    blobDir: resolve(dataDir, 'blobs'),
    chain,
    network,
    name: process.env.HASHWICK_STOREFRONT_NAME ?? 'Hashwick',
    policy,
    feeAddress,
    minFeeSats: Number(process.env.HASHWICK_MIN_FEE_SATS ?? 250_000),
    approvalRequired: process.env.HASHWICK_APPROVAL_REQUIRED === 'true',
    adminToken,
    ...(provider ? { provider } : {}),
    ...(kaspaClient ? { kaspaClient } : {}),
    host,
    ...(Number.isFinite(maxUploadBytes) && maxUploadBytes > 0 ? { maxUploadBytes } : {}),
    ...(Number.isFinite(maxTotalBlobBytes) && maxTotalBlobBytes > 0
      ? { maxTotalBlobBytes }
      : {}),
    ...(Number.isFinite(requestRatePerMinute) && requestRatePerMinute > 0
      ? { requestRatePerMinute }
      : {}),
    ...(Number.isFinite(blobUploadRatePerMinute) && blobUploadRatePerMinute > 0
      ? { blobUploadRatePerMinute }
      : {}),
    ...(faucet ? { faucet } : {}),
  },
  port,
);

console.log(
  `Hashwick Indexer (${chain}/${network}) running at ${running.baseUrl} (bound ${host}:${running.port})`,
);
if (running.faucetAddress) {
  console.log(`[hashwick-indexer] Testnet faucet enabled at ${running.faucetAddress}`);
}

// Graceful shutdown: close the HTTP server and SQLite store so Ctrl+C (or `npm run dev:stop`'s
// SIGTERM) never leaves a half-written DB. The second signal force-exits, and a timeout guarantees
// Ctrl+C always works even if `close()` hangs on a stuck SSE connection. Signal handlers live only
// here (not in server.ts) so tests that call `startIndexerServer` directly are unaffected.
let shuttingDown = false;
const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
  if (shuttingDown) {
    console.error(`[hashwick-indexer] ${signal} received while shutting down; forcing exit.`);
    process.exit(1);
  }
  shuttingDown = true;
  console.log('[hashwick-indexer] Shutting down…');

  const forceExit = setTimeout(() => {
    console.error('[hashwick-indexer] Graceful shutdown timed out; forcing exit.');
    process.exit(1);
  }, 5_000);
  forceExit.unref();

  try {
    await running.close();
    clearTimeout(forceExit);
    process.exit(0);
  } catch (err) {
    console.error('[hashwick-indexer] Shutdown failed:', err);
    process.exit(1);
  }
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
