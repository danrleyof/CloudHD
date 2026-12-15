import type { Account, ChunkRecord, ProviderId, Quota, UploadedChunkRef } from '../types.js';

export interface AuthContext {
  account: Account;
  getAccessToken(): Promise<string | null>;
  refreshAccessToken(): Promise<string | null>;
}

export interface UploadChunkInput {
  objectId: string;
  folderId: string;
  index: number;
  filePath: string;
  sizeBytes: number;
  sha256: string;
  onProgress?: (uploadedBytes: number) => void;
  signal?: AbortSignal;
}

export interface DownloadChunkInput {
  chunk: ChunkRecord;
  destPath: string;
  onProgress?: (downloadedBytes: number) => void;
  signal?: AbortSignal;
}

export interface StorageProvider {
  readonly id: ProviderId;
  getQuota(ctx: AuthContext): Promise<Quota>;
  ensureObjectFolder(ctx: AuthContext, objectId: string): Promise<string>;
  uploadChunk(ctx: AuthContext, input: UploadChunkInput): Promise<UploadedChunkRef>;
  downloadChunk(ctx: AuthContext, input: DownloadChunkInput): Promise<void>;
  deleteChunk(ctx: AuthContext, chunk: ChunkRecord): Promise<void>;
  verifyChunk(ctx: AuthContext, chunk: ChunkRecord): Promise<boolean>;
}

export class ProviderRegistry {
  private readonly providers = new Map<ProviderId, StorageProvider>();

  register(provider: StorageProvider): void {
    this.providers.set(provider.id, provider);
  }

  get(id: ProviderId): StorageProvider {
    const provider = this.providers.get(id);
    if (!provider) throw new Error(`Provider não suportado: ${id}`);
    return provider;
  }
}
