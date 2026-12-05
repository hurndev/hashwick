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
import { startSellerDaemon } from './server.js';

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

const port = Number(process.env.HASHWICK_DAEMON_PORT ?? 4788);
const host = process.env.HASHWICK_HOST ?? '127.0.0.1';
const network: BchNetwork = process.env.HASHWICK_NETWORK === 'mainnet' ? 'mainnet' : 'chipnet';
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

  const running = await startSellerDaemon(
    {
      dbPath: resolve(dataDir, 'daemon.sqlite'),
      blobDir: resolve(dataDir, 'blobs'),
      provider,
      electrumClient,
      dsProofWaitMs: Number(process.env.HASHWICK_DSPROOF_WAIT_MS ?? 3500),
      sellerBchPrivateKeyHex: sellerHot.privateKeyHex,
      sellerBchPublicKeyHex: sellerHot.publicKeyHex,
      payoutAddress: process.env.HASHWICK_PAYOUT_ADDRESS ?? cfg.payoutAddress,
      creatorPublicKeyHex: cfg.creatorIdentity.public_key_hex,
      creatorSecretKeyHex: cfg.creatorIdentity.secret_key_hex,
      host,
      publicBaseUrl: process.env.HASHWICK_DAEMON_PUBLIC_URL,
    },
    port,
  );

  console.log(
    `Hashwick Seller Daemon (${network}) running at ${running.baseUrl} (bound ${host}:${running.port})`,
  );
  console.log(`  PQ Creator ID:  ${cfg.creatorIdentity.creator_id}`);
  console.log(`  Cold Payout:    ${process.env.HASHWICK_PAYOUT_ADDRESS ?? cfg.payoutAddress}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
