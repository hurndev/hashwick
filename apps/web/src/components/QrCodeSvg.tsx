import React, { useMemo } from 'react';
import QRCode from 'qrcode';
import { chainName } from '../lib/chainConfig';

interface QrCodeSvgProps {
  value: string;
  size?: number;
}

/**
 * Pure vector SVG QR code renderer using `QRCode.create()`.
 * Avoids HTML <canvas> / toDataURL() completely so Firefox Resist Fingerprinting,
 * LibreWolf, Tor Browser, and Brave canvas shields never corrupt the QR image.
 */
export const QrCodeSvg: React.FC<QrCodeSvgProps> = ({ value, size = 172 }) => {
  const qr = useMemo(() => {
    if (!value) return null;
    try {
      const generated = QRCode.create(value, { errorCorrectionLevel: 'M' });
      const count = generated.modules.size;
      const data = generated.modules.data;
      const parts: string[] = [];
      for (let y = 0; y < count; y++) {
        for (let x = 0; x < count; x++) {
          if (data[y * count + x]) {
            parts.push(`M${x},${y}h1v1h-1z`);
          }
        }
      }
      return { count, path: parts.join('') };
    } catch {
      return null;
    }
  }, [value]);

  if (!qr) {
    return (
      <div
        style={{ width: size, height: size }}
        className="rounded-xl bg-white border border-[var(--hw-border)] flex items-center justify-center text-sm font-mono-code text-black/50"
      >
        QR…
      </div>
    );
  }

  const margin = 2;
  const viewBoxSize = qr.count + margin * 2;

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${viewBoxSize} ${viewBoxSize}`}
      role="img"
      aria-label={`${
        value.startsWith('kaspa:') || value.startsWith('kaspatest:')
          ? 'Kaspa'
          : value.startsWith('bitcoincash:') || value.startsWith('bchtest:')
            ? 'Bitcoin Cash'
            : chainName()
      } payment QR code for ${value}`}
      shapeRendering="crispEdges"
      className="rounded-xl bg-white border border-[var(--hw-border)] shrink-0"
    >
      <rect width={viewBoxSize} height={viewBoxSize} fill="#ffffff" />
      <path d={qr.path} transform={`translate(${margin}, ${margin})`} fill="#09090d" />
    </svg>
  );
};
