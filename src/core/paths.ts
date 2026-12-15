import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AppPaths {
  dataDir: string;
  configFile: string;
  dbFile: string;
  keyFile: string;
  manifestsDir: string;
  spoolDir: string;
  logsDir: string;
  cacheDir: string;
  binDir: string;
  demoDir: string;
  webDir: string;
  assetsDir: string;
}

function platformDataDir(): string {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA ?? path.join(homedir(), 'AppData', 'Roaming'), 'CloudHD');
  }
  const xdg = process.env.XDG_DATA_HOME ?? path.join(homedir(), '.local', 'share');
  return path.join(xdg, 'cloudhd');
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best effort */
    }
  }
}

export function resolvePaths(): AppPaths {
  const dataDir = path.resolve(process.env.CLOUDHD_DATA_DIR ?? platformDataDir());
  const manifestsDir = path.join(dataDir, 'manifests');
  const spoolDir = path.join(dataDir, 'spool');
  const logsDir = path.join(dataDir, 'logs');
  const cacheDir = path.join(dataDir, 'cache');
  const binDir = path.join(dataDir, 'bin');
  const demoDir = path.join(dataDir, 'demo');

  for (const dir of [dataDir, manifestsDir, spoolDir, logsDir, cacheDir, binDir, demoDir]) {
    ensurePrivateDir(dir);
  }

  const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

  return {
    dataDir,
    configFile: path.join(dataDir, 'config.json'),
    dbFile: path.join(dataDir, 'cloudhd.db'),
    keyFile: path.join(dataDir, 'secret.key'),
    manifestsDir,
    spoolDir,
    logsDir,
    cacheDir,
    binDir,
    demoDir,
    webDir: path.resolve(process.env.CLOUDHD_WEB_DIR ?? path.join(projectRoot, 'web')),
    assetsDir: path.resolve(projectRoot, 'assets'),
  };
}

export function modePrivateFile(file: string): void {
  if (process.platform !== 'win32') {
    try {
      chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  }
}
