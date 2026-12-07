import type { RemoteSignedListingRow } from './liveApi';
import {
  INDEXER_URL,
  fetchRandomSamplesLive,
  publishRandomSamplesLive,
  uploadOpaqueBlobLive,
  type LiveRandomSampleRevealEntry,
  type LiveSignedRandomSampleSet,
} from './liveApi';
import {
  assignSliceFileGroups,
  guessPreviewMimeType,
  selectRandomSampleSlicesBrowser,
} from './randomSampling';
import { canonicalJson, resolveListingMasterKeyHex, type SellerVault } from './sellerVault';
import { hexToBytes, wasmCrypto } from './wasmCrypto';

export type RandomSampleRevealResult = 'ready' | 'awaiting_block' | 'published';

/** Reveal exactly the slices selected by the listing's confirmed BCH anchor block. */
export async function revealRandomSamplesForListing(
  vault: SellerVault,
  row: RemoteSignedListingRow,
): Promise<RandomSampleRevealResult> {
  const body = row.signedListing.body;
  const spec = body.randomSampling;
  if (!spec) throw new Error('Random sampling is not enabled on this listing.');
  if (row.creatorId !== vault.identity.creator_id) {
    throw new Error('This listing belongs to a different seller identity.');
  }
  const kMasterHex = await resolveListingMasterKeyHex(
    vault,
    row.listingId,
    body.masterKeyCommitment,
  );
  if (!kMasterHex) {
    throw new Error('K_master is missing from this Seller Vault. Restore your seller backup to reveal samples.');
  }

  const current = await fetchRandomSamplesLive(row.listingId);
  if (current.sampleSet) return 'ready';
  const anchor = current.anchorBlock;
  if (!anchor.confirmed || !anchor.anchorBlockHash || !anchor.anchorBlockHeight) {
    return 'awaiting_block';
  }

  const artifacts = body.artifacts ?? [];
  const fileGroups = assignSliceFileGroups(spec.sliceArtifactIds, spec.fileStatuses);
  const selected = selectRandomSampleSlicesBrowser({
    anchorBlockHash: anchor.anchorBlockHash,
    listingId: row.listingId,
    slices: spec.sliceArtifactIds.map((id, idx) => {
      const artifact = artifacts.find((item) => item.id === id);
      if (!artifact) throw new Error(`Committed slice ${id} is missing from artifacts[].`);
      return {
        id,
        plaintextSizeBytes: artifact.plaintextSizeBytes,
        fileGroup: fileGroups[idx],
      };
    }),
    sampleCount: spec.sampleCount,
    selectionMode: spec.selectionMode,
  });
  if (
    JSON.stringify(selected.map((item) => [item.artifactId, item.sliceIndex])) !==
    JSON.stringify((current.selectedSlices ?? []).map((item) => [item.artifactId, item.sliceIndex]))
  ) {
    throw new Error('Storefront returned a different block-hash selection. Refusing to reveal seller-chosen slices.');
  }

  const samples: LiveRandomSampleRevealEntry[] = [];
  for (const pick of selected) {
    const artifact = artifacts.find((item) => item.id === pick.artifactId)!;
    const proof = await wasmCrypto.proveSample(kMasterHex, artifact.id, artifact.keySaltHex);
    const stored = await uploadOpaqueBlobLive(new Blob([new Uint8Array(hexToBytes(proof.pi_sample_hex))]));
    samples.push({
      artifactId: artifact.id,
      sliceIndex: pick.sliceIndex,
      title: artifact.label,
      mimeType: guessPreviewMimeType(artifact.filename),
      tag16Hex: proof.tag16_hex,
      kItemHex: proof.k_item_hex,
      piSampleSha256: stored.sha256,
      piSampleMirrors: [`${INDEXER_URL}/blobs/${stored.sha256}`],
    });
  }

  const revealBody: LiveSignedRandomSampleSet['body'] = {
    version: 1,
    listingId: row.listingId,
    // Artifacts are immutable from revision 1; later metadata revisions must not invalidate samples.
    revision: 1,
    anchorBlockHash: anchor.anchorBlockHash,
    anchorBlockHeight: anchor.anchorBlockHeight,
    samples,
    createdAt: new Date().toISOString(),
  };
  const { signature_hex } = await wasmCrypto.sign(
    vault.identity.public_key_hex,
    vault.identity.secret_key_hex,
    new TextEncoder().encode(`hashwick:random-samples:v1\n${canonicalJson(revealBody)}`),
  );
  const signed: LiveSignedRandomSampleSet = {
    body: revealBody,
    creatorPublicKeyHex: vault.identity.public_key_hex,
    signatureHex: signature_hex,
  };
  await publishRandomSamplesLive(signed);
  return 'published';
}
