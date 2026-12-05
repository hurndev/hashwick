import type { CoverVariant, Listing } from '../data/listings';

export const INDEXER_URL =
  (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_HASHWICK_INDEXER_URL ??
  'http://127.0.0.1:4787';

export const WALLET_BRIDGE_URL =
  (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_HASHWICK_WALLET_URL ??
  'http://127.0.0.1:4789';

export interface LiveWalletStatus {
  network: 'chipnet' | 'mainnet';
  blockHeight: number;
  funderAddress: string;
  buyerPubkeyHex: string;
  balanceSats: number;
  utxoCount: number;
  sellerHotPubkeyHex: string;
  sellerColdAddress: string;
  coldBalanceSats: number;
  storefrontFeeAddress: string;
  creatorId: string;
  indexerUrl: string;
  daemonUrl: string;
}

export interface LiveManualOrder {
  orderId: string;
  listingId: string;
  offerId: string;
  escrowAddress: string;
  escrowTxId: string;
  escrowVout: number;
  buyerPubkeyHex: string;
  hashLockHex: string;
  amountSats: number;
  refundTimeoutBlocks: number;
  status: 'funded' | 'claimed' | 'refunded';
  claimTxId: string | null;
  claimTxHex: string | null;
  createdAt: string;
}

export interface RemoteSignedListingRow {
  listingId: string;
  creatorId: string;
  revision: number;
  status: 'active' | 'delisted';
  approvalStatus: 'pending' | 'approved' | 'rejected';
  anchorTxId: string;
  feePaidSats: number;
  listingSha256: string;
  availableManualOffers: number;
  signedListing: {
    body: {
      listingId: string;
      creatorId: string;
      creatorName: string;
      verifiedDomain: string | null;
      sellerBchPubkeyHex: string;
      payoutAddress: string;
      title: string;
      subtitle: string;
      description: string;
      category: string;
      formatSummary: string;
      contents: string[];
      priceSats: number;
      fulfillment: {
        mode: 'instant' | 'next-block' | 'manual';
        daemonEndpoint: string | null;
        typicalWaitLabel: string;
        refundTimeoutBlocks: number;
      };
      masterKeyCommitment: string;
      archive: {
        sha256: string;
        sizeBytes: number;
        mirrors: string[];
      };
      publishedAt: string;
    };
    creatorPublicKeyHex: string;
    signatureHex: string;
  };
}

const COVER_CYCLE: CoverVariant[] = [
  'amber-telemetry',
  'sovereign-notes',
  'taktik-synth',
  'maritime-ais',
  'concrete-tape',
  'mono-grid',
  'vellum-type',
  'substation-nocturnes',
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function blocksToHoursLabel(blocks: number): string {
  const hours = Math.max(1, Math.round(blocks / 6));
  return `${hours} hours`;
}

export function mapRemoteRowToListing(row: RemoteSignedListingRow, index: number): Listing {
  const b = row.signedListing.body;
  const refundAfterLabel = blocksToHoursLabel(b.fulfillment.refundTimeoutBlocks);
  const priceBch = Number((b.priceSats / 1e8).toFixed(6));
  const priceUsd = Number((priceBch * 400).toFixed(2));
  const mode = b.fulfillment.mode;

  const badgeLabel =
    mode === 'instant'
      ? 'Instant'
      : mode === 'next-block'
        ? '~10 min'
        : `Usually ${b.fulfillment.typicalWaitLabel.replace(' hours', 'h').replace(' hour', 'h')}`;

  const headline =
    mode === 'instant'
      ? 'Instant delivery (~5 seconds)'
      : mode === 'next-block'
        ? 'Automated delivery (~10 min · next block)'
        : `Manual delivery · usually within ${b.fulfillment.typicalWaitLabel}`;

  const explanation =
    mode === 'instant'
      ? `Live automated Hashwick server (0-conf + DSProof check). Unlocks seconds after Chipnet funding. Auto-refund after ${refundAfterLabel}.`
      : mode === 'next-block'
        ? `Live automated Hashwick server (waits 1 BCH Chipnet block). Auto-refund after ${refundAfterLabel}.`
        : `Manual seller fulfillment (no 24/7 server). ${row.availableManualOffers} pre-signed PQ offer(s) ready. Claim via Seller Dashboard or auto-refund after ${refundAfterLabel}.`;

  const knownCover: Record<string, CoverVariant> = {
    'amber-telemetry': 'amber-telemetry',
    'sovereign-protocols': 'sovereign-notes',
  };

  return {
    id: b.listingId,
    title: b.title,
    subtitle: b.subtitle,
    category: (['Music', 'Books & Zines', 'Software', 'Datasets', 'Audio & Samples'].includes(
      b.category,
    )
      ? b.category
      : 'Software') as Listing['category'],
    creatorName: b.creatorName,
    creatorId: b.creatorId,
    verifiedDomain: b.verifiedDomain,
    priceBch,
    priceUsd,
    fileSize: formatBytes(b.archive.sizeBytes),
    formatSummary: b.formatSummary,
    fulfillment: {
      kind: mode,
      badgeLabel,
      headline,
      explanation,
      typicalWait: b.fulfillment.typicalWaitLabel,
      refundAfterLabel,
      refundTimeoutBlocks: b.fulfillment.refundTimeoutBlocks,
      usesServer: mode !== 'manual',
    },
    featured: index === 0,
    publishedAt: b.publishedAt.slice(0, 10),
    coverVariant: knownCover[b.listingId] ?? COVER_CYCLE[index % COVER_CYCLE.length],
    description: b.description,
    contents: b.contents,
    protocol: {
      ciphertextHash: b.archive.sha256,
      masterKeyCommitment: b.masterKeyCommitment,
      ipfsCid: b.archive.mirrors[0] ?? '',
      anchorTxId: row.anchorTxId,
      daemonEndpoint: b.fulfillment.daemonEndpoint,
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
  };
}

export async function fetchLiveWalletStatus(): Promise<LiveWalletStatus | null> {
  try {
    const res = await fetch(`${WALLET_BRIDGE_URL}/api/wallet/status`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    return (await res.json()) as LiveWalletStatus;
  } catch {
    return null;
  }
}

export async function fetchLiveListings(): Promise<RemoteSignedListingRow[] | null> {
  try {
    const res = await fetch(`${INDEXER_URL}/api/listings`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { listings: RemoteSignedListingRow[] };
    return json.listings;
  } catch {
    return null;
  }
}

export async function fetchLiveOrders(): Promise<LiveManualOrder[]> {
  try {
    const res = await fetch(`${INDEXER_URL}/api/orders`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { orders: LiveManualOrder[] };
    return json.orders;
  } catch {
    return [];
  }
}

export async function fulfillManualOrderLive(orderId: string): Promise<{
  order: LiveManualOrder;
  claimTxId: string;
  claimTxHex: string;
}> {
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/seller/fulfill-manual`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orderId }),
  });
  const json = (await res.json()) as {
    order?: LiveManualOrder;
    claimTxId?: string;
    claimTxHex?: string;
    error?: string;
  };
  if (!res.ok || !json.order || !json.claimTxId || !json.claimTxHex) {
    throw new Error(json.error ?? `Fulfill failed (${res.status})`);
  }
  return { order: json.order, claimTxId: json.claimTxId, claimTxHex: json.claimTxHex };
}

export async function publishListingLive(payload: {
  title: string;
  subtitle: string;
  description: string;
  category: string;
  priceSats: number;
  fulfillmentMode: 'instant' | 'next-block' | 'manual';
  typicalWaitLabel: string;
  refundTimeoutBlocks: number;
  fileName: string;
  fileContentBase64: string;
}): Promise<{
  listingId: string;
  anchorTxId: string;
  ciphertextSha256: string;
  hMasterHex: string;
  creatorId: string;
}> {
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/seller/publish`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = (await res.json()) as {
    listingId?: string;
    anchorTxId?: string;
    ciphertextSha256?: string;
    hMasterHex?: string;
    creatorId?: string;
    error?: string;
  };
  if (!res.ok || !json.anchorTxId) {
    throw new Error(json.error ?? `Publish failed (${res.status})`);
  }
  return json as {
    listingId: string;
    anchorTxId: string;
    ciphertextSha256: string;
    hMasterHex: string;
    creatorId: string;
  };
}
