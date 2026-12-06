import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Clock3, Loader2, ShieldCheck, Shuffle } from 'lucide-react';
import type { Listing } from '../data/catalog';
import {
  INDEXER_URL,
  fetchBlobWithMirrorsAndResume,
  fetchRandomSamplesLive,
  type LiveRandomSampleResponse,
} from '../lib/liveApi';
import { extractSafeReadableBlocks, selectRandomSampleSlicesBrowser } from '../lib/randomSampling';
import { canonicalJson } from '../lib/sellerVault';
import { bytesToHex, computeItemTag16Hex, wasmCrypto } from '../lib/wasmCrypto';

interface VerifiedRandomSample {
  artifactId: string;
  title: string;
  mimeType: string;
  filename: string;
  text?: ReturnType<typeof extractSafeReadableBlocks>;
  objectUrl?: string;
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
        let objectUrl: string | undefined;
        let text: VerifiedRandomSample['text'];
        if (sample.mimeType === 'text/html') {
          text = extractSafeReadableBlocks(await decrypted.blob.text());
        } else if (sample.mimeType.startsWith('image/')) {
          objectUrl = URL.createObjectURL(new Blob([decrypted.blob], { type: sample.mimeType }));
          objectUrls.current.push(objectUrl);
        }
        await decrypted.dispose();
        verified.push({
          artifactId: sample.artifactId,
          title: sample.title,
          mimeType: sample.mimeType,
          filename: artifact.filename,
          text,
          objectUrl,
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

  return (
    <section className="rounded-2xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)]/20 p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-verified)]">
            <Shuffle className="h-4 w-4" />
            Block-hash random samples
          </h3>
          <p className="text-sm text-[var(--hw-ink-muted)]">
            {spec.sampleCount} slices selected from the first {spec.spoilerWindowPercent}% of {spec.originalFilename} by the confirmed BCH anchor block—not by the seller.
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
              {sample.objectUrl && <img src={sample.objectUrl} alt={sample.title} className="max-h-[36rem] rounded-lg border border-[var(--hw-border)]" />}
            </article>
          ))}
        </div>
      )}
    </section>
  );
};
