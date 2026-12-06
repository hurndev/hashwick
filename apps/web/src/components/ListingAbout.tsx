import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Flag,
  Loader2,
  Lock,
  MessageSquareReply,
  Pause,
  Play,
  ShieldCheck,
} from 'lucide-react';
import type { Listing, ProvableSampleItem } from '../data/catalog';
import {
  fetchBlobWithMirrorsAndResume,
  fetchDefectReportsLive,
  submitSellerReportReplyLive,
  type LiveDefectReport,
} from '../lib/liveApi';
import { buildSignedSellerReportReply, loadSellerVault } from '../lib/sellerVault';
import { computeItemTag16Hex, wasmCrypto } from '../lib/wasmCrypto';
import { CopyableHash } from './CopyableHash';
import { RandomSamplesPanel } from './RandomSamplesPanel';

function formatPreviewBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const ListingAbout: React.FC<{ listing: Listing }> = ({ listing }) => {
  const [showProofs, setShowProofs] = useState(false);
  const [playingTrack, setPlayingTrack] = useState<number | null>(null);
  const [trackProgress, setTrackProgress] = useState(0);
  const [reports, setReports] = useState<LiveDefectReport[]>([]);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [replyBusyKey, setReplyBusyKey] = useState<string | null>(null);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [sampleState, setSampleState] = useState<
    Record<
      string,
      {
        status: 'loading' | 'verified' | 'error';
        verifyMs?: number;
        objectUrl?: string;
        textPreview?: string;
        error?: string;
      }
    >
  >({});

  useEffect(() => {
    let active = true;
    void fetchDefectReportsLive(listing.id).then((list) => {
      if (active) setReports(list);
    });
    return () => {
      active = false;
    };
  }, [listing.id, listing.defectReportCount]);

  const sellerVault = loadSellerVault();
  const isListingCreator = sellerVault?.identity.creator_id === listing.creatorId;

  const handleSubmitReply = async (report: LiveDefectReport) => {
    if (!sellerVault || !isListingCreator) return;
    const key = `${report.escrowTxId}:${report.escrowVout}`;
    const text = replyDrafts[key]?.trim();
    if (!text) return;
    setReplyBusyKey(key);
    setReplyError(null);
    try {
      const signedReply = await buildSignedSellerReportReply(sellerVault, {
        listingId: listing.id,
        escrowTxId: report.escrowTxId,
        escrowVout: report.escrowVout,
        replyText: text,
      });
      await submitSellerReportReplyLive(signedReply);
      setReplyDrafts((prev) => ({ ...prev, [key]: '' }));
      const refreshed = await fetchDefectReportsLive(listing.id);
      setReports(refreshed);
    } catch (err) {
      setReplyError(err instanceof Error ? err.message : String(err));
    } finally {
      setReplyBusyKey(null);
    }
  };

  useEffect(() => {
    return () => {
      Object.values(sampleState).forEach((entry) => {
        if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
      });
    };
  }, [sampleState]);

  const handleVerifySample = async (sample: ProvableSampleItem) => {
    const artifact = listing.artifacts?.find((a) => a.id === sample.artifactId);
    if (!artifact || !artifact.mirrors[0]) {
      setSampleState((prev) => ({
        ...prev,
        [sample.artifactId]: {
          status: 'error',
          error: 'Committed artifact mirror not found for this sample.',
        },
      }));
      return;
    }
    setSampleState((prev) => ({
      ...prev,
      [sample.artifactId]: { status: 'loading' },
    }));
    try {
      // Recompute tag16 client-side from committed (artifact.id, artifact.keySaltHex)
      // rather than trusting seller-supplied tag16Hex blindly.
      const recomputedTag16Hex = computeItemTag16Hex(artifact.id, artifact.keySaltHex);
      if (recomputedTag16Hex.toLowerCase() !== sample.tag16Hex.toLowerCase()) {
        throw new Error('Sample tag16 does not match committed artifact ID and salt.');
      }
      const t0 = performance.now();
      const valid = await wasmCrypto.verifySample({
        hMasterHex: listing.protocol.masterKeyCommitment,
        tag16Hex: recomputedTag16Hex,
        kItemHex: sample.kItemHex,
        piSampleHex: sample.piSampleHex,
      });
      const verifyMs = Math.round(performance.now() - t0);
      if (!valid) {
        throw new Error('2-block pi_sample ZK proof failed verification against h_master!');
      }
      const { blob: ctBlob } = await fetchBlobWithMirrorsAndResume(
        artifact.mirrors,
        artifact.ciphertextSha256,
      );
      const decrypted = await wasmCrypto.decryptArchiveStream(
        ctBlob,
        sample.kItemHex,
        undefined,
        artifact.plaintextSha256,
      );
      const typedBlob = new Blob([decrypted.blob], { type: sample.mimeType });
      await decrypted.dispose();
      const objectUrl = URL.createObjectURL(typedBlob);
      const textPreview =
        sample.mimeType.startsWith('text/') && typedBlob.size <= 64 * 1024
          ? await typedBlob.text()
          : undefined;
      setSampleState((prev) => ({
        ...prev,
        [sample.artifactId]: { status: 'verified', verifyMs, objectUrl, textPreview },
      }));
    } catch (err) {
      setSampleState((prev) => ({
        ...prev,
        [sample.artifactId]: {
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  useEffect(() => {
    if (playingTrack === null) return;
    const timer = window.setInterval(() => {
      setTrackProgress((previous) => (previous >= 100 ? 0 : previous + 2));
    }, 180);
    return () => window.clearInterval(timer);
  }, [playingTrack]);

  return (
    <div className="space-y-6">
          {/* About This Release */}
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-4">
            <h3 className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
              About
            </h3>
            <p className="text-sm sm:text-[15px] leading-relaxed text-[var(--hw-ink-muted)]">
              {listing.description}
            </p>

            {!listing.randomSampling && listing.artifacts && listing.artifacts.length > 0 && (
              <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/60 p-4 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                    Included files ({listing.artifacts.length})
                  </span>
                  <span className="text-sm text-[var(--hw-ink-faint)]">
                    Immutable · SHA-256 committed
                  </span>
                </div>
                <div className="divide-y divide-[var(--hw-border)]">
                  {listing.artifacts.map((artifact) => (
                    <div
                      key={artifact.id}
                      className="py-2.5 flex flex-wrap items-center justify-between gap-2"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="rounded-full px-2.5 py-0.5 text-sm font-semibold bg-[var(--hw-surface)] border border-[var(--hw-border)] text-[var(--hw-ink)] shrink-0">
                          {artifact.label}
                        </span>
                        <span className="font-mono-code text-sm text-[var(--hw-ink-muted)] truncate">
                          {artifact.filename}
                        </span>
                      </div>
                      <span className="font-mono-code text-sm text-[var(--hw-ink-faint)] shrink-0">
                        {formatPreviewBytes(artifact.plaintextSizeBytes)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <RandomSamplesPanel listing={listing} />

            {listing.provableSamples && listing.provableSamples.length > 0 && (
              <div className="rounded-xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)]/20 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-verified)]">
                    <ShieldCheck className="h-4 w-4" />
                    Provable samples (pi_sample ZK)
                  </span>
                  <span className="text-sm text-[var(--hw-ink-muted)]">
                    Decrypted directly from committed archive · zero K_master leakage
                  </span>
                </div>
                {listing.provableSamples.map((sample) => {
                  const st = sampleState[sample.artifactId];
                  const artifact = listing.artifacts?.find((a) => a.id === sample.artifactId);
                  return (
                    <div
                      key={sample.artifactId}
                      className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-3.5 space-y-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-[var(--hw-ink)]">
                            {sample.title}
                          </div>
                          {artifact && (
                            <div className="font-mono-code text-sm text-[var(--hw-ink-faint)]">
                              {artifact.filename} · {formatPreviewBytes(artifact.plaintextSizeBytes)}
                            </div>
                          )}
                        </div>
                        {st?.status === 'verified' ? (
                          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--hw-verified)]">
                            <CheckCircle2 className="h-4 w-4" />
                            pi_sample verified ({st.verifyMs} ms)
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={st?.status === 'loading'}
                            onClick={() => void handleVerifySample(sample)}
                            className="inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 disabled:opacity-60 cursor-pointer"
                          >
                            {st?.status === 'loading' ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <ShieldCheck className="h-4 w-4" />
                            )}
                            {st?.status === 'loading' ? 'Verifying & decrypting…' : 'Verify & preview'}
                          </button>
                        )}
                      </div>
                      {st?.status === 'error' && (
                        <div className="text-sm text-[var(--hw-warning)]">{st.error}</div>
                      )}
                      {st?.status === 'verified' && st.objectUrl && (
                        <div className="pt-1">
                          {sample.mimeType.startsWith('audio/') ? (
                            <audio controls src={st.objectUrl} className="w-full">
                              <track kind="captions" />
                            </audio>
                          ) : sample.mimeType.startsWith('image/') ? (
                            <img
                              src={st.objectUrl}
                              alt={sample.title}
                              className="max-h-72 rounded-lg border border-[var(--hw-border)]"
                            />
                          ) : st.textPreview ? (
                            <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] p-3 font-mono-code text-sm text-[var(--hw-ink)]">
                              {st.textPreview}
                            </pre>
                          ) : (
                            <a
                              href={st.objectUrl}
                              download={artifact?.filename ?? `${sample.artifactId}.bin`}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)]"
                            >
                              <Download className="h-4 w-4 text-[var(--hw-accent)]" />
                              Open verified sample
                            </a>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {listing.previewMedia && listing.previewMedia.length > 0 && (
              <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/60 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                    Free previews
                  </span>
                  <span className="text-sm text-[var(--hw-ink-faint)]">
                    Included in the signed listing · SHA-256 verified
                  </span>
                </div>
                {listing.previewMedia.map((preview) => (
                  <div
                    key={`${preview.title}-${preview.source.sha256}`}
                    className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-3.5 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-[var(--hw-ink)]">
                        {preview.title}
                      </span>
                      <span className="font-mono-code text-sm text-[var(--hw-ink-faint)]">
                        {formatPreviewBytes(preview.source.sizeBytes)} ·{' '}
                        {preview.source.mimeType}
                      </span>
                    </div>
                    {preview.kind === 'audio' && preview.source.url && (
                      <audio controls preload="metadata" src={preview.source.url} className="w-full">
                        <track kind="captions" />
                      </audio>
                    )}
                    {preview.kind === 'pdf' && preview.source.url && (
                      <a
                        href={preview.source.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)]"
                      >
                        <Download className="h-4 w-4 text-[var(--hw-accent)]" />
                        Open free PDF preview
                      </a>
                    )}
                    {preview.kind === 'other' && preview.source.url && (
                      <a
                        href={preview.source.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-2 text-sm font-medium text-[var(--hw-accent)] hover:underline"
                      >
                        <Download className="h-4 w-4" />
                        Open preview
                      </a>
                    )}
                  </div>
                ))}
              </div>
            )}

            {listing.previewTracks && (
              <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/60 p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                    Unencrypted Track Previews
                  </span>
                  <span className="text-sm text-[var(--hw-ink-faint)]">
                    Free to audition before paying
                  </span>
                </div>
                <div className="divide-y divide-[var(--hw-border)]">
                  {listing.previewTracks.map((track, idx) => {
                    const isPlaying = playingTrack === idx;
                    return (
                      <div
                        key={track.title}
                        className="py-2.5 flex items-center justify-between gap-3"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          {track.freePreview ? (
                            <button
                              onClick={() => {
                                setPlayingTrack(isPlaying ? null : idx);
                                setTrackProgress(0);
                              }}
                              className="h-7 w-7 rounded-full flex items-center justify-center bg-[var(--hw-ink)] text-[var(--hw-bg)] hover:bg-[var(--hw-accent)] hover:text-white transition-colors shrink-0 cursor-pointer"
                              aria-label={isPlaying ? 'Pause preview' : 'Play preview'}
                            >
                              {isPlaying ? (
                                <Pause className="h-3 w-3" />
                              ) : (
                                <Play className="h-3 w-3 ml-0.5" />
                              )}
                            </button>
                          ) : (
                            <span className="h-7 w-7 rounded-full flex items-center justify-center bg-[var(--hw-surface)] border border-[var(--hw-border)] text-[var(--hw-ink-faint)] shrink-0">
                              <Lock className="h-3 w-3" />
                            </span>
                          )}
                          <div className="min-w-0">
                            <div className="text-sm font-medium text-[var(--hw-ink)] truncate">
                              {track.title}
                            </div>
                            {isPlaying && (
                              <div className="mt-1 h-1 w-36 rounded-full bg-[var(--hw-border)] overflow-hidden">
                                <div
                                  className="h-full bg-[var(--hw-accent)] transition-all duration-150"
                                  style={{ width: `${trackProgress}%` }}
                                />
                              </div>
                            )}
                          </div>
                        </div>
                        <span className="font-mono-code text-sm text-[var(--hw-ink-faint)]">
                          {track.duration}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {listing.previewExcerpt && (
              <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/60 p-4 space-y-2">
                <span className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                  Unencrypted Sample Preview
                </span>
                <pre className="whitespace-pre-wrap font-mono-code text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                  {listing.previewExcerpt}
                </pre>
              </div>
            )}
          </div>

          {/* Buyer-verified defect reports & signed creator replies */}
          {reports.length > 0 && (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="inline-flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                  <Flag className="h-4 w-4 text-[var(--hw-warning)]" />
                  Buyer reports ({reports.length})
                </h3>
                <span className="text-sm text-[var(--hw-ink-faint)]">
                  Verified proof-of-purchase only · published {listing.publishedAt}
                </span>
              </div>
              {replyError && (
                <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3.5 py-2 text-sm text-[var(--hw-warning)]">
                  {replyError}
                </div>
              )}
              <div className="space-y-3">
                {reports.map((report) => {
                  const key = `${report.escrowTxId}:${report.escrowVout}`;
                  return (
                    <div
                      key={key}
                      className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-full px-2.5 py-0.5 text-sm font-semibold bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]">
                            {report.reason.replace('_', ' ')}
                          </span>
                          {report.fraudProofVerified && (
                            <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-sm font-bold bg-[var(--hw-warning)] text-[#09090d]">
                              <AlertTriangle className="h-3.5 w-3.5" />
                              Mathematically Verified Fraud Proof
                            </span>
                          )}
                        </div>
                        <span className="font-mono-code text-sm text-[var(--hw-ink-faint)]">
                          {new Date(report.createdAt).toLocaleDateString()}
                        </span>
                      </div>
                      <p className="text-sm text-[var(--hw-ink)] leading-relaxed">{report.details}</p>

                      {report.sellerReply && (
                        <div className="rounded-xl border border-[var(--hw-verified)]/25 bg-[var(--hw-verified-soft)]/20 p-3 space-y-1">
                          <div className="flex items-center justify-between gap-2 text-sm font-semibold text-[var(--hw-verified)]">
                            <span className="inline-flex items-center gap-1.5">
                              <MessageSquareReply className="h-3.5 w-3.5" />
                              Signed creator reply (ML-DSA-65)
                            </span>
                            <span className="font-mono-code font-normal text-[var(--hw-ink-faint)]">
                              {new Date(report.sellerReply.body.createdAt).toLocaleDateString()}
                            </span>
                          </div>
                          <p className="text-sm text-[var(--hw-ink)]">
                            {report.sellerReply.body.replyText}
                          </p>
                        </div>
                      )}

                      {isListingCreator && !report.sellerReply && (
                        <div className="flex flex-col sm:flex-row gap-2 pt-1">
                          <input
                            type="text"
                            value={replyDrafts[key] ?? ''}
                            onChange={(e) =>
                              setReplyDrafts((prev) => ({ ...prev, [key]: e.target.value }))
                            }
                            placeholder="Write an ML-DSA-65 signed creator reply…"
                            className="flex-1 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-2 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                          />
                          <button
                            type="button"
                            disabled={replyBusyKey === key || !(replyDrafts[key] ?? '').trim()}
                            onClick={() => void handleSubmitReply(report)}
                            className="inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50 cursor-pointer shrink-0"
                          >
                            {replyBusyKey === key ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <MessageSquareReply className="h-3.5 w-3.5" />
                            )}
                            Post signed reply
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Expandable Cryptographic Verification Drawer */}
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] overflow-hidden">
            <button
              onClick={() => setShowProofs(!showProofs)}
              className="w-full px-5 py-4 flex items-center justify-between text-sm font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)]/50 transition-colors cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-[var(--hw-verified)]" />
                Cryptographic Metadata
              </span>
              {showProofs ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>

            {showProofs && (
              <div className="px-5 pb-5 pt-2 border-t border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/40 space-y-2.5 text-sm">
                {[
                  ['Creator ID (ML-DSA-65)', listing.creatorId, true],
                  [
                    listing.isFreeRelease ? 'Plaintext Hash SHA-256' : 'Ciphertext Hash H(C)',
                    listing.protocol.ciphertextHash,
                    true,
                  ],
                  [
                    'Key Commitment h_master',
                    listing.isFreeRelease
                      ? 'Unencrypted $0 free release'
                      : listing.protocol.masterKeyCommitment,
                    !listing.isFreeRelease,
                  ],
                  [
                    `Archive Mirrors (${(listing.protocol.mirrors?.length ?? 1)})`,
                    (listing.protocol.mirrors && listing.protocol.mirrors.length > 0
                      ? listing.protocol.mirrors
                      : [listing.protocol.ipfsCid]
                    ).join(' · '),
                    true,
                  ],
                  ['BCH OP_RETURN Anchor', listing.protocol.anchorTxId, true],
                  [
                    'Seller Endpoint',
                    listing.protocol.daemonEndpoint ?? 'Manual fulfillment',
                    Boolean(listing.protocol.daemonEndpoint),
                  ],
                  [
                    'ZK / Escrow Stack',
                    `${listing.protocol.zkProofSystem} · ${listing.protocol.escrowScript}`,
                    false,
                  ],
                ].map(([label, val, isCopyable]) => (
                  <div
                    key={String(label)}
                    className="space-y-1 py-2 border-b border-[var(--hw-border)]/60 last:border-b-0"
                  >
                    <div className="text-[var(--hw-ink-faint)] font-medium">{String(label)}</div>
                    {isCopyable ? (
                      <CopyableHash
                        value={String(val)}
                        defaultExpanded
                        expandable={false}
                        valueClassName="text-[var(--hw-ink)]"
                      />
                    ) : (
                      <span className="font-mono-code text-[var(--hw-ink)]">{String(val)}</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
    </div>
  );
};
