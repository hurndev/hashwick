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
import { DaemonStore, type DaemonCatalogItem } from './store.js';
import { OutboundSellerWorker } from './outbound-worker.js';

interface SavedDaemonConfig {
  createdAt: string;
  network: BchNetwork;
  sellerHotPrivKeyHex: string;
  payoutAddress: string;
  payoutXpub?: string;
  sellerKem?: {
    encaps_key_hex: string;
    decaps_key_hex: string;
  };
  creatorIdentity: {
    creator_id: string;
    creator_id_prefix_hex: string;
    public_key_hex: string;
    secret_key_hex: string;
  };
}

interface LoadedSellerConfig {
  cfg: SavedDaemonConfig;
  catalog: DaemonCatalogItem[];
  source: 'generated' | 'vault';
}

interface ImportedCatalogEntry {
  listingId: string;
  revision?: number;
  priceSats?: number;
  refundTimeoutBlocks?: number;
  kMasterHex: string;
  hMasterHex: string;
  ciphertextSha256: string;
}

interface ImportedSellerVault {
  identity?: {
    creator_id: string;
    creator_id_prefix_hex: string;
    public_key_hex: string;
    secret_key_hex: string;
  };
  escrowClaimKey?: { privateKeyHex: string };
  kemKey?: { encapsKeyHex: string; decapsKeyHex: string };
  payoutAddress?: string;
  payoutXpub?: string;
  catalog?: Record<string, ImportedCatalogEntry> | ImportedCatalogEntry[];
}

interface ImportedOutboundBundle {
  creatorId?: string;
  creatorIdPrefixHex?: string;
  creatorPublicKeyHex?: string;
  creatorSecretKeyHex?: string;
  sellerBchPrivateKeyHex?: string;
  sellerBchPublicKeyHex?: string;
  sellerKemEncapsKeyHex?: string;
  sellerKemDecapsKeyHex?: string;
  payoutAddress?: string;
  payoutXpub?: string;
  catalog?: ImportedCatalogEntry[];
}

const indexerUrl = process.env.HASHWICK_INDEXER_URL ?? 'http://127.0.0.1:4787';
const network: BchNetwork = process.env.HASHWICK_NETWORK === 'mainnet' ? 'mainnet' : 'chipnet';
const electrumHost = process.env.HASHWICK_ELECTRUM_HOST?.trim();
const defaultMode = process.env.HASHWICK_DELIVERY_MODE === 'next-block' ? 'next-block' : 'instant';
const dataDir = resolve(process.env.HASHWICK_DATA_DIR ?? `./data/daemon-${network}`);
const configPath = resolve(dataDir, 'seller-keys.json');

function vaultPathFromArgs(): string | null {
  const args = process.argv.slice(2);
  const flagIndex = args.findIndex(
    (arg) => arg === '--backup' || arg === '--vault' || arg === '--vault-file',
  );
  if (flagIndex >= 0) {
    const value = args[flagIndex + 1];
    if (!value) {
      throw new Error('--backup requires a path to an exported Hashwick seller backup file');
    }
    return resolve(value);
  }
  const equalsForm = args.find(
    (arg) => arg.startsWith('--backup=') || arg.startsWith('--vault='),
  );
  if (equalsForm) return resolve(equalsForm.split('=').slice(1).join('='));
  const envPath = process.env.HASHWICK_BACKUP_FILE ?? process.env.HASHWICK_VAULT_FILE;
  return envPath ? resolve(envPath) : null;
}

function requireString(value: string | undefined, label: string): string {
  if (!value) throw new Error(`Imported vault is missing ${label}`);
  return value;
}

function catalogFromEntries(
  entries: Record<string, ImportedCatalogEntry> | ImportedCatalogEntry[] | undefined,
): DaemonCatalogItem[] {
  const list = Array.isArray(entries) ? entries : entries ? Object.values(entries) : [];
  return list.map((entry) => ({
    listingId: requireString(entry.listingId, 'catalog.listingId'),
    revision: Number(entry.revision ?? 1),
    priceSats: Number(entry.priceSats ?? 0),
    fulfillmentMode: defaultMode,
    refundTimeoutBlocks: Number(entry.refundTimeoutBlocks ?? 288),
    kMasterHex: requireString(entry.kMasterHex, 'catalog.kMasterHex'),
    hMasterHex: requireString(entry.hMasterHex, 'catalog.hMasterHex'),
    ciphertextSha256: requireString(entry.ciphertextSha256, 'catalog.ciphertextSha256'),
  }));
}

function loadVaultConfig(vaultPath: string, createdAt: string): LoadedSellerConfig {
  if (!existsSync(vaultPath)) {
    throw new Error(`Vault file not found: ${vaultPath}`);
  }
  const parsed = JSON.parse(readFileSync(vaultPath, 'utf8')) as {
    schema?: string;
    vault?: ImportedSellerVault;
  } & ImportedOutboundBundle;

  // Browser Seller Dashboard keyfile: hashwick.seller-vault.v1
  if (parsed.schema === 'hashwick.seller-vault.v1' && parsed.vault) {
    const vault = parsed.vault;
    const identity = vault.identity;
    const cfg: SavedDaemonConfig = {
      createdAt,
      network,
      sellerHotPrivKeyHex: requireString(
        vault.escrowClaimKey?.privateKeyHex,
        'escrowClaimKey.privateKeyHex',
      ),
      payoutAddress: process.env.HASHWICK_PAYOUT_ADDRESS ?? vault.payoutAddress ?? '',
      payoutXpub: process.env.HASHWICK_PAYOUT_XPUB ?? vault.payoutXpub,
      ...(vault.kemKey?.encapsKeyHex && vault.kemKey?.decapsKeyHex
        ? {
            sellerKem: {
              encaps_key_hex: vault.kemKey.encapsKeyHex,
              decaps_key_hex: vault.kemKey.decapsKeyHex,
            },
          }
        : {}),
      creatorIdentity: {
        creator_id: requireString(identity?.creator_id, 'identity.creator_id'),
        creator_id_prefix_hex: requireString(
          identity?.creator_id_prefix_hex,
          'identity.creator_id_prefix_hex',
        ),
        public_key_hex: requireString(identity?.public_key_hex, 'identity.public_key_hex'),
        secret_key_hex: requireString(identity?.secret_key_hex, 'identity.secret_key_hex'),
      },
    };
    if (!cfg.payoutAddress && !cfg.payoutXpub) {
      throw new Error(
        'Set HASHWICK_PAYOUT_XPUB or HASHWICK_PAYOUT_ADDRESS; the imported vault has no payout destination.',
      );
    }
    return { cfg, catalog: catalogFromEntries(vault.catalog), source: 'vault' };
  }

  // Legacy/standalone outbound bundle: hashwick.outbound-server-bundle.v1
  const cfg: SavedDaemonConfig = {
    createdAt,
    network,
    sellerHotPrivKeyHex: requireString(
      parsed.sellerBchPrivateKeyHex,
      'sellerBchPrivateKeyHex',
    ),
    payoutAddress: process.env.HASHWICK_PAYOUT_ADDRESS ?? parsed.payoutAddress ?? '',
    payoutXpub: process.env.HASHWICK_PAYOUT_XPUB ?? parsed.payoutXpub,
    ...(parsed.sellerKemEncapsKeyHex && parsed.sellerKemDecapsKeyHex
      ? {
          sellerKem: {
            encaps_key_hex: parsed.sellerKemEncapsKeyHex,
            decaps_key_hex: parsed.sellerKemDecapsKeyHex,
          },
        }
      : {}),
    creatorIdentity: {
      creator_id: requireString(parsed.creatorId, 'creatorId'),
      creator_id_prefix_hex: requireString(
        parsed.creatorIdPrefixHex,
        'creatorIdPrefixHex',
      ),
      public_key_hex: requireString(parsed.creatorPublicKeyHex, 'creatorPublicKeyHex'),
      secret_key_hex: requireString(parsed.creatorSecretKeyHex, 'creatorSecretKeyHex'),
    },
  };
  if (!cfg.payoutAddress && !cfg.payoutXpub) {
    throw new Error('Set HASHWICK_PAYOUT_XPUB or HASHWICK_PAYOUT_ADDRESS.');
  }
  return { cfg, catalog: catalogFromEntries(parsed.catalog), source: 'vault' };
}

async function loadSellerConfig(): Promise<LoadedSellerConfig> {
  const vaultPath = vaultPathFromArgs();
  if (vaultPath) {
    return loadVaultConfig(vaultPath, new Date().toISOString());
  }

  if (existsSync(configPath)) {
    const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as SavedDaemonConfig;
    if (!cfg.sellerKem) {
      cfg.sellerKem = await pqCrypto.generateKem();
      writeFileSync(configPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    }
    return { cfg, catalog: [], source: 'generated' };
  }

  const sellerHot = generateBchKeypair(network);
  const sellerCold = generateBchKeypair(network);
  const creatorIdentity = await pqCrypto.generateIdentity();
  const sellerKem = await pqCrypto.generateKem();
  const cfg: SavedDaemonConfig = {
    createdAt: new Date().toISOString(),
    network,
    sellerHotPrivKeyHex: sellerHot.privateKeyHex,
    payoutAddress: process.env.HASHWICK_PAYOUT_ADDRESS ?? sellerCold.p2pkhAddress,
    payoutXpub: process.env.HASHWICK_PAYOUT_XPUB,
    sellerKem,
    creatorIdentity: {
      creator_id: creatorIdentity.creator_id,
      creator_id_prefix_hex: creatorIdentity.creator_id_prefix_hex,
      public_key_hex: creatorIdentity.public_key_hex,
      secret_key_hex: creatorIdentity.secret_key_hex,
    },
  };
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  return { cfg, catalog: [], source: 'generated' };
}

async function main() {
  const loaded = await loadSellerConfig();
  const cfg = loaded.cfg;
  const provider = new ElectrumNetworkProvider(
    network,
    electrumHost ? { hostname: electrumHost } : {},
  );
  const sellerHot = keypairFromPrivateKey(Buffer.from(cfg.sellerHotPrivKeyHex, 'hex'), network);
  const electrumClient: ZeroConfElectrumClient = {
    async request(method: string, ...params: unknown[]) {
      return provider.performRequest(method, ...(params as Array<string | number | boolean>));
    },
  };

  const store = new DaemonStore(resolve(dataDir, 'daemon.sqlite'));
  for (const item of loaded.catalog) {
    store.upsertCatalogItem(item);
  }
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
    payoutAddress: cfg.payoutAddress,
    payoutXpub: cfg.payoutXpub,
    network,
    sellerKemEncapsKeyHex: cfg.sellerKem?.encaps_key_hex,
    sellerKemDecapsKeyHex: cfg.sellerKem?.decaps_key_hex,
    defaultMode,
  });

  await worker.start();

  console.log(`Hashwick Lightweight Outbound Seller Server (${network}) connected`);
  console.log(`  Indexer Mailbox: ${indexerUrl} (outbound-only · zero port forwarding)`);
  console.log(`  Identity Source: ${loaded.source === 'vault' ? 'imported vault' : 'generated config'}`);
  console.log(`  Catalog:         ${store.listCatalogItems().length} listing(s)`);
  console.log('  Auto-sync:       enabled (new listings picked up automatically)');
  console.log(`  Delivery Mode:   ${defaultMode} (reverts to Manual automatically on stop)`);
  console.log(`  PQ Creator ID:   ${cfg.creatorIdentity.creator_id}`);
  console.log(`  Cold Payout:     ${cfg.payoutAddress}`);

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
