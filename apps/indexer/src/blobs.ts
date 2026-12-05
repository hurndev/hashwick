import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Content-addressed local HTTP blob store keyed by exact 64-char SHA-256 hex digest. */
export class BlobStore {
  constructor(
    private readonly rootDir: string,
    private readonly maxBytes: number,
  ) {
    mkdirSync(rootDir, { recursive: true });
  }

  put(data: Uint8Array): { sha256: string; sizeBytes: number } {
    if (data.byteLength > this.maxBytes) {
      throw new Error(`Blob exceeds max upload size (${this.maxBytes} bytes)`);
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    const dest = this.pathFor(sha256);
    if (!existsSync(dest)) {
      writeFileSync(dest, data);
    }
    return { sha256, sizeBytes: data.byteLength };
  }

  get(sha256: string): Buffer | null {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
    const dest = this.pathFor(sha256);
    if (!existsSync(dest)) return null;
    return readFileSync(dest);
  }

  private pathFor(sha256: string): string {
    return join(this.rootDir, sha256);
  }
}
