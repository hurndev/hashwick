import React, { useMemo } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';

interface InlineMathProps {
  tex: string;
  plain?: boolean;
  className?: string;
}

/** Inline LaTeX math expression rendered via KaTeX, styled as a subtle high-contrast chip in prose. */
export const InlineMath: React.FC<InlineMathProps> = ({
  tex,
  plain = false,
  className = '',
}) => {
  const html = useMemo(
    () =>
      katex.renderToString(tex, {
        displayMode: false,
        throwOnError: false,
        strict: false,
      }),
    [tex],
  );
  const chipStyle = plain
    ? ''
    : 'rounded-md border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/80 px-1.5 py-[0.06rem]';
  return (
    <span
      className={`hw-math-inline text-[var(--hw-ink)] ${chipStyle} ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
};

interface BlockMathProps {
  tex: string;
  className?: string;
}

/** Display LaTeX math block rendered via KaTeX inside a left-aligned equation card. */
export const BlockMath: React.FC<BlockMathProps> = ({ tex, className = '' }) => {
  const html = useMemo(
    () =>
      katex.renderToString(tex, {
        displayMode: true,
        throwOnError: false,
        strict: false,
      }),
    [tex],
  );
  return (
    <div
      className={`hw-math-block max-w-full overflow-x-auto rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-3 text-[var(--hw-ink)] ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
};
