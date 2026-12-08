import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { hexToBin } from '@bitauth/libauth';
import { MockNetworkProvider } from 'cashscript';
import { schnorr } from '@noble/curves/secp256k1';
import {
  canonicalCreatorProfileBytes,
  canonicalJson,
  canonicalListingBytes,
  canonicalOfferBytes,
} from '@hashwick/protocol';
import {
  SIG_HASH_ALL,
  buildClaimEscrowTx,
  buildKaspaClaimTx,
  buildKaspaRefundTx,
  buildRefundEscrowTx,
  calcKaspaSchnorrSighash,
  computeKaspaTxId,
  createHashLockEscrow,
  deriveKaspaEscrowAddress,
  extractPreimageFromClaimTx,
  extractPreimageFromKaspaSignatureScript,
  kaspaBytesToHex,
  kaspaHexToBytes,
  kaspaKeypairFromPrivateKey,
  kaspaPrivateKeyToXOnlyPublicKey,
} from './index.js';
import {
  addressToPkhHex,
  computeTxId,
  deriveHashLockEscrowAddress,
  derivePubkeyHex,
  pkhHexToCashAddress,
  pubkeyToCashAddress,
} from './browser.js';

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(
  readFileSync(resolve(here, '../test-vectors/hashwick-v1.json'), 'utf8'),
) as {
  version: number;
  protocolVersion: string;
  canonical: {
    listingBody: Parameters<typeof canonicalListingBytes>[0];
    listingCanonicalJson: string;
    listingSigningMessageHex: string;
    creatorProfileBody: Parameters<typeof canonicalCreatorProfileBytes>[0];
    creatorProfileCanonicalJson: string;
    creatorProfileSigningMessageHex: string;
    wrappedOfferBody: Parameters<typeof canonicalOfferBytes>[0];
    wrappedOfferCanonicalJson: string;
    wrappedOfferSigningMessageHex: string;
    nestedSample: unknown;
    nestedSampleCanonicalJson: string;
    nestedSampleUtf8Hex: string;
  };
  bch: {
    buyerPrivateKeyHex: string;
    buyerPubkeyHex: string;
    sellerPrivateKeyHex: string;
    sellerPubkeyHex: string;
    preimageHex: string;
    hashLockHex: string;
    buyerChangePkhHex: string;
    refundAddressChipnet: string;
    refundAddressMainnet: string;
    priceSats: number;
    refundTimeoutBlocks: number;
    escrowV2Chipnet: BchEscrowVector;
    escrowV2Mainnet: BchEscrowVector;
    escrowLegacy4ArgChipnet: BchEscrowVector;
    refundTxChipnet: {
      utxo: { txid: string; vout: number; satoshis: number };
      feeSats: number;
      refundAddress: string;
      rawTxHex: string;
      txid: string;
      outputSats: number;
    };
    claimPreimage: {
      utxo: { txid: string; vout: number; satoshis: number };
      feeSats: number;
      payoutAddress: string;
      claimTxHex: string;
      claimTxId: string;
      hashLockHex: string;
      expectedPreimageHex: string;
    };
  };
  kaspa: {
    buyerPrivateKeyHex: string;
    buyerXOnlyPubkeyHex: string;
    sellerPrivateKeyHex: string;
    sellerXOnlyPubkeyHex: string;
    preimageHex: string;
    hashLockHex: string;
    refundTimeoutDaaScores: number;
    refundAddressTestnet: string;
    refundAddressMainnet: string;
    escrowTestnet: KaspaEscrowVector;
    escrowMainnet: KaspaEscrowVector;
    refundTxTestnet: {
      utxo: KaspaUtxoVector;
      feeSompi: number;
      refundAddress: string;
      expectedSighashHex: string;
      expectedTxId: string;
      expectedOutputSompi: number;
      expectedSequence: number;
      expectedSignatureScriptHex: string;
    };
    claimPreimage: {
      utxo: KaspaUtxoVector;
      feeSompi: number;
      payoutAddress: string;
      signatureScriptHex: string;
      claimTxId: string;
      hashLockHex: string;
      expectedPreimageHex: string;
    };
  };
};

interface BchEscrowVector {
  params: {
    buyerPubkeyHex: string;
    sellerPubkeyHex: string;
    hashLockHex: string;
    refundTimeoutBlocks: number;
    priceSats?: number;
    buyerChangePkhHex?: string;
    network: 'chipnet' | 'mainnet';
  };
  redeemScriptHex: string;
  lockingBytecodeHex: string;
  escrowAddress: string;
}

interface KaspaEscrowVector {
  redeemScriptHex: string;
  scriptPublicKeyHex: string;
  escrowAddress: string;
}

interface KaspaUtxoVector {
  outpoint: { transactionId: string; index: number };
  utxoEntry: {
    amount: number;
    scriptPublicKey: { version: number; scriptPublicKey: string };
    blockDaaScore: number;
  };
}

const utf8Hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** Map a portable (browser-shaped) escrow parameter object onto CashScript's node shape. */
function toNodeEscrowParams(vector: BchEscrowVector) {
  return {
    buyerPubkey: vector.params.buyerPubkeyHex,
    sellerPubkey: vector.params.sellerPubkeyHex,
    hashLock: vector.params.hashLockHex,
    refundTimeoutBlocks: vector.params.refundTimeoutBlocks,
    ...(vector.params.priceSats === undefined
      ? {}
      : { priceSats: vector.params.priceSats }),
    ...(vector.params.buyerChangePkhHex === undefined
      ? {}
      : { buyerChangePkh: vector.params.buyerChangePkhHex }),
  };
}

describe('hashwick-v1 golden vectors: canonical serialization', () => {
  it('canonicalizes and signs the sample listing body deterministically', () => {
    expect(canonicalJson(vectors.canonical.listingBody)).toBe(
      vectors.canonical.listingCanonicalJson,
    );
    expect(utf8Hex(canonicalListingBytes(vectors.canonical.listingBody))).toBe(
      vectors.canonical.listingSigningMessageHex,
    );
  });

  it('canonicalizes and signs the sample creator profile body deterministically', () => {
    expect(canonicalJson(vectors.canonical.creatorProfileBody)).toBe(
      vectors.canonical.creatorProfileCanonicalJson,
    );
    expect(utf8Hex(canonicalCreatorProfileBytes(vectors.canonical.creatorProfileBody))).toBe(
      vectors.canonical.creatorProfileSigningMessageHex,
    );
  });

  it('canonicalizes and signs the sample wrapped offer body deterministically', () => {
    expect(canonicalJson(vectors.canonical.wrappedOfferBody)).toBe(
      vectors.canonical.wrappedOfferCanonicalJson,
    );
    expect(utf8Hex(canonicalOfferBytes(vectors.canonical.wrappedOfferBody))).toBe(
      vectors.canonical.wrappedOfferSigningMessageHex,
    );
  });

  it('canonicalizes a nested object with unsorted keys, arrays, nulls, unicode and numbers', () => {
    expect(canonicalJson(vectors.canonical.nestedSample)).toBe(
      vectors.canonical.nestedSampleCanonicalJson,
    );
    expect(utf8Hex(new TextEncoder().encode('héllo 世界 🚀'))).toBe(
      vectors.canonical.nestedSampleUtf8Hex,
    );
  });
});

describe('hashwick-v1 golden vectors: BCH escrow', () => {
  it('derives the exact buyer/seller keys, hash lock and refund addresses', () => {
    expect(derivePubkeyHex(vectors.bch.buyerPrivateKeyHex)).toBe(vectors.bch.buyerPubkeyHex);
    expect(derivePubkeyHex(vectors.bch.sellerPrivateKeyHex)).toBe(vectors.bch.sellerPubkeyHex);
    expect(vectors.bch.hashLockHex).toHaveLength(64);
    expect(vectors.bch.preimageHex).toHaveLength(64);
    expect(addressToPkhHex(vectors.bch.refundAddressChipnet)).toBe(
      vectors.bch.buyerChangePkhHex,
    );
    expect(addressToPkhHex(vectors.bch.refundAddressMainnet)).toBe(
      vectors.bch.buyerChangePkhHex,
    );
    expect(pkhHexToCashAddress(vectors.bch.buyerChangePkhHex, 'chipnet')).toBe(
      vectors.bch.refundAddressChipnet,
    );
    expect(pkhHexToCashAddress(vectors.bch.buyerChangePkhHex, 'mainnet')).toBe(
      vectors.bch.refundAddressMainnet,
    );
    expect(pubkeyToCashAddress(vectors.bch.buyerPubkeyHex, 'chipnet')).toBe(
      vectors.bch.refundAddressChipnet,
    );
  });

  it.each([
    ['escrowV2Chipnet', vectors.bch.escrowV2Chipnet],
    ['escrowV2Mainnet', vectors.bch.escrowV2Mainnet],
    ['escrowLegacy4ArgChipnet', vectors.bch.escrowLegacy4ArgChipnet],
  ])('derives the exact %s redeem script, locking bytecode and address', (_name, vector) => {
    const derived = deriveHashLockEscrowAddress(vector.params);
    expect(Buffer.from(derived.redeemScript).toString('hex')).toBe(vector.redeemScriptHex);
    expect(Buffer.from(derived.lockingBytecode).toString('hex')).toBe(
      vector.lockingBytecodeHex,
    );
    expect(derived.escrowAddress).toBe(vector.escrowAddress);
  });

  it('rebuilds the deterministic refund transaction byte-for-byte', () => {
    const vector = vectors.bch.refundTxChipnet;
    const provider = new MockNetworkProvider();
    const escrow = createHashLockEscrow(provider, toNodeEscrowParams(vectors.bch.escrowV2Chipnet));
    const built = buildRefundEscrowTx({
      provider,
      escrow,
      escrowUtxo: {
        txid: vector.utxo.txid,
        vout: vector.utxo.vout,
        satoshis: BigInt(vector.utxo.satoshis),
        lockingBytecode: vectors.bch.escrowV2Chipnet.lockingBytecodeHex,
      },
      buyerPrivateKey: vectors.bch.buyerPrivateKeyHex,
      refundAddress: vector.refundAddress,
      refundTimeoutBlocks: vectors.bch.refundTimeoutBlocks,
      feeSats: BigInt(vector.feeSats),
    }).build();
    expect(built).toBe(vector.rawTxHex);
    expect(computeTxId(hexToBin(built))).toBe(vector.txid);
    expect(vector.utxo.satoshis - vector.feeSats).toBe(vector.outputSats);
  });

  it('rebuilds the deterministic claim transaction and reveals the exact preimage', () => {
    const vector = vectors.bch.claimPreimage;
    const provider = new MockNetworkProvider();
    const escrow = createHashLockEscrow(provider, toNodeEscrowParams(vectors.bch.escrowV2Chipnet));
    const built = buildClaimEscrowTx({
      provider,
      escrow,
      escrowUtxo: {
        txid: vector.utxo.txid,
        vout: vector.utxo.vout,
        satoshis: BigInt(vector.utxo.satoshis),
        lockingBytecode: vectors.bch.escrowV2Chipnet.lockingBytecodeHex,
      },
      sellerPrivateKey: vectors.bch.sellerPrivateKeyHex,
      preimage: vectors.bch.preimageHex,
      payoutAddress: vector.payoutAddress,
      priceSats: vectors.bch.priceSats,
      buyerChangePkh: vectors.bch.buyerChangePkhHex,
      network: 'chipnet',
      feeSats: BigInt(vector.feeSats),
    }).build();
    expect(built).toBe(vector.claimTxHex);
    expect(computeTxId(hexToBin(built))).toBe(vector.claimTxId);
    const preimage = extractPreimageFromClaimTx(built, vector.hashLockHex);
    expect(preimage).not.toBeNull();
    expect(Buffer.from(preimage!).toString('hex')).toBe(vector.expectedPreimageHex);
  });
});

describe('hashwick-v1 golden vectors: Kaspa escrow', () => {
  it('derives the exact buyer/seller x-only keys, hash lock and refund addresses', () => {
    expect(
      kaspaBytesToHex(kaspaPrivateKeyToXOnlyPublicKey(vectors.kaspa.buyerPrivateKeyHex)),
    ).toBe(vectors.kaspa.buyerXOnlyPubkeyHex);
    expect(
      kaspaBytesToHex(kaspaPrivateKeyToXOnlyPublicKey(vectors.kaspa.sellerPrivateKeyHex)),
    ).toBe(vectors.kaspa.sellerXOnlyPubkeyHex);
    expect(kaspaKeypairFromPrivateKey(vectors.kaspa.buyerPrivateKeyHex, 'testnet-10').address).toBe(
      vectors.kaspa.refundAddressTestnet,
    );
    expect(kaspaKeypairFromPrivateKey(vectors.kaspa.buyerPrivateKeyHex, 'mainnet').address).toBe(
      vectors.kaspa.refundAddressMainnet,
    );
  });

  it.each([
    ['escrowTestnet', vectors.kaspa.escrowTestnet, 'testnet-10' as const],
    ['escrowMainnet', vectors.kaspa.escrowMainnet, 'mainnet' as const],
  ])('derives the exact %s redeem script, script public key and address', (_name, vector, network) => {
    const derived = deriveKaspaEscrowAddress({
      buyerPubkeyHex: vectors.kaspa.buyerXOnlyPubkeyHex,
      sellerPubkeyHex: vectors.kaspa.sellerXOnlyPubkeyHex,
      hashLockHex: vectors.kaspa.hashLockHex,
      refundTimeoutDaaScores: vectors.kaspa.refundTimeoutDaaScores,
      network,
    });
    expect(derived.redeemScriptHex).toBe(vector.redeemScriptHex);
    expect(derived.scriptPublicKeyHex).toBe(vector.scriptPublicKeyHex);
    expect(derived.escrowAddress).toBe(vector.escrowAddress);
  });

  it('rebuilds the deterministic refund tx with an exact sighash, txid and valid Schnorr signature', () => {
    const vector = vectors.kaspa.refundTxTestnet;
    const built = buildKaspaRefundTx({
      utxos: [vector.utxo],
      buyerPrivateKeyHex: vectors.kaspa.buyerPrivateKeyHex,
      redeemScriptHex: vectors.kaspa.escrowTestnet.redeemScriptHex,
      refundAddress: vector.refundAddress,
      refundTimeoutDaaScores: vectors.kaspa.refundTimeoutDaaScores,
      feeSompi: BigInt(vector.feeSompi),
    });
    const sighash = calcKaspaSchnorrSighash(
      built.transaction,
      [vector.utxo],
      0,
      SIG_HASH_ALL,
    );
    expect(kaspaBytesToHex(sighash)).toBe(vector.expectedSighashHex);
    expect(computeKaspaTxId(built.transaction)).toBe(vector.expectedTxId);
    expect(Number(built.outputSompi)).toBe(vector.expectedOutputSompi);
    expect(Number(built.transaction.inputs[0].sequence)).toBe(vector.expectedSequence);
    expect(built.transaction.inputs[0].signatureScript).toBe(
      vector.expectedSignatureScriptHex,
    );

    const signatureScript = kaspaHexToBytes(vector.expectedSignatureScriptHex);
    const signature = signatureScript.slice(1, 1 + signatureScript[0]);
    expect(signature).toHaveLength(65);
    expect(signature[64]).toBe(SIG_HASH_ALL);
    expect(
      schnorr.verify(
        signature.slice(0, 64),
        kaspaHexToBytes(vector.expectedSighashHex),
        kaspaHexToBytes(vectors.kaspa.buyerXOnlyPubkeyHex),
      ),
    ).toBe(true);
  });

  it('rebuilds the deterministic claim tx and reveals the exact preimage', () => {
    const vector = vectors.kaspa.claimPreimage;
    const built = buildKaspaClaimTx({
      utxos: [vector.utxo],
      sellerPrivateKeyHex: vectors.kaspa.sellerPrivateKeyHex,
      preimageHex: vectors.kaspa.preimageHex,
      redeemScriptHex: vectors.kaspa.escrowTestnet.redeemScriptHex,
      hashLockHex: vector.hashLockHex,
      payoutAddress: vector.payoutAddress,
      feeSompi: BigInt(vector.feeSompi),
    });
    expect(built.transaction.inputs[0].signatureScript).toBe(vector.signatureScriptHex);
    expect(built.txid).toBe(vector.claimTxId);

    const signatureScript = kaspaHexToBytes(vector.signatureScriptHex);
    const signature = signatureScript.slice(1, 1 + signatureScript[0]);
    expect(signature).toHaveLength(65);
    const sighash = calcKaspaSchnorrSighash(
      built.transaction,
      [vector.utxo],
      0,
      SIG_HASH_ALL,
    );
    expect(
      schnorr.verify(
        signature.slice(0, 64),
        sighash,
        kaspaHexToBytes(vectors.kaspa.sellerXOnlyPubkeyHex),
      ),
    ).toBe(true);

    const preimage = extractPreimageFromKaspaSignatureScript(
      vector.signatureScriptHex,
      vector.hashLockHex,
    );
    expect(preimage).not.toBeNull();
    expect(kaspaBytesToHex(preimage!)).toBe(vector.expectedPreimageHex);
  });
});
