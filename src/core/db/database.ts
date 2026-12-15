import { DatabaseSync } from 'node:sqlite';
import { modePrivateFile, type AppPaths } from '../paths.js';
import { ROOT_ENTRY_ID, SCHEMA_SQL, SCHEMA_VERSION } from './schema.js';

export class Database {
  readonly raw: DatabaseSync;

  constructor(paths: AppPaths) {
    this.raw = new DatabaseSync(paths.dbFile);
    this.raw.exec('PRAGMA journal_mode = WAL;');
    this.raw.exec('PRAGMA synchronous = NORMAL;');
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.raw.exec('PRAGMA busy_timeout = 5000;');
    this.raw.exec(SCHEMA_SQL);

    const row = this.raw.prepare('PRAGMA user_version').get() as
      { user_version?: number } | undefined;
    if ((row?.user_version ?? 0) < SCHEMA_VERSION) {
      this.raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    }

    this.raw
      .prepare(
        `INSERT INTO entries (id, parent_id, name, kind, object_id, size_bytes, mtime, ctime)
         VALUES (?, NULL, '', 'folder', NULL, 0, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(ROOT_ENTRY_ID, Date.now(), Date.now());

    modePrivateFile(paths.dbFile);
  }

  close(): void {
    try {
      this.raw.close();
    } catch {
      /* already closed */
    }
  }
}
