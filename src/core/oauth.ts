import { createHash, randomBytes } from 'node:crypto';
import { ValidationError } from './errors.js';
import type { Logger } from './logger.js';
import type { ProviderAppStore } from './db/provider-apps.js';
import type { Vault } from './vault.js';

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';
const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/drive.file'];

interface PkceSession {
  verifier: string;
  createdAt: number;
}

export interface GoogleAppPublic {
  configured: boolean;
  clientId: string | null;
  redirectUri: string | null;
}

export interface GoogleAccountInput {
  email: string;
  name: string;
  refreshToken: string;
  accessToken: string;
  expiresAt: number;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  id_token?: string;
  error?: string;
  error_description?: string;
}

interface IdTokenClaims {
  email?: string;
  name?: string;
}

export class GoogleOAuth {
  private readonly sessions = new Map<string, PkceSession>();

  constructor(
    private readonly apps: ProviderAppStore,
    private readonly vault: Vault,
    private readonly logger: Logger,
    private readonly defaultRedirectUri: string,
  ) {}

  publicApp(): GoogleAppPublic {
    const app = this.apps.get('google_drive');
    return app
      ? { configured: true, clientId: app.clientId, redirectUri: app.redirectUri }
      : { configured: false, clientId: null, redirectUri: null };
  }

  configure(input: { clientId: string; clientSecret?: string; redirectUri: string }): void {
    const clientId = input.clientId.trim();
    if (!clientId.endsWith('.apps.googleusercontent.com')) {
      throw new ValidationError('Client ID do Google inválido.');
    }
    const existing = this.apps.get('google_drive');
    if (!input.clientSecret && !existing) {
      throw new ValidationError('Client Secret é obrigatório na primeira configuração.');
    }
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(input.redirectUri)) {
      throw new ValidationError('O redirect URI deve apontar para localhost/127.0.0.1.');
    }
    const now = Date.now();
    this.apps.upsert({
      provider: 'google_drive',
      clientId,
      clientSecretEnc: input.clientSecret
        ? this.vault.seal(input.clientSecret.trim())
        : (existing as NonNullable<typeof existing>).clientSecretEnc,
      redirectUri: input.redirectUri.trim(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  buildAuthUrl(): string {
    const app = this.requireApp();
    const state = randomBytes(24).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    this.sessions.set(state, { verifier, createdAt: Date.now() });
    this.cleanupSessions();

    const params = new URLSearchParams({
      client_id: app.clientId,
      redirect_uri: app.redirectUri,
      response_type: 'code',
      scope: SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    return `${AUTH_ENDPOINT}?${params.toString()}`;
  }

  async handleCallback(code: string, state: string): Promise<GoogleAccountInput> {
    const session = this.sessions.get(state);
    this.sessions.delete(state);
    if (!session) throw new ValidationError('Estado OAuth inválido ou expirado. Tente novamente.');
    const app = this.requireApp();

    const body = new URLSearchParams({
      client_id: app.clientId,
      client_secret: this.vault.open(app.clientSecretEnc),
      code,
      code_verifier: session.verifier,
      grant_type: 'authorization_code',
      redirect_uri: app.redirectUri,
    });
    const response = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const token = (await response.json().catch(() => ({}))) as TokenResponse;
    if (!response.ok || !token.access_token) {
      throw new ValidationError(
        `Google recusou o código OAuth: ${token.error_description ?? token.error ?? response.status}`,
      );
    }
    if (!token.refresh_token) {
      throw new ValidationError(
        'O Google não retornou refresh token. Remova o acesso do app na sua conta Google e tente novamente.',
      );
    }

    const profile = await this.fetchProfile(token.access_token, token.id_token);
    this.logger.info('Conta Google autorizada', { email: profile.email });

    return {
      email: profile.email,
      name: profile.name,
      refreshToken: token.refresh_token,
      accessToken: token.access_token,
      expiresAt: Date.now() + (token.expires_in ?? 3600) * 1000,
    };
  }

  async refresh(refreshToken: string): Promise<{ accessToken: string; expiresAt: number }> {
    const app = this.requireApp();
    const body = new URLSearchParams({
      client_id: app.clientId,
      client_secret: this.vault.open(app.clientSecretEnc),
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
    const response = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const token = (await response.json().catch(() => ({}))) as TokenResponse;
    if (!response.ok || !token.access_token) {
      throw new ValidationError(
        `Falha ao renovar token Google: ${token.error_description ?? token.error ?? response.status}`,
      );
    }
    return {
      accessToken: token.access_token,
      expiresAt: Date.now() + (token.expires_in ?? 3600) * 1000,
    };
  }

  decryptRefreshToken(encrypted: string | null): string | null {
    return encrypted ? this.vault.open(encrypted) : null;
  }

  sealRefreshToken(refreshToken: string): string {
    return this.vault.seal(refreshToken);
  }

  private requireApp() {
    const app = this.apps.get('google_drive');
    if (!app) {
      throw new ValidationError(
        'Configure o app OAuth do Google antes de adicionar contas (Client ID, Client Secret e redirect).',
      );
    }
    return app;
  }

  private async fetchProfile(
    accessToken: string,
    idToken?: string,
  ): Promise<{ email: string; name: string }> {
    try {
      const response = await fetch(USERINFO_ENDPOINT, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (response.ok) {
        const body = (await response.json()) as { email?: string; name?: string };
        if (body.email) return { email: body.email, name: body.name ?? body.email };
      }
    } catch {
      /* fall through to id_token */
    }
    if (idToken) {
      const claims = decodeIdToken(idToken);
      if (claims.email) return { email: claims.email, name: claims.name ?? claims.email };
    }
    throw new ValidationError(
      'Não foi possível obter o e-mail da conta Google. Verifique os escopos openid/email.',
    );
  }

  private cleanupSessions(): void {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [state, session] of this.sessions) {
      if (session.createdAt < cutoff) this.sessions.delete(state);
    }
  }
}

function decodeIdToken(token: string): IdTokenClaims {
  try {
    const payload = token.split('.')[1];
    if (!payload) return {};
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as IdTokenClaims;
  } catch {
    return {};
  }
}

export function defaultRedirectUri(port: number): string {
  return `http://127.0.0.1:${port}/api/oauth/callback/google`;
}
