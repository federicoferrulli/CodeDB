'use strict';

import { $, emit, esc, toast, notifica, scaricaFile, marcaDatiSporchi, refreshLucideIcons } from './utils.js';
import { socket } from './socket.js';
import { state } from './state.js';
import { tabs, primaDellaChiusura } from './tabs.js';
import { refreshDbTree } from './dbtree.js';
import { chiediConferma } from './conferma.js';
import { conteggiCopiaMongo } from './riepilogo-piano.js';
import {
  formatBytes,
  formatRows,
  formatEta,
  formatSpeed,
  statusLabel,
  transferPercent,
  sortTransfers,
  aggregateHeader,
  hasActiveForTab,
} from './transfers-state.js';

const transfers = new Map();
const expandedDetails = new Set();
const notifiedTerminal = new Set();
let collapsed = false;
let initialized = false;

function trayEl() { return $('#transfers-tray'); }

function currentList() {
  return sortTransfers([...transfers.values()]);
}

export function getTransfersList() {
  return currentList();
}

export function openTransfersTray({ expand = true } = {}) {
  const el = trayEl();
  if (!el) return;
  if (expand) collapsed = false;
  el.classList.remove('hidden');
  renderTray();
}

export function closeTransfersTray() {
  const el = trayEl();
  if (!el) return;
  el.classList.add('hidden');
}

export async function downloadTransferArtifact(id) {
  try {
    const res = await emit('transfers:download-ticket', { id });
    if (!res?.url) return false;
    return await scaricaFile(res.url, res.filename || 'export.dat');
  } catch (err) {
    notifica(`Download non riuscito: ${err.message}`, { tipo: 'errore', titolo: 'Trasferimenti' });
    return false;
  }
}

function handleTerminalTransition(job) {
  const key = `${job.id}:${job.status}`;
  if (notifiedTerminal.has(key)) return;
  notifiedTerminal.add(key);

  const el = trayEl();
  const trayVisibileEspanso = Boolean(el && !el.classList.contains('hidden') && !collapsed);

  if (job.status === 'completato') {
    if (job.kind === 'export-collection' || job.kind === 'export-database') {
      if (!trayVisibileEspanso) {
        notifica(`${job.label} completato.`, {
          tipo: 'successo',
          titolo: 'Trasferimenti',
          actionLabel: 'Scarica',
          onAction: () => { downloadTransferArtifact(job.id); },
        });
      }
    } else {
      if (!trayVisibileEspanso) toast(`${job.label} completato.`);
      const tab = tabs.list.find((t) => t.id === job.tabId);
      if (tab && job.db) {
        if (job.coll) {
          if (tabs.activeId === tab.id && state.db === job.db && state.coll === job.coll) {
            import('./grid.js').then(({ runQuery }) => runQuery({ auto: true })).catch(() => {});
          } else {
            marcaDatiSporchi({ tab }, job.db, job.coll);
          }
        }
        tab.state.schemaDirty = true;
        if (tabs.activeId === tab.id) refreshDbTree();
      }
    }
  } else if (job.status === 'fallito') {
    if (!trayVisibileEspanso) {
      notifica(`${job.label}: ${job.error || 'errore durante il trasferimento.'}`, {
        tipo: 'errore',
        titolo: 'Trasferimenti',
        actionLabel: 'Apri trasferimenti',
        onAction: () => openTransfersTray({ expand: true }),
      });
    }
  } else if (job.status === 'annullato') {
    if (!trayVisibileEspanso) toast(`${job.label} annullato.`);
  }
}

export function upsertTransfer(job, { showTray = false } = {}) {
  if (!job || !job.id) return;
  const prev = transfers.get(job.id);
  transfers.set(job.id, job);
  if (prev && prev.status !== job.status && ['completato', 'fallito', 'annullato'].includes(job.status)) {
    handleTerminalTransition(job);
  }
  if (showTray) {
    collapsed = false;
    trayEl()?.classList.remove('hidden');
  } else if (transfers.size > 0 && trayEl()?.classList.contains('hidden') && job.status === 'in_corso') {
    trayEl()?.classList.remove('hidden');
  }
  renderTray();
}

export async function syncTransfers() {
  try {
    const res = await emit('transfers:list', {});
    const list = Array.isArray(res?.transfers) ? res.transfers : [];
    transfers.clear();
    for (const job of list) {
      transfers.set(job.id, job);
      if (['completato', 'fallito', 'annullato'].includes(job.status)) {
        notifiedTerminal.add(`${job.id}:${job.status}`);
      }
    }
    if (list.length > 0) {
      trayEl()?.classList.remove('hidden');
    }
    renderTray();
  } catch {
    /* socket non pronto o non autenticato */
  }
}

function renderSummaryHtml(job) {
  const parts = [];
  if (job.snapshotSpezzato) {
    parts.push('<p class="transfer-warning">⚠ Snapshot spezzato dalla pausa: i dati potrebbero riflettere scritture intermedie.</p>');
  }
  for (const w of job.warnings || []) {
    if (job.snapshotSpezzato && /snapshot spezzato/i.test(w)) continue;
    parts.push(`<p class="transfer-warning">${esc(w)}</p>`);
  }
  if (job.error) {
    parts.push(`<p class="transfer-error">${esc(job.error)}</p>`);
  }
  if (job.kind === 'copy-mongo' && job.summary) {
    const righe = conteggiCopiaMongo(job.summary).map(({ campo, etichetta, valore }) =>
      `<div><dt>${esc(etichetta)}</dt><dd data-conteggio="${esc(campo)}">${esc(valore)}</dd></div>`);
    if (righe.length) parts.push(`<dl class="transfer-kv">${righe.join('')}</dl>`);
  } else if (job.summary) {
    const s = job.summary;
    const kv = [];
    if (s.inseriti != null || s.inserted != null) kv.push(['Inseriti', formatRows(s.inseriti ?? s.inserted)]);
    if (s.failed != null && s.failed > 0) kv.push(['Con errori', formatRows(s.failed)]);
    if (s.remaining != null && s.remaining > 0) kv.push(['Non inviati', formatRows(s.remaining)]);
    if (s.tabelle != null) kv.push(['Tabelle/Collection', formatRows(s.tabelle)]);
    if (s.viste != null) kv.push(['Viste', formatRows(s.viste)]);
    if (s.righe != null) kv.push(['Righe/Documenti', formatRows(s.righe)]);
    if (kv.length) {
      parts.push(`<dl class="transfer-kv">${kv.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`);
    }
    if (Array.isArray(s.errors) && s.errors.length) {
      parts.push(`<ul class="transfer-errors-list">${s.errors.slice(0, 5).map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`);
    }
    if (job.kind === 'import-database' && (s.recovery || s.staging?.retained) && job.importOperationId) {
      parts.push(`<button type="button" class="ghost btn-sm transfer-cleanup-btn" data-action="cleanup-import" data-id="${esc(job.id)}" data-op-id="${esc(job.importOperationId)}" data-tab-id="${esc(job.tabId || '')}">Elimina risorse di recupero…</button>`);
    }
  }
  return parts.join('') || '<p class="hint">Nessun dettaglio aggiuntivo.</p>';
}

function renderRow(job) {
  const pct = transferPercent(job);
  const indeterminate = job.status === 'in_corso' && pct == null;
  const speed = formatSpeed(job);
  const eta = job.status === 'in_corso' ? formatEta(job.etaSec) : '';
  const iconName = job.kind === 'copy-mongo'
    ? 'arrow-left-right'
    : (job.kind.startsWith('export') ? 'download' : 'upload');

  const metaBits = [job.connection, job.db, job.coll].filter(Boolean).map(esc).join(' · ');
  const progressBits = [];
  if (job.totalRows != null) {
    progressBits.push(`${formatRows(job.rows)} / ${formatRows(job.totalRows)}`);
  } else if (job.rows > 0) {
    progressBits.push(`${formatRows(job.rows)} righe`);
  }
  if (job.bytes > 0) progressBits.push(formatBytes(job.bytes));
  if (speed) progressBits.push(speed);
  if (eta) progressBits.push(eta);
  if (job.currentObject && job.status === 'in_corso') progressBits.push(esc(job.currentObject));

  const isExpanded = expandedDetails.has(job.id);
  const showPause = job.status === 'in_corso' || job.status === 'in_coda';
  const showResume = job.status === 'in_pausa';
  const showCancel = showPause || showResume;
  const showRetry = job.status === 'fallito';
  const showDownload = job.status === 'completato' && Boolean(job.artifact?.id);
  const showRemove = ['completato', 'fallito', 'annullato'].includes(job.status);

  return `
    <article class="transfer-row status-${esc(job.status)}" data-transfer-id="${esc(job.id)}">
      <div class="transfer-row-main">
        <span class="transfer-icon" aria-hidden="true"><i data-lucide="${iconName}"></i></span>
        <div class="transfer-info">
          <div class="transfer-title-line">
            <strong class="transfer-label">${esc(job.label)}</strong>
            <span class="transfer-badge status-${esc(job.status)}">${esc(statusLabel(job))}</span>
          </div>
          <div class="transfer-meta">${metaBits}</div>
          <div class="transfer-progress-track ${indeterminate ? 'indeterminate' : ''}" role="progressbar"
            aria-valuemin="0" aria-valuemax="100" ${pct != null ? `aria-valuenow="${pct}"` : ''}>
            <div class="transfer-progress-bar" style="width:${pct != null ? pct : (indeterminate ? 35 : 0)}%"></div>
          </div>
          ${progressBits.length ? `<div class="transfer-stats">${progressBits.join(' · ')}</div>` : ''}
        </div>
        <div class="transfer-actions">
          ${showDownload ? `<button type="button" class="primary btn-sm" data-action="download" data-id="${esc(job.id)}" title="Scarica file">Scarica</button>` : ''}
          ${showPause ? `<button type="button" class="ghost btn-icon-sm" data-action="pause" data-id="${esc(job.id)}" ${job.pausable === false ? 'disabled title="Pausa non disponibile durante la promozione finale"' : 'title="Metti in pausa"'} aria-label="Metti in pausa"><i data-lucide="pause"></i></button>` : ''}
          ${showResume ? `<button type="button" class="ghost btn-icon-sm" data-action="resume" data-id="${esc(job.id)}" title="Riprendi" aria-label="Riprendi"><i data-lucide="play"></i></button>` : ''}
          ${showRetry ? `<button type="button" class="ghost btn-icon-sm" data-action="retry" data-id="${esc(job.id)}" title="Riprova" aria-label="Riprova"><i data-lucide="rotate-cw"></i></button>` : ''}
          ${showCancel ? `<button type="button" class="ghost btn-icon-sm" data-action="cancel" data-id="${esc(job.id)}" title="Annulla" aria-label="Annulla"><i data-lucide="x"></i></button>` : ''}
          <button type="button" class="ghost btn-icon-sm" data-action="details" data-id="${esc(job.id)}" aria-expanded="${isExpanded}" title="Dettagli e resoconto" aria-label="Dettagli"><i data-lucide="${isExpanded ? 'chevron-up' : 'chevron-down'}"></i></button>
          ${showRemove ? `<button type="button" class="ghost btn-icon-sm" data-action="remove" data-id="${esc(job.id)}" title="Rimuovi dalla lista" aria-label="Rimuovi"><i data-lucide="trash-2"></i></button>` : ''}
        </div>
      </div>
      ${isExpanded ? `<div class="transfer-details">${renderSummaryHtml(job)}</div>` : ''}
    </article>
  `;
}

export function renderTray() {
  const el = trayEl();
  if (!el) return;
  const list = currentList();
  const agg = aggregateHeader(list);

  if (!agg.hasAny) {
    el.classList.add('hidden');
    return;
  }

  el.classList.toggle('collapsed', collapsed);
  const titleEl = $('#transfers-tray-title');
  if (titleEl) titleEl.textContent = agg.title;

  const pauseAllBtn = $('#transfers-pause-all');
  const resumeAllBtn = $('#transfers-resume-all');
  const clearBtn = $('#transfers-clear-completed');
  const toggleBtn = $('#transfers-toggle-collapse');
  const closeBtn = $('#transfers-close-tray');

  const showGlobalPauseResume = collapsed || list.length > 1;
  if (pauseAllBtn) pauseAllBtn.classList.toggle('hidden', !(agg.canPauseAll && showGlobalPauseResume));
  if (resumeAllBtn) resumeAllBtn.classList.toggle('hidden', !(agg.canResumeAll && showGlobalPauseResume));
  if (clearBtn) clearBtn.classList.toggle('hidden', !agg.canClearCompleted);
  if (closeBtn) closeBtn.disabled = agg.hasActive;
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', String(!collapsed));
    toggleBtn.title = collapsed ? 'Espandi trasferimenti' : 'Riduci trasferimenti';
    const icon = toggleBtn.querySelector('i');
    if (icon) icon.setAttribute('data-lucide', collapsed ? 'chevron-up' : 'chevron-down');
  }

  const globalBar = $('#transfers-global-progress');
  if (globalBar) {
    const showGlobalBar = collapsed && agg.hasActive;
    globalBar.classList.toggle('hidden', !showGlobalBar);
    const fill = globalBar.querySelector('.transfers-global-fill');
    if (fill) fill.style.width = `${agg.globalPercent != null ? agg.globalPercent : 35}%`;
    globalBar.classList.toggle('indeterminate', showGlobalBar && agg.globalPercent == null);
  }

  const body = $('#transfers-tray-list');
  if (body) {
    body.innerHTML = list.map(renderRow).join('');
  }
  refreshLucideIcons(el);
}

async function handleRowAction(action, id, btn) {
  const job = transfers.get(id);
  if (!job) return;
  try {
    if (action === 'pause') {
      await emit('transfers:pause', { id });
    } else if (action === 'resume') {
      await emit('transfers:resume', { id });
    } else if (action === 'retry') {
      await emit('transfers:retry', { id });
    } else if (action === 'download') {
      await downloadTransferArtifact(id);
    } else if (action === 'remove') {
      await emit('transfers:remove', { id });
      transfers.delete(id);
      expandedDetails.delete(id);
      renderTray();
    } else if (action === 'details') {
      if (expandedDetails.has(id)) expandedDetails.delete(id);
      else expandedDetails.add(id);
      renderTray();
    } else if (action === 'cancel') {
      if (job.confirmCancelNeeded) {
        const ok = await chiediConferma(
          'I batch già confermati nella destinazione resteranno applicati. Vuoi interrompere i batch rimanenti?',
        );
        if (!ok) return;
      }
      await emit('transfers:cancel', { id });
    } else if (action === 'cleanup-import') {
      const opId = btn?.dataset?.opId;
      const tabId = btn?.dataset?.tabId || state.tabId;
      if (!opId) return;
      await emit('database:import:cleanup', { operationId: opId, tabId });
      toast('Risorse di recupero eliminate.');
      if (job.summary) {
        delete job.summary.recovery;
        if (job.summary.staging) job.summary.staging.retained = false;
      }
      renderTray();
    }
  } catch (err) {
    notifica(err.message || 'Operazione non riuscita.', { tipo: 'errore', titolo: 'Trasferimenti' });
  }
}

function onTransferUpdate(evento) {
  if (!evento || !evento.job) return;
  if (evento.type === 'removed') {
    transfers.delete(evento.job.id);
    expandedDetails.delete(evento.job.id);
    renderTray();
    return;
  }
  upsertTransfer(evento.job);
}

function onSocketConnect() {
  syncTransfers();
}

export function bindTransfersSocket() {
  socket.off?.('transfers:update', onTransferUpdate);
  socket.off?.('connect', onSocketConnect);
  socket.on('transfers:update', onTransferUpdate);
  socket.on('connect', onSocketConnect);
}

export function initTransfers() {
  if (initialized) return;
  initialized = true;

  const el = trayEl();
  if (!el) return;

  $('#transfers-toggle-collapse')?.addEventListener('click', () => {
    collapsed = !collapsed;
    renderTray();
  });

  $('#transfers-close-tray')?.addEventListener('click', () => {
    const agg = aggregateHeader(currentList());
    if (agg.hasActive) return;
    closeTransfersTray();
  });

  $('#transfers-pause-all')?.addEventListener('click', () => {
    emit('transfers:pause-all', {}).catch((err) => notifica(err.message, { tipo: 'errore', titolo: 'Trasferimenti' }));
  });

  $('#transfers-resume-all')?.addEventListener('click', () => {
    emit('transfers:resume-all', {}).catch((err) => notifica(err.message, { tipo: 'errore', titolo: 'Trasferimenti' }));
  });

  $('#transfers-clear-completed')?.addEventListener('click', async () => {
    try {
      await emit('transfers:clear-completed', {});
      for (const [id, job] of transfers.entries()) {
        if (['completato', 'fallito', 'annullato'].includes(job.status)) {
          transfers.delete(id);
          expandedDetails.delete(id);
        }
      }
      renderTray();
    } catch (err) {
      notifica(err.message, { tipo: 'errore', titolo: 'Trasferimenti' });
    }
  });

  $('#transfers-tray-list')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;
    if (action && id) handleRowAction(action, id, btn);
  });

  bindTransfersSocket();

  primaDellaChiusura(async (tabId) => {
    if (!hasActiveForTab(currentList(), tabId)) return true;
    return await chiediConferma(
      'C’è almeno un trasferimento attivo o in pausa associato a questa connessione. Se chiudi il tab, i trasferimenti già in corso continueranno sul server fino al termine. Chiudere comunque?',
    );
  });

  if (socket.connected) syncTransfers();
}
