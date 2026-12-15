import type { Readable } from 'node:stream';
import { open, unlink } from 'node:fs/promises';
import type { Hash } from 'node:crypto';

/**
 * Pulls exact byte ranges out of a Node Readable without loading the file in
 * memory. Used by the WebDAV ingest path and by the CLI uploader.
 */
export class StreamReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private buffer: Buffer | null = null;
  private bufferOffset = 0;
  private done = false;
  private consumed = 0;

  constructor(
    private readonly stream: Readable,
    private readonly signal?: AbortSignal,
  ) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  get bytesConsumed(): number {
    return this.consumed;
  }

  async readToFile(
    filePath: string,
    size: number,
    onBytes: (chunk: Buffer) => void,
  ): Promise<void> {
    const handle = await open(filePath, 'w');
    let remaining = size;
    try {
      while (remaining > 0) {
        this.throwIfAborted();
        if (!this.buffer || this.bufferOffset >= this.buffer.length) {
          const next = await this.iterator.next();
          if (next.done) {
            throw new Error(`Fluxo terminou antes do esperado (faltaram ${remaining} bytes).`);
          }
          this.buffer = next.value;
          this.bufferOffset = 0;
          if (this.buffer.length === 0) continue;
        }
        const available = this.buffer.length - this.bufferOffset;
        const take = Math.min(available, remaining);
        const slice = this.buffer.subarray(this.bufferOffset, this.bufferOffset + take);
        await handle.write(slice);
        this.bufferOffset += take;
        remaining -= take;
        this.consumed += take;
        onBytes(slice);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async ensureExhausted(): Promise<void> {
    if (this.buffer && this.bufferOffset < this.buffer.length) {
      throw new Error('Fluxo contém bytes além do Content-Length declarado.');
    }
    if (this.done) return;
    const next = await this.iterator.next();
    this.done = true;
    if (!next.done && next.value.length > 0) {
      throw new Error('Fluxo contém bytes além do Content-Length declarado.');
    }
  }

  async drainToFile(filePath: string, onBytes: (chunk: Buffer) => void): Promise<number> {
    const handle = await open(filePath, 'w');
    let total = 0;
    try {
      while (true) {
        this.throwIfAborted();
        if (!this.buffer || this.bufferOffset >= this.buffer.length) {
          const next = await this.iterator.next();
          if (next.done) break;
          this.buffer = next.value;
          this.bufferOffset = 0;
          if (this.buffer.length === 0) continue;
        }
        const slice = this.buffer.subarray(this.bufferOffset);
        await handle.write(slice);
        this.bufferOffset = this.buffer.length;
        this.consumed += slice.length;
        total += slice.length;
        onBytes(slice);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
    return total;
  }

  destroy(): void {
    this.stream.destroy();
  }

  private throwIfAborted(): void {
    if (this.signal?.aborted) {
      throw new DOMException('Operação cancelada.', 'AbortError');
    }
  }
}

export async function removeQuietly(filePath: string): Promise<void> {
  await unlink(filePath).catch(() => undefined);
}

export function feedHash(hash: Hash, chunk: Buffer): void {
  hash.update(chunk);
}
