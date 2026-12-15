import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Vault } from '../../src/core/vault.js';

test('the vault seals and opens secrets without storing plaintext', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cloudhd-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, 'secret.key');
  const vault = new Vault(keyPath);

  const sealed = vault.seal('refresh-token-value');
  assert.notEqual(sealed, 'refresh-token-value');
  assert.equal(vault.open(sealed), 'refresh-token-value');
  assert.equal(sealed.split('.')[0], 'v1');

  const key = await readFile(keyPath);
  assert.equal(key.length, 32);
  if (process.platform !== 'win32') {
    assert.equal((await stat(keyPath)).mode & 0o777, 0o600);
  }

  const second = new Vault(keyPath);
  assert.equal(second.open(sealed), 'refresh-token-value');
});

test('a tampered ciphertext is rejected by AES-GCM', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cloudhd-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = new Vault(path.join(dir, 'secret.key'));
  const sealed = vault.seal('sensitive');
  const parts = sealed.split('.');
  const data = parts[3] as string;
  parts[3] = `${data.slice(0, -2)}${data.endsWith('A') ? 'B' : 'A'}`;
  assert.throws(() => vault.open(parts.join('.')));
});

test('a malformed key file is refused', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cloudhd-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, 'secret.key');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(keyPath, Buffer.alloc(8));
  assert.throws(() => new Vault(keyPath), /Chave local inválida/);
});
