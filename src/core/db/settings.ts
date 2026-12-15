import type { Database } from './database.js';

export class SettingsStore {
  constructor(private readonly db: Database) {}

  get(key: string): string | null {
    const row = this.db.raw.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  set(key: string, value: string): void {
    this.db.raw
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  delete(key: string): void {
    this.db.raw.prepare('DELETE FROM settings WHERE key = ?').run(key);
  }
}
