import { randomUUID } from 'node:crypto';
import { ConflictError, NotFoundError, ProviderError, errorMessage } from './errors.js';
import type { Logger } from './logger.js';
import type { AccountStore } from './db/accounts.js';
import type { ObjectStore } from './db/objects.js';
import type { GoogleAccountInput, GoogleOAuth } from './oauth.js';
import type { AuthContext, ProviderRegistry } from './providers/provider.js';
import type { EventBus } from './events.js';
import type { Account, PublicAccount, ProviderId, Quota } from './types.js';
import { mapPool } from './util.js';

const DEMO_QUOTA = 15 * 1024 ** 3;

export class AccountManager {
  private readonly refreshing = new Map<string, Promise<string | null>>();

  constructor(
    private readonly accounts: AccountStore,
    private readonly objects: ObjectStore,
    private readonly providers: ProviderRegistry,
    private readonly oauth: GoogleOAuth,
    private readonly events: EventBus,
    private readonly logger: Logger,
    private readonly demo: boolean,
  ) {}

  list(): Account[] {
    return this.accounts.list();
  }

  get(id: string): Account {
    const account = this.accounts.get(id);
    if (!account) throw new NotFoundError('Conta não encontrada.');
    return account;
  }

  publicList(): PublicAccount[] {
    return this.accounts.list().map((account) => this.toPublic(account));
  }

  freeBytes(): number {
    return this.accounts
      .list()
      .reduce(
        (sum, account) => sum + Math.max(0, account.quotaLimitBytes - account.quotaUsedBytes),
        0,
      );
  }

  capacityBytes(): number {
    return this.accounts
      .list()
      .reduce((sum, account) => sum + Math.max(0, account.quotaLimitBytes), 0);
  }

  usedBytes(): number {
    return this.accounts
      .list()
      .reduce((sum, account) => sum + Math.max(0, account.quotaUsedBytes), 0);
  }

  seedDemoIfEmpty(): void {
    if (!this.demo || this.accounts.count() > 0) return;
    const now = Date.now();
    for (let index = 1; index <= 2; index += 1) {
      const email = `demo${index}@cloudhd.local`;
      if (this.accounts.findByEmail('local', email)) continue;
      const account: Account = {
        id: randomUUID(),
        provider: 'local',
        label: `Conta demo ${index}`,
        email,
        refreshTokenEnc: null,
        accessToken: null,
        tokenExpiresAt: null,
        quotaLimitBytes: DEMO_QUOTA,
        quotaUsedBytes: 0,
        quotaCheckedAt: now,
        status: 'ready',
        createdAt: now,
        updatedAt: now,
      };
      this.accounts.insert(account);
    }
    this.logger.warn('Modo demonstração ativo: duas contas locais de 15 GiB foram criadas.');
    this.events.emit('accounts.updated', { reason: 'demo_seed' });
  }

  async addGoogle(input: GoogleAccountInput): Promise<PublicAccount> {
    const existing = this.accounts.findByEmail('google_drive', input.email);
    const now = Date.now();
    if (existing) {
      const updated: Account = {
        ...existing,
        label: input.name || existing.label,
        refreshTokenEnc: this.oauth.sealRefreshToken(input.refreshToken),
        accessToken: input.accessToken,
        tokenExpiresAt: input.expiresAt,
        status: 'ready',
        updatedAt: now,
      };
      this.accounts.update(updated);
      await this.refreshQuota(updated.id).catch((error) => {
        this.logger.warn('Conta reconectada, mas a cota ainda não foi lida.', {
          email: input.email,
          error: errorMessage(error),
        });
      });
    } else {
      const account: Account = {
        id: randomUUID(),
        provider: 'google_drive',
        label: input.name || input.email,
        email: input.email,
        refreshTokenEnc: this.oauth.sealRefreshToken(input.refreshToken),
        accessToken: input.accessToken,
        tokenExpiresAt: input.expiresAt,
        quotaLimitBytes: 0,
        quotaUsedBytes: 0,
        quotaCheckedAt: null,
        status: 'quota_unknown',
        createdAt: now,
        updatedAt: now,
      };
      this.accounts.insert(account);
      await this.refreshQuota(account.id).catch((error) => {
        this.logger.warn('Conta adicionada, mas a cota ainda não foi lida.', {
          email: input.email,
          error: errorMessage(error),
        });
      });
    }
    this.events.emit('accounts.updated', { reason: 'google_account_added' });
    this.events.emit('volume.updated', { reason: 'account_added' });
    const saved = this.accounts.findByEmail('google_drive', input.email);
    if (!saved) throw new Error('Conta Google não foi persistida.');
    return this.toPublic(saved);
  }

  async refreshQuota(id: string): Promise<PublicAccount> {
    const account = this.get(id);
    const provider = this.providers.get(account.provider);
    try {
      const quota = await provider.getQuota(this.context(account));
      this.accounts.updateQuota(account.id, quota, 'ready');
      this.events.emit('volume.updated', { reason: 'quota_refreshed' });
      this.events.emit('accounts.updated', { reason: 'quota_refreshed' });
      return this.toPublic(this.get(account.id));
    } catch (error) {
      this.accounts.setStatus(account.id, 'error');
      throw error;
    }
  }

  async refreshAll(): Promise<{ updated: number; failed: number }> {
    const accounts = this.accounts.list();
    let updated = 0;
    let failed = 0;
    await mapPool(accounts, 3, async (account) => {
      try {
        const quota = await this.providers.get(account.provider).getQuota(this.context(account));
        this.accounts.updateQuota(account.id, quota, 'ready');
        updated += 1;
      } catch (error) {
        failed += 1;
        this.accounts.setStatus(account.id, 'error');
        this.logger.warn('Falha ao atualizar cota', {
          email: account.email,
          error: errorMessage(error),
        });
      }
    });
    this.events.emit('accounts.updated', { reason: 'quotas_refreshed' });
    this.events.emit('volume.updated', { reason: 'quotas_refreshed' });
    return { updated, failed };
  }

  remove(id: string): void {
    const account = this.get(id);
    const chunks = this.objects.countChunksByAccount(account.id);
    if (chunks > 0) {
      throw new ConflictError(
        `Esta conta ainda guarda ${chunks} pedaço(s). Apague os arquivos correspondentes antes de removê-la.`,
      );
    }
    this.accounts.delete(id);
    this.events.emit('accounts.updated', { reason: 'account_removed' });
    this.events.emit('volume.updated', { reason: 'account_removed' });
  }

  context(account: Account): AuthContext {
    return {
      account,
      getAccessToken: () => this.accessToken(account.id),
      refreshAccessToken: () => this.refreshAccessToken(account.id),
    };
  }

  async accessToken(id: string): Promise<string | null> {
    const account = this.get(id);
    if (account.provider === 'local') return null;
    if (
      account.accessToken &&
      account.tokenExpiresAt &&
      account.tokenExpiresAt > Date.now() + 60_000
    ) {
      return account.accessToken;
    }
    return this.refreshAccessToken(id);
  }

  async refreshAccessToken(id: string): Promise<string | null> {
    const account = this.get(id);
    if (account.provider === 'local') return null;

    const pending = this.refreshing.get(id);
    if (pending) return pending;

    const promise = (async () => {
      const refreshToken = this.oauth.decryptRefreshToken(account.refreshTokenEnc);
      if (!refreshToken) {
        this.accounts.setStatus(id, 'token_expired');
        throw new ProviderError(
          'Conta sem refresh token. Reconecte a conta Google.',
          'no_refresh_token',
          401,
        );
      }
      try {
        const token = await this.oauth.refresh(refreshToken);
        const fresh = this.get(id);
        const updated: Account = {
          ...fresh,
          accessToken: token.accessToken,
          tokenExpiresAt: token.expiresAt,
          status: 'ready',
          updatedAt: Date.now(),
        };
        this.accounts.update(updated);
        return token.accessToken;
      } catch (error) {
        this.accounts.setStatus(id, 'token_expired');
        throw new ProviderError(
          `Token Google expirado: ${errorMessage(error)}. Reconecte a conta.`,
          'token_expired',
          401,
        );
      } finally {
        this.refreshing.delete(id);
      }
    })();

    this.refreshing.set(id, promise);
    return promise;
  }

  async quotaFor(id: string): Promise<Quota> {
    const account = this.get(id);
    return this.providers.get(account.provider).getQuota(this.context(account));
  }

  providerFor(account: Account) {
    return this.providers.get(account.provider);
  }

  toPublic(account: Account): PublicAccount {
    const free = Math.max(0, account.quotaLimitBytes - account.quotaUsedBytes);
    return {
      id: account.id,
      provider: account.provider,
      label: account.label,
      email: account.email,
      quotaLimitBytes: account.quotaLimitBytes,
      quotaUsedBytes: account.quotaUsedBytes,
      freeBytes: free,
      usedPercent:
        account.quotaLimitBytes > 0
          ? Math.min(100, (account.quotaUsedBytes / account.quotaLimitBytes) * 100)
          : 0,
      status: account.status,
      quotaCheckedAt: account.quotaCheckedAt,
    };
  }

  byProvider(provider: ProviderId): Account[] {
    return this.accounts.list().filter((account) => account.provider === provider);
  }
}
