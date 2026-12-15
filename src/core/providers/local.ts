import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import type { ChunkRecord, ProviderId, Quota, UploadedChunkRef } from '../types.js';
import { ProviderError } from '../errors.js';
import type {
  AuthContext,
  DownloadChunkInput,
  StorageProvider,
  UploadChunkInput,
} from './provider.js';

/**
 * Filesystem-backed provider used for tests and `CLOUDHD_DEMO=1`. It mimics a
 * Google Drive account with a fixed quota so the full mount/upload/download
 * path can be exercised without credentials.
 */
export class LocalProvider implements StorageProvider {
  readonly id: ProviderId = 'local';

  constructor(
    private readonly rootDir: string,
    private readonly defaultQuotaBytes = 15 * 1024 ** 3,
  ) {}

  async getQuota(ctx: AuthContext): Promise<Quota> {
    const accountDir = this.accountDir(ctx.account.id);
    let used = 0;
    try {
      const { readdir } = await import('node:fs/promises');
      const objects = await readdir(accountDir, { withFileTypes: true });
      for (const object of objects) {
        if (!object.isDirectory()) continue;
        const objectDir = path.join(accountDir, object.name);
        const files = await readdir(objectDir, { withFileTypes: true });
        for (const file of files) {
          if (!file.isFile()) continue;
          used += (await stat(path.join(objectDir, file.name))).size;
        }
      }
    } catch {
      used = 0;
    }
    const limit =
      ctx.account.quotaLimitBytes > 0 ? ctx.account.quotaLimitBytes : this.defaultQuotaBytes;
    return { limitBytes: limit, usedBytes: used };
  }

  async ensureObjectFolder(ctx: AuthContext, objectId: string): Promise<string> {
    const dir = path.join(this.accountDir(ctx.account.id), objectId);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  async uploadChunk(ctx: AuthContext, input: UploadChunkInput): Promise<UploadedChunkRef> {
    const dir = await this.ensureObjectFolder(ctx, input.objectId);
    const dest = path.join(dir, `${String(input.index).padStart(6, '0')}.part`);
    await this.copyWithProgress(
      input.filePath,
      dest,
      input.sizeBytes,
      input.onProgress,
      input.signal,
    );
    return { fileId: dest, folderId: dir };
  }

  async downloadChunk(ctx: AuthContext, input: DownloadChunkInput): Promise<void> {
    const remote = input.chunk.remoteFileId;
    if (!remote) throw new ProviderError('Pedaço sem arquivo remoto.', 'chunk_missing', 500);
    await mkdir(path.dirname(input.destPath), { recursive: true });
    await this.copyWithProgress(
      remote,
      input.destPath,
      input.chunk.sizeBytes,
      input.onProgress,
      input.signal,
    );
  }

  async deleteChunk(_ctx: AuthContext, chunk: ChunkRecord): Promise<void> {
    if (!chunk.remoteFileId) return;
    await rm(chunk.remoteFileId, { force: true });
  }

  async verifyChunk(_ctx: AuthContext, chunk: ChunkRecord): Promise<boolean> {
    if (!chunk.remoteFileId) return false;
    try {
      const info = await stat(chunk.remoteFileId);
      return info.size === chunk.sizeBytes;
    } catch {
      return false;
    }
  }

  private accountDir(accountId: string): string {
    return path.join(this.rootDir, accountId);
  }

  private async copyWithProgress(
    source: string,
    destination: string,
    total: number,
    onProgress?: (bytes: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    let written = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        written += chunk.length;
        onProgress?.(written);
        callback(null, chunk);
      },
    });
    await pipeline(createReadStream(source), meter, createWriteStream(destination), { signal });
    if (written !== total) {
      await rm(destination, { force: true });
      throw new ProviderError(
        `Cópia local incompleta: ${written} de ${total} bytes.`,
        'short_write',
        500,
        true,
      );
    }
  }
}
