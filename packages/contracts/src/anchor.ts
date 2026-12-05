import {
  binToHex,
  decodeTransaction,
  hexToBin,
  lockingBytecodeToCashAddress,
} from '@bitauth/libauth';
import {
  SignatureTemplate,
  TransactionBuilder,
  type NetworkProvider,
  type SpendableUtxo,
} from 'cashscript';
import {
  ANCHOR_MAGIC,
  decodeAnchorLockingBytecode,
  type AnchorData,
} from '@hashwick/protocol';
import { networkPrefix, toBytes, type BchNetwork } from './wallet.js';

export interface BuildAnchorTxParams {
  provider: NetworkProvider;
  sellerPrivateKey: string | Uint8Array;
  sellerUtxos: SpendableUtxo[];
  changeAddress: string;
  anchor: AnchorData;
  /** Optional storefront submission fee output(s). Omit for free/self-hosted indexers or listing revisions. */
  storefrontFees?: Array<{ address: string; amountSats: bigint }>;
  feeRateSatsPerByte?: number;
}

export interface ParsedAnchorTx {
  anchors: AnchorData[];
  payments: Array<{ address: string | null; amountSats: bigint; lockingBytecodeHex: string }>;
}

/**
 * Build a BCH `OP_RETURN "HWK1"` listing anchor transaction with optional storefront fee output(s).
 */
export function buildAnchorTx(params: BuildAnchorTxParams): TransactionBuilder {
  const sig = new SignatureTemplate(toBytes(params.sellerPrivateKey));
  const builder = new TransactionBuilder({ provider: params.provider })
    .addInputs(params.sellerUtxos, sig.unlockP2PKH())
    .addOpReturnOutput([
      ANCHOR_MAGIC,
      `0x${params.anchor.creatorIdPrefixHex}`,
      `0x${params.anchor.listingSha256Hex}`,
    ]);

  if (params.storefrontFees) {
    for (const fee of params.storefrontFees) {
      if (fee.amountSats > 0n) {
        builder.addOutput({
          to: fee.address,
          amount: fee.amountSats,
        });
      }
    }
  }

  return builder.addBchChangeOutputIfNeeded({
    to: params.changeAddress,
    feeRate: params.feeRateSatsPerByte ?? 1.2,
  });
}

/**
 * Parse a raw BCH transaction hex to extract any `HWK1` listing anchor(s) and all payment outputs,
 * allowing an indexer to verify storefront listing fees in a single pass.
 */
export function parseAnchorTxHex(rawTxHex: string, network: BchNetwork = 'chipnet'): ParsedAnchorTx {
  const decoded = decodeTransaction(hexToBin(rawTxHex));
  if (typeof decoded === 'string') {
    throw new Error(`Failed to decode BCH transaction: ${decoded}`);
  }

  const anchors: AnchorData[] = [];
  const payments: ParsedAnchorTx['payments'] = [];
  const prefix = networkPrefix(network);

  for (const out of decoded.outputs) {
    const anchor = decodeAnchorLockingBytecode(out.lockingBytecode);
    if (anchor) {
      anchors.push(anchor);
      continue;
    }
    const addrRes = lockingBytecodeToCashAddress({
      bytecode: out.lockingBytecode,
      prefix,
    });
    payments.push({
      address: typeof addrRes === 'string' ? null : addrRes.address,
      amountSats: out.valueSatoshis,
      lockingBytecodeHex: binToHex(out.lockingBytecode),
    });
  }

  return { anchors, payments };
}
