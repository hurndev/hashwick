/**
 * Browser-safe client for the public Kaspa REST API.
 *
 * Defaults:
 * - `testnet-10` → `https://api-tn10.kaspa.org`
 * - `mainnet`    → `https://api.kaspa.org`
 *
 * This module uses only `fetch`/`AbortController` and never imports Node.js built-ins, so it can be
 * used directly from the browser bundle.
 */

import {
  SUBNETWORK_ID_NATIVE_HEX,
  type KaspaNetwork,
  type KaspaTransaction,
  type KaspaUtxo,
} from './kaspa.js';

export const KASPA_REST_BASE_URLS: Record<KaspaNetwork, string> = {
  'testnet-10': 'https://api-tn10.kaspa.org',
  mainnet: 'https://api.kaspa.org',
};

export interface KaspaRestClientOptions {
  network?: KaspaNetwork;
  /** Override the network's default REST base URL. */
  baseUrl?: string;
  /** Custom fetch implementation (useful for tests / proxies). */
  fetchImpl?: typeof fetch;
  /** Per-request timeout in milliseconds. Defaults to 30s. */
  timeoutMs?: number;
}

export class KaspaRestError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'KaspaRestError';
    this.status = status;
    this.body = body;
  }
}

export interface KaspaBlockDagInfo {
  networkName: string;
  blockCount: string;
  headerCount: string;
  tipHashes: string[];
  difficulty: number;
  pastMedianTime: string;
  virtualParentHashes: string[];
  pruningPointHash: string;
  virtualDaaScore: string;
  sink: string;
  [key: string]: unknown;
}

export interface KaspaFeeBucket {
  feerate: number;
  estimatedSeconds: number;
}

export interface KaspaFeeEstimate {
  priorityBucket?: KaspaFeeBucket;
  normalBuckets?: KaspaFeeBucket[];
  lowBuckets?: KaspaFeeBucket[];
  [key: string]: unknown;
}

export interface KaspaRestTransactionInput {
  transaction_id: string;
  index: number;
  previous_outpoint_hash?: string;
  previous_outpoint_index?: string;
  signature_script?: string;
  sig_op_count?: string;
  previous_outpoint_address?: string;
  previous_outpoint_amount?: number;
  [key: string]: unknown;
}

export interface KaspaRestTransactionOutput {
  transaction_id?: string;
  index?: number;
  amount: number;
  script_public_key?: string;
  script_public_key_address?: string;
  script_public_key_type?: string;
  [key: string]: unknown;
}

export interface KaspaRestTransaction {
  transaction_id: string;
  hash?: string;
  version?: number;
  mass?: string;
  payload?: string;
  block_hash?: string[];
  block_time?: number;
  is_accepted?: boolean;
  accepting_block_hash?: string;
  accepting_block_blue_score?: number;
  accepting_block_time?: number;
  subnetwork_id?: string;
  inputs?: KaspaRestTransactionInput[];
  outputs?: KaspaRestTransactionOutput[];
  [key: string]: unknown;
}

export interface KaspaTransactionMass {
  mass: number;
  storage_mass: number;
  compute_mass: number;
}

export interface KaspaTxAcceptance {
  transactionId: string;
  accepted: boolean;
  acceptingBlockHash?: string;
  acceptingBlueScore?: number;
  acceptingTimestamp?: number;
}

export interface KaspaBlockHeader {
  version: number;
  hashMerkleRoot: string;
  acceptedIdMerkleRoot: string;
  utxoCommitment: string;
  timestamp: string;
  bits: number;
  nonce: string;
  daaScore: string;
  blueWork: string;
  parents: Array<{ parentHashes?: string[]; hash?: string }>;
  blueScore: string;
  pruningPoint: string;
}

export interface KaspaBlock {
  header: KaspaBlockHeader;
  transactions?: unknown[];
  verboseData?: {
    hash?: string;
    blueScore?: string;
    selectedParentHash?: string;
    transactionIds?: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface KaspaSubmitTransactionRequest {
  transaction: KaspaTransaction;
  allowOrphan?: boolean;
}

export interface KaspaSubmitTransactionResponse {
  transactionId?: string;
  error?: string;
  [key: string]: unknown;
}

function toNumber(value: number | bigint | string, field: string): number {
  const big = typeof value === 'bigint' ? value : BigInt(value);
  if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(
      `${field} (${big}) exceeds JSON's safe integer range; the Kaspa REST API requires numeric amounts`,
    );
  }
  return Number(big);
}

/** Serialize a transaction into the REST `SubmitTxModel` JSON shape. */
export function kaspaTxToRestModel(tx: KaspaTransaction): Record<string, unknown> {
  return {
    version: tx.version,
    inputs: tx.inputs.map((input) => ({
      previousOutpoint: {
        transactionId: input.previousOutpoint.transactionId,
        index: input.previousOutpoint.index,
      },
      signatureScript: input.signatureScript,
      sequence: toNumber(input.sequence, 'input.sequence'),
      sigOpCount: input.sigOpCount,
    })),
    outputs: tx.outputs.map((output) => ({
      amount: toNumber(output.amount, 'output.amount'),
      scriptPublicKey: {
        version: output.scriptPublicKey.version,
        scriptPublicKey: output.scriptPublicKey.scriptPublicKey,
      },
    })),
    lockTime: toNumber(tx.lockTime ?? 0, 'lockTime'),
    subnetworkId: tx.subnetworkId ?? SUBNETWORK_ID_NATIVE_HEX,
    gas: toNumber(tx.gas ?? 0, 'gas'),
    payload: tx.payload ?? '',
  };
}

function errorMessageFromBody(body: unknown): string | undefined {
  if (typeof body === 'string') return body;
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    const error = record.error ?? record.detail ?? record.message;
    if (typeof error === 'string' && error.trim()) return error;
  }
  return undefined;
}

export class KaspaRestClient {
  readonly network: KaspaNetwork;
  readonly baseUrl: string;
  readonly timeoutMs: number;

  private readonly fetchImpl: typeof fetch;

  constructor(networkOrOptions: KaspaNetwork | KaspaRestClientOptions = 'testnet-10') {
    const options: KaspaRestClientOptions =
      typeof networkOrOptions === 'string' ? { network: networkOrOptions } : networkOrOptions;
    this.network = options.network ?? 'testnet-10';
    this.baseUrl = (options.baseUrl ?? KASPA_REST_BASE_URLS[this.network]).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 30_000;

    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new Error('KaspaRestClient requires a global fetch implementation');
    }
    this.fetchImpl = fetchImpl;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
      });
      const text = await response.text();
      let body: unknown;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      if (!response.ok) {
        const detail = errorMessageFromBody(body) ?? response.statusText;
        throw new KaspaRestError(`Kaspa REST ${response.status}: ${detail}`, response.status, body);
      }
      return body as T;
    } finally {
      clearTimeout(timer);
    }
  }

  /** GET /info/blockdag */
  getBlockDagInfo(): Promise<KaspaBlockDagInfo> {
    return this.request<KaspaBlockDagInfo>('/info/blockdag');
  }

  /** Current virtual DAA score (used for relative sequence locks). */
  async getVirtualDaaScore(): Promise<bigint> {
    const info = await this.getBlockDagInfo();
    return BigInt(info.virtualDaaScore);
  }

  /** GET /addresses/{address}/balance */
  async getBalance(address: string): Promise<bigint> {
    const body = await this.request<{ balance?: number | string }>(
      `/addresses/${encodeURIComponent(address)}/balance`,
    );
    return BigInt(body.balance ?? 0);
  }

  /** GET /addresses/{address}/utxos (normalized into KaspaUtxo entries). */
  async getUtxos(address: string): Promise<KaspaUtxo[]> {
    const body = await this.request<
      Array<{
        address?: string;
        outpoint: { transactionId: string; index: number };
        utxoEntry: {
          amount?: string | number;
          scriptPublicKey?: { scriptPublicKey?: string; version?: number } | string;
          blockDaaScore?: string | number;
          isCoinbase?: boolean;
        };
      }>
    >(`/addresses/${encodeURIComponent(address)}/utxos`);

    return (body ?? []).map((utxo) => {
      const rawSpk = utxo.utxoEntry.scriptPublicKey;
      const scriptPublicKey =
        typeof rawSpk === 'string'
          ? rawSpk
          : { version: rawSpk?.version ?? 0, scriptPublicKey: rawSpk?.scriptPublicKey ?? '' };
      return {
        address: utxo.address,
        outpoint: {
          transactionId: utxo.outpoint.transactionId,
          index: utxo.outpoint.index,
        },
        utxoEntry: {
          amount: BigInt(utxo.utxoEntry.amount ?? 0),
          scriptPublicKey,
          ...(utxo.utxoEntry.blockDaaScore === undefined
            ? {}
            : { blockDaaScore: BigInt(utxo.utxoEntry.blockDaaScore) }),
          ...(utxo.utxoEntry.isCoinbase === undefined
            ? {}
            : { isCoinbase: utxo.utxoEntry.isCoinbase }),
        },
      };
    });
  }

  /** GET /transactions/{txId} */
  getTransaction(txId: string): Promise<KaspaRestTransaction> {
    return this.request<KaspaRestTransaction>(`/transactions/${encodeURIComponent(txId)}`);
  }

  /** POST /transactions/acceptance */
  getTransactionAcceptance(transactionIds: string[]): Promise<KaspaTxAcceptance[]> {
    return this.request<KaspaTxAcceptance[]>('/transactions/acceptance', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transactionIds }),
    });
  }

  /** GET /blocks/{blockId} */
  getBlock(blockId: string): Promise<KaspaBlock> {
    return this.request<KaspaBlock>(`/blocks/${encodeURIComponent(blockId)}`);
  }

  /** GET /addresses/{address}/full-transactions */
  getFullTransactionsForAddress(
    address: string,
    limit = 50,
    offset = 0,
  ): Promise<KaspaRestTransaction[]> {
    const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    return this.request<KaspaRestTransaction[]>(
      `/addresses/${encodeURIComponent(address)}/full-transactions?${query.toString()}`,
    );
  }

  /** GET /info/fee-estimate */
  getFeeEstimate(): Promise<KaspaFeeEstimate> {
    return this.request<KaspaFeeEstimate>('/info/fee-estimate');
  }

  /** POST /transactions/mass */
  getTransactionMass(tx: KaspaTransaction): Promise<KaspaTransactionMass> {
    return this.request<KaspaTransactionMass>('/transactions/mass', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(kaspaTxToRestModel(tx)),
    });
  }

  /** GET /info/price (mainnet only). */
  async getPriceUsd(): Promise<number> {
    const body = await this.request<{ price?: number }>('/info/price');
    if (typeof body.price !== 'number' || !Number.isFinite(body.price)) {
      throw new Error('Kaspa REST /info/price did not return a numeric price');
    }
    return body.price;
  }

  /**
   * Estimate a safe fee in sompi for `tx` using POST /transactions/mass and GET /info/fee-estimate.
   * Applies `safetyMultiplier` (default 1.25x) so transactions clear node min-relay / priority mass rules.
   */
  async estimateFeeForTransaction(
    tx: KaspaTransaction,
    safetyMultiplier = 1.25,
    minFeeSompi = 5_000n,
  ): Promise<{ feeSompi: bigint; mass: number; feerate: number }> {
    const [massRes, feeRes] = await Promise.all([
      this.getTransactionMass(tx),
      this.getFeeEstimate().catch(() => null),
    ]);
    const mass = Math.max(1, Number(massRes.mass || 0));
    const feerate = Math.max(
      1,
      Number(feeRes?.priorityBucket?.feerate ?? feeRes?.normalBuckets?.[0]?.feerate ?? 1),
    );
    const computed = BigInt(Math.ceil(mass * feerate * safetyMultiplier));
    return {
      feeSompi: computed > minFeeSompi ? computed : minFeeSompi,
      mass,
      feerate,
    };
  }

  /** POST /transactions */
  async submitTransaction(
    request: KaspaTransaction | KaspaSubmitTransactionRequest,
  ): Promise<KaspaSubmitTransactionResponse> {
    const isWrapped = (value: unknown): value is KaspaSubmitTransactionRequest =>
      !!value && typeof value === 'object' && 'transaction' in (value as object);
    const payload = isWrapped(request)
      ? {
          transaction: kaspaTxToRestModel(request.transaction),
          allowOrphan: request.allowOrphan ?? false,
        }
      : { transaction: kaspaTxToRestModel(request), allowOrphan: false };

    const response = await this.request<KaspaSubmitTransactionResponse>('/transactions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (response?.error) {
      throw new KaspaRestError(`Kaspa node rejected transaction: ${response.error}`, 400, response);
    }
    return response;
  }
}
