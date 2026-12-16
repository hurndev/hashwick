import React, { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { Category, SignedMediaSource } from '../data/catalog';
import { buildBlobMirrorCandidates } from '../lib/liveApi';

export type ListingCategory = Exclude<Category, 'All'>;

interface CoverArtProps {
  category: ListingCategory;
  imageUrl?: string | null;
  /** Responsive derivative candidates (catalog surfaces); `imageUrl` is the fallback. */
  thumbSrcSet?: string;
  thumbSizes?: string;
  /** True when the listing simply has no cover (default art is shown, labelled as such). */
  noCover?: boolean;
  altText?: string;
  className?: string;
  /** `contain` shows the whole image with breathing room; `cover` fills and crops. */
  fit?: 'cover' | 'contain';
}

/** Width ladder served by the indexer's `/thumbs/<sha>?w=` endpoint. */
export const COVER_THUMB_WIDTHS = [480, 800, 1200] as const;

export function buildCoverSrcSet(thumbBaseUrl: string): string {
  return COVER_THUMB_WIDTHS.map((w) => `${thumbBaseUrl}?w=${w} ${w}w`).join(', ');
}

export const CoverArt: React.FC<CoverArtProps> = ({
  category,
  imageUrl,
  thumbSrcSet,
  thumbSizes,
  noCover = false,
  altText = 'Listing cover art',
  className = 'w-full h-full',
  fit = 'cover',
}) => {
  if (imageUrl) {
    return (
      <img
        src={imageUrl}
        srcSet={thumbSrcSet}
        sizes={thumbSrcSet ? thumbSizes : undefined}
        alt={altText}
        className={`${className} ${fit === 'contain' ? 'object-contain' : 'object-cover'}`}
        loading="lazy"
        decoding="async"
      />
    );
  }

  return (
    <div className={`relative ${className}`}>
      <CategoryCoverArt
        category={category}
        className="absolute inset-0 h-full w-full"
        fit={fit}
      />
      {noCover && (
        <div className="absolute bottom-2 left-2 z-10 rounded-md bg-black/60 px-2 py-0.5 text-xs font-medium text-white/90">
          No cover provided
        </div>
      )}
    </div>
  );
};

async function sha256HexOf(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Detail-page cover: the full seller-committed blob, hash-verified against
 * the signed listing before display. Catalog thumbnails are display-only
 * derivatives, so the purchase decision point re-verifies the original:
 * a mismatch swaps in category art instead of the wrong image, while a
 * fetch failure (e.g. CORS-blocked seller mirror) falls back to rendering
 * it directly rather than hiding legitimate cover art.
 */
export const VerifiedCoverArt: React.FC<{
  cover?: SignedMediaSource | null;
  category: ListingCategory;
  altText?: string;
  className?: string;
  fit?: 'cover' | 'contain';
}> = ({ cover, category, altText, className, fit }) => {
  const url = cover?.url ?? null;
  const expectedSha = cover?.sha256?.toLowerCase() ?? null;
  const thumbBase = cover?.thumbBaseUrl ?? null;
  const [state, setState] = useState<'pending' | 'verified' | 'mismatch' | 'unverified'>(
    'pending',
  );
  const [verifiedUrl, setVerifiedUrl] = useState<string | null>(null);
  const [timedOut, setTimedOut] = useState(false);

  useEffect(() => {
    setState('pending');
    setVerifiedUrl(null);
    setTimedOut(false);
    const candidates = buildBlobMirrorCandidates(url ? [url] : [], expectedSha ?? undefined);
    if (candidates.length === 0 || !expectedSha) {
      setState('unverified');
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (!cancelled) setTimedOut(true);
    }, 10_000);
    void (async () => {
      let sawMismatch = false;
      try {
        for (const candidate of candidates) {
          try {
            const res = await fetch(candidate);
            if (!res.ok) continue;
            const actual = await sha256HexOf(await res.arrayBuffer());
            if (actual === expectedSha) {
              if (!cancelled) {
                setVerifiedUrl(candidate);
                setState('verified');
              }
              return;
            }
            sawMismatch = true;
          } catch {
            // Try next candidate mirror (e.g. local storefront -> original mirror)
          }
        }
        if (!cancelled) setState(sawMismatch ? 'mismatch' : 'unverified');
      } finally {
        window.clearTimeout(timer);
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [url, expectedSha]);

  // While verification is in flight (or after it fails), show the catalog
  // thumbnail the visitor already loaded — never the category placeholder
  // flash. Only a verified hash swaps in the full-resolution original.
  let imageUrl: string | null = null;
  let thumbSrcSet: string | undefined;
  if (state === 'verified' && (verifiedUrl || url)) {
    imageUrl = verifiedUrl ?? url;
  } else if (state !== 'mismatch') {
    if (thumbBase) {
      imageUrl = `${thumbBase}?w=800`;
      thumbSrcSet = buildCoverSrcSet(thumbBase);
    } else if (state === 'unverified') {
      imageUrl = url;
    }
  }
  // A missing cover is not a verification failure: the "No cover provided"
  // label (rendered by CoverArt below) is the only chip for that case, and
  // the verification warning applies only when a cover actually exists.
  const showWarning =
    Boolean(cover) &&
    (state === 'mismatch' || state === 'unverified' || (state === 'pending' && timedOut));

  return (
    <div className={`relative h-full w-full ${className ?? ''}`}>
      <CoverArt
        category={category}
        imageUrl={imageUrl}
        thumbSrcSet={thumbSrcSet}
        thumbSizes={thumbSrcSet ? '(max-width: 1024px) 100vw, 40vw' : undefined}
        noCover={!cover}
        altText={altText}
        className="h-full w-full"
        fit={fit}
      />
      {showWarning && (
        <div className="absolute bottom-2 left-2 z-10 inline-flex items-center gap-1.5 rounded-md bg-black/70 px-2 py-1 text-xs font-medium text-white">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          Cover could not be verified
        </div>
      )}
    </div>
  );
};

const CategoryCoverArt: React.FC<{
  category: ListingCategory;
  className?: string;
  fit?: 'cover' | 'contain';
}> = ({ category, className = 'w-full h-full', fit = 'cover' }) => {
  const preserveAspectRatio = fit === 'contain' ? 'xMidYMid meet' : 'xMidYMid slice';
  switch (category) {
    case 'Music':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio={preserveAspectRatio}>
          <rect width="400" height="300" fill="#120A2B" />
          <g opacity="0.16" stroke="#A69DCC" strokeWidth="1">
            {[40, 80, 120, 160, 200, 240, 280, 320, 360].map((x) => (
              <line key={x} x1={x} y1="0" x2={x} y2="300" />
            ))}
            {[50, 100, 150, 200, 250].map((y) => (
              <line key={y} x1="0" y1={y} x2="400" y2={y} />
            ))}
          </g>
          <circle cx="145" cy="150" r="82" stroke="#F1ECFF" strokeWidth="1.5" fill="none" opacity="0.85" />
          <circle cx="145" cy="150" r="54" stroke="#8F6CFF" strokeWidth="3" fill="none" />
          <circle cx="145" cy="150" r="18" fill="#CFFF4A" />
          <circle cx="145" cy="150" r="6" fill="#120A2B" />
          {[
            { x: 256, y: 104, h: 92, accent: false },
            { x: 284, y: 80, h: 116, accent: true },
            { x: 312, y: 120, h: 76, accent: false },
            { x: 340, y: 68, h: 128, accent: true },
          ].map((c, i) => (
            <rect
              key={i}
              x={c.x - 6}
              y={c.y}
              width="12"
              height={c.h}
              rx="2"
              fill={c.accent ? (i === 1 ? '#CFFF4A' : '#E26BFF') : '#8F6CFF'}
              opacity={c.accent ? 1 : 0.6}
            />
          ))}
        </svg>
      );

    case 'Books & Zines':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio={preserveAspectRatio}>
          <rect width="400" height="300" fill="#160E36" />
          <rect x="58" y="42" width="138" height="216" rx="4" fill="#F5F2FF" />
          <rect x="204" y="42" width="138" height="216" rx="4" fill="#EAE4FF" />
          <line x1="200" y1="42" x2="200" y2="258" stroke="#140A33" strokeWidth="2" />
          <rect x="78" y="72" width="64" height="8" fill="#140A33" />
          <rect x="78" y="96" width="96" height="4" fill="#847CA3" />
          <rect x="78" y="108" width="88" height="4" fill="#847CA3" />
          <rect x="78" y="120" width="94" height="4" fill="#847CA3" />
          <rect x="78" y="132" width="70" height="4" fill="#847CA3" />
          <rect x="78" y="156" width="96" height="4" fill="#847CA3" />
          <rect x="78" y="168" width="92" height="4" fill="#847CA3" />
          <rect x="224" y="72" width="28" height="28" rx="3" fill="#6A35FF" />
          <rect x="260" y="74" width="62" height="4" fill="#5F5880" />
          <rect x="260" y="86" width="54" height="4" fill="#5F5880" />
          <rect x="260" y="98" width="58" height="4" fill="#5F5880" />
          <rect x="224" y="116" width="98" height="4" fill="#847CA3" />
          <rect x="224" y="128" width="94" height="4" fill="#847CA3" />
          <rect x="224" y="140" width="84" height="4" fill="#847CA3" />
        </svg>
      );

    case 'Software':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio={preserveAspectRatio}>
          <rect width="400" height="300" fill="#140D2E" />
          <rect x="34" y="34" width="332" height="232" rx="8" fill="#1E1445" stroke="#3B2C78" strokeWidth="1.5" />
          {[90, 162, 234, 306].map((cx, idx) => (
            <g key={cx}>
              <circle cx={cx} cy="96" r="22" fill="#110A29" stroke="#5744A6" strokeWidth="1.5" />
              <line
                x1={cx}
                y1="96"
                x2={cx + (idx % 2 === 0 ? 11 : -10)}
                y2={96 - (idx === 1 ? 12 : 11)}
                stroke={idx === 2 ? '#CFFF4A' : '#E26BFF'}
                strokeWidth="3"
                strokeLinecap="round"
              />
            </g>
          ))}
          {Array.from({ length: 16 }).map((_, idx) => {
            const col = idx % 8;
            const row = Math.floor(idx / 8);
            const active = [0, 3, 6, 9, 10, 13, 15].includes(idx);
            const accent = idx === 0 || idx === 10;
            return (
              <rect
                key={idx}
                x={62 + col * 36}
                y={156 + row * 40}
                width="26"
                height="26"
                rx="4"
                fill={accent ? '#CFFF4A' : active ? '#8F6CFF' : '#110A29'}
                stroke="#3B2C78"
                strokeWidth="1"
              />
            );
          })}
        </svg>
      );

    case 'Datasets':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio={preserveAspectRatio}>
          <rect width="400" height="300" fill="#0B1829" />
          <g stroke="#1E3A5F" strokeWidth="1" fill="none">
            <circle cx="200" cy="150" r="45" />
            <circle cx="200" cy="150" r="95" />
            <circle cx="200" cy="150" r="145" />
            <line x1="0" y1="150" x2="400" y2="150" />
            <line x1="200" y1="0" x2="200" y2="300" />
          </g>
          <path d="M 24 220 Q 120 175 198 150 T 378 88" stroke="#34E3A6" strokeWidth="2.5" fill="none" />
          <path
            d="M 30 98 Q 145 110 212 165 T 372 212"
            stroke="#8F6CFF"
            strokeWidth="2.2"
            strokeDasharray="5 4"
            fill="none"
          />
          {[
            [118, 180, '#34E3A6'],
            [198, 150, '#CFFF4A'],
            [274, 125, '#34E3A6'],
            [248, 184, '#E26BFF'],
            [328, 102, '#34E3A6'],
          ].map(([cx, cy, color], i) => (
            <circle key={i} cx={cx as number} cy={cy as number} r="4.5" fill={color as string} />
          ))}
        </svg>
      );

    case 'Audio & Samples':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio={preserveAspectRatio}>
          <rect width="400" height="300" fill="#1C1242" />
          <g>
            {[
              26, 44, 68, 32, 92, 128, 86, 54, 146, 112, 62, 158, 134, 78, 48, 118, 96, 56, 38, 72,
              46, 28,
            ].map((h, i) => (
              <rect
                key={i}
                x={38 + i * 15}
                y={150 - h / 2}
                width="8"
                height={h}
                rx="2"
                fill={i === 8 || i === 11 || i === 12 ? '#CFFF4A' : i % 3 === 0 ? '#E26BFF' : '#8F6CFF'}
              />
            ))}
          </g>
          <line x1="24" y1="150" x2="376" y2="150" stroke="#F1ECFF" strokeWidth="1" opacity="0.2" />
        </svg>
      );

    case 'Video':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio={preserveAspectRatio}>
          <rect width="400" height="300" fill="#0E1B33" />
          <g opacity="0.18" stroke="#A69DCC" strokeWidth="1">
            {[60, 100, 140, 180, 220, 260, 300, 340].map((x) => (
              <line key={x} x1={x} y1="0" x2={x} y2="300" />
            ))}
          </g>
          <rect x="92" y="66" width="216" height="168" rx="18" fill="#13203F" stroke="#3B2C78" strokeWidth="1.5" />
          <circle cx="200" cy="150" r="52" fill="#8F6CFF" opacity="0.18" />
          <circle cx="200" cy="150" r="44" fill="#8F6CFF" />
          <path d="M 188 128 L 226 150 L 188 172 Z" fill="#F1ECFF" />
          <rect x="120" y="214" width="42" height="6" rx="3" fill="#CFFF4A" />
          <rect x="170" y="214" width="24" height="6" rx="3" fill="#E26BFF" />
          <rect x="202" y="214" width="78" height="6" rx="3" fill="#34E3A6" opacity="0.6" />
        </svg>
      );

    case 'Other':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio={preserveAspectRatio}>
          <rect width="400" height="300" fill="#17102E" />
          <g opacity="0.16" stroke="#A69DCC" strokeWidth="1">
            {[40, 80, 120, 160, 200, 240, 280, 320, 360].map((x) => (
              <line key={x} x1={x} y1="0" x2={x} y2="300" />
            ))}
            {[50, 100, 150, 200, 250].map((y) => (
              <line key={y} x1="0" y1={y} x2="400" y2={y} />
            ))}
          </g>
          <circle cx="200" cy="150" r="108" stroke="#F1ECFF" strokeWidth="1.5" fill="none" opacity="0.16" />
          {/* Assorted shapes for the miscellany category, in the family palette. */}
          <circle cx="148" cy="126" r="34" stroke="#8F6CFF" strokeWidth="3" fill="none" />
          <circle cx="148" cy="126" r="8" fill="#CFFF4A" />
          <rect x="206" y="88" width="44" height="44" rx="10" fill="#8F6CFF" />
          <rect x="221" y="103" width="14" height="14" rx="3" fill="#17102E" />
          <path d="M 282 86 L 310 132 L 254 132 Z" fill="#E26BFF" />
          <path d="M 148 172 L 182 206 L 148 240 L 114 206 Z" stroke="#34E3A6" strokeWidth="3" fill="none" />
          <circle cx="148" cy="206" r="5" fill="#34E3A6" />
          <polygon
            points="248,168 278,185 278,220 248,237 218,220 218,185"
            stroke="#8F6CFF"
            strokeWidth="2.5"
            fill="#8F6CFF"
            fillOpacity="0.25"
          />
          <circle cx="310" cy="102" r="6" fill="#CFFF4A" />
          <circle cx="92" cy="94" r="5" fill="#34E3A6" />
          <path d="M 92 196 v 16 M 84 204 h 16" stroke="#F1ECFF" strokeWidth="2" strokeLinecap="round" opacity="0.8" />
        </svg>
      );
  }
};
