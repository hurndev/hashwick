import {
  binToHex,
  CashAddressNetworkPrefix,
  cashAddressToLockingBytecode,
  decodeHdPublicKey,
  decodeTransaction,
  deriveHdPublicNodeChild,
  encodeDataPush,
  encodeLockingBytecodeP2pkh,
  encodeLockingBytecodeP2sh32,
  encodeTransaction,
  generateSigningSerializationBch,
  hash160,
  hash256,
  hexToBin,
  lockingBytecodeToCashAddress,
  secp256k1,
  sha256,
  SigningSerializationFlag,
  type Input,
  type Output,
  type Transaction,
} from '@bitauth/libauth';

// Compiled body of HashLockEscrow.cash (CashScript 0.14.0):
// OP_4 OP_PICK OP_0 OP_NUMEQUAL OP_IF ... OP_ELSE ... OP_ENDIF
const HASH_LOCK_ESCROW_BODY_HEX =
  '5479009c63567a82012088a8537a88547a7bac77777767547a519d537ab275537a7cac777768';

export type BrowserBchNetwork = 'chipnet' | 'mainnet';

export interface BrowserEscrowParams {
  buyerPubkeyHex: string;
  sellerPubkeyHex: string;
  hashLockHex: string;
  refundTimeoutBlocks: number;
  network?: BrowserBchNetwork;
}

export interface BrowserUtxo {
  txid: string;
  vout: number;
  satoshis: number;
  /** Optional owning CashAddress (for HD wallets spending UTXOs across multiple receive/change paths). */
  address?: string;
}

export interface BrowserWcSourceOutput extends Input, Output {}

export interface BrowserWcTransactionObject {
  transaction: Transaction;
  sourceOutputs: BrowserWcSourceOutput[];
  broadcast: boolean;
  userPrompt: string;
}

function networkPrefix(network: BrowserBchNetwork): CashAddressNetworkPrefix {
  return network === 'mainnet'
    ? CashAddressNetworkPrefix.mainnet
    : CashAddressNetworkPrefix.testnet;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** Encode a signed minimal-width Bitcoin Script integer (CScriptNum) as a script push. */
function encodeScriptIntPush(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Expected non-negative integer for script number, got ${value}`);
  }
  if (value === 0) return new Uint8Array([0x00]); // OP_0
  if (value >= 1 && value <= 16) return new Uint8Array([0x50 + value]); // OP_1..OP_16

  const bytes: number[] = [];
  let v = value;
  while (v > 0) {
    bytes.push(v & 0xff);
    v = Math.floor(v / 256);
  }
  // If MSB has sign bit set, append 0x00 for positive sign
  if (bytes[bytes.length - 1] & 0x80) {
    bytes.push(0x00);
  }
  return encodeDataPush(new Uint8Array(bytes));
}

/** Decode any CashAddress (chipnet or mainnet) to its locking bytecode. */
export function addressToLockingBytecode(address: string): Uint8Array {
  const res = cashAddressToLockingBytecode(address.trim());
  if (typeof res === 'string') {
    throw new Error(`Invalid Bitcoin Cash address "${address}": ${res}`);
  }
  return res.bytecode;
}

/** Derive P2PKH CashAddress from a 33-byte compressed secp256k1 public key. */
export function pubkeyToCashAddress(
  pubkey: Uint8Array | string,
  network: BrowserBchNetwork = 'chipnet',
): string {
  const pubBytes = typeof pubkey === 'string' ? hexToBin(pubkey) : pubkey;
  if (pubBytes.length !== 33) {
    throw new Error(`Expected 33-byte compressed pubkey, got ${pubBytes.length}`);
  }
  const lockingBytecode = encodeLockingBytecodeP2pkh(hash160(pubBytes));
  const addrRes = lockingBytecodeToCashAddress({
    bytecode: lockingBytecode,
    prefix: networkPrefix(network),
  });
  if (typeof addrRes === 'string') {
    throw new Error(`Failed to encode CashAddress: ${addrRes}`);
  }
  return addrRes.address;
}

/** Derive compressed 33-byte secp256k1 pubkey hex from 32-byte private key hex. */
export function derivePubkeyHex(privateKeyHex: string): string {
  const priv = hexToBin(privateKeyHex);
  const pub = secp256k1.derivePublicKeyCompressed(priv);
  if (typeof pub === 'string') {
    throw new Error(`Invalid secp256k1 private key: ${pub}`);
  }
  return binToHex(pub);
}

const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * Deterministically derive a unique per-offer seller BCH secp256k1 keypair from the seller's
 * 0-balance root claim secret and `offerId`. Eliminates on-chain seller pubkey reuse across sales.
 */
export function derivePerOfferSellerKeypairBrowser(
  rootSecretHex: string,
  offerId: string,
  network: BrowserBchNetwork = 'chipnet',
): { privateKeyHex: string; publicKeyHex: string; p2pkhAddress: string } {
  const domain = new TextEncoder().encode('hashwick:bch:seller-offer:v1');
  const rootBytes = hexToBin(rootSecretHex);
  if (rootBytes.length !== 32) {
    throw new Error(`Expected 32-byte root secret, got ${rootBytes.length}`);
  }
  const offerBytes = new TextEncoder().encode(offerId);
  const digest = sha256.hash(concatBytes(domain, rootBytes, offerBytes));
  const scalar = (BigInt(`0x${binToHex(digest)}`) % (SECP256K1_N - 1n)) + 1n;
  const privateKeyHex = scalar.toString(16).padStart(64, '0');
  const publicKeyHex = derivePubkeyHex(privateKeyHex);
  const p2pkhAddress = pubkeyToCashAddress(publicKeyHex, network);
  return { privateKeyHex, publicKeyHex, p2pkhAddress };
}

/** Return true if `value` is a valid BIP32 extended public key (`xpub...` or `tpub...`). */
export function isValidHdXpub(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const decoded = decodeHdPublicKey(trimmed);
  return typeof decoded !== 'string';
}

/**
 * Derive a fresh watch-only P2PKH CashAddress at receive index `index` from a seller's extended
 * public key (`xpub...` / `tpub...`).
 *
 * Account-level xpubs (BIP32 depth ≤ 3, e.g. `m/44'/145'/0'`) derive the external receive chain
 * `0` first. Chain-level xpubs (depth ≥ 4, e.g. the `receive` path shared by WizardConnect
 * wallets) already point at that chain, so an index is derived directly.
 */
export function derivePayoutAddressFromXpub(
  xpub: string,
  index: number,
  network: BrowserBchNetwork = 'chipnet',
): string {
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) {
    throw new Error(`Invalid non-hardened HD child index: ${index}`);
  }
  const decoded = decodeHdPublicKey(xpub.trim());
  if (typeof decoded === 'string') {
    throw new Error(`Invalid BIP32 extended public key: ${decoded}`);
  }
  const externalChain =
    decoded.node.depth >= 4 ? decoded.node : deriveHdPublicNodeChild(decoded.node, 0);
  if (typeof externalChain === 'string') {
    throw new Error(`Failed to derive external receive chain (0): ${externalChain}`);
  }
  const child = deriveHdPublicNodeChild(externalChain, index);
  if (typeof child === 'string') {
    throw new Error(`Failed to derive payout child 0/${index}: ${child}`);
  }
  return pubkeyToCashAddress(child.publicKey, network);
}

/** Extract all pushed data chunks from a raw Bitcoin Cash scriptSig (browser-safe). */
function extractScriptPushesBrowser(script: Uint8Array): Uint8Array[] {
  const pushes: Uint8Array[] = [];
  let i = 0;
  while (i < script.length) {
    const op = script[i++];
    if (op >= 1 && op <= 0x4b) {
      if (i + op > script.length) break;
      pushes.push(script.slice(i, i + op));
      i += op;
    } else if (op === 0x4c) {
      if (i + 1 > script.length) break;
      const len = script[i++];
      if (i + len > script.length) break;
      pushes.push(script.slice(i, i + len));
      i += len;
    } else if (op === 0x4d) {
      if (i + 2 > script.length) break;
      const len = script[i] | (script[i + 1] << 8);
      i += 2;
      if (i + len > script.length) break;
      pushes.push(script.slice(i, i + len));
      i += len;
    } else if (op === 0x4e) {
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
 * Pure browser-native preimage extraction: scans a raw BCH `claim()` transaction hex locally
 * for a 32-byte scriptSig push whose SHA-256 equals `expectedHashLockHex`.
 * Never leaks `claimTxHex` or `hashLockHex` to the storefront indexer.
 */
export function extractPreimageFromClaimTxBrowser(
  rawTxHex: string,
  expectedHashLockHex: string,
): string | null {
  const targetHex = expectedHashLockHex.trim().toLowerCase();
  const decoded = decodeTransaction(hexToBin(rawTxHex.trim()));
  if (typeof decoded === 'string') {
    throw new Error(`Failed to decode BCH transaction: ${decoded}`);
  }
  for (const input of decoded.inputs) {
    for (const push of extractScriptPushesBrowser(input.unlockingBytecode)) {
      if (push.length === 32 && binToHex(sha256.hash(push)) === targetHex) {
        return binToHex(push);
      }
    }
  }
  return null;
}

/** Build the exact CashScript 0.14 redeemScript bytecode for `HashLockEscrow`. */
export function buildHashLockEscrowRedeemScript(params: BrowserEscrowParams): Uint8Array {
  const buyerPk = hexToBin(params.buyerPubkeyHex);
  const sellerPk = hexToBin(params.sellerPubkeyHex);
  const hashLock = hexToBin(params.hashLockHex);
  if (buyerPk.length !== 33) throw new Error(`buyerPubkeyHex must be 33 bytes`);
  if (sellerPk.length !== 33) throw new Error(`sellerPubkeyHex must be 33 bytes`);
  if (hashLock.length !== 32) throw new Error(`hashLockHex must be 32 bytes`);
  if (!Number.isInteger(params.refundTimeoutBlocks) || params.refundTimeoutBlocks < 1) {
    throw new Error(`refundTimeoutBlocks must be a positive integer`);
  }

  // CashScript pushes constructor params in reverse order before the compiled contract body
  return concatBytes(
    encodeScriptIntPush(params.refundTimeoutBlocks),
    encodeDataPush(hashLock),
    encodeDataPush(sellerPk),
    encodeDataPush(buyerPk),
    hexToBin(HASH_LOCK_ESCROW_BODY_HEX),
  );
}

/** Deterministically derive P2SH32 locking bytecode and CashAddress for `HashLockEscrow`. */
export function deriveHashLockEscrowAddress(params: BrowserEscrowParams): {
  escrowAddress: string;
  lockingBytecode: Uint8Array;
  redeemScript: Uint8Array;
} {
  const redeemScript = buildHashLockEscrowRedeemScript(params);
  const scriptHash32 = hash256(redeemScript);
  const lockingBytecode = encodeLockingBytecodeP2sh32(scriptHash32);
  const addrRes = lockingBytecodeToCashAddress({
    bytecode: lockingBytecode,
    prefix: networkPrefix(params.network ?? 'chipnet'),
  });
  if (typeof addrRes === 'string') {
    throw new Error(`Failed to encode P2SH32 escrow address: ${addrRes}`);
  }
  return {
    escrowAddress: addrRes.address,
    lockingBytecode,
    redeemScript,
  };
}

function reverseBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[i] = bytes[bytes.length - 1 - i];
  }
  return out;
}

/** Compute txid (reversed double-SHA256) from encoded raw transaction bytes. */
export function computeTxId(rawTxBytes: Uint8Array): string {
  return binToHex(reverseBytes(hash256(rawTxBytes)));
}

/** Sign a single P2SH32 CashScript input using BCH Schnorr + SIGHASH_ALL | SIGHASH_FORKID. */
function signEscrowInputSchnorr(params: {
  tx: Transaction;
  escrowLockingBytecode: Uint8Array;
  redeemScript: Uint8Array;
  inputSatoshis: bigint;
  privateKeyHex: string;
}): Uint8Array {
  const hashType = SigningSerializationFlag.allOutputs | SigningSerializationFlag.forkId;
  const serialization = generateSigningSerializationBch(
    {
      inputIndex: 0,
      sourceOutputs: [
        {
          lockingBytecode: params.escrowLockingBytecode,
          valueSatoshis: params.inputSatoshis,
        },
      ],
      transaction: params.tx,
    },
    {
      coveredBytecode: params.redeemScript,
      signingSerializationType: new Uint8Array([hashType]),
    },
  );
  const sighash = hash256(serialization);
  const sig = secp256k1.signMessageHashSchnorr(hexToBin(params.privateKeyHex), sighash);
  if (typeof sig === 'string') {
    throw new Error(`Schnorr signing failed: ${sig}`);
  }
  return concatBytes(sig, new Uint8Array([hashType]));
}

/**
 * Pure browser-native CashScript `HashLockEscrow.claim(sellerSig, preimage)` transaction builder.
 * Sweeps the escrowed UTXO straight to `payoutAddress` while revealing `preimageTHex` on-chain.
 */
export function buildSignedClaimTxBrowser(params: {
  escrowParams: BrowserEscrowParams;
  escrowUtxo: BrowserUtxo;
  sellerPrivateKeyHex: string;
  preimageTHex: string;
  payoutAddress: string;
  feeSats?: number;
}): { rawTxHex: string; txid: string; payoutSats: number } {
  const preimage = hexToBin(params.preimageTHex);
  if (preimage.length !== 32) {
    throw new Error(`preimageTHex must be 32 bytes`);
  }
  // Sanity-check SHA256(preimage) == hashLock before signing
  if (binToHex(sha256.hash(preimage)) !== params.escrowParams.hashLockHex.toLowerCase()) {
    throw new Error('preimageTHex does not match hashLockHex');
  }

  const feeSats = params.feeSats ?? 480;
  const payoutSats = params.escrowUtxo.satoshis - feeSats;
  if (payoutSats < 546) {
    throw new Error(
      `Escrow UTXO (${params.escrowUtxo.satoshis} sats) is too small to cover claim fee (${feeSats} sats)`,
    );
  }

  const { lockingBytecode, redeemScript } = deriveHashLockEscrowAddress(params.escrowParams);
  const payoutLockingBytecode = addressToLockingBytecode(params.payoutAddress);

  const tx: Transaction = {
    version: 2,
    locktime: 0,
    inputs: [
      {
        outpointTransactionHash: hexToBin(params.escrowUtxo.txid),
        outpointIndex: params.escrowUtxo.vout,
        sequenceNumber: 0xfffffffe,
        unlockingBytecode: new Uint8Array(),
      },
    ],
    outputs: [
      {
        lockingBytecode: payoutLockingBytecode,
        valueSatoshis: BigInt(payoutSats),
      },
    ],
  };

  const sigWithHashType = signEscrowInputSchnorr({
    tx,
    escrowLockingBytecode: lockingBytecode,
    redeemScript,
    inputSatoshis: BigInt(params.escrowUtxo.satoshis),
    privateKeyHex: params.sellerPrivateKeyHex,
  });

  // ABI selector 0 = claim(sellerSig, preimage): push preimage, push sig, OP_0, push redeemScript
  tx.inputs[0].unlockingBytecode = concatBytes(
    encodeDataPush(preimage),
    encodeDataPush(sigWithHashType),
    new Uint8Array([0x00]), // OP_0 -> claim branch
    encodeDataPush(redeemScript),
  );

  const encoded = encodeTransaction(tx);
  return {
    rawTxHex: binToHex(encoded),
    txid: computeTxId(encoded),
    payoutSats,
  };
}

/**
 * Pure browser-native CashScript `HashLockEscrow.refund(buyerSig)` transaction builder.
 * Uses BIP68 relative CSV (`sequenceNumber = refundTimeoutBlocks`) for unilateral buyer refunds.
 */
export function buildSignedRefundTxBrowser(params: {
  escrowParams: BrowserEscrowParams;
  escrowUtxo: BrowserUtxo;
  buyerPrivateKeyHex: string;
  refundAddress: string;
  feeSats?: number;
}): { rawTxHex: string; txid: string; refundSats: number } {
  const feeSats = params.feeSats ?? 450;
  const refundSats = params.escrowUtxo.satoshis - feeSats;
  if (refundSats < 546) {
    throw new Error(
      `Escrow UTXO (${params.escrowUtxo.satoshis} sats) is too small to cover refund fee (${feeSats} sats)`,
    );
  }

  const { lockingBytecode, redeemScript } = deriveHashLockEscrowAddress(params.escrowParams);
  const refundLockingBytecode = addressToLockingBytecode(params.refundAddress);

  const tx: Transaction = {
    version: 2,
    locktime: 0,
    inputs: [
      {
        outpointTransactionHash: hexToBin(params.escrowUtxo.txid),
        outpointIndex: params.escrowUtxo.vout,
        sequenceNumber: params.escrowParams.refundTimeoutBlocks,
        unlockingBytecode: new Uint8Array(),
      },
    ],
    outputs: [
      {
        lockingBytecode: refundLockingBytecode,
        valueSatoshis: BigInt(refundSats),
      },
    ],
  };

  const sigWithHashType = signEscrowInputSchnorr({
    tx,
    escrowLockingBytecode: lockingBytecode,
    redeemScript,
    inputSatoshis: BigInt(params.escrowUtxo.satoshis),
    privateKeyHex: params.buyerPrivateKeyHex,
  });

  // ABI selector 1 = refund(buyerSig): push sig, OP_1, push redeemScript
  tx.inputs[0].unlockingBytecode = concatBytes(
    encodeDataPush(sigWithHashType),
    new Uint8Array([0x51]), // OP_1 -> refund branch
    encodeDataPush(redeemScript),
  );

  const encoded = encodeTransaction(tx);
  return {
    rawTxHex: binToHex(encoded),
    txid: computeTxId(encoded),
    refundSats,
  };
}

/** Build an `OP_RETURN "HWK1" <creatorIdPrefix20B> <listingSha256_32B>` locking script. */
export function encodeAnchorOpReturnBrowser(
  creatorIdPrefixHex: string,
  listingSha256Hex: string,
): Uint8Array {
  const magic = new TextEncoder().encode('HWK1');
  const creatorPrefix = hexToBin(creatorIdPrefixHex);
  const listingHash = hexToBin(listingSha256Hex);
  if (creatorPrefix.length !== 20) {
    throw new Error(`creatorIdPrefixHex must be 20 bytes, got ${creatorPrefix.length}`);
  }
  if (listingHash.length !== 32) {
    throw new Error(`listingSha256Hex must be 32 bytes, got ${listingHash.length}`);
  }
  return concatBytes(
    new Uint8Array([0x6a]), // OP_RETURN
    encodeDataPush(magic),
    encodeDataPush(creatorPrefix),
    encodeDataPush(listingHash),
  );
}

/** Select enough UTXOs to cover `targetSats` + estimated tx fee (1.2 sat/byte). */
function selectUtxosForOutputs(
  utxos: BrowserUtxo[],
  outputsTotalSats: number,
  extraOutputCount: number,
  opReturnBytes = 0,
): { selected: BrowserUtxo[]; totalIn: number; feeSats: number; changeSats: number } {
  const sorted = [...utxos].sort((a, b) => b.satoshis - a.satoshis);
  const selected: BrowserUtxo[] = [];
  let totalIn = 0;

  for (const u of sorted) {
    selected.push(u);
    totalIn += u.satoshis;
    // Rough upper-bound size: 10 + 148*inputs + 34*(outputs + change) + opReturn
    const estBytes = 12 + selected.length * 148 + (extraOutputCount + 1) * 34 + opReturnBytes + 12;
    const feeSats = Math.max(300, Math.ceil(estBytes * 1.25));
    if (totalIn >= outputsTotalSats + feeSats) {
      const changeSats = totalIn - outputsTotalSats - feeSats;
      return { selected, totalIn, feeSats, changeSats };
    }
  }

  throw new Error(
    `Insufficient BCH balance in connected wallet (have ${totalIn} sats, need ~${outputsTotalSats + 600} sats including fee).`,
  );
}

/**
 * Build an unsigned WalletConnect / WizardConnect transaction object (`WcSignTransactionRequest`)
 * for funding a HashLockEscrow P2SH32 address from a connected BCH wallet.
 */
export function buildUnsignedFundWcTx(params: {
  walletAddress: string;
  walletUtxos: BrowserUtxo[];
  escrowAddress: string;
  amountSats: number;
  listingTitle: string;
}): BrowserWcTransactionObject {
  const walletLocking = addressToLockingBytecode(params.walletAddress);
  const escrowLocking = addressToLockingBytecode(params.escrowAddress);

  const { selected, changeSats } = selectUtxosForOutputs(
    params.walletUtxos,
    params.amountSats,
    1,
    0,
  );

  const inputs: Input[] = selected.map((u) => ({
    outpointTransactionHash: hexToBin(u.txid),
    outpointIndex: u.vout,
    sequenceNumber: 0xffffffff,
    unlockingBytecode: new Uint8Array(),
  }));

  const outputs: Output[] = [
    {
      lockingBytecode: escrowLocking,
      valueSatoshis: BigInt(params.amountSats),
    },
  ];
  if (changeSats >= 546) {
    outputs.push({
      lockingBytecode: walletLocking,
      valueSatoshis: BigInt(changeSats),
    });
  }

  const sourceOutputs: BrowserWcSourceOutput[] = selected.map((u, idx) => ({
    ...inputs[idx],
    lockingBytecode: u.address ? addressToLockingBytecode(u.address) : walletLocking,
    valueSatoshis: BigInt(u.satoshis),
  }));

  return {
    transaction: {
      version: 2,
      locktime: 0,
      inputs,
      outputs,
    },
    sourceOutputs,
    broadcast: true,
    userPrompt: `Fund Hashwick escrow for "${params.listingTitle}" (${(params.amountSats / 1e8).toFixed(6)} BCH)`,
  };
}

/**
 * Build an unsigned WalletConnect / WizardConnect transaction object (`WcSignTransactionRequest`)
 * for anchoring a new listing (`OP_RETURN "HWK1" ...`) + optional storefront submission fee.
 */
export function buildUnsignedAnchorWcTx(params: {
  walletAddress: string;
  walletUtxos: BrowserUtxo[];
  creatorIdPrefixHex: string;
  listingSha256Hex: string;
  listingTitle: string;
  storefrontFeeAddress?: string | null;
  storefrontFeeSats?: number;
}): BrowserWcTransactionObject {
  const walletLocking = addressToLockingBytecode(params.walletAddress);
  const opReturnLocking = encodeAnchorOpReturnBrowser(
    params.creatorIdPrefixHex,
    params.listingSha256Hex,
  );
  const feeSatsTarget =
    params.storefrontFeeAddress && (params.storefrontFeeSats ?? 0) > 0
      ? Number(params.storefrontFeeSats)
      : 0;

  const { selected, changeSats } = selectUtxosForOutputs(
    params.walletUtxos,
    feeSatsTarget,
    feeSatsTarget > 0 ? 1 : 0,
    opReturnLocking.length,
  );

  const inputs: Input[] = selected.map((u) => ({
    outpointTransactionHash: hexToBin(u.txid),
    outpointIndex: u.vout,
    sequenceNumber: 0xffffffff,
    unlockingBytecode: new Uint8Array(),
  }));

  const outputs: Output[] = [
    {
      lockingBytecode: opReturnLocking,
      valueSatoshis: 0n,
    },
  ];
  if (feeSatsTarget > 0 && params.storefrontFeeAddress) {
    outputs.push({
      lockingBytecode: addressToLockingBytecode(params.storefrontFeeAddress),
      valueSatoshis: BigInt(feeSatsTarget),
    });
  }
  if (changeSats >= 546) {
    outputs.push({
      lockingBytecode: walletLocking,
      valueSatoshis: BigInt(changeSats),
    });
  }

  const sourceOutputs: BrowserWcSourceOutput[] = selected.map((u, idx) => ({
    ...inputs[idx],
    lockingBytecode: u.address ? addressToLockingBytecode(u.address) : walletLocking,
    valueSatoshis: BigInt(u.satoshis),
  }));

  return {
    transaction: {
      version: 2,
      locktime: 0,
      inputs,
      outputs,
    },
    sourceOutputs,
    broadcast: true,
    userPrompt: `Anchor Hashwick listing "${params.listingTitle}" on Bitcoin Cash`,
  };
}
