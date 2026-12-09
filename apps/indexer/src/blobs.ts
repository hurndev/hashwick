import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type ReadStream,
} from 'node:fs';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';

/** Thrown when writing a new blob would exceed the configured total disk quota. */
export class BlobQuotaExceededError extends Error {
  constructor(readonly maxTotalBytes: number) {
    super(`Blob store total quota exceeded (${maxTotalBytes} bytes)`);
    this.name = 'BlobQuotaExceededError';
  }
}

/** Content-addressed local HTTP blob store keyed by exact 64-char SHA-256 hex digest. */
export class BlobStore {
  private totalBytes = 0;

  constructor(
    private readonly rootDir: string,
    private readonly maxBytes: number,
    private readonly maxTotalBytes?: number,
  ) {
    mkdirSync(rootDir, { recursive: true });
    for (const entry of readdirSync(rootDir)) {
      // Never count in-flight upload temp files toward the committed quota.
      if (entry.startsWith('.upload-')) continue;
      try {
        const info = statSync(join(rootDir, entry));
        if (info.isFile()) this.totalBytes += info.size;
      } catch {
        // Ignore files that disappear or are not regular files during startup.
      }
    }
  }

  put(data: Uint8Array): { sha256: string; sizeBytes: number } {
    if (data.byteLength > this.maxBytes) {
      throw new Error(`Blob exceeds max upload size (${this.maxBytes} bytes)`);
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    const dest = this.pathFor(sha256);
    if (!existsSync(dest)) {
      if (
        this.maxTotalBytes !== undefined &&
        this.totalBytes + data.byteLength > this.maxTotalBytes
      ) {
        throw new BlobQuotaExceededError(this.maxTotalBytes);
      }
      writeFileSync(dest, data);
      this.totalBytes += data.byteLength;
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
          // Wait for backpressure to clear. Remove the error listener on drain so repeated
          // backpressure waits never accumulate listeners on the same write stream.
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              output.off('error', onError);
              resolve();
            };
            const onError = (err: Error) => {
              output.off('drain', onDrain);
              reject(err);
            };
            output.once('drain', onDrain);
            output.once('error', onError);
          });
        }
      }
      output.end();
      await finished(output);
      const sha256 = hasher.digest('hex');
      const dest = this.pathFor(sha256);
      if (!existsSync(dest)) {
        if (
          this.maxTotalBytes !== undefined &&
          this.totalBytes + total > this.maxTotalBytes
        ) {
          throw new BlobQuotaExceededError(this.maxTotalBytes);
        }
        renameSync(tempPath, dest);
        this.totalBytes += total;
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

  /** Remove a stored blob from disk and release its quota. Returns false if it was not present. */
  delete(sha256: string): boolean {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return false;
    const dest = this.pathFor(sha256);
    let sizeBytes: number;
    try {
      const info = statSync(dest);
      if (!info.isFile()) return false;
      sizeBytes = info.size;
    } catch {
      return false;
    }
    try {
      rmSync(dest, { force: true });
    } catch {
      return false;
    }
    this.totalBytes = Math.max(0, this.totalBytes - sizeBytes);
    return true;
  }

  /**
   * Delete stale content-addressed blobs that no non-rejected listing references.
   * In-flight `.upload-*` temp files and non-64-hex entries are always skipped.
   * Returns the number of blobs removed.
   */
  pruneOrphans(referencedHashes: Set<string>, maxAgeMs: number): number {
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const entry of readdirSync(this.rootDir)) {
      if (entry.startsWith('.upload-')) continue;
      if (!/^[0-9a-f]{64}$/.test(entry)) continue;
      if (referencedHashes.has(entry)) continue;
      const dest = join(this.rootDir, entry);
      try {
        const info = statSync(dest);
        if (!info.isFile() || info.mtimeMs >= cutoff) continue;
        rmSync(dest, { force: true });
        this.totalBytes = Math.max(0, this.totalBytes - info.size);
        removed += 1;
      } catch {
        // Ignore files that disappear or cannot be statted/removed between scans.
      }
    }
    return removed;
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
