import { createHash } from 'node:crypto';
import {
  binToHex,
  decodeTransaction,
  hexToBin,
} from '@bitauth/libauth';
import {
  Contract,
  SignatureTemplate,
  TransactionBuilder,
  type Artifact,
  type NetworkProvider,
  type SpendableUtxo,
} from 'cashscript';
import artifactJson from './artifacts/HashLockEscrow.json' with { type: 'json' };
import {
  MAX_ESCROW_CLAIM_INPUTS,
  pkhHexToCashAddress,
  type BrowserBchNetwork,
} from './browser.js';
import { toBytes } from './wallet.js';

export const HASH_LOCK_ESCROW_ARTIFACT = artifactJson as Artifact;

// Internal backwards-compatibility fallback for legacy 4-arg escrows lacking priceSats/buyerChangePkh.
const LEGACY_4ARG_ESCROW_ARTIFACT: Artifact = {
  contractName: 'HashLockEscrow',
  constructorInputs: [
    { name: 'buyerPk', type: 'pubkey' },
    { name: 'sellerPk', type: 'pubkey' },
    { name: 'hashLock', type: 'bytes32' },
    { name: 'refundTimeout', type: 'int' },
  ],
  abi: [
    {
      name: 'claim',
      inputs: [
        { name: 'sellerSig', type: 'sig' },
        { name: 'preimage', type: 'bytes32' },
      ],
    },
    {
      name: 'refund',
      inputs: [{ name: 'buyerSig', type: 'sig' }],
    },
  ],
  bytecode:
    'OP_4 OP_PICK OP_0 OP_NUMEQUAL OP_IF OP_6 OP_ROLL OP_SIZE 20 OP_EQUALVERIFY OP_SHA256 OP_3 OP_ROLL OP_EQUALVERIFY OP_4 OP_ROLL OP_ROT OP_CHECKSIG OP_NIP OP_NIP OP_NIP OP_ELSE OP_4 OP_ROLL OP_1 OP_NUMEQUALVERIFY OP_3 OP_ROLL OP_CHECKSEQUENCEVERIFY OP_DROP OP_3 OP_ROLL OP_SWAP OP_CHECKSIG OP_NIP OP_NIP OP_ENDIF',
  source: '',
  compiler: { name: 'cashc', version: '0.14.0' },
  updatedAt: '2026-12-05T00:00:00.000Z',
};

export interface EscrowParams {
  buyerPubkey: string | Uint8Array;
  sellerPubkey: string | Uint8Array;
  hashLock: string | Uint8Array; // 32-byte SHA256(preimage)
  refundTimeoutBlocks: number;
  /** When BOTH priceSats and buyerChangePkh are set, enforces on-chain priceSats, 1..4 UTXO top-ups, and surplus change. */
  priceSats?: number | bigint;
  buyerChangePkh?: string | Uint8Array; // 20-byte P2PKH hash160
}

export interface ClaimParams {
  provider: NetworkProvider;
  escrow: Contract;
  escrowUtxo?: SpendableUtxo;
  escrowUtxos?: SpendableUtxo[];
  sellerPrivateKey: string | Uint8Array;
  preimage: string | Uint8Array;
  payoutAddress: string;
  /** Required for v2 surplus change output calculation when totalIn > priceSats. */
  priceSats?: number | bigint;
  buyerChangePkh?: string | Uint8Array;
  network?: BrowserBchNetwork;
  feeSats?: bigint;
}

export interface RefundParams {
  provider: NetworkProvider;
  escrow: Contract;
  escrowUtxo?: SpendableUtxo;
  escrowUtxos?: SpendableUtxo[];
  buyerPrivateKey: string | Uint8Array;
  refundAddress: string;
  refundTimeoutBlocks: number;
  feeSats?: bigint;
}

export interface FundEscrowParams {
  provider: NetworkProvider;
  buyerPrivateKey: string | Uint8Array;
  buyerUtxos: SpendableUtxo[];
  buyerChangeAddress: string;
  escrowAddress: string;
  amountSats: bigint;
  feeRateSatsPerByte?: number;
}

/** Instantiate a deterministic P2SH32 HashLockEscrow contract on CashScript. */
export function createHashLockEscrow(provider: NetworkProvider, params: EscrowParams): Contract {
  const buyerPk = toBytes(params.buyerPubkey);
  const sellerPk = toBytes(params.sellerPubkey);
  const hashLock = toBytes(params.hashLock);
  if (buyerPk.length !== 33) throw new Error(`buyerPubkey must be 33 bytes, got ${buyerPk.length}`);
  if (sellerPk.length !== 33) throw new Error(`sellerPubkey must be 33 bytes, got ${sellerPk.length}`);
  if (hashLock.length !== 32) throw new Error(`hashLock must be 32 bytes, got ${hashLock.length}`);
  if (!Number.isInteger(params.refundTimeoutBlocks) || params.refundTimeoutBlocks < 1) {
    throw new Error(`refundTimeoutBlocks must be a positive integer`);
  }

  if (params.priceSats !== undefined && params.buyerChangePkh !== undefined) {
    const price = BigInt(params.priceSats);
    if (price <= 0n) throw new Error(`priceSats must be a positive integer`);
    const changePkh = toBytes(params.buyerChangePkh);
    if (changePkh.length !== 20) {
      throw new Error(`buyerChangePkh must be 20 bytes, got ${changePkh.length}`);
    }
    return new Contract(
      HASH_LOCK_ESCROW_ARTIFACT,
      [buyerPk, sellerPk, hashLock, BigInt(params.refundTimeoutBlocks), price, changePkh],
      { provider, contractType: 'p2sh32' },
    );
  }

  return new Contract(
    LEGACY_4ARG_ESCROW_ARTIFACT,
    [buyerPk, sellerPk, hashLock, BigInt(params.refundTimeoutBlocks)],
    { provider, contractType: 'p2sh32' },
  );
}

/** Build and broadcast (or return hex for) a funding tx sending `amountSats` to the escrow address. */
export function buildFundEscrowTx(params: FundEscrowParams): TransactionBuilder {
  const sig = new SignatureTemplate(toBytes(params.buyerPrivateKey));
  const builder = new TransactionBuilder({ provider: params.provider })
    .addInputs(params.buyerUtxos, sig.unlockP2PKH())
    .addOutput({
      to: params.escrowAddress,
      amount: params.amountSats,
    })
    .addBchChangeOutputIfNeeded({
      to: params.buyerChangeAddress,
      feeRate: params.feeRateSatsPerByte ?? 1.2,
    });
  return builder;
}

/** Build the seller's atomic `claim(sellerSig, preimage)` transaction (v1 or v2 with multi-UTXO + surplus change). */
export function buildClaimEscrowTx(params: ClaimParams): TransactionBuilder {
  const preimageBytes = toBytes(params.preimage);
  if (preimageBytes.length !== 32) {
    throw new Error(`preimage must be 32 bytes, got ${preimageBytes.length}`);
  }
  const utxos =
    params.escrowUtxos && params.escrowUtxos.length > 0
      ? params.escrowUtxos
      : params.escrowUtxo
        ? [params.escrowUtxo]
        : [];
  if (utxos.length === 0) {
    throw new Error('At least one escrow UTXO is required to build a claim transaction.');
  }
  const isV2 = params.priceSats !== undefined && params.buyerChangePkh !== undefined;
  if (isV2 && utxos.length > MAX_ESCROW_CLAIM_INPUTS) {
    throw new Error(`At most ${MAX_ESCROW_CLAIM_INPUTS} escrow UTXOs can be combined in one claim.`);
  }

  const totalIn = utxos.reduce((sum, u) => sum + u.satoshis, 0n);
  const n = BigInt(utxos.length);
  const fee = params.feeSats ?? (isV2 ? 500n * n + 140n : 450n * n);

  const sellerSig = new SignatureTemplate(toBytes(params.sellerPrivateKey));
  const builder = new TransactionBuilder({ provider: params.provider });
  for (const utxo of utxos) {
    builder.addInput(utxo, params.escrow.unlock.claim(sellerSig, preimageBytes));
  }

  if (isV2) {
    const agreedPrice = BigInt(params.priceSats!);
    const surplus = totalIn - agreedPrice;
    const minPayout = agreedPrice - fee >= 546n ? agreedPrice - fee : agreedPrice < 546n ? agreedPrice : 546n;
    const candidateChange = totalIn - minPayout - fee;
    if (surplus > 0n && candidateChange >= 546n) {
      const changePkhHex = binToHex(toBytes(params.buyerChangePkh!));
      const network: BrowserBchNetwork =
        params.network ??
        (params.payoutAddress.startsWith('bitcoincash:') ? 'mainnet' : 'chipnet');
      const buyerChangeAddr = pkhHexToCashAddress(changePkhHex, network);
      return builder
        .addOutput({ to: params.payoutAddress, amount: minPayout })
        .addOutput({ to: buyerChangeAddr, amount: candidateChange });
    }
  }

  const payoutAmount = totalIn - fee;
  if (payoutAmount < 546n) {
    throw new Error(`Escrow UTXO(s) (${totalIn} sats) too small to cover claim fee (${fee} sats)`);
  }
  return builder.addOutput({
    to: params.payoutAddress,
    amount: payoutAmount,
  });
}

/**
 * Build the buyer's unilateral `refund(buyerSig)` transaction after `refundTimeoutBlocks` (BIP68 CSV).
 * Supports refunding one or multiple matured UTXOs in a single transaction.
 */
export function buildRefundEscrowTx(params: RefundParams): TransactionBuilder {
  const utxos =
    params.escrowUtxos && params.escrowUtxos.length > 0
      ? params.escrowUtxos
      : params.escrowUtxo
        ? [params.escrowUtxo]
        : [];
  if (utxos.length === 0) {
    throw new Error('At least one escrow UTXO is required to build a refund transaction.');
  }
  const totalIn = utxos.reduce((sum, u) => sum + u.satoshis, 0n);
  const isSixArg = params.escrow.artifact.constructorInputs.length === 6;
  const fee =
    params.feeSats ?? (isSixArg ? 460n * BigInt(utxos.length) + 120n : 420n * BigInt(utxos.length));
  const refundAmount = totalIn - fee;
  if (refundAmount < 546n) {
    throw new Error(`Escrow UTXO(s) (${totalIn} sats) too small to cover refund fee (${fee} sats)`);
  }

  const buyerSig = new SignatureTemplate(toBytes(params.buyerPrivateKey));
  const builder = new TransactionBuilder({ provider: params.provider });
  for (const utxo of utxos) {
    builder.addInput(utxo, params.escrow.unlock.refund(buyerSig), {
      sequence: params.refundTimeoutBlocks,
    });
  }
  return builder.addOutput({
    to: params.refundAddress,
    amount: refundAmount,
  });
}

/** Extract all pushed data chunks from a raw Bitcoin Cash scriptSig. */
function extractScriptPushes(script: Uint8Array): Uint8Array[] {
  const pushes: Uint8Array[] = [];
  let i = 0;
  while (i < script.length) {
    const op = script[i++];
    if (op >= 1 && op <= 0x4b) {
      if (i + op > script.length) break;
      pushes.push(script.slice(i, i + op));
      i += op;
    } else if (op === 0x4c) {
      // OP_PUSHDATA1
      if (i + 1 > script.length) break;
      const len = script[i++];
      if (i + len > script.length) break;
      pushes.push(script.slice(i, i + len));
      i += len;
    } else if (op === 0x4d) {
      // OP_PUSHDATA2
      if (i + 2 > script.length) break;
      const len = script[i] | (script[i + 1] << 8);
      i += 2;
      if (i + len > script.length) break;
      pushes.push(script.slice(i, i + len));
      i += len;
    } else if (op === 0x4e) {
      // OP_PUSHDATA4
      if (i + 4 > script.length) break;
      const len =
        (script[i] | (script[i + 1] << 8) | (script[i + 2] << 16) | (script[i + 3] << 24)) >>> 0;
      i += 4;
      if (i + len > script.length) break;
      pushes.push(script.slice(i, i + len));
      i += len;
    }
  }
  return pushes;
}

/**
 * Extract the revealed 32-byte `preimage t` from a raw BCH `claim()` transaction hex by scanning
 * input scriptSig pushes for a 32-byte value whose SHA-256 equals `expectedHashLock`.
 *
 * When `expectedHashLock` is `null`/`undefined`, the first top-level 32-byte push is returned
 * unverified. Callers use this only to *classify* an unknown spend (claim vs. refund) before the
 * escrow hash lock is known; once it is known, always pass it so the preimage is verified.
 */
export function extractPreimageFromClaimTx(
  rawTxHex: string,
  expectedHashLock: string | Uint8Array | null | undefined,
): Uint8Array | null {
  const targetHex =
    expectedHashLock == null
      ? null
      : typeof expectedHashLock === 'string'
        ? expectedHashLock.toLowerCase()
        : binToHex(expectedHashLock);

  const decoded = decodeTransaction(hexToBin(rawTxHex));
  if (typeof decoded === 'string') {
    throw new Error(`Failed to decode BCH transaction: ${decoded}`);
  }

  for (const input of decoded.inputs) {
    for (const push of extractScriptPushes(input.unlockingBytecode)) {
      if (push.length === 32) {
        if (targetHex === null) return push;
        const digest = createHash('sha256').update(push).digest('hex');
        if (digest === targetHex) {
          return push;
        }
      }
    }
  }
  return null;
}
