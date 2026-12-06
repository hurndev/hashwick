import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Clock3, Download, Loader2, ShieldCheck, Shuffle } from 'lucide-react';
import type { Listing } from '../data/catalog';
import { formatFileSize } from '../lib/format';
import {
  INDEXER_URL,
  fetchBlobWithMirrorsAndResume,
  fetchRandomSamplesLive,
  type LiveRandomSampleResponse,
} from '../lib/liveApi';
import {
  extractSafeReadableBlocks,
  guessPreviewMimeType,
  selectRandomSampleSlicesBrowser,
} from '../lib/randomSampling';
import { canonicalJson } from '../lib/sellerVault';
import { bytesToHex, computeItemTag16Hex, wasmCrypto } from '../lib/wasmCrypto';

interface VerifiedRandomSample {
  artifactId: string;
  title: string;
  mimeType: string;
  filename: string;
  sizeBytes: number;
  text?: ReturnType<typeof extractSafeReadableBlocks>;
  plainText?: string;
  objectUrl?: string;
  downloadUrl?: string;
}

export const RandomSamplesPanel: React.FC<{ listing: Listing }> = ({ listing }) => {
  const spec = listing.randomSampling;
  const [response, setResponse] = useState<LiveRandomSampleResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [samples, setSamples] = useState<VerifiedRandomSample[]>([]);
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

      const selected = selectRandomSampleSlicesBrowser({
        anchorBlockHash: anchorBlock.anchorBlockHash,
        listingId: listing.id,
        slices: spec.sliceArtifactIds.map((id) => {
          const artifact = listing.artifacts?.find((item) => item.id === id);
          if (!artifact) throw new Error(`Committed slice ${id} is missing.`);
          return { id, plaintextSizeBytes: artifact.plaintextSizeBytes };
        }),
        sampleCount: spec.sampleCount,
        spoilerWindowPercent: spec.spoilerWindowPercent,
      });
      if (sampleSet.body.samples.length !== selected.length) {
        throw new Error(`Expected ${selected.length} random samples, received ${sampleSet.body.samples.length}.`);
      }

      const verified: VerifiedRandomSample[] = [];
      for (let index = 0; index < selected.length; index += 1) {
        const expected = selected[index];
        const sample = sampleSet.body.samples[index];
        if (sample.artifactId !== expected.artifactId || sample.sliceIndex !== expected.sliceIndex) {
          throw new Error(`Sample ${index + 1} was not selected by the BCH block hash.`);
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
        let text: VerifiedRandomSample['text'];
        let plainText: string | undefined;
        if (mimeType === 'text/html') {
          text = extractSafeReadableBlocks(new TextDecoder('utf-8').decode(plainBytes));
        } else if (mimeType === 'text/plain') {
          plainText = new TextDecoder('utf-8').decode(plainBytes);
        } else if (mimeType.startsWith('image/')) {
          objectUrl = URL.createObjectURL(previewBlob);
          objectUrls.current.push(objectUrl);
        } else {
          downloadUrl = URL.createObjectURL(previewBlob);
          objectUrls.current.push(downloadUrl);
        }

        verified.push({
          artifactId: sample.artifactId,
          title: sample.title,
          mimeType,
          filename: artifact.filename,
          sizeBytes: plainBytes.byteLength,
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
        ? 'the committed files'
        : spec.originalFilename
      : spec.originalFilename;

  return (
    <section className="rounded-2xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)]/20 p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-verified)]">
            <Shuffle className="h-4 w-4" />
            Block-hash random samples
          </h3>
          <p className="text-sm text-[var(--hw-ink-muted)]">
            {spec.sampleCount} slices selected from the first {spec.spoilerWindowPercent}% of {scopeLabel} by the confirmed BCH anchor block—not by the seller.
          </p>
        </div>
        <span className="text-sm text-[var(--hw-ink-faint)]">
          {status === 'ready'
            ? `${response?.sampleSet?.body.samples.length ?? 0} proofs published`
            : status === 'awaiting_reveal'
              ? 'Block confirmed · waiting for seller proofs'
              : 'Waiting for anchor confirmation'}
        </span>
      </div>

      {response?.anchorBlock.anchorBlockHash && (
        <div className="font-mono-code text-sm break-all text-[var(--hw-ink-faint)]">
          Block {response.anchorBlock.anchorBlockHeight} · {response.anchorBlock.anchorBlockHash}
        </div>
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
              ? 'Verify & read random samples'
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
          {samples.map((sample) => (
            <article key={sample.artifactId} className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-3">
              <div className="text-sm font-semibold text-[var(--hw-ink)]">{sample.title}</div>
              {sample.text && (
                <div className="max-h-80 overflow-auto space-y-2 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                  {sample.text.map((block, index) => block.kind === 'heading' ? (
                    <h4 key={index} className="text-base font-semibold text-[var(--hw-ink)]">{block.text}</h4>
                  ) : (
                    <p key={index} className={block.kind === 'quote' ? 'border-l-2 border-[var(--hw-border-strong)] pl-3 italic' : ''}>{block.text}</p>
                  ))}
                </div>
              )}
              {sample.plainText && (
                <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] p-3 font-mono-code text-sm text-[var(--hw-ink-muted)]">
                  {sample.plainText}
                </pre>
              )}
              {sample.objectUrl && <img src={sample.objectUrl} alt={sample.title} className="max-h-[36rem] rounded-lg border border-[var(--hw-border)]" />}
              {sample.downloadUrl && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2.5">
                  <span className="text-sm text-[var(--hw-ink-muted)]">
                    Binary sample · {formatFileSize(sample.sizeBytes)} · block-hash selected
                  </span>
                  <a
                    href={sample.downloadUrl}
                    download={sample.filename}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] px-3 py-1.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)]"
                  >
                    <Download className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
                    Save sample
                  </a>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
};
