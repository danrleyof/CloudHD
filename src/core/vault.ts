import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { modePrivateFile } from './paths.js';

const ALGORITHM = 'aes-256-gcm';
const VERSION = 'v1';

/**
 * Local secret vault. All sensitive provider material (client secret, refresh
 * tokens) is sealed with AES-256-GCM using a 32-byte key that never leaves the
 * machine. Losing the key means reconnecting the accounts, which is the correct
 * failure mode: ciphertext alone is useless.
 */
export class Vault {
  private readonly key: Buffer;

  constructor(keyPath: string) {
    if (existsSync(keyPath)) {
      const raw = readFileSync(keyPath);
      if (raw.length !== 32) {
        throw new Error(`Chave local inválida em ${keyPath}. Remova e reconecte as contas.`);
      }
      this.key = raw;
    } else {
      this.key = randomBytes(32);
      writeFileSync(keyPath, this.key, { mode: 0o600 });
      modePrivateFile(keyPath);
    }
  }

  seal(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      VERSION,
      iv.toString('base64url'),
      tag.toString('base64url'),
      ciphertext.toString('base64url'),
    ].join('.');
  }

  open(sealed: string): string {
    const parts = sealed.split('.');
    if (parts.length !== 4 || parts[0] !== VERSION) {
      throw new Error('Token selado em formato desconhecido.');
    }
    const [, ivPart, tagPart, dataPart] = parts as [string, string, string, string];
    const decipher = createDecipheriv(ALGORITHM, this.key, Buffer.from(ivPart, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(dataPart, 'base64url')),
      decipher.final(),
    ]);
    return plaintext.toString('utf8');
  }
}
