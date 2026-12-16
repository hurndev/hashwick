import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ElectrumNetworkProvider } from 'cashscript';
import { pqCrypto, type HashwickChain, type HashwickNetwork } from '@hashwick/protocol';
import {
  deriveSellerSeedMaterialFromPhrase,
  generateBchKeypair,
  generateKaspaKeypair,
  isValidHdXpub,
  isValidKaspaAddress,
  KaspaRestClient,
  kaspaKeypairFromPrivateKey,
  keypairFromPrivateKey,
  type BchNetwork,
  type KaspaNetwork,
  type ZeroConfElectrumClient,
} from '@hashwick/contracts';
import { DaemonStore, type DaemonCatalogItem } from './store.js';
import { OutboundSellerWorker, parseStorefrontUrls } from './outbound-worker.js';

interface SavedDaemonConfig {
  createdAt: string;
  network: HashwickNetwork;
  sellerHotPrivKeyHex: string;
  /** Deterministic Kaspa (BIP-340 Schnorr) escrow claim key from the same recovery phrase. */
  sellerKaspaPrivKeyHex?: string;
  sellerKaspaPubKeyHex?: string;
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
  source: 'generated' | 'phrase' | 'vault';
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

const indexerUrls = parseStorefrontUrls({
  argv: process.argv.slice(2),
  envUrls: process.env.HASHWICK_INDEXER_URLS,
  envUrl: process.env.HASHWICK_INDEXER_URL,
});
const electrumHost = process.env.HASHWICK_ELECTRUM_HOST?.trim();
const defaultMode = process.env.HASHWICK_DELIVERY_MODE === 'next-block' ? 'next-block' : 'instant';

/** Parse a positive integer env var, falling back on missing/invalid values. */
function positiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

// Resolved once at boot from HASHWICK_CHAIN / HASHWICK_NETWORK or the indexer's /api/indexer-info.
let chain: HashwickChain = 'bch';
let network: HashwickNetwork = 'chipnet';
let dataDir = resolve(process.env.HASHWICK_DATA_DIR ?? './data/daemon-chipnet');
let configPath = resolve(dataDir, 'seller-keys.json');

function kaspaNetworkFromEnvOrInfo(indexerNetwork?: HashwickNetwork): KaspaNetwork {
  if (process.env.HASHWICK_NETWORK?.trim() === 'mainnet') return 'mainnet';
  if (indexerNetwork === 'mainnet') return 'mainnet';
  return 'testnet-10';
}

function bchNetworkFromEnvOrInfo(indexerNetwork?: HashwickNetwork): BchNetwork {
  if (process.env.HASHWICK_NETWORK?.trim() === 'mainnet') return 'mainnet';
  if (indexerNetwork === 'mainnet') return 'mainnet';
  return 'chipnet';
}

/**
 * Detect the settlement chain/network from `HASHWICK_CHAIN` / `HASHWICK_NETWORK`, falling back to
 * the storefront indexer's `/api/indexer-info` so a seller daemon can be pointed at any storefront
 * with no extra configuration.
 */
async function detectChainAndNetwork(): Promise<{
  chain: HashwickChain;
  network: HashwickNetwork;
}> {
  const rawChain = process.env.HASHWICK_CHAIN?.trim().toLowerCase();
  let detectedChain: HashwickChain | undefined =
    rawChain === 'bch' || rawChain === 'kaspa' ? rawChain : undefined;
  let indexerNetwork: HashwickNetwork | undefined;

  for (const url of indexerUrls) {
    try {
      const res = await fetch(`${url}/api/indexer-info`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) continue;
      const info = (await res.json()) as { chain?: string; network?: string };
      const remoteChain =
        info.chain === 'bch' || info.chain === 'kaspa' ? info.chain : undefined;
      const remoteNetwork =
        info.network === 'chipnet' ||
        info.network === 'testnet-10' ||
        info.network === 'mainnet'
          ? info.network
          : undefined;
      if (detectedChain && remoteChain && detectedChain !== remoteChain) {
        throw new Error(
          `Storefront ${url} is on chain "${remoteChain}", which conflicts with "${detectedChain}". Run one daemon per chain.`,
        );
      }
      if (indexerNetwork && remoteNetwork && indexerNetwork !== remoteNetwork) {
        throw new Error(
          `Storefront ${url} is on network "${remoteNetwork}", which conflicts with "${indexerNetwork}". Run one daemon per network.`,
        );
      }
      if (!detectedChain && remoteChain) detectedChain = remoteChain;
      if (!indexerNetwork && remoteNetwork) indexerNetwork = remoteNetwork;
    } catch (err) {
      if (err instanceof Error && err.message.includes('conflicts with')) {
        throw err;
      }
      // Offline indexer discovery: keep trying other storefronts or fall back to env defaults.
    }
  }

  const resolvedChain = detectedChain ?? 'bch';
  const resolvedNetwork: HashwickNetwork =
    resolvedChain === 'kaspa'
      ? kaspaNetworkFromEnvOrInfo(indexerNetwork)
      : bchNetworkFromEnvOrInfo(indexerNetwork);
  return { chain: resolvedChain, network: resolvedNetwork };
}

function vaultPathFromArgs(): string | null {
  const args = process.argv.slice(2);
  const flagIndex = args.findIndex(
    (arg) => arg === '--vault' || arg === '--backup' || arg === '--vault-file',
  );
  if (flagIndex >= 0) {
    const value = args[flagIndex + 1];
    if (!value) {
      throw new Error('--vault requires a path to a seller backup JSON file');
    }
    return resolve(value);
  }
  const equalsForm = args.find(
    (arg) => arg.startsWith('--vault=') || arg.startsWith('--backup='),
  );
  if (equalsForm) return resolve(equalsForm.split('=').slice(1).join('='));
  const envPath = process.env.HASHWICK_VAULT_FILE ?? process.env.HASHWICK_BACKUP_FILE;
  return envPath ? resolve(envPath) : null;
}

function requireString(value: string | undefined, label: string): string {
  if (!value) throw new Error(`Imported seller JSON is missing ${label}`);
  return value;
}

function phraseFilePathFromArgs(): string | null {
  const args = process.argv.slice(2);
  const flagIndex = args.findIndex((arg) => arg === '--phrase-file');
  if (flagIndex >= 0) {
    const value = args[flagIndex + 1];
    if (!value) {
      throw new Error(
        '--phrase-file requires a path to a permissions-protected 24-word recovery phrase file',
      );
    }
    return resolve(value);
  }
  const equalsForm = args.find((arg) => arg.startsWith('--phrase-file='));
  if (equalsForm) return resolve(equalsForm.split('=').slice(1).join('='));
  const envPath = process.env.HASHWICK_SELLER_PHRASE_FILE;
  return envPath ? resolve(envPath) : null;
}

/**
 * Resolve a seller recovery phrase from `HASHWICK_SELLER_PHRASE` or a `--phrase-file` /
 * `HASHWICK_SELLER_PHRASE_FILE` on-disk file (keeps the phrase out of shell history and env dumps).
 * Returns `null` when no phrase was provided so the legacy vault/JSON import path still works.
 */
function recoveryPhraseFromEnvOrFile(): string | null {
  const envPhrase = process.env.HASHWICK_SELLER_PHRASE?.trim();
  if (envPhrase) return envPhrase;

  const phrasePath = phraseFilePathFromArgs();
  if (!phrasePath) return null;
  if (!existsSync(phrasePath)) {
    throw new Error(`Seller recovery phrase file not found: ${phrasePath}`);
  }
  const phrase = readFileSync(phrasePath, 'utf8').trim();
  if (!phrase) {
    throw new Error(`Seller recovery phrase file is empty: ${phrasePath}`);
  }
  return phrase;
}

/** Boot entirely from a 24-word BIP39 recovery phrase — no backup JSON file required. */
async function loadRecoveryPhraseConfig(
  phrase: string,
  createdAt: string,
): Promise<LoadedSellerConfig> {
  const material = deriveSellerSeedMaterialFromPhrase(phrase);
  const identity = await pqCrypto.generateIdentity(material.mldsaSeedHex);
  const sellerKem = await pqCrypto.generateKem(material.mlkemSeedHex);

  const payoutAddress = (process.env.HASHWICK_PAYOUT_ADDRESS ?? '').trim();
  const payoutXpub = process.env.HASHWICK_PAYOUT_XPUB?.trim() || undefined;
  if (chain === 'kaspa') {
    const kaspaNetwork: KaspaNetwork = network === 'mainnet' ? 'mainnet' : 'testnet-10';
    if (payoutAddress && !isValidKaspaAddress(payoutAddress, kaspaNetwork)) {
      throw new Error(
        `HASHWICK_PAYOUT_ADDRESS is not a valid ${kaspaNetwork} Kaspa address (expected ${
          kaspaNetwork === 'mainnet' ? 'kaspa:…' : 'kaspatest:…'
        })`,
      );
    }
    if (payoutXpub && !isValidHdXpub(payoutXpub)) {
      throw new Error('HASHWICK_PAYOUT_XPUB must be a valid BIP32 extended public key');
    }
  }
  if (!payoutAddress && !payoutXpub) {
    throw new Error(
      chain === 'kaspa'
        ? 'Set HASHWICK_PAYOUT_XPUB (watch-only, recommended) or HASHWICK_PAYOUT_ADDRESS so claimed Kaspa sale proceeds have a destination; a recovery phrase only restores seller signing/encryption keys.'
        : 'Set HASHWICK_PAYOUT_XPUB (watch-only, recommended) or HASHWICK_PAYOUT_ADDRESS so claimed BCH sale proceeds have a destination; a recovery phrase only restores seller signing/encryption keys.',
    );
  }

  return {
    cfg: {
      createdAt,
      network,
      sellerHotPrivKeyHex: material.escrowClaimPrivateKeyHex,
      sellerKaspaPrivKeyHex: material.kaspaClaimPrivateKeyHex,
      sellerKaspaPubKeyHex: material.kaspaClaimPublicKeyHex,
      payoutAddress,
      payoutXpub,
      sellerKem,
      creatorIdentity: {
        creator_id: identity.creator_id,
        creator_id_prefix_hex: identity.creator_id_prefix_hex,
        public_key_hex: identity.public_key_hex,
        secret_key_hex: identity.secret_key_hex,
      },
    },
    catalog: [],
    source: 'phrase',
  };
}

function loadLegacyVaultConfig(vaultPath: string, createdAt: string): LoadedSellerConfig {
  if (!existsSync(vaultPath)) {
    throw new Error(`Seller JSON file not found: ${vaultPath}`);
  }
  const parsed = JSON.parse(readFileSync(vaultPath, 'utf8')) as {
    vault?: ImportedSellerVault;
  } & ImportedSellerVault;
  const vault = parsed.vault ?? parsed;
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
      'Set HASHWICK_PAYOUT_XPUB or HASHWICK_PAYOUT_ADDRESS; the imported seller JSON has no payout destination.',
    );
  }
  const entries = Array.isArray(vault.catalog)
    ? vault.catalog
    : vault.catalog
      ? Object.values(vault.catalog)
      : [];
  const catalog: DaemonCatalogItem[] = entries.map((entry) => ({
    listingId: requireString(entry.listingId, 'catalog.listingId'),
    revision: Number(entry.revision ?? 1),
    priceSats: Number(entry.priceSats ?? 0),
    fulfillmentMode: defaultMode,
    refundTimeoutBlocks: Number(entry.refundTimeoutBlocks ?? 288),
    kMasterHex: requireString(entry.kMasterHex, 'catalog.kMasterHex'),
    hMasterHex: requireString(entry.hMasterHex, 'catalog.hMasterHex'),
    ciphertextSha256: requireString(entry.ciphertextSha256, 'catalog.ciphertextSha256'),
  }));
  return { cfg, catalog, source: 'vault' };
}

async function loadSellerConfig(): Promise<LoadedSellerConfig> {
  const recoveryPhrase = recoveryPhraseFromEnvOrFile();
  if (recoveryPhrase) {
    return loadRecoveryPhraseConfig(recoveryPhrase, new Date().toISOString());
  }

  const vaultPath = vaultPathFromArgs();
  if (vaultPath) {
    return loadLegacyVaultConfig(vaultPath, new Date().toISOString());
  }

  if (existsSync(configPath)) {
    const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as SavedDaemonConfig;
    if (!cfg.sellerKem) {
      cfg.sellerKem = await pqCrypto.generateKem();
      writeFileSync(configPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    }
    return { cfg, catalog: [], source: 'generated' };
  }

  const bchNetwork: BchNetwork = network === 'mainnet' ? 'mainnet' : 'chipnet';
  const sellerHot = generateBchKeypair(bchNetwork);
  const sellerCold = generateBchKeypair(bchNetwork);
  const kaspaNetwork: KaspaNetwork = network === 'mainnet' ? 'mainnet' : 'testnet-10';
  const sellerKaspa = generateKaspaKeypair(kaspaNetwork);
  const kaspaColdPayout = generateKaspaKeypair(kaspaNetwork);
  const creatorIdentity = await pqCrypto.generateIdentity();
  const sellerKem = await pqCrypto.generateKem();
  const cfg: SavedDaemonConfig = {
    createdAt: new Date().toISOString(),
    network,
    sellerHotPrivKeyHex: sellerHot.privateKeyHex,
    sellerKaspaPrivKeyHex: sellerKaspa.privateKeyHex,
    sellerKaspaPubKeyHex: sellerKaspa.publicKeyHex,
    payoutAddress:
      process.env.HASHWICK_PAYOUT_ADDRESS ??
      (chain === 'kaspa' ? kaspaColdPayout.address : sellerCold.p2pkhAddress),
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
  const detected = await detectChainAndNetwork();
  chain = detected.chain;
  network = detected.network;
  dataDir = resolve(process.env.HASHWICK_DATA_DIR ?? `./data/daemon-${network}`);
  configPath = resolve(dataDir, 'seller-keys.json');

  const loaded = await loadSellerConfig();
  const cfg = loaded.cfg;

  const store = new DaemonStore(resolve(dataDir, 'daemon.sqlite'));
  for (const item of loaded.catalog) {
    store.upsertCatalogItem(item);
  }

  const sharedStore = indexerUrls.length > 1;
  const commonOptions = {
    store,
    sharedStore,
    creatorId: cfg.creatorIdentity.creator_id,
    creatorPublicKeyHex: cfg.creatorIdentity.public_key_hex,
    creatorSecretKeyHex: cfg.creatorIdentity.secret_key_hex,
    payoutAddress: cfg.payoutAddress,
    payoutXpub: cfg.payoutXpub,
    sellerKemEncapsKeyHex: cfg.sellerKem?.encaps_key_hex,
    sellerKemDecapsKeyHex: cfg.sellerKem?.decaps_key_hex,
    defaultMode,
    claimRebroadcastIntervalMs: positiveIntEnv(
      process.env.HASHWICK_CLAIM_REBROADCAST_MS,
      30_000,
    ),
    claimRebroadcastMaxBackoffMs: positiveIntEnv(
      process.env.HASHWICK_CLAIM_MAX_BACKOFF_MS,
      10 * 60_000,
    ),
    claimTrackerCheckIntervalMs: positiveIntEnv(
      process.env.HASHWICK_CLAIM_CHECK_MS,
      15_000,
    ),
    claimDeadlineMarginBlocks: positiveIntEnv(
      process.env.HASHWICK_CLAIM_DEADLINE_BLOCKS,
      12,
    ),
    claimDeadlineMarginDaa: positiveIntEnv(
      process.env.HASHWICK_CLAIM_DEADLINE_DAA,
      1_200,
    ),
  } as const;

  let workers: OutboundSellerWorker[];
  if (chain === 'kaspa') {
    const kaspaNetwork: KaspaNetwork = network === 'mainnet' ? 'mainnet' : 'testnet-10';
    if (cfg.payoutAddress && !isValidKaspaAddress(cfg.payoutAddress, kaspaNetwork)) {
      throw new Error(
        `HASHWICK_PAYOUT_ADDRESS is not a valid ${kaspaNetwork} Kaspa address (expected ${
          kaspaNetwork === 'mainnet' ? 'kaspa:…' : 'kaspatest:…'
        })`,
      );
    }
    if (cfg.payoutXpub && !isValidHdXpub(cfg.payoutXpub)) {
      throw new Error('HASHWICK_PAYOUT_XPUB must be a valid BIP32 extended public key');
    }
    if (!cfg.payoutAddress && !cfg.payoutXpub) {
      throw new Error(
        'Set HASHWICK_PAYOUT_XPUB (watch-only, recommended) or HASHWICK_PAYOUT_ADDRESS so claimed Kaspa sale proceeds have a destination.',
      );
    }

    const sellerKaspa = cfg.sellerKaspaPrivKeyHex
      ? {
          privateKeyHex: cfg.sellerKaspaPrivKeyHex,
          publicKeyHex:
            cfg.sellerKaspaPubKeyHex ??
            kaspaKeypairFromPrivateKey(cfg.sellerKaspaPrivKeyHex, kaspaNetwork).publicKeyHex,
        }
      : kaspaKeypairFromPrivateKey(cfg.sellerHotPrivKeyHex, kaspaNetwork);

    // The BCH key is unused in Kaspa mode but kept for cross-chain backups/session compatibility.
    const bchKey = keypairFromPrivateKey(
      Buffer.from(cfg.sellerHotPrivKeyHex, 'hex'),
      'chipnet',
    );
    const kaspaClient = new KaspaRestClient({
      network: kaspaNetwork,
      baseUrl: process.env.HASHWICK_KASPA_API_URL?.trim() || undefined,
    });
    workers = indexerUrls.map(
      (url) =>
        new OutboundSellerWorker({
          ...commonOptions,
          indexerUrl: url,
          chain: 'kaspa',
          network: kaspaNetwork,
          kaspaClient,
          sellerBchPrivateKeyHex: bchKey.privateKeyHex,
          sellerBchPublicKeyHex: bchKey.publicKeyHex,
          sellerKaspaPrivateKeyHex: sellerKaspa.privateKeyHex,
          sellerKaspaPublicKeyHex: sellerKaspa.publicKeyHex,
        }),
    );
  } else {
    const bchNetwork: BchNetwork = network === 'mainnet' ? 'mainnet' : 'chipnet';
    const provider = new ElectrumNetworkProvider(
      bchNetwork,
      electrumHost ? { hostname: electrumHost } : {},
    );
    const sellerHot = keypairFromPrivateKey(
      Buffer.from(cfg.sellerHotPrivKeyHex, 'hex'),
      bchNetwork,
    );
    const electrumClient: ZeroConfElectrumClient = {
      async request(method: string, ...params: unknown[]) {
        return provider.performRequest(method, ...(params as Array<string | number | boolean>));
      },
    };
    workers = indexerUrls.map(
      (url) =>
        new OutboundSellerWorker({
          ...commonOptions,
          indexerUrl: url,
          chain: 'bch',
          provider,
          electrumClient,
          dsProofWaitMs: Number(process.env.HASHWICK_DSPROOF_WAIT_MS ?? 3500),
          sellerBchPrivateKeyHex: sellerHot.privateKeyHex,
          sellerBchPublicKeyHex: sellerHot.publicKeyHex,
          network: bchNetwork,
        }),
    );
  }

  await Promise.all(workers.map((worker) => worker.start()));

  console.log(
    `Hashwick Lightweight Outbound Seller Server (${chain} · ${network}) connected`,
  );
  console.log(
    `  Indexer Mailbox${indexerUrls.length > 1 ? 'es' : ''}: ${indexerUrls.join(', ')} (outbound-only · zero port forwarding)`,
  );
  console.log(
    `  Identity Source: ${
      loaded.source === 'phrase'
        ? 'recovery phrase (auto-sync enabled)'
        : loaded.source === 'vault'
          ? 'imported JSON backup (auto-sync enabled)'
          : 'generated config'
    }`,
  );
  console.log(`  Catalog:         ${store.listCatalogItems().length} listing(s)`);
  console.log('  Auto-sync:       enabled (new listings picked up automatically)');
  console.log(`  Delivery Mode:   ${defaultMode} (reverts to Manual automatically on stop)`);
  console.log(`  PQ Creator ID:   ${cfg.creatorIdentity.creator_id}`);
  console.log(`  Cold Payout:     ${cfg.payoutXpub ? 'HD xpub (claim-time sequential)' : cfg.payoutAddress}`);

  const shutdown = async () => {
    console.log('\nStopping outbound seller server (reverting listings to Manual)…');
    await Promise.all(workers.map((worker) => worker.stop()));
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
