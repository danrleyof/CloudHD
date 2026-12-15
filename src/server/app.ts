import { readFileSync } from 'node:fs';
import { ConfigStore } from '../core/config.js';
import { resolvePaths, type AppPaths } from '../core/paths.js';
import { Logger, resolveLogLevel } from '../core/logger.js';
import { Vault } from '../core/vault.js';
import { Database } from '../core/db/database.js';
import { AccountStore } from '../core/db/accounts.js';
import { ObjectStore } from '../core/db/objects.js';
import { EntryStore } from '../core/db/entries.js';
import { ProviderAppStore } from '../core/db/provider-apps.js';
import { EventBus } from '../core/events.js';
import { ProviderRegistry } from '../core/providers/provider.js';
import { LocalProvider } from '../core/providers/local.js';
import { GoogleDriveProvider } from '../core/providers/google-drive.js';
import { GoogleOAuth, defaultRedirectUri } from '../core/oauth.js';
import { AccountManager } from '../core/accounts.js';
import { TransferManager } from '../core/transfers.js';
import { ManifestStore } from '../core/manifest.js';
import { Uploader } from '../core/transfer/uploader.js';
import { Downloader } from '../core/transfer/downloader.js';
import { VolumeService } from '../core/volume.js';
import { MountManager, RcloneInstaller } from '../core/mount/rclone.js';
import { WebDavServer } from './webdav.js';
import { ApiServer } from './api.js';
import { errorMessage } from '../core/errors.js';

export interface StartOptions {
  noMount?: boolean;
}

export interface CloudHdRuntime {
  paths: AppPaths;
  config: ConfigStore;
  logger: Logger;
  events: EventBus;
  accounts: AccountManager;
  uploader: Uploader;
  downloader: Downloader;
  volume: VolumeService;
  transfers: TransferManager;
  mount: MountManager;
  webdav: WebDavServer;
  api: ApiServer;
  installer: RcloneInstaller;
  port: number;
  webdavPort: number;
  panelUrl: string;
  version: string;
  demo: boolean;
  stop: () => Promise<void>;
}

function readVersion(): string {
  try {
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    return (JSON.parse(raw) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export async function startServices(options: StartOptions = {}): Promise<CloudHdRuntime> {
  const version = readVersion();
  const paths = resolvePaths();
  const bootstrapLogger = new Logger(resolveLogLevel(process.env.CLOUDHD_LOG_LEVEL ?? undefined));
  const config = new ConfigStore(paths);
  const logger = new Logger(config.get().logLevel);
  const demo = config.get().demo;
  logger.info('Iniciando CloudHD', { version, dataDir: paths.dataDir, demo });
  void bootstrapLogger;

  if (config.get().port === config.get().webdavPort) {
    throw new Error('As portas do painel e do WebDAV não podem ser iguais.');
  }

  const vault = new Vault(paths.keyFile);
  const db = new Database(paths);
  const accountsStore = new AccountStore(db);
  const objectsStore = new ObjectStore(db);
  const entriesStore = new EntryStore(db);
  const appsStore = new ProviderAppStore(db);
  const events = new EventBus();
  const transfers = new TransferManager(events);
  const manifests = new ManifestStore(paths.manifestsDir);

  const providers = new ProviderRegistry();
  providers.register(new LocalProvider(paths.demoDir));
  providers.register(new GoogleDriveProvider());

  const oauth = new GoogleOAuth(appsStore, vault, logger, defaultRedirectUri(config.get().port));
  const accounts = new AccountManager(
    accountsStore,
    objectsStore,
    providers,
    oauth,
    events,
    logger,
    demo,
  );
  const uploader = new Uploader(
    paths,
    config,
    accounts,
    providers,
    objectsStore,
    manifests,
    transfers,
    events,
    logger,
  );
  const downloader = new Downloader(
    paths,
    config,
    accounts,
    providers,
    objectsStore,
    transfers,
    logger,
  );
  const volume = new VolumeService(
    paths,
    entriesStore,
    objectsStore,
    accounts,
    downloader,
    manifests,
    events,
    logger,
  );
  const installer = new RcloneInstaller({ paths, logger });
  const webdav = new WebDavServer({
    paths,
    config,
    volume,
    accounts,
    downloader,
    uploader,
    transfers,
    events,
    logger,
  });
  const mount = new MountManager({
    config,
    paths,
    events,
    logger,
    installer,
    webdavPort: config.get().webdavPort,
    getStats: () => volume.stats(),
  });
  const api = new ApiServer({
    paths,
    config,
    accounts,
    oauth,
    volume,
    uploader,
    downloader,
    transfers,
    events,
    mount,
    installer,
    webdav,
    logger,
    version,
    demo,
  });

  let quotaTimer: NodeJS.Timeout | null = null;
  let stopped = false;

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (quotaTimer) clearInterval(quotaTimer);
    await mount
      .stop()
      .catch((error) => logger.warn('Falha ao desmontar', { error: errorMessage(error) }));
    await api.stop().catch(() => undefined);
    await webdav.stop().catch(() => undefined);
    db.close();
    logger.info('CloudHD encerrado');
  };

  try {
    accounts.seedDemoIfEmpty();
    await volume.cleanupStale();
    await webdav.start(config.get().webdavPort);
    await api.start(config.get().port);
    await mount.initialize();

    if (config.get().mount.autoMount && !options.noMount) {
      void mount.start().catch((error) => {
        logger.warn('Montagem automática indisponível', { error: errorMessage(error) });
      });
    }

    if (accounts.list().length > 0) {
      void accounts.refreshAll().catch(() => undefined);
    }
    quotaTimer = setInterval(() => {
      void accounts.refreshAll().catch(() => undefined);
    }, 5 * 60_000);
    quotaTimer.unref();
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    paths,
    config,
    logger,
    events,
    accounts,
    uploader,
    downloader,
    volume,
    transfers,
    mount,
    webdav,
    api,
    installer,
    port: config.get().port,
    webdavPort: config.get().webdavPort,
    panelUrl: `http://127.0.0.1:${config.get().port}`,
    version,
    demo,
    stop,
  };
}
