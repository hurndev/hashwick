import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ElectrumNetworkProvider } from 'cashscript';
import { pqCrypto } from '@hashwick/protocol';
import {
  generateBchKeypair,
  keypairFromPrivateKey,
  type BchNetwork,
  type ZeroConfElectrumClient,
} from '@hashwick/contracts';
import { DaemonStore } from './store.js';
import { OutboundSellerWorker } from './outbound-worker.js';

interface SavedDaemonConfig {
  createdAt: string;
  network: BchNetwork;
  sellerHotPrivKeyHex: string;
  payoutAddress: string;
  creatorIdentity: {
    creator_id: string;
    creator_id_prefix_hex: string;
    public_key_hex: string;
    secret_key_hex: string;
  };
}

const indexerUrl = process.env.HASHWICK_INDEXER_URL ?? 'http://127.0.0.1:4787';
const network: BchNetwork = process.env.HASHWICK_NETWORK === 'mainnet' ? 'mainnet' : 'chipnet';
const defaultMode = process.env.HASHWICK_DELIVERY_MODE === 'next-block' ? 'next-block' : 'instant';
const dataDir = resolve(process.env.HASHWICK_DATA_DIR ?? `./data/daemon-${network}`);
const configPath = resolve(dataDir, 'seller-keys.json');

async function loadOrCreateConfig(): Promise<SavedDaemonConfig> {
  if (existsSync(configPath)) {
    return JSON.parse(readFileSync(configPath, 'utf8')) as SavedDaemonConfig;
  }
  const sellerHot = generateBchKeypair(network);
  const sellerCold = generateBchKeypair(network);
  const creatorIdentity = await pqCrypto.generateIdentity();
  const cfg: SavedDaemonConfig = {
    createdAt: new Date().toISOString(),
    network,
    sellerHotPrivKeyHex: sellerHot.privateKeyHex,
    payoutAddress: process.env.HASHWICK_PAYOUT_ADDRESS ?? sellerCold.p2pkhAddress,
    creatorIdentity: {
      creator_id: creatorIdentity.creator_id,
      creator_id_prefix_hex: creatorIdentity.creator_id_prefix_hex,
      public_key_hex: creatorIdentity.public_key_hex,
      secret_key_hex: creatorIdentity.secret_key_hex,
    },
  };
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  return cfg;
}

async function main() {
  const cfg = await loadOrCreateConfig();
  const provider = new ElectrumNetworkProvider(network);
  const sellerHot = keypairFromPrivateKey(Buffer.from(cfg.sellerHotPrivKeyHex, 'hex'), network);
  const electrumClient: ZeroConfElectrumClient = {
    async request(method: string, ...params: unknown[]) {
      return provider.performRequest(method, ...(params as Array<string | number | boolean>));
    },
  };

  const store = new DaemonStore(resolve(dataDir, 'daemon.sqlite'));
  const worker = new OutboundSellerWorker({
    indexerUrl,
    store,
    provider,
    electrumClient,
    dsProofWaitMs: Number(process.env.HASHWICK_DSPROOF_WAIT_MS ?? 3500),
    creatorId: cfg.creatorIdentity.creator_id,
    creatorPublicKeyHex: cfg.creatorIdentity.public_key_hex,
    creatorSecretKeyHex: cfg.creatorIdentity.secret_key_hex,
    sellerBchPrivateKeyHex: sellerHot.privateKeyHex,
    sellerBchPublicKeyHex: sellerHot.publicKeyHex,
    payoutAddress: process.env.HASHWICK_PAYOUT_ADDRESS ?? cfg.payoutAddress,
    defaultMode,
  });

  await worker.start();

  console.log(`Hashwick Lightweight Outbound Seller Server (${network}) connected`);
  console.log(`  Indexer Mailbox: ${indexerUrl} (outbound-only · zero port forwarding)`);
  console.log(`  Delivery Mode:   ${defaultMode} (reverts to Manual automatically on stop)`);
  console.log(`  PQ Creator ID:   ${cfg.creatorIdentity.creator_id}`);
  console.log(`  Cold Payout:     ${process.env.HASHWICK_PAYOUT_ADDRESS ?? cfg.payoutAddress}`);

  const shutdown = async () => {
    console.log('\nStopping outbound seller server (reverting listings to Manual)…');
    await worker.stop();
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
