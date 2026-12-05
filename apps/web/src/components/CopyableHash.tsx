import React, { useState } from 'react';
import { Check, ChevronDown, ChevronUp, Copy } from 'lucide-react';

interface CopyableHashProps {
  value: string;
  label?: string;
  /** Number of characters to keep at start (default 14 for cashaddr/hwk1, 10 for hex). */
  head?: number;
  /** Number of characters to keep at end (default 8). */
  tail?: number;
  /** Visual presentation style. */
  variant?: 'inline' | 'box';
  /** Optional accent color class for the value text. */
  valueClassName?: string;
  /** Allow toggling full expanded view (default true). */
  expandable?: boolean;
  /** Start expanded showing the full string (default false). */
  defaultExpanded?: boolean;
}

function middleEllipsis(value: string, head: number, tail: number): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export const CopyableHash: React.FC<CopyableHashProps> = ({
  value,
  label,
  head,
  tail = 8,
  variant = 'inline',
  valueClassName = 'text-[var(--hw-ink-muted)]',
  expandable = true,
  defaultExpanded = false,
}) => {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(defaultExpanded);

  const defaultHead =
    value.startsWith('bchtest:') || value.startsWith('bitcoincash:')
      ? 16
      : value.startsWith('hwk1')
        ? 12
        : 10;
  const effectiveHead = head ?? defaultHead;
  const isTruncatable = value.length > effectiveHead + tail + 3;
  const displayValue = expanded ? value : middleEllipsis(value, effectiveHead, tail);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(value).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const handleToggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isTruncatable && expandable) {
      setExpanded((prev) => !prev);
    }
  };

  if (variant === 'box') {
    if (defaultExpanded && !expandable) {
      return (
        <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] px-3.5 py-2.5 flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            {label && <div className="text-xs text-[var(--hw-ink-faint)]">{label}</div>}
            <code
              className={`block font-mono-code text-xs break-all leading-relaxed ${valueClassName}`}
            >
              {value}
            </code>
          </div>
          <button
            type="button"
            onClick={handleCopy}
            className="rounded-lg px-2 py-1 text-xs font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] inline-flex items-center gap-1 transition-colors cursor-pointer shrink-0"
            title="Copy full value"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
                <span className="text-[var(--hw-verified)]">Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      );
    }

    return (
      <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] px-3.5 py-2.5 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {label && (
              <span className="text-xs text-[var(--hw-ink-faint)] shrink-0">{label}</span>
            )}
            {!expanded && (
              <button
                type="button"
                onClick={handleToggle}
                className={`font-mono-code text-xs text-left hover:text-[var(--hw-ink)] transition-colors ${valueClassName} ${
                  isTruncatable && expandable ? 'cursor-pointer' : 'cursor-default'
                }`}
                title={isTruncatable && expandable ? 'Click to expand full value' : value}
              >
                {displayValue}
              </button>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {isTruncatable && expandable && (
              <button
                type="button"
                onClick={handleToggle}
                className="rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] inline-flex items-center gap-1 transition-colors cursor-pointer"
                title={expanded ? 'Collapse' : 'Show full value'}
              >
                {expanded ? (
                  <>
                    Hide
                    <ChevronUp className="h-3 w-3" />
                  </>
                ) : (
                  <>
                    Full
                    <ChevronDown className="h-3 w-3" />
                  </>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={handleCopy}
              className="rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] inline-flex items-center gap-1 transition-colors cursor-pointer"
              title="Copy full value"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
                  <span className="text-[var(--hw-verified)]">Copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  <span>Copy</span>
                </>
              )}
            </button>
          </div>
        </div>

        {expanded && (
          <code className="block font-mono-code text-xs text-[var(--hw-ink)] break-all leading-relaxed pt-1 border-t border-[var(--hw-border)]/70">
            {value}
          </code>
        )}
      </div>
    );
  }

  if (defaultExpanded && !expandable) {
    return (
      <div className="flex items-start justify-between gap-2 min-w-0">
        <code
          className={`font-mono-code text-xs break-all leading-relaxed ${valueClassName}`}
        >
          {value}
        </code>
        <button
          type="button"
          onClick={handleCopy}
          className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--hw-ink-faint)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] inline-flex items-center gap-1 transition-colors cursor-pointer shrink-0"
          title="Copy full value"
        >
          {copied ? (
            <>
              <Check className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
              <span className="text-[var(--hw-verified)]">Copied</span>
            </>
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-1.5 min-w-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
        {label && <span className="text-xs text-[var(--hw-ink-faint)] shrink-0">{label}</span>}
        {!expanded && (
          <button
            type="button"
            onClick={handleToggle}
            className={`font-mono-code text-xs hover:text-[var(--hw-ink)] transition-colors ${valueClassName} ${
              isTruncatable && expandable ? 'cursor-pointer' : 'cursor-default'
            }`}
            title={isTruncatable && expandable ? 'Click to expand full value' : value}
          >
            {displayValue}
          </button>
        )}
        <div className="inline-flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleCopy}
            className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--hw-ink-faint)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] inline-flex items-center gap-1 transition-colors cursor-pointer"
            title="Copy full value"
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-[var(--hw-verified)]" />
                <span className="text-[var(--hw-verified)]">Copied</span>
              </>
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </button>
          {isTruncatable && expandable && (
            <button
              type="button"
              onClick={handleToggle}
              className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--hw-ink-faint)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] inline-flex items-center transition-colors cursor-pointer"
              title={expanded ? 'Collapse' : 'Expand full value'}
              aria-label={expanded ? 'Collapse full value' : 'Expand full value'}
            >
              {expanded ? (
                <ChevronUp className="h-3 w-3" />
              ) : (
                <ChevronDown className="h-3 w-3" />
              )}
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <code className="block rounded-lg bg-[var(--hw-bg)] border border-[var(--hw-border)] px-2.5 py-1.5 font-mono-code text-xs text-[var(--hw-ink)] break-all leading-relaxed">
          {value}
        </code>
      )}
    </div>
  );
};
