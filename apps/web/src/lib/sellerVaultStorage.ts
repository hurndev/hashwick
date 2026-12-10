// Light seller-vault storage + canonical-signing-bytes helpers.
//
// Extracted from sellerVault.ts so eagerly-loaded pages (catalog shell,
// listing page, purchases) can import vault loading / canonical bytes
// without pulling the whole seller graph (random-sampling slicers, pdf-lib)
// into the initial bundle. sellerVault.ts re-exports everything here.

import {
  kaspaBytesToHex,
  kaspaPrivateKeyToXOnlyPublicKey,
} from '@hashwick/contracts/browser';
import {
  getActiveChain,
  getActiveNetwork,
  type HashwickChain,
  type HashwickNetwork,
} from './chainConfig';
import { bytesToHex, wasmCrypto, type WasmIdentity } from './wasmCrypto';

const LEGACY_SELLER_VAULT_STORAGE_KEY = 'hashwick.seller.vault.v1';

/** Chain+network-scoped localStorage key so BCH and Kaspa seller vaults can never collide. */
export function sellerVaultStorageKey(
  chain: HashwickChain = getActiveChain(),
  network: HashwickNetwork = getActiveNetwork(),
): string {
  return `${LEGACY_SELLER_VAULT_STORAGE_KEY}:${chain}:${network}`;
}

function isKaspaAddressOrXpub(value: string | undefined | null): boolean {
  const trimmed = value?.trim().toLowerCase() ?? '';
  if (!trimmed) return false;
  return (
    trimmed.startsWith('kaspa:') ||
    trimmed.startsWith('kaspatest:') ||
    trimmed.startsWith('kaspasim:') ||
    trimmed.startsWith('kaspadev:') ||
    trimmed.startsWith('kpub') ||
    trimmed.startsWith('ktpub')
  );
}

function isBchAddressOrXpub(value: string | undefined | null): boolean {
  const trimmed = value?.trim().toLowerCase() ?? '';
  if (!trimmed) return false;
  return (
    trimmed.startsWith('bitcoincash:') ||
    trimmed.startsWith('bchtest:') ||
    trimmed.startsWith('bchreg:')
  );
}

function isLegacySellerVaultCompatibleWithChain(
  parsed: Partial<SellerVault>,
  chain: HashwickChain,
): boolean {
  const values = [parsed.payoutAddress, parsed.payoutXpub, parsed.tipAddress];
  if (chain === 'bch') {
    return !values.some(isKaspaAddressOrXpub);
  }
  return !values.some(isBchAddressOrXpub);
}
export interface SellerCatalogEntry {
  listingId: string;
  title: string;
  revision: number;
  priceSats: number;
  pricing?: {
    displayCurrency: 'USD' | 'EUR' | 'GBP';
    targetCents: number;
  } | null;
  refundTimeoutBlocks: number;
  kMasterHex: string;
  hMasterHex: string;
  ciphertextSha256: string;
  sizeBytes: number;
  createdAt: string;
}
export interface BrowserNostrAttestation {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}
export interface SellerOfferSession {
  requestId: string;
  offerId: string;
  listingId: string;
  buyerKemPubkeyHex: string;
  preimageTHex: string;
  hashLockHex: string;
  wrappedKeyHex: string;
  priceSats: number;
  refundTimeoutBlocks: number;
  /** Per-offer derived BCH escrow claim keypair (omitted on legacy pre-1.1 sessions). */
  sellerBchPrivKeyHex?: string;
  sellerBchPubKeyHex?: string;
  /** Per-offer derived cold payout address (omitted on legacy pre-1.1 sessions). */
  payoutAddress?: string;
  payoutIndex?: number;
  /** Claim transaction id recorded locally after a successful browser claim. */
  claimTxId?: string;
  /** Net payout in sats/sompi recorded locally after a successful browser claim. */
  payoutSats?: number;
  /** Timestamp of the successful browser claim (used for sales history). */
  claimedAt?: string;
  /** Chain the escrow was claimed on (restored vaults may contain both BCH and Kaspa sessions). */
  claimChain?: 'bch' | 'kaspa';
  createdAt: string;
}
export interface SellerVault {
  version: 1;
  creatorName: string;
  verifiedDomain: string;
  nostrNpub?: string;
  nostrAttestation?: BrowserNostrAttestation | null;
  creatorLinks?: Array<{ label: string; url: string }>;
  /** Fallback single BCH CashAddress (never published in v1.1+ listings). */
  payoutAddress: string;
  /** Recommended watch-only BIP32 xpub/tpub for deriving a fresh payout address per sale. */
  payoutXpub?: string;
  /** Monotonic BIP44 external receive index (0/<index>) for payoutXpub derivation. */
  nextPayoutIndex?: number;
  /** Optional public BCH tip address (opt-in only; separate from private sale payouts). */
  tipAddress?: string;
  identity: WasmIdentity;
  /** ML-KEM-768 keypair for decrypting buyer-encrypted funding notices. */
  kemKey?: {
    encapsKeyHex: string;
    decapsKeyHex: string;
  };
  /** 0-balance root secp256k1 secret used to derive unique per-offer escrow signing keys. */
  escrowClaimKey: {
    privateKeyHex: string;
    publicKeyHex: string;
  };
  /** 0-balance root BIP-340 Schnorr secret used to derive unique per-offer Kaspa claim keys. */
  kaspaClaimKey?: {
    privateKeyHex: string;
    publicKeyHex: string;
  };
  catalog: Record<string, SellerCatalogEntry>;
  sessions: Record<string, SellerOfferSession>;
  /** Expected manual reply time in whole hours (1..720); undefined until first set. */
  expectedReplyHours?: number;
  /** Manual refund timeout in whole hours (1..720; >= expectedReplyHours). */
  manualRefundHours?: number;
  /** Last Creator Profile revision signed & published from this vault. */
  profileRevision?: number;
  /**
   * 24-word BIP39 recovery phrase that deterministically derives every seller key.
   * Absent only on legacy vaults created before phrase-based recovery.
   */
  recoveryPhrase?: string;
  createdAt: string;
  updatedAt: string;
}
/** Resolve the Kaspa master claim key, degrading to the legacy escrow key on older vaults. */
export function resolveKaspaClaimKey(vault: SellerVault): {
  privateKeyHex: string;
  publicKeyHex: string;
} {
  const stored = vault.kaspaClaimKey;
  if (stored?.privateKeyHex) {
    const publicKeyHex =
      stored.publicKeyHex ||
      kaspaBytesToHex(kaspaPrivateKeyToXOnlyPublicKey(stored.privateKeyHex));
    return { privateKeyHex: stored.privateKeyHex, publicKeyHex };
  }
  const privateKeyHex = vault.escrowClaimKey.privateKeyHex;
  return {
    privateKeyHex,
    publicKeyHex: kaspaBytesToHex(kaspaPrivateKeyToXOnlyPublicKey(privateKeyHex)),
  };
}
export function hasSellerPayoutConfigured(vault: SellerVault | null): boolean {
  return Boolean(vault && (vault.payoutXpub?.trim() || vault.payoutAddress?.trim()));
}

export function sellerPayoutDisplayValue(vault: SellerVault | null): string {
  if (!vault) return '';
  return vault.payoutXpub?.trim() || vault.payoutAddress?.trim() || '';
}
export function canonicalMailboxClaimSubmissionBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:mailbox-claim:v1\n${canonicalJson(body)}`);
}

export function canonicalReportReplyBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:report-reply:v1\n${canonicalJson(body)}`);
}

/** Sign a creator ML-DSA-65 reply to a buyer ProofOfPurchaseReport. */
export async function buildSignedSellerReportReply(
  vault: SellerVault,
  params: {
    listingId: string;
    escrowTxId: string;
    escrowVout: number;
    replyText: string;
  },
) {
  const body = {
    version: 1 as const,
    listingId: params.listingId,
    escrowTxId: params.escrowTxId,
    escrowVout: params.escrowVout,
    creatorId: vault.identity.creator_id,
    replyText: params.replyText.trim(),
    createdAt: new Date().toISOString(),
  };
  const { signature_hex } = await wasmCrypto.sign(
    vault.identity.public_key_hex,
    vault.identity.secret_key_hex,
    canonicalReportReplyBytesBrowser(body),
  );
  return {
    body,
    creatorPublicKeyHex: vault.identity.public_key_hex,
    signatureHex: signature_hex,
  };
}
/** Deterministic canonical JSON matching @hashwick/protocol's `canonicalJson`. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** Browser alias for the shared canonical JSON encoder. */
export function canonicalJsonBrowser(value: unknown): string {
  return canonicalJson(value);
}

/** Canonical bytes signed by the global, listing-independent Creator Profile. */
export function canonicalCreatorProfileBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:creator-profile:v1\n${canonicalJsonBrowser(body)}`);
}
export async function sha256HexBrowser(data: Uint8Array | string): Promise<string> {
  const raw = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
  return bytesToHex(digest);
}
export function canonicalListingBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:listing:v1\n${canonicalJson(body)}`);
}

export function canonicalOfferBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:offer:v1\n${canonicalJson(body)}`);
}

export function canonicalDirectInvoiceBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:direct-invoice:v1\n${canonicalJson(body)}`);
}

export function canonicalMailboxOfferSubmissionBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:mailbox-offer:v1\n${canonicalJson(body)}`);
}

export function canonicalHeartbeatBytesBrowser(body: unknown): Uint8Array {
  return new TextEncoder().encode(`hashwick:heartbeat:v1\n${canonicalJson(body)}`);
}
export function loadSellerVault(
  chain: HashwickChain = getActiveChain(),
  network: HashwickNetwork = getActiveNetwork(),
): SellerVault | null {
  try {
    const scopedKey = sellerVaultStorageKey(chain, network);
    let raw = window.localStorage.getItem(scopedKey);
    let migratedFromLegacy = false;
    if (!raw) {
      const legacyRaw = window.localStorage.getItem(LEGACY_SELLER_VAULT_STORAGE_KEY);
      if (legacyRaw) {
        const legacyParsed = JSON.parse(legacyRaw) as Partial<SellerVault>;
        if (!isLegacySellerVaultCompatibleWithChain(legacyParsed, chain)) {
          return null;
        }
        raw = legacyRaw;
        migratedFromLegacy = true;
      }
    }
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SellerVault>;
    if (
      parsed.version === 1 &&
      parsed.identity?.creator_id &&
      parsed.identity?.public_key_hex &&
      parsed.identity?.secret_key_hex &&
      parsed.escrowClaimKey?.privateKeyHex &&
      parsed.escrowClaimKey?.publicKeyHex
    ) {
      const normalized: SellerVault = {
        version: 1,
        creatorName: parsed.creatorName ?? 'Independent Creator',
        verifiedDomain: parsed.verifiedDomain ?? '',
        ...(parsed.nostrNpub ? { nostrNpub: parsed.nostrNpub } : {}),
        ...(Array.isArray(parsed.creatorLinks) ? { creatorLinks: parsed.creatorLinks } : {}),
        payoutAddress: parsed.payoutAddress ?? '',
        ...(parsed.payoutXpub ? { payoutXpub: parsed.payoutXpub } : {}),
        ...(typeof parsed.nextPayoutIndex === 'number'
          ? { nextPayoutIndex: parsed.nextPayoutIndex }
          : {}),
        ...(parsed.tipAddress ? { tipAddress: parsed.tipAddress } : {}),
        identity: parsed.identity,
        ...(parsed.kemKey?.encapsKeyHex && parsed.kemKey?.decapsKeyHex
          ? { kemKey: parsed.kemKey }
          : {}),
        escrowClaimKey: parsed.escrowClaimKey,
        ...(parsed.kaspaClaimKey?.privateKeyHex
          ? {
              kaspaClaimKey: {
                privateKeyHex: parsed.kaspaClaimKey.privateKeyHex,
                publicKeyHex:
                  parsed.kaspaClaimKey.publicKeyHex ||
                  kaspaBytesToHex(
                    kaspaPrivateKeyToXOnlyPublicKey(parsed.kaspaClaimKey.privateKeyHex),
                  ),
              },
            }
          : {}),
        catalog: parsed.catalog ?? {},
        sessions: parsed.sessions ?? {},
        ...(typeof parsed.expectedReplyHours === 'number'
          ? { expectedReplyHours: parsed.expectedReplyHours }
          : {}),
        ...(typeof parsed.manualRefundHours === 'number'
          ? { manualRefundHours: parsed.manualRefundHours }
          : {}),
        ...(typeof parsed.profileRevision === 'number'
          ? { profileRevision: parsed.profileRevision }
          : {}),
        ...(parsed.recoveryPhrase ? { recoveryPhrase: parsed.recoveryPhrase } : {}),
        createdAt: parsed.createdAt ?? new Date().toISOString(),
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      };
      if (migratedFromLegacy) {
        try {
          window.localStorage.setItem(scopedKey, JSON.stringify(normalized));
        } catch {
          // ignore storage quota errors during lazy migration
        }
      }
      return normalized;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}
export function saveSellerVault(
  vault: SellerVault,
  chain: HashwickChain = getActiveChain(),
  network: HashwickNetwork = getActiveNetwork(),
): SellerVault {
  const next: SellerVault = {
    ...vault,
    updatedAt: new Date().toISOString(),
  };
  window.localStorage.setItem(sellerVaultStorageKey(chain, network), JSON.stringify(next));
  return next;
}
