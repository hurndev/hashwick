import { resolve } from 'node:path';
import { startIndexerServer } from './server.js';

const port = Number(process.env.HASHWICK_INDEXER_PORT ?? 8787);
const dataDir = resolve(process.env.HASHWICK_DATA_DIR ?? './data/indexer');

const running = await startIndexerServer(
  {
    dbPath: resolve(dataDir, 'indexer.sqlite'),
    blobDir: resolve(dataDir, 'blobs'),
    network: (process.env.HASHWICK_NETWORK as 'chipnet' | 'mainnet') ?? 'chipnet',
    name: process.env.HASHWICK_STOREFRONT_NAME ?? 'Hashwick Flagship',
    policy: (process.env.HASHWICK_FEE_POLICY as 'fee' | 'free' | 'burn') ?? 'fee',
    feeAddress:
      process.env.HASHWICK_FEE_ADDRESS ??
      'bchtest:qzm8x7r4k2v9p6n3w5j0y8h4c2f7d9s6a3u5e1t8r2',
    minFeeSats: Number(process.env.HASHWICK_MIN_FEE_SATS ?? 250_000),
    approvalRequired: process.env.HASHWICK_APPROVAL_REQUIRED === 'true',
    adminToken: process.env.HASHWICK_ADMIN_TOKEN ?? 'dev-admin-token',
  },
  port,
);

console.log(`Hashwick Indexer running at ${running.baseUrl}`);
