import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { openSync } from 'node:fs';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ConfigStore } from '../config.js';
import type { EventBus } from '../events.js';
import type { Logger } from '../logger.js';
import type { AppPaths } from '../paths.js';
import type { MountStatus, VolumeStats } from '../types.js';
import { AppError, errorMessage } from '../errors.js';
import { sleep } from '../util.js';

const execFileAsync = promisify(execFile);
const RELEASES = 'https://downloads.rclone.org';

interface InstallerDeps {
  paths: AppPaths;
  logger: Logger;
}

export class RcloneInstaller {
  constructor(private readonly deps: InstallerDeps) {}

  async find(): Promise<string | null> {
    const exe = process.platform === 'win32' ? 'rclone.exe' : 'rclone';
    const candidates = [
      process.env.CLOUDHD_RCLONE,
      path.join(this.deps.paths.binDir, exe),
      exe,
    ].filter((value): value is string => Boolean(value));

    for (const candidate of candidates) {
      try {
        const { stdout } = await execFileAsync(candidate, ['version'], { timeout: 10_000 });
        if (stdout.toLowerCase().includes('rclone')) return candidate;
      } catch {
        /* next */
      }
    }
    return null;
  }

  async version(binary?: string): Promise<string | null> {
    const rclone = binary ?? (await this.find());
    if (!rclone) return null;
    try {
      const { stdout } = await execFileAsync(rclone, ['version'], { timeout: 10_000 });
      return stdout.split('\n')[0]?.trim() ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Downloads the current rclone release, verifies it against the official
   * SHA256SUMS file and installs it into the private data directory. No shell,
   * no unverified binary, no admin rights.
   */
  async install(): Promise<string> {
    if (process.platform !== 'win32' && process.platform !== 'linux') {
      throw new AppError(
        `Plataforma não suportada: ${process.platform}`,
        'unsupported_platform',
        400,
      );
    }
    const os = process.platform === 'win32' ? 'windows' : 'linux';
    const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null;
    if (!arch)
      throw new AppError(`Arquitetura não suportada: ${process.arch}`, 'unsupported_arch', 400);

    this.deps.logger.info('Baixando rclone', { os, arch });
    const versionResponse = await fetch(`${RELEASES}/version.txt`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!versionResponse.ok)
      throw new AppError('Não foi possível consultar a versão do rclone.', 'rclone_download');
    const version = (await versionResponse.text()).trim();
    if (!/^v\d+\.\d+\.\d+$/.test(version)) {
      throw new AppError(`Versão do rclone inválida: ${version}`, 'rclone_download');
    }

    const ext = os === 'windows' ? 'zip' : 'tar.gz';
    const file = `rclone-${version}-${os}-${arch}.${ext}`;
    const base = `${RELEASES}/${version}`;

    const sumsResponse = await fetch(`${base}/SHA256SUMS`, { signal: AbortSignal.timeout(30_000) });
    if (!sumsResponse.ok)
      throw new AppError('Não foi possível baixar SHA256SUMS do rclone.', 'rclone_download');
    const sums = await sumsResponse.text();
    const line = sums.split('\n').find((candidate) => candidate.trim().endsWith(file));
    if (!line) throw new AppError('Arquivo rclone ausente no SHA256SUMS.', 'rclone_download');
    const expected = line.trim().split(/\s+/)[0];
    if (!expected) throw new AppError('Checksum inválido no SHA256SUMS.', 'rclone_download');

    const archivePath = path.join(this.deps.paths.cacheDir, file);
    const response = await fetch(`${base}/${file}`, { signal: AbortSignal.timeout(10 * 60_000) });
    if (!response.ok || !response.body) {
      throw new AppError(`Falha ao baixar rclone: HTTP ${response.status}`, 'rclone_download');
    }
    const hash = createHash('sha256');
    const sink = createWriteStream(archivePath);
    const source = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
    await pipeline(
      source,
      new (await import('node:stream')).Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          hash.update(chunk);
          callback(null, chunk);
        },
      }),
      sink,
    );
    const actual = hash.digest('hex');
    if (actual !== expected) {
      await rm(archivePath, { force: true });
      throw new AppError('Checksum do rclone não confere. Download descartado.', 'rclone_checksum');
    }

    const extractDir = path.join(this.deps.paths.cacheDir, `rclone-${Date.now()}`);
    await mkdir(extractDir, { recursive: true });
    try {
      await execFileAsync('tar', ['-xf', archivePath, '-C', extractDir], { timeout: 120_000 });
      const folder = (await readdir(extractDir, { withFileTypes: true })).find((entry) =>
        entry.isDirectory(),
      );
      if (!folder) throw new AppError('Pacote do rclone inesperado.', 'rclone_extract');
      const binaryName = os === 'windows' ? 'rclone.exe' : 'rclone';
      const extracted = path.join(extractDir, folder.name, binaryName);
      const destination = path.join(this.deps.paths.binDir, binaryName);
      await copyFile(extracted, destination);
      if (process.platform !== 'win32') await chmod(destination, 0o755);
      this.deps.logger.info('rclone instalado', { version, destination });
      return destination;
    } finally {
      await rm(extractDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(archivePath, { force: true }).catch(() => undefined);
    }
  }
}

interface MountDeps {
  config: ConfigStore;
  paths: AppPaths;
  events: EventBus;
  logger: Logger;
  installer: RcloneInstaller;
  webdavPort: number;
  getStats: () => VolumeStats;
}

export class MountManager {
  private status: MountStatus = {
    state: 'stopped',
    platform: process.platform,
    target: null,
    mountPoint: null,
    driveLetter: null,
    message: null,
    rcloneVersion: null,
    updatedAt: Date.now(),
  };
  private child: ChildProcess | null = null;
  private stopping = false;
  private logFile: string | null = null;

  constructor(private readonly deps: MountDeps) {}

  current(): MountStatus {
    return { ...this.status };
  }

  async initialize(): Promise<void> {
    const rclone = await this.deps.installer.find();
    this.status.rcloneVersion = await this.deps.installer.version(rclone ?? undefined);
    this.emit();
  }

  async start(): Promise<MountStatus> {
    if (this.status.state === 'mounted' || this.status.state === 'starting') return this.current();
    this.setState('starting', { message: 'Verificando pré-requisitos…' });

    const prereq = await this.checkPrerequisites();
    if (!prereq.ok) {
      this.setState('error', { message: prereq.message });
      throw new AppError(prereq.message, 'mount_prerequisite', 412);
    }

    const rclone = await this.deps.installer.find();
    if (!rclone) {
      const message =
        'rclone não encontrado. Instale pelo botão "Instalar rclone" no painel ou rode "npm run setup".';
      this.setState('error', { message });
      throw new AppError(message, 'rclone_missing', 412);
    }

    const target = await this.resolveTarget();
    if (!target) {
      const message = 'Não foi possível escolher um ponto de montagem.';
      this.setState('error', { message });
      throw new AppError(message, 'mount_target');
    }

    if (process.platform !== 'win32') {
      if (!target.mountPoint) {
        const message = 'Ponto de montagem ausente para esta plataforma.';
        this.setState('error', { message });
        throw new AppError(message, 'mount_target');
      }
      await mkdir(target.mountPoint, { recursive: true });
    }

    const config = this.deps.config.get();
    const obscured = await this.obscure(config.webdav.password, rclone);
    const args = this.buildArgs(target, obscured);
    const logFile = path.join(this.deps.paths.logsDir, 'rclone.log');
    this.logFile = logFile;
    const fd = openSync(logFile, 'a');
    let child: ChildProcess;
    try {
      child = spawn(rclone, args, {
        windowsHide: true,
        stdio: ['ignore', fd, fd],
      });
    } finally {
      try {
        (await import('node:fs')).closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    this.child = child;
    this.stopping = false;

    child.once('exit', (code, signal) => {
      this.child = null;
      if (this.stopping) return;
      const message = `rclone terminou inesperadamente (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`;
      this.deps.logger.error(message, { log: logFile });
      this.setState('error', { message, target: target.display });
    });
    child.once('error', (error) => {
      this.child = null;
      this.setState('error', { message: errorMessage(error) });
    });

    const ready = await this.waitForMount(target, child);
    if (!ready) {
      await this.terminateChild();
      const tail = await this.tailLog(logFile);
      const message = `A montagem não ficou pronta. ${tail}`.trim();
      this.setState('error', { message });
      throw new AppError(message, 'mount_failed', 500);
    }

    this.setState('mounted', {
      target: target.display,
      mountPoint: target.mountPoint ?? null,
      driveLetter: target.driveLetter ?? null,
      message: `CloudHD montado em ${target.display}.`,
    });
    this.deps.logger.info('CloudHD montado', { target: target.display });
    return this.current();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.setState('stopped', { message: 'Desmontando…' });
    await this.terminateChild();
    this.setState('stopped', { message: null, target: null, mountPoint: null, driveLetter: null });
    this.deps.logger.info('CloudHD desmontado');
  }

  async restart(): Promise<MountStatus> {
    await this.stop();
    return this.start();
  }

  async doctorItems(): Promise<
    Array<{
      id: string;
      label: string;
      level: 'ok' | 'warn' | 'error';
      detail: string;
      hint?: string;
    }>
  > {
    const items: Array<{
      id: string;
      label: string;
      level: 'ok' | 'warn' | 'error';
      detail: string;
      hint?: string;
    }> = [];
    const rclone = await this.deps.installer.find();
    const version = await this.deps.installer.version(rclone ?? undefined);
    items.push({
      id: 'rclone',
      label: 'rclone',
      level: rclone ? 'ok' : 'error',
      detail: rclone ? `${version ?? 'instalado'} (${rclone})` : 'Não encontrado.',
      hint: rclone
        ? undefined
        : 'O painel pode instalar automaticamente em Configurações → Montagem.',
    });

    const prereq = await this.checkPrerequisites();
    items.push({
      id: 'fuse',
      label: process.platform === 'win32' ? 'WinFsp' : 'FUSE',
      level: prereq.ok ? 'ok' : 'error',
      detail: prereq.message,
      hint: prereq.hint,
    });

    const stats = this.deps.getStats();
    items.push({
      id: 'accounts',
      label: 'Contas Google',
      level: stats.accounts > 0 ? 'ok' : 'warn',
      detail:
        stats.accounts > 0
          ? `${stats.accounts} conta(s), ${Math.round((stats.freeBytes / 1024 ** 3) * 10) / 10} GiB livres.`
          : 'Nenhuma conta conectada. O disco está vazio.',
      hint: stats.accounts > 0 ? undefined : 'Abra o painel e adicione uma conta Google.',
    });
    return items;
  }

  private async checkPrerequisites(): Promise<{ ok: boolean; message: string; hint?: string }> {
    if (process.platform === 'linux') {
      if (!existsSync('/dev/fuse')) {
        return {
          ok: false,
          message: '/dev/fuse não existe.',
          hint: 'Instale fuse3 (Debian/Ubuntu: sudo apt install fuse3; Arch: sudo pacman -S fuse3).',
        };
      }
      const hasMountHelper =
        (await existsCommand('fusermount3')) || (await existsCommand('fusermount'));
      if (!hasMountHelper) {
        return {
          ok: false,
          message: 'fusermount não encontrado.',
          hint: 'Debian/Ubuntu: sudo apt install fuse3. Arch: sudo pacman -S fuse3.',
        };
      }
      return { ok: true, message: 'FUSE disponível.' };
    }
    if (process.platform === 'win32') {
      const candidates = [
        'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
        'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
      ];
      if (!candidates.some((candidate) => existsSync(candidate))) {
        return {
          ok: false,
          message: 'WinFsp não instalado.',
          hint: 'Baixe em https://winfsp.dev/rel/ e reinicie o CloudHD.',
        };
      }
      return { ok: true, message: 'WinFsp disponível.' };
    }
    return { ok: false, message: `Plataforma não suportada: ${process.platform}` };
  }

  private async resolveTarget(): Promise<{
    display: string;
    mountPoint?: string;
    driveLetter?: string;
  } | null> {
    const config = this.deps.config.get();
    if (process.platform === 'win32') {
      let letter = config.mount.driveLetter;
      if (letter === 'auto') {
        for (const candidate of 'ZYXWVUTSRQPONMLKJIHGFED') {
          const drive = `${candidate}:`;
          if (!(await pathExists(`${drive}\\`))) {
            letter = drive;
            break;
          }
        }
      }
      if (!letter || letter === 'auto') return null;
      return { display: letter, driveLetter: letter };
    }

    let mountPoint = config.mount.mountPoint.trim();
    if (!mountPoint) {
      const user =
        process.env.USER ?? process.env.LOGNAME ?? path.basename(process.env.HOME ?? 'user');
      const runMedia = path.join('/run/media', user);
      if (process.platform === 'linux' && (await isWritable(runMedia))) {
        mountPoint = path.join(runMedia, 'CloudHD');
      } else {
        mountPoint = path.join(process.env.HOME ?? process.cwd(), 'CloudHD');
      }
    }
    mountPoint = path.resolve(mountPoint);
    return { display: mountPoint, mountPoint };
  }

  private buildArgs(
    target: { display: string; driveLetter?: string },
    obscuredPassword: string,
  ): string[] {
    const config = this.deps.config.get();
    const stats = this.deps.getStats();
    const args = [
      'mount',
      ':webdav:',
      target.display,
      '--webdav-url',
      `http://127.0.0.1:${this.deps.webdavPort}/`,
      '--webdav-vendor',
      'other',
      '--webdav-user',
      config.webdav.username,
      '--webdav-pass',
      obscuredPassword,
      '--volname',
      'CloudHD',
      '--vfs-cache-mode',
      config.mount.vfsCacheMode,
      '--dir-cache-time',
      '10s',
      '--attr-timeout',
      '10s',
      '--poll-interval',
      '0',
      '--cache-dir',
      path.join(this.deps.paths.cacheDir, 'rclone'),
      '--log-file',
      path.join(this.deps.paths.logsDir, 'rclone.log'),
      '--log-level',
      'INFO',
    ];
    if (stats.capacityBytes > 0) {
      args.push('--vfs-disk-space-total-size', String(stats.capacityBytes));
    }
    if (process.platform === 'win32') args.push('--no-console');
    if (config.mount.vfsCacheMode !== 'off') args.push('--vfs-write-back', '1s');
    return args;
  }

  private async waitForMount(
    target: { display: string; mountPoint?: string },
    child: ChildProcess,
  ): Promise<boolean> {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) return false;
      try {
        if (process.platform === 'win32') {
          await stat(`${target.display}\\`);
        } else {
          await readdir(target.mountPoint ?? target.display);
        }
        return true;
      } catch {
        await sleep(250);
      }
    }
    return child.exitCode === null;
  }

  private async terminateChild(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return;
    if (process.platform === 'win32' && child.pid) {
      await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F']).catch(
        () => undefined,
      );
      return;
    }
    child.kill('SIGINT');
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => child.once('exit', () => resolve(true))),
      sleep(8_000).then(() => false),
    ]);
    if (!exited) child.kill('SIGKILL');
  }

  private async obscure(password: string, rclone: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync(rclone, ['obscure', password], { timeout: 10_000 });
      return stdout.trim();
    } catch {
      throw new AppError('Falha ao preparar credencial do WebDAV.', 'rclone_obscure');
    }
  }

  private async tailLog(file: string): Promise<string> {
    try {
      const content = await readFile(file, 'utf8');
      return content.split('\n').filter(Boolean).slice(-3).join(' | ');
    } catch {
      return '';
    }
  }

  private setState(state: MountStatus['state'], patch: Partial<MountStatus> = {}): void {
    this.status = {
      ...this.status,
      ...patch,
      state,
      platform: process.platform,
      updatedAt: Date.now(),
    };
    this.deps.events.emit('mount.updated', this.current());
  }

  private emit(): void {
    this.deps.events.emit('mount.updated', this.current());
  }
}

async function existsCommand(command: string): Promise<boolean> {
  try {
    await execFileAsync(process.platform === 'win32' ? 'where' : 'which', [command], {
      timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function isWritable(target: string): Promise<boolean> {
  try {
    await stat(target);
    await writeFile(path.join(target, `.cloudhd-write-${process.pid}`), '');
    await rm(path.join(target, `.cloudhd-write-${process.pid}`), { force: true });
    return true;
  } catch {
    return false;
  }
}
