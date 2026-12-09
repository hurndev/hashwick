import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1';
import {
  KASPA_DUST_THRESHOLD_SOMPI,
  SIG_HASH_ALL,
  SIG_HASH_ANYONECANPAY,
  SIG_HASH_NONE,
  SIG_HASH_SINGLE,
  SUBNETWORK_ID_NATIVE_HEX,
  KASPA_ANCHOR_PAYLOAD_LENGTH,
  buildKaspaAnchorTx,
  buildKaspaClaimTx,
  buildKaspaFundTx,
  buildKaspaHashLockRedeemScript,
  buildKaspaRefundTx,
  calcKaspaSchnorrSighash,
  computeKaspaTxId,
  decodeKaspaAddress,
  deriveKaspaEscrowAddress,
  encodeKaspaAddress,
  encodeKaspaUnsignedLE,
  extractPreimageFromKaspaSignatureScript,
  extractPreimageFromKaspaTx,
  generateKaspaKeypair,
  isValidKaspaAddress,
  kaspaAddressToScriptPublicKey,
  kaspaBytesToHex,
  kaspaHexToBytes,
  kaspaKeypairFromPrivateKey,
  kaspaP2shScriptPublicKey,
  kaspaPrivateKeyToXOnlyPublicKey,
  parseKaspaHashLockRedeemScript,
  pushScriptData,
  scriptPublicKeyToKaspaAddress,
  type KaspaTransaction,
  type KaspaUtxo,
} from './kaspa.js';
import { deriveSellerSeedMaterialFromPhrase } from './browser.js';
import {
  KaspaRestClient,
  KaspaRestError,
  kaspaTxToRestModel,
} from './kaspaRest.js';

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

const PREV_TX_ID = '880eb9819a31821d9d2399e2f35e2433b72637e393d71ecc9b8d0250f49153c3';
const SPK_1 = '208325613d2eeaf7176ac6c670b13c0043156c427438ed72d74b7800862ad884e8ac';
const SPK_2 = '20fcef4c106cf11135bbd70f02a726a92162d2fb8b22f0469126f800862ad884e8ac';
const SELLER_PHRASE_TEST_VECTOR = 'abandon '.repeat(23) + 'art';

function officialTx(payloadHex = ''): KaspaTransaction {
  return {
    version: 0,
    inputs: [
      { previousOutpoint: { transactionId: PREV_TX_ID, index: 0 }, signatureScript: '', sequence: 0, sigOpCount: 0 },
      { previousOutpoint: { transactionId: PREV_TX_ID, index: 1 }, signatureScript: '', sequence: 1, sigOpCount: 0 },
      { previousOutpoint: { transactionId: PREV_TX_ID, index: 2 }, signatureScript: '', sequence: 2, sigOpCount: 0 },
    ],
    outputs: [
      { amount: 300n, scriptPublicKey: { version: 0, scriptPublicKey: SPK_2 } },
      { amount: 300n, scriptPublicKey: { version: 0, scriptPublicKey: SPK_1 } },
    ],
    lockTime: 1615462089000n,
    subnetworkId: SUBNETWORK_ID_NATIVE_HEX,
    gas: 0n,
    payload: payloadHex,
  };
}

function officialUtxos(): KaspaUtxo[] {
  return [
    { outpoint: { transactionId: PREV_TX_ID, index: 0 }, utxoEntry: { amount: 100n, scriptPublicKey: SPK_1 } },
    { outpoint: { transactionId: PREV_TX_ID, index: 1 }, utxoEntry: { amount: 200n, scriptPublicKey: SPK_2 } },
    { outpoint: { transactionId: PREV_TX_ID, index: 2 }, utxoEntry: { amount: 300n, scriptPublicKey: SPK_2 } },
  ];
}

/** Test-local unsafe encoder, used to exercise decoder rejection paths. */
function encodeUnsafeAddress(prefix: string, rawBytes: Uint8Array): string {
  const charset = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const generators = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n];
  const convert8To5 = (bytes: Uint8Array) => {
    const words: number[] = [];
    let buffer = 0;
    let bits = 0;
    for (const byte of bytes) {
      buffer = (buffer << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        bits -= 5;
        words.push((buffer >> bits) & 0x1f);
        buffer &= (1 << bits) - 1;
      }
    }
    if (bits > 0) words.push((buffer << (5 - bits)) & 0x1f);
    return words;
  };
  const polymod = (values: number[]) => {
    let checksum = 1n;
    for (const value of values) {
      const top = checksum >> 35n;
      checksum = ((checksum & 0x07ffffffffn) << 5n) ^ BigInt(value);
      for (let i = 0; i < generators.length; i++) {
        if ((top >> BigInt(i)) & 1n) checksum ^= generators[i];
      }
    }
    return checksum ^ 1n;
  };
  const dataWords = convert8To5(rawBytes);
  const prefixWords = Array.from(new TextEncoder().encode(prefix), (byte) => byte & 0x1f);
  const checksum = polymod([...prefixWords, 0, ...dataWords, ...new Array(8).fill(0)]);
  const checksumBytes = new Uint8Array(8);
  new DataView(checksumBytes.buffer).setBigUint64(0, checksum, false);
  const words = [...dataWords, ...convert8To5(checksumBytes.subarray(3))];
  return `${prefix}:${words.map((word) => charset[word]).join('')}`;
}

function htlcFixture(network: 'testnet-10' | 'mainnet' = 'testnet-10') {
  const buyer = kaspaKeypairFromPrivateKey('11'.repeat(32), network);
  const seller = kaspaKeypairFromPrivateKey('22'.repeat(32), network);
  const preimage = new Uint8Array(32).fill(0x42);
  const preimageHex = kaspaBytesToHex(preimage);
  const hashLockHex = kaspaBytesToHex(createHash('sha256').update(preimage).digest());
  const params = {
    buyerPubkeyHex: buyer.publicKeyHex,
    sellerPubkeyHex: seller.publicKeyHex,
    hashLockHex,
    refundTimeoutDaaScores: 50,
    network,
  };
  const escrow = deriveKaspaEscrowAddress(params);
  return { buyer, seller, preimage, preimageHex, hashLockHex, params, escrow };
}

function escrowUtxo(escrowSpkHex: string, amount: bigint, blockDaaScore = 100n): KaspaUtxo {
  return {
    outpoint: { transactionId: 'ab'.repeat(32), index: 0 },
    utxoEntry: {
      amount,
      scriptPublicKey: { version: 0, scriptPublicKey: escrowSpkHex },
      blockDaaScore,
    },
  };
}

function p2pkUtxo(publicKeyHex: string, amount: bigint): KaspaUtxo {
  return {
    outpoint: { transactionId: 'cd'.repeat(32), index: 1 },
    utxoEntry: { amount, scriptPublicKey: `20${publicKeyHex}ac` },
  };
}

function firstPush(scriptHex: string): Uint8Array {
  const script = kaspaHexToBytes(scriptHex);
  const length = script[0];
  return script.slice(1, 1 + length);
}

// ---------------------------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------------------------

test('Kaspa address encoding matches official rusty-kaspa vectors', () => {
  assert.equal(
    encodeKaspaAddress('testnet-10', 0, new Uint8Array(32)),
    'kaspatest:qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqhqrxplya',
  );
  assert.equal(
    encodeKaspaAddress('mainnet', 0, new Uint8Array(32)),
    'kaspa:qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqkx9awp4e',
  );
  assert.equal(
    encodeKaspaAddress('testnet-10', 1, new Uint8Array(33)),
    'kaspatest:qyqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqhe837j2d',
  );
  assert.equal(
    encodeKaspaAddress(
      'mainnet',
      0,
      kaspaHexToBytes('5fff3c4da18f45adcdd499e44611e9fff148ba69db3c4ea2ddd955fc46a59522'),
    ),
    'kaspa:qp0l70zd5x85ttwd6jv7g3s3a8llzj96d8dncn4zmhv4tlzx5k2jyqh70xmfj',
  );
});

test('Kaspa address decode round-trips all supported versions', () => {
  for (const network of ['testnet-10', 'mainnet'] as const) {
    for (const [version, length] of [
      [0, 32],
      [1, 33],
      [8, 32],
    ] as const) {
      const payload = new Uint8Array(length);
      for (let i = 0; i < length; i++) payload[i] = (i * 7 + 3) & 0xff;
      const address = encodeKaspaAddress(network, version, payload);
      const decoded = decodeKaspaAddress(address);
      assert.equal(decoded.network, network);
      assert.equal(decoded.version, version);
      assert.deepEqual(decoded.payload, payload);
      assert.equal(isValidKaspaAddress(address), true);
      assert.equal(isValidKaspaAddress(address, network), true);
    }
  }
});

test('Kaspa address decoder rejects bad prefixes, checksums, versions, and lengths', () => {
  assert.throws(() => decodeKaspaAddress('kaspadev:qqqqqqqq'), /Invalid Kaspa address prefix/);
  assert.throws(() => decodeKaspaAddress('qqqqqqqqq'), /missing its network prefix/);
  assert.throws(
    () => decodeKaspaAddress('kaspatest:qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqhqrxplyq'),
    /checksum/,
  );
  assert.throws(
    () => decodeKaspaAddress(encodeUnsafeAddress('kaspatest', Uint8Array.of(2, ...new Uint8Array(32)))),
    /Invalid Kaspa address version/,
  );
  assert.throws(
    () => decodeKaspaAddress(encodeUnsafeAddress('kaspatest', Uint8Array.of(0, ...new Uint8Array(33)))),
    /expects a 32-byte payload/,
  );
  assert.equal(isValidKaspaAddress('not-an-address'), false);
  assert.equal(isValidKaspaAddress('kaspa:qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqkx9awp4e', 'testnet-10'), false);
});

test('Kaspa address ↔ script public key mapping covers PubKey, PubKeyECDSA, and ScriptHash', () => {
  const pubkey = kaspaPrivateKeyToXOnlyPublicKey('11'.repeat(32));
  const p2pkAddress = encodeKaspaAddress('testnet-10', 0, pubkey);
  const p2pk = kaspaAddressToScriptPublicKey(p2pkAddress);
  assert.equal(p2pk.version, 0);
  assert.equal(p2pk.scriptHex, `20${kaspaBytesToHex(pubkey)}ac`);
  assert.equal(p2pk.script.length, 34);
  assert.equal(scriptPublicKeyToKaspaAddress(p2pk.script, 'testnet-10'), p2pkAddress);

  const compressed = new Uint8Array(33);
  for (let i = 0; i < compressed.length; i++) compressed[i] = i + 1;
  const ecdsaAddress = encodeKaspaAddress('testnet-10', 1, compressed);
  const ecdsa = kaspaAddressToScriptPublicKey(ecdsaAddress);
  assert.equal(ecdsa.scriptHex, `21${kaspaBytesToHex(compressed)}ab`);
  assert.equal(scriptPublicKeyToKaspaAddress(ecdsa.scriptHex, 'testnet-10'), ecdsaAddress);

  const scriptHash = new Uint8Array(32).fill(0x5a);
  const p2shAddress = encodeKaspaAddress('testnet-10', 8, scriptHash);
  const p2sh = kaspaAddressToScriptPublicKey(p2shAddress);
  assert.equal(p2sh.scriptHex, `aa20${kaspaBytesToHex(scriptHash)}87`);
  assert.equal(scriptPublicKeyToKaspaAddress(p2sh.scriptHex, 'testnet-10'), p2shAddress);

  assert.equal(scriptPublicKeyToKaspaAddress('6a00', 'testnet-10'), null);
});

// ---------------------------------------------------------------------------------------------
// Keys & seller phrase derivation
// ---------------------------------------------------------------------------------------------

test('Kaspa key derivation uses 32-byte x-only BIP-340 Schnorr public keys', () => {
  const keypair = kaspaKeypairFromPrivateKey('11'.repeat(32), 'testnet-10');
  assert.equal(keypair.privateKeyHex, '11'.repeat(32));
  assert.equal(keypair.publicKeyHex, kaspaBytesToHex(schnorr.getPublicKey(kaspaHexToBytes('11'.repeat(32)))));
  assert.equal(keypair.publicKeyHex.length, 64);
  const decoded = decodeKaspaAddress(keypair.address);
  assert.equal(decoded.version, 0);
  assert.equal(decoded.network, 'testnet-10');
  assert.deepEqual(decoded.payload, kaspaHexToBytes(keypair.publicKeyHex));

  assert.throws(() => kaspaKeypairFromPrivateKey('00'.repeat(32)), /not a valid secp256k1 scalar/);
  assert.throws(() => kaspaKeypairFromPrivateKey('11'.repeat(31)), /32-byte private key/);

  const generated = generateKaspaKeypair('mainnet');
  assert.equal(generated.privateKeyHex.length, 64);
  assert.equal(generated.publicKeyHex.length, 64);
  assert.equal(generated.address.startsWith('kaspa:q'), true);
  assert.equal(decodeKaspaAddress(generated.address).network, 'mainnet');
});

test('seller phrase derivation adds Kaspa claim keys without changing existing fields', () => {
  const material = deriveSellerSeedMaterialFromPhrase(SELLER_PHRASE_TEST_VECTOR);

  // Existing fields are unchanged and still derivable from their original domains.
  assert.equal(
    material.escrowClaimPrivateKeyHex,
    createHash('sha256')
      .update('hashwick:seller-bch-claim:v1\n')
      .update(Buffer.from(material.sellerMasterSeedHex, 'hex'))
      .digest('hex'),
  );
  assert.equal(material.mldsaSeedHex, createHash('sha256').update('hashwick:seller-mldsa:v1\n').update(Buffer.from(material.sellerMasterSeedHex, 'hex')).digest('hex'));
  assert.equal(material.escrowClaimPublicKeyHex.length, 66);

  assert.match(material.kaspaClaimPrivateKeyHex, /^[0-9a-f]{64}$/);
  assert.match(material.kaspaClaimPublicKeyHex, /^[0-9a-f]{64}$/);
  assert.equal(material.kaspaClaimPrivateKeyHex.length, 64);
  assert.equal(
    material.kaspaClaimPublicKeyHex,
    kaspaBytesToHex(kaspaPrivateKeyToXOnlyPublicKey(material.kaspaClaimPrivateKeyHex)),
  );
  assert.notEqual(material.kaspaClaimPrivateKeyHex, material.escrowClaimPrivateKeyHex);
  assert.notEqual(material.kaspaClaimPrivateKeyHex, material.sellerMasterSeedHex);
});

// ---------------------------------------------------------------------------------------------
// Redeem script & P2SH
// ---------------------------------------------------------------------------------------------

test('pushScriptData and unsigned LE encoding match Kaspa script encoding', () => {
  assert.deepEqual([...pushScriptData(new Uint8Array(0))], [0x00]);
  assert.deepEqual([...pushScriptData(Uint8Array.of(0xaa))], [0x01, 0xaa]);
  assert.deepEqual([...pushScriptData(new Uint8Array(75).fill(1))].slice(0, 2), [75, 1]);
  const push76 = pushScriptData(new Uint8Array(76).fill(2));
  assert.equal(push76[0], 0x4c);
  assert.equal(push76[1], 76);
  const push256 = pushScriptData(new Uint8Array(256).fill(3));
  assert.deepEqual([...push256].slice(0, 3), [0x4d, 0x00, 0x01]);
  assert.throws(() => pushScriptData(new Uint8Array(70_000)), /too large/);

  assert.deepEqual([...encodeKaspaUnsignedLE(1)], [0x01]);
  assert.deepEqual([...encodeKaspaUnsignedLE(50)], [0x32]);
  assert.deepEqual([...encodeKaspaUnsignedLE(36000)], [0xa0, 0x8c]);
  assert.deepEqual([...encodeKaspaUnsignedLE(0x1234)], [0x34, 0x12]);
});

test('HashLockEscrow redeem script has the exact Kaspa HTLC byte layout', () => {
  const { params, hashLockHex } = htlcFixture();
  const script = buildKaspaHashLockRedeemScript(params);
  const expected = kaspaBytesToHex(
    Uint8Array.from([
      0x63,
      0x82,
      0x01,
      0x20,
      0x88,
      0xa8,
      0x20,
      ...kaspaHexToBytes(hashLockHex),
      0x88,
      0x20,
      ...kaspaHexToBytes(params.sellerPubkeyHex),
      0xac,
      0x67,
      0x01,
      0x32,
      0xb1,
      0x20,
      ...kaspaHexToBytes(params.buyerPubkeyHex),
      0xac,
      0x68,
    ]),
  );
  assert.equal(kaspaBytesToHex(script), expected);

  const parsed = parseKaspaHashLockRedeemScript(script);
  assert.deepEqual(parsed, {
    buyerPubkeyHex: params.buyerPubkeyHex,
    sellerPubkeyHex: params.sellerPubkeyHex,
    hashLockHex,
    refundTimeoutDaaScores: 50,
  });
  assert.equal(parseKaspaHashLockRedeemScript(kaspaBytesToHex(script).replace(/^63/, '64')), null);
});

test('redeem script timeout parser handles multi-byte little-endian values', () => {
  const { params } = htlcFixture();
  for (const timeout of [1, 50, 300, 36_000, 0xffffffff]) {
    const script = buildKaspaHashLockRedeemScript({
      ...params,
      refundTimeoutDaaScores: timeout,
    });
    assert.equal(parseKaspaHashLockRedeemScript(script)?.refundTimeoutDaaScores, timeout);
  }
  assert.throws(
    () => buildKaspaHashLockRedeemScript({ ...params, refundTimeoutDaaScores: 0 }),
    /between 1 and 2\^32-1/,
  );
  assert.throws(
    () => buildKaspaHashLockRedeemScript({ ...params, refundTimeoutDaaScores: 0x1_0000_0000 }),
    /between 1 and 2\^32-1/,
  );
});

test('P2SH escrow address is BLAKE2b-256(redeemScript) with address version 8', () => {
  const { params, escrow } = htlcFixture();
  const redeemScript = buildKaspaHashLockRedeemScript(params);
  assert.equal(escrow.scriptPublicKeyHex, kaspaBytesToHex(kaspaP2shScriptPublicKey(redeemScript)));

  const decoded = decodeKaspaAddress(escrow.escrowAddress);
  assert.equal(decoded.network, 'testnet-10');
  assert.equal(decoded.version, 8);
  const scriptHash = kaspaHexToBytes(escrow.scriptPublicKeyHex).slice(2, 34);
  assert.deepEqual(decoded.payload, scriptHash);
  assert.equal(
    scriptPublicKeyToKaspaAddress(escrow.scriptPublicKeyHex, 'testnet-10'),
    escrow.escrowAddress,
  );

  const mainnet = deriveKaspaEscrowAddress({ ...params, network: 'mainnet' });
  assert.equal(mainnet.redeemScriptHex, escrow.redeemScriptHex);
  assert.equal(mainnet.escrowAddress.startsWith('kaspa:p'), true);
  assert.equal(mainnet.escrowAddress, scriptPublicKeyToKaspaAddress(mainnet.scriptPublicKeyHex, 'mainnet'));
});

// ---------------------------------------------------------------------------------------------
// Consensus sighash & txid
// ---------------------------------------------------------------------------------------------

test('Kaspa v0 Schnorr sighash matches official rusty-kaspa vectors', () => {
  assert.equal(
    kaspaBytesToHex(calcKaspaSchnorrSighash(officialTx(), officialUtxos(), 0, SIG_HASH_ALL)),
    '03b7ac6927b2b67100734c3cc313ff8c2e8b3ce3e746d46dd660b706a916b1f5',
  );
  assert.equal(
    kaspaBytesToHex(
      calcKaspaSchnorrSighash(
        officialTx(kaspaBytesToHex(Uint8Array.of(6, 6, 6, 4, 2, 0, 1, 3, 3, 7))),
        officialUtxos(),
        0,
        SIG_HASH_ALL,
      ),
    ),
    '72ea6c2871e0f44499f1c2b556f265d9424bfea67cca9cb343b4b040ead65525',
  );
});

test('Kaspa v0 sighash modifiers match additional rusty-kaspa vectors', () => {
  assert.equal(
    kaspaBytesToHex(calcKaspaSchnorrSighash(officialTx(), officialUtxos(), 0, SIG_HASH_NONE)),
    '38ce4bc93cf9116d2e377b33ff8449c665b7b5e2f2e65303c543b9afdaa4bbba',
  );
  assert.equal(
    kaspaBytesToHex(calcKaspaSchnorrSighash(officialTx(), officialUtxos(), 0, SIG_HASH_SINGLE)),
    '44a0b407ff7b239d447743dd503f7ad23db5b2ee4d25279bd3dffaf6b474e005',
  );
  assert.equal(
    kaspaBytesToHex(
      calcKaspaSchnorrSighash(officialTx(), officialUtxos(), 0, SIG_HASH_ALL | SIG_HASH_ANYONECANPAY),
    ),
    '24821e466e53ff8e5fa93257cb17bb06131a48be4ef282e87f59d2bdc9afebc2',
  );
});

test('Kaspa v0 txid matches the official empty-transaction vector', () => {
  const tx: KaspaTransaction = {
    version: 0,
    inputs: [],
    outputs: [],
    lockTime: 0n,
    subnetworkId: SUBNETWORK_ID_NATIVE_HEX,
    gas: 0n,
    payload: '',
  };
  assert.equal(computeKaspaTxId(tx), '2c18d5e59ca8fc4c23d9560da3bf738a8f40935c11c162017fbf2c907b7e665c');
});

// ---------------------------------------------------------------------------------------------
// Transaction builders
// ---------------------------------------------------------------------------------------------

test('buildKaspaFundTx signs P2PK inputs and creates escrow + change outputs', () => {
  const { buyer, params, escrow } = htlcFixture();
  const utxo = p2pkUtxo(buyer.publicKeyHex, 10_000_000n);
  const amount = 1_000_000n;
  const fee = 100_000n;
  const built = buildKaspaFundTx({
    utxos: [utxo],
    privateKeyHex: buyer.privateKeyHex,
    escrowAddress: escrow.escrowAddress,
    amountSompi: amount,
    changeAddress: buyer.address,
    feeSompi: fee,
  });

  assert.equal(built.inputSompi, 10_000_000n);
  assert.equal(built.feeSompi, fee);
  assert.equal(built.changeSompi, 10_000_000n - amount - fee);
  assert.equal(built.transaction.outputs.length, 2);
  assert.equal(built.transaction.outputs[0].amount, amount);
  assert.equal(
    built.transaction.outputs[0].scriptPublicKey.scriptPublicKey,
    escrow.scriptPublicKeyHex,
  );
  assert.equal(built.txid, computeKaspaTxId(built.transaction));
  assert.equal(built.txid.length, 64);

  const input = built.transaction.inputs[0];
  assert.equal(input.sigOpCount, 1);
  assert.equal(input.sequence, 0);
  const signature = firstPush(input.signatureScript);
  assert.equal(signature.length, 65);
  assert.equal(signature[64], SIG_HASH_ALL);
  const sighash = calcKaspaSchnorrSighash(built.transaction, [utxo], 0, SIG_HASH_ALL);
  assert.equal(schnorr.verify(signature.slice(0, 64), sighash, kaspaHexToBytes(buyer.publicKeyHex)), true);

  // params/escrow are not mutated by signing.
  assert.equal(params.hashLockHex.length, 64);
});

test('buildKaspaFundTx absorbs dust change into the fee and rejects shortfalls', () => {
  const { buyer, escrow } = htlcFixture();
  const utxo = p2pkUtxo(buyer.publicKeyHex, 1_000_000n);
  const fee = 100_000n;
  const amount = 1_000_000n - fee - 50_000n; // 50k change is below the 100k dust threshold
  const built = buildKaspaFundTx({
    utxos: [utxo],
    privateKeyHex: buyer.privateKeyHex,
    escrowAddress: escrow.escrowAddress,
    amountSompi: amount,
    changeAddress: buyer.address,
    feeSompi: fee,
  });
  assert.equal(built.transaction.outputs.length, 1);
  assert.equal(built.changeSompi, 0n);
  assert.equal(built.feeSompi, 150_000n);
  assert.equal(built.outputSompi, amount);

  assert.throws(
    () =>
      buildKaspaFundTx({
        utxos: [utxo],
        privateKeyHex: buyer.privateKeyHex,
        escrowAddress: escrow.escrowAddress,
        amountSompi: 2_000_000n,
        changeAddress: buyer.address,
        feeSompi: fee,
      }),
    /cannot cover/,
  );
});

test('buildKaspaAnchorTx signs a payload-bound fee anchor with change', () => {
  const { buyer } = htlcFixture();
  const feeAddress = generateKaspaKeypair('testnet-10').address;
  const utxo = p2pkUtxo(buyer.publicKeyHex, 10_000_000n);
  const anchor = {
    creatorIdPrefixHex: '11'.repeat(20),
    listingSha256Hex: 'ab'.repeat(32),
  };
  const built = buildKaspaAnchorTx({
    utxos: [utxo],
    privateKeyHex: buyer.privateKeyHex,
    feeAddress,
    storefrontFeeSompi: 250_000n,
    anchor,
    changeAddress: buyer.address,
    feeSompi: 5_000n,
  });

  const expectedPayload =
    '48574b31' + '11'.repeat(20) + 'ab'.repeat(32);
  assert.equal(built.transaction.payload, expectedPayload);
  assert.equal(
    kaspaHexToBytes(built.transaction.payload ?? '').length,
    KASPA_ANCHOR_PAYLOAD_LENGTH,
  );

  assert.equal(built.transaction.outputs.length, 2);
  assert.equal(built.transaction.outputs[0].amount, 250_000n);
  assert.equal(
    built.transaction.outputs[0].scriptPublicKey.scriptPublicKey,
    kaspaAddressToScriptPublicKey(feeAddress).scriptHex,
  );
  assert.equal(built.transaction.outputs[1].amount, 9_745_000n);
  assert.equal(built.changeSompi, 9_745_000n);
  assert.equal(built.feeSompi, 5_000n);

  const signature = firstPush(built.transaction.inputs[0].signatureScript);
  const sighash = calcKaspaSchnorrSighash(
    built.transaction,
    [utxo],
    0,
    SIG_HASH_ALL,
  );
  assert.equal(
    schnorr.verify(
      signature.slice(0, 64),
      sighash,
      kaspaHexToBytes(buyer.publicKeyHex),
    ),
    true,
  );

  // The payload is committed by the signature: changing it without re-signing fails.
  const tampered: KaspaTransaction = {
    ...built.transaction,
    payload: '48574b31' + '11'.repeat(20) + 'cd'.repeat(32),
  };
  const tamperedHash = calcKaspaSchnorrSighash(tampered, [utxo], 0, SIG_HASH_ALL);
  assert.notDeepEqual(tamperedHash, sighash);
  assert.equal(
    schnorr.verify(
      signature.slice(0, 64),
      tamperedHash,
      kaspaHexToBytes(buyer.publicKeyHex),
    ),
    false,
  );
});

test('buildKaspaAnchorTx absorbs dust change and rejects shortfalls/mismatched keys', () => {
  const { buyer, seller } = htlcFixture();
  const feeAddress = generateKaspaKeypair('testnet-10').address;
  const anchor = {
    creatorIdPrefixHex: '22'.repeat(20),
    listingSha256Hex: 'ef'.repeat(32),
  };

  const dustUtxo = p2pkUtxo(buyer.publicKeyHex, 305_000n);
  const built = buildKaspaAnchorTx({
    utxos: [dustUtxo],
    privateKeyHex: buyer.privateKeyHex,
    feeAddress,
    storefrontFeeSompi: 250_000n,
    anchor,
    changeAddress: buyer.address,
    feeSompi: 5_000n,
  });
  assert.equal(built.transaction.outputs.length, 1);
  assert.equal(built.transaction.outputs[0].amount, 250_000n);
  assert.equal(built.changeSompi, 0n);
  assert.equal(built.feeSompi, 55_000n);

  assert.throws(
    () =>
      buildKaspaAnchorTx({
        utxos: [p2pkUtxo(buyer.publicKeyHex, 200_000n)],
        privateKeyHex: buyer.privateKeyHex,
        feeAddress,
        storefrontFeeSompi: 250_000n,
        anchor,
        feeSompi: 5_000n,
      }),
    /cannot cover/,
  );

  assert.throws(
    () =>
      buildKaspaAnchorTx({
        utxos: [p2pkUtxo(seller.publicKeyHex, 10_000_000n)],
        privateKeyHex: buyer.privateKeyHex,
        feeAddress,
        storefrontFeeSompi: 250_000n,
        anchor,
        feeSompi: 5_000n,
      }),
    /P2PK output for the signing key/,
  );
});

test('buildKaspaClaimTx uses the claim branch and reveals a matching preimage', () => {
  const { buyer, seller, preimageHex, hashLockHex, escrow } = htlcFixture();
  const utxo = escrowUtxo(escrow.scriptPublicKeyHex, 1_000_000n);
  const fee = 100_000n;
  const built = buildKaspaClaimTx({
    utxos: [utxo],
    sellerPrivateKeyHex: seller.privateKeyHex,
    preimageHex,
    redeemScriptHex: escrow.redeemScriptHex,
    hashLockHex,
    payoutAddress: buyer.address,
    feeSompi: fee,
  });

  assert.equal(built.transaction.outputs.length, 1);
  assert.equal(built.transaction.outputs[0].amount, 900_000n);
  assert.equal(built.txid, computeKaspaTxId(built.transaction));
  const input = built.transaction.inputs[0];
  assert.equal(input.sequence, 0);
  assert.equal(input.sigOpCount, 1);

  const script = kaspaHexToBytes(input.signatureScript);
  const signature = firstPush(input.signatureScript);
  assert.equal(signature.length, 65);
  const sighash = calcKaspaSchnorrSighash(built.transaction, [utxo], 0, SIG_HASH_ALL);
  assert.equal(schnorr.verify(signature.slice(0, 64), sighash, kaspaHexToBytes(seller.publicKeyHex)), true);

  // <sig> <preimage> OP_1 <redeemScript>
  assert.equal(script[66], 0x20);
  assert.deepEqual(script.slice(67, 99), kaspaHexToBytes(preimageHex));
  assert.equal(script[99], 0x51);
  assert.equal(script[100], 0x4c); // redeem script is > 75 bytes -> OP_PUSHDATA1
  assert.equal(script[101], kaspaHexToBytes(escrow.redeemScriptHex).length);

  const extracted = extractPreimageFromKaspaSignatureScript(input.signatureScript, hashLockHex);
  assert.ok(extracted);
  assert.equal(kaspaBytesToHex(extracted), preimageHex);
  assert.equal(
    kaspaBytesToHex(extractPreimageFromKaspaTx({ inputs: [{ signature_script: input.signatureScript }] }, hashLockHex)!),
    preimageHex,
  );
  assert.equal(
    kaspaBytesToHex(extractPreimageFromKaspaTx({ inputs: [{ signatureScript: input.signatureScript }] }, hashLockHex)!),
    preimageHex,
  );

  assert.throws(
    () =>
      buildKaspaClaimTx({
        utxos: [utxo],
        sellerPrivateKeyHex: seller.privateKeyHex,
        preimageHex: '00'.repeat(32),
        redeemScriptHex: escrow.redeemScriptHex,
        payoutAddress: buyer.address,
        feeSompi: fee,
      }),
    /does not match the redeem script hash lock/,
  );
  assert.throws(
    () =>
      buildKaspaClaimTx({
        utxos: [utxo],
        sellerPrivateKeyHex: buyer.privateKeyHex, // wrong signer
        preimageHex,
        redeemScriptHex: escrow.redeemScriptHex,
        payoutAddress: buyer.address,
        feeSompi: fee,
      }),
    /does not match the redeem script seller pubkey/,
  );
  assert.throws(
    () =>
      buildKaspaClaimTx({
        utxos: [p2pkUtxo(buyer.publicKeyHex, 1_000_000n)],
        sellerPrivateKeyHex: seller.privateKeyHex,
        preimageHex,
        redeemScriptHex: escrow.redeemScriptHex,
        payoutAddress: buyer.address,
        feeSompi: fee,
      }),
    /must pay the P2SH hash/,
  );
});

test('buildKaspaClaimTx supports sigOpCount = 2 for nodes requiring the conservative count', () => {
  const { buyer, seller, preimageHex, escrow } = htlcFixture();
  const utxo = escrowUtxo(escrow.scriptPublicKeyHex, 1_000_000n);
  const built = buildKaspaClaimTx({
    utxos: [utxo],
    sellerPrivateKeyHex: seller.privateKeyHex,
    preimageHex,
    redeemScriptHex: escrow.redeemScriptHex,
    payoutAddress: buyer.address,
    feeSompi: 100_000n,
    sigOpCount: 2,
  });
  assert.equal(built.transaction.inputs[0].sigOpCount, 2);
  const signature = firstPush(built.transaction.inputs[0].signatureScript);
  const sighash = calcKaspaSchnorrSighash(built.transaction, [utxo], 0, SIG_HASH_ALL);
  assert.equal(schnorr.verify(signature.slice(0, 64), sighash, kaspaHexToBytes(seller.publicKeyHex)), true);
});

test('buildKaspaRefundTx uses the relative DAA-score refund branch', () => {
  const { buyer, seller, params, escrow } = htlcFixture();
  const utxo = escrowUtxo(escrow.scriptPublicKeyHex, 1_000_000n, 555n);
  const built = buildKaspaRefundTx({
    utxos: [utxo],
    buyerPrivateKeyHex: buyer.privateKeyHex,
    redeemScriptHex: escrow.redeemScriptHex,
    refundAddress: buyer.address,
    refundTimeoutDaaScores: params.refundTimeoutDaaScores,
    feeSompi: 100_000n,
  });

  assert.equal(built.transaction.inputs[0].sequence, 50);
  assert.equal(built.transaction.inputs[0].sigOpCount, 1);
  assert.equal(built.transaction.outputs[0].amount, 900_000n);
  const script = kaspaHexToBytes(built.transaction.inputs[0].signatureScript);
  const signature = firstPush(built.transaction.inputs[0].signatureScript);
  assert.equal(signature.length, 65);
  assert.equal(script[66], 0x00); // OP_0 -> refund branch
  assert.equal(script[67], 0x4c);
  assert.equal(script[68], kaspaHexToBytes(escrow.redeemScriptHex).length);
  const sighash = calcKaspaSchnorrSighash(built.transaction, [utxo], 0, SIG_HASH_ALL);
  assert.equal(schnorr.verify(signature.slice(0, 64), sighash, kaspaHexToBytes(buyer.publicKeyHex)), true);

  assert.throws(
    () =>
      buildKaspaRefundTx({
        utxos: [utxo],
        buyerPrivateKeyHex: buyer.privateKeyHex,
        redeemScriptHex: escrow.redeemScriptHex,
        refundAddress: buyer.address,
        refundTimeoutDaaScores: 51,
        feeSompi: 100_000n,
      }),
    /does not match the redeem script/,
  );
  assert.throws(
    () =>
      buildKaspaRefundTx({
        utxos: [utxo],
        buyerPrivateKeyHex: seller.privateKeyHex,
        redeemScriptHex: escrow.redeemScriptHex,
        refundAddress: buyer.address,
        refundTimeoutDaaScores: params.refundTimeoutDaaScores,
        feeSompi: 100_000n,
      }),
    /does not match the redeem script buyer pubkey/,
  );
});

test('preimage extraction ignores non-matching and malformed scripts', () => {
  const hashLockHex = kaspaBytesToHex(createHash('sha256').update(new Uint8Array(32).fill(9)).digest());
  assert.equal(extractPreimageFromKaspaSignatureScript('', hashLockHex), null);
  assert.equal(extractPreimageFromKaspaSignatureScript('4cff00', hashLockHex), null);
  assert.equal(
    extractPreimageFromKaspaSignatureScript(`20${'00'.repeat(32)}`, hashLockHex),
    null,
  );
  assert.equal(extractPreimageFromKaspaTx({}, hashLockHex), null);
  assert.throws(() => extractPreimageFromKaspaSignatureScript('00', 'zz'), /hashLockHex/);
});

test('dust threshold constant matches the documented 100,000 sompi floor', () => {
  assert.equal(KASPA_DUST_THRESHOLD_SOMPI, 100_000n);
});

// ---------------------------------------------------------------------------------------------
// REST client
// ---------------------------------------------------------------------------------------------

function restTx(): KaspaTransaction {
  return {
    version: 0,
    inputs: [
      {
        previousOutpoint: { transactionId: 'ab'.repeat(32), index: 0 },
        signatureScript: '',
        sequence: 0n,
        sigOpCount: 1,
      },
    ],
    outputs: [
      {
        amount: 50_000_000n,
        scriptPublicKey: { version: 0, scriptPublicKey: `20${'11'.repeat(32)}ac` },
      },
    ],
    lockTime: 0n,
    subnetworkId: SUBNETWORK_ID_NATIVE_HEX,
    gas: 0n,
    payload: '',
  };
}

test('KaspaRestClient normalizes REST responses and serializes bigint transactions', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    const respond = (body: unknown, status = 200) =>
      ({
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Bad Request',
        text: async () => JSON.stringify(body),
      }) as Response;

    if (url.endsWith('/balance')) return respond({ balance: 123_456_789 });
    if (url.endsWith('/utxos')) {
      return respond([
        {
          address: 'kaspatest:qexample',
          outpoint: { transactionId: 'ab'.repeat(32), index: 1 },
          utxoEntry: {
            amount: '50000000',
            scriptPublicKey: { scriptPublicKey: `20${'11'.repeat(32)}ac` },
            blockDaaScore: '999',
          },
        },
      ]);
    }
    if (url.endsWith('/info/blockdag')) {
      return respond({ networkName: 'kaspa-testnet-10', virtualDaaScore: '777' });
    }
    if (url.endsWith('/transactions/mass')) {
      return respond({ mass: 2000, storage_mass: 1800, compute_mass: 1000 });
    }
    if (url.endsWith('/transactions')) return respond({ transactionId: 'cd'.repeat(32) });
    if (url.includes('/full-transactions')) return respond([]);
    if (url.includes('/blocks/')) {
      return respond({ header: { daaScore: '1234', blueScore: '55' } });
    }
    return respond({ detail: 'not found' }, 404);
  };

  const client = new KaspaRestClient({
    network: 'testnet-10',
    baseUrl: 'https://example.test',
    fetchImpl,
  });

  assert.equal(await client.getBalance('kaspatest:qexample'), 123_456_789n);
  const utxos = await client.getUtxos('kaspatest:qexample');
  assert.equal(utxos.length, 1);
  assert.equal(utxos[0].utxoEntry.amount, 50_000_000n);
  assert.equal(utxos[0].utxoEntry.blockDaaScore, 999n);
  assert.equal(utxos[0].outpoint.index, 1);
  assert.equal(typeof utxos[0].utxoEntry.scriptPublicKey, 'object');

  assert.equal(await client.getVirtualDaaScore(), 777n);
  assert.deepEqual(await client.getFullTransactionsForAddress('kaspatest:qexample', 5), []);
  assert.equal((await client.getBlock('ab'.repeat(32))).header.daaScore, '1234');

  const tx = restTx();
  assert.equal((await client.getTransactionMass(tx)).mass, 2000);
  const submitted = await client.submitTransaction({ transaction: tx });
  assert.equal(submitted.transactionId, 'cd'.repeat(32));

  const submitCall = calls.find(
    (call) => call.url.endsWith('/transactions') && call.init?.method === 'POST',
  );
  assert.ok(submitCall);
  const body = JSON.parse(String(submitCall.init?.body));
  assert.equal(body.allowOrphan, false);
  assert.equal(body.transaction.version, 0);
  assert.equal(body.transaction.inputs[0].sequence, 0);
  assert.equal(body.transaction.outputs[0].amount, 50_000_000);
  assert.equal(body.transaction.subnetworkId, SUBNETWORK_ID_NATIVE_HEX);
  assert.equal(body.transaction.payload, '');

  const massCall = calls.find((call) => call.url.endsWith('/transactions/mass'));
  assert.ok(massCall);
  const massBody = JSON.parse(String(massCall.init?.body));
  assert.equal(massBody.outputs[0].amount, 50_000_000);

  const model = kaspaTxToRestModel(tx) as {
    inputs: Array<{ sequence: number }>;
    outputs: Array<{ amount: number }>;
  };
  assert.equal(model.inputs[0].sequence, 0);
  assert.equal(model.outputs[0].amount, 50_000_000);
});

test('KaspaRestClient surfaces node errors with status and body', async () => {
  const fetchImpl: typeof fetch = async () =>
    ({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      text: async () =>
        JSON.stringify({
          error: 'Rejected transaction: one of the sequence locks conditions was not met',
        }),
    }) as Response;
  const client = new KaspaRestClient({ baseUrl: 'https://example.test', fetchImpl });

  await assert.rejects(
    () => client.submitTransaction({ transaction: restTx() }),
    (error: unknown) =>
      error instanceof KaspaRestError &&
      error.status === 400 &&
      /sequence locks/.test(error.message),
  );

  const okWithError: typeof fetch = async () =>
    ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({ error: 'node rejected it' }),
    }) as Response;
  const client2 = new KaspaRestClient({ baseUrl: 'https://example.test', fetchImpl: okWithError });
  await assert.rejects(
    () => client2.submitTransaction({ transaction: restTx() }),
    /node rejected it/,
  );
});

test('Kaspa kpub and ktub extended public keys validate and derive matching receive addresses', async () => {
  const {
    base58ToBin,
    binToBase58,
    deriveHdPrivateNodeFromSeed,
    deriveHdPublicNode,
    encodeHdPublicKey,
    hash256,
  } = await import('@bitauth/libauth');
  const { deriveKaspaPayoutAddressFromXpub, isValidHdXpub } = await import('./browser.js');

  const hdPriv = deriveHdPrivateNodeFromSeed(new Uint8Array(32).fill(0x42));
  const hdPub = deriveHdPublicNode(hdPriv);
  const encodedXpub = encodeHdPublicKey({ network: 'mainnet', node: hdPub });
  assert.ok(typeof encodedXpub !== 'string');
  const xpubBin = base58ToBin(encodedXpub.hdPublicKey);
  assert.ok(typeof xpubBin !== 'string' && xpubBin.length === 82);

  const makeKaspaExtKey = (version: Uint8Array): string => {
    const payload = new Uint8Array(78);
    payload.set(version, 0);
    payload.set(xpubBin.subarray(4, 78), 4);
    const full = new Uint8Array(82);
    full.set(payload, 0);
    full.set(hash256(payload).subarray(0, 4), 78);
    return binToBase58(full);
  };

  const kpub = makeKaspaExtKey(Uint8Array.of(0x03, 0x8f, 0x33, 0x2e));
  const ktub = makeKaspaExtKey(Uint8Array.of(0x03, 0x90, 0xa2, 0x41));
  assert.ok(kpub.startsWith('kpub'), `expected kpub prefix, got ${kpub.slice(0, 6)}`);
  assert.ok(ktub.startsWith('ktub'), `expected ktub prefix, got ${ktub.slice(0, 6)}`);

  assert.equal(isValidHdXpub(kpub), true);
  assert.equal(isValidHdXpub(ktub), true);
  assert.equal(isValidHdXpub(`${kpub.slice(0, -1)}1`), false);

  const fromXpubMain = deriveKaspaPayoutAddressFromXpub(encodedXpub.hdPublicKey, 0, 'mainnet');
  const fromKpubMain = deriveKaspaPayoutAddressFromXpub(kpub, 0, 'mainnet');
  const fromKtubTn10 = deriveKaspaPayoutAddressFromXpub(ktub, 0, 'testnet-10');
  const fromKpubIdx1 = deriveKaspaPayoutAddressFromXpub(kpub, 1, 'mainnet');

  assert.equal(fromKpubMain, fromXpubMain);
  assert.ok(fromKpubMain.startsWith('kaspa:q'));
  assert.ok(fromKtubTn10.startsWith('kaspatest:q'));
  assert.notEqual(fromKpubMain, fromKpubIdx1);
});

