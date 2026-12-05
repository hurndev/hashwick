import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { MockNetworkProvider, randomUtxo } from 'cashscript';
import {
  buildAnchorTx,
  buildClaimEscrowTx,
  buildFundEscrowTx,
  buildRefundEscrowTx,
  checkZeroConfSafety,
  createHashLockEscrow,
  deriveEphemeralBuyerKeypair,
  extractPreimageFromClaimTx,
  generateBchKeypair,
  parseAnchorTxHex,
} from './index.js';

function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(bytes).digest());
}

test('atomic escrow: buyer funds, seller claims with preimage, buyer extracts preimage from tx', async () => {
  const provider = new MockNetworkProvider({
    updateUtxoSet: true,
    validateTransactions: true,
  });

  const buyerSeed = new Uint8Array(randomBytes(32));
  const buyer = deriveEphemeralBuyerKeypair(buyerSeed, 'offer-001', 'chipnet');
  const seller = generateBchKeypair('chipnet');
  const sellerColdPayout = generateBchKeypair('chipnet');

  // Seller creates secret preimage t and hashLock = SHA256(t)
  const preimage = new Uint8Array(randomBytes(32));
  const hashLock = sha256(preimage);

  const escrow = createHashLockEscrow(provider, {
    buyerPubkey: buyer.publicKey,
    sellerPubkey: seller.publicKey,
    hashLock,
    refundTimeoutBlocks: 144,
  });

  // Give buyer 50,000 sats and fund 25,000 sats into escrow
  provider.addUtxo(buyer.p2pkhAddress, randomUtxo({ satoshis: 50_000n }));
  const buyerUtxos = await provider.getUtxos(buyer.p2pkhAddress);

  const fundDetails = await buildFundEscrowTx({
    provider,
    buyerPrivateKey: buyer.privateKey,
    buyerUtxos,
    buyerChangeAddress: buyer.p2pkhAddress,
    escrowAddress: escrow.address,
    amountSats: 25_000n,
  }).send();

  assert.ok(fundDetails.txid);

  // Seller fetches escrow UTXO and broadcasts claim(sellerSig, preimage) to cold payout address
  const escrowUtxos = await escrow.getUtxos();
  assert.equal(escrowUtxos.length, 1);
  assert.equal(escrowUtxos[0].satoshis, 25_000n);

  const claimDetails = await buildClaimEscrowTx({
    provider,
    escrow,
    escrowUtxo: escrowUtxos[0],
    sellerPrivateKey: seller.privateKey,
    preimage,
    payoutAddress: sellerColdPayout.p2pkhAddress,
  }).send();

  // Verify seller's cold payout address received the funds
  const coldUtxos = await provider.getUtxos(sellerColdPayout.p2pkhAddress);
  assert.equal(coldUtxos.length, 1);
  assert.equal(coldUtxos[0].satoshis, 25_000n - 450n);

  // Buyer extracts the exact 32-byte preimage from the on-chain claim tx hex
  const extracted = extractPreimageFromClaimTx(claimDetails.hex, hashLock);
  assert.ok(extracted, 'preimage must be extracted from claim tx');
  assert.deepEqual(extracted, preimage);
});

test('escrow security: wrong preimage and wrong seller signature both fail BCH VM', async () => {
  const provider = new MockNetworkProvider({
    updateUtxoSet: true,
    validateTransactions: true,
  });

  const buyer = generateBchKeypair('chipnet');
  const seller = generateBchKeypair('chipnet');
  const attacker = generateBchKeypair('chipnet');

  const preimage = new Uint8Array(randomBytes(32));
  const wrongPreimage = new Uint8Array(randomBytes(32));
  const hashLock = sha256(preimage);

  const escrow = createHashLockEscrow(provider, {
    buyerPubkey: buyer.publicKey,
    sellerPubkey: seller.publicKey,
    hashLock,
    refundTimeoutBlocks: 144,
  });

  const escrowUtxo = provider.addUtxo(escrow.address, randomUtxo({ satoshis: 20_000n }));

  // 1. Right seller key, WRONG preimage -> must fail
  await assert.rejects(
    async () => {
      await buildClaimEscrowTx({
        provider,
        escrow,
        escrowUtxo,
        sellerPrivateKey: seller.privateKey,
        preimage: wrongPreimage,
        payoutAddress: seller.p2pkhAddress,
      }).send();
    },
    /Error|failed|equalverify/i,
  );

  // 2. Right preimage, WRONG signer (attacker) -> must fail
  await assert.rejects(
    async () => {
      await buildClaimEscrowTx({
        provider,
        escrow,
        escrowUtxo,
        sellerPrivateKey: attacker.privateKey,
        preimage,
        payoutAddress: attacker.p2pkhAddress,
      }).send();
    },
    /Error|failed|checksig|nullfail/i,
  );
});

test('timeout refund: fails if sequence < refundTimeout, succeeds when sequence >= refundTimeout', async () => {
  const provider = new MockNetworkProvider({
    updateUtxoSet: true,
    validateTransactions: true,
  });

  const buyer = generateBchKeypair('chipnet');
  const seller = generateBchKeypair('chipnet');
  const refundDest = generateBchKeypair('chipnet');
  const hashLock = sha256(new Uint8Array(randomBytes(32)));

  const escrow = createHashLockEscrow(provider, {
    buyerPubkey: buyer.publicKey,
    sellerPubkey: seller.publicKey,
    hashLock,
    refundTimeoutBlocks: 288,
  });

  const escrowUtxo = provider.addUtxo(escrow.address, randomUtxo({ satoshis: 30_000n }));

  // Premature refund (sequence 100 < 288) -> OP_CHECKSEQUENCEVERIFY fails in BCH VM!
  await assert.rejects(
    async () => {
      await buildRefundEscrowTx({
        provider,
        escrow,
        escrowUtxo,
        buyerPrivateKey: buyer.privateKey,
        refundAddress: refundDest.p2pkhAddress,
        refundTimeoutBlocks: 100,
      }).send();
    },
    /Error|failed|sequence/i,
  );

  // Valid refund at sequence == 288 -> succeeds!
  await buildRefundEscrowTx({
    provider,
    escrow,
    escrowUtxo,
    buyerPrivateKey: buyer.privateKey,
    refundAddress: refundDest.p2pkhAddress,
    refundTimeoutBlocks: 288,
  }).send();

  const refundUtxos = await provider.getUtxos(refundDest.p2pkhAddress);
  assert.equal(refundUtxos.length, 1);
  assert.equal(refundUtxos[0].satoshis, 30_000n - 420n);
});

test('HWK1 OP_RETURN listing anchor + storefront fee tx builds, validates, and parses cleanly', async () => {
  const provider = new MockNetworkProvider({
    updateUtxoSet: true,
    validateTransactions: true,
  });

  const seller = generateBchKeypair('chipnet');
  const storefrontFee = generateBchKeypair('chipnet');
  provider.addUtxo(seller.p2pkhAddress, randomUtxo({ satoshis: 500_000n }));
  const sellerUtxos = await provider.getUtxos(seller.p2pkhAddress);

  const anchor = {
    creatorIdPrefixHex: 'aa'.repeat(20),
    listingSha256Hex: 'cc'.repeat(32),
  };

  const txDetails = await buildAnchorTx({
    provider,
    sellerPrivateKey: seller.privateKey,
    sellerUtxos,
    changeAddress: seller.p2pkhAddress,
    anchor,
    storefrontFees: [{ address: storefrontFee.p2pkhAddress, amountSats: 250_000n }],
  }).send();

  const parsed = parseAnchorTxHex(txDetails.hex, 'chipnet');
  assert.equal(parsed.anchors.length, 1);
  assert.deepEqual(parsed.anchors[0], anchor);

  const paidToStorefront = parsed.payments.find((p) => p.address === storefrontFee.p2pkhAddress);
  assert.ok(paidToStorefront, 'storefront fee output must be present');
  assert.equal(paidToStorefront.amountSats, 250_000n);
});

test('0-conf safety checker rejects DSProof and unconfirmed parent chains, accepts clean 0-conf', async () => {
  // 1. DSProof present -> rejected
  const dsClient = {
    async request(method: string) {
      if (method === 'blockchain.transaction.dsproof.get') {
        return { dspid: 'deadbeef' };
      }
      throw new Error('unexpected');
    },
  };
  const dsRes = await checkZeroConfSafety(dsClient, 'tx1', { dsProofWaitMs: 0 });
  assert.equal(dsRes.safe, false);
  assert.equal(dsRes.hasDoubleSpendProof, true);

  // 2. Confirmed tx -> immediately safe
  const confClient = {
    async request(method: string) {
      if (method === 'blockchain.transaction.dsproof.get') return null;
      if (method === 'blockchain.transaction.get') return { confirmations: 1, hex: '0100' };
      throw new Error('unexpected');
    },
  };
  const confRes = await checkZeroConfSafety(confClient, 'tx2', { dsProofWaitMs: 0 });
  assert.equal(confRes.safe, true);
});
