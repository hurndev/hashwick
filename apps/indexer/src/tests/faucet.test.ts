import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNetworkProvider } from 'cashscript';
import {
  cashAddressToLockingBytecode,
  decodePrivateKeyWif,
  decodeTransaction,
  encodeLockingBytecodeP2pkh,
  generateSigningSerializationBch,
  hash160,
  hash256,
  hashTransaction,
  hexToBin,
  lockingBytecodeToCashAddress,
  secp256k1 as libauthSecp256k1,
  SigningSerializationFlag,
} from '@bitauth/libauth';
import { secp256k1 } from '@noble/curves/secp256k1';
import { startIndexerServer, type RunningIndexer } from '../index.js';

const DRIP_SATS = 500_000;
const FUNDING_SATS = 600_000;

class FaucetMockProvider extends MockNetworkProvider {
  readonly sent: string[] = [];
  override async sendRawTransaction(txHex: string): Promise<string> {
    this.sent.push(txHex);
    return hashTransaction(hexToBin(txHex));
  }
}

async function startFaucetIndexer(
  provider: FaucetMockProvider,
  fundingSats: number,
  dripSats: number = DRIP_SATS,
): Promise<{ indexer: RunningIndexer; workDir: string }> {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-faucet-'));
  const indexer = await startIndexerServer({
    dbPath: join(workDir, 'indexer.sqlite'),
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Faucet Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
    provider,
    faucet: { enabled: true, dripSats },
  });
  assert.ok(indexer.faucetAddress, 'faucet address generated at startup');
  provider.addUtxo(indexer.faucetAddress, {
    txid: 'ab'.repeat(32),
    vout: 1,
    satoshis: fundingSats,
  } as never);
  return { indexer, workDir };
}

function recipientAddress(hashByte: number): string {
  const locking = encodeLockingBytecodeP2pkh(new Uint8Array(20).fill(hashByte));
  return (
    lockingBytecodeToCashAddress({ prefix: 'bchtest', bytecode: locking }) as { address: string }
  ).address;
}

test('faucet is disabled when not configured', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-faucet-off-'));
  const indexer = await startIndexerServer({
    dbPath: join(workDir, 'indexer.sqlite'),
    blobDir: join(workDir, 'blobs'),
    network: 'chipnet',
    name: 'Faucet Off Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
  });
  try {
    assert.equal(indexer.faucetAddress, null);
    const status = await (await fetch(`${indexer.baseUrl}/api/faucet/status`)).json();
    assert.equal(status.enabled, false);
    const claim = await fetch(`${indexer.baseUrl}/api/faucet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: recipientAddress(7) }),
    });
    assert.equal(claim.status, 503);
    assert.equal(((await claim.json()) as { code: string }).code, 'FAUCET_DISABLED');
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('faucet pays a signed drip and enforces address cooldown', async () => {
  const provider = new FaucetMockProvider();
  const { indexer, workDir } = await startFaucetIndexer(provider, FUNDING_SATS);
  try {
    const faucetAddr = indexer.faucetAddress!;

    // Status reports balance from the mock UTXO set.
    const status = await (await fetch(`${indexer.baseUrl}/api/faucet/status`)).json();
    assert.equal(status.enabled, true);
    assert.equal(status.dripSats, DRIP_SATS);
    assert.equal(status.balanceSats, FUNDING_SATS);
    assert.equal(status.address, faucetAddr);

    // Admin endpoint: 401 without token, address/balance with it, WIF on reveal.
    const noAuth = await fetch(`${indexer.baseUrl}/api/admin/faucet`);
    assert.equal(noAuth.status, 401);
    const admin = await (
      await fetch(`${indexer.baseUrl}/api/admin/faucet`, {
        headers: { 'x-admin-token': 'test-admin' },
      })
    ).json();
    assert.equal(admin.enabled, true);
    assert.equal(admin.address, faucetAddr);
    assert.equal(admin.keySource, 'generated');
    const revealed = await (
      await fetch(`${indexer.baseUrl}/api/admin/faucet?reveal=1`, {
        headers: { 'x-admin-token': 'test-admin' },
      })
    ).json();
    assert.equal(typeof revealed.wif, 'string');
    const decodedKey = decodePrivateKeyWif(revealed.wif);
    assert.notEqual(typeof decodedKey, 'string');
    const revealedPub = secp256k1.getPublicKey(
      (decodedKey as { privateKey: Uint8Array }).privateKey,
      true,
    );
    const revealedAddr = (
      lockingBytecodeToCashAddress({
        prefix: 'bchtest',
        bytecode: encodeLockingBytecodeP2pkh(hash160(revealedPub)),
      }) as { address: string }
    ).address;
    assert.equal(revealedAddr, faucetAddr);

    const recipient = recipientAddress(7);
    const claimRes = await fetch(`${indexer.baseUrl}/api/faucet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: recipient }),
    });
    assert.equal(claimRes.status, 200);
    const claim = await claimRes.json();
    assert.equal(claim.amountSats, DRIP_SATS);
    assert.equal(provider.sent.length, 1);

    // Decode the broadcast tx: drip output first, change second, valid Schnorr spend.
    const decodedTx = decodeTransaction(hexToBin(provider.sent[0]!));
    assert.notEqual(typeof decodedTx, 'string');
    const tx = decodedTx as Extract<typeof decodedTx, { inputs: unknown[] }>;
    assert.equal(tx.inputs.length, 1);
    assert.equal(tx.outputs.length, 2);
    assert.equal(tx.outputs[0]!.valueSatoshis, BigInt(DRIP_SATS));
    const expectedDripLocking = cashAddressToLockingBytecode(recipient);
    assert.equal(typeof expectedDripLocking, 'object');
    assert.deepEqual(
      Buffer.from(tx.outputs[0]!.lockingBytecode),
      Buffer.from((expectedDripLocking as { bytecode: Uint8Array }).bytecode),
    );
    assert.equal(tx.outputs[1]!.valueSatoshis, BigInt(FUNDING_SATS - DRIP_SATS - 500));
    const unlocking = tx.inputs[0]!.unlockingBytecode;
    assert.equal(unlocking[0], 65);
    const sig = unlocking.subarray(1, 65);
    const hashType = SigningSerializationFlag.allOutputs | SigningSerializationFlag.forkId;
    assert.equal(unlocking[65], hashType);
    assert.equal(unlocking[66], 33);
    const pubkey = unlocking.subarray(67);
    const lockingBytecode = encodeLockingBytecodeP2pkh(hash160(pubkey));
    const sighash = hash256(
      generateSigningSerializationBch(
        {
          inputIndex: 0,
          sourceOutputs: [{ lockingBytecode, valueSatoshis: BigInt(FUNDING_SATS) }],
          transaction: tx,
        },
        {
          coveredBytecode: lockingBytecode,
          signingSerializationType: new Uint8Array([hashType]),
        },
      ),
    );
    // BCH-construction Schnorr (not BIP340): verify with libauth's counterpart.
    assert.equal(
      libauthSecp256k1.verifySignatureSchnorr(sig.subarray(0, 64), pubkey, sighash),
      true,
    );
    assert.equal(claim.txid, hashTransaction(hexToBin(provider.sent[0]!)));

    // Immediate second claim to the same address hits the cooldown.
    const again = await fetch(`${indexer.baseUrl}/api/faucet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: recipient }),
    });
    assert.equal(again.status, 429);
    const againBody = await again.json();
    assert.equal(againBody.code, 'COOLDOWN');
    assert.ok(againBody.retryAfterSec > 0);

    // Wrong-network address is rejected before any broadcast.
    const mainnetAddr = (
      lockingBytecodeToCashAddress({
        prefix: 'bitcoincash',
        bytecode: encodeLockingBytecodeP2pkh(new Uint8Array(20).fill(7)),
      }) as { address: string }
    ).address;
    const wrongNet = await fetch(`${indexer.baseUrl}/api/faucet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: mainnetAddr }),
    });
    assert.equal(wrongNet.status, 400);
    assert.equal(provider.sent.length, 1);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('faucet reports empty when no UTXO can fund a drip (and the failed attempt burns no IP token)', async () => {
  const provider = new FaucetMockProvider();
  const { indexer, workDir } = await startFaucetIndexer(provider, 1_000);
  try {
    const recipient = recipientAddress(9);
    const res = await fetch(`${indexer.baseUrl}/api/faucet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: recipient }),
    });
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { code: string }).code, 'FAUCET_EMPTY');
    assert.equal(provider.sent.length, 0);

    // Fund the faucet: the same address can claim immediately (the failed
    // attempt above must not have consumed the per-IP token).
    provider.addUtxo(indexer.faucetAddress!, {
      txid: 'cd'.repeat(32),
      vout: 0,
      satoshis: FUNDING_SATS,
    } as never);
    const retry = await fetch(`${indexer.baseUrl}/api/faucet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: recipient }),
    });
    assert.equal(retry.status, 200);
    assert.equal(provider.sent.length, 1);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('faucet enforces the per-IP hourly limit across different addresses', async () => {
  const provider = new FaucetMockProvider();
  const { indexer, workDir } = await startFaucetIndexer(provider, FUNDING_SATS, 10_000);
  try {
    for (let i = 1; i <= 5; i++) {
      const res = await fetch(`${indexer.baseUrl}/api/faucet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: recipientAddress(i) }),
      });
      assert.equal(res.status, 200, `claim ${i} should succeed`);
    }
    const sixth = await fetch(`${indexer.baseUrl}/api/faucet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: recipientAddress(6) }),
    });
    assert.equal(sixth.status, 429);
    const body = (await sixth.json()) as { code: string; retryAfterSec: number };
    assert.equal(body.code, 'RATE_LIMITED');
    assert.ok(body.retryAfterSec > 0 && body.retryAfterSec <= 3600);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('faucet key persists across restarts', async () => {
  const provider = new FaucetMockProvider();
  const first = await startFaucetIndexer(provider, FUNDING_SATS);
  const firstAddress = first.indexer.faucetAddress;
  await first.indexer.close();
  const second = await startIndexerServer({
    dbPath: join(first.workDir, 'indexer.sqlite'),
    blobDir: join(first.workDir, 'blobs'),
    network: 'chipnet',
    name: 'Faucet Test Indexer',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'test-admin',
    provider,
    faucet: { enabled: true, dripSats: DRIP_SATS },
  });
  try {
    assert.equal(second.faucetAddress, firstAddress);
  } finally {
    await second.close();
    rmSync(first.workDir, { recursive: true, force: true });
  }
});
