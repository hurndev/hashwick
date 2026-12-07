/**
 * LIVE Kaspa Testnet-10 verification for the Hashwich HashLockEscrow HTLC.
 *
 * This is intentionally NOT named `*.test.ts`, so `npm test` stays offline and fast.
 *
 * Run from the repository root (after `npm run build --workspace packages/contracts`):
 *
 *   node packages/contracts/dist/kaspa-tn10-live.js
 *
 * The script reads `.kaspa-testnet-wallet.json` from the repo root (or `$KASPA_TESTNET_WALLET`),
 * never prints the private key, and proves:
 *
 * 1. Fund → wait for confirmation → claim with a preimage → wait for confirmation →
 *    re-extract the preimage from the confirmed claim transaction.
 * 2. Fund with a relative-DAA-score refund timeout → a premature refund is rejected by TN10 →
 *    wait for maturity → the refund is accepted and confirmed back to the wallet.
 *
 * Note: api-tn10.kaspa.org's acceptance/UTXO indexer was observed 40-105 DAA behind the virtual
 * score (4-10s), so a 50-DAA (5s) relative-lock window is not reliably observable through REST.
 * The refund test therefore uses 300 DAA (~30s); the consensus sequence-lock rule is identical.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildKaspaClaimTx,
  buildKaspaFundTx,
  buildKaspaRefundTx,
  deriveKaspaEscrowAddress,
  extractPreimageFromKaspaTx,
  generateKaspaKeypair,
  kaspaBytesToHex,
  kaspaKeypairFromPrivateKey,
  type BuiltKaspaTx,
  type KaspaNetwork,
  type KaspaUtxo,
} from './kaspa.js';
import {
  KaspaRestClient,
  KaspaRestError,
  type KaspaRestTransaction,
} from './kaspaRest.js';

const NETWORK: KaspaNetwork = 'testnet-10';
const FUND_AMOUNT_SOMPI = 50_000_000n; // 0.5 tKAS
const FUND_FEE_HEADROOM_SOMPI = 3_000_000n; // covers ~0.003 tKAS mass-based fee while selecting UTXOs
const INITIAL_FEE_SOMPI = 5_000n; // refined using the REST mass endpoint
const PREBUILT_REFUND_FEE_SOMPI = 2_000_000n; // paid before the escrow UTXO exists (mass unknown)
const FEE_MARGIN_PERCENT = 20n;

interface WalletFile {
  network: KaspaNetwork;
  privateKeyHex: string;
  schnorrPublicKeyHex: string;
  address: string;
}

const sleep = (ms: number): Promise<void> => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function money(sompi: bigint): string {
  const whole = sompi / 100_000_000n;
  const fraction = (sompi % 100_000_000n).toString().padStart(8, '0');
  return `${whole}.${fraction} tKAS (${sompi} sompi)`;
}

function loadWallet(): WalletFile {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.KASPA_TESTNET_WALLET,
    resolve(process.cwd(), '.kaspa-testnet-wallet.json'),
    resolve(moduleDir, '../../../.kaspa-testnet-wallet.json'),
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as Partial<WalletFile>;
      if (
        parsed.network === NETWORK &&
        typeof parsed.privateKeyHex === 'string' &&
        typeof parsed.address === 'string'
      ) {
        return parsed as WalletFile;
      }
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error(
    `Could not load a ${NETWORK} wallet file. Set $KASPA_TESTNET_WALLET to a .kaspa-testnet-wallet.json path.`,
  );
}

function utxoAmount(utxo: KaspaUtxo): bigint {
  return BigInt(utxo.utxoEntry.amount);
}

function selectUtxos(utxos: KaspaUtxo[], targetSompi: bigint): KaspaUtxo[] {
  const sorted = [...utxos].sort((a, b) => {
    const aAmount = utxoAmount(a);
    const bAmount = utxoAmount(b);
    if (aAmount === bAmount) return 0;
    return aAmount > bAmount ? -1 : 1;
  });
  const selected: KaspaUtxo[] = [];
  let total = 0n;
  for (const utxo of sorted) {
    selected.push(utxo);
    total += utxoAmount(utxo);
    if (total >= targetSompi) return selected;
  }
  throw new Error(
    `Wallet has ${money(total)} but needs at least ${money(targetSompi)} for funding`,
  );
}

async function waitForAccepted(
  client: KaspaRestClient,
  txId: string,
  timeoutMs = 90_000,
): Promise<KaspaRestTransaction> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tx = await client.getTransaction(txId);
      if (tx.is_accepted) return tx;
    } catch (error) {
      if (!(error instanceof KaspaRestError) || error.status !== 404) throw error;
    }
    await sleep(500);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${txId} to be accepted`);
}

async function waitForUtxo(
  client: KaspaRestClient,
  address: string,
  txId: string,
  index: number,
  timeoutMs = 90_000,
  pollMs = 500,
): Promise<KaspaUtxo> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const utxos = await client.getUtxos(address);
    const found = utxos.find(
      (utxo) => utxo.outpoint.transactionId === txId && utxo.outpoint.index === index,
    );
    if (found) return found;
    await sleep(pollMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${txId}:${index} at ${address}`);
}

async function waitForDaaScore(
  client: KaspaRestClient,
  target: bigint,
  timeoutMs = 120_000,
): Promise<bigint> {
  const deadline = Date.now() + timeoutMs;
  let last = 0n;
  while (Date.now() < deadline) {
    last = await client.getVirtualDaaScore();
    if (last >= target) return last;
    await sleep(750);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for DAA score ${target} (last ${last})`);
}

/**
 * Poll the dedicated acceptance endpoint (faster than the UTXO indexer) until the transaction is in
 * the virtual chain. Returns the accepting block hash so we can read its DAA score immediately.
 */
async function waitForAcceptanceFast(
  client: KaspaRestClient,
  txId: string,
  timeoutMs = 30_000,
): Promise<{ acceptingBlockHash: string; acceptingBlueScore?: number }> {
  const deadline = Date.now() + timeoutMs;
  let lastError: string | undefined;
  while (Date.now() < deadline) {
    try {
      const [acceptance] = await client.getTransactionAcceptance([txId]);
      if (acceptance?.accepted) {
        if (!acceptance.acceptingBlockHash) {
          throw new Error('acceptance endpoint reported accepted without an acceptingBlockHash');
        }
        return {
          acceptingBlockHash: acceptance.acceptingBlockHash,
          acceptingBlueScore: acceptance.acceptingBlueScore,
        };
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(100);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${txId} acceptance (last error: ${lastError ?? 'not accepted'})`,
  );
}

async function waitForBlock(
  client: KaspaRestClient,
  blockHash: string,
  timeoutMs = 30_000,
) {
  const deadline = Date.now() + timeoutMs;
  let lastError: string | undefined;
  while (Date.now() < deadline) {
    try {
      return await client.getBlock(blockHash);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(100);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for block ${blockHash} (last error: ${lastError ?? 'not found'})`,
  );
}

interface FeeResult {
  mass: number;
  storageMass: number;
  computeMass: number;
  feerate: number;
  feeSompi: bigint;
}

async function requiredFee(client: KaspaRestClient, tx: BuiltKaspaTx['transaction']): Promise<FeeResult> {
  const [mass, estimate] = await Promise.all([
    client.getTransactionMass(tx),
    client.getFeeEstimate(),
  ]);
  const feerate = Math.max(
    1,
    estimate.priorityBucket?.feerate ??
      estimate.normalBuckets?.[0]?.feerate ??
      estimate.lowBuckets?.[0]?.feerate ??
      100,
  );
  const base = BigInt(Math.ceil(mass.mass * feerate));
  const feeSompi = base + (base * FEE_MARGIN_PERCENT) / 100n + 10_000n;
  return {
    mass: mass.mass,
    storageMass: mass.storage_mass,
    computeMass: mass.compute_mass,
    feerate,
    feeSompi,
  };
}

async function buildWithAdequateFee(
  client: KaspaRestClient,
  build: (feeSompi: bigint) => BuiltKaspaTx,
): Promise<{ built: BuiltKaspaTx; fee: FeeResult }> {
  let built = build(INITIAL_FEE_SOMPI);
  let fee = await requiredFee(client, built.transaction);
  for (let attempt = 0; attempt < 4 && built.feeSompi < fee.feeSompi; attempt++) {
    built = build(fee.feeSompi);
    fee = await requiredFee(client, built.transaction);
  }
  if (built.feeSompi < fee.feeSompi) {
    throw new Error(
      `Could not build a transaction paying the required ${fee.feeSompi} sompi fee (built ${built.feeSompi})`,
    );
  }
  return { built, fee };
}

async function submitAndWait(
  client: KaspaRestClient,
  built: BuiltKaspaTx,
  label: string,
): Promise<KaspaRestTransaction> {
  const response = await client.submitTransaction({ transaction: built.transaction });
  const txId = response.transactionId ?? built.txid;
  if (!response.transactionId) {
    throw new Error(`${label}: submitTransaction returned no transactionId`);
  }
  if (txId !== built.txid) {
    throw new Error(`${label}: node returned txid ${txId} but locally computed ${built.txid}`);
  }
  console.log(`${label}: submitted ${txId}`);
  const confirmed = await waitForAccepted(client, txId);
  console.log(
    `${label}: accepted in block ${confirmed.accepting_block_hash ?? '(unknown)'} at blue score ${confirmed.accepting_block_blue_score ?? '?'}`,
  );
  return confirmed;
}

async function runClaimFlow(
  client: KaspaRestClient,
  wallet: WalletFile,
  buyer: ReturnType<typeof kaspaKeypairFromPrivateKey>,
) {
  console.log('\n=== HTLC #1: fund → claim with preimage ===');
  const seller = generateKaspaKeypair(NETWORK);
  const preimage = new Uint8Array(randomBytes(32));
  const hashLockHex = sha256Hex(preimage);
  const htlc = {
    buyerPubkeyHex: buyer.publicKeyHex,
    sellerPubkeyHex: seller.publicKeyHex,
    hashLockHex,
    refundTimeoutDaaScores: 1_000,
    network: NETWORK,
  };
  const escrow = deriveKaspaEscrowAddress(htlc);
  console.log(` buyer:   ${wallet.address}`);
  console.log(` seller:  ${seller.address}`);
  console.log(` escrow:  ${escrow.escrowAddress}`);
  console.log(` preimage hash lock: ${hashLockHex}`);

  const walletUtxos = await client.getUtxos(wallet.address);
  const fundingUtxos = selectUtxos(walletUtxos, FUND_AMOUNT_SOMPI + FUND_FEE_HEADROOM_SOMPI);
  const { built: fundTx, fee: fundFee } = await buildWithAdequateFee(client, (feeSompi) =>
    buildKaspaFundTx({
      utxos: fundingUtxos,
      privateKeyHex: wallet.privateKeyHex,
      escrowAddress: escrow.escrowAddress,
      amountSompi: FUND_AMOUNT_SOMPI,
      changeAddress: wallet.address,
      network: NETWORK,
      feeSompi,
    }),
  );
  console.log(
    ` fund: mass ${fundFee.mass} (storage ${fundFee.storageMass}, compute ${fundFee.computeMass}) @ ${fundFee.feerate} sompi/mass → fee ${money(fundTx.feeSompi)}`,
  );
  await submitAndWait(client, fundTx, 'fund1');
  const escrowUtxo = await waitForUtxo(client, escrow.escrowAddress, fundTx.txid, 0);
  console.log(
    ` escrow UTXO: ${escrowUtxo.outpoint.transactionId}:${escrowUtxo.outpoint.index} amount ${money(utxoAmount(escrowUtxo))} blockDaaScore ${escrowUtxo.utxoEntry.blockDaaScore ?? '?'}`,
  );

  const { built: claimTx, fee: claimFee } = await buildWithAdequateFee(client, (feeSompi) =>
    buildKaspaClaimTx({
      utxos: [escrowUtxo],
      sellerPrivateKeyHex: seller.privateKeyHex,
      preimageHex: kaspaBytesToHex(preimage),
      redeemScriptHex: escrow.redeemScriptHex,
      hashLockHex,
      payoutAddress: wallet.address,
      feeSompi,
    }),
  );
  console.log(
    ` claim: mass ${claimFee.mass} (storage ${claimFee.storageMass}, compute ${claimFee.computeMass}) @ ${claimFee.feerate} sompi/mass → fee ${money(claimTx.feeSompi)}`,
  );
  await submitAndWait(client, claimTx, 'claim1');

  const claimRest = await waitForAccepted(client, claimTx.txid);
  const extracted = extractPreimageFromKaspaTx(claimRest, hashLockHex);
  if (!extracted) {
    throw new Error('Failed to extract the preimage from the confirmed claim transaction');
  }
  const extractedHex = kaspaBytesToHex(extracted);
  if (sha256Hex(extracted) !== hashLockHex) {
    throw new Error('Extracted preimage does not hash to the expected hash lock');
  }
  console.log(
    ` claim1: preimage extracted from on-chain signature script (${extractedHex.slice(0, 16)}…) and verified against ${hashLockHex}`,
  );

  const claimOutput = claimRest.outputs?.find(
    (output) => output.script_public_key_address === wallet.address,
  );
  if (!claimOutput) {
    throw new Error('Claim transaction does not pay the wallet address');
  }
  console.log(` claim1: paid ${claimOutput.amount} sompi to ${wallet.address}`);

  return {
    fund1: fundTx.txid,
    claim1: claimTx.txid,
    escrowAddress: escrow.escrowAddress,
    hashLockHex,
    preimageHex: extractedHex,
  };
}

async function runRefundFlow(
  client: KaspaRestClient,
  wallet: WalletFile,
  buyer: ReturnType<typeof kaspaKeypairFromPrivateKey>,
) {
  console.log('\n=== HTLC #2: fund → premature refund rejected → refund after the relative lock ===');
  const seller = generateKaspaKeypair(NETWORK);
  const preimage = new Uint8Array(randomBytes(32));
  const hashLockHex = sha256Hex(preimage);
  // A 50-DAA (5s) window is not reliably observable through api-tn10's REST indexer: the dedicated
  // acceptance endpoint was measured 40-105 DAA behind the virtual score (4-10s). 300 DAA (~30s)
  // exercises the exact same consensus sequence-lock rule with enough headroom for the API.
  const refundTimeoutDaaScores = 300;
  const htlc = {
    buyerPubkeyHex: buyer.publicKeyHex,
    sellerPubkeyHex: seller.publicKeyHex,
    hashLockHex,
    refundTimeoutDaaScores,
    network: NETWORK,
  };
  const escrow = deriveKaspaEscrowAddress(htlc);
  console.log(` escrow:  ${escrow.escrowAddress}`);
  console.log(` relative timeout: ${refundTimeoutDaaScores} DAA score (~${refundTimeoutDaaScores / 10}s at 10 BPS)`);

  const walletUtxos = await client.getUtxos(wallet.address);
  const fundingUtxos = selectUtxos(walletUtxos, FUND_AMOUNT_SOMPI + FUND_FEE_HEADROOM_SOMPI);
  const { built: fundTx, fee: fundFee } = await buildWithAdequateFee(client, (feeSompi) =>
    buildKaspaFundTx({
      utxos: fundingUtxos,
      privateKeyHex: wallet.privateKeyHex,
      escrowAddress: escrow.escrowAddress,
      amountSompi: FUND_AMOUNT_SOMPI,
      changeAddress: wallet.address,
      network: NETWORK,
      feeSompi,
    }),
  );
  console.log(
    ` fund: mass ${fundFee.mass} (storage ${fundFee.storageMass}, compute ${fundFee.computeMass}) @ ${fundFee.feerate} sompi/mass → fee ${money(fundTx.feeSompi)}`,
  );
  // Pre-sign the refund against the deterministic fund2 outpoint. The sighash binds the outpoint,
  // amount, P2SH script, sequence and outputs — but not the UTXO's blockDaaScore — so this can be
  // built before the funding transaction is mined. That lets us race the premature-refund attempt
  // directly at the node instead of waiting for the slower REST indexer.
  const expectedEscrowUtxo: KaspaUtxo = {
    outpoint: { transactionId: fundTx.txid, index: 0 },
    utxoEntry: {
      amount: FUND_AMOUNT_SOMPI,
      scriptPublicKey: { version: 0, scriptPublicKey: escrow.scriptPublicKeyHex },
    },
  };
  const refundTx = buildKaspaRefundTx({
    utxos: [expectedEscrowUtxo],
    buyerPrivateKeyHex: wallet.privateKeyHex,
    redeemScriptHex: escrow.redeemScriptHex,
    refundAddress: wallet.address,
    refundTimeoutDaaScores,
    feeSompi: PREBUILT_REFUND_FEE_SOMPI,
  });
  console.log(
    ` refund: pre-signed ${refundTx.txid} (sequence ${refundTimeoutDaaScores}, fee ${money(refundTx.feeSompi)})`,
  );

  const fundSubmitAt = Date.now();
  const fundResponse = await client.submitTransaction({ transaction: fundTx.transaction });
  const fundTxId = fundResponse.transactionId ?? fundTx.txid;
  if (fundTxId !== fundTx.txid) {
    throw new Error(`fund2: node returned ${fundTxId}, expected ${fundTx.txid}`);
  }
  console.log(`fund2: submitted ${fundTxId}`);

  // Submitting a refund while the fund is still unconfirmed would be accepted by the mempool as a
  // chained transaction: the unaccepted UTXO carries UNACCEPTED_DAA_SCORE, so the relative lock
  // cannot be evaluated. To exercise the consensus sequence lock we wait for the fund transaction
  // to be accepted, read its accepting block's DAA score, then submit the refund before
  // `blockDaaScore + refundTimeoutDaaScores`.
  console.log(' waiting for fund2 acceptance (dedicated acceptance endpoint)…');
  const acceptance = await waitForAcceptanceFast(client, fundTxId);
  const acceptedAt = Date.now();
  const acceptingBlock = await waitForBlock(client, acceptance.acceptingBlockHash);
  const utxoDaaScore = BigInt(acceptingBlock.header.daaScore);
  const nowDaaScore = await client.getVirtualDaaScore();
  const gap = nowDaaScore - utxoDaaScore;
  console.log(
    ` fund2: accepted in block ${acceptance.acceptingBlockHash} at blue score ${acceptance.acceptingBlueScore ?? acceptingBlock.header.blueScore} after ${acceptedAt - fundSubmitAt}ms; block DAA ${utxoDaaScore}; current DAA ${nowDaaScore} (gap ${gap}/${refundTimeoutDaaScores})`,
  );

  if (gap >= BigInt(refundTimeoutDaaScores)) {
    throw new Error(
      `Missed the ${refundTimeoutDaaScores}-DAA relative-lock window: the accepting block's DAA score ${utxoDaaScore} is already ${gap} DAA behind the virtual score ${nowDaaScore}`,
    );
  }

  let prematureRejection: string | undefined;
  try {
    await client.submitTransaction({ transaction: refundTx.transaction });
  } catch (error) {
    prematureRejection = error instanceof Error ? error.message : String(error);
  }
  if (!prematureRejection) {
    throw new Error(
      `TN10 accepted the refund at DAA gap ${gap}/${refundTimeoutDaaScores}: relative sequence lock was NOT enforced`,
    );
  }
  console.log(
    ` premature refund REJECTED at DAA gap ${gap}/${refundTimeoutDaaScores}: ${prematureRejection}`,
  );

  const targetDaaScore = utxoDaaScore + BigInt(refundTimeoutDaaScores);
  console.log(` waiting for virtual DAA score >= ${targetDaaScore} (block DAA + ${refundTimeoutDaaScores})…`);
  const maturedDaaScore = await waitForDaaScore(client, targetDaaScore + 2n);
  console.log(` matured at virtual DAA score ${maturedDaaScore}`);

  // Resubmit the exact same signed refund; only the network's DAA score has changed.
  const response = await client.submitTransaction({ transaction: refundTx.transaction });
  if (response.error) throw new Error(`refund2 rejected after maturity: ${response.error}`);
  const refundTxId = response.transactionId ?? refundTx.txid;
  if (refundTxId !== refundTx.txid) {
    throw new Error(`refund2: node returned ${refundTxId}, expected ${refundTx.txid}`);
  }
  console.log(` refund2: submitted ${refundTxId}`);
  const refundRest = await waitForAccepted(client, refundTxId);
  console.log(
    ` refund2: accepted in block ${refundRest.accepting_block_hash ?? '(unknown)'} at blue score ${refundRest.accepting_block_blue_score ?? '?'}`,
  );
  const refundedUtxo = await waitForUtxo(client, wallet.address, refundTxId, 0);
  console.log(
    ` refund2: wallet received ${money(utxoAmount(refundedUtxo))} in ${refundedUtxo.outpoint.transactionId}:${refundedUtxo.outpoint.index}`,
  );

  return {
    fund2: fundTxId,
    refund2: refundTxId,
    escrowAddress: escrow.escrowAddress,
    refundTimeoutDaaScores,
  };
}

async function main() {
  const wallet = loadWallet();
  const buyer = kaspaKeypairFromPrivateKey(wallet.privateKeyHex, NETWORK);
  if (buyer.address !== wallet.address) {
    throw new Error('Wallet file private key does not derive the wallet address');
  }
  if (
    wallet.schnorrPublicKeyHex &&
    buyer.publicKeyHex !== wallet.schnorrPublicKeyHex.toLowerCase()
  ) {
    throw new Error('Wallet file private key does not derive the stored Schnorr public key');
  }

  const client = new KaspaRestClient({ network: NETWORK });
  const [dag, feeEstimate, startBalance] = await Promise.all([
    client.getBlockDagInfo(),
    client.getFeeEstimate(),
    client.getBalance(wallet.address),
  ]);
  console.log('=== Kaspa Testnet-10 live verification ===');
  console.log(`REST: ${client.baseUrl}`);
  console.log(`network: ${dag.networkName}; virtualDaaScore: ${dag.virtualDaaScore}`);
  console.log(
    `fee estimate: ${feeEstimate.priorityBucket?.feerate ?? '?'} sompi/mass (priority)`,
  );
  console.log(`wallet: ${wallet.address}`);
  console.log(`wallet public key: ${buyer.publicKeyHex}`);
  console.log(`wallet balance: ${money(startBalance)}`);

  const claimResult = await runClaimFlow(client, wallet, buyer);
  const refundResult = await runRefundFlow(client, wallet, buyer);

  const endBalance = await client.getBalance(wallet.address);
  console.log('\n=== LIVE TN10 RESULTS ===');
  console.log(`fund1:   ${claimResult.fund1}`);
  console.log(`claim1:  ${claimResult.claim1}`);
  console.log(`fund2:   ${refundResult.fund2}`);
  console.log(`refund2: ${refundResult.refund2}`);
  console.log(`wallet balance: ${money(startBalance)} → ${money(endBalance)}`);
  console.log(`net cost (fees): ${money(startBalance - endBalance)}`);
  console.log('claim preimage re-extracted from the confirmed claim transaction and verified ✓');
  console.log('premature refund rejected, post-maturity refund accepted and confirmed ✓');
}

main().catch((error) => {
  console.error('\nLIVE TN10 VERIFICATION FAILED');
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
