import { createHash, randomBytes } from 'node:crypto';
import {
  CashAddressNetworkPrefix,
  CashAddressType,
  binToHex,
  encodeCashAddress,
  hash160,
  hexToBin,
  secp256k1,
} from '@bitauth/libauth';

export type BchNetwork = 'chipnet' | 'mainnet';

export interface BchKeypair {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
  privateKeyHex: string;
  publicKeyHex: string;
  p2pkhAddress: string;
  network: BchNetwork;
}

export function networkPrefix(network: BchNetwork): CashAddressNetworkPrefix {
  return network === 'mainnet'
    ? CashAddressNetworkPrefix.mainnet
    : CashAddressNetworkPrefix.testnet;
}

export function keypairFromPrivateKey(privateKey: Uint8Array, network: BchNetwork): BchKeypair {
  if (privateKey.length !== 32) {
    throw new Error(`Expected 32-byte private key, got ${privateKey.length}`);
  }
  const pub = secp256k1.derivePublicKeyCompressed(privateKey);
  if (typeof pub === 'string') {
    throw new Error(`Invalid secp256k1 private key: ${pub}`);
  }
  const pkh = hash160(pub);
  const encoded = encodeCashAddress({
    payload: pkh,
    prefix: networkPrefix(network),
    type: CashAddressType.p2pkh,
  });
  if (typeof encoded === 'string') {
    throw new Error(`Failed to encode CashAddress: ${encoded}`);
  }
  return {
    privateKey,
    publicKey: pub,
    privateKeyHex: binToHex(privateKey),
    publicKeyHex: binToHex(pub),
    p2pkhAddress: encoded.address,
    network,
  };
}

export function generateBchKeypair(network: BchNetwork = 'chipnet'): BchKeypair {
  return keypairFromPrivateKey(new Uint8Array(randomBytes(32)), network);
}

/** Deterministically derive an ephemeral per-purchase buyer keypair from a 32-byte buyer seed. */
export function deriveEphemeralBuyerKeypair(
  buyerSeed: Uint8Array,
  offerId: string,
  network: BchNetwork = 'chipnet',
): BchKeypair {
  const h = createHash('sha256');
  h.update('hashwick:bch:buyer-ephemeral:v1');
  h.update(buyerSeed);
  h.update(offerId);
  const priv = new Uint8Array(h.digest());
  return keypairFromPrivateKey(priv, network);
}

export function toBytes(hexOrBytes: string | Uint8Array): Uint8Array {
  return typeof hexOrBytes === 'string' ? hexToBin(hexOrBytes) : hexOrBytes;
}
