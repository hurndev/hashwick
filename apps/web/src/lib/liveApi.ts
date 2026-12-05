import type { CoverVariant, Listing } from '../data/listings';
import type { WasmSealedEnvelope } from './wasmCrypto';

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
  outboundDaemonRunning: boolean;
}

export type LivePurchaseRequestStatus =
  | 'requested'
  | 'offered'
  | 'funded'
  | 'waiting_confirm'
  | 'claimed'
  | 'refunded';

export interface LivePurchaseRequest {
  requestId: string;
  listingId: string;
  creatorId: string;
  buyerKemPubkeyHex: string;
  status: LivePurchaseRequestStatus;
  offerId: string | null;
  sealedOfferEnvelope: WasmSealedEnvelope | null;
  escrowAddress: string | null;
  escrowTxId: string | null;
  escrowVout: number | null;
  buyerPubkeyHex: string | null;
  hashLockHex: string | null;
  amountSats: number | null;
  refundTimeoutBlocks: number | null;
  claimTxId: string | null;
  claimTxHex: string | null;
  statusNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LiveChainStatus {
  network: 'chipnet' | 'mainnet';
  blockHeight: number;
}

export interface LiveEscrowStatus {
  blockHeight: number;
  confirmations: number;
  blocksRemaining: number;
  canRefund: boolean;
  spent: boolean;
  utxos: Array<{ txid: string; vout: number; satoshis: number }>;
}

export interface LiveDefectReport {
  version: 1;
  listingId: string;
  escrowTxId: string;
  escrowVout: number;
  buyerBchPubkeyHex: string;
  reason: 'corrupted' | 'misrepresented' | 'empty' | 'other';
  details: string;
  buyerSignatureHex: string;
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
  sellerOnline?: boolean;
  liveFulfillmentMode?: 'instant' | 'next-block' | 'manual';
  lastHeartbeatAt?: string | null;
  pendingRequestsCount?: number;
  defectReportCount?: number;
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
  const mode = row.liveFulfillmentMode ?? (row.sellerOnline ? b.fulfillment.mode : 'manual');

  const badgeLabel =
    mode === 'instant'
      ? 'Instant'
      : mode === 'next-block'
        ? '~10 min'
        : `Manual · ${b.fulfillment.typicalWaitLabel.replace(' hours', 'h').replace(' hour', 'h')}`;

  const headline =
    mode === 'instant'
      ? 'Instant delivery (~5 seconds)'
      : mode === 'next-block'
        ? 'Automated delivery (~10 min · next block)'
        : `Manual approval · usually within ${b.fulfillment.typicalWaitLabel}`;

  const explanation =
    mode === 'instant'
      ? `Seller's lightweight outbound server is online (0-conf + DSProof check). Zero port forwarding; storefront never sees your decryption key. Auto-refund after ${refundAfterLabel}.`
      : mode === 'next-block'
        ? `Seller's lightweight outbound server is online (waits 1 BCH block). Storefront never sees your decryption key. Auto-refund after ${refundAfterLabel}.`
        : `Seller is currently offline. Request purchase with zero BCH locked—once the seller approves & seals your post-quantum offer, pay and unlock. Auto-refund after ${refundAfterLabel}.`;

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
    defectReportCount: row.defectReportCount ?? 0,
    approvalStatus: row.approvalStatus,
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

export async function fetchChainStatus(): Promise<LiveChainStatus | null> {
  try {
    const res = await fetch(`${INDEXER_URL}/api/chain/status`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    return (await res.json()) as LiveChainStatus;
  } catch {
    return null;
  }
}

export async function computeEscrowAddressLive(params: {
  buyerPubkeyHex: string;
  sellerPubkeyHex: string;
  hashLockHex: string;
  refundTimeoutBlocks: number;
}): Promise<{ escrowAddress: string; buyerPubkeyHex: string }> {
  // Prefer stateless public indexer chain helper; fall back to local wallet bridge if needed
  for (const url of [
    `${INDEXER_URL}/api/chain/escrow-address`,
    `${WALLET_BRIDGE_URL}/api/wallet/escrow-address`,
  ]) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        return (await res.json()) as { escrowAddress: string; buyerPubkeyHex: string };
      }
    } catch {
      // try next
    }
  }
  throw new Error('Could not compute P2SH32 escrow address from Indexer or local bridge');
}

export async function fetchEscrowUtxosLive(
  address: string,
): Promise<Array<{ txid: string; vout: number; satoshis: number }>> {
  for (const url of [
    `${INDEXER_URL}/api/chain/utxos?address=${encodeURIComponent(address)}`,
    `${WALLET_BRIDGE_URL}/api/wallet/escrow-utxos?address=${encodeURIComponent(address)}`,
  ]) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (res.ok) {
        const json = (await res.json()) as {
          utxos: Array<{ txid: string; vout: number; satoshis: number }>;
        };
        return json.utxos;
      }
    } catch {
      // try next
    }
  }
  return [];
}

export async function fetchEscrowStatusLive(params: {
  escrowAddress: string;
  fundTxId?: string;
  refundTimeoutBlocks: number;
}): Promise<LiveEscrowStatus | null> {
  for (const url of [
    `${INDEXER_URL}/api/chain/escrow-status`,
    `${WALLET_BRIDGE_URL}/api/wallet/escrow-status`,
  ]) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        return (await res.json()) as LiveEscrowStatus;
      }
    } catch {
      // try next
    }
  }
  return null;
}

export async function extractPreimageLive(params: {
  claimTxId?: string;
  claimTxHex?: string;
  hashLockHex: string;
}): Promise<string> {
  for (const url of [
    `${INDEXER_URL}/api/chain/extract-preimage`,
    `${WALLET_BRIDGE_URL}/api/wallet/extract-preimage`,
  ]) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const json = (await res.json()) as { preimageTHex: string };
        return json.preimageTHex;
      }
    } catch {
      // try next
    }
  }
  throw new Error('Failed to extract preimage from claim transaction');
}

export async function claimRefundLive(params: {
  buyerPrivateKeyHex?: string;
  sellerPubkeyHex: string;
  hashLockHex: string;
  refundTimeoutBlocks: number;
  refundAddress?: string;
  fundTxId?: string;
  requestId?: string;
}): Promise<{ refundTxId: string; refundTxHex: string; refundAddress: string }> {
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/wallet/refund-escrow`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json()) as {
    refundTxId?: string;
    refundTxHex?: string;
    refundAddress?: string;
    error?: string;
  };
  if (!res.ok || !json.refundTxId || !json.refundTxHex || !json.refundAddress) {
    throw new Error(json.error ?? `Refund broadcast failed (${res.status})`);
  }
  return {
    refundTxId: json.refundTxId,
    refundTxHex: json.refundTxHex,
    refundAddress: json.refundAddress,
  };
}

export async function submitDefectReportLive(report: LiveDefectReport): Promise<void> {
  const res = await fetch(`${INDEXER_URL}/api/reports`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { error?: string };
  if (!res.ok) {
    throw new Error(json.error ?? `Report submission failed (${res.status})`);
  }
}

export async function fetchDefectReportsLive(listingId?: string): Promise<LiveDefectReport[]> {
  try {
    const qs = listingId ? `?listingId=${encodeURIComponent(listingId)}` : '';
    const res = await fetch(`${INDEXER_URL}/api/reports${qs}`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { reports: LiveDefectReport[] };
    return json.reports ?? [];
  } catch {
    return [];
  }
}

export async function fetchAdminListingsLive(
  adminToken?: string,
): Promise<RemoteSignedListingRow[]> {
  if (adminToken) {
    const res = await fetch(
      `${INDEXER_URL}/api/listings?includePending=true&includeDelisted=true`,
      {
        headers: { 'x-admin-token': adminToken },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!res.ok) throw new Error(`Admin listing fetch failed (${res.status})`);
    const json = (await res.json()) as { listings: RemoteSignedListingRow[] };
    return json.listings;
  }
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/admin/listings`, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Local admin fetch failed (${res.status})`);
  const json = (await res.json()) as { listings: RemoteSignedListingRow[] };
  return json.listings;
}

export async function moderateListingLive(
  listingId: string,
  approvalStatus: 'pending' | 'approved' | 'rejected',
  adminToken?: string,
): Promise<void> {
  if (adminToken) {
    const res = await fetch(
      `${INDEXER_URL}/api/admin/listings/${encodeURIComponent(listingId)}/moderate`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-admin-token': adminToken,
        },
        body: JSON.stringify({ approvalStatus }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) {
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(json.error ?? `Moderation failed (${res.status})`);
    }
    return;
  }
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/admin/moderate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listingId, approvalStatus }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(json.error ?? `Moderation failed (${res.status})`);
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

export async function createPurchaseRequestLive(
  listingId: string,
  buyerKemPubkeyHex: string,
): Promise<{ request: LivePurchaseRequest; sellerOnline: boolean }> {
  const res = await fetch(`${INDEXER_URL}/api/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listingId, buyerKemPubkeyHex }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as {
    request?: LivePurchaseRequest;
    sellerOnline?: boolean;
    error?: string;
  };
  if (!res.ok || !json.request) {
    throw new Error(json.error ?? `Failed to create purchase request (${res.status})`);
  }
  return { request: json.request, sellerOnline: Boolean(json.sellerOnline) };
}

export async function fetchPurchaseRequestLive(
  requestId: string,
): Promise<LivePurchaseRequest | null> {
  try {
    const res = await fetch(`${INDEXER_URL}/api/requests/${encodeURIComponent(requestId)}`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { request: LivePurchaseRequest };
    return json.request;
  } catch {
    return null;
  }
}

export async function fetchLiveRequests(): Promise<LivePurchaseRequest[]> {
  try {
    const res = await fetch(`${INDEXER_URL}/api/requests`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { requests: LivePurchaseRequest[] };
    return json.requests ?? [];
  } catch {
    return [];
  }
}

export async function markRequestFundedLive(
  requestId: string,
  payload: {
    escrowAddress: string;
    escrowTxId: string;
    escrowVout: number;
    buyerPubkeyHex: string;
    hashLockHex: string;
    amountSats: number;
    refundTimeoutBlocks: number;
  },
): Promise<LivePurchaseRequest> {
  const res = await fetch(`${INDEXER_URL}/api/requests/${encodeURIComponent(requestId)}/fund`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { request?: LivePurchaseRequest; error?: string };
  if (!res.ok || !json.request) {
    throw new Error(json.error ?? `Failed to record funded escrow (${res.status})`);
  }
  return json.request;
}

export async function toggleOutboundDaemonLive(
  enabled: boolean,
): Promise<{ outboundDaemonRunning: boolean }> {
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/seller/daemon-toggle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { outboundDaemonRunning?: boolean; error?: string };
  if (!res.ok || typeof json.outboundDaemonRunning !== 'boolean') {
    throw new Error(json.error ?? `Failed to toggle seller server (${res.status})`);
  }
  return { outboundDaemonRunning: json.outboundDaemonRunning };
}

export async function approveManualRequestLive(requestId: string): Promise<LivePurchaseRequest> {
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/seller/approve-request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId }),
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json()) as { request?: LivePurchaseRequest; error?: string };
  if (!res.ok || !json.request) {
    throw new Error(json.error ?? `Approve & seal offer failed (${res.status})`);
  }
  return json.request;
}

export async function claimManualRequestLive(requestId: string): Promise<{
  request: LivePurchaseRequest;
  claimTxId: string;
  claimTxHex: string;
}> {
  const res = await fetch(`${WALLET_BRIDGE_URL}/api/seller/claim-request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId }),
    signal: AbortSignal.timeout(25_000),
  });
  const json = (await res.json()) as {
    request?: LivePurchaseRequest;
    claimTxId?: string;
    claimTxHex?: string;
    error?: string;
  };
  if (!res.ok || !json.request || !json.claimTxId || !json.claimTxHex) {
    throw new Error(json.error ?? `Claim failed (${res.status})`);
  }
  return { request: json.request, claimTxId: json.claimTxId, claimTxHex: json.claimTxHex };
}

export async function publishListingLive(payload: {
  title: string;
  subtitle: string;
  description: string;
  category: string;
  priceSats: number;
  autoSpeed?: 'instant' | 'next-block';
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
  sellerOnline?: boolean;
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
    sellerOnline?: boolean;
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
    sellerOnline?: boolean;
  };
}
