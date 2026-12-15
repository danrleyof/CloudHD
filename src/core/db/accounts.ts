import type { Account, AccountStatus, ProviderId, Quota } from '../types.js';
import type { Database } from './database.js';

interface AccountRow {
  id: string;
  provider: ProviderId;
  label: string;
  email: string;
  refresh_token_enc: string | null;
  access_token: string | null;
  token_expires_at: number | null;
  quota_limit_bytes: number;
  quota_used_bytes: number;
  quota_checked_at: number | null;
  status: AccountStatus;
  created_at: number;
  updated_at: number;
}

function toAccount(row: AccountRow): Account {
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    email: row.email,
    refreshTokenEnc: row.refresh_token_enc,
    accessToken: row.access_token,
    tokenExpiresAt: row.token_expires_at,
    quotaLimitBytes: row.quota_limit_bytes,
    quotaUsedBytes: row.quota_used_bytes,
    quotaCheckedAt: row.quota_checked_at,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class AccountStore {
  constructor(private readonly db: Database) {}

  list(): Account[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM accounts ORDER BY created_at ASC')
      .all() as unknown as AccountRow[];
    return rows.map(toAccount);
  }

  get(id: string): Account | null {
    const row = this.db.raw.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as
      AccountRow | undefined;
    return row ? toAccount(row) : null;
  }

  findByEmail(provider: ProviderId, email: string): Account | null {
    const row = this.db.raw
      .prepare('SELECT * FROM accounts WHERE provider = ? AND email = ?')
      .get(provider, email) as AccountRow | undefined;
    return row ? toAccount(row) : null;
  }

  insert(account: Account): void {
    this.db.raw
      .prepare(
        `INSERT INTO accounts (
          id, provider, label, email, refresh_token_enc, access_token, token_expires_at,
          quota_limit_bytes, quota_used_bytes, quota_checked_at, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        account.id,
        account.provider,
        account.label,
        account.email,
        account.refreshTokenEnc,
        account.accessToken,
        account.tokenExpiresAt,
        account.quotaLimitBytes,
        account.quotaUsedBytes,
        account.quotaCheckedAt,
        account.status,
        account.createdAt,
        account.updatedAt,
      );
  }

  update(account: Account): void {
    this.db.raw
      .prepare(
        `UPDATE accounts SET
          label = ?, refresh_token_enc = ?, access_token = ?, token_expires_at = ?,
          quota_limit_bytes = ?, quota_used_bytes = ?, quota_checked_at = ?, status = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        account.label,
        account.refreshTokenEnc,
        account.accessToken,
        account.tokenExpiresAt,
        account.quotaLimitBytes,
        account.quotaUsedBytes,
        account.quotaCheckedAt,
        account.status,
        account.updatedAt,
        account.id,
      );
  }

  updateQuota(id: string, quota: Quota, status: AccountStatus = 'ready'): void {
    const now = Date.now();
    this.db.raw
      .prepare(
        `UPDATE accounts SET quota_limit_bytes = ?, quota_used_bytes = ?, quota_checked_at = ?,
          status = ?, updated_at = ? WHERE id = ?`,
      )
      .run(quota.limitBytes, quota.usedBytes, now, status, now, id);
  }

  setStatus(id: string, status: AccountStatus): void {
    this.db.raw
      .prepare('UPDATE accounts SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, Date.now(), id);
  }

  delete(id: string): void {
    this.db.raw.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  }

  count(): number {
    const row = this.db.raw.prepare('SELECT COUNT(*) AS n FROM accounts').get() as { n: number };
    return row.n;
  }
}
