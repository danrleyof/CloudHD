import { randomUUID } from 'node:crypto';
import { ConflictError } from '../errors.js';
import { ROOT_ENTRY_ID } from './schema.js';
import type { EntryKind, EntryRecord } from '../types.js';
import type { Database } from './database.js';

interface EntryRow {
  id: string;
  parent_id: string | null;
  name: string;
  kind: EntryKind;
  object_id: string | null;
  size_bytes: number;
  mtime: number;
  ctime: number;
}

function toEntry(row: EntryRow): EntryRecord {
  return {
    id: row.id,
    parentId: row.parent_id,
    name: row.name,
    kind: row.kind,
    objectId: row.object_id,
    sizeBytes: row.size_bytes,
    mtime: row.mtime,
    ctime: row.ctime,
  };
}

export class EntryStore {
  constructor(private readonly db: Database) {}

  root(): EntryRecord {
    const entry = this.get(ROOT_ENTRY_ID);
    if (!entry) throw new Error('Entrada raiz ausente no banco.');
    return entry;
  }

  get(id: string): EntryRecord | null {
    const row = this.db.raw.prepare('SELECT * FROM entries WHERE id = ?').get(id) as
      EntryRow | undefined;
    return row ? toEntry(row) : null;
  }

  children(parentId: string): EntryRecord[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM entries WHERE parent_id = ? ORDER BY kind DESC, name COLLATE NOCASE')
      .all(parentId) as unknown as EntryRow[];
    return rows.map(toEntry);
  }

  findChild(parentId: string, name: string): EntryRecord | null {
    const row = this.db.raw
      .prepare('SELECT * FROM entries WHERE parent_id = ? AND name = ?')
      .get(parentId, name) as EntryRow | undefined;
    return row ? toEntry(row) : null;
  }

  resolve(segments: string[]): EntryRecord | null {
    let current: EntryRecord = this.root();
    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..') return null;
      const next = this.findChild(current.id, segment);
      if (!next) return null;
      current = next;
    }
    return current;
  }

  createFolder(parentId: string, name: string): EntryRecord {
    if (this.findChild(parentId, name)) {
      throw new ConflictError(`Já existe um item chamado "${name}".`);
    }
    const now = Date.now();
    const entry: EntryRecord = {
      id: randomUUID(),
      parentId,
      name,
      kind: 'folder',
      objectId: null,
      sizeBytes: 0,
      mtime: now,
      ctime: now,
    };
    this.insert(entry);
    return entry;
  }

  upsertFile(
    parentId: string,
    name: string,
    objectId: string,
    sizeBytes: number,
    mtime: number,
  ): { entry: EntryRecord; previousObjectId: string | null } {
    const existing = this.findChild(parentId, name);
    if (existing?.kind === 'folder') {
      throw new ConflictError(`"${name}" é uma pasta.`);
    }

    this.db.raw.exec('BEGIN');
    try {
      if (existing) {
        this.db.raw
          .prepare('UPDATE entries SET object_id = ?, size_bytes = ?, mtime = ? WHERE id = ?')
          .run(objectId, sizeBytes, mtime, existing.id);
        this.db.raw.exec('COMMIT');
        return {
          entry: { ...existing, objectId, sizeBytes, mtime },
          previousObjectId: existing.objectId,
        };
      }

      const now = Date.now();
      const entry: EntryRecord = {
        id: randomUUID(),
        parentId,
        name,
        kind: 'file',
        objectId,
        sizeBytes,
        mtime,
        ctime: now,
      };
      this.insert(entry);
      this.db.raw.exec('COMMIT');
      return { entry, previousObjectId: null };
    } catch (error) {
      this.db.raw.exec('ROLLBACK');
      throw error;
    }
  }

  rename(entryId: string, newParentId: string, newName: string, overwrite = false): EntryRecord {
    const entry = this.get(entryId);
    if (!entry) throw new Error('Entrada não encontrada.');
    if (entry.id === ROOT_ENTRY_ID) throw new ConflictError('A raiz não pode ser movida.');

    const destination = this.findChild(newParentId, newName);
    if (destination && destination.id !== entry.id && !overwrite) {
      throw new ConflictError(`Já existe um item chamado "${newName}".`);
    }
    if (destination && destination.kind === 'folder') {
      throw new ConflictError('Não é possível sobrescrever uma pasta.');
    }

    if (entry.kind === 'folder' && newParentId !== entry.parentId) {
      if (newParentId === entry.id || this.isDescendant(entry.id, newParentId)) {
        throw new ConflictError('Não é possível mover uma pasta para dentro dela mesma.');
      }
    }

    if (destination && overwrite && destination.kind === 'file') {
      this.delete(destination.id);
    }

    this.db.raw
      .prepare('UPDATE entries SET parent_id = ?, name = ?, mtime = ? WHERE id = ?')
      .run(newParentId, newName, Date.now(), entryId);

    return this.get(entryId) as EntryRecord;
  }

  setObject(entryId: string, objectId: string | null, sizeBytes: number, mtime = Date.now()): void {
    this.db.raw
      .prepare('UPDATE entries SET object_id = ?, size_bytes = ?, mtime = ? WHERE id = ?')
      .run(objectId, sizeBytes, mtime, entryId);
  }

  delete(entryId: string): void {
    this.db.raw.prepare('DELETE FROM entries WHERE id = ?').run(entryId);
  }

  descendants(folderId: string): EntryRecord[] {
    const rows = this.db.raw
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM entries WHERE id = ?
           UNION ALL
           SELECT e.id FROM entries e JOIN tree t ON e.parent_id = t.id
         )
         SELECT entries.* FROM entries JOIN tree ON entries.id = tree.id`,
      )
      .all(folderId) as unknown as EntryRow[];
    return rows.map(toEntry);
  }

  all(): EntryRecord[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM entries WHERE id != ?')
      .all(ROOT_ENTRY_ID) as unknown as EntryRow[];
    return rows.map(toEntry);
  }

  countByKind(kind: EntryKind): number {
    const row = this.db.raw
      .prepare('SELECT COUNT(*) AS n FROM entries WHERE kind = ?')
      .get(kind) as { n: number };
    return row.n;
  }

  private insert(entry: EntryRecord): void {
    this.db.raw
      .prepare(
        `INSERT INTO entries (id, parent_id, name, kind, object_id, size_bytes, mtime, ctime)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.parentId,
        entry.name,
        entry.kind,
        entry.objectId,
        entry.sizeBytes,
        entry.mtime,
        entry.ctime,
      );
  }

  private isDescendant(ancestorId: string, candidateId: string): boolean {
    let current = this.get(candidateId);
    while (current?.parentId) {
      if (current.parentId === ancestorId) return true;
      current = this.get(current.parentId);
    }
    return false;
  }
}
