import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Dices, Loader2, Shuffle } from 'lucide-react';
import {
  assignSliceFileGroups,
  clampSampleCountForPackage,
  computeSampleFilePosition,
  extractSafeReadableBlocks,
  guessPreviewMimeType,
  resolveSliceSourceFilenames,
  selectRandomSampleSlicesBrowser,
  sliceFilesForRandomSampling,
  suggestSampleCountForPackage,
  type SlicedRandomSamplingPackage,
} from '../lib/randomSampling';
import { SamplePreviewList, type RenderableRandomSample } from './SamplePreviewList';

export interface SellerSampleInput {
  file: File;
  provableSample: boolean;
}

const AUTO_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;

function randomHex64(): string {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface SamplePackageAnalysis {
  fingerprint: string;
  totalSlices: number;
  maxSafe: number;
  suggestedCount: number;
}

export const RandomSamplingGuideAndPreview: React.FC<{
  files: SellerSampleInput[];
  sampleCount: number;
  enabled: boolean;
  onPackageAnalyzed?: (analysis: SamplePackageAnalysis) => void;
}> = ({ files, sampleCount, enabled, onPackageAnalyzed }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [simulatedSamples, setSimulatedSamples] = useState<RenderableRandomSample[]>([]);
  const [rollInfo, setRollInfo] = useState<{
    fileStatuses: SlicedRandomSamplingPackage['fileStatuses'];
  } | null>(null);

  const cachedPkgRef = useRef<{ fingerprint: string; pkg: SlicedRandomSamplingPackage } | null>(null);
  const onPackageAnalyzedRef = useRef(onPackageAnalyzed);
  onPackageAnalyzedRef.current = onPackageAnalyzed;
  const objectUrlsRef = useRef<string[]>([]);
  const activeRunIdRef = useRef(0);
  const lastSelectionKeyRef = useRef<string>('');

  const filesFingerprint = useMemo(
    () =>
      JSON.stringify(
        files.map((f) => [f.file.name, f.file.size, f.file.lastModified, f.provableSample]),
      ),
    [files],
  );

  const totalSampleableBytes = useMemo(
    () => files.reduce((sum, entry) => (entry.provableSample ? sum : sum + entry.file.size), 0),
    [files],
  );

  const revokeUrls = useCallback(() => {
    objectUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    objectUrlsRef.current = [];
  }, []);

  useEffect(() => {
    return () => revokeUrls();
  }, [revokeUrls]);

  const buildRollPreview = useCallback(
    (
      pkg: SlicedRandomSamplingPackage,
      targetSampleCount: number,
    ) => {
      revokeUrls();
      const effectiveSampleCount = clampSampleCountForPackage(targetSampleCount, pkg);
      const fileGroups = assignSliceFileGroups(
        pkg.slices.map((s) => s.id),
        pkg.fileStatuses,
      );
      const sourceFilenameBySliceId = resolveSliceSourceFilenames(
        pkg.slices.map((s) => s.id),
        pkg.fileStatuses,
        pkg.containerFormat === 'bundle' ? undefined : pkg.originalFilename,
      );
      const sliceInputs = pkg.slices.map((s, idx) => ({
        id: s.id,
        plaintextSizeBytes: s.bytes.byteLength,
        fileGroup: fileGroups[idx],
      }));
      let selected = selectRandomSampleSlicesBrowser({
        anchorBlockHash: randomHex64(),
        listingId: 'preview-simulation',
        slices: sliceInputs,
        sampleCount: effectiveSampleCount,
        selectionMode: 'per-file',
      });
      // Avoid repeating the exact same selection on shuffle when other combinations exist
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const key = selected.map((s) => s.artifactId).join(',');
        if (key !== lastSelectionKeyRef.current) break;
        selected = selectRandomSampleSlicesBrowser({
          anchorBlockHash: randomHex64(),
          listingId: 'preview-simulation',
          slices: sliceInputs,
          sampleCount: effectiveSampleCount,
          selectionMode: 'per-file',
        });
      }
      lastSelectionKeyRef.current = selected.map((s) => s.artifactId).join(',');

      const rendered: RenderableRandomSample[] = [];
      for (const pick of selected) {
        const slice = pkg.slices.find((s) => s.id === pick.artifactId);
        if (!slice) continue;
        const mimeType = guessPreviewMimeType(slice.filename);
        const blob = new Blob([new Uint8Array(slice.bytes)], { type: mimeType });
        let objectUrl: string | undefined;
        let downloadUrl: string | undefined;
        let text: RenderableRandomSample['text'];
        let plainText: string | undefined;

        if (mimeType === 'text/html') {
          text = extractSafeReadableBlocks(new TextDecoder('utf-8').decode(slice.bytes));
        } else if (mimeType === 'text/plain') {
          plainText = new TextDecoder('utf-8').decode(slice.bytes);
        } else if (
          mimeType.startsWith('image/') ||
          mimeType.startsWith('audio/') ||
          mimeType.startsWith('video/') ||
          mimeType === 'application/pdf'
        ) {
          objectUrl = URL.createObjectURL(blob);
          objectUrlsRef.current.push(objectUrl);
        } else {
          downloadUrl = URL.createObjectURL(blob);
          objectUrlsRef.current.push(downloadUrl);
        }

        rendered.push({
          artifactId: slice.id,
          title: slice.label,
          sourceFilename: sourceFilenameBySliceId.get(slice.id),
          mimeType,
          filename: slice.filename,
          sizeBytes: slice.bytes.byteLength,
          position: computeSampleFilePosition(sliceInputs, slice.id),
          text,
          plainText,
          objectUrl,
          downloadUrl,
        });
      }

      setSimulatedSamples(rendered);
      setRollInfo({
        fileStatuses: pkg.fileStatuses,
      });
    },
    [revokeUrls],
  );

  const runPreview = useCallback(async () => {
    if (files.length === 0) return;
    const runId = ++activeRunIdRef.current;
    setBusy(true);
    setError(null);
    try {
      let pkg =
        cachedPkgRef.current?.fingerprint === filesFingerprint ? cachedPkgRef.current.pkg : null;
      if (!pkg) {
        pkg = await sliceFilesForRandomSampling(
          await Promise.all(
            files.map(async (entry) => ({
              filename: entry.file.name,
              mimeType: entry.file.type || 'application/octet-stream',
              bytes: new Uint8Array(await entry.file.arrayBuffer()),
              manualPreview: entry.provableSample,
            })),
          ),
        );
        if (activeRunIdRef.current !== runId) return;
        cachedPkgRef.current = { fingerprint: filesFingerprint, pkg };
        onPackageAnalyzedRef.current?.({
          fingerprint: filesFingerprint,
          totalSlices: pkg.slices.length,
          maxSafe: clampSampleCountForPackage(15, pkg),
          suggestedCount: suggestSampleCountForPackage(pkg),
        });
      }
      buildRollPreview(pkg, sampleCount);
    } catch (err) {
      if (activeRunIdRef.current !== runId) return;
      setSimulatedSamples([]);
      setRollInfo(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeRunIdRef.current === runId) {
        setBusy(false);
      }
    }
  }, [
    buildRollPreview,
    files,
    filesFingerprint,
    sampleCount,
  ]);

  // Clear cached slices when files change or feature is toggled off
  useEffect(() => {
    if (cachedPkgRef.current && cachedPkgRef.current.fingerprint !== filesFingerprint) {
      cachedPkgRef.current = null;
      revokeUrls();
      setSimulatedSamples([]);
      setRollInfo(null);
      setError(null);
    }
  }, [filesFingerprint, revokeUrls]);

  // Auto-generate when enabled for reasonably sized files, and instantly re-roll on setting changes
  useEffect(() => {
    if (!enabled || files.length === 0) return;
    if (cachedPkgRef.current?.fingerprint === filesFingerprint) {
      buildRollPreview(cachedPkgRef.current.pkg, sampleCount);
      return;
    }
    if (totalSampleableBytes <= AUTO_PREVIEW_MAX_BYTES) {
      void runPreview();
    }
  }, [
    buildRollPreview,
    enabled,
    files.length,
    filesFingerprint,
    runPreview,
    sampleCount,
    totalSampleableBytes,
  ]);

  if (!enabled) return null;

  if (files.length === 0) {
    return (
      <p className="text-sm text-[var(--hw-ink-faint)]">
        Add compatible files above to preview an example of what buyers will see.
      </p>
    );
  }

  const needsManualTrigger =
    !busy &&
    !rollInfo &&
    !error &&
    totalSampleableBytes > AUTO_PREVIEW_MAX_BYTES;

  if (needsManualTrigger) {
    return (
      <button
        type="button"
        onClick={() => void runPreview()}
        className="inline-flex items-center gap-2 rounded-xl border border-[var(--hw-verified)]/40 bg-[var(--hw-bg)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-verified)] cursor-pointer"
      >
        <Dices className="h-4 w-4 text-[var(--hw-verified)]" />
        Generate example preview ({formatMb(totalSampleableBytes)})
      </button>
    );
  }

  const unsupportedFiles = (rollInfo?.fileStatuses ?? []).filter(
    (f) => !f.sampled && f.kind === 'unsupported',
  );

  return (
    <section className="rounded-2xl border border-[var(--hw-verified)]/30 bg-[var(--hw-bg)] p-4 sm:p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-verified)]">
          <Shuffle className="h-4 w-4" />
          Example samples
        </h3>

        <button
          type="button"
          disabled={busy}
          onClick={() => void runPreview()}
          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-verified)]/45 bg-[var(--hw-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-verified)] disabled:opacity-50 cursor-pointer"
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--hw-verified)]" />
          ) : (
            <Shuffle className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
          )}
          Shuffle
        </button>
      </div>


      {unsupportedFiles.length > 0 && (
        <p className="flex items-start gap-2 text-sm text-[var(--hw-ink-faint)]">
          <AlertCircle className="h-4 w-4 text-[var(--hw-warning)] shrink-0 mt-0.5" />
          <span>Skipped: {unsupportedFiles.map((f) => f.filename).join(', ')}</span>
        </p>
      )}

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-surface)] px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {busy && simulatedSamples.length === 0 ? (
        <div className="flex items-center gap-2 py-4 text-sm text-[var(--hw-ink-muted)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--hw-verified)]" />
          Generating sample preview…
        </div>
      ) : (
        simulatedSamples.length > 0 && <SamplePreviewList samples={simulatedSamples} />
      )}
    </section>
  );
};
