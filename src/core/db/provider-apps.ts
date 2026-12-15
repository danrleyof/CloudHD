import type { ProviderId } from '../types.js';
import type { Database } from './database.js';

export interface ProviderAppRecord {
  provider: ProviderId;
  clientId: string;
  clientSecretEnc: string;
  redirectUri: string;
  createdAt: number;
  updatedAt: number;
}

interface Row {
  provider: ProviderId;
  client_id: string;
  client_secret_enc: string;
  redirect_uri: string;
  created_at: number;
  updated_at: number;
}

export class ProviderAppStore {
  constructor(private readonly db: Database) {}

  get(provider: ProviderId): ProviderAppRecord | null {
    const row = this.db.raw
      .prepare('SELECT * FROM provider_apps WHERE provider = ?')
      .get(provider) as Row | undefined;
    if (!row) return null;
    return {
      provider: row.provider,
      clientId: row.client_id,
      clientSecretEnc: row.client_secret_enc,
      redirectUri: row.redirect_uri,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  upsert(record: ProviderAppRecord): void {
    this.db.raw
      .prepare(
        `INSERT INTO provider_apps (provider, client_id, client_secret_enc, redirect_uri, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider) DO UPDATE SET
           client_id = excluded.client_id,
           client_secret_enc = excluded.client_secret_enc,
           redirect_uri = excluded.redirect_uri,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.provider,
        record.clientId,
        record.clientSecretEnc,
        record.redirectUri,
        record.createdAt,
        record.updatedAt,
      );
  }
}
