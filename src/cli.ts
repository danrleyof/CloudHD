#!/usr/bin/env node
import { Command } from 'commander';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { resolvePaths } from './core/paths.js';
import { ConfigStore } from './core/config.js';
import { Logger, resolveLogLevel } from './core/logger.js';
import { RcloneInstaller } from './core/mount/rclone.js';
import { Database } from './core/db/database.js';
import { AccountStore } from './core/db/accounts.js';
import { ProviderAppStore } from './core/db/provider-apps.js';
import { formatBytes, sleep } from './core/util.js';
import { errorMessage } from './core/errors.js';
import type { DoctorReport, PublicAccount, MountStatus, VolumeStats } from './core/types.js';

const execFileAsync = promisify(execFile);

function version(): string {
  try {
    return (
      JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
        version: string;
      }
    ).version;
  } catch {
    return '0.0.0';
  }
}

function baseUrl(): string {
  const paths = resolvePaths();
  const config = new ConfigStore(paths);
  return `http://127.0.0.1:${config.get().port}`;
}

async function api<T>(
  route: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  const method = options.method ?? 'GET';
  const response = await fetch(`${baseUrl()}${route}`, {
    method,
    headers: {
      'X-CloudHD': '1',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  const data = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T);
  if (!response.ok) {
    throw new Error((data as { error?: string }).error ?? `HTTP ${response.status}`);
  }
  return data;
}

async function serviceOnline(): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl()}/api/health`, { signal: AbortSignal.timeout(1_500) });
    return response.ok;
  } catch {
    return false;
  }
}

async function openBrowser(url: string): Promise<void> {
  try {
    if (process.platform === 'win32') {
      await execFileAsync('cmd', ['/c', 'start', '', url]);
    } else {
      await execFileAsync('xdg-open', [url]);
    }
  } catch {
    console.log(`Abra no navegador: ${url}`);
  }
}

function requireService(): void {
  console.log('O serviço CloudHD não está em execução. Inicie com: cloudhd serve');
  process.exitCode = 1;
}

const program = new Command();
program
  .name('cloudhd')
  .description('CloudHD — disco virtual fragmentado entre contas Google Drive')
  .version(version());

program
  .command('serve')
  .description('Inicia painel, WebDAV e monta o disco')
  .option('--no-mount', 'Não monta o disco automaticamente')
  .option('--demo', 'Usa duas contas locais de 15 GiB (desenvolvimento)')
  .option('--open', 'Abre o painel no navegador')
  .action(async (options: { mount?: boolean; demo?: boolean; open?: boolean }) => {
    if (options.demo) process.env.CLOUDHD_DEMO = '1';
    const { startServices } = await import('./server/app.js');
    const runtime = await startServices({ noMount: options.mount === false });
    console.log('');
    console.log(`CloudHD ${runtime.version}`);
    console.log(`Painel:  ${runtime.panelUrl}`);
    console.log(`WebDAV:  http://127.0.0.1:${runtime.webdavPort}`);
    console.log(`Dados:   ${runtime.paths.dataDir}`);
    if (options.open) await openBrowser(runtime.panelUrl);
    console.log('Ctrl+C para encerrar.');
    const shutdown = async () => {
      await runtime.stop();
      process.exit(0);
    };
    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
    await new Promise<void>(() => undefined);
  });

program
  .command('status')
  .description('Mostra o estado do disco e das contas')
  .action(async () => {
    if (!(await serviceOnline())) return requireService();
    const status = await api<{
      version: string;
      volume: VolumeStats;
      accounts: PublicAccount[];
      mount: MountStatus;
    }>('/api/status');
    console.log(`CloudHD ${status.version}`);
    console.log(
      `Volume: ${formatBytes(status.volume.freeBytes)} livres de ${formatBytes(
        status.volume.capacityBytes,
      )} — ${status.volume.accounts} conta(s), ${status.volume.files} arquivo(s), ${
        status.volume.folders
      } pasta(s)`,
    );
    console.log(
      `Montagem: ${status.mount.state}${
        status.mount.target ? ` em ${status.mount.target}` : ''
      }${status.mount.message ? ` — ${status.mount.message}` : ''}`,
    );
    for (const account of status.accounts) {
      console.log(
        `  ${account.email.padEnd(34)} ${formatBytes(account.freeBytes).padStart(10)} livres  ${account.status}`,
      );
    }
  });

program
  .command('open')
  .description('Abre o painel no navegador')
  .action(async () => {
    if (!(await serviceOnline())) return requireService();
    await openBrowser(baseUrl());
  });

program
  .command('unmount')
  .description('Desmonta o disco (o serviço continua rodando)')
  .action(async () => {
    if (!(await serviceOnline())) return requireService();
    const result = await api<{ mount: MountStatus }>('/api/mount/stop', { method: 'POST' });
    console.log(`Montagem: ${result.mount.state}`);
  });

program
  .command('mount')
  .description('Monta o disco se o serviço já estiver rodando')
  .action(async () => {
    if (!(await serviceOnline())) return requireService();
    const result = await api<{ mount: MountStatus }>('/api/mount/start', { method: 'POST' });
    console.log(`Montagem: ${result.mount.state} ${result.mount.target ?? ''}`);
  });

const accounts = program.command('accounts').description('Gerencia contas Google Drive');

accounts
  .command('list')
  .description('Lista contas conectadas')
  .action(async () => {
    if (!(await serviceOnline())) return requireService();
    const { accounts: list } = await api<{ accounts: PublicAccount[] }>('/api/accounts');
    if (list.length === 0) {
      console.log('Nenhuma conta conectada.');
      return;
    }
    for (const account of list) {
      console.log(
        `${account.email.padEnd(36)} ${formatBytes(account.freeBytes).padStart(10)} livres  ${account.status}  (${account.id})`,
      );
    }
  });

accounts
  .command('add')
  .description('Abre o fluxo OAuth para adicionar uma conta')
  .action(async () => {
    if (!(await serviceOnline())) return requireService();
    const before = await api<{ accounts: PublicAccount[] }>('/api/accounts');
    const known = new Set(before.accounts.map((account) => account.id));
    const { url } = await api<{ url: string }>('/api/oauth/google/start');
    console.log('Autorize a conta no navegador que foi aberto.');
    await openBrowser(url);
    for (let attempt = 0; attempt < 150; attempt += 1) {
      await sleep(2_000);
      const current = await api<{ accounts: PublicAccount[] }>('/api/accounts');
      const added = current.accounts.find((account) => !known.has(account.id));
      if (added) {
        console.log(`Conta adicionada: ${added.email} (${formatBytes(added.freeBytes)} livres)`);
        return;
      }
      if (attempt % 15 === 14) console.log('Aguardando autorização…');
    }
    console.error('Tempo esgotado aguardando a autorização.');
    process.exitCode = 1;
  });

accounts
  .command('remove')
  .argument('<email-or-id>')
  .description('Remove uma conta sem pedaços associados')
  .action(async (identifier: string) => {
    if (!(await serviceOnline())) return requireService();
    const { accounts: list } = await api<{ accounts: PublicAccount[] }>('/api/accounts');
    const match = list.find((account) => account.id === identifier || account.email === identifier);
    if (!match) throw new Error('Conta não encontrada.');
    await api(`/api/accounts/${match.id}`, { method: 'DELETE' });
    console.log(`Conta removida: ${match.email}`);
  });

program
  .command('upload')
  .argument('<path>')
  .description('Envia um arquivo local para o CloudHD pelo serviço em execução')
  .action(async (filePath: string) => {
    if (!(await serviceOnline())) return requireService();
    const result = await api<{ entry: { path: string } }>('/api/objects/upload', {
      method: 'POST',
      body: { path: filePath },
    });
    console.log(`Enviado: ${result.entry.path}`);
  });

program
  .command('download')
  .argument('<name>')
  .argument('[destination]')
  .description('Reconstrói um arquivo do CloudHD')
  .action(async (name: string, destination?: string) => {
    if (!(await serviceOnline())) return requireService();
    const { files } = await api<{ files: Array<{ name: string; objectId: string; path: string }> }>(
      '/api/files',
    );
    const match = files.find((file) => file.name === name || file.path === name);
    if (!match) throw new Error('Arquivo não encontrado no CloudHD.');
    const result = await api<{ destination: string }>(`/api/objects/${match.objectId}/download`, {
      method: 'POST',
      body: destination ? { destination } : {},
    });
    console.log(`Reconstruído em: ${result.destination}`);
  });

program
  .command('doctor')
  .description('Diagnostica pré-requisitos e contas')
  .action(async () => {
    if (await serviceOnline()) {
      const report = await api<DoctorReport>('/api/doctor');
      printDoctor(report);
      return;
    }
    const paths = resolvePaths();
    const config = new ConfigStore(paths);
    const logger = new Logger(resolveLogLevel(config.get().logLevel));
    const installer = new RcloneInstaller({ paths, logger });
    const rclone = await installer.find();
    const rcloneVersion = await installer.version(rclone ?? undefined);
    console.log(`CloudHD ${version()} (serviço parado — checagem local)`);
    console.log(`Dados: ${paths.dataDir}`);
    console.log(
      `${rclone ? 'OK ' : 'ERR'} rclone: ${rcloneVersion ?? 'não encontrado (rode: cloudhd setup rclone)'}`,
    );
    if (process.platform === 'linux') {
      console.log(`${existsSync('/dev/fuse') ? 'OK ' : 'ERR'} /dev/fuse`);
    }
    if (process.platform === 'win32') {
      const winfsp =
        existsSync('C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll') ||
        existsSync('C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll');
      console.log(`${winfsp ? 'OK ' : 'ERR'} WinFsp`);
    }
    const db = new Database(paths);
    try {
      const accountStore = new AccountStore(db);
      const apps = new ProviderAppStore(db);
      console.log(`${accountStore.count() > 0 ? 'OK ' : 'WARN'} ${accountStore.count()} conta(s)`);
      console.log(`${apps.get('google_drive') ? 'OK ' : 'WARN'} app OAuth do Google`);
    } finally {
      db.close();
    }
  });

program
  .command('setup')
  .argument('<component>', 'rclone')
  .description('Instala componentes opcionais com checksum verificado')
  .action(async (component: string) => {
    if (component !== 'rclone') throw new Error('Componente suportado: rclone');
    const paths = resolvePaths();
    const config = new ConfigStore(paths);
    const logger = new Logger(resolveLogLevel(config.get().logLevel));
    const installer = new RcloneInstaller({ paths, logger });
    const binary = await installer.install();
    console.log(`rclone instalado em ${binary}`);
    console.log(await installer.version(binary));
  });

function printDoctor(report: DoctorReport): void {
  console.log(`CloudHD — diagnóstico (${report.platform}/${report.arch}, Node ${report.node})`);
  for (const item of report.items) {
    const mark = item.level === 'ok' ? 'OK  ' : item.level === 'warn' ? 'WARN' : 'ERR ';
    console.log(`${mark} ${item.label}: ${item.detail}`);
    if (item.hint) console.log(`     → ${item.hint}`);
  }
}

program.parseAsync(process.argv).catch((error) => {
  console.error(`Erro: ${errorMessage(error)}`);
  process.exit(1);
});
