import { open, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import type { ChunkRecord, ProviderId, Quota, UploadedChunkRef } from '../types.js';
import { ProviderError, errorMessage } from '../errors.js';
import { withRetry } from '../util.js';
import type {
  AuthContext,
  DownloadChunkInput,
  StorageProvider,
  UploadChunkInput,
} from './provider.js';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const UPLOAD_PART = 8 * 1024 * 1024;
const FOLDER_MIME = 'application/vnd.google-apps.folder';

interface DriveErrorBody {
  error?: { message?: string; errors?: Array<{ reason?: string }> };
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

async function readError(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    const body = JSON.parse(text) as DriveErrorBody;
    return body.error?.message ?? `HTTP ${response.status}`;
  } catch {
    return text.slice(0, 300) || `HTTP ${response.status}`;
  }
}

export class GoogleDriveProvider implements StorageProvider {
  readonly id: ProviderId = 'google_drive';
  private readonly folderCache = new Map<string, string>();

  async getQuota(ctx: AuthContext): Promise<Quota> {
    const response = await this.authorized(ctx, `${DRIVE}/about?fields=storageQuota`);
    if (!response.ok) {
      throw new ProviderError(
        `Falha ao consultar cota: ${await readError(response)}`,
        'quota_failed',
        502,
        isRetryableStatus(response.status),
      );
    }
    const body = (await response.json()) as {
      storageQuota?: { limit?: string; usage?: string };
    };
    const used = Number(body.storageQuota?.usage ?? 0);
    const rawLimit = body.storageQuota?.limit;
    const limit = rawLimit ? Number(rawLimit) : used + 15 * 1024 ** 3;
    return {
      limitBytes: Number.isFinite(limit) ? limit : 0,
      usedBytes: Number.isFinite(used) ? used : 0,
    };
  }

  async ensureObjectFolder(ctx: AuthContext, objectId: string): Promise<string> {
    const cacheKey = `${ctx.account.id}:${objectId}`;
    const cached = this.folderCache.get(cacheKey);
    if (cached) return cached;

    const query = new URLSearchParams({
      q: `appProperties has { key='cloudhdObject' and value='${objectId}' } and mimeType='${FOLDER_MIME}' and trashed=false`,
      fields: 'files(id,name)',
      pageSize: '1',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    const found = await this.authorized(ctx, `${DRIVE}/files?${query.toString()}`);
    if (found.ok) {
      const body = (await found.json()) as { files?: Array<{ id: string }> };
      const id = body.files?.[0]?.id;
      if (id) {
        this.folderCache.set(cacheKey, id);
        return id;
      }
    }

    const create = await this.authorized(ctx, `${DRIVE}/files?supportsAllDrives=true&fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: `CloudHD ${objectId}`,
        mimeType: FOLDER_MIME,
        parents: ['root'],
        appProperties: { cloudhdObject: objectId, cloudhdKind: 'folder' },
      }),
    });
    if (!create.ok) {
      throw new ProviderError(
        `Falha ao criar pasta no Drive: ${await readError(create)}`,
        'folder_failed',
        502,
        isRetryableStatus(create.status),
      );
    }
    const created = (await create.json()) as { id?: string };
    if (!created.id) throw new ProviderError('Drive não retornou id da pasta.', 'folder_failed');
    this.folderCache.set(cacheKey, created.id);
    return created.id;
  }

  async uploadChunk(ctx: AuthContext, input: UploadChunkInput): Promise<UploadedChunkRef> {
    const metadata = {
      name: `${String(input.index).padStart(6, '0')}.part`,
      parents: [input.folderId],
      appProperties: {
        cloudhdObjectId: input.objectId,
        cloudhdChunkIndex: String(input.index),
        cloudhdSha256: input.sha256,
      },
    };

    let sessionUri = await this.createSession(ctx, metadata, input.sizeBytes);
    const handle = await open(input.filePath, 'r');
    let uploaded = 0;
    try {
      while (uploaded < input.sizeBytes) {
        const length = Math.min(UPLOAD_PART, input.sizeBytes - uploaded);
        const buffer = Buffer.allocUnsafe(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(
            buffer,
            filled,
            length - filled,
            uploaded + filled,
          );
          if (bytesRead === 0) throw new ProviderError('Arquivo local terminou antes do esperado.');
          filled += bytesRead;
        }

        const start = uploaded;
        const end = uploaded + length - 1;
        const result = await this.sendPart(ctx, sessionUri, buffer, start, end, input.sizeBytes);
        if (result.fileId) {
          input.onProgress?.(input.sizeBytes);
          return { fileId: result.fileId, folderId: input.folderId };
        }
        if (result.expired) {
          sessionUri = await this.createSession(ctx, metadata, input.sizeBytes);
          uploaded = 0;
          input.onProgress?.(0);
          continue;
        }
        uploaded += length;
        input.onProgress?.(uploaded);
      }
      throw new ProviderError('Upload concluído sem id de arquivo do Drive.', 'upload_failed');
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async downloadChunk(ctx: AuthContext, input: DownloadChunkInput): Promise<void> {
    if (!input.chunk.remoteFileId) {
      throw new ProviderError('Pedaço sem arquivo remoto.', 'chunk_missing');
    }
    await withRetry(
      async () => {
        await rm(input.destPath, { force: true });
        const response = await this.authorized(
          ctx,
          `${DRIVE}/files/${encodeURIComponent(input.chunk.remoteFileId as string)}?alt=media&supportsAllDrives=true`,
          { signal: input.signal },
        );
        if (!response.ok || !response.body) {
          throw new ProviderError(
            `Falha ao baixar pedaço: ${await readError(response)}`,
            'download_failed',
            502,
            isRetryableStatus(response.status),
          );
        }
        let written = 0;
        const meter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            written += chunk.length;
            input.onProgress?.(written);
            callback(null, chunk);
          },
        });
        await pipeline(
          Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
          meter,
          createWriteStream(input.destPath),
          { signal: input.signal },
        );
        if (written !== input.chunk.sizeBytes) {
          throw new ProviderError(
            `Download incompleto: ${written} de ${input.chunk.sizeBytes} bytes.`,
            'download_short',
            502,
            true,
          );
        }
      },
      {
        attempts: 3,
        shouldRetry: (error) => error instanceof ProviderError && error.retryable,
      },
    );
  }

  async deleteChunk(ctx: AuthContext, chunk: ChunkRecord): Promise<void> {
    if (!chunk.remoteFileId) return;
    const response = await this.authorized(
      ctx,
      `${DRIVE}/files/${encodeURIComponent(chunk.remoteFileId)}?supportsAllDrives=true`,
      { method: 'DELETE' },
    );
    if (!response.ok && response.status !== 404) {
      throw new ProviderError(
        `Falha ao apagar pedaço: ${await readError(response)}`,
        'delete_failed',
        502,
        isRetryableStatus(response.status),
      );
    }
  }

  async verifyChunk(ctx: AuthContext, chunk: ChunkRecord): Promise<boolean> {
    if (!chunk.remoteFileId) return false;
    const response = await this.authorized(
      ctx,
      `${DRIVE}/files/${encodeURIComponent(chunk.remoteFileId)}?fields=id,size&supportsAllDrives=true`,
    );
    if (response.status === 404) return false;
    if (!response.ok) {
      throw new ProviderError(
        `Falha ao verificar pedaço: ${await readError(response)}`,
        'verify_failed',
      );
    }
    const body = (await response.json()) as { size?: string };
    if (!body.size) return true;
    return Number(body.size) === chunk.sizeBytes;
  }

  private async createSession(
    ctx: AuthContext,
    metadata: Record<string, unknown>,
    sizeBytes: number,
  ): Promise<string> {
    const response = await this.authorized(
      ctx,
      `${UPLOAD}/files?uploadType=resumable&supportsAllDrives=true&fields=id`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Length': String(sizeBytes),
          'X-Upload-Content-Type': 'application/octet-stream',
        },
        body: JSON.stringify(metadata),
      },
    );
    if (!response.ok) {
      throw new ProviderError(
        `Falha ao iniciar upload: ${await readError(response)}`,
        'upload_session_failed',
        502,
        isRetryableStatus(response.status),
      );
    }
    const location = response.headers.get('location');
    if (!location)
      throw new ProviderError('Drive não retornou sessão de upload.', 'upload_session_failed');
    return location;
  }

  private async sendPart(
    ctx: AuthContext,
    sessionUri: string,
    buffer: Buffer,
    start: number,
    end: number,
    total: number,
  ): Promise<{ fileId?: string; expired?: boolean }> {
    return withRetry(
      async () => {
        const token = await ctx.getAccessToken();
        const response = await fetch(sessionUri, {
          method: 'PUT',
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            'Content-Length': String(buffer.length),
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Content-Type': 'application/octet-stream',
          },
          body: buffer,
        });

        if (response.status === 401) {
          await ctx.refreshAccessToken();
          throw new ProviderError('Token expirado durante upload.', 'token_expired', 401, true);
        }
        if (response.status === 308) return {};
        if (response.status === 404 || response.status === 410) return { expired: true };
        if (response.status === 200 || response.status === 201) {
          const body = (await response.json().catch(() => ({}))) as { id?: string };
          if (!body.id)
            throw new ProviderError('Drive não retornou id do arquivo.', 'upload_failed');
          return { fileId: body.id };
        }
        throw new ProviderError(
          `Falha no envio do pedaço: ${await readError(response)}`,
          'upload_failed',
          502,
          isRetryableStatus(response.status),
        );
      },
      {
        attempts: 5,
        baseDelayMs: 700,
        maxDelayMs: 15_000,
        shouldRetry: (error) => error instanceof ProviderError && error.retryable,
      },
    );
  }

  private async authorized(
    ctx: AuthContext,
    url: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const token = await ctx.getAccessToken();
    if (!token) throw new ProviderError('Conta sem token de acesso.', 'no_token', 401);
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    let response = await fetch(url, { ...init, headers });
    if (response.status === 401) {
      const fresh = await ctx.refreshAccessToken();
      if (!fresh)
        throw new ProviderError('Não foi possível renovar o token.', 'token_expired', 401);
      headers.set('Authorization', `Bearer ${fresh}`);
      response = await fetch(url, { ...init, headers });
    }
    return response;
  }
}

export function googleError(error: unknown): string {
  return errorMessage(error);
}
