import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { sha256File } from '../hashing.js';
import type { AccountManager } from '../accounts.js';
import type { ConfigStore } from '../config.js';
import type { ObjectStore } from '../db/objects.js';
import type { Logger } from '../logger.js';
import type { AppPaths } from '../paths.js';
import type { ProviderRegistry } from '../providers/provider.js';
import type { TransferManager } from '../transfers.js';
import type { ChunkRecord, ObjectRecord } from '../types.js';
import { ProviderError, errorMessage } from '../errors.js';
import { mapPool, uuid } from '../util.js';

export interface StreamRange {
  start: number;
  end: number;
}

export class Downloader {
  constructor(
    private readonly paths: AppPaths,
    private readonly config: ConfigStore,
    private readonly accounts: AccountManager,
    private readonly providers: ProviderRegistry,
    private readonly objects: ObjectStore,
    private readonly transfers: TransferManager,
    private readonly logger: Logger,
  ) {}

  async downloadToFile(
    object: ObjectRecord,
    destination: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const transferId = this.transfers.start({
      direction: 'download',
      name: object.name,
      total: object.sizeBytes,
      phase: 'preparing',
      objectId: object.id,
    });
    const chunks = this.objects.chunks(object.id);
    const tempDir = path.join(this.paths.spoolDir, `download-${object.id}-${uuid()}`);
    const progress = new Map<number, number>();
    let completed = false;

    try {
      await mkdir(path.dirname(destination), { recursive: true });
      await mkdir(tempDir, { recursive: true });
      const temps = await mapPool(chunks, this.config.get().downloadConcurrency, async (chunk) => {
        const tempPath = path.join(tempDir, `${String(chunk.idx).padStart(6, '0')}.part`);
        await this.downloadChunkVerified(chunk, tempPath, signal, (bytes) => {
          progress.set(chunk.idx, bytes);
          this.transfers.update(transferId, {
            phase: 'downloading',
            bytes: Math.min(
              object.sizeBytes,
              [...progress.values()].reduce((sum, value) => sum + value, 0),
            ),
          });
        });
        progress.set(chunk.idx, chunk.sizeBytes);
        return tempPath;
      });

      this.transfers.update(transferId, { phase: 'merging', bytes: object.sizeBytes }, true);
      const temporaryOutput = `${destination}.cloudhd-part`;
      await this.mergeFiles(temps, temporaryOutput);
      const digest = await sha256File(temporaryOutput);
      if (digest !== object.sha256) {
        throw new Error(
          `SHA-256 do arquivo montado não confere. Esperado ${object.sha256}, obtido ${digest}.`,
        );
      }
      await rm(destination, { force: true });
      await rename(temporaryOutput, destination);
      this.transfers.complete(transferId, object.sizeBytes, object.id);
      completed = true;
    } catch (error) {
      this.transfers.fail(transferId, errorMessage(error));
      throw error;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      if (!completed) {
        await rm(`${destination}.cloudhd-part`, { force: true }).catch(() => undefined);
      }
    }
  }

  async *streamObject(
    object: ObjectRecord,
    range: StreamRange,
    transferId: string,
    signal?: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const chunks = this.objects.chunks(object.id);
    if (chunks.length === 0 && object.sizeBytes > 0) {
      throw new ProviderError('Objeto sem pedaços registrados.', 'object_corrupt');
    }
    let offset = 0;
    let sent = 0;
    const total = range.end - range.start + 1;
    const tempDir = path.join(this.paths.spoolDir, `read-${object.id}-${uuid()}`);
    await mkdir(tempDir, { recursive: true });

    try {
      for (const chunk of chunks) {
        const chunkStart = offset;
        const chunkEnd = offset + chunk.sizeBytes - 1;
        offset += chunk.sizeBytes;
        if (chunkEnd < range.start) continue;
        if (chunkStart > range.end) break;

        const tempPath = path.join(tempDir, `${String(chunk.idx).padStart(6, '0')}.part`);
        this.transfers.update(transferId, { phase: 'downloading', bytes: sent }, true);
        await this.downloadChunkVerified(chunk, tempPath, signal, (bytes) => {
          this.transfers.update(transferId, {
            phase: 'downloading',
            bytes: Math.min(total, sent + Math.min(bytes, chunk.sizeBytes)),
          });
        });

        this.transfers.update(transferId, { phase: 'verifying', bytes: sent }, true);
        const localStart = Math.max(0, range.start - chunkStart);
        const localEnd = Math.min(chunk.sizeBytes - 1, range.end - chunkStart);
        const stream = createReadStream(tempPath, { start: localStart, end: localEnd });
        try {
          for await (const data of stream) {
            if (signal?.aborted) throw new DOMException('Operação cancelada.', 'AbortError');
            sent += (data as Buffer).length;
            this.transfers.update(transferId, { phase: 'downloading', bytes: sent });
            yield data as Buffer;
          }
        } finally {
          stream.destroy();
          await rm(tempPath, { force: true }).catch(() => undefined);
        }
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async deleteRemoteObject(object: ObjectRecord): Promise<void> {
    const chunks = this.objects.chunks(object.id);
    for (const chunk of chunks) {
      const account = this.accounts.list().find((candidate) => candidate.id === chunk.accountId);
      if (!account) continue;
      try {
        await this.providers
          .get(account.provider)
          .deleteChunk(this.accounts.context(account), chunk);
      } catch (error) {
        this.logger.warn('Falha ao apagar pedaço remoto', {
          objectId: object.id,
          chunk: chunk.idx,
          error: errorMessage(error),
        });
        throw error;
      }
    }
  }

  async verifyObject(objectId: string): Promise<{ ok: boolean; missing: number[] }> {
    const object = this.objects.get(objectId);
    if (!object) throw new ProviderError('Objeto não encontrado.', 'not_found', 404);
    const chunks = this.objects.chunks(objectId);
    const missing: number[] = [];
    for (const chunk of chunks) {
      const account = this.accounts.list().find((candidate) => candidate.id === chunk.accountId);
      if (!account) {
        missing.push(chunk.idx);
        continue;
      }
      const ok = await this.providers
        .get(account.provider)
        .verifyChunk(this.accounts.context(account), chunk)
        .catch(() => false);
      if (!ok) missing.push(chunk.idx);
    }
    return { ok: missing.length === 0, missing };
  }

  private async downloadChunkVerified(
    chunk: ChunkRecord,
    destPath: string,
    signal: AbortSignal | undefined,
    onProgress: (bytes: number) => void,
  ): Promise<void> {
    const account = this.accounts.list().find((candidate) => candidate.id === chunk.accountId);
    if (!account) throw new ProviderError('Conta do pedaço não existe mais.', 'account_missing');

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await rm(destPath, { force: true });
      await this.providers.get(account.provider).downloadChunk(this.accounts.context(account), {
        chunk,
        destPath,
        onProgress,
        signal,
      });
      const digest = await sha256File(destPath);
      if (!chunk.sha256 || digest === chunk.sha256) return;
      this.logger.warn('Pedaço corrompido; baixando de novo', {
        objectId: chunk.objectId,
        chunk: chunk.idx,
        attempt,
      });
    }
    throw new ProviderError(`Pedaço ${chunk.idx} falhou na verificação SHA-256.`, 'chunk_corrupt');
  }

  private async mergeFiles(files: string[], destination: string): Promise<void> {
    const output = createWriteStream(destination);
    try {
      for (const file of files) {
        for await (const chunk of createReadStream(file)) {
          if (!output.write(chunk)) await once(output, 'drain');
        }
      }
      await new Promise<void>((resolve, reject) => {
        output.once('error', reject);
        output.end(() => resolve());
      });
    } catch (error) {
      output.destroy();
      await rm(destination, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
