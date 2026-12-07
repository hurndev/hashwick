import { resolve } from 'node:path';
import { ElectrumNetworkProvider } from 'cashscript';
import { startIndexerServer } from './server.js';

const port = Number(process.env.HASHWICK_INDEXER_PORT ?? 4787);
const host = process.env.HASHWICK_HOST ?? '127.0.0.1';
const dataDir = resolve(process.env.HASHWICK_DATA_DIR ?? './data/indexer');
const network = (process.env.HASHWICK_NETWORK as 'chipnet' | 'mainnet') ?? 'chipnet';
const electrumHost = process.env.HASHWICK_ELECTRUM_HOST?.trim();
const provider = new ElectrumNetworkProvider(
  network,
  electrumHost ? { hostname: electrumHost } : {},
);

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

const running = await startIndexerServer(
  {
    dbPath: resolve(dataDir, 'indexer.sqlite'),
    blobDir: resolve(dataDir, 'blobs'),
    network,
    name: process.env.HASHWICK_STOREFRONT_NAME ?? 'Hashwick',
    policy: (process.env.HASHWICK_FEE_POLICY as 'fee' | 'free' | 'burn') ?? 'fee',
    feeAddress:
      process.env.HASHWICK_FEE_ADDRESS ??
      'bchtest:qres82q8hjp9z5a4dcggnl5xh7q5mqhh6sdq8nwsj3',
    minFeeSats: Number(process.env.HASHWICK_MIN_FEE_SATS ?? 250_000),
    approvalRequired: process.env.HASHWICK_APPROVAL_REQUIRED === 'true',
    adminToken,
    provider,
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
  },
  port,
);

console.log(`Hashwick Indexer (${network}) running at ${running.baseUrl} (bound ${host}:${running.port})`);
