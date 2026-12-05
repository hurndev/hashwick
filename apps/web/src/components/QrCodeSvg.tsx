import React from 'react';

interface QrCodeSvgProps {
  seed: string;
  size?: number;
}

// Deterministic visual QR matrix for UI mockups (replaced with real BIP21 QR encoder in MVP)
export const QrCodeSvg: React.FC<QrCodeSvgProps> = ({ seed, size = 148 }) => {
  const grid = 21;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  const isFinder = (r: number, c: number) => {
    const inTopLeft = r < 7 && c < 7;
    const inTopRight = r < 7 && c >= grid - 7;
    const inBottomLeft = r >= grid - 7 && c < 7;
    return inTopLeft || inTopRight || inBottomLeft;
  };

  const finderCell = (r: number, c: number) => {
    const lr = r >= grid - 7 ? r - (grid - 7) : r;
    const lc = c >= grid - 7 ? c - (grid - 7) : c;
    if (lr === 0 || lr === 6 || lc === 0 || lc === 6) return true;
    if (lr >= 2 && lr <= 4 && lc >= 2 && lc <= 4) return true;
    return false;
  };

  const cells: Array<{ r: number; c: number }> = [];
  for (let r = 0; r < grid; r++) {
    for (let c = 0; c < grid; c++) {
      if (isFinder(r, c)) {
        if (finderCell(r, c)) cells.push({ r, c });
        continue;
      }
      const inQuietBorder =
        (r === 7 && c < 8) ||
        (c === 7 && r < 8) ||
        (r === 7 && c >= grid - 8) ||
        (c === grid - 8 && r < 8) ||
        (r === grid - 8 && c < 8) ||
        (c === 7 && r >= grid - 8);
      if (inQuietBorder) continue;

      const bit = Math.imul(hash ^ (r * 31 + c * 17), 2654435761) >>> 28;
      if (bit % 2 === 0) {
        cells.push({ r, c });
      }
    }
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${grid + 2} ${grid + 2}`}
      className="rounded-lg bg-white p-1.5 border border-[var(--hw-border)]"
      role="img"
      aria-label="Bitcoin Cash escrow payment QR code"
    >
      <rect width={grid + 2} height={grid + 2} fill="#FFFFFF" />
      {cells.map(({ r, c }) => (
        <rect key={`${r}-${c}`} x={c + 1} y={r + 1} width="1" height="1" fill="#171614" />
      ))}
    </svg>
  );
};
