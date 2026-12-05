import React from 'react';
import { CoverVariant } from '../data/listings';

interface CoverArtProps {
  variant: CoverVariant;
  imageUrl?: string | null;
  altText?: string;
  className?: string;
}

export const CoverArt: React.FC<CoverArtProps> = ({
  variant,
  imageUrl,
  altText = 'Listing cover art',
  className = 'w-full h-full',
}) => {
  if (imageUrl) {
    return (
      <img
        src={imageUrl}
        alt={altText}
        className={`${className} object-cover`}
        loading="lazy"
        decoding="async"
      />
    );
  }

  return <GeneratedCoverArt variant={variant} className={className} />;
};

const GeneratedCoverArt: React.FC<{
  variant: CoverVariant;
  className?: string;
}> = ({ variant, className = 'w-full h-full' }) => {
  switch (variant) {
    case 'amber-telemetry':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio="xMidYMid slice">
          <rect width="400" height="300" fill="#120A2B" />
          <g opacity="0.16" stroke="#A69DCC" strokeWidth="1">
            {[40, 80, 120, 160, 200, 240, 280, 320, 360].map((x) => (
              <line key={x} x1={x} y1="0" x2={x} y2="300" />
            ))}
            {[50, 100, 150, 200, 250].map((y) => (
              <line key={y} x1="0" y1={y} x2="400" y2={y} />
            ))}
          </g>
          <circle cx="145" cy="145" r="82" stroke="#F1ECFF" strokeWidth="1.5" fill="none" opacity="0.85" />
          <circle cx="145" cy="145" r="54" stroke="#8F6CFF" strokeWidth="3" fill="none" />
          <circle cx="145" cy="145" r="18" fill="#CFFF4A" />
          <circle cx="145" cy="145" r="6" fill="#120A2B" />
          {[
            { x: 256, y: 98, h: 92, accent: false },
            { x: 284, y: 74, h: 116, accent: true },
            { x: 312, y: 114, h: 76, accent: false },
            { x: 340, y: 62, h: 128, accent: true },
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
          <text
            x="28"
            y="272"
            fill="#A69DCC"
            fontSize="11"
            fontFamily="JetBrains Mono, monospace"
            letterSpacing="1.6"
          >
            KESTREL · REEL 09 · 48KHZ
          </text>
        </svg>
      );

    case 'sovereign-notes':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio="xMidYMid slice">
          <rect width="400" height="300" fill="#ECE6FF" />
          <rect x="26" y="24" width="348" height="252" fill="none" stroke="#140A33" strokeWidth="1.4" />
          <line x1="26" y1="88" x2="374" y2="88" stroke="#140A33" strokeWidth="1" />
          <line x1="220" y1="88" x2="220" y2="276" stroke="#140A33" strokeWidth="1" />
          <rect x="64" y="128" width="118" height="118" fill="#140A33" />
          <rect x="86" y="150" width="74" height="74" fill="#6A35FF" />
          <rect x="108" y="172" width="30" height="30" fill="#C4F23A" />
          <rect x="242" y="128" width="96" height="6" fill="#140A33" />
          <rect x="242" y="144" width="72" height="6" fill="#6A35FF" opacity="0.7" />
          <rect x="242" y="160" width="84" height="6" fill="#140A33" opacity="0.25" />
          <circle cx="290" cy="222" r="24" fill="none" stroke="#6A35FF" strokeWidth="3" />
          <circle cx="290" cy="222" r="8" fill="#140A33" />
          <text
            x="44"
            y="63"
            fill="#140A33"
            fontSize="13"
            fontFamily="JetBrains Mono, monospace"
            letterSpacing="2"
          >
            MONOGRAPH 01 // PQ &amp; P2P
          </text>
        </svg>
      );

    case 'taktik-synth':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio="xMidYMid slice">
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

    case 'maritime-ais':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio="xMidYMid slice">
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
          <text
            x="24"
            y="274"
            fill="#88A8CC"
            fontSize="11"
            fontFamily="JetBrains Mono, monospace"
            letterSpacing="1.4"
          >
            92.4M AIS ROWS · PARQUET · Q3-26
          </text>
        </svg>
      );

    case 'concrete-tape':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio="xMidYMid slice">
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
          <text
            x="38"
            y="268"
            fill="#A69DCC"
            fontSize="11"
            fontFamily="JetBrains Mono, monospace"
            letterSpacing="1.5"
          >
            240 WAV LOOPS · CC0 · OSAKA
          </text>
        </svg>
      );

    case 'mono-grid':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio="xMidYMid slice">
          <rect width="400" height="300" fill="#F5F2FF" />
          <rect x="44" y="38" width="144" height="224" fill="#140A33" />
          <rect x="206" y="38" width="150" height="106" fill="#6A35FF" />
          <rect x="206" y="160" width="150" height="102" fill="#C4F23A" />
          <text
            x="64"
            y="148"
            fill="#F5F2FF"
            fontSize="56"
            fontWeight="700"
            fontFamily="Space Grotesk, sans-serif"
            letterSpacing="-2"
          >
            04
          </text>
          <text
            x="66"
            y="242"
            fill="#A69DCC"
            fontSize="11"
            fontFamily="JetBrains Mono, monospace"
            letterSpacing="1.6"
          >
            MONO GRID
          </text>
          <line x1="224" y1="194" x2="338" y2="194" stroke="#140A33" strokeWidth="2.5" />
          <line x1="224" y1="214" x2="310" y2="214" stroke="#140A33" strokeWidth="2.5" />
          <line x1="224" y1="234" x2="328" y2="234" stroke="#6A35FF" strokeWidth="2.5" />
        </svg>
      );

    case 'vellum-type':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio="xMidYMid slice">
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

    case 'substation-nocturnes':
      return (
        <svg viewBox="0 0 400 300" className={className} preserveAspectRatio="xMidYMid slice">
          <rect width="400" height="300" fill="#0E0826" />
          {[28, 52, 76, 100, 124, 148, 172].map((r, i) => (
            <circle
              key={r}
              cx="200"
              cy="150"
              r={r}
              fill="none"
              stroke={i === 2 ? '#CFFF4A' : i === 4 ? '#E26BFF' : '#8F6CFF'}
              strokeWidth={i === 2 ? 2.4 : 1.2}
              opacity={i === 2 ? 0.95 : 0.2 + i * 0.06}
            />
          ))}
          <line x1="200" y1="24" x2="200" y2="276" stroke="#34E3A6" strokeWidth="1.5" opacity="0.65" />
          <circle cx="200" cy="150" r="7" fill="#CFFF4A" />
          <text
            x="26"
            y="274"
            fill="#A69DCC"
            fontSize="11"
            fontFamily="JetBrains Mono, monospace"
            letterSpacing="1.6"
          >
            HALL 4 · LEIPZIG · BINAURAL
          </text>
        </svg>
      );
  }
};
