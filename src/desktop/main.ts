import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  nativeImage,
  screen,
  shell,
  type MenuItemConstructorOptions,
} from 'electron';
import { readFileSync, existsSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { startServices, type CloudHdRuntime } from '../server/app.js';
import { errorMessage } from '../core/errors.js';
import type { MountStatus, TransferSnapshot, VolumeStats } from '../core/types.js';

let runtime: CloudHdRuntime | null = null;
let tray: Tray | null = null;
let overlay: BrowserWindow | null = null;
let overlayHideTimer: NodeJS.Timeout | null = null;
let overlayClosedByUser = false;
let lastActiveSignature = '';
let quitting = false;
let trayRefreshTimer: NodeJS.Timeout | null = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (runtime) void openPanel();
  });
  app
    .whenReady()
    .then(main)
    .catch((error) => {
      dialog.showErrorBox('CloudHD', errorMessage(error));
      app.quit();
    });
}

async function main(): Promise<void> {
  app.setAppUserModelId('io.cloudhd.app');
  // Keeping a listener here stops Electron from quitting when the progress window closes.
  app.on('window-all-closed', () => undefined);

  try {
    runtime = await startServices();
  } catch (error) {
    dialog.showErrorBox(
      'CloudHD não iniciou',
      `${errorMessage(error)}\n\nVerifique se outra instância já está usando a porta ou veja o diagnóstico na documentação.`,
    );
    app.quit();
    return;
  }

  const trayImage = loadTrayImage();
  tray = new Tray(trayImage);
  tray.on('click', () => void openPanel());
  refreshTray();

  runtime.events.on('mount.updated', (status: MountStatus) => {
    updateTooltip(status);
    scheduleTrayRefresh();
  });
  runtime.events.on('accounts.updated', () => scheduleTrayRefresh());
  runtime.events.on('volume.updated', () => scheduleTrayRefresh());
  runtime.events.on('transfer.updated', (transfer: TransferSnapshot) => handleTransfer(transfer));

  runtime.logger.info('Bandeja do CloudHD pronta', { panel: runtime.panelUrl });

  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void (async () => {
      if (overlayHideTimer) clearTimeout(overlayHideTimer);
      overlay?.destroy();
      overlay = null;
      tray?.destroy();
      tray = null;
      await runtime?.stop().catch(() => undefined);
      runtime = null;
      app.quit();
    })();
  });
}

function loadTrayImage() {
  const root = app.isPackaged ? process.resourcesPath : app.getAppPath();
  const candidates = [
    path.join(root, 'icons', 'tray.png'),
    path.join(root, 'assets', 'icons', 'tray.png'),
    path.join(root, 'icons', 'icon-32.png'),
    path.join(root, 'assets', 'icons', 'icon-32.png'),
  ];
  const file = candidates.find((candidate) => existsSync(candidate));
  if (!file) return nativeImage.createEmpty();
  const image = nativeImage.createFromBuffer(readFileSync(file));
  return image.resize({ width: 16, height: 16 });
}

async function openPanel(hash = ''): Promise<void> {
  if (!runtime) return;
  await shell.openExternal(`${runtime.panelUrl}/${hash}`);
}

function refreshTray(): void {
  if (!runtime || !tray) return;
  const status = runtime.mount.current();
  const stats = runtime.volume.stats();
  updateTooltip(status, stats);

  const mounted = status.state === 'mounted';
  const terminating = status.state === 'starting';
  const items: MenuItemConstructorOptions[] = [
    { label: 'Abrir painel', click: () => void openPanel() },
    { label: 'Adicionar conta Google', click: () => void openPanel('#accounts') },
    { label: 'Progresso', click: () => showOverlay(true) },
    { type: 'separator' },
    {
      label: mounted ? 'Desmontar CloudHD' : terminating ? 'Montando…' : 'Montar CloudHD',
      enabled: !terminating,
      click: () => {
        if (!runtime) return;
        void (mounted ? runtime.mount.stop() : runtime.mount.start()).catch((error) =>
          dialog.showErrorBox('CloudHD', errorMessage(error)),
        );
      },
    },
    {
      label: `${formatGiB(stats.freeBytes)} livres · ${stats.accounts} conta(s)`,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: 'Iniciar com o sistema',
      type: 'checkbox',
      checked: autostartEnabled(),
      click: (item) => setAutostart(item.checked),
    },
    { label: 'Abrir diagnóstico', click: () => void openPanel('#settings') },
    { type: 'separator' },
    { label: 'Sair', click: () => app.quit() },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function updateTooltip(status: MountStatus, stats?: VolumeStats): void {
  if (!tray) return;
  const volume = stats ?? runtime?.volume.stats();
  const free = volume ? formatGiB(volume.freeBytes) : '';
  if (status.state === 'mounted') {
    tray.setToolTip(`CloudHD — ${free} livres — montado em ${status.target ?? ''}`);
  } else if (status.state === 'error') {
    tray.setToolTip(`CloudHD — ${free} livres — montagem com erro`);
  } else {
    tray.setToolTip(`CloudHD — ${free} livres — desmontado`);
  }
}

function scheduleTrayRefresh(): void {
  if (trayRefreshTimer) return;
  trayRefreshTimer = setTimeout(() => {
    trayRefreshTimer = null;
    refreshTray();
  }, 400);
}

function handleTransfer(transfer: TransferSnapshot): void {
  if (!runtime) return;
  const active = runtime.transfers.active();
  const signature = active
    .map((item) => item.id)
    .sort()
    .join(',');
  if (active.length > 0) {
    if (signature !== lastActiveSignature) {
      lastActiveSignature = signature;
      overlayClosedByUser = false;
    }
    if (!overlayClosedByUser) showOverlay(false);
    if (overlayHideTimer) clearTimeout(overlayHideTimer);
    overlayHideTimer = null;
  } else if (transfer.status === 'completed' || transfer.status === 'failed') {
    lastActiveSignature = '';
    if (overlayHideTimer) clearTimeout(overlayHideTimer);
    overlayHideTimer = setTimeout(() => {
      hideOverlay();
      overlayHideTimer = null;
    }, 4200);
  }
}

function showOverlay(force: boolean): void {
  if (!runtime) return;
  if (force) overlayClosedByUser = false;
  if (!overlay || overlay.isDestroyed()) {
    overlay = new BrowserWindow({
      width: 430,
      height: 196,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      title: 'CloudHD',
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    overlay.setAlwaysOnTop(true, 'floating');
    overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    overlay.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    overlay.on('closed', () => {
      overlay = null;
      overlayClosedByUser = true;
    });
    const display = screen.getPrimaryDisplay();
    const { x, y, width, height } = display.workArea;
    overlay.setPosition(x + width - 430 - 16, y + height - 196 - 16);
    void overlay.loadURL(`${runtime.panelUrl}/overlay`);
    overlay.once('ready-to-show', () => overlay?.showInactive());
  } else if (!overlay.isVisible()) {
    overlay.showInactive();
  }
}

function hideOverlay(): void {
  if (overlay && !overlay.isDestroyed()) overlay.hide();
}

function formatGiB(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return `${gib >= 100 ? Math.round(gib) : gib.toFixed(1)} GiB`;
}

function autostartEnabled(): boolean {
  if (process.platform === 'linux') {
    return existsSync(path.join(homedir(), '.config', 'autostart', 'cloudhd.desktop'));
  }
  return app.getLoginItemSettings().openAtLogin;
}

function setAutostart(enabled: boolean): void {
  if (process.platform === 'linux') {
    const dir = path.join(homedir(), '.config', 'autostart');
    const file = path.join(dir, 'cloudhd.desktop');
    try {
      if (enabled) {
        mkdirSync(dir, { recursive: true });
        const executable = process.env.APPIMAGE ?? process.execPath;
        const icon = app.isPackaged
          ? path.join(process.resourcesPath, 'icons', 'icon.png')
          : path.join(app.getAppPath(), 'assets', 'icons', 'icon.png');
        writeFileSync(
          file,
          `[Desktop Entry]\nType=Application\nName=CloudHD\nComment=Disco virtual fragmentado\nExec="${executable}" --hidden\nIcon=${icon}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`,
          { mode: 0o644 },
        );
      } else if (existsSync(file)) {
        unlinkSync(file);
      }
    } catch (error) {
      dialog.showErrorBox(
        'CloudHD',
        `Não foi possível alterar a inicialização automática: ${errorMessage(error)}`,
      );
    }
    refreshTray();
    return;
  }
  app.setLoginItemSettings({ openAtLogin: enabled });
  refreshTray();
}
