import type { ChunkRecord, ChunkStatus, ObjectRecord, ObjectStatus } from '../types.js';
import type { Database } from './database.js';

interface ObjectRow {
  id: string;
  name: string;
  size_bytes: number;
  mime_type: string;
  sha256: string;
  chunk_size_bytes: number;
  total_chunks: number;
  status: ObjectStatus;
  created_at: number;
  completed_at: number | null;
}

interface ChunkRow {
  id: string;
  object_id: string;
  idx: number;
  size_bytes: number;
  sha256: string;
  account_id: string;
  remote_file_id: string | null;
  remote_folder_id: string | null;
  uploaded_bytes: number;
  status: ChunkStatus;
  created_at: number;
  uploaded_at: number | null;
}

function toObject(row: ObjectRow): ObjectRecord {
  return {
    id: row.id,
    name: row.name,
    sizeBytes: row.size_bytes,
    mimeType: row.mime_type,
    sha256: row.sha256,
    chunkSizeBytes: row.chunk_size_bytes,
    totalChunks: row.total_chunks,
    status: row.status,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

function toChunk(row: ChunkRow): ChunkRecord {
  return {
    id: row.id,
    objectId: row.object_id,
    idx: row.idx,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    accountId: row.account_id,
    remoteFileId: row.remote_file_id,
    remoteFolderId: row.remote_folder_id,
    uploadedBytes: row.uploaded_bytes,
    status: row.status,
    createdAt: row.created_at,
    uploadedAt: row.uploaded_at,
  };
}

export class ObjectStore {
  constructor(private readonly db: Database) {}

  create(object: ObjectRecord): void {
    this.db.raw
      .prepare(
        `INSERT INTO objects (
          id, name, size_bytes, mime_type, sha256, chunk_size_bytes, total_chunks,
          status, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        object.id,
        object.name,
        object.sizeBytes,
        object.mimeType,
        object.sha256,
        object.chunkSizeBytes,
        object.totalChunks,
        object.status,
        object.createdAt,
        object.completedAt,
      );
  }

  get(id: string): ObjectRecord | null {
    const row = this.db.raw.prepare('SELECT * FROM objects WHERE id = ?').get(id) as
      ObjectRow | undefined;
    return row ? toObject(row) : null;
  }

  list(limit = 500): ObjectRecord[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM objects ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as ObjectRow[];
    return rows.map(toObject);
  }

  complete(id: string, sha256: string, totalChunks: number): void {
    this.db.raw
      .prepare(
        `UPDATE objects SET sha256 = ?, total_chunks = ?, status = 'completed', completed_at = ?
         WHERE id = ?`,
      )
      .run(sha256, totalChunks, Date.now(), id);
  }

  setStatus(id: string, status: ObjectStatus): void {
    this.db.raw.prepare('UPDATE objects SET status = ? WHERE id = ?').run(status, id);
  }

  delete(id: string): void {
    this.db.raw.prepare('DELETE FROM objects WHERE id = ?').run(id);
  }

  createChunks(chunks: ChunkRecord[]): void {
    const insert = this.db.raw.prepare(
      `INSERT INTO chunks (
        id, object_id, idx, size_bytes, sha256, account_id, remote_file_id, remote_folder_id,
        uploaded_bytes, status, created_at, uploaded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.raw.exec('BEGIN');
    try {
      for (const chunk of chunks) {
        insert.run(
          chunk.id,
          chunk.objectId,
          chunk.idx,
          chunk.sizeBytes,
          chunk.sha256,
          chunk.accountId,
          chunk.remoteFileId,
          chunk.remoteFolderId,
          chunk.uploadedBytes,
          chunk.status,
          chunk.createdAt,
          chunk.uploadedAt,
        );
      }
      this.db.raw.exec('COMMIT');
    } catch (error) {
      this.db.raw.exec('ROLLBACK');
      throw error;
    }
  }

  chunks(objectId: string): ChunkRecord[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM chunks WHERE object_id = ? ORDER BY idx ASC')
      .all(objectId) as unknown as ChunkRow[];
    return rows.map(toChunk);
  }

  chunk(objectId: string, idx: number): ChunkRecord | null {
    const row = this.db.raw
      .prepare('SELECT * FROM chunks WHERE object_id = ? AND idx = ?')
      .get(objectId, idx) as ChunkRow | undefined;
    return row ? toChunk(row) : null;
  }

  updateChunk(chunk: ChunkRecord): void {
    this.db.raw
      .prepare(
        `UPDATE chunks SET size_bytes = ?, sha256 = ?, remote_file_id = ?, remote_folder_id = ?,
          uploaded_bytes = ?, status = ?, uploaded_at = ? WHERE id = ?`,
      )
      .run(
        chunk.sizeBytes,
        chunk.sha256,
        chunk.remoteFileId,
        chunk.remoteFolderId,
        chunk.uploadedBytes,
        chunk.status,
        chunk.uploadedAt,
        chunk.id,
      );
  }

  chunksByAccount(accountId: string): ChunkRecord[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM chunks WHERE account_id = ?')
      .all(accountId) as unknown as ChunkRow[];
    return rows.map(toChunk);
  }

  countChunksByAccount(accountId: string): number {
    const row = this.db.raw
      .prepare('SELECT COUNT(*) AS n FROM chunks WHERE account_id = ?')
      .get(accountId) as { n: number };
    return row.n;
  }

  activeObjects(): ObjectRecord[] {
    const rows = this.db.raw
      .prepare("SELECT * FROM objects WHERE status IN ('uploading', 'deleting')")
      .all() as unknown as ObjectRow[];
    return rows.map(toObject);
  }

  count(): number {
    const row = this.db.raw.prepare('SELECT COUNT(*) AS n FROM objects').get() as { n: number };
    return row.n;
  }
}
