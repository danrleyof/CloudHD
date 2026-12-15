import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import type { ConfigStore } from '../core/config.js';
import type { AccountManager } from '../core/accounts.js';
import type { EventBus } from '../core/events.js';
import type { Logger } from '../core/logger.js';
import type { AppPaths } from '../core/paths.js';
import type { Downloader, StreamRange } from '../core/transfer/downloader.js';
import type { Uploader } from '../core/transfer/uploader.js';
import type { TransferManager } from '../core/transfers.js';
import type { VolumeService } from '../core/volume.js';
import {
  decodePathSegments,
  encodePathSegments,
  httpDate,
  mimeFromName,
  parseSingleRange,
  sanitizeFileName,
  uuid,
} from '../core/util.js';
import { AppError, errorMessage } from '../core/errors.js';
import { StreamReader } from '../core/transfer/stream-reader.js';
import type { EntryRecord } from '../core/types.js';

const ALLOW =
  'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK';

interface DavDeps {
  paths: AppPaths;
  config: ConfigStore;
  volume: VolumeService;
  accounts: AccountManager;
  downloader: Downloader;
  uploader: Uploader;
  transfers: TransferManager;
  events: EventBus;
  logger: Logger;
}

export class WebDavServer {
  private server: Server | null = null;

  constructor(private readonly deps: DavDeps) {}

  async start(port: number): Promise<void> {
    if (this.server) return;
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server.requestTimeout = 0;
    this.server.timeout = 0;
    this.server.headersTimeout = 60_000;
    this.server.keepAliveTimeout = 5_000;
    this.server.on('clientError', (error, socket) => {
      this.deps.logger.debug('WebDAV client error', { error: errorMessage(error) });
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server?.once('error', onError);
      this.server?.listen(port, '127.0.0.1', () => {
        this.server?.off('error', onError);
        resolve();
      });
    });
    this.deps.logger.info(`WebDAV disponível em http://127.0.0.1:${port}`);
  }

  isRunning(): boolean {
    return this.server !== null;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections();
      setTimeout(() => server.closeAllConnections(), 3_000).unref();
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (req.method !== 'OPTIONS' && !this.authorized(req)) {
        res.writeHead(401, {
          'WWW-Authenticate': 'Basic realm="CloudHD", charset="UTF-8"',
          'Content-Type': 'text/plain; charset=utf-8',
          Connection: 'close',
        });
        res.end('Autenticação necessária.');
        req.resume();
        return;
      }

      const method = (req.method ?? 'GET').toUpperCase();
      switch (method) {
        case 'OPTIONS':
          return this.options(res);
        case 'PROPFIND':
          return await this.propfind(req, res);
        case 'GET':
          return await this.get(req, res, false);
        case 'HEAD':
          return await this.get(req, res, true);
        case 'PUT':
          return await this.put(req, res);
        case 'MKCOL':
          return await this.mkcol(req, res);
        case 'DELETE':
          return await this.remove(req, res);
        case 'MOVE':
          return await this.move(req, res);
        case 'PROPPATCH':
          return this.proppatch(req, res);
        case 'LOCK':
          return this.lock(req, res);
        case 'UNLOCK':
          this.drain(req);
          res.writeHead(204).end();
          return;
        case 'COPY':
          return this.methodNotAllowed(res, 'COPY não é suportado dentro do CloudHD.');
        default:
          return this.methodNotAllowed(res);
      }
    } catch (error) {
      const status = error instanceof AppError ? error.statusCode : 500;
      if (!res.headersSent) {
        res.writeHead(status, {
          'Content-Type': 'text/plain; charset=utf-8',
          Connection: 'close',
        });
        res.end(errorMessage(error));
      } else {
        res.destroy();
      }
      if (!(error instanceof AppError) || status >= 500) {
        this.deps.logger.warn('WebDAV falhou', {
          method: req.method,
          url: req.url,
          error: errorMessage(error),
        });
      }
      req.destroy();
    }
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (!header?.startsWith('Basic ')) return false;
    try {
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
      const separator = decoded.indexOf(':');
      if (separator < 0) return false;
      const user = decoded.slice(0, separator);
      const password = decoded.slice(separator + 1);
      const expected = this.deps.config.get().webdav;
      return safeEqual(user, expected.username) && safeEqual(password, expected.password);
    } catch {
      return false;
    }
  }

  private options(res: ServerResponse): void {
    res.writeHead(200, {
      DAV: '1, 2',
      Allow: ALLOW,
      'MS-Author-Via': 'DAV',
      'Content-Length': '0',
    });
    res.end();
  }

  private async propfind(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const segments = decodePathSegments(url.pathname);
    const target = this.deps.volume.resolve(segments);
    if (!target) {
      this.drain(req);
      res.writeHead(404).end();
      return;
    }
    this.drain(req);
    const depthHeader = req.headers.depth;
    const depth = (
      Array.isArray(depthHeader) ? (depthHeader[0] ?? '1') : (depthHeader ?? '1')
    ).toLowerCase();
    const includeChildren = depth !== '0' && target.kind === 'folder';
    const stats = this.deps.volume.stats();
    const xml: string[] = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<D:multistatus xmlns:D="DAV:">',
    ];
    this.appendResponse(xml, segments, target, stats, segments.length === 0);
    if (includeChildren) {
      const children = this.deps.volume.children(target.id);
      for (const child of children) {
        this.appendResponse(xml, [...segments, child.name], child, stats, false);
      }
    }
    xml.push('</D:multistatus>');
    const body = Buffer.from(xml.join(''), 'utf8');
    res.writeHead(207, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Content-Length': String(body.length),
    });
    res.end(body);
  }

  private appendResponse(
    xml: string[],
    segments: string[],
    entry: EntryRecord,
    stats: ReturnType<VolumeService['stats']>,
    root: boolean,
  ): void {
    const isFolder = entry.kind === 'folder';
    const href = hrefFor(segments, isFolder);
    const etag = isFolder
      ? `"folder-${entry.id}-${entry.mtime}"`
      : `"${entry.objectId ?? entry.id}"`;
    xml.push('<D:response>');
    xml.push(`<D:href>${escapeXml(href)}</D:href>`);
    xml.push('<D:propstat><D:prop>');
    xml.push(`<D:displayname>${escapeXml(entry.name || 'CloudHD')}</D:displayname>`);
    xml.push(isFolder ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>');
    xml.push(`<D:getlastmodified>${httpDate(entry.mtime)}</D:getlastmodified>`);
    xml.push(`<D:creationdate>${new Date(entry.ctime).toISOString()}</D:creationdate>`);
    xml.push(`<D:getetag>${escapeXml(etag)}</D:getetag>`);
    if (!isFolder) {
      xml.push(`<D:getcontentlength>${entry.sizeBytes}</D:getcontentlength>`);
      xml.push(`<D:getcontenttype>${escapeXml(mimeFromName(entry.name))}</D:getcontenttype>`);
      xml.push(
        '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>',
      );
    }
    if (root) {
      xml.push(`<D:quota-available-bytes>${stats.freeBytes}</D:quota-available-bytes>`);
      xml.push(`<D:quota-used-bytes>${stats.usedBytes}</D:quota-used-bytes>`);
    }
    xml.push('</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>');
    xml.push('</D:response>');
  }

  private async get(req: IncomingMessage, res: ServerResponse, head: boolean): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const segments = decodePathSegments(url.pathname);
    const entry = this.deps.volume.resolve(segments);
    if (!entry) {
      res.writeHead(404).end();
      return;
    }
    if (entry.kind === 'folder') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': '0' });
      res.end();
      return;
    }
    if (!entry.objectId) {
      res.writeHead(500).end('Entrada sem objeto.');
      return;
    }
    const object = this.deps.volume.objectsStore().get(entry.objectId);
    if (!object) {
      res.writeHead(500).end('Objeto ausente.');
      return;
    }

    const size = object.sizeBytes;
    const rangeHeader = req.headers.range;
    const range = parseSingleRange(rangeHeader, size);
    if (rangeHeader && !range) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    const effective: StreamRange = range ?? { start: 0, end: Math.max(0, size - 1) };
    const length = size === 0 ? 0 : effective.end - effective.start + 1;
    const headers: Record<string, string> = {
      'Content-Type': object.mimeType || mimeFromName(entry.name),
      'Content-Length': String(length),
      'Accept-Ranges': 'bytes',
      ETag: `"${object.sha256}"`,
      'Last-Modified': httpDate(entry.mtime),
    };
    if (range) headers['Content-Range'] = `bytes ${effective.start}-${effective.end}/${size}`;
    res.writeHead(range ? 206 : 200, headers);
    if (head) {
      res.end();
      return;
    }

    if (size === 0) {
      const transferId = this.deps.transfers.start({
        direction: 'download',
        name: entry.name,
        total: 0,
        objectId: object.id,
      });
      this.deps.transfers.complete(transferId, 0, object.id);
      res.end();
      return;
    }

    const transferId = this.deps.transfers.start({
      direction: 'download',
      name: entry.name,
      total: length,
      phase: 'preparing',
      objectId: object.id,
    });
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      for await (const chunk of this.deps.downloader.streamObject(
        object,
        effective,
        transferId,
        controller.signal,
      )) {
        if (!res.write(chunk)) await once(res, 'drain');
      }
      res.end();
      this.deps.transfers.complete(transferId, length, object.id);
    } catch (error) {
      if (!res.writableEnded) res.destroy();
      this.deps.transfers.fail(transferId, errorMessage(error));
      throw error;
    }
  }

  private async put(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const segments = decodePathSegments(url.pathname);
    const name = segments.at(-1);
    if (!name) {
      this.drain(req);
      res.writeHead(405).end('Destino inválido.');
      return;
    }
    const parentSegments = segments.slice(0, -1);
    const parent = this.deps.volume.resolve(parentSegments);
    if (!parent || parent.kind !== 'folder') {
      this.drain(req);
      res.writeHead(409).end('Pasta de destino inexistente.');
      return;
    }
    const existing = this.deps.volume.resolve(segments);
    if (existing?.kind === 'folder') {
      this.drain(req);
      res.writeHead(405).end('Não é possível sobrescrever uma pasta.');
      return;
    }

    const lengthHeader = req.headers['content-length'];
    const declared = lengthHeader ? Number(lengthHeader) : null;
    if (declared !== null && (!Number.isSafeInteger(declared) || declared < 0)) {
      this.drain(req);
      res.writeHead(400).end('Content-Length inválido.');
      return;
    }

    const controller = new AbortController();
    req.on('aborted', () => controller.abort());
    let spooledPath: string | null = null;
    try {
      let size = declared ?? 0;
      let stream: IncomingMessage | ReturnType<typeof createReadStream> = req;
      if (declared === null) {
        spooledPath = path.join(this.deps.paths.spoolDir, `put-${uuid()}.upload`);
        const reader = new StreamReader(req, controller.signal);
        size = await reader.drainToFile(spooledPath, () => undefined);
        stream = createReadStream(spooledPath);
      }

      const object = await this.deps.uploader.uploadStream({
        stream,
        sizeBytes: size,
        name: sanitizeFileName(name),
        mimeType: mimeFromName(name),
        signal: controller.signal,
      });
      const mtime = parseWebDavMtime(req.headers['x-oc-mtime']) ?? Date.now();
      this.deps.volume.publishFile(parent.id, sanitizeFileName(name), object, mtime);
      if (spooledPath) await rm(spooledPath, { force: true }).catch(() => undefined);
      res.writeHead(existing ? 204 : 201, {
        ETag: `"${object.sha256}"`,
        'Content-Length': '0',
      });
      res.end();
    } catch (error) {
      if (spooledPath) await rm(spooledPath, { force: true }).catch(() => undefined);
      if (!res.headersSent) {
        const status = error instanceof AppError ? error.statusCode : 500;
        res.writeHead(status, {
          'Content-Type': 'text/plain; charset=utf-8',
          Connection: 'close',
        });
        res.end(errorMessage(error));
      } else {
        res.destroy();
      }
    }
  }

  private async mkcol(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const segments = decodePathSegments(url.pathname);
    const name = segments.at(-1);
    if (!name) {
      this.drain(req);
      res.writeHead(405).end();
      return;
    }
    const parent = this.deps.volume.resolve(segments.slice(0, -1));
    if (!parent || parent.kind !== 'folder') {
      this.drain(req);
      res.writeHead(409).end('Pasta pai inexistente.');
      return;
    }
    if (this.deps.volume.resolve(segments)) {
      this.drain(req);
      res.writeHead(405).end('Já existe.');
      return;
    }
    this.drain(req);
    this.deps.volume.createFolder(parent.id, name);
    res.writeHead(201, { 'Content-Length': '0' }).end();
  }

  private async remove(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const segments = decodePathSegments(url.pathname);
    const entry = this.deps.volume.resolve(segments);
    if (!entry) {
      res.writeHead(404).end();
      return;
    }
    await this.deps.volume.deleteEntry(entry.id);
    res.writeHead(204).end();
  }

  private async move(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sourceUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const source = this.deps.volume.resolve(decodePathSegments(sourceUrl.pathname));
    if (!source) {
      res.writeHead(404).end();
      return;
    }
    const destinationHeader = req.headers.destination;
    if (!destinationHeader) {
      res.writeHead(400).end('Destination ausente.');
      return;
    }
    const destinationUrl = new URL(destinationHeader, 'http://127.0.0.1');
    const destinationSegments = decodePathSegments(destinationUrl.pathname);
    const destinationName = destinationSegments.at(-1);
    const destinationParent = this.deps.volume.resolve(destinationSegments.slice(0, -1));
    if (!destinationName || !destinationParent || destinationParent.kind !== 'folder') {
      res.writeHead(409).end('Destino inválido.');
      return;
    }
    const existing = this.deps.volume.resolve(destinationSegments);
    const overwriteHeader = req.headers.overwrite;
    const overwrite =
      (Array.isArray(overwriteHeader)
        ? (overwriteHeader[0] ?? 'T')
        : (overwriteHeader ?? 'T')
      ).toUpperCase() !== 'F';
    if (existing && !overwrite) {
      res.writeHead(412).end();
      return;
    }
    this.drain(req);
    await this.deps.volume.rename(source.id, destinationParent.id, destinationName, overwrite);
    res.writeHead(existing ? 204 : 201, { 'Content-Length': '0' }).end();
  }

  private proppatch(req: IncomingMessage, res: ServerResponse): void {
    this.drain(req);
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const href = hrefFor(decodePathSegments(url.pathname), false);
    const body = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${escapeXml(
      href,
    )}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`;
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(body);
  }

  private lock(req: IncomingMessage, res: ServerResponse): void {
    this.drain(req);
    const token = `opaquelocktoken:${randomUUID()}`;
    const body = `<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>infinity</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`;
    res.writeHead(200, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Lock-Token': `<${token}>`,
    });
    res.end(body);
  }

  private methodNotAllowed(res: ServerResponse, message = 'Método não suportado.'): void {
    res.writeHead(405, {
      Allow: ALLOW,
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end(message);
  }

  private drain(req: IncomingMessage): void {
    req.resume();
  }
}

function hrefFor(segments: string[], folder: boolean): string {
  if (segments.length === 0) return '/';
  const encoded = `/${encodePathSegments(segments)}`;
  return folder ? `${encoded}/` : encoded;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseWebDavMtime(header: string | string[] | undefined): number | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return null;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.floor(seconds * 1000);
}
