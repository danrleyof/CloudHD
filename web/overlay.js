const body = document.getElementById('overlay-body');
const queue = document.getElementById('overlay-queue');
const close = document.getElementById('overlay-close');
const transfers = new Map();

close.addEventListener('click', () => window.close());

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function phaseLabel(phase) {
  const labels = {
    preparing: 'preparando',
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

function icon(direction) {
  const down = direction === 'download';
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${
    down ? 'M12 5v14m-6-6 6 6 6-6' : 'M12 19V5m-6 6 6-6 6 6'
  }"/></svg>`;
}

function render() {
  const items = [...transfers.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 3);
  if (items.length === 0) {
    body.innerHTML = '<div class="overlay-empty">Nada em trânsito. O CloudHD está pronto.</div>';
    queue.textContent = '';
    return;
  }
  body.innerHTML = items
    .map((transfer) => {
      const pct =
        transfer.total > 0
          ? Math.min(100, (transfer.bytes / transfer.total) * 100)
          : transfer.status === 'completed'
            ? 100
            : 0;
      const down = transfer.direction === 'download';
      const line =
        transfer.status === 'failed'
          ? (transfer.error ?? 'falhou')
          : transfer.status === 'completed'
            ? 'concluído'
            : `${phaseLabel(transfer.phase)} · ${formatBytes(transfer.speedBps)}/s`;
      return `
      <div class="overlay-item">
        <div class="overlay-line">
          <div class="overlay-title ${down ? 'down' : ''}">
            ${icon(transfer.direction)}
            <strong>${escapeHtml(transfer.name)}</strong>
          </div>
          <span class="overlay-pct">${Math.round(pct)}%</span>
        </div>
        <div class="bar ${down ? 'download' : ''} ${transfer.status === 'failed' ? 'error' : ''}">
          <span style="width:${pct}%"></span>
        </div>
        <div class="overlay-meta">
          <span>${escapeHtml(line)}</span>
          <span>${formatBytes(transfer.bytes)} / ${formatBytes(transfer.total)}</span>
        </div>
      </div>`;
    })
    .join('');
  const active = [...transfers.values()].filter((transfer) => transfer.status === 'active').length;
  queue.textContent = active > items.length ? `+ ${active - items.length} na fila` : '';
}

const source = new EventSource('/api/events');
source.addEventListener('snapshot', (event) => {
  const data = JSON.parse(event.data);
  transfers.clear();
  for (const transfer of data.transfers ?? []) transfers.set(transfer.id, transfer);
  render();
  for (const transfer of data.transfers ?? []) {
    if (transfer.status === 'completed') {
      setTimeout(() => {
        transfers.delete(transfer.id);
        render();
      }, 3500);
    }
  }
});
source.addEventListener('transfer', (event) => {
  const transfer = JSON.parse(event.data);
  transfers.set(transfer.id, transfer);
  render();
  if (transfer.status !== 'active') {
    setTimeout(() => {
      transfers.delete(transfer.id);
      render();
    }, 4000);
  }
});
source.onerror = () => {
  body.innerHTML = '<div class="overlay-empty">Painel do CloudHD indisponível.</div>';
};
