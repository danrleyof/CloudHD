import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ConfigStore } from '../core/config.js';
import type { AccountManager } from '../core/accounts.js';
import type { EventBus } from '../core/events.js';
import type { Logger } from '../core/logger.js';
import type { GoogleOAuth } from '../core/oauth.js';
import type { AppPaths } from '../core/paths.js';
import type { TransferManager } from '../core/transfers.js';
import type { Downloader } from '../core/transfer/downloader.js';
import type { Uploader } from '../core/transfer/uploader.js';
import type { VolumeService } from '../core/volume.js';
import type { MountManager } from '../core/mount/rclone.js';
import type { RcloneInstaller } from '../core/mount/rclone.js';
import type { WebDavServer } from './webdav.js';
import type { DoctorItem, DoctorReport, EntryRecord } from '../core/types.js';
import { AppError, ValidationError, errorMessage } from '../core/errors.js';
import { formatBytes, mimeFromName, sanitizeFileName } from '../core/util.js';

const GoogleAppBody = z.object({
  clientId: z.string().min(10),
  clientSecret: z.string().optional(),
  redirectUri: z.string().url(),
});

const SettingsBody = z.object({
  chunkSizeBytes: z.number().int().positive().optional(),
  safetyMarginBytes: z.number().int().min(0).optional(),
  downloadConcurrency: z.number().int().min(1).max(8).optional(),
  mount: z
    .object({
      autoMount: z.boolean().optional(),
      driveLetter: z.string().optional(),
      mountPoint: z.string().optional(),
      vfsCacheMode: z.enum(['off', 'minimal', 'writes', 'full']).optional(),
    })
    .optional(),
});

const PathBody = z.object({
  path: z.string().min(1),
  parentId: z.string().optional(),
  name: z.string().optional(),
});

const DestinationBody = z.object({
  destination: z.string().optional(),
});

const FolderBody = z.object({
  parentId: z.string().min(1),
  name: z.string().min(1),
});

interface ApiDeps {
  paths: AppPaths;
  config: ConfigStore;
  accounts: AccountManager;
  oauth: GoogleOAuth;
  volume: VolumeService;
  uploader: Uploader;
  downloader: Downloader;
  transfers: TransferManager;
  events: EventBus;
  mount: MountManager;
  installer: RcloneInstaller;
  webdav: WebDavServer;
  logger: Logger;
  version: string;
  demo: boolean;
}

export class ApiServer {
  private app: FastifyInstance | null = null;
  private port = 0;

  constructor(private readonly deps: ApiDeps) {}

  async start(port: number): Promise<void> {
    if (this.app) return;
    this.port = port;
    const app = Fastify({
      logger: false,
      bodyLimit: 4 * 1024 * 1024,
    });
    this.app = app;

    app.addHook('onRequest', async (request, reply) => {
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Referrer-Policy', 'no-referrer');
      if (request.url.startsWith('/api/')) {
        reply.header('Cache-Control', 'no-store');
      }
      if (isMutation(request.method) && request.url.startsWith('/api/')) {
        if (request.headers['x-cloudhd'] !== '1') {
          throw new AppError('Cabeçalho X-CloudHD ausente.', 'csrf', 403);
        }
        const origin = request.headers.origin;
        if (origin && !isAllowedOrigin(origin, this.port)) {
          throw new AppError('Origem não permitida.', 'csrf', 403);
        }
      }
    });

    app.setErrorHandler((rawError, _request, reply) => {
      const error = rawError as { validation?: unknown; message?: string; statusCode?: number };
      if (rawError instanceof AppError) {
        reply.code(rawError.statusCode).send({ error: rawError.message, code: rawError.code });
        return;
      }
      if (error.validation) {
        reply
          .code(400)
          .send({ error: error.message ?? 'Requisição inválida.', code: 'validation_error' });
        return;
      }
      this.deps.logger.error('API falhou', { error: errorMessage(error) });
      reply.code(500).send({ error: 'Erro interno do CloudHD.', code: 'internal_error' });
    });

    await app.register(fastifyStatic, {
      root: this.deps.paths.webDir,
      prefix: '/',
      index: ['index.html'],
      cacheControl: true,
      maxAge: '1h',
    });

    app.get('/overlay', async (_request, reply) => reply.sendFile('overlay.html'));
    app.get('/favicon.ico', async (_request, reply) => reply.sendFile('favicon.png'));

    app.get('/api/health', async () => ({ ok: true, version: this.deps.version }));

    app.get('/api/status', async () => this.status());

    app.get('/api/accounts', async () => ({ accounts: this.deps.accounts.publicList() }));

    app.get('/api/accounts/:id', async (request) => {
      const { id } = request.params as { id: string };
      return { account: this.deps.accounts.toPublic(this.deps.accounts.get(id)) };
    });

    app.post('/api/accounts/refresh', async () => {
      const result = await this.deps.accounts.refreshAll();
      return result;
    });

    app.post('/api/accounts/:id/refresh', async (request) => {
      const { id } = request.params as { id: string };
      return { account: await this.deps.accounts.refreshQuota(id) };
    });

    app.delete('/api/accounts/:id', async (request) => {
      const { id } = request.params as { id: string };
      this.deps.accounts.remove(id);
      return { ok: true };
    });

    app.get('/api/google-app', async () => ({ app: this.deps.oauth.publicApp() }));

    app.put('/api/google-app', async (request) => {
      const body = GoogleAppBody.parse(request.body);
      this.deps.oauth.configure(body);
      return { app: this.deps.oauth.publicApp() };
    });

    app.get('/api/oauth/google/start', async () => ({ url: this.deps.oauth.buildAuthUrl() }));

    app.get('/api/oauth/callback/google', async (request, reply) => {
      const query = request.query as { code?: string; state?: string; error?: string };
      if (query.error) {
        return reply.type('text/html; charset=utf-8').send(oauthPage(false, query.error));
      }
      if (!query.code || !query.state) {
        return reply
          .type('text/html; charset=utf-8')
          .send(oauthPage(false, 'Callback OAuth inválido.'));
      }
      try {
        const account = await this.deps.oauth.handleCallback(query.code, query.state);
        await this.deps.accounts.addGoogle(account);
        return reply
          .type('text/html; charset=utf-8')
          .send(oauthPage(true, `Conta ${account.email} adicionada.`, account.email));
      } catch (error) {
        return reply.type('text/html; charset=utf-8').send(oauthPage(false, errorMessage(error)));
      }
    });

    app.get('/api/files', async () => ({ files: this.listFiles() }));

    app.get('/api/entries', async () => ({ entries: this.listEntries() }));

    app.post('/api/entries/folder', async (request) => {
      const body = FolderBody.parse(request.body);
      const parent = this.deps.volume.entriesStore().get(body.parentId);
      if (!parent || parent.kind !== 'folder') throw new ValidationError('Pasta pai inválida.');
      const folder = this.deps.volume.createFolder(parent.id, sanitizeFileName(body.name));
      return { entry: this.entryWithPath(folder, this.entriesMap()) };
    });

    app.delete('/api/entries/:id', async (request) => {
      const { id } = request.params as { id: string };
      await this.deps.volume.deleteEntry(id);
      return { ok: true };
    });

    app.get('/api/objects/:id', async (request) => {
      const { id } = request.params as { id: string };
      const { object, chunks } = this.deps.volume.objectWithChunks(id);
      return {
        object,
        chunks: chunks.map((chunk) => ({
          ...chunk,
          account: this.deps.accounts.list().find((account) => account.id === chunk.accountId)
            ?.email,
        })),
      };
    });

    app.post('/api/objects/upload', async (request) => {
      const body = PathBody.parse(request.body);
      const source = path.resolve(body.path);
      const info = await stat(source).catch(() => null);
      if (!info?.isFile()) throw new ValidationError('O caminho não aponta para um arquivo.');
      const parentId = body.parentId ?? this.deps.volume.root().id;
      const parent = this.deps.volume.entriesStore().get(parentId);
      if (!parent || parent.kind !== 'folder')
        throw new ValidationError('Pasta de destino inválida.');
      const name = sanitizeFileName(body.name ?? path.basename(source));
      const object = await this.deps.uploader.uploadStream({
        stream: createReadStream(source),
        sizeBytes: info.size,
        name,
        mimeType: mimeFromName(name),
      });
      const entry = this.deps.volume.publishFile(parent.id, name, object);
      return { object, entry: this.entryWithPath(entry, this.entriesMap()) };
    });

    app.post('/api/objects/:id/download', async (request) => {
      const { id } = request.params as { id: string };
      const body = DestinationBody.parse(request.body ?? {});
      const object = this.deps.volume.objectsStore().get(id);
      if (!object) throw new ValidationError('Objeto não encontrado.');
      const destination = path.resolve(
        body.destination ?? path.join(process.env.HOME ?? process.cwd(), 'Downloads', object.name),
      );
      await this.deps.downloader.downloadToFile(object, destination);
      return { destination };
    });

    app.post('/api/objects/:id/verify', async (request) => {
      const { id } = request.params as { id: string };
      return this.deps.volume.verify(id);
    });

    app.get('/api/objects/:id/manifest', async (request, reply) => {
      const { id } = request.params as { id: string };
      const manifest = await this.deps.volume.exportManifest(id);
      reply.header('Content-Disposition', `attachment; filename="cloudhd-${id}.json"`);
      reply.type('application/json');
      return manifest;
    });

    app.get('/api/transfers', async () => ({ transfers: this.deps.transfers.recent() }));

    app.get('/api/mount', async () => ({ mount: this.deps.mount.current() }));

    app.post('/api/mount/start', async () => ({ mount: await this.deps.mount.start() }));
    app.post('/api/mount/stop', async () => {
      await this.deps.mount.stop();
      return { mount: this.deps.mount.current() };
    });
    app.post('/api/mount/restart', async () => ({ mount: await this.deps.mount.restart() }));

    app.post('/api/setup/rclone', async () => {
      const binary = await this.deps.installer.install();
      await this.deps.mount.initialize();
      return { binary, version: await this.deps.installer.version(binary) };
    });

    app.get('/api/settings', async () => this.publicSettings());

    app.patch('/api/settings', async (request) => {
      const body = SettingsBody.parse(request.body);
      const chunk = body.chunkSizeBytes;
      if (chunk !== undefined && (chunk % (256 * 1024) !== 0 || chunk < 8 * 1024 * 1024)) {
        throw new ValidationError(
          'O tamanho do pedaço deve ser múltiplo de 256 KiB e no mínimo 8 MiB.',
        );
      }
      this.deps.config.update({
        ...(body.chunkSizeBytes !== undefined ? { chunkSizeBytes: body.chunkSizeBytes } : {}),
        ...(body.safetyMarginBytes !== undefined
          ? { safetyMarginBytes: body.safetyMarginBytes }
          : {}),
        ...(body.downloadConcurrency !== undefined
          ? { downloadConcurrency: body.downloadConcurrency }
          : {}),
        ...(body.mount ? { mount: body.mount } : {}),
      });
      return this.publicSettings();
    });

    app.get('/api/doctor', async () => this.doctor());

    app.get('/api/events', async (request, reply) => {
      this.sse(request, reply);
    });

    await app.listen({ port, host: '127.0.0.1' });
    this.deps.logger.info(`Painel disponível em http://127.0.0.1:${port}`);
  }

  async stop(): Promise<void> {
    const app = this.app;
    this.app = null;
    if (app) await app.close();
  }

  private status() {
    return {
      version: this.deps.version,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      demo: this.deps.demo,
      volume: this.deps.volume.stats(),
      accounts: this.deps.accounts.publicList(),
      mount: this.deps.mount.current(),
      transfers: this.deps.transfers.recent(),
      webdavPort: this.deps.config.get().webdavPort,
      panelUrl: `http://127.0.0.1:${this.port}`,
    };
  }

  private publicSettings() {
    const config = this.deps.config.get();
    return {
      chunkSizeBytes: config.chunkSizeBytes,
      safetyMarginBytes: config.safetyMarginBytes,
      downloadConcurrency: config.downloadConcurrency,
      mount: config.mount,
      demo: config.demo,
      port: config.port,
      webdavPort: config.webdavPort,
      webdavUser: config.webdav.username,
      logLevel: config.logLevel,
    };
  }

  private async doctor(): Promise<DoctorReport> {
    const mountItems = await this.deps.mount.doctorItems();
    const items: DoctorItem[] = [
      {
        id: 'node',
        label: 'Node.js',
        level: 'ok',
        detail: `${process.version} (${process.platform}/${process.arch})`,
      },
      {
        id: 'data',
        label: 'Diretório de dados',
        level: 'ok',
        detail: this.deps.paths.dataDir,
      },
      {
        id: 'webdav',
        label: 'Servidor WebDAV',
        level: this.deps.webdav.isRunning() ? 'ok' : 'error',
        detail: this.deps.webdav.isRunning()
          ? `http://127.0.0.1:${this.deps.config.get().webdavPort}`
          : 'Não está escutando.',
      },
      {
        id: 'google',
        label: 'App OAuth do Google',
        level: this.deps.oauth.publicApp().configured ? 'ok' : 'warn',
        detail: this.deps.oauth.publicApp().configured
          ? 'Configurado.'
          : 'Não configurado. Configure para adicionar contas Google.',
        hint: this.deps.oauth.publicApp().configured
          ? undefined
          : 'Contas → Configurar app Google.',
      },
      ...mountItems,
    ];
    return {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      items,
      generatedAt: Date.now(),
    };
  }

  private sse(request: FastifyRequest, reply: FastifyReply): void {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const send = (event: string, data: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('snapshot', this.status());

    const unsubscribe = [
      this.deps.events.on('transfer.updated', (payload) => send('transfer', payload)),
      this.deps.events.on('accounts.updated', (payload) => send('accounts', payload)),
      this.deps.events.on('volume.updated', (payload) => send('volume', payload)),
      this.deps.events.on('mount.updated', (payload) => send('mount', payload)),
      this.deps.events.on('object.updated', (payload) => send('object', payload)),
    ];
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n');
    }, 20_000);
    request.raw.on('close', () => {
      clearInterval(heartbeat);
      for (const off of unsubscribe) off();
    });
  }

  private listEntries() {
    const map = this.entriesMap();
    return this.deps.volume.allEntries().map((entry) => this.entryWithPath(entry, map));
  }

  private listFiles() {
    const objects = new Map(
      this.deps.volume
        .objectsStore()
        .list()
        .map((object) => [object.id, object]),
    );
    const map = this.entriesMap();
    return this.deps.volume
      .allEntries()
      .filter((entry) => entry.kind === 'file')
      .map((entry) => {
        const object = entry.objectId ? objects.get(entry.objectId) : null;
        const chunks = entry.objectId ? this.deps.volume.objectsStore().chunks(entry.objectId) : [];
        return {
          ...this.entryWithPath(entry, map),
          sha256: object?.sha256 ?? null,
          status: object?.status ?? 'missing',
          chunks: chunks.length,
          accounts: [...new Set(chunks.map((chunk) => chunk.accountId))].length,
        };
      });
  }

  private entriesMap(): Map<string, EntryRecord> {
    const entries = this.deps.volume.allEntries();
    entries.push(this.deps.volume.root());
    return new Map(entries.map((entry) => [entry.id, entry]));
  }

  private entryWithPath(entry: EntryRecord, map: Map<string, EntryRecord>) {
    const parts: string[] = [];
    let current: EntryRecord | undefined = entry;
    const guard = new Set<string>();
    while (current?.parentId && !guard.has(current.id)) {
      guard.add(current.id);
      parts.unshift(current.name);
      current = map.get(current.parentId);
    }
    return {
      ...entry,
      path: `/${parts.join('/')}`,
      sizeLabel: formatBytes(entry.sizeBytes),
    };
  }
}

function oauthPage(ok: boolean, message: string, email?: string): string {
  const payload = JSON.stringify({ type: 'cloudhd-oauth', ok, message, email }).replaceAll(
    '<',
    '\\u003c',
  );
  const fallback = ok
    ? `/?oauth=ok&email=${encodeURIComponent(email ?? '')}`
    : `/?oauth=error&message=${encodeURIComponent(message)}`;
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CloudHD</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#080b0f;color:#e6edf3;font:14px system-ui,sans-serif}main{width:min(420px,90vw);border:1px solid #1e2a34;border-radius:14px;padding:26px;background:#10161d}h1{font-size:18px;margin:0 0 8px}p{color:#8da0ae;line-height:1.5}a{color:#4ce0b3}</style></head>
<body><main><h1>${ok ? 'Conta conectada' : 'Falha na conexão'}</h1><p id="msg"></p><p><a href="/">Abrir o painel do CloudHD</a></p></main>
<script>
const payload = ${payload};
document.getElementById('msg').textContent = payload.message;
try { if (window.opener) { window.opener.postMessage(payload, window.location.origin); window.close(); } } catch (e) {}
setTimeout(() => { if (!window.closed) window.location.replace(${JSON.stringify(fallback).replaceAll('<', '\\u003c')}); }, window.opener ? 250 : 900);
</script></body></html>`;
}

function isMutation(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
}

function isAllowedOrigin(origin: string, port: number): boolean {
  try {
    const parsed = new URL(origin);
    return (
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
      Number(parsed.port || 80) === port
    );
  } catch {
    return false;
  }
}
