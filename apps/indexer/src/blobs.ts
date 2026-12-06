import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type ReadStream,
} from 'node:fs';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';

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

  /**
   * Stream a request body directly to disk while hashing it.
   * Large archives never pass through a fully buffered JavaScript string or Buffer.
   */
  async putStream(
    stream: AsyncIterable<Buffer | Uint8Array>,
    maxBytes = this.maxBytes,
  ): Promise<{ sha256: string; sizeBytes: number }> {
    const tempPath = join(this.rootDir, `.upload-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const output = createWriteStream(tempPath);
    const hasher = createHash('sha256');
    let total = 0;
    try {
      for await (const raw of stream) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        total += chunk.length;
        if (total > maxBytes) {
          throw new Error(`Blob exceeds max upload size (${maxBytes} bytes)`);
        }
        hasher.update(chunk);
        if (!output.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            output.once('drain', resolve);
            output.once('error', reject);
          });
        }
      }
      output.end();
      await finished(output);
      const sha256 = hasher.digest('hex');
      const dest = this.pathFor(sha256);
      if (!existsSync(dest)) {
        renameSync(tempPath, dest);
      } else {
        rmSync(tempPath, { force: true });
      }
      return { sha256, sizeBytes: total };
    } catch (err) {
      output.destroy();
      rmSync(tempPath, { force: true });
      throw err;
    }
  }

  get(sha256: string): Buffer | null {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
    const dest = this.pathFor(sha256);
    if (!existsSync(dest)) return null;
    return readFileSync(dest);
  }

  stat(sha256: string): { sizeBytes: number } | null {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
    const dest = this.pathFor(sha256);
    if (!existsSync(dest)) return null;
    return { sizeBytes: statSync(dest).size };
  }

  /** Stream full blob or inclusive byte range `[start, end]` without buffering into RAM. */
  createStream(sha256: string, range?: { start: number; end: number }): ReadStream | null {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
    const dest = this.pathFor(sha256);
    if (!existsSync(dest)) return null;
    return range ? createReadStream(dest, { start: range.start, end: range.end }) : createReadStream(dest);
  }

  private pathFor(sha256: string): string {
    return join(this.rootDir, sha256);
  }
}
