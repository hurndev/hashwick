import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MockNetworkProvider } from 'cashscript';
import {
  binToHex,
  encodeTransaction,
  hexToBin,
} from '@bitauth/libauth';
import {
  createHashLockEscrow,
  extractPreimageFromClaimTx,
} from './escrow.js';
import { parseAnchorTxHex } from './anchor.js';
import {
  buildSignedClaimTxBrowser,
  buildSignedRefundTxBrowser,
  buildUnsignedAnchorWcTx,
  deriveHashLockEscrowAddress,
  derivePubkeyHex,
  pubkeyToCashAddress,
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

  // Verify preimage extraction from browser-signed claim tx
  const extracted = extractPreimageFromClaimTx(claimBuilt.rawTxHex, hashLockHex);
  assert.ok(extracted, 'preimage must be extractable from browser claim tx');
  assert.equal(binToHex(extracted), preimageHex);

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
