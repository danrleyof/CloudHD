const MiB = 1024 * 1024;

const state = {
  status: null,
  files: [],
  transfers: new Map(),
  app: null,
  settings: null,
  doctor: null,
  view: 'overview',
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatBytes(bytes, decimals = 1) {
  const value = Number(bytes) || 0;
  if (value <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const scaled = value / 1024 ** index;
  return `${scaled.toFixed(index === 0 ? 0 : decimals)} ${units[index]}`;
}

function formatSpeed(bytes) {
  return `${formatBytes(bytes)}/s`;
}

function formatEta(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function formatDate(timestamp) {
  if (!timestamp) return '—';
  return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' }).format(
    new Date(timestamp),
  );
}

function phaseLabel(phase) {
  const labels = {
    queued: 'na fila',
    preparing: 'preparando',
    hashing: 'calculando hash',
    planning: 'planejando',
    receiving: 'recebendo',
    uploading: 'enviando pedaços',
    downloading: 'baixando pedaços',
    verifying: 'verificando',
    merging: 'montando arquivo',
    finalizing: 'finalizando',
    completed: 'concluído',
    failed: 'falhou',
  };
  return labels[phase] ?? phase;
}

function icon(name) {
  const paths = {
    up: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
    down: '<path d="M12 5v14m-6-6 6 6 6-6"/>',
    file: '<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v5h5"/>',
    download: '<path d="M12 3v12m-5-5 5 5 5-5M5 21h14"/>',
    verify: '<path d="m4 12 5 5L20 6"/>',
    trash: '<path d="M3 6h18M8 6V3h8v3m-9 0 1 15h8l1-15"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
  };
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] ?? ''}</svg>`;
}

async function api(path, options = {}) {
  const method = options.method ?? 'GET';
  const response = await fetch(path, {
    method,
    headers: {
      ...(method === 'GET' || method === 'HEAD' ? {} : { 'X-CloudHD': '1' }),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

let toastTimer = null;
function toast(message, kind = 'ok') {
  const node = $('#toast');
  node.textContent = message;
  node.className = `toast show ${kind === 'ok' ? '' : kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.className = 'toast';
  }, 5200);
}

function setBusy(button, busy, label) {
  if (!button) return;
  button.disabled = busy;
  if (busy) {
    button.dataset.label = button.textContent;
    if (label) button.textContent = label;
  } else if (button.dataset.label) {
    button.textContent = button.dataset.label;
    delete button.dataset.label;
  }
}

function switchView(view) {
  const valid = ['overview', 'accounts', 'files', 'transfers', 'settings'];
  if (!valid.includes(view)) view = 'overview';
  state.view = view;
  for (const button of $$('.nav-item')) {
    button.classList.toggle('is-active', button.dataset.view === view);
  }
  for (const section of $$('.view')) {
    section.hidden = section.id !== `view-${view}`;
  }
  history.replaceState(null, '', view === 'overview' ? '/' : `/#${view}`);
  if (view === 'files') void loadFiles();
  if (view === 'accounts') void loadAppConfig();
  if (view === 'settings') void loadSettings();
}

function renderShell() {
  const status = state.status;
  if (!status) return;
  const volume = status.volume;
  const capacity = volume.capacityBytes;
  const used = volume.usedBytes;
  const usedPct = capacity > 0 ? Math.min(100, (used / capacity) * 100) : 0;

  $('#version-label').textContent = `v${status.version}`;
  $('#free-number').textContent = formatBytes(volume.freeBytes);
  $('#capacity-line').textContent =
    `de ${formatBytes(capacity)} somados · ${volume.accounts} conta(s)`;
  $('#storage-badge').textContent = status.demo
    ? 'modo demonstração'
    : `${volume.accounts} conta(s)`;
  $('#storage-bar').style.width = `${usedPct}%`;
  $('#used-label').textContent = formatBytes(used);
  $('#free-label').textContent = formatBytes(volume.freeBytes);
  $('#storage-hint').textContent =
    volume.accounts === 0
      ? 'Conecte a primeira conta do Google Drive para o volume ganhar capacidade.'
      : capacity > 0
        ? `${volume.files} arquivo(s) e ${volume.folders} pasta(s) neste CloudHD. A cota considera o espaço real livre de cada conta.`
        : 'As cotas ainda não foram lidas. Use “Atualizar cotas” na aba Contas.';

  const mount = status.mount;
  const pill = $('#mount-pill-text');
  const dot = $('#mount-dot');
  dot.className = 'dot';
  if (mount.state === 'mounted') {
    dot.classList.add('ok');
    pill.textContent = `montado${mount.driveLetter ? ` ${mount.driveLetter}` : ''}`;
  } else if (mount.state === 'starting') {
    dot.classList.add('warn');
    pill.textContent = 'montando…';
  } else if (mount.state === 'error') {
    dot.classList.add('error');
    pill.textContent = 'montagem com erro';
  } else {
    pill.textContent = 'desmontado';
  }

  const mountState = $('#mount-state');
  const title = $('#mount-title');
  const detail = $('#mount-detail');
  const toggle = $('#mount-toggle');
  const restart = $('#mount-restart');
  const install = $('#install-rclone');

  mountState.className = 'state-pill';
  if (mount.state === 'mounted') {
    mountState.textContent = 'montado';
    mountState.classList.add('ok');
    title.textContent = mount.target ?? 'CloudHD';
    detail.textContent = mount.message ?? 'Disponível como disco no sistema.';
    toggle.textContent = 'Desmontar';
    restart.hidden = false;
    install.hidden = true;
  } else if (mount.state === 'starting') {
    mountState.textContent = 'montando';
    mountState.classList.add('warn');
    title.textContent = mount.target ?? 'CloudHD';
    detail.textContent = mount.message ?? 'Aguarde a montagem.';
    toggle.textContent = 'Montando…';
    toggle.disabled = true;
    restart.hidden = true;
  } else if (mount.state === 'error') {
    mountState.textContent = 'erro';
    mountState.classList.add('error');
    title.textContent = 'Montagem indisponível';
    detail.textContent = mount.message ?? 'Veja o diagnóstico.';
    toggle.textContent = 'Tentar montar';
    restart.hidden = true;
    install.hidden = !/rclone|WinFsp|FUSE|fusermount/i.test(mount.message ?? '');
  } else {
    mountState.textContent = 'parado';
    title.textContent = 'CloudHD';
    detail.textContent = 'O disco não está montado neste momento.';
    toggle.textContent = 'Montar';
    restart.hidden = true;
    install.hidden = true;
  }
  if (mount.state !== 'starting') toggle.disabled = false;
  if (mount.rcloneVersion && mount.state !== 'mounted') {
    detail.textContent += ` · rclone ${mount.rcloneVersion.replace(/^rclone\s*/i, '')}`;
  }

  renderTransfers();
  renderAccounts();
}

function renderAccounts() {
  const status = state.status;
  const grid = $('#accounts-grid');
  if (!status) return;
  const accounts = status.accounts ?? [];
  if (accounts.length === 0) {
    grid.innerHTML = `
      <article class="panel" style="grid-column:1/-1">
        <div class="panel-head"><h2>Nenhuma conta conectada</h2><span class="state-pill warn">vazio</span></div>
        <p class="muted">O CloudHD monta um disco vazio de 0 B. Adicione contas do Google Drive para somar capacidade real.</p>
        <div class="row-actions" style="margin-top:16px">
          <button class="btn primary" data-action="add-account">Adicionar conta Google</button>
          <button class="btn ghost" data-go="settings">Configurar app OAuth</button>
        </div>
      </article>`;
  } else {
    grid.innerHTML = accounts
      .map((account) => {
        const pct = Math.min(100, account.usedPercent || 0);
        const stateClass =
          account.status === 'ready' ? 'ok' : account.status === 'error' ? 'error' : 'warn';
        return `
        <article class="account-card">
          <div class="account-head">
            <div>
              <div class="account-email">${escapeHtml(account.email)}</div>
              <div class="account-provider">${account.provider === 'local' ? 'conta local (demo)' : 'google drive'}</div>
            </div>
            <span class="state-pill ${stateClass}">${escapeHtml(account.status)}</span>
          </div>
          <div class="account-quota">
            <span>${formatBytes(account.quotaUsedBytes)} usados</span>
            <span>${formatBytes(account.freeBytes)} livres</span>
          </div>
          <div class="bar"><span style="width:${pct}%"></span></div>
          <div class="account-foot">
            <span class="mono">${pct.toFixed(1)}% de ${formatBytes(account.quotaLimitBytes)}</span>
            <button class="link" data-account-remove="${escapeHtml(account.id)}">Remover</button>
          </div>
        </article>`;
      })
      .join('');
  }

  const warning = $('#app-warning');
  if (state.app && !state.app.configured) {
    warning.hidden = false;
  } else {
    warning.hidden = true;
  }
}

function transferCard(transfer) {
  const pct =
    transfer.total > 0
      ? Math.min(100, (transfer.bytes / transfer.total) * 100)
      : transfer.status === 'completed'
        ? 100
        : 0;
  const isDown = transfer.direction === 'download';
  const stateClass =
    transfer.status === 'failed' ? 'error' : transfer.status === 'completed' ? 'ok' : 'warn';
  const meta =
    transfer.status === 'failed'
      ? escapeHtml(transfer.error ?? 'falhou')
      : `${phaseLabel(transfer.phase)} · ${isDown ? 'download' : 'upload'}`;
  return `
    <div class="transfer-card">
      <div class="transfer-head">
        <div class="transfer-name">
          <span class="dir-icon ${isDown ? 'down' : ''}">${icon(isDown ? 'down' : 'up')}</span>
          <div style="min-width:0">
            <strong>${escapeHtml(transfer.name)}</strong>
            <div class="transfer-meta"><span class="phase">${meta}</span></div>
          </div>
        </div>
        <span class="state-pill ${stateClass}">${Math.round(pct)}%</span>
      </div>
      <div class="bar ${isDown ? 'download' : ''} ${transfer.status === 'failed' ? 'error' : ''}">
        <span style="width:${pct}%"></span>
      </div>
      <div class="transfer-stats">
        <span>${formatBytes(transfer.bytes)} / ${formatBytes(transfer.total)}</span>
        <span>${transfer.status === 'active' ? `${formatSpeed(transfer.speedBps)} · ${formatEta(transfer.etaSeconds)}` : transfer.status}</span>
      </div>
    </div>`;
}

function sortedTransfers() {
  return [...state.transfers.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

function renderTransfers() {
  const all = sortedTransfers();
  const overview = $('#overview-transfers');
  if (overview) {
    const active = all.filter((transfer) => transfer.status === 'active').slice(0, 3);
    const recent = active.length > 0 ? active : all.slice(0, 2);
    overview.innerHTML =
      recent.length > 0
        ? recent.map(transferCard).join('')
        : '<p class="empty">Nada em trânsito agora. Arraste um arquivo para o disco.</p>';
  }
  const list = $('#transfers-list');
  if (list) {
    list.innerHTML =
      all.length > 0
        ? all.map(transferCard).join('')
        : '<p class="empty">Nenhuma transferência nesta sessão.</p>';
  }
}

function renderFiles() {
  const body = $('#files-body');
  if (!body) return;
  if (state.files.length === 0) {
    body.innerHTML =
      '<tr><td colspan="6" class="empty-cell">Nenhum arquivo ainda. Arraste algo para o CloudHD montado.</td></tr>';
    return;
  }
  body.innerHTML = state.files
    .map(
      (file) => `
      <tr>
        <td>
          <div class="file-name">
            ${icon('file')}
            <div>
              <span>${escapeHtml(file.name)}</span>
              <span class="path">${escapeHtml(file.path)}</span>
            </div>
          </div>
        </td>
        <td class="mono">${formatBytes(file.sizeBytes)}</td>
        <td class="mono">${file.chunks} · ${file.accounts} conta(s)</td>
        <td class="mono">${escapeHtml(file.status)}</td>
        <td class="mono">${formatDate(file.mtime)}</td>
        <td>
          <div class="row-actions">
            <button class="icon-btn" title="Baixar para Downloads" data-file-download="${escapeHtml(file.objectId)}">${icon('download')}</button>
            <button class="icon-btn" title="Verificar integridade" data-file-verify="${escapeHtml(file.objectId)}">${icon('verify')}</button>
            <button class="icon-btn" title="Apagar" data-entry-delete="${escapeHtml(file.id)}">${icon('trash')}</button>
          </div>
        </td>
      </tr>`,
    )
    .join('');
}

function renderDoctor() {
  const targets = [$('#doctor-list'), $('#doctor-list-2')];
  for (const target of targets) {
    if (!target) continue;
    const report = state.doctor;
    if (!report) {
      target.innerHTML = '<p class="empty">Clique em “rodar” para checar pré-requisitos.</p>';
      continue;
    }
    target.innerHTML = report.items
      .map(
        (item) => `
        <div class="doctor-item ${item.level}">
          <span class="mark"></span>
          <div>
            <strong>${escapeHtml(item.label)}</strong>
            <small>${escapeHtml(item.detail)}${item.hint ? ` — ${escapeHtml(item.hint)}` : ''}</small>
          </div>
          <span class="state-pill ${item.level === 'ok' ? 'ok' : item.level === 'warn' ? 'warn' : 'error'}">${item.level}</span>
        </div>`,
      )
      .join('');
  }
}

function renderAppConfig() {
  const app = state.app;
  if (!app) return;
  const statePill = $('#app-state');
  statePill.className = 'state-pill';
  statePill.textContent = app.configured ? 'configurado' : 'pendente';
  if (app.configured) statePill.classList.add('ok');
  else statePill.classList.add('warn');

  const form = $('#app-form');
  if (form && !form.dataset.loaded) {
    const redirect = $('#redirect-uri');
    if (redirect && !redirect.value)
      redirect.value = `${location.origin}/api/oauth/callback/google`;
    if (app.clientId) form.elements.clientId.value = app.clientId;
    if (app.redirectUri) form.elements.redirectUri.value = app.redirectUri;
    form.dataset.loaded = '1';
  }
  renderAccounts();
}

function renderSettings() {
  const settings = state.settings;
  if (!settings) return;
  const form = $('#settings-form');
  form.elements.chunkMiB.value = Math.round(settings.chunkSizeBytes / MiB);
  form.elements.marginMiB.value = Math.round(settings.safetyMarginBytes / MiB);
  form.elements.concurrency.value = settings.downloadConcurrency;
  const mount = $('#mount-form');
  mount.elements.autoMount.checked = Boolean(settings.mount.autoMount);
  mount.elements.driveLetter.value =
    settings.mount.driveLetter === 'auto' ? '' : settings.mount.driveLetter;
  mount.elements.mountPoint.value = settings.mount.mountPoint;
  mount.elements.vfsCacheMode.value = settings.mount.vfsCacheMode;
}

async function refreshStatus() {
  state.status = await api('/api/status');
  for (const transfer of state.status.transfers ?? []) {
    state.transfers.set(transfer.id, transfer);
  }
  renderShell();
}

async function loadFiles() {
  try {
    const data = await api('/api/files');
    state.files = data.files ?? [];
    renderFiles();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function loadAppConfig() {
  try {
    const data = await api('/api/google-app');
    state.app = data.app;
    renderAppConfig();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function loadSettings() {
  try {
    state.settings = await api('/api/settings');
    renderSettings();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function loadDoctor() {
  try {
    state.doctor = await api('/api/doctor');
    renderDoctor();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function loadAll() {
  try {
    await Promise.all([refreshStatus(), loadAppConfig(), loadFiles()]);
    if (state.view === 'settings') await loadSettings();
  } catch (error) {
    toast(error.message, 'error');
  }
}

function connectEvents() {
  const source = new EventSource('/api/events');
  const live = $('#live');
  const text = $('#live-text');
  source.onopen = () => {
    live.className = 'live online';
    text.textContent = 'ao vivo';
  };
  source.onerror = () => {
    live.className = 'live offline';
    text.textContent = 'reconectando';
  };
  source.addEventListener('snapshot', (event) => {
    const data = JSON.parse(event.data);
    state.status = data;
    state.transfers.clear();
    for (const transfer of data.transfers ?? []) state.transfers.set(transfer.id, transfer);
    renderShell();
  });
  source.addEventListener('transfer', (event) => {
    const transfer = JSON.parse(event.data);
    state.transfers.set(transfer.id, transfer);
    renderTransfers();
    if (transfer.status === 'completed') {
      void refreshStatus();
      if (state.view === 'files') void loadFiles();
    }
  });
  source.addEventListener('accounts', () => {
    void refreshStatus();
    void loadAppConfig();
  });
  source.addEventListener('volume', () => void refreshStatus());
  source.addEventListener('mount', (event) => {
    if (state.status) state.status.mount = JSON.parse(event.data);
    renderShell();
  });
  source.addEventListener('object', () => {
    if (state.view === 'files') void loadFiles();
  });
}

function installRclone(button) {
  setBusy(button, true, 'Instalando…');
  api('/api/setup/rclone', { method: 'POST' })
    .then((result) => {
      toast(`rclone instalado: ${result.version ?? result.binary}`);
      return refreshStatus();
    })
    .catch((error) => toast(error.message, 'error'))
    .finally(() => setBusy(button, false));
}

function mountAction(action) {
  const button = $('#mount-toggle');
  setBusy(button, true);
  api(`/api/mount/${action}`, { method: 'POST' })
    .then((result) => {
      if (state.status) state.status.mount = result.mount;
      renderShell();
      toast(`Montagem: ${result.mount.state}`);
    })
    .catch((error) => toast(error.message, 'error'))
    .finally(() => setBusy(button, false));
}

function addAccount() {
  if (!state.app?.configured) {
    toast('Configure o app OAuth do Google primeiro.', 'warn');
    $('#app-setup')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  api('/api/oauth/google/start')
    .then(({ url }) => {
      const popup = window.open(url, 'cloudhd-oauth', 'width=520,height=720');
      if (!popup) toast('O navegador bloqueou a janela. Permita pop-ups para este painel.', 'warn');
    })
    .catch((error) => toast(error.message, 'error'));
}

function handleOAuthResult(ok, message) {
  if (ok) {
    toast(message || 'Conta adicionada ao CloudHD.');
    void loadAll();
  } else {
    toast(message || 'Falha no OAuth.', 'error');
  }
}

function wireEvents() {
  for (const button of $$('.nav-item')) {
    button.addEventListener('click', () => switchView(button.dataset.view));
  }

  $('#refresh-all').addEventListener('click', async () => {
    await loadAll();
    toast('Estado atualizado.');
  });
  $('#refresh-accounts').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    setBusy(button, true, 'Atualizando…');
    try {
      const result = await api('/api/accounts/refresh', { method: 'POST' });
      await refreshStatus();
      toast(`Cotas atualizadas: ${result.updated} ok, ${result.failed} falha(s).`);
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      setBusy(button, false);
    }
  });
  $('#refresh-files').addEventListener('click', () => void loadFiles());
  $('#add-account').addEventListener('click', addAccount);
  $('#focus-app').addEventListener('click', () => {
    $('#app-setup')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('#app-form')?.elements.clientId?.focus();
  });
  $('#install-rclone').addEventListener('click', (event) => installRclone(event.currentTarget));
  $('#install-rclone-2').addEventListener('click', (event) => installRclone(event.currentTarget));

  $('#mount-toggle').addEventListener('click', () => {
    const mounted = state.status?.mount.state === 'mounted';
    mountAction(mounted ? 'stop' : 'start');
  });
  $('#mount-restart').addEventListener('click', () => mountAction('restart'));

  $('#app-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector('button[type=submit]');
    setBusy(button, true, 'Salvando…');
    try {
      const body = {
        clientId: form.elements.clientId.value.trim(),
        redirectUri: form.elements.redirectUri.value.trim(),
        ...(form.elements.clientSecret.value
          ? { clientSecret: form.elements.clientSecret.value.trim() }
          : {}),
      };
      state.app = (await api('/api/google-app', { method: 'PUT', body })).app;
      form.elements.clientSecret.value = '';
      form.dataset.loaded = '';
      renderAppConfig();
      toast('App OAuth salvo.');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      setBusy(button, false);
    }
  });

  $('#accounts-grid').addEventListener('click', async (event) => {
    const add = event.target.closest('[data-action="add-account"]');
    if (add) return addAccount();
    const remove = event.target.closest('[data-account-remove]');
    if (!remove) return;
    const id = remove.dataset.accountRemove;
    if (!confirm('Remover esta conta? Pedaços associados impedem a remoção.')) return;
    try {
      await api(`/api/accounts/${id}`, { method: 'DELETE' });
      toast('Conta removida.');
      await refreshStatus();
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  $('#files-body').addEventListener('click', async (event) => {
    const download = event.target.closest('[data-file-download]');
    if (download) {
      const id = download.dataset.fileDownload;
      toast('Reconstruindo arquivo em ~/Downloads…');
      try {
        const result = await api(`/api/objects/${id}/download`, { method: 'POST', body: {} });
        toast(`Arquivo reconstruído: ${result.destination}`);
      } catch (error) {
        toast(error.message, 'error');
      }
      return;
    }
    const verify = event.target.closest('[data-file-verify]');
    if (verify) {
      try {
        const result = await api(`/api/objects/${verify.dataset.fileVerify}/verify`, {
          method: 'POST',
        });
        toast(
          result.ok
            ? 'Todos os pedaços estão íntegros.'
            : `Pedaços ausentes: ${result.missing.join(', ')}`,
          result.ok ? 'ok' : 'error',
        );
      } catch (error) {
        toast(error.message, 'error');
      }
      return;
    }
    const remove = event.target.closest('[data-entry-delete]');
    if (remove) {
      if (!confirm('Apagar este arquivo do CloudHD e dos fragmentos remotos?')) return;
      try {
        await api(`/api/entries/${remove.dataset.entryDelete}`, { method: 'DELETE' });
        toast('Arquivo apagado.');
        await Promise.all([refreshStatus(), loadFiles()]);
      } catch (error) {
        toast(error.message, 'error');
      }
    }
  });

  $('#run-doctor').addEventListener('click', () => void loadDoctor());
  $('#run-doctor-2').addEventListener('click', () => void loadDoctor());

  $('#save-settings').addEventListener('click', async () => {
    const button = $('#save-settings');
    setBusy(button, true, 'Salvando…');
    try {
      const fragments = $('#settings-form');
      const mount = $('#mount-form');
      const body = {
        chunkSizeBytes: Math.round(Number(fragments.elements.chunkMiB.value) * MiB),
        safetyMarginBytes: Math.round(Number(fragments.elements.marginMiB.value) * MiB),
        downloadConcurrency: Number(fragments.elements.concurrency.value),
        mount: {
          autoMount: mount.elements.autoMount.checked,
          driveLetter: mount.elements.driveLetter.value.trim() || 'auto',
          mountPoint: mount.elements.mountPoint.value.trim(),
          vfsCacheMode: mount.elements.vfsCacheMode.value,
        },
      };
      state.settings = await api('/api/settings', { method: 'PATCH', body });
      $('#settings-saved').textContent = 'salvo agora';
      setTimeout(() => {
        $('#settings-saved').textContent = '';
      }, 2500);
      toast('Ajustes salvos. Remonte o disco para aplicar mudanças de montagem.');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      setBusy(button, false);
    }
  });

  document.addEventListener('click', (event) => {
    const go = event.target.closest('[data-go]');
    if (go) switchView(go.dataset.go);
  });

  window.addEventListener('message', (event) => {
    if (event.origin !== location.origin) return;
    if (event.data?.type !== 'cloudhd-oauth') return;
    handleOAuthResult(Boolean(event.data.ok), event.data.message);
  });
}

async function boot() {
  wireEvents();
  const hash = location.hash.replace('#', '');
  switchView(hash || 'overview');
  await loadAll();
  connectEvents();
  void loadDoctor();

  const params = new URLSearchParams(location.search);
  if (params.get('oauth') === 'ok') {
    handleOAuthResult(true, `Conta adicionada: ${params.get('email') ?? ''}`);
  } else if (params.get('oauth') === 'error') {
    handleOAuthResult(false, params.get('message') ?? 'Falha ao adicionar conta.');
  }
  if (params.has('oauth')) history.replaceState(null, '', location.pathname);
}

boot().catch((error) => toast(error.message, 'error'));
