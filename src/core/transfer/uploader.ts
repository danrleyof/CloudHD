import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { createSha256, EMPTY_SHA256 } from '../hashing.js';
import type { ConfigStore } from '../config.js';
import type { AccountManager } from '../accounts.js';
import type { ObjectStore } from '../db/objects.js';
import type { EventBus } from '../events.js';
import type { Logger } from '../logger.js';
import type { ManifestStore } from '../manifest.js';
import { planChunks } from '../planner.js';
import type { ProviderRegistry } from '../providers/provider.js';
import type { TransferManager } from '../transfers.js';
import type { Account, ChunkRecord, ObjectRecord } from '../types.js';
import type { AppPaths } from '../paths.js';
import { InsufficientSpaceError, ProviderError, errorMessage } from '../errors.js';
import { mimeFromName, uuid } from '../util.js';
import { StreamReader, removeQuietly } from './stream-reader.js';

export interface UploadStreamInput {
  stream: Readable;
  sizeBytes: number;
  name: string;
  mimeType?: string;
  signal?: AbortSignal;
}

export class Uploader {
  constructor(
    private readonly paths: AppPaths,
    private readonly config: ConfigStore,
    private readonly accounts: AccountManager,
    private readonly providers: ProviderRegistry,
    private readonly objects: ObjectStore,
    private readonly manifests: ManifestStore,
    private readonly transfers: TransferManager,
    private readonly events: EventBus,
    private readonly logger: Logger,
  ) {}

  async uploadStream(input: UploadStreamInput): Promise<ObjectRecord> {
    if (input.sizeBytes < 0) throw new Error('Tamanho inválido.');
    const transferId = this.transfers.start({
      direction: 'upload',
      name: input.name,
      total: input.sizeBytes,
      phase: 'preparing',
    });

    const objectId = uuid();
    const spoolDir = path.join(this.paths.spoolDir, objectId);
    const reader = new StreamReader(input.stream, input.signal);
    const fileHash = createSha256();
    let uploadedChunks: ChunkRecord[] = [];

    try {
      this.transfers.update(transferId, { phase: 'planning' }, true);
      const plan = await this.makePlan(input.sizeBytes);
      const chunkSize = plan.chunkSizeBytes;
      const object: ObjectRecord = {
        id: objectId,
        name: input.name,
        sizeBytes: input.sizeBytes,
        mimeType: input.mimeType ?? mimeFromName(input.name),
        sha256: '',
        chunkSizeBytes: chunkSize,
        totalChunks: plan.chunks.length,
        status: 'uploading',
        createdAt: Date.now(),
        completedAt: null,
      };
      this.objects.create(object);
      this.transfers.update(transferId, { objectId, phase: 'receiving' }, true);

      if (input.sizeBytes === 0) {
        this.objects.complete(objectId, EMPTY_SHA256, 0);
        const done = {
          ...object,
          sha256: EMPTY_SHA256,
          status: 'completed' as const,
          completedAt: Date.now(),
        };
        this.manifests.write(
          // Empty objects have no chunks; manifest is still useful for metadata.
          {
            version: 1,
            id: done.id,
            name: done.name,
            size: 0,
            sha256: EMPTY_SHA256,
            chunkSize: done.chunkSizeBytes,
            provider: 'google_drive',
            accounts: this.accounts.list().map((account) => ({ email: account.email })),
            chunks: [],
            createdAt: done.createdAt,
          },
        );
        this.transfers.complete(transferId, 0, objectId);
        this.events.emit('object.updated', { objectId, reason: 'uploaded' });
        return done;
      }

      await mkdir(spoolDir, { recursive: true });
      const accountById = new Map(this.accounts.list().map((account) => [account.id, account]));
      uploadedChunks = plan.chunks.map((planned) => ({
        id: randomUUID(),
        objectId,
        idx: planned.index,
        sizeBytes: planned.size,
        sha256: '',
        accountId: planned.accountId,
        remoteFileId: null,
        remoteFolderId: null,
        uploadedBytes: 0,
        status: 'pending' as const,
        createdAt: Date.now(),
        uploadedAt: null,
      }));
      this.objects.createChunks(uploadedChunks);

      let uploadedBytes = 0;
      for (const planned of plan.chunks) {
        const chunk = uploadedChunks.find((candidate) => candidate.idx === planned.index);
        if (!chunk) throw new Error(`Pedaço ${planned.index} não registrado.`);
        const chunkPath = path.join(spoolDir, `${String(planned.index).padStart(6, '0')}.part`);
        const chunkHash = createSha256();

        this.transfers.update(transferId, { phase: 'receiving', bytes: uploadedBytes }, true);
        await reader.readToFile(chunkPath, planned.size, (bytes) => {
          chunkHash.update(bytes);
          fileHash.update(bytes);
        });

        chunk.sha256 = chunkHash.digest('hex');
        chunk.sizeBytes = planned.size;
        this.objects.updateChunk(chunk);

        this.transfers.update(transferId, { phase: 'uploading', bytes: uploadedBytes }, true);
        const baseBytes = uploadedBytes;
        const ref = await this.uploadWithFallback(chunk, chunkPath, accountById, (chunkBytes) => {
          this.transfers.update(transferId, {
            phase: 'uploading',
            bytes: Math.min(input.sizeBytes, baseBytes + chunkBytes),
          });
        });

        chunk.remoteFileId = ref.fileId;
        chunk.remoteFolderId = ref.folderId;
        chunk.uploadedBytes = planned.size;
        chunk.status = 'uploaded';
        chunk.uploadedAt = Date.now();
        this.objects.updateChunk(chunk);
        uploadedBytes += planned.size;
        this.transfers.update(transferId, { phase: 'uploading', bytes: uploadedBytes }, true);
        await removeQuietly(chunkPath);
      }

      await reader.ensureExhausted();
      const digest = fileHash.digest('hex');
      this.transfers.update(transferId, { phase: 'finalizing', bytes: input.sizeBytes }, true);
      this.objects.complete(objectId, digest, plan.chunks.length);

      const completed: ObjectRecord = {
        ...object,
        sha256: digest,
        status: 'completed',
        completedAt: Date.now(),
      };
      const chunks = this.objects.chunks(objectId);
      this.manifests.write({
        version: 1,
        id: completed.id,
        name: completed.name,
        size: completed.sizeBytes,
        sha256: digest,
        chunkSize: completed.chunkSizeBytes,
        provider: 'google_drive',
        accounts: this.accounts.list().map((account) => ({ email: account.email })),
        chunks: chunks.map((item) => ({
          index: item.idx,
          size: item.sizeBytes,
          sha256: item.sha256,
          accountEmail: accountById.get(item.accountId)?.email ?? item.accountId,
          driveFileId: item.remoteFileId ?? '',
          driveFileName: `${String(item.idx).padStart(6, '0')}.part`,
        })),
        createdAt: completed.createdAt,
      });

      await rm(spoolDir, { recursive: true, force: true });
      this.transfers.complete(transferId, input.sizeBytes, objectId);
      this.events.emit('object.updated', { objectId, reason: 'uploaded' });
      this.events.emit('volume.updated', { reason: 'object_uploaded' });
      void this.accounts.refreshAll().catch(() => undefined);
      return completed;
    } catch (error) {
      const message = errorMessage(error);
      this.transfers.fail(transferId, message);
      this.logger.warn('Upload falhou', { name: input.name, error: message });
      this.objects.setStatus(objectId, 'failed');
      await this.cleanupFailedUpload(uploadedChunks, spoolDir);
      throw error;
    } finally {
      reader.destroy();
    }
  }

  private async makePlan(sizeBytes: number) {
    const config = this.config.get();
    let accounts = this.accounts.list();
    const stale = accounts.filter(
      (account) => !account.quotaCheckedAt || Date.now() - account.quotaCheckedAt > 10 * 60_000,
    );
    for (const account of stale) {
      await this.accounts.refreshQuota(account.id).catch(() => undefined);
    }
    accounts = this.accounts.list();

    try {
      return planChunks(
        sizeBytes,
        accounts.map((account) => ({ id: account.id, freeBytes: this.freeFor(account) })),
        config.chunkSizeBytes,
        config.safetyMarginBytes,
      );
    } catch (error) {
      if (!(error instanceof InsufficientSpaceError)) throw error;
      await this.accounts.refreshAll().catch(() => undefined);
      accounts = this.accounts.list();
      return planChunks(
        sizeBytes,
        accounts.map((account) => ({ id: account.id, freeBytes: this.freeFor(account) })),
        config.chunkSizeBytes,
        config.safetyMarginBytes,
      );
    }
  }

  private async uploadWithFallback(
    chunk: ChunkRecord,
    filePath: string,
    accountById: Map<string, Account>,
    onProgress: (bytes: number) => void,
  ) {
    const attempted = new Set<string>();
    let lastError: unknown;
    while (attempted.size < accountById.size) {
      const account = accountById.get(chunk.accountId);
      if (!account) throw new ProviderError('Conta do pedaço não existe mais.', 'account_missing');
      attempted.add(account.id);
      try {
        const provider = this.providers.get(account.provider);
        const ctx = this.accounts.context(account);
        const folderId = await provider.ensureObjectFolder(ctx, chunk.objectId);
        return await provider.uploadChunk(ctx, {
          objectId: chunk.objectId,
          folderId,
          index: chunk.idx,
          filePath,
          sizeBytes: chunk.sizeBytes,
          sha256: chunk.sha256,
          onProgress,
        });
      } catch (error) {
        lastError = error;
        const retryable = error instanceof ProviderError && error.retryable;
        if (retryable) throw error;
        this.logger.warn('Pedaço falhou na conta; tentando outra', {
          chunk: chunk.idx,
          account: account.email,
          error: errorMessage(error),
        });
        const fallback = this.accounts
          .list()
          .find(
            (candidate) =>
              !attempted.has(candidate.id) &&
              this.freeFor(candidate) >= chunk.sizeBytes + this.config.get().safetyMarginBytes,
          );
        if (!fallback) break;
        chunk.accountId = fallback.id;
        accountById.set(fallback.id, fallback);
        this.objects.updateChunk(chunk);
      }
    }
    throw lastError ?? new ProviderError('Nenhuma conta disponível para o pedaço.', 'no_account');
  }

  private freeFor(account: Account): number {
    return Math.max(0, account.quotaLimitBytes - account.quotaUsedBytes);
  }

  private async cleanupFailedUpload(chunks: ChunkRecord[], spoolDir: string): Promise<void> {
    for (const chunk of chunks) {
      if (chunk.status !== 'uploaded' || !chunk.remoteFileId) continue;
      const account = this.accounts.list().find((candidate) => candidate.id === chunk.accountId);
      if (!account) continue;
      await this.providers
        .get(account.provider)
        .deleteChunk(this.accounts.context(account), chunk)
        .catch(() => undefined);
    }
    await rm(spoolDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
