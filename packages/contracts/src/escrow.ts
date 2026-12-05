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
import { toBytes } from './wallet.js';

export const HASH_LOCK_ESCROW_ARTIFACT = artifactJson as Artifact;

export interface EscrowParams {
  buyerPubkey: string | Uint8Array;
  sellerPubkey: string | Uint8Array;
  hashLock: string | Uint8Array; // 32-byte SHA256(preimage)
  refundTimeoutBlocks: number;
}

export interface ClaimParams {
  provider: NetworkProvider;
  escrow: Contract;
  escrowUtxo: SpendableUtxo;
  sellerPrivateKey: string | Uint8Array;
  preimage: string | Uint8Array;
  payoutAddress: string;
  feeSats?: bigint;
}

export interface RefundParams {
  provider: NetworkProvider;
  escrow: Contract;
  escrowUtxo: SpendableUtxo;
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

  return new Contract(
    HASH_LOCK_ESCROW_ARTIFACT,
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

/** Build the seller's atomic `claim(sellerSig, preimage)` transaction to the seller's cold payout address. */
export function buildClaimEscrowTx(params: ClaimParams): TransactionBuilder {
  const preimageBytes = toBytes(params.preimage);
  if (preimageBytes.length !== 32) {
    throw new Error(`preimage must be 32 bytes, got ${preimageBytes.length}`);
  }
  const fee = params.feeSats ?? 450n;
  const payoutAmount = params.escrowUtxo.satoshis - fee;
  if (payoutAmount < 546n) {
    throw new Error(`Escrow UTXO (${params.escrowUtxo.satoshis} sats) too small to cover claim fee (${fee} sats)`);
  }

  const sellerSig = new SignatureTemplate(toBytes(params.sellerPrivateKey));
  return new TransactionBuilder({ provider: params.provider })
    .addInput(params.escrowUtxo, params.escrow.unlock.claim(sellerSig, preimageBytes))
    .addOutput({
      to: params.payoutAddress,
      amount: payoutAmount,
    });
}

/**
 * Build the buyer's unilateral `refund(buyerSig)` transaction after `refundTimeoutBlocks` (BIP68 CSV).
 * Sets the input sequence number to `refundTimeoutBlocks` so `OP_CHECKSEQUENCEVERIFY` passes once aged.
 */
export function buildRefundEscrowTx(params: RefundParams): TransactionBuilder {
  const fee = params.feeSats ?? 420n;
  const refundAmount = params.escrowUtxo.satoshis - fee;
  if (refundAmount < 546n) {
    throw new Error(`Escrow UTXO (${params.escrowUtxo.satoshis} sats) too small to cover refund fee (${fee} sats)`);
  }

  const buyerSig = new SignatureTemplate(toBytes(params.buyerPrivateKey));
  return new TransactionBuilder({ provider: params.provider })
    .addInput(params.escrowUtxo, params.escrow.unlock.refund(buyerSig), {
      sequence: params.refundTimeoutBlocks,
    })
    .addOutput({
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
 */
export function extractPreimageFromClaimTx(
  rawTxHex: string,
  expectedHashLock: string | Uint8Array,
): Uint8Array | null {
  const targetHex =
    typeof expectedHashLock === 'string'
      ? expectedHashLock.toLowerCase()
      : binToHex(expectedHashLock);

  const decoded = decodeTransaction(hexToBin(rawTxHex));
  if (typeof decoded === 'string') {
    throw new Error(`Failed to decode BCH transaction: ${decoded}`);
  }

  for (const input of decoded.inputs) {
    for (const push of extractScriptPushes(input.unlockingBytecode)) {
      if (push.length === 32) {
        const digest = createHash('sha256').update(push).digest('hex');
        if (digest === targetHex) {
          return push;
        }
      }
    }
  }
  return null;
}
