import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Account, ChunkRecord, ObjectRecord } from './types.js';

export const ManifestSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z.string().length(64),
  chunkSize: z.number().int().positive(),
  provider: z.literal('google_drive'),
  accounts: z.array(z.object({ email: z.string() })),
  chunks: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      size: z.number().int().nonnegative(),
      sha256: z.string(),
      accountEmail: z.string(),
      driveFileId: z.string(),
      driveFileName: z.string(),
    }),
  ),
  createdAt: z.number().int(),
});

export type Manifest = z.infer<typeof ManifestSchema>;

export function buildManifest(
  object: ObjectRecord,
  chunks: ChunkRecord[],
  accounts: Account[],
): Manifest {
  const byId = new Map(accounts.map((account) => [account.id, account]));
  return {
    version: 1,
    id: object.id,
    name: object.name,
    size: object.sizeBytes,
    sha256: object.sha256,
    chunkSize: object.chunkSizeBytes,
    provider: 'google_drive',
    accounts: accounts.map((account) => ({ email: account.email })),
    chunks: chunks.map((chunk) => ({
      index: chunk.idx,
      size: chunk.sizeBytes,
      sha256: chunk.sha256,
      accountEmail: byId.get(chunk.accountId)?.email ?? chunk.accountId,
      driveFileId: chunk.remoteFileId ?? '',
      driveFileName: `${String(chunk.idx).padStart(6, '0')}.part`,
    })),
    createdAt: object.createdAt,
  };
}

export class ManifestStore {
  constructor(private readonly manifestsDir: string) {}

  pathFor(objectId: string): string {
    return path.join(this.manifestsDir, `${objectId}.json`);
  }

  write(manifest: Manifest): string {
    const file = this.pathFor(manifest.id);
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    return file;
  }

  read(objectId: string): Manifest {
    return ManifestSchema.parse(JSON.parse(readFileSync(this.pathFor(objectId), 'utf8')));
  }

  readFile(filePath: string): Manifest {
    return ManifestSchema.parse(JSON.parse(readFileSync(filePath, 'utf8')));
  }
}
