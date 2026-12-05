import React from 'react';
import { Cpu, Lock } from 'lucide-react';

interface CryptoProgressPanelProps {
  phase: 'encrypt' | 'decrypt';
  processedBytes: number;
  totalBytes: number;
  label?: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const CryptoProgressPanel: React.FC<CryptoProgressPanelProps> = ({
  phase,
  processedBytes,
  totalBytes,
  label,
}) => {
  const safeTotal = Math.max(1, totalBytes);
  const percent = Math.min(100, Math.max(2, Math.round((processedBytes / safeTotal) * 100)));
  const cells = 24;
  const activeCells = Math.max(1, Math.round((percent / 100) * cells));

  return (
    <div className="rounded-2xl border border-[var(--hw-accent)]/30 bg-[var(--hw-accent-soft)]/40 p-4 sm:p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="relative flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--hw-surface)] text-[var(--hw-accent)]">
            <Cpu className="h-4 w-4" />
            <span className="absolute inset-0 animate-ping rounded-xl border border-[var(--hw-accent)]/40" />
          </span>
          <div className="space-y-0.5">
            <div className="text-sm font-bold text-[var(--hw-ink)]">
              {label ?? (phase === 'encrypt' ? 'Encrypting locally' : 'Decrypting locally')}
            </div>
            <div className="text-sm text-[var(--hw-ink-muted)]">
              {formatBytes(processedBytes)} / {formatBytes(totalBytes)} · {percent}%
            </div>
          </div>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--hw-surface)] px-3 py-1 text-sm font-semibold text-[var(--hw-accent)]">
          <Lock className="h-3.5 w-3.5" />
          {phase === 'encrypt' ? 'AES-256-GCM streaming' : 'AES-256-GCM verifying'}
        </span>
      </div>

      <div className="h-2.5 overflow-hidden rounded-full bg-[var(--hw-surface)]">
        <div
          className="h-full rounded-full bg-gradient-to-r from-[var(--hw-accent)] to-[var(--hw-verified)] transition-[width] duration-200 ease-out"
          style={{ width: `${percent}%` }}
        />
      </div>

      <div className="grid grid-cols-12 gap-1.5" aria-hidden="true">
        {Array.from({ length: cells }).map((_, index) => {
          const active = index < activeCells;
          return (
            <span
              key={index}
              className={`h-3 rounded-sm ${
                active
                  ? 'bg-[var(--hw-accent)] opacity-90'
                  : 'bg-[var(--hw-surface)] opacity-70'
              } ${active ? 'animate-pulse' : ''}`}
              style={active ? { animationDelay: `${(index % 8) * 70}ms` } : undefined}
            />
          );
        })}
      </div>

      <p className="text-sm text-[var(--hw-ink-muted)]">
        {phase === 'encrypt'
          ? 'Only one authenticated chunk is held in memory. Your master key never leaves this browser.'
          : 'Each chunk is authenticated before it is written. A tampered or truncated archive will stop immediately.'}
      </p>
    </div>
  );
};
