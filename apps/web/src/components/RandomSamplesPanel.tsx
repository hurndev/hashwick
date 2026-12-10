import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Clock3, Loader2, ShieldCheck, Shuffle } from 'lucide-react';
import type { Listing } from '../data/catalog';
import {
  INDEXER_URL,
  fetchBlobWithMirrorsAndResume,
  fetchRandomSamplesLive,
  type LiveRandomSampleResponse,
} from '../lib/liveApi';
import {
  assignSliceFileGroups,
  computeSampleFilePosition,
  extractSafeReadableBlocks,
  guessPreviewMimeType,
  resolveSliceSourceFilenames,
  selectRandomSampleSlicesBrowser,
} from '../lib/randomSampling';
import { canonicalJson } from '../lib/sellerVaultStorage';
import { getActiveChain } from '../lib/chainConfig';
import { bytesToHex, computeItemTag16Hex, wasmCrypto } from '../lib/wasmCrypto';
import { SamplePreviewList, type RenderableRandomSample } from './SamplePreviewList';

export const RandomSamplesPanel: React.FC<{ listing: Listing }> = ({ listing }) => {
  const spec = listing.randomSampling;
  const [response, setResponse] = useState<LiveRandomSampleResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [samples, setSamples] = useState<RenderableRandomSample[]>([]);
  const objectUrls = useRef<string[]>([]);

  const load = async () => {
    if (!spec) return;
    setLoading(true);
    setError(null);
    try {
      setResponse(await fetchRandomSamplesLive(listing.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const urls = objectUrls.current;
    void load();
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
    // The sampling commitment identifies one immutable listing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listing.id]);

  const verifyAll = async () => {
    if (!spec) return;
    setWorking(true);
    setError(null);
    try {
      const latest = await fetchRandomSamplesLive(listing.id);
      setResponse(latest);
      const { sampleSet, anchorBlock } = latest;
      if (!sampleSet || !anchorBlock.anchorBlockHash || !anchorBlock.anchorBlockHeight) {
        throw new Error('The seller has not published the block-hash-selected sample proofs yet.');
      }
      if (
        sampleSet.body.listingId !== listing.id ||
        sampleSet.body.revision !== 1 ||
        sampleSet.body.anchorBlockHash !== anchorBlock.anchorBlockHash ||
        sampleSet.body.anchorBlockHeight !== anchorBlock.anchorBlockHeight ||
        sampleSet.creatorPublicKeyHex.length === 0
      ) {
        throw new Error('The signed sample set does not match this listing and anchor block.');
      }
      const signed = await wasmCrypto.verifySignature(
        sampleSet.creatorPublicKeyHex,
        new TextEncoder().encode(
          `hashwick:random-samples:v1\n${canonicalJson(sampleSet.body)}`,
        ),
        sampleSet.signatureHex,
      );
      if (!signed.valid || signed.creator_id !== listing.creatorId) {
        throw new Error('The random sample set has an invalid creator signature.');
      }

      const fileGroups = assignSliceFileGroups(spec.sliceArtifactIds, spec.fileStatuses);
      const sourceFilenameBySliceId = resolveSliceSourceFilenames(
        spec.sliceArtifactIds,
        spec.fileStatuses,
        spec.containerFormat === 'bundle' ? undefined : spec.originalFilename,
      );
      const sliceInputs = spec.sliceArtifactIds.map((id, idx) => {
        const artifact = listing.artifacts?.find((item) => item.id === id);
        if (!artifact) throw new Error(`Committed slice ${id} is missing.`);
        return {
          id,
          plaintextSizeBytes: artifact.plaintextSizeBytes,
          fileGroup: fileGroups[idx],
        };
      });
      const selected = selectRandomSampleSlicesBrowser({
        anchorBlockHash: anchorBlock.anchorBlockHash,
        listingId: listing.id,
        slices: sliceInputs,
        sampleCount: spec.sampleCount,
        selectionMode: spec.selectionMode,
      });
      if (sampleSet.body.samples.length !== selected.length) {
        throw new Error(`Expected ${selected.length} random samples, received ${sampleSet.body.samples.length}.`);
      }

      const verified: RenderableRandomSample[] = [];
      for (let index = 0; index < selected.length; index += 1) {
        const expected = selected[index];
        const sample = sampleSet.body.samples[index];
        if (sample.artifactId !== expected.artifactId || sample.sliceIndex !== expected.sliceIndex) {
          throw new Error(
            `Sample ${index + 1} was not selected by the ${getActiveChain() === 'kaspa' ? 'Kaspa' : 'BCH'} block hash.`,
          );
        }
        const artifact = listing.artifacts?.find((item) => item.id === sample.artifactId);
        if (!artifact) throw new Error(`Sample ${index + 1} is not a committed artifact.`);
        const tag16Hex = computeItemTag16Hex(artifact.id, artifact.keySaltHex);
        if (tag16Hex !== sample.tag16Hex.toLowerCase()) {
          throw new Error(`${sample.title}: item tag does not match its committed salt.`);
        }
        const proof = await fetchBlobWithMirrorsAndResume(
          sample.piSampleMirrors?.length
            ? sample.piSampleMirrors
            : [`${INDEXER_URL}/blobs/${sample.piSampleSha256}`],
          sample.piSampleSha256,
        );
        const proofValid = await wasmCrypto.verifySample({
          hMasterHex: listing.protocol.masterKeyCommitment,
          tag16Hex,
          kItemHex: sample.kItemHex,
          piSampleHex: bytesToHex(new Uint8Array(await proof.blob.arrayBuffer())),
        });
        if (!proofValid) throw new Error(`${sample.title}: pi_sample proof verification failed.`);

        const encrypted = await fetchBlobWithMirrorsAndResume(
          artifact.mirrors,
          artifact.ciphertextSha256,
        );
        const decrypted = await wasmCrypto.decryptArchiveStream(
          encrypted.blob,
          sample.kItemHex,
          undefined,
          artifact.plaintextSha256,
        );
        const plainBytes = new Uint8Array(await decrypted.blob.arrayBuffer());
        await decrypted.dispose();

        // Derive the preview type from the signed artifact filename so a seller cannot spoof it.
        const mimeType = guessPreviewMimeType(artifact.filename);
        const previewBlob = new Blob([plainBytes], { type: mimeType });
        let objectUrl: string | undefined;
        let downloadUrl: string | undefined;
        let text: RenderableRandomSample['text'];
        let plainText: string | undefined;
        if (mimeType === 'text/html') {
          text = extractSafeReadableBlocks(new TextDecoder('utf-8').decode(plainBytes));
        } else if (mimeType === 'text/plain') {
          plainText = new TextDecoder('utf-8').decode(plainBytes);
        } else if (
          mimeType.startsWith('image/') ||
          mimeType.startsWith('audio/') ||
          mimeType.startsWith('video/') ||
          mimeType === 'application/pdf'
        ) {
          objectUrl = URL.createObjectURL(previewBlob);
          objectUrls.current.push(objectUrl);
        } else {
          downloadUrl = URL.createObjectURL(previewBlob);
          objectUrls.current.push(downloadUrl);
        }

        verified.push({
          artifactId: sample.artifactId,
          title: sample.title,
          sourceFilename: sourceFilenameBySliceId.get(sample.artifactId),
          mimeType,
          filename: artifact.filename,
          sizeBytes: plainBytes.byteLength,
          position: computeSampleFilePosition(sliceInputs, sample.artifactId),
          text,
          plainText,
          objectUrl,
          downloadUrl,
        });
      }
      setSamples(verified);
    } catch (err) {
      setSamples([]);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorking(false);
    }
  };

  if (!spec) return null;
  const status = response?.sampleSet
    ? 'ready'
    : response?.anchorBlock.confirmed
      ? 'awaiting_reveal'
      : 'awaiting_block';
  const scopeLabel =
    spec.containerFormat === 'bundle'
      ? spec.originalFilename.endsWith('.zip')
        ? 'the compatible files'
        : spec.originalFilename
      : spec.originalFilename;

  const unsupportedFiles = (spec.fileStatuses ?? []).filter(
    (f) => !f.sampled && f.kind === 'unsupported',
  );

  return (
    <section className="rounded-2xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)]/20 p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-verified)]">
            <Shuffle className="h-4 w-4" />
            Random samples
          </h3>
          <p className="text-sm text-[var(--hw-ink-muted)]">
            {spec.sampleCount} {spec.sampleCount === 1 ? 'sample' : 'samples'} selected from {scopeLabel}
          </p>
        </div>
        {status !== 'ready' && (
          <span className="text-sm text-[var(--hw-ink-faint)]">
            {status === 'awaiting_reveal'
              ? 'Block confirmed · waiting for seller proofs'
              : 'Waiting for anchor confirmation'}
          </span>
        )}
      </div>

      {response?.anchorBlock.anchorBlockHash && (
        <div className="text-sm text-[var(--hw-ink-faint)] break-all">
          Randomness derived from{' '}
          {response.anchorBlock.anchorBlockHeight !== null
            ? `Block ${response.anchorBlock.anchorBlockHeight}`
            : 'block'}{' '}
          (<span className="font-mono-code">{response.anchorBlock.anchorBlockHash}</span>)
        </div>
      )}

      {unsupportedFiles.length > 0 && (
        <p className="text-sm text-[var(--hw-ink-faint)]">
          Excluded: {unsupportedFiles.map((f) => f.filename).join(', ')}
        </p>
      )}

      {error && <p className="text-sm text-[var(--hw-warning)]">{error}</p>}

      {samples.length === 0 ? (
        <button
          type="button"
          disabled={working || loading || status !== 'ready'}
          onClick={() => void verifyAll()}
          className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] disabled:opacity-50 cursor-pointer"
        >
          {working || loading ? <Loader2 className="h-4 w-4 animate-spin" /> : status === 'ready' ? <ShieldCheck className="h-4 w-4" /> : <Clock3 className="h-4 w-4" />}
          {working
            ? 'Verifying selection, signatures & ZK proofs…'
            : status === 'ready'
              ? 'Verify & view random samples'
              : status === 'awaiting_reveal'
                ? 'Proofs not published yet'
                : 'Samples chosen after confirmation'}
        </button>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-verified)]">
            <CheckCircle2 className="h-4 w-4" />
            Signature, block-hash selection, ZK proofs and plaintext hashes verified locally
          </div>
          <SamplePreviewList samples={samples} />
        </div>
      )}
    </section>
  );
};
