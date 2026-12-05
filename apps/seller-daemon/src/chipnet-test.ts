import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ElectrumNetworkProvider } from 'cashscript';
import {
  canonicalJson,
  canonicalListingBytes,
  canonicalOfferBytes,
  pqCrypto,
  sha256Hex,
  type ListingBody,
  type SealedEnvelope,
  type SignedListing,
  type SignedWrappedOffer,
} from '@hashwick/protocol';
import {
  buildAnchorTx,
  buildFundEscrowTx,
  createHashLockEscrow,
  extractPreimageFromClaimTx,
  generateBchKeypair,
  keypairFromPrivateKey,
  type ZeroConfElectrumClient,
} from '@hashwick/contracts';
import { startIndexerServer } from '@hashwick/indexer';
import { startSellerDaemon } from './server.js';

interface SavedChipnetWallet {
  createdAt: string;
  funderPrivKeyHex: string;
  funderAddress: string;
  sellerHotPrivKeyHex: string;
  sellerColdAddress: string;
  storefrontFeeAddress: string;
  creatorIdentity: {
    creator_id: string;
    creator_id_prefix_hex: string;
    public_key_hex: string;
    secret_key_hex: string;
  };
}

const WALLET_PATH = resolve(process.cwd(), '.chipnet-wallet.json');

async function loadOrCreateWallet(): Promise<SavedChipnetWallet> {
  if (existsSync(WALLET_PATH)) {
    return JSON.parse(readFileSync(WALLET_PATH, 'utf8')) as SavedChipnetWallet;
  }
  const funder = generateBchKeypair('chipnet');
  const sellerHot = generateBchKeypair('chipnet');
  const sellerCold = generateBchKeypair('chipnet');
  const storefrontFee = generateBchKeypair('chipnet');
  const creatorIdentity = await pqCrypto.generateIdentity();

  const saved: SavedChipnetWallet = {
    createdAt: new Date().toISOString(),
    funderPrivKeyHex: funder.privateKeyHex,
    funderAddress: funder.p2pkhAddress,
    sellerHotPrivKeyHex: sellerHot.privateKeyHex,
    sellerColdAddress: sellerCold.p2pkhAddress,
    storefrontFeeAddress: storefrontFee.p2pkhAddress,
    creatorIdentity: {
      creator_id: creatorIdentity.creator_id,
      creator_id_prefix_hex: creatorIdentity.creator_id_prefix_hex,
      public_key_hex: creatorIdentity.public_key_hex,
      secret_key_hex: creatorIdentity.secret_key_hex,
    },
  };
  writeFileSync(WALLET_PATH, JSON.stringify(saved, null, 2), { mode: 0o600 });
  return saved;
}

async function cmdStatus() {
  const wallet = await loadOrCreateWallet();
  const provider = new ElectrumNetworkProvider('chipnet');
  const height = await provider.getBlockHeight();
  const utxos = await provider.getUtxos(wallet.funderAddress);
  const balance = utxos.reduce((sum, u) => sum + u.satoshis, 0n);
  console.log(
    JSON.stringify(
      {
        chipnetBlockHeight: height,
        funderAddress: wallet.funderAddress,
        creatorId: wallet.creatorIdentity.creator_id,
        utxoCount: utxos.length,
        balanceSats: balance.toString(),
        utxos: utxos.map((u) => ({
          txid: u.txid,
          vout: u.vout,
          satoshis: u.satoshis.toString(),
        })),
      },
      null,
      2,
    ),
  );
}

async function cmdRun() {
  const wallet = await loadOrCreateWallet();
  const provider = new ElectrumNetworkProvider('chipnet');
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-chipnet-live-'));

  const funder = keypairFromPrivateKey(Buffer.from(wallet.funderPrivKeyHex, 'hex'), 'chipnet');
  const sellerHot = keypairFromPrivateKey(Buffer.from(wallet.sellerHotPrivKeyHex, 'hex'), 'chipnet');

  // Electrum client adapter for live DSProof + parent-confirmation 0-conf checks
  const electrumClient: ZeroConfElectrumClient = {
    async request(method: string, ...params: unknown[]) {
      return provider.performRequest(method, ...(params as Array<string | number | boolean>));
    },
  };

  const indexer = await startIndexerServer({
    dbPath: join(workDir, 'indexer.sqlite'),
    blobDir: join(workDir, 'indexer-blobs'),
    network: 'chipnet',
    name: 'Hashwick Chipnet Live',
    policy: 'fee',
    feeAddress: wallet.storefrontFeeAddress,
    minFeeSats: 2_000,
    approvalRequired: false,
    adminToken: 'chipnet-dev',
  });

  const daemon = await startSellerDaemon({
    dbPath: join(workDir, 'daemon.sqlite'),
    blobDir: join(workDir, 'daemon-blobs'),
    provider,
    electrumClient,
    dsProofWaitMs: 3500,
    sellerBchPrivateKeyHex: sellerHot.privateKeyHex,
    sellerBchPublicKeyHex: sellerHot.publicKeyHex,
    payoutAddress: wallet.sellerColdAddress,
    creatorPublicKeyHex: wallet.creatorIdentity.public_key_hex,
    creatorSecretKeyHex: wallet.creatorIdentity.secret_key_hex,
  });

  try {
    const height = await provider.getBlockHeight();
    console.log(`Connected to BCH Chipnet at block height ${height}`);

    const initialUtxos = await provider.getUtxos(funder.p2pkhAddress);
    const totalSats = initialUtxos.reduce((s, u) => s + u.satoshis, 0n);
    if (totalSats < 15_000n) {
      throw new Error(
        `Insufficient tBCH at ${funder.p2pkhAddress}: have ${totalSats} sats, need at least 15,000 sats`,
      );
    }
    console.log(`Funder wallet has ${totalSats} sats across ${initialUtxos.length} UTXO(s).`);

    // 1. Encrypt real digital good & register on seller daemon
    const secretPayload = new TextEncoder().encode(
      `HASHWICK LIVE CHIPNET SWAP — block ${height} — ${new Date().toISOString()}\n` +
        `Settled atomically on Bitcoin Cash Chipnet with 128-bit PQ KKW ZK proof + ML-KEM-768 + ML-DSA-65!`,
    );
    const enc = await pqCrypto.encryptArchive(secretPayload);
    const ciphertextBytes = Buffer.from(enc.ciphertext_hex, 'hex');
    daemon.blobs.put(ciphertextBytes);

    const listingId = `chipnet-live-${Date.now()}`;
    const priceSats = 5_000;
    daemon.store.upsertCatalogItem({
      listingId,
      revision: 1,
      priceSats,
      fulfillmentMode: 'instant',
      refundTimeoutBlocks: 144,
      kMasterHex: enc.k_master_hex,
      hMasterHex: enc.h_master_hex,
      ciphertextSha256: enc.ciphertext_sha256,
    });

    // 2. Sign listing.json with ML-DSA-65
    const listingBody: ListingBody = {
      version: 1,
      listingId,
      revision: 1,
      status: 'active',
      creatorId: wallet.creatorIdentity.creator_id,
      creatorName: 'Hashwick Chipnet Smoke Test',
      verifiedDomain: null,
      sellerBchPubkeyHex: sellerHot.publicKeyHex,
      payoutAddress: wallet.sellerColdAddress,
      title: 'Chipnet Live Atomic Swap Verification',
      subtitle: 'Live on-chain BCH Chipnet + PQ ZK swap.',
      description: 'Automated test release.',
      category: 'Software',
      formatSummary: 'UTF-8 Manifest',
      contents: ['manifest.txt'],
      priceSats,
      fulfillment: {
        mode: 'instant',
        daemonEndpoint: daemon.baseUrl,
        typicalWaitLabel: '~5 seconds',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: enc.h_master_hex,
      archive: {
        sha256: enc.ciphertext_sha256,
        sizeBytes: ciphertextBytes.length,
        mimeType: 'application/octet-stream',
        mirrors: [`${daemon.baseUrl}/blobs/${enc.ciphertext_sha256}`],
      },
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
    };

    const { signature_hex: listingSig } = await pqCrypto.sign(
      wallet.creatorIdentity.public_key_hex,
      wallet.creatorIdentity.secret_key_hex,
      canonicalListingBytes(listingBody),
    );
    const signedListing: SignedListing = {
      body: listingBody,
      creatorPublicKeyHex: wallet.creatorIdentity.public_key_hex,
      signatureHex: listingSig,
    };

    // 3. Negotiate ML-KEM-768 sealed wrapped offer + real 128-bit PQ pi_wrap proof
    console.log('1/5 Negotiating ML-KEM-768 offer & verifying 128-bit PQ pi_wrap proof...');
    const buyerKem = await pqCrypto.generateKem();
    const purchRes = (await (
      await fetch(`${daemon.baseUrl}/purchase`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          listingId,
          buyerKemEncapsKeyHex: buyerKem.encaps_key_hex,
        }),
      })
    ).json()) as { sealed: boolean; envelope: SealedEnvelope };
    const openedBytes = await pqCrypto.openEnvelope(buyerKem.decaps_key_hex, purchRes.envelope);
    const signedOffer = JSON.parse(Buffer.from(openedBytes).toString('utf8')) as SignedWrappedOffer;

    const offerSigOk = await pqCrypto.verifySignature(
      signedOffer.creatorPublicKeyHex,
      canonicalOfferBytes(signedOffer.body),
      signedOffer.signatureHex,
    );
    if (!offerSigOk.valid) throw new Error('ML-DSA-65 offer signature invalid');

    const zkOk = await pqCrypto.verifyWrap({
      hTHex: signedOffer.body.hashLockHex,
      hMasterHex: enc.h_master_hex,
      eHex: signedOffer.body.wrappedKeyHex,
      piWrapHex: signedOffer.body.piWrapHex,
    });
    if (!zkOk) throw new Error('PQ pi_wrap proof invalid');
    console.log('    ✓ ML-KEM-768 opened, ML-DSA-65 verified, PQ KKW pi_wrap verified!');

    // 4. Fund P2SH32 HashLockEscrow directly on BCH Chipnet (using confirmed input so 0-conf DSProof passes!)
    const escrow = createHashLockEscrow(provider, {
      buyerPubkey: funder.publicKey,
      sellerPubkey: sellerHot.publicKey,
      hashLock: signedOffer.body.hashLockHex,
      refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
    });
    console.log(`2/5 Funding P2SH32 HashLockEscrow on Chipnet: ${escrow.address}`);

    const fundTx = await buildFundEscrowTx({
      provider,
      buyerPrivateKey: funder.privateKey,
      buyerUtxos: initialUtxos,
      buyerChangeAddress: funder.p2pkhAddress,
      escrowAddress: escrow.address,
      amountSats: BigInt(priceSats),
      feeRateSatsPerByte: 1.5,
    }).send();
    console.log(`    ✓ Escrow funded on Chipnet! txid: ${fundTx.txid}`);

    // Brief pause for Fulcrum to index the new mempool UTXO
    await new Promise((r) => setTimeout(r, 1500));

    // 5. Seller daemon verifies 0-conf DSProof + confirmed inputs, then broadcasts claim() on Chipnet!
    console.log('3/5 Seller daemon running live 0-conf DSProof check (3.5s) & broadcasting claim()...');
    const claimResp = await fetch(`${daemon.baseUrl}/escrow`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        offerId: signedOffer.body.offerId,
        buyerPubkeyHex: funder.publicKeyHex,
        escrowTxId: fundTx.txid,
      }),
    });
    const claimJson = (await claimResp.json()) as {
      status?: string;
      claimTxId?: string;
      claimTxHex?: string;
      error?: string;
    };
    if (!claimResp.ok || claimJson.status !== 'claimed' || !claimJson.claimTxHex) {
      throw new Error(`Seller claim failed (${claimResp.status}): ${JSON.stringify(claimJson)}`);
    }
    console.log(`    ✓ Seller claimed to cold payout (${wallet.sellerColdAddress})! txid: ${claimJson.claimTxId}`);

    // 6. Buyer fetches raw claim tx straight from Chipnet Electrum, extracts preimage, unwraps & decrypts!
    console.log('4/5 Fetching claim tx back from Chipnet & decrypting archive...');
    const onChainClaimHex = await provider.getRawTransaction(claimJson.claimTxId!);
    const preimage = extractPreimageFromClaimTx(onChainClaimHex, signedOffer.body.hashLockHex);
    if (!preimage) throw new Error('Failed to extract preimage from Chipnet claim tx');

    const dlBytes = new Uint8Array(
      await (await fetch(listingBody.archive.mirrors[0])).arrayBuffer(),
    );
    const kMaster = await pqCrypto.unwrapKey(
      signedOffer.body.wrappedKeyHex,
      Buffer.from(preimage).toString('hex'),
      enc.h_master_hex,
    );
    const decrypted = await pqCrypto.decryptArchive(dlBytes, kMaster);
    const decryptedStr = new TextDecoder().decode(decrypted.plaintext);
    if (decryptedStr !== new TextDecoder().decode(secretPayload)) {
      throw new Error('Decrypted payload mismatch!');
    }
    console.log('    ✓ Archive decrypted byte-for-byte from live Chipnet preimage!');

    // 7. Broadcast live OP_RETURN HWK1 listing anchor + storefront fee tx on Chipnet & verify via indexer!
    console.log('5/5 Broadcasting live OP_RETURN HWK1 anchor + storefront fee tx on Chipnet...');
    await new Promise((r) => setTimeout(r, 1000));
    const changeUtxos = await provider.getUtxos(funder.p2pkhAddress);
    const listingSha256 = sha256Hex(canonicalJson(signedListing));
    const anchorTx = await buildAnchorTx({
      provider,
      sellerPrivateKey: funder.privateKey,
      sellerUtxos: changeUtxos,
      changeAddress: funder.p2pkhAddress,
      anchor: {
        creatorIdPrefixHex: wallet.creatorIdentity.creator_id_prefix_hex,
        listingSha256Hex: listingSha256,
      },
      storefrontFees: [{ address: wallet.storefrontFeeAddress, amountSats: 2_000n }],
      feeRateSatsPerByte: 1.5,
    }).send();

    const idxRes = await fetch(`${indexer.baseUrl}/api/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        signedListing,
        anchorTxHex: anchorTx.hex,
        anchorTxId: anchorTx.txid,
      }),
    });
    if (!idxRes.ok) {
      throw new Error(`Indexer rejected live anchor: ${await idxRes.text()}`);
    }
    console.log(`    ✓ OP_RETURN HWK1 anchor + storefront fee verified & indexed! txid: ${anchorTx.txid}`);

    console.log('\n================ LIVE CHIPNET SWAP SUCCEEDED ================');
    console.log(`Escrow Address:   ${escrow.address}`);
    console.log(`Funding Tx:       ${fundTx.txid}`);
    console.log(`Claim Tx (0conf): ${claimJson.claimTxId}`);
    console.log(`Anchor Tx (HWK1): ${anchorTx.txid}`);
    console.log(`Cold Payout Addr: ${wallet.sellerColdAddress}`);
    console.log(`Decrypted Text:   ${decryptedStr.split('\n')[0]}`);
  } finally {
    await daemon.close();
    await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

const cmd = process.argv[2] ?? 'status';
if (cmd === 'run') {
  await cmdRun();
} else {
  await cmdStatus();
}
