import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockNetworkProvider } from 'cashscript';
import {
  binToHex,
  decodeBip39Mnemonic,
  deriveHdPathRelative,
  deriveHdPrivateNodeFromSeed,
  deriveHdPublicNode,
  deriveHdPublicNodeChild,
  encodeHdPublicKey,
  encodeTransaction,
  hexToBin,
} from '@bitauth/libauth';
import {
  HASH_LOCK_ESCROW_ARTIFACT,
  buildClaimEscrowTx,
  buildRefundEscrowTx,
  createHashLockEscrow,
  extractPreimageFromClaimTx,
} from './escrow.js';
import { parseAnchorTxHex } from './anchor.js';
import { derivePerOfferSellerKeypair } from './wallet.js';
import {
  HASH_LOCK_ESCROW_CONTRACT_NAME,
  HASH_LOCK_ESCROW_SOURCE,
  addressToPkhHex,
  buildSignedClaimTxBrowser,
  buildSignedRefundTxBrowser,
  buildUnsignedAnchorWcTx,
  buildUnsignedFundWcTx,
  deriveHashLockEscrowAddress,
  derivePayoutAddressFromXpub,
  derivePerOfferSellerKeypairBrowser,
  derivePubkeyHex,
  deriveSellerSeedMaterialFromPhrase,
  extractPreimageFromClaimTxBrowser,
  generateSellerRecoveryPhrase,
  hashUnsignedWcTransaction,
  isValidHdXpub,
  normalizeSellerRecoveryPhrase,
  pkhHexToCashAddress,
  pubkeyToCashAddress,
  pubkeyToPkhHex,
  selectEscrowClaimUtxos,
  validateSellerRecoveryPhrase,
  verifyAndDecodeUnsignedWcTx,
} from './browser.js';

test('browser escrow derivation matches CashScript P2SH32 address and claim/refund pass CashVM', async () => {
  const provider = new MockNetworkProvider();
  const buyerPrivHex = '11'.repeat(32);
  const sellerPrivHex = '22'.repeat(32);
  const buyerPubHex = derivePubkeyHex(buyerPrivHex);
  const sellerPubHex = derivePubkeyHex(sellerPrivHex);
  const buyerAddr = pubkeyToCashAddress(buyerPubHex, 'chipnet');
  const sellerAddr = pubkeyToCashAddress(sellerPubHex, 'chipnet');

  const preimage = new Uint8Array(32).fill(0x42);
  const preimageHex = binToHex(preimage);
  const hashLockHex = createHash('sha256').update(preimage).digest('hex');

  const escrowParams = {
    buyerPubkeyHex: buyerPubHex,
    sellerPubkeyHex: sellerPubHex,
    hashLockHex,
    refundTimeoutBlocks: 144,
    network: 'chipnet' as const,
  };

  // 1. Address + redeemScript parity with CashScript 0.14
  const csEscrow = createHashLockEscrow(provider, {
    buyerPubkey: buyerPubHex,
    sellerPubkey: sellerPubHex,
    hashLock: hashLockHex,
    refundTimeoutBlocks: 144,
  });
  const browserEscrow = deriveHashLockEscrowAddress(escrowParams);
  assert.equal(browserEscrow.escrowAddress, csEscrow.address);
  assert.equal(binToHex(browserEscrow.redeemScript), csEscrow.bytecode);

  // 2. Execute browser-signed claim() transaction on CashScript's real MockNetworkProvider VM
  // Use non-palindromic txid to strictly verify libauth outpoint byte-order encoding!
  const claimUtxo = {
    txid: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    vout: 0,
    satoshis: 12_000,
  };
  provider.addUtxo(csEscrow.address, {
    txid: claimUtxo.txid,
    vout: claimUtxo.vout,
    satoshis: BigInt(claimUtxo.satoshis),
  });
  const claimBuilt = buildSignedClaimTxBrowser({
    escrowParams,
    escrowUtxo: claimUtxo,
    sellerPrivateKeyHex: sellerPrivHex,
    preimageTHex: preimageHex,
    payoutAddress: sellerAddr,
  });
  const claimTxId = await provider.sendRawTransaction(claimBuilt.rawTxHex);
  assert.equal(claimTxId, claimBuilt.txid);

  // Verify preimage extraction from browser-signed claim tx (both Node and browser helpers)
  const extracted = extractPreimageFromClaimTx(claimBuilt.rawTxHex, hashLockHex);
  assert.ok(extracted, 'preimage must be extractable from browser claim tx');
  assert.equal(binToHex(extracted), preimageHex);
  assert.equal(
    extractPreimageFromClaimTxBrowser(claimBuilt.rawTxHex, hashLockHex),
    preimageHex,
  );

  // 3. Execute browser-signed refund() transaction on CashScript's real MockNetworkProvider VM
  const refundUtxo = { txid: 'bb'.repeat(32), vout: 1, satoshis: 12_000 };
  provider.addUtxo(csEscrow.address, {
    txid: refundUtxo.txid,
    vout: refundUtxo.vout,
    satoshis: BigInt(refundUtxo.satoshis),
  });
  const refundBuilt = buildSignedRefundTxBrowser({
    escrowParams,
    escrowUtxo: refundUtxo,
    buyerPrivateKeyHex: buyerPrivHex,
    refundAddress: buyerAddr,
  });
  const refundTxId = await provider.sendRawTransaction(refundBuilt.rawTxHex);
  assert.equal(refundTxId, refundBuilt.txid);

  // 4. Verify browser-built OP_RETURN anchor tx parses cleanly with indexer's parseAnchorTxHex
  const creatorPrefixHex = 'cc'.repeat(20);
  const listingShaHex = 'dd'.repeat(32);
  const wcAnchor = buildUnsignedAnchorWcTx({
    walletAddress: sellerAddr,
    walletUtxos: [{ txid: 'ee'.repeat(32), vout: 0, satoshis: 500_000 }],
    creatorIdPrefixHex: creatorPrefixHex,
    listingSha256Hex: listingShaHex,
    listingTitle: 'Browser Anchor Test',
    storefrontFeeAddress: buyerAddr,
    storefrontFeeSats: 250_000,
  });
  const rawAnchorHex = binToHex(encodeTransaction(wcAnchor.transaction));
  const parsed = parseAnchorTxHex(rawAnchorHex, 'chipnet');
  assert.equal(parsed.anchors.length, 1);
  assert.equal(parsed.anchors[0].creatorIdPrefixHex, creatorPrefixHex);
  assert.equal(parsed.anchors[0].listingSha256Hex, listingShaHex);
  assert.equal(
    parsed.payments.find((p) => p.address === buyerAddr)?.amountSats,
    250_000n,
  );
  // Sanity check outpoint byte order
  assert.equal(binToHex(hexToBin('ee'.repeat(32))), 'ee'.repeat(32));
});

test('per-offer seller keys and watch-only HD xpub payouts derive unique unlinkable addresses', () => {
  const rootSecretHex = '33'.repeat(32);
  const nodeKp1 = derivePerOfferSellerKeypair(rootSecretHex, 'offer-1', 'chipnet');
  const browserKp1 = derivePerOfferSellerKeypairBrowser(rootSecretHex, 'offer-1', 'chipnet');
  const browserKp2 = derivePerOfferSellerKeypairBrowser(rootSecretHex, 'offer-2', 'chipnet');

  assert.equal(browserKp1.privateKeyHex, nodeKp1.privateKeyHex);
  assert.equal(browserKp1.publicKeyHex, nodeKp1.publicKeyHex);
  assert.equal(browserKp1.p2pkhAddress, nodeKp1.p2pkhAddress);
  assert.notEqual(browserKp1.publicKeyHex, browserKp2.publicKeyHex);

  const privNode = deriveHdPrivateNodeFromSeed(new Uint8Array(32).fill(9));
  const pubNode = deriveHdPublicNode(privNode);
  const encoded = encodeHdPublicKey({ network: 'mainnet', node: pubNode });
  assert.ok(typeof encoded !== 'string');
  const xpub = encoded.hdPublicKey;

  assert.equal(isValidHdXpub(xpub), true);
  assert.equal(isValidHdXpub('bchtest:qq0000000000000000000000000000000000'), false);

  const addr0 = derivePayoutAddressFromXpub(xpub, 0, 'chipnet');
  const addr1 = derivePayoutAddressFromXpub(xpub, 1, 'chipnet');
  const addr0Mainnet = derivePayoutAddressFromXpub(xpub, 0, 'mainnet');

  assert.ok(addr0.startsWith('bchtest:'));
  assert.ok(addr1.startsWith('bchtest:'));
  assert.ok(addr0Mainnet.startsWith('bitcoincash:'));
  assert.notEqual(addr0, addr1);
});

test('payout derivation accepts both account-level and chain-level (WizardConnect receive) xpubs', () => {
  const root = deriveHdPrivateNodeFromSeed(new Uint8Array(32).fill(7), { throwErrors: true });
  assert.ok(typeof root !== 'string');
  const accountPrivate = deriveHdPathRelative(root, "44'/145'/0'");
  assert.ok(typeof accountPrivate !== 'string');
  const accountPublic = deriveHdPublicNode(accountPrivate);
  assert.ok(typeof accountPublic !== 'string');

  const chainPublic = deriveHdPublicNodeChild(accountPublic, 0);
  assert.ok(typeof chainPublic !== 'string');

  const accountEncoded = encodeHdPublicKey({ network: 'mainnet', node: accountPublic });
  assert.ok(typeof accountEncoded !== 'string');
  const chainEncoded = encodeHdPublicKey({ network: 'mainnet', node: chainPublic });
  assert.ok(typeof chainEncoded !== 'string');

  // A depth-3 account xpub derives 0/index; a depth-4 receive-chain xpub derives index directly.
  // Both must yield the same address the wallet controls.
  for (const index of [0, 1, 7, 250]) {
    assert.equal(
      derivePayoutAddressFromXpub(chainEncoded.hdPublicKey, index, 'chipnet'),
      derivePayoutAddressFromXpub(accountEncoded.hdPublicKey, index, 'chipnet'),
    );
  }
});

test('HashLockEscrow: enforces trustless surplus refund, supports multi-UTXO top-ups, and blocks underpaid claims on CashVM', async () => {
  const provider = new MockNetworkProvider();
  const buyerPrivHex = '22'.repeat(32);
  const sellerPrivHex = '33'.repeat(32);
  const buyerPubHex = derivePubkeyHex(buyerPrivHex);
  const sellerPubHex = derivePubkeyHex(sellerPrivHex);
  const buyerChangeAddr = pubkeyToCashAddress(buyerPubHex, 'chipnet');
  const buyerChangePkhHex = addressToPkhHex(buyerChangeAddr)!;
  assert.equal(buyerChangePkhHex, pubkeyToPkhHex(buyerPubHex));
  assert.equal(pkhHexToCashAddress(buyerChangePkhHex, 'chipnet'), buyerChangeAddr);

  const preimageHex = 'ab'.repeat(32);
  const hashLockHex = createHash('sha256').update(hexToBin(preimageHex)).digest('hex');
  const priceSats = 10_000;
  const refundTimeoutBlocks = 2;

  const v2Params = {
    buyerPubkeyHex: buyerPubHex,
    sellerPubkeyHex: sellerPubHex,
    hashLockHex,
    refundTimeoutBlocks,
    priceSats,
    buyerChangePkhHex,
    network: 'chipnet' as const,
  };

  // 1. Browser P2SH32 address must match CashScript HashLockEscrow byte-for-byte!
  const csEscrow = createHashLockEscrow(provider, {
    buyerPubkey: buyerPubHex,
    sellerPubkey: sellerPubHex,
    hashLock: hashLockHex,
    refundTimeoutBlocks,
    priceSats,
    buyerChangePkh: buyerChangePkhHex,
  });
  const browserEscrow = deriveHashLockEscrowAddress(v2Params);
  assert.equal(browserEscrow.escrowAddress, csEscrow.address);

  const sellerAddr = pubkeyToCashAddress(sellerPubHex, 'chipnet');

  // 2. Single-UTXO overpayment (25,000 sats for 10,000 sat offer):
  //    Seller claim MUST return 15,000 sat surplus to buyerChangeAddr!
  const overpaidUtxo = { txid: '11'.repeat(32), vout: 0, satoshis: 25_000 };
  provider.addUtxo(csEscrow.address, {
    txid: overpaidUtxo.txid,
    vout: overpaidUtxo.vout,
    satoshis: BigInt(overpaidUtxo.satoshis),
  });
  const overpaidClaim = buildSignedClaimTxBrowser({
    escrowParams: v2Params,
    escrowUtxo: overpaidUtxo,
    sellerPrivateKeyHex: sellerPrivHex,
    preimageTHex: preimageHex,
    payoutAddress: sellerAddr,
  });
  assert.equal(overpaidClaim.buyerChangeSats, 15_000);
  assert.equal(overpaidClaim.buyerChangeAddress, buyerChangeAddr);
  const overpaidTxId = await provider.sendRawTransaction(overpaidClaim.rawTxHex);
  assert.equal(overpaidTxId, overpaidClaim.txid);
  const buyerChangeUtxos = await provider.getUtxos(buyerChangeAddr);
  assert.equal(buyerChangeUtxos.some((u) => u.satoshis === 15_000n), true);

  // 3. SECURITY CHECK: Malicious seller tries to pocket the overpayment (omitting change output) -> CashVM REJECTS!
  const stolenUtxo = { txid: '22'.repeat(32), vout: 0, satoshis: 25_000 };
  provider.addUtxo(csEscrow.address, {
    txid: stolenUtxo.txid,
    vout: stolenUtxo.vout,
    satoshis: BigInt(stolenUtxo.satoshis),
  });
  const escrowLockHex = binToHex(browserEscrow.lockingBytecode);
  // Deliberately build a 1-output claim using CashScript TransactionBuilder (no change output)
  const evilTx = buildClaimEscrowTx({
    provider,
    escrow: csEscrow,
    escrowUtxo: { txid: stolenUtxo.txid, vout: 0, satoshis: 25_000n, lockingBytecode: escrowLockHex },
    sellerPrivateKey: sellerPrivHex,
    preimage: preimageHex,
    payoutAddress: sellerAddr,
    // Omit priceSats/buyerChangePkh to simulate a malicious seller skipping output[1]
  });
  await assert.rejects(() => evilTx.send());

  // 4. Multi-UTXO top-up (6,000 + 6,000 = 12,000 sats for 10,000 sat offer):
  //    Claiming 6,000 alone MUST FAIL CashVM; claiming both together returns 2,000 sat surplus and PASSES!
  const part1 = { txid: '33'.repeat(32), vout: 0, satoshis: 6_000 };
  const part2 = { txid: '44'.repeat(32), vout: 0, satoshis: 6_000 };
  provider.addUtxo(csEscrow.address, { txid: part1.txid, vout: 0, satoshis: 6_000n });
  provider.addUtxo(csEscrow.address, { txid: part2.txid, vout: 0, satoshis: 6_000n });

  const aloneTx = buildClaimEscrowTx({
    provider,
    escrow: csEscrow,
    escrowUtxo: { txid: part1.txid, vout: 0, satoshis: 6_000n, lockingBytecode: escrowLockHex },
    sellerPrivateKey: sellerPrivHex,
    preimage: preimageHex,
    payoutAddress: sellerAddr,
  });
  await assert.rejects(() => aloneTx.send());

  const selected = selectEscrowClaimUtxos([part1, part2], priceSats);
  assert.equal(selected?.length, 2);
  const topUpClaim = buildSignedClaimTxBrowser({
    escrowParams: v2Params,
    escrowUtxos: selected!,
    sellerPrivateKeyHex: sellerPrivHex,
    preimageTHex: preimageHex,
    payoutAddress: sellerAddr,
  });
  assert.equal(topUpClaim.buyerChangeSats, 2_000);
  const topUpTxId = await provider.sendRawTransaction(topUpClaim.rawTxHex);
  assert.equal(topUpTxId, topUpClaim.txid);

  // 5. Multi-UTXO refund: buyer sweeps 2 partial UTXOs in one refund transaction!
  const ref1 = { txid: '55'.repeat(32), vout: 0, satoshis: 4_000 };
  const ref2 = { txid: '66'.repeat(32), vout: 0, satoshis: 3_000 };
  provider.addUtxo(csEscrow.address, { txid: ref1.txid, vout: 0, satoshis: 4_000n });
  provider.addUtxo(csEscrow.address, { txid: ref2.txid, vout: 0, satoshis: 3_000n });
  const multiRefund = buildSignedRefundTxBrowser({
    escrowParams: v2Params,
    escrowUtxos: [ref1, ref2],
    buyerPrivateKeyHex: buyerPrivHex,
    refundAddress: buyerChangeAddr,
  });
  assert.ok(multiRefund.refundSats > 5_500);
  const refundTxId = await provider.sendRawTransaction(multiRefund.rawTxHex);
  assert.equal(refundTxId, multiRefund.txid);

  // 6. CashScript node-side buildClaimEscrowTx + buildRefundEscrowTx also pass CashVM for v2!
  const nodeOverpaid = { txid: '77'.repeat(32), vout: 0, satoshis: 18_000n, lockingBytecode: escrowLockHex };
  provider.addUtxo(csEscrow.address, { txid: nodeOverpaid.txid, vout: 0, satoshis: 18_000n });
  const nodeClaim = await buildClaimEscrowTx({
    provider,
    escrow: csEscrow,
    escrowUtxo: nodeOverpaid,
    sellerPrivateKey: sellerPrivHex,
    preimage: preimageHex,
    payoutAddress: sellerAddr,
    priceSats,
    buyerChangePkh: buyerChangePkhHex,
  }).send();
  assert.ok(nodeClaim.txid.length === 64);

  const nodeRef = { txid: '88'.repeat(32), vout: 0, satoshis: 4_000n, lockingBytecode: escrowLockHex };
  provider.addUtxo(csEscrow.address, { txid: nodeRef.txid, vout: 0, satoshis: 4_000n });
  const nodeRefund = await buildRefundEscrowTx({
    provider,
    escrow: csEscrow,
    escrowUtxo: nodeRef,
    buyerPrivateKey: buyerPrivHex,
    refundAddress: buyerChangeAddr,
    refundTimeoutBlocks,
  }).send();
  assert.ok(nodeRefund.txid.length === 64);
});

test('verifyAndDecodeUnsignedWcTx proves displayed contract source and outputs match exact unsigned tx bytes', () => {
  // 1. Contract source embedded in compiled artifact matches contracts/HashLockEscrow.cash byte-for-byte
  const here = dirname(fileURLToPath(import.meta.url));
  const diskSource = readFileSync(resolve(here, '../contracts/HashLockEscrow.cash'), 'utf8');
  assert.equal(HASH_LOCK_ESCROW_CONTRACT_NAME, 'HashLockEscrow');
  assert.equal(HASH_LOCK_ESCROW_ARTIFACT.contractName, 'HashLockEscrow');
  assert.equal(HASH_LOCK_ESCROW_ARTIFACT.source, diskSource);
  assert.equal(HASH_LOCK_ESCROW_SOURCE, diskSource);

  // 2. Escrow funding tx verification
  const buyerPubHex = derivePubkeyHex('11'.repeat(32));
  const sellerPubHex = derivePubkeyHex('22'.repeat(32));
  const walletAddr = pubkeyToCashAddress(buyerPubHex, 'chipnet');
  const buyerChangePkhHex = addressToPkhHex(walletAddr);
  assert.ok(buyerChangePkhHex, 'expected valid P2PKH change address');
  const hashLockHex = createHash('sha256').update(new Uint8Array(32).fill(0x99)).digest('hex');
  const escrowParams = {
    buyerPubkeyHex: buyerPubHex,
    sellerPubkeyHex: sellerPubHex,
    hashLockHex,
    refundTimeoutBlocks: 2,
    priceSats: 25_000,
    buyerChangePkhHex,
    network: 'chipnet' as const,
  };
  const derived = deriveHashLockEscrowAddress(escrowParams);
  const wcFund = buildUnsignedFundWcTx({
    walletAddress: walletAddr,
    walletUtxos: [{ txid: 'ab'.repeat(32), vout: 1, satoshis: 100_000 }],
    escrowAddress: derived.escrowAddress,
    amountSats: 25_000,
    listingTitle: 'Proof Test Listing',
  });

  const verifiedFund = verifyAndDecodeUnsignedWcTx(wcFund, {
    network: 'chipnet',
    escrowParams,
  });
  assert.equal(verifiedFund.unsignedTxHash, hashUnsignedWcTransaction(wcFund));
  assert.equal(verifiedFund.outputs[0].address, derived.escrowAddress);
  assert.equal(verifiedFund.outputs[0].satoshis, 25_000);
  assert.equal(verifiedFund.outputs[1].address, walletAddr);
  assert.equal(verifiedFund.feeSats, verifiedFund.totalInputSats - verifiedFund.totalOutputSats);
  assert.equal(verifiedFund.verifiedContract?.contractName, 'HashLockEscrow');
  assert.equal(verifiedFund.verifiedContract?.source, diskSource);
  assert.equal(verifiedFund.verifiedContract?.outputIndex, 0);

  // Tampering with contract params (e.g. wrong priceSats) MUST fail verification!
  assert.throws(
    () =>
      verifyAndDecodeUnsignedWcTx(wcFund, {
        network: 'chipnet',
        escrowParams: { ...escrowParams, priceSats: 25_001 },
      }),
    /does not match compiled HashLockEscrow/,
  );

  // 3. Listing anchor OP_RETURN tx verification
  const creatorIdPrefixHex = 'cc'.repeat(20);
  const listingSha256Hex = 'dd'.repeat(32);
  const feeAddr = pubkeyToCashAddress(sellerPubHex, 'chipnet');
  const wcAnchor = buildUnsignedAnchorWcTx({
    walletAddress: walletAddr,
    walletUtxos: [{ txid: 'ef'.repeat(32), vout: 0, satoshis: 500_000 }],
    creatorIdPrefixHex,
    listingSha256Hex,
    listingTitle: 'Anchor Proof Test',
    storefrontFeeAddress: feeAddr,
    storefrontFeeSats: 10_000,
  });
  const verifiedAnchor = verifyAndDecodeUnsignedWcTx(wcAnchor, {
    network: 'chipnet',
    expectedAnchor: { creatorIdPrefixHex, listingSha256Hex },
  });
  assert.equal(verifiedAnchor.unsignedTxHash, hashUnsignedWcTransaction(wcAnchor));
  assert.equal(verifiedAnchor.outputs[0].opReturn?.anchor?.magic, 'HWK1');
  assert.equal(verifiedAnchor.outputs[0].opReturn?.anchor?.creatorIdPrefixHex, creatorIdPrefixHex);
  assert.equal(verifiedAnchor.outputs[0].opReturn?.anchor?.listingSha256Hex, listingSha256Hex);
  assert.equal(verifiedAnchor.outputs[1].address, feeAddr);
  assert.equal(verifiedAnchor.outputs[1].satoshis, 10_000);
  assert.equal(verifiedAnchor.outputs[2].address, walletAddr);

  // Tampering with expected listing hash MUST fail verification!
  assert.throws(
    () =>
      verifyAndDecodeUnsignedWcTx(wcAnchor, {
        network: 'chipnet',
        expectedAnchor: { creatorIdPrefixHex, listingSha256Hex: 'ee'.repeat(32) },
      }),
    /OP_RETURN anchor output does not match/,
  );
});

const SELLER_PHRASE_TEST_VECTOR = 'abandon '.repeat(23) + 'art';

test('seller recovery phrase generation produces valid 24-word BIP39 phrases', () => {
  const phrase1 = generateSellerRecoveryPhrase();
  const phrase2 = generateSellerRecoveryPhrase();
  assert.notEqual(phrase1, phrase2, 'fresh phrases must use fresh entropy');
  for (const phrase of [phrase1, phrase2]) {
    assert.equal(phrase.trim().split(/\s+/).length, 24);
    const decoded = decodeBip39Mnemonic(phrase);
    assert.ok(!(typeof decoded === 'string'), `invalid generated phrase: ${phrase}`);
    assert.equal(decoded.length, 32);
    const validation = validateSellerRecoveryPhrase(phrase);
    assert.equal(validation.valid, true);
  }
});

test('deriveSellerSeedMaterialFromPhrase is deterministic, normalized, and domain-separated', () => {
  const materialA = deriveSellerSeedMaterialFromPhrase(SELLER_PHRASE_TEST_VECTOR);
  const materialB = deriveSellerSeedMaterialFromPhrase(SELLER_PHRASE_TEST_VECTOR);
  assert.deepEqual(materialA, materialB);

  // Extra whitespace and uppercase normalize to the same material.
  const messy = `  ${SELLER_PHRASE_TEST_VECTOR.toUpperCase().replace(/ /g, '\n\t ')}  `;
  const normalized = normalizeSellerRecoveryPhrase(messy);
  assert.equal(normalized, SELLER_PHRASE_TEST_VECTOR);
  const materialMessy = deriveSellerSeedMaterialFromPhrase(messy);
  assert.deepEqual(materialMessy, materialA);
  assert.equal(materialA.normalizedPhrase, SELLER_PHRASE_TEST_VECTOR);

  // Shape checks: 32-byte hashes are 64 hex chars, ML-KEM seed is d||z = 128 hex chars,
  // and the escrow claim public key is a 33-byte compressed secp256k1 key.
  assert.match(materialA.sellerMasterSeedHex, /^[0-9a-f]{64}$/);
  assert.match(materialA.mldsaSeedHex, /^[0-9a-f]{64}$/);
  assert.match(materialA.mlkemSeedHex, /^[0-9a-f]{128}$/);
  assert.match(materialA.escrowClaimPrivateKeyHex, /^[0-9a-f]{64}$/);
  assert.match(materialA.escrowClaimPublicKeyHex, /^0[23][0-9a-f]{64}$/);
  assert.equal(materialA.escrowClaimPublicKeyHex.length, 66);
  assert.equal(
    materialA.escrowClaimPublicKeyHex,
    derivePubkeyHex(materialA.escrowClaimPrivateKeyHex),
  );
  assert.notEqual(materialA.sellerMasterSeedHex, materialA.mldsaSeedHex);
  assert.equal(materialA.mlkemSeedHex.length, 128);
});

test('validateSellerRecoveryPhrase rejects bad checksums and unknown words', () => {
  const badChecksum = 'abandon '.repeat(24).trim();
  const checksumResult = validateSellerRecoveryPhrase(badChecksum);
  assert.equal(checksumResult.valid, false);
  if (!checksumResult.valid) {
    assert.match(checksumResult.error, /Invalid recovery phrase/);
  }

  const unknownWord = `${'abandon '.repeat(23)}notaword`;
  const unknownResult = validateSellerRecoveryPhrase(unknownWord);
  assert.equal(unknownResult.valid, false);
  if (!unknownResult.valid) {
    assert.match(unknownResult.error, /Invalid recovery phrase/);
  }

  assert.equal(validateSellerRecoveryPhrase('').valid, false);
  assert.throws(
    () => deriveSellerSeedMaterialFromPhrase(badChecksum),
    /Invalid recovery phrase/,
  );
});
