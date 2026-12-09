import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNetworkProvider } from 'cashscript';
import { binToHex, encodeTransaction, hashTransaction, hexToBin } from '@bitauth/libauth';
import { generateBchKeypair } from '@hashwick/contracts';
import { startIndexerServer, type RunningIndexer } from '../index.js';

class ClaimMockProvider extends MockNetworkProvider {
  history: Array<{ tx_hash: string; height: number }> = [];
  readonly rawTransactions = new Map<string, string>();
  historyError: Error | null = null;

  async performRequest(method: string, ...params: unknown[]): Promise<unknown> {
    if (method === 'blockchain.scripthash.get_history') {
      if (this.historyError) throw this.historyError;
      return this.history;
    }
    if (method === 'blockchain.transaction.get') {
      void params;
      return { confirmations: 1 };
    }
    throw new Error(`unmocked provider method: ${method}`);
  }

  override async getRawTransaction(txid: string): Promise<string> {
    const raw = this.rawTransactions.get(txid);
    if (raw === undefined) throw new Error(`transaction ${txid} not found`);
    return raw;
  }
}

function buildSpendTx(params: {
  fundTxId: string;
  scriptSig: Uint8Array;
  valueSatoshis?: bigint;
}): { txid: string; hex: string } {
  const transaction = {
    version: 2,
    inputs: [
      {
        outpointTransactionHash: hexToBin(params.fundTxId),
        outpointIndex: 0,
        unlockingBytecode: params.scriptSig,
        sequenceNumber: 0xfffffffe,
      },
    ],
    outputs: [
      {
        lockingBytecode: Uint8Array.of(0x6a),
        valueSatoshis: params.valueSatoshis ?? 0n,
      },
    ],
    locktime: 0,
  };
  const bytes = encodeTransaction(transaction);
  return { txid: hashTransaction(bytes), hex: binToHex(bytes) };
}

async function postEscrowStatus(
  indexer: RunningIndexer,
  body: Record<string, unknown>,
): Promise<{
  response: Response;
  json: {
    canRefund: boolean;
    spent: boolean;
    claimPending: boolean;
    claimTxId: string | null;
    preimageHex: string | null;
  };
}> {
  const response = await fetch(`${indexer.baseUrl}/api/chain/escrow-status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { response, json: (await response.json()) as never };
}

test('BCH escrow-status classifies claims, refunds and provider failures', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-claim-status-'));
  const provider = new ClaimMockProvider();
  const escrowAddress = generateBchKeypair('chipnet').p2pkhAddress;
  const fundTxId = 'ab'.repeat(32);
  const preimage = Buffer.alloc(32, 0x42);
  const hashLockHex = createHash('sha256').update(preimage).digest('hex');
  const claim = buildSpendTx({
    fundTxId,
    scriptSig: Uint8Array.of(0x20, ...preimage),
  });
  const refund = buildSpendTx({ fundTxId, scriptSig: new Uint8Array() });
  let indexer: RunningIndexer | null = null;
  try {
    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      network: 'chipnet',
      name: 'Claim Status Storefront',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'claim-admin',
      provider,
      escrowClaimCacheTtlMs: 0,
      chainRatePerMinute: 1000,
    });

    // Unspent escrow: unchanged behaviour, no claim signal.
    provider.addUtxo(escrowAddress, {
      txid: fundTxId,
      vout: 0,
      satoshis: 10_000n,
    });
    const unspent = await postEscrowStatus(indexer, {
      escrowAddress,
      fundTxId,
      refundTimeoutBlocks: 5,
      hashLockHex,
    });
    assert.equal(unspent.json.claimPending, false);
    assert.equal(unspent.json.claimTxId, null);
    assert.equal(unspent.json.preimageHex, null);

    // Mempool claim: an unconfirmed spend that reveals the preimage.
    provider.reset();
    provider.history = [{ tx_hash: claim.txid, height: 0 }];
    provider.rawTransactions.set(claim.txid, claim.hex);
    const pending = await postEscrowStatus(indexer, {
      escrowAddress,
      fundTxId,
      refundTimeoutBlocks: 5,
      hashLockHex,
    });
    assert.equal(pending.response.status, 200);
    assert.equal(pending.json.claimPending, true);
    assert.equal(pending.json.claimTxId, claim.txid);
    assert.equal(pending.json.preimageHex, preimage.toString('hex'));
    assert.equal(pending.json.canRefund, false);

    // Confirmed claim: same claim txid, no longer "pending", refund still blocked.
    provider.history = [{ tx_hash: claim.txid, height: 120 }];
    const confirmed = await postEscrowStatus(indexer, {
      escrowAddress,
      fundTxId,
      refundTimeoutBlocks: 5,
      hashLockHex,
    });
    assert.equal(confirmed.json.claimPending, false);
    assert.equal(confirmed.json.claimTxId, claim.txid);
    assert.equal(confirmed.json.preimageHex, preimage.toString('hex'));
    assert.equal(confirmed.json.canRefund, false);

    // Refund spend: no preimage, not a claim; canRefund stays false because it is spent.
    provider.history = [{ tx_hash: refund.txid, height: 0 }];
    provider.rawTransactions.set(refund.txid, refund.hex);
    const refunded = await postEscrowStatus(indexer, {
      escrowAddress,
      fundTxId,
      refundTimeoutBlocks: 5,
      hashLockHex,
    });
    assert.equal(refunded.json.claimPending, false);
    assert.equal(refunded.json.claimTxId, null);
    assert.equal(refunded.json.spent, true);
    assert.equal(refunded.json.canRefund, false);

    // Provider failure: graceful fallback, never a 500.
    provider.historyError = new Error('electrum unavailable');
    const failed = await postEscrowStatus(indexer, {
      escrowAddress,
      fundTxId,
      refundTimeoutBlocks: 5,
      hashLockHex,
    });
    assert.equal(failed.response.status, 200);
    assert.equal(failed.json.claimPending, false);
    assert.equal(failed.json.claimTxId, null);
    assert.equal(failed.json.preimageHex, null);
  } finally {
    await indexer?.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
