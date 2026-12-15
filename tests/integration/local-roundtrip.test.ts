import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServices, type CloudHdRuntime } from '../../src/server/app.js';

const MiB = 1024 * 1024;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Não foi possível reservar uma porta.'));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function basicAuth(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
}

test('WebDAV round-trip survives fragmentation through the local provider', async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cloudhd-e2e-'));
  const port = await freePort();
  let webdavPort = await freePort();
  while (webdavPort === port) webdavPort = await freePort();
  const password = 'integration-password-123';
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      port,
      webdavPort,
      chunkSizeBytes: 8 * MiB,
      safetyMarginBytes: 16 * MiB,
      demo: true,
      logLevel: 'error',
      webdav: { username: 'cloudhd', password },
    }),
  );

  process.env.CLOUDHD_DATA_DIR = dataDir;
  let runtime: CloudHdRuntime | null = null;
  t.after(async () => {
    await runtime?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  runtime = await startServices({ noMount: true });
  const accounts = runtime.accounts.list();
  assert.equal(accounts.length, 2);
  assert.ok(runtime.volume.stats().capacityBytes >= 30 * 1024 ** 3 - 1);

  const health = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(health.status, 200);
  assert.equal(((await health.json()) as { ok: boolean }).ok, true);

  const payload = randomBytes(9 * MiB);
  const expectedHash = sha256(payload);
  const auth = { Authorization: basicAuth('cloudhd', password) };

  const put = await fetch(`http://127.0.0.1:${webdavPort}/payload.bin`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/octet-stream' },
    body: payload,
  });
  assert.equal(put.status, 201, await put.text());

  const entry = runtime.volume.resolve(['payload.bin']);
  assert.ok(entry);
  assert.equal(entry.sizeBytes, payload.length);
  assert.ok(entry.objectId);

  const { object, chunks } = runtime.volume.objectWithChunks(entry.objectId);
  assert.equal(object.sha256, expectedHash);
  assert.equal(chunks.length, 2);
  assert.equal(
    chunks.reduce((sum, chunk) => sum + chunk.sizeBytes, 0),
    payload.length,
  );
  assert.ok(chunks.every((chunk) => accounts.some((account) => account.id === chunk.accountId)));

  const propfind = await fetch(`http://127.0.0.1:${webdavPort}/`, {
    method: 'PROPFIND',
    headers: { ...auth, Depth: '1' },
  });
  assert.equal(propfind.status, 207);
  const xml = await propfind.text();
  assert.match(xml, /payload\.bin/);
  assert.match(xml, /quota-available-bytes/);

  const ranged = await fetch(`http://127.0.0.1:${webdavPort}/payload.bin`, {
    headers: { ...auth, Range: 'bytes=0-1048575' },
  });
  assert.equal(ranged.status, 206);
  assert.equal((await ranged.arrayBuffer()).byteLength, MiB);

  const get = await fetch(`http://127.0.0.1:${webdavPort}/payload.bin`, { headers: auth });
  assert.equal(get.status, 200);
  const body = Buffer.from(await get.arrayBuffer());
  assert.equal(body.length, payload.length);
  assert.equal(sha256(body), expectedHash);

  const destination = path.join(dataDir, 'downloaded.bin');
  await runtime.downloader.downloadToFile(object, destination);
  assert.equal(sha256(await readFile(destination)), expectedHash);

  const verified = await runtime.volume.verify(object.id);
  assert.deepEqual(verified, { ok: true, missing: [] });

  const localCopy = await runtime.uploader.uploadStream({
    stream: createReadStream(destination),
    sizeBytes: payload.length,
    name: 'copy.bin',
  });
  assert.equal(localCopy.sha256, expectedHash);

  const removed = await fetch(`http://127.0.0.1:${webdavPort}/payload.bin`, {
    method: 'DELETE',
    headers: auth,
  });
  assert.equal(removed.status, 204);
  assert.equal(runtime.volume.resolve(['payload.bin']), null);
  assert.equal(runtime.volume.stats().files, 0);
});
