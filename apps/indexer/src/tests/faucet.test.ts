import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNetworkProvider } from 'cashscript';
import {
  cashAddressToLockingBytecode,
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

const FAUCET_PRIVATE_KEY = new Uint8Array(32).fill(0x11);
const DRIP_SATS = 500_000;
const FUNDING_SATS = 600_000;

function faucetAddress(): { address: string; lockingBytecode: Uint8Array; pubkey: Uint8Array } {
  const pubkey = secp256k1.getPublicKey(FAUCET_PRIVATE_KEY, true);
  const lockingBytecode = encodeLockingBytecodeP2pkh(hash160(pubkey));
  const encoded = lockingBytecodeToCashAddress({ prefix: 'bchtest', bytecode: lockingBytecode });
  assert.notEqual(typeof encoded, 'string');
  return { address: (encoded as { address: string }).address, lockingBytecode, pubkey };
}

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
): Promise<{ indexer: RunningIndexer; workDir: string }> {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-faucet-'));
  const { address } = faucetAddress();
  provider.addUtxo(address, {
    txid: 'ab'.repeat(32),
    vout: 1,
    satoshis: fundingSats,
  } as never);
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
    faucet: { privateKey: FAUCET_PRIVATE_KEY, dripSats: DRIP_SATS },
  });
  return { indexer, workDir };
}

const RECIPIENT = 'bchtest:qqtestrecipientaddress0000000000000000000';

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
    const status = await (await fetch(`${indexer.baseUrl}/api/faucet/status`)).json();
    assert.equal(status.enabled, false);
    const claim = await fetch(`${indexer.baseUrl}/api/faucet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: RECIPIENT }),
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
    const { address: faucetAddr, lockingBytecode, pubkey } = faucetAddress();
    assert.equal(indexer.faucetAddress, faucetAddr);

    // Status reports balance from the mock UTXO set.
    const status = await (await fetch(`${indexer.baseUrl}/api/faucet/status`)).json();
    assert.equal(status.enabled, true);
    assert.equal(status.dripSats, DRIP_SATS);
    assert.equal(status.balanceSats, FUNDING_SATS);
    assert.equal(status.address, faucetAddr);

    // Use a well-formed recipient derived from a fixed pubkey hash.
    const recipientLocking = encodeLockingBytecodeP2pkh(new Uint8Array(20).fill(7));
    const recipient = (
      lockingBytecodeToCashAddress({ prefix: 'bchtest', bytecode: recipientLocking }) as {
        address: string;
      }
    ).address;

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
    assert.equal(
      tx.outputs[1]!.valueSatoshis,
      BigInt(FUNDING_SATS - DRIP_SATS - 500),
    );
    const hashType = SigningSerializationFlag.allOutputs | SigningSerializationFlag.forkId;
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
    const unlocking = tx.inputs[0]!.unlockingBytecode;
    // push(sig65) || push(pubkey33)
    assert.equal(unlocking[0], 65);
    const sig = unlocking.subarray(1, 65);
    assert.equal(unlocking[65], hashType);
    assert.equal(unlocking[66], 33);
    assert.deepEqual(Buffer.from(unlocking.subarray(67)), Buffer.from(pubkey));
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
      lockingBytecodeToCashAddress({ prefix: 'bitcoincash', bytecode: recipientLocking }) as {
        address: string;
      }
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

test('faucet reports empty when no UTXO can fund a drip', async () => {
  const provider = new FaucetMockProvider();
  const { indexer, workDir } = await startFaucetIndexer(provider, 1_000);
  try {
    const recipientLocking = encodeLockingBytecodeP2pkh(new Uint8Array(20).fill(9));
    const recipient = (
      lockingBytecodeToCashAddress({ prefix: 'bchtest', bytecode: recipientLocking }) as {
        address: string;
      }
    ).address;
    const res = await fetch(`${indexer.baseUrl}/api/faucet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: recipient }),
    });
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { code: string }).code, 'FAUCET_EMPTY');
    assert.equal(provider.sent.length, 0);
  } finally {
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
