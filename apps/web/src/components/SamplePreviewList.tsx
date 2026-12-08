import React, { useRef } from 'react';
import { Download, Film, FileText, Image as ImageIcon, Music } from 'lucide-react';
import { formatFileSize } from '../lib/format';
import {
  extractSafeReadableBlocks,
  formatSampleTitleParts,
  parseImageStripFilename,
  type ImageStripLayout,
  type SampleFilePosition,
} from '../lib/randomSampling';

export interface RenderableRandomSample {
  artifactId: string;
  title: string;
  sourceFilename?: string;
  mimeType: string;
  filename: string;
  sizeBytes: number;
  position?: SampleFilePosition;
  text?: ReturnType<typeof extractSafeReadableBlocks>;
  plainText?: string;
  objectUrl?: string;
  downloadUrl?: string;
}

interface GroupedImageBarsItem {
  kind: 'image-bars';
  groupKey: string;
  displayTitle: string;
  width: number;
  height: number;
  totalBands: number;
  strips: Array<{
    sample: RenderableRandomSample;
    layout: ImageStripLayout;
  }>;
}

interface SingleSampleItem {
  kind: 'single';
  sample: RenderableRandomSample;
}

type DisplayEntry = GroupedImageBarsItem | SingleSampleItem;

function groupSamplesForDisplay(samples: RenderableRandomSample[]): DisplayEntry[] {
  const entries: DisplayEntry[] = [];
  const imageGroups = new Map<string, GroupedImageBarsItem>();

  for (const sample of samples) {
    const layout = sample.mimeType.startsWith('image/')
      ? parseImageStripFilename(sample.filename)
      : null;
    if (layout && sample.objectUrl) {
      let group = imageGroups.get(layout.groupKey);
      if (!group) {
        const cleanTitle = sample.title.replace(/\s*·\s*band\s+\d+\/\d+$/i, '') || sample.filename;
        group = {
          kind: 'image-bars',
          groupKey: layout.groupKey,
          displayTitle: cleanTitle,
          width: layout.width,
          height: layout.height,
          totalBands: layout.totalBands,
          strips: [],
        };
        imageGroups.set(layout.groupKey, group);
        entries.push(group);
      }
      group.strips.push({ sample, layout });
      continue;
    }
    entries.push({ kind: 'single', sample });
  }

  return entries;
}

function parseSimpleDelimitedTable(text: string, delimiter: ',' | '\t'): string[][] | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(0, 40);
  if (lines.length < 2) return null;
  const rows = lines.map((line) => line.split(delimiter));
  const cols = rows[0].length;
  if (cols < 2 || cols > 20) return null;
  const consistent = rows.filter((r) => r.length === cols).length;
  if (consistent < Math.ceil(rows.length * 0.7)) return null;
  return rows;
}

interface HighlightSegment {
  startFraction: number;
  widthFraction: number;
}

const SamplePositionBar: React.FC<{
  segments: HighlightSegment[];
  tooltip: string;
}> = ({ segments, tooltip }) => (
  <div
    className="relative h-2 w-20 sm:w-24 shrink-0 overflow-hidden rounded-full border border-[var(--hw-border-strong)]/70 bg-[var(--hw-surface)]"
    title={tooltip}
    role="img"
    aria-label={tooltip}
  >
    {segments.map((seg, idx) => {
      const clampedStart = Math.max(0, Math.min(1, seg.startFraction));
      const rawWidthPct = Math.max(0, Math.min(1, seg.widthFraction)) * 100;
      const widthPct = Math.min(100, Math.max(6, rawWidthPct));
      const leftPct = Math.min(100 - widthPct, clampedStart * 100);
      return (
        <span
          key={idx}
          className="absolute top-0 bottom-0 rounded-full bg-[var(--hw-verified)]"
          style={{
            left: `${leftPct}%`,
            width: `${widthPct}%`,
          }}
        />
      );
    })}
  </div>
);

const HIDDEN_BAR_MARK_SVG = encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="64" viewBox="0 0 240 64" fill="none">` +
    `<g transform="translate(88, 0)" fill="#ffffff" fill-opacity="0.11">` +
      `<polygon points="8,14 24,7.5 24,21.5 36,21.5 36,28.11 24,33.25 24,57 8,57"/>` +
      `<polygon points="56,50 40,56.5 40,42.5 28,42.5 28,35.89 40,30.75 40,7 56,7"/>` +
    `</g>` +
  `</svg>`,
);
const HIDDEN_BAR_PATTERN_URL = `url("data:image/svg+xml,${HIDDEN_BAR_MARK_SVG}")`;

function hashStringUnit(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 0x100000000;
}

const BarredImageCard: React.FC<{ group: GroupedImageBarsItem }> = ({ group }) => {
  const revealedBands = group.strips.flatMap(({ sample, layout }) =>
    layout.bands.map((band) => ({
      key: `${sample.artifactId}-b${band.bandIndex}`,
      objectUrl: sample.objectUrl!,
      bandIndex: band.bandIndex,
      y: band.y,
      height: band.height,
      srcY: band.srcY,
      sliceHeight: layout.sliceHeight,
    })),
  );
  const revealedIndices = [...new Set(revealedBands.map((b) => b.bandIndex))].sort((a, b) => a - b);
  const revealedCount = revealedIndices.length;
  const hiddenGaps: Array<{ y: number; height: number }> = [];
  const sortedRevealedSpans = revealedBands
    .map((b) => ({ start: b.y, end: b.y + b.height }))
    .sort((a, b) => a.start - b.start);
  let gapCursor = 0;
  for (const span of sortedRevealedSpans) {
    if (span.start > gapCursor) {
      hiddenGaps.push({ y: gapCursor, height: span.start - gapCursor });
    }
    gapCursor = Math.max(gapCursor, span.end);
  }
  if (gapCursor < group.height) {
    hiddenGaps.push({ y: gapCursor, height: group.height - gapCursor });
  }
  const bandSegments: HighlightSegment[] = revealedIndices.map((bandIndex) => ({
    startFraction: bandIndex / Math.max(1, group.totalBands),
    widthFraction: 1 / Math.max(1, group.totalBands),
  }));
  const tooltip = `${revealedCount} of ${group.totalBands} bands · ${group.width} × ${group.height}`;

  return (
    <article className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div
          className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)] min-w-0 flex-1"
          title={group.displayTitle}
        >
          <ImageIcon className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />
          <span className="truncate min-w-0">{group.displayTitle}</span>
        </div>
        <SamplePositionBar segments={bandSegments} tooltip={tooltip} />
      </div>

      <div className="flex justify-center">
        <div
          className="relative w-full overflow-hidden rounded-lg border border-[var(--hw-border)] bg-[#0c0e13]"
          style={{
            aspectRatio: `${group.width} / ${group.height}`,
            maxHeight: '30rem',
            maxWidth: `min(100%, calc(30rem * ${group.width} / ${group.height}))`,
          }}
          aria-label={`${group.displayTitle}: ${revealedCount} of ${group.totalBands} horizontal bands revealed`}
        >
          {hiddenGaps.map((gap, idx) => {
            const baseSeed = hashStringUnit(`${group.groupKey}:${group.width}x${group.height}`);
            const offsetPx = Math.round(((baseSeed + idx * 0.61803398875) % 1) * 150);
            return (
              <div
                key={`gap-${gap.y}-${gap.height}`}
                aria-hidden="true"
                className="pointer-events-none select-none absolute left-0 right-0"
                style={{
                  top: `${(gap.y / group.height) * 100}%`,
                  height: `${(gap.height / group.height) * 100}%`,
                  backgroundImage: HIDDEN_BAR_PATTERN_URL,
                  backgroundRepeat: 'repeat-x',
                  backgroundPosition: `calc(50% + ${offsetPx}px) center`,
                  backgroundSize: 'auto min(76%, 40px)',
                }}
              />
            );
          })}
          {revealedBands.map((band) => (
            <div
              key={band.key}
              className="absolute left-0 right-0 overflow-hidden"
              style={{
                top: `${(band.y / group.height) * 100}%`,
                height: `${(band.height / group.height) * 100}%`,
              }}
            >
              <img
                src={band.objectUrl}
                alt={`${group.displayTitle} band ${band.bandIndex + 1} of ${group.totalBands}`}
                className="absolute left-0 w-full max-w-none block select-none"
                style={{
                  top: `${(-band.srcY / band.height) * 100}%`,
                  height: `${(band.sliceHeight / band.height) * 100}%`,
                  objectFit: 'fill',
                }}
              />
            </div>
          ))}
        </div>
      </div>
    </article>
  );
};

export const SamplePreviewList: React.FC<{ samples: RenderableRandomSample[] }> = ({ samples }) => {
  const entries = groupSamplesForDisplay(samples);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const handleMediaPlay = (event: React.SyntheticEvent<HTMLMediaElement>) => {
    const active = event.currentTarget;
    const container = containerRef.current;
    if (!container) return;
    container.querySelectorAll<HTMLMediaElement>('audio, video').forEach((el) => {
      if (el !== active && !el.paused) {
        el.pause();
      }
    });
  };

  return (
    <div ref={containerRef} className="space-y-3">
      {entries.map((entry) => {
        if (entry.kind === 'image-bars') {
          return <BarredImageCard key={`img-group-${entry.groupKey}`} group={entry} />;
        }

        const sample = entry.sample;
        const isAudio = sample.mimeType.startsWith('audio/');
        const isVideo = sample.mimeType.startsWith('video/');
        const isPdf = sample.mimeType === 'application/pdf';
        const isImage = sample.mimeType.startsWith('image/');
        const lowerName = sample.filename.toLowerCase();
        const csvTable =
          sample.plainText && (lowerName.endsWith('.csv') || lowerName.endsWith('.tsv'))
            ? parseSimpleDelimitedTable(sample.plainText, lowerName.endsWith('.tsv') ? '\t' : ',')
            : null;
        const titleParts = formatSampleTitleParts(sample.title, sample.sourceFilename);
        const fullHeaderTitle = titleParts.detail
          ? `${titleParts.primary} · ${titleParts.detail}`
          : titleParts.primary;

        return (
          <article
            key={sample.artifactId}
            className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-3"
          >
            <div className="flex items-center justify-between gap-3">
              <div
                className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)] min-w-0 flex-1"
                title={fullHeaderTitle}
              >
                {isAudio && <Music className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />}
                {isVideo && <Film className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />}
                {isPdf && <FileText className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />}
                <div className="flex items-baseline gap-1.5 min-w-0">
                  <span className="truncate min-w-0">{titleParts.primary}</span>
                  {titleParts.detail && (
                    <span className="shrink-0 whitespace-nowrap">
                      · {titleParts.detail}
                    </span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {sample.position && (
                  <SamplePositionBar
                    segments={[
                      {
                        startFraction: sample.position.startFraction,
                        widthFraction: sample.position.widthFraction,
                      },
                    ]}
                    tooltip={`Part ${sample.position.sliceIndexInFile + 1} of ${sample.position.totalSlicesInFile} (${Math.max(1, Math.round(sample.position.widthFraction * 100))}% of file · ${formatFileSize(sample.sizeBytes)})`}
                  />
                )}
              </div>
            </div>

            {isAudio && sample.objectUrl && (
              <audio
                controls
                controlsList="nodownload"
                preload="metadata"
                src={sample.objectUrl}
                onPlay={handleMediaPlay}
                className="w-full"
              />
            )}

            {isVideo && sample.objectUrl && (
              <video
                controls
                controlsList="nodownload"
                preload="metadata"
                playsInline
                src={sample.objectUrl}
                onPlay={handleMediaPlay}
                className="w-full max-h-[28rem] rounded-lg border border-[var(--hw-border)] bg-black"
              />
            )}

            {isPdf && sample.objectUrl && (
              <iframe
                src={sample.objectUrl}
                title={fullHeaderTitle}
                className="w-full h-[28rem] rounded-lg border border-[var(--hw-border)] bg-white"
              />
            )}

            {sample.text && (
              <div className="max-h-80 overflow-auto space-y-2 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                {sample.text.map((block, index) =>
                  block.kind === 'heading' ? (
                    <h4 key={index} className="text-base font-semibold text-[var(--hw-ink)]">
                      {block.text}
                    </h4>
                  ) : (
                    <p
                      key={index}
                      className={
                        block.kind === 'quote'
                          ? 'border-l-2 border-[var(--hw-border-strong)] pl-3 italic'
                          : ''
                      }
                    >
                      {block.text}
                    </p>
                  ),
                )}
              </div>
            )}

            {csvTable ? (
              <div className="max-h-80 overflow-auto rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)]">
                <table className="w-full text-left font-mono-code text-xs text-[var(--hw-ink-muted)]">
                  <tbody>
                    {csvTable.map((row, rIdx) => (
                      <tr
                        key={rIdx}
                        className={
                          rIdx === 0
                            ? 'border-b border-[var(--hw-border)] bg-[var(--hw-bg)] font-semibold text-[var(--hw-ink)]'
                            : 'border-b border-[var(--hw-border)]/50 last:border-0'
                        }
                      >
                        {row.map((cell, cIdx) => (
                          <td key={cIdx} className="px-2.5 py-1.5 whitespace-nowrap">
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              sample.plainText && (
                <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] p-3 font-mono-code text-sm text-[var(--hw-ink-muted)]">
                  {sample.plainText}
                </pre>
              )
            )}

            {isImage && sample.objectUrl && (
              <img
                src={sample.objectUrl}
                alt={fullHeaderTitle}
                className="max-h-[36rem] rounded-lg border border-[var(--hw-border)]"
              />
            )}

            {sample.downloadUrl && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2.5">
                <span className="text-sm text-[var(--hw-ink-muted)]">
                  Legacy binary slice · {formatFileSize(sample.sizeBytes)}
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
        );
      })}
    </div>
  );
};
