// Kaspa A′ producer: deterministically derive a one-hop anchor key, fund it from the connected
// wallet, then locally build/sign/broadcast a transaction whose HWK1 payload binds the listing.
// The wallet only sends funds: the derived key signs the anchor, and the storefront never holds
// either the key or the funds.

import {
  KASPA_DEFAULT_FEE_SOMPI,
  KASPA_STORAGE_MASS_FREE_SOMPI,
  buildKaspaAnchorTx,
  deriveKaspaAnchorKeypair,
  kaspaTxToRestModel,
  type KaspaNetwork,
  type KaspaTransaction,
  type KaspaUtxo,
} from '@hashwick/contracts/browser';
import {
  INDEXER_URL,
  fetchEscrowUtxosLive,
  fetchKaspaFeeEstimateLive,
  type LiveEscrowUtxo,
} from './liveApi';

/** Small unavoidable buffer so wallet-side amount rounding can never underfund the anchor. */
export const KASPA_ANCHOR_FUNDING_BUFFER_SOMPI = 10_000n;
/**
 * Compute-only mass of the standard zero-fee A′ anchor (one P2PK input, storage-mass-free
 * change output, HWK1 payload). Measured against the node mass estimator on testnet-10 and
 * mainnet; re-measure whenever the anchor transaction shape changes.
 */
export const KASPA_ANCHOR_COMPUTE_MASS = 1_680;
/**
 * Never-underpay floor for the A′ anchor relay fee: clears a 100 sompi/mass feerate (the highest
 * observed on testnet-10) for the anchor's 1,680 compute mass with the 1.25 safety margin. A
 * rejected anchor ("fees under the required amount") costs a full wallet re-approval, so a
 * feerate-estimate outage must degrade to a higher fee, never to the small default.
 */
export const KASPA_ANCHOR_FLOOR_FEE_SOMPI = 210_000n;
export const KASPA_ANCHOR_POLL_INTERVAL_MS = 2_000;

/**
 * Shorten long payment addresses for one-line labels (buttons, progress lines); the wallet's
 * approval popup always shows the full address to confirm against.
 */
export function shortenKaspaAddress(address: string): string {
  return address.length <= 24 ? address : `${address.slice(0, 14)}…${address.slice(-6)}`;
}
export const KASPA_ANCHOR_POLL_TIMEOUT_MS = 120_000;
export const KASPA_ANCHOR_MAX_BROADCAST_ATTEMPTS = 3;

export interface KaspaAnchorKey {
  privateKeyHex: string;
  publicKeyHex: string;
  address: string;
}

export interface KaspaAnchorPayload {
  creatorIdPrefixHex: string;
  listingSha256Hex: string;
}

/** Stored in the publish checkpoint so retries resume instead of paying twice. */
export interface KaspaAnchorCheckpoint {
  anchorAddress: string;
  fundAmountSompi: number;
  /** Marks the wallet funding as already requested, so a resume polls instead of paying again. */
  fundingSent?: boolean;
  fundTxId?: string;
  anchorTxId?: string;
}

export interface KaspaAnchorFundingPlan {
  key: KaspaAnchorKey;
  anchorAddress: string;
  fundAmountSompi: number;
  storefrontFeeSompi: number;
  relayFeeSompi: number;
}

export type KaspaAnchorPhase = 'funding' | 'waiting' | 'building' | 'done';

export interface KaspaAnchorProgress {
  phase: KaspaAnchorPhase;
  message: string;
  checkpoint: KaspaAnchorCheckpoint;
}

export interface KaspaFundingUtxo {
  txid: string;
  vout: number;
  satoshis: number;
  blockDaaScore?: number;
}

function toFundingUtxos(utxos: LiveEscrowUtxo[]): KaspaFundingUtxo[] {
  return utxos.map((utxo) => ({
    txid: utxo.txid,
    vout: utxo.vout,
    satoshis: utxo.satoshis,
    ...(utxo.blockDaaScore === undefined ? {} : { blockDaaScore: utxo.blockDaaScore }),
  }));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Derive the deterministic anchor key + funding amount for a listing. The amount is computed from a
 * real draft transaction (storefront fee + estimated relay fee + a small buffer), so the user sees
 * the exact figure before approving the one-hop wallet send.
 */
export async function planKaspaAnchorFunding(params: {
  rootSecretHex: string;
  creatorId: string;
  listingId: string;
  network: KaspaNetwork;
  feeAddress: string;
  storefrontFeeSompi: number;
  anchor: KaspaAnchorPayload;
}): Promise<KaspaAnchorFundingPlan> {
  const key = deriveKaspaAnchorKeypair(
    params.rootSecretHex,
    params.creatorId,
    params.listingId,
    params.network,
  );
  const storefrontFee = BigInt(params.storefrontFeeSompi);
  // A zero-fee anchor has no storefront fee output, so the change output is the transaction's only
  // output. Kaspa charges storage mass on small outputs, and a dust-sized change would push the
  // wallet's funding transaction over the maximum transaction mass ("Storage mass exceeds
  // maximum"). Fund a full storage-mass-free value (2 KAS) instead: the change output carries zero
  // storage mass, survives on-chain, and parks back at the seller's own derived address (not
  // spent). With a real storefront fee the fee output already guarantees an output, so the small
  // rounding buffer remains sufficient.
  const fundingBuffer =
    storefrontFee === 0n ? KASPA_STORAGE_MASS_FREE_SOMPI : KASPA_ANCHOR_FUNDING_BUFFER_SOMPI;
  let relayFee = KASPA_DEFAULT_FEE_SOMPI;

  // Estimate the relay fee from the live feerate and the anchor's known compute mass. The node's
  // fee requirement scales with COMPUTE mass (observed: "15000 fees … under the required amount of
  // 168000 for compute mass 1680"), which is fee-size-independent: a fee-policy anchor's single
  // output — the storefront fee — has the same compute mass as a zero-fee anchor's change. So the
  // estimate applies to BOTH policies. A draft transaction cannot be run through the node's mass
  // estimator (its placeholder outpoint does not exist on-chain), but the shape is fixed, so the
  // fee scales deterministically with the feerate.
  try {
    const { feerate } = await fetchKaspaFeeEstimateLive();
    if (Number.isFinite(feerate) && feerate > 0) {
      const estimated = BigInt(
        Math.ceil(KASPA_ANCHOR_COMPUTE_MASS * feerate * 1.25),
      );
      if (estimated > relayFee) relayFee = estimated;
    }
  } catch {
    // Keep the floor fee below when the estimator is unavailable.
  }
  // Never underpay the network minimum: if the feerate is unavailable, the fixed floor clears a
  // 100 sompi/mass feerate (the highest observed on testnet-10) for the anchor's 1,680 compute
  // mass with the 1.25 safety margin — a rejected anchor costs a full wallet re-approval, so an
  // estimate outage must degrade to a higher fee, never to the 5,000 default.
  if (relayFee < KASPA_ANCHOR_FLOOR_FEE_SOMPI) {
    relayFee = KASPA_ANCHOR_FLOOR_FEE_SOMPI;
  }

  const fundAmount = storefrontFee + relayFee + fundingBuffer;
  return {
    key,
    anchorAddress: key.address,
    fundAmountSompi: Number(fundAmount),
    storefrontFeeSompi: params.storefrontFeeSompi,
    relayFeeSompi: Number(relayFee),
  };
}

/** Poll the indexer until the one-hop funding UTXO appears at the derived address (bounded). */
export async function waitForKaspaAnchorFunding(params: {
  address: string;
  minAmountSompi: number;
  fundTxId?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  fetchUtxos?: (address: string) => Promise<KaspaFundingUtxo[]>;
  onPoll?: (elapsedMs: number, utxos: KaspaFundingUtxo[]) => void;
}): Promise<KaspaFundingUtxo> {
  const pollIntervalMs = params.pollIntervalMs ?? KASPA_ANCHOR_POLL_INTERVAL_MS;
  const timeoutMs = params.timeoutMs ?? KASPA_ANCHOR_POLL_TIMEOUT_MS;
  const sleep = params.sleep ?? defaultSleep;
  const fetchUtxos = params.fetchUtxos ?? (async (address) => toFundingUtxos(await fetchEscrowUtxosLive(address)));
  const startedMs = Date.now();

  for (;;) {
    if (params.signal?.aborted) {
      throw new Error('Kaspa anchor funding was cancelled.');
    }
    const utxos = await fetchUtxos(params.address);
    const match = utxos.find(
      (utxo) =>
        (!params.fundTxId || utxo.txid.toLowerCase() === params.fundTxId.toLowerCase()) &&
        utxo.satoshis >= params.minAmountSompi,
    );
    if (match) return match;

    const elapsedMs = Date.now() - startedMs;
    params.onPoll?.(elapsedMs, utxos);
    if (elapsedMs >= timeoutMs) {
      throw new Error(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the ${params.minAmountSompi} sompi funding transaction to appear at ${params.address}. The funding transaction may still confirm; retry to resume without paying twice.`,
      );
    }
    await sleep(pollIntervalMs);
  }
}

function fundingKaspaUtxo(funding: KaspaFundingUtxo, publicKeyHex: string): KaspaUtxo {
  return {
    outpoint: { transactionId: funding.txid, index: funding.vout },
    utxoEntry: {
      amount: funding.satoshis,
      scriptPublicKey: { version: 0, scriptPublicKey: `20${publicKeyHex}ac` },
      ...(funding.blockDaaScore === undefined
        ? {}
        : { blockDaaScore: funding.blockDaaScore }),
    },
  };
}

async function broadcastKaspaAnchor(transaction: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${INDEXER_URL}/api/chain/broadcast`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ transaction }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json()) as { txid?: string; error?: string };
  if (!res.ok || !data.txid) {
    throw new Error(data.error ?? `Kaspa anchor broadcast failed (${res.status})`);
  }
  return data.txid;
}

/** Build, locally sign and broadcast the bound HWK1 anchor from the one-hop funding UTXO. */
export async function buildAndBroadcastKaspaAnchor(params: {
  key: KaspaAnchorKey;
  network: KaspaNetwork;
  feeAddress: string;
  storefrontFeeSompi: number;
  anchor: KaspaAnchorPayload;
  funding: KaspaFundingUtxo;
  relayFeeSompi?: number;
  maxAttempts?: number;
  broadcast?: (transaction: Record<string, unknown>) => Promise<string>;
}): Promise<{ txid: string; transaction: KaspaTransaction }> {
  const built = buildKaspaAnchorTx({
    utxos: [fundingKaspaUtxo(params.funding, params.key.publicKeyHex)],
    privateKeyHex: params.key.privateKeyHex,
    feeAddress: params.feeAddress,
    storefrontFeeSompi: params.storefrontFeeSompi,
    anchor: params.anchor,
    changeAddress: params.key.address,
    network: params.network,
    ...(params.relayFeeSompi === undefined ? {} : { feeSompi: params.relayFeeSompi }),
  });

  const model = kaspaTxToRestModel(built.transaction);
  const broadcast = params.broadcast ?? broadcastKaspaAnchor;
  const maxAttempts = Math.max(1, params.maxAttempts ?? KASPA_ANCHOR_MAX_BROADCAST_ATTEMPTS);
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const txid = await broadcast(model);
      return { txid: txid || built.txid, transaction: built.transaction };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('Kaspa anchor broadcast failed after retries.');
}

/**
 * A′ state machine: fund (one wallet approval) → poll for the UTXO → build/sign/broadcast the bound
 * anchor. Fully resumable from a persisted checkpoint, so a closed tab never strands the fee.
 */
export async function runKaspaAnchorFlow(params: {
  plan: KaspaAnchorFundingPlan;
  anchor: KaspaAnchorPayload;
  feeAddress: string;
  network: KaspaNetwork;
  existing?: KaspaAnchorCheckpoint;
  sendFunding: (address: string, amountSompi: number) => Promise<string>;
  onProgress?: (progress: KaspaAnchorProgress) => void;
  onCheckpoint?: (checkpoint: KaspaAnchorCheckpoint) => void;
  pollIntervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  fetchUtxos?: (address: string) => Promise<KaspaFundingUtxo[]>;
  broadcast?: (transaction: Record<string, unknown>) => Promise<string>;
  maxBroadcastAttempts?: number;
}): Promise<KaspaAnchorCheckpoint & { anchorTxId: string }> {
  const resumable =
    params.existing && params.existing.anchorAddress === params.plan.anchorAddress
      ? params.existing
      : undefined;

  if (resumable?.anchorTxId) {
    return { ...resumable, anchorTxId: resumable.anchorTxId };
  }

  let checkpoint: KaspaAnchorCheckpoint = resumable
    ? { ...resumable }
    : {
        anchorAddress: params.plan.anchorAddress,
        fundAmountSompi: params.plan.fundAmountSompi,
      };

  const fetchUtxos =
    params.fetchUtxos ??
    (async (address: string) => toFundingUtxos(await fetchEscrowUtxosLive(address)));
  const minimumFundingSompi = params.plan.storefrontFeeSompi + params.plan.relayFeeSompi;

  // A previous attempt may already have funded this deterministic derived address — for example
  // when the wallet broadcast the payment but returned an unusable id, or when a crashed tab
  // never persisted its checkpoint. ALWAYS verify reusable funding against the CURRENT plan
  // minimum: a checkpoint from an earlier attempt (planned with a different, lower fee) must
  // never strand the flow waiting on a UTXO that can no longer cover the current anchor fee.
  let reusable: KaspaFundingUtxo | null = null;
  try {
    const utxos = await fetchUtxos(checkpoint.anchorAddress);
    reusable = utxos.find((utxo) => utxo.satoshis >= minimumFundingSompi) ?? null;
  } catch {
    // Best-effort reuse; on failure fall through and ask the wallet as usual.
  }

  if (reusable) {
    checkpoint = {
      ...checkpoint,
      fundingSent: true,
      fundTxId: reusable.txid.toLowerCase(),
    };
    params.onCheckpoint?.(checkpoint);
  } else {
    // No UTXO at the derived address covers this plan (including when an earlier checkpoint
    // recorded funding that is now insufficient), so ask the wallet for the CURRENT fund amount.
    // The stale recorded outpoint and amount are dropped: waiting on them again would time out.
    checkpoint = {
      anchorAddress: params.plan.anchorAddress,
      fundAmountSompi: params.plan.fundAmountSompi,
    };
    params.onProgress?.({
      phase: 'funding',
      message: `Confirm ${params.plan.fundAmountSompi} sompi to your derived anchor address ${shortenKaspaAddress(params.plan.anchorAddress)} in your wallet…`,
      checkpoint,
    });
    const fundTxId = await params.sendFunding(
      params.plan.anchorAddress,
      params.plan.fundAmountSompi,
    );
    // The wallet's id is only a convenience for exact outpoint matching; the UTXO poll below is
    // the source of truth. Extract a 64-hex id when possible, but an unusable return value must
    // never block the flow or trigger a second payment: mark the funding as sent and keep polling.
    const extracted =
      typeof fundTxId === 'string' ? fundTxId.trim().match(/[0-9a-f]{64}/i)?.[0] : undefined;
    checkpoint = {
      ...checkpoint,
      fundingSent: true,
      ...(extracted ? { fundTxId: extracted.toLowerCase() } : {}),
    };
    params.onCheckpoint?.(checkpoint);
  }

  params.onProgress?.({
    phase: 'waiting',
    message: `Waiting for the ${checkpoint.fundAmountSompi} sompi funding transaction to reach ${shortenKaspaAddress(checkpoint.anchorAddress)}…`,
    checkpoint,
  });
  const funding = await waitForKaspaAnchorFunding({
    address: checkpoint.anchorAddress,
    minAmountSompi: minimumFundingSompi,
    ...(checkpoint.fundTxId ? { fundTxId: checkpoint.fundTxId } : {}),
    ...(params.pollIntervalMs === undefined ? {} : { pollIntervalMs: params.pollIntervalMs }),
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
    ...(params.signal ? { signal: params.signal } : {}),
    ...(params.sleep ? { sleep: params.sleep } : {}),
    fetchUtxos,
    onPoll: (elapsedMs) => {
      if (elapsedMs > 0) {
        params.onProgress?.({
          phase: 'waiting',
          message: `Still waiting for the funding transaction (${Math.round(elapsedMs / 1000)}s)…`,
          checkpoint,
        });
      }
    },
  });

  params.onProgress?.({
    phase: 'building',
    message: 'Building and locally signing the content-bound HWK1 anchor…',
    checkpoint,
  });
  const broadcast = await buildAndBroadcastKaspaAnchor({
    key: params.plan.key,
    network: params.network,
    feeAddress: params.feeAddress,
    storefrontFeeSompi: params.plan.storefrontFeeSompi,
    anchor: params.anchor,
    funding,
    relayFeeSompi: params.plan.relayFeeSompi,
    ...(params.broadcast ? { broadcast: params.broadcast } : {}),
    ...(params.maxBroadcastAttempts === undefined
      ? {}
      : { maxAttempts: params.maxBroadcastAttempts }),
  });

  checkpoint = { ...checkpoint, anchorTxId: broadcast.txid };
  params.onCheckpoint?.(checkpoint);
  params.onProgress?.({
    phase: 'done',
    message: 'Bound Kaspa anchor published.',
    checkpoint,
  });
  return { ...checkpoint, anchorTxId: broadcast.txid };
}
