import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ExternalLink, RefreshCw } from 'lucide-react';
import {
  chainUnit,
  getChainStorefrontUrl,
  isKaspaDeployment,
  type HashwickChain,
  type HashwickNetwork,
} from '../lib/chainConfig';

export const BchLogoIcon: React.FC<{ className?: string }> = ({ className = 'h-4 w-4' }) => (
  <svg viewBox="0 0 788 788" fill="none" className={className} aria-hidden="true">
    <circle cx="394" cy="394" r="394" fill="#0AC18E" />
    <path
      d="M516.9,261.7c-19.8-44.9-65.3-54.5-121-45.2L378,147.1L335.8,158l17.6,69.2c-11.1,2.8-22.5,5.2-33.8,8.4L302,166.8l-42.2,10.9l17.9,69.4c-9.1,2.6-85.2,22.1-85.2,22.1l11.6,45.2c0,0,31-8.7,30.7-8c17.2-4.5,25.3,4.1,29.1,12.2l49.2,190.2c0.6,5.5-0.4,14.9-12.2,18.1c0.7,0.4-30.7,7.9-30.7,7.9l4.6,52.7c0,0,75.4-19.3,85.3-21.8l18.1,70.2l42.2-10.9l-18.1-70.7c11.6-2.7,22.9-5.5,33.9-8.4l18,70.3l42.2-10.9l-18.1-70.1c65-15.8,110.9-56.8,101.5-119.5c-6-37.8-47.3-68.8-81.6-72.3C519.3,324.7,530,297.4,516.9,261.7L516.9,261.7z M496.6,427.2c8.4,62.1-77.9,69.7-106.4,77.2l-24.8-92.9C394,404,482.4,372.5,496.6,427.2z M444.6,300.7c8.9,55.2-64.9,61.6-88.7,67.7l-22.6-84.3C357.2,278.2,426.5,249.6,444.6,300.7z"
      fill="#FFFFFF"
    />
  </svg>
);

export const KaspaLogoIcon: React.FC<{ className?: string }> = ({ className = 'h-4 w-4' }) => (
  <svg viewBox="0 0 20.225674 20.196" fill="none" className={className} aria-hidden="true">
    <g transform="translate(-30.427083,-102.39375)">
      <g transform="matrix(0.26458333,0,0,0.26458333,15.084819,94.77375)">
        <path
          d="m 134.43,66.58 c 0,5.11 -2.11,10.05 -3.96,14.5 -1.85,4.45 -4.71,8.85 -8.18,12.32 -3.47,3.47 -7.64,6.46 -12.24,8.37 -4.44,1.84 -9.46,3.36 -14.57,3.36 -5.11,0 -10.24,-1.26 -14.68,-3.1 -4.61,-1.91 -7.76,-6.06 -11.23,-9.54 -3.47,-3.47 -7.36,-6.73 -9.27,-11.34 -1.91,-4.61 -2.22,-9.46 -2.22,-14.57 0,-5.11 -0.6,-10.53 1.24,-14.98 1.91,-4.61 5.94,-8.29 9.42,-11.76 3.47,-3.47 7.32,-7.1 11.93,-9.01 4.44,-1.84 9.7,-2.03 14.81,-2.03 5.11,0 10.06,0.93 14.5,2.77 4.61,1.91 9.05,4.51 12.52,7.99 3.47,3.47 6.48,7.75 8.39,12.35 1.84,4.44 3.54,9.56 3.54,14.67 z"
          fill="#6fc7ba"
        />
        <polygon
          points="98.08,87.16 106.18,88.36 109.4,66.58 106.18,44.79 98.08,45.99 100.39,61.66 83.44,48.61 78.45,55.12 93.32,66.58 78.45,78.03 83.44,84.55 100.39,71.49"
          fill="#1a1a1a"
        />
      </g>
    </g>
  </svg>
);

export const ChainLogoIcon: React.FC<{ chain: HashwickChain; className?: string }> = ({
  chain,
  className,
}) =>
  chain === 'kaspa' ? (
    <KaspaLogoIcon className={className} />
  ) : (
    <BchLogoIcon className={className} />
  );

interface ChainOption {
  chain: HashwickChain;
  ticker: 'BCH' | 'KAS';
  name: string;
  hostLabel: string;
}

function hostLabelFromUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.replace(/^https?:\/\//i, '');
  }
}

export interface ChainSwitcherProps {
  activeChain: HashwickChain;
  activeNetwork: HashwickNetwork;
  isLiveBackend: boolean;
  initialLoading: boolean;
  refreshing: boolean;
  activeBlockHeight: number | null;
  onRefresh: () => void;
}

export const ChainSwitcher: React.FC<ChainSwitcherProps> = ({
  activeChain,
  activeNetwork,
  isLiveBackend,
  initialLoading,
  refreshing,
  activeBlockHeight,
  onRefresh,
}) => {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  // The blockchain dropdown only exists on the Kaspa deployment; the BCH
  // deployment (hashwick.org) renders no chain control in the top bar.
  if (!isKaspaDeployment()) {
    return null;
  }

  const bchUrl = getChainStorefrontUrl('bch');
  const kaspaUrl = getChainStorefrontUrl('kaspa');

  const options: ChainOption[] = [
    {
      chain: 'bch',
      ticker: 'BCH',
      name: 'Bitcoin Cash',
      hostLabel: hostLabelFromUrl(bchUrl),
    },
    {
      chain: 'kaspa',
      ticker: 'KAS',
      name: 'Kaspa',
      hostLabel: hostLabelFromUrl(kaspaUrl),
    },
  ];

  const activeTicker = chainUnit(activeChain, activeNetwork);

  const handleSelectChain = (targetChain: HashwickChain) => {
    setOpen(false);
    if (targetChain === activeChain) return;
    window.location.assign(getChainStorefrontUrl(targetChain));
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Active cryptocurrency: ${activeTicker}. Switch chain`}
        className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-2.5 py-1.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] hover:bg-[var(--hw-surface-subtle)] transition-colors cursor-pointer shrink-0"
      >
        <ChainLogoIcon chain={activeChain} className="h-4 w-4 shrink-0" />
        <span className="font-mono-code tracking-tight">{activeTicker}</span>
        <span
          className={`h-1.5 w-1.5 rounded-full shrink-0 ${
            isLiveBackend
              ? 'bg-[var(--hw-verified)]'
              : initialLoading
                ? 'bg-[var(--hw-accent)] animate-pulse'
                : 'bg-[var(--hw-ink-faint)]'
          }`}
          title={
            isLiveBackend
              ? `Connected (${activeNetwork})`
              : initialLoading
                ? 'Connecting…'
                : 'Offline preview'
          }
        />
        <ChevronDown
          className={`h-3.5 w-3.5 text-[var(--hw-ink-muted)] transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Switch cryptocurrency"
          className="absolute left-0 mt-2 w-60 rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-1.5 shadow-xl z-50 space-y-1"
        >
          <div className="px-2.5 py-1.5 text-xs font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
            Switch network
          </div>

          {options.map((opt) => {
            const isCurrent = opt.chain === activeChain;
            return (
              <button
                key={opt.chain}
                type="button"
                role="menuitem"
                onClick={() => handleSelectChain(opt.chain)}
                className={`w-full flex items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer ${
                  isCurrent
                    ? 'bg-[var(--hw-surface-subtle)] text-[var(--hw-ink)]'
                    : 'text-[var(--hw-ink-muted)] hover:bg-[var(--hw-surface-subtle)] hover:text-[var(--hw-ink)]'
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <ChainLogoIcon chain={opt.chain} className="h-5 w-5 shrink-0" />
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5 text-sm font-semibold text-[var(--hw-ink)]">
                      <span>{opt.name}</span>
                      <span className="font-mono-code text-xs text-[var(--hw-ink-faint)]">
                        {opt.ticker}
                      </span>
                    </span>
                    <span className="block truncate font-mono-code text-xs text-[var(--hw-ink-faint)]">
                      {opt.hostLabel}
                    </span>
                  </span>
                </span>
                {isCurrent ? (
                  <Check className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />
                ) : (
                  <ExternalLink className="h-3.5 w-3.5 text-[var(--hw-ink-faint)] shrink-0" />
                )}
              </button>
            );
          })}

          <div className="border-t border-[var(--hw-border)] mt-1 pt-1">
            <button
              type="button"
              onClick={() => {
                onRefresh();
                setOpen(false);
              }}
              className="w-full flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-xs text-[var(--hw-ink-muted)] hover:bg-[var(--hw-surface-subtle)] hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
            >
              <span className="truncate font-mono-code">
                {initialLoading
                  ? 'Connecting…'
                  : isLiveBackend
                    ? activeBlockHeight !== null
                      ? `${activeNetwork} · #${activeBlockHeight.toLocaleString()}`
                      : activeNetwork
                    : 'Offline preview'}
              </span>
              <RefreshCw className={`h-3 w-3 shrink-0 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
