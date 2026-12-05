import { decodeTransaction, hexToBin } from '@bitauth/libauth';

export interface ZeroConfCheckResult {
  safe: boolean;
  reason?: string;
  hasDoubleSpendProof: boolean;
  allParentInputsConfirmed: boolean;
  feeRateSatsPerByte: number | null;
}

export interface ZeroConfElectrumClient {
  /** Electrum/Fulcrum RPC request (e.g. `blockchain.transaction.get`, `blockchain.transaction.dsproof.get`). */
  request(method: string, ...params: unknown[]): Promise<unknown>;
}

interface VerboseTx {
  confirmations?: number;
  hex?: string;
  size?: number;
  vin?: Array<{ txid: string; vout: number }>;
  vout?: Array<{ value: number }>;
}

/**
 * Evaluate whether an unconfirmed BCH funding transaction meets Hashwick's 0-conf seller safety checks:
 *   1. Waits `dsProofWaitMs` (default 3500 ms) for BCH network DSProof propagation.
 *   2. Verifies no Double-Spend Proof exists (`blockchain.transaction.dsproof.get`).
 *   3. Verifies every parent input transaction has >= 1 confirmation (no unconfirmed parent chains).
 *   4. Verifies fee rate >= `minFeeRateSatsPerByte` (default 1.0 sat/byte).
 */
export async function checkZeroConfSafety(
  client: ZeroConfElectrumClient,
  txid: string,
  options?: {
    dsProofWaitMs?: number;
    minFeeRateSatsPerByte?: number;
  },
): Promise<ZeroConfCheckResult> {
  const waitMs = options?.dsProofWaitMs ?? 3500;
  const minFeeRate = options?.minFeeRateSatsPerByte ?? 1.0;

  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  // 1. Check BCH Double-Spend Proof (Fulcrum / BCHN)
  let hasDsProof = false;
  try {
    const dsp = await client.request('blockchain.transaction.dsproof.get', txid);
    if (dsp && typeof dsp === 'object' && 'dspid' in dsp) {
      hasDsProof = true;
    }
  } catch {
    // Fulcrum returns null or an error when no DSProof exists for txid — that's expected
  }

  if (hasDsProof) {
    return {
      safe: false,
      reason: 'Double-Spend Proof detected on funding transaction',
      hasDoubleSpendProof: true,
      allParentInputsConfirmed: false,
      feeRateSatsPerByte: null,
    };
  }

  // 2. Fetch verbose funding transaction
  const rawTx = (await client.request('blockchain.transaction.get', txid, true)) as VerboseTx;
  if (!rawTx || !rawTx.hex) {
    return {
      safe: false,
      reason: 'Funding transaction not found in mempool',
      hasDoubleSpendProof: false,
      allParentInputsConfirmed: false,
      feeRateSatsPerByte: null,
    };
  }

  // Already confirmed -> trivially safe!
  if ((rawTx.confirmations ?? 0) >= 1) {
    return {
      safe: true,
      hasDoubleSpendProof: false,
      allParentInputsConfirmed: true,
      feeRateSatsPerByte: null,
    };
  }

  const decoded = decodeTransaction(hexToBin(rawTx.hex));
  if (typeof decoded === 'string') {
    return {
      safe: false,
      reason: `Failed to decode funding transaction: ${decoded}`,
      hasDoubleSpendProof: false,
      allParentInputsConfirmed: false,
      feeRateSatsPerByte: null,
    };
  }

  // 3. Verify all parent inputs are confirmed & compute exact fee rate
  let totalInputSats = 0n;
  for (const vin of rawTx.vin ?? []) {
    const parent = (await client.request('blockchain.transaction.get', vin.txid, true)) as VerboseTx;
    if (!parent || (parent.confirmations ?? 0) < 1) {
      return {
        safe: false,
        reason: `Parent input ${vin.txid} is unconfirmed (unconfirmed parent chain rejected for 0-conf)`,
        hasDoubleSpendProof: false,
        allParentInputsConfirmed: false,
        feeRateSatsPerByte: null,
      };
    }
    const prevOut = parent.vout?.[vin.vout];
    if (prevOut && typeof prevOut.value === 'number') {
      totalInputSats += BigInt(Math.round(prevOut.value * 1e8));
    }
  }

  let totalOutputSats = 0n;
  for (const out of decoded.outputs) {
    totalOutputSats += out.valueSatoshis;
  }

  const txSizeBytes = rawTx.size ?? rawTx.hex.length / 2;
  const feeSats = totalInputSats > totalOutputSats ? totalInputSats - totalOutputSats : 0n;
  const feeRate = txSizeBytes > 0 ? Number(feeSats) / txSizeBytes : 0;

  if (feeRate < minFeeRate) {
    return {
      safe: false,
      reason: `Fee rate ${feeRate.toFixed(2)} sat/B below minimum ${minFeeRate} sat/B`,
      hasDoubleSpendProof: false,
      allParentInputsConfirmed: true,
      feeRateSatsPerByte: feeRate,
    };
  }

  return {
    safe: true,
    hasDoubleSpendProof: false,
    allParentInputsConfirmed: true,
    feeRateSatsPerByte: feeRate,
  };
}
