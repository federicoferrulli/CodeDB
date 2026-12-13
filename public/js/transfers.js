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
const lastDetailsHtml = new WeakMap();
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
    parts.push('<p class="transfer-warning"><i data-lucide="alert-triangle" aria-hidden="true"></i> Snapshot spezzato dalla pausa: i dati potrebbero riflettere scritture intermedie.</p>');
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

/**
 * Aggiorna un'icona Lucide su un contenitore (bottone o badge): dopo la prima
 * esecuzione `lucide.createIcons()` sostituisce `<i>` con `<svg>`, quindi
 * modificare `querySelector('i')` non ha più effetto. Rigenera il segnaposto
 * solo quando il nome dell'icona cambia davvero, preservando il resto del DOM.
 */
function impostaIconaLucide(container, iconName) {
  if (!container) return;
  if (container.dataset.lucideIcon === iconName && container.querySelector('svg, i')) return;
  container.dataset.lucideIcon = iconName;
  container.innerHTML = `<i data-lucide="${esc(iconName)}" aria-hidden="true"></i>`;
  refreshLucideIcons(container);
}

function impostaBottoneAzione(container, action, id, {
  visibile,
  className,
  testo,
  icona,
  title,
  ariaLabel,
  disabled = false,
  ariaExpanded = null,
}) {
  let btn = container.querySelector(`button[data-action="${action}"]`);
  if (!visibile) {
    if (btn) btn.remove();
    return null;
  }
  if (!btn) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.action = action;
    btn.dataset.id = id;
    container.appendChild(btn);
  } else if (btn.dataset.id !== id) {
    btn.dataset.id = id;
  }
  if (btn.className !== className) btn.className = className;
  if (btn.disabled !== Boolean(disabled)) btn.disabled = Boolean(disabled);
  if (title != null && btn.title !== title) btn.title = title;
  if (ariaLabel != null) {
    if (btn.getAttribute('aria-label') !== ariaLabel) btn.setAttribute('aria-label', ariaLabel);
  } else if (btn.hasAttribute('aria-label')) {
    btn.removeAttribute('aria-label');
  }
  if (ariaExpanded !== null) {
    const val = String(Boolean(ariaExpanded));
    if (btn.getAttribute('aria-expanded') !== val) btn.setAttribute('aria-expanded', val);
  }
  if (icona) {
    impostaIconaLucide(btn, icona);
  } else if (testo != null && btn.textContent !== testo) {
    btn.textContent = testo;
  }
  return btn;
}

function creaRigaTrasferimento(job) {
  const article = document.createElement('article');
  article.className = `transfer-row status-${job.status}`;
  article.dataset.transferId = job.id;
  article.dataset.status = job.status;

  const main = document.createElement('div');
  main.className = 'transfer-row-main';

  const iconWrap = document.createElement('span');
  iconWrap.className = 'transfer-icon';
  iconWrap.setAttribute('aria-hidden', 'true');

  const info = document.createElement('div');
  info.className = 'transfer-info';

  const titleLine = document.createElement('div');
  titleLine.className = 'transfer-title-line';

  const label = document.createElement('strong');
  label.className = 'transfer-label';

  const badge = document.createElement('span');
  badge.className = `transfer-badge status-${job.status}`;

  titleLine.appendChild(label);
  titleLine.appendChild(badge);

  const meta = document.createElement('div');
  meta.className = 'transfer-meta';

  const track = document.createElement('div');
  track.className = 'transfer-progress-track';
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');

  const bar = document.createElement('div');
  bar.className = 'transfer-progress-bar';
  track.appendChild(bar);

  const stats = document.createElement('div');
  stats.className = 'transfer-stats hidden';

  info.appendChild(titleLine);
  info.appendChild(meta);
  info.appendChild(track);
  info.appendChild(stats);

  const actions = document.createElement('div');
  actions.className = 'transfer-actions';

  main.appendChild(iconWrap);
  main.appendChild(info);
  main.appendChild(actions);

  const details = document.createElement('div');
  details.className = 'transfer-details hidden';

  article.appendChild(main);
  article.appendChild(details);
  return article;
}

function aggiornaRigaTrasferimento(row, job) {
  const pct = transferPercent(job);
  const indeterminate = job.status === 'in_corso' && pct == null;
  const speed = formatSpeed(job);
  const eta = job.status === 'in_corso' ? formatEta(job.etaSec) : '';
  const iconName = job.kind === 'copy-mongo'
    ? 'arrow-left-right'
    : (job.kind.startsWith('export') ? 'download' : 'upload');

  if (row.dataset.status !== job.status) {
    row.className = `transfer-row status-${job.status}`;
    row.dataset.status = job.status;
  }

  const iconWrap = row.querySelector('.transfer-icon');
  impostaIconaLucide(iconWrap, iconName);

  const labelEl = row.querySelector('.transfer-label');
  const labelText = job.label || 'Trasferimento';
  if (labelEl && labelEl.textContent !== labelText) labelEl.textContent = labelText;

  const badgeEl = row.querySelector('.transfer-badge');
  const badgeText = statusLabel(job);
  const badgeClass = `transfer-badge status-${job.status}`;
  if (badgeEl) {
    if (badgeEl.className !== badgeClass) badgeEl.className = badgeClass;
    if (badgeEl.textContent !== badgeText) badgeEl.textContent = badgeText;
  }

  const metaEl = row.querySelector('.transfer-meta');
  const metaText = [job.connection, job.db, job.coll].filter(Boolean).join(' · ');
  if (metaEl && metaEl.textContent !== metaText) metaEl.textContent = metaText;

  const track = row.querySelector('.transfer-progress-track');
  const bar = row.querySelector('.transfer-progress-bar');
  if (track) {
    track.classList.toggle('indeterminate', indeterminate);
    const progressLabel = `Avanzamento ${labelText}`;
    if (track.getAttribute('aria-label') !== progressLabel) {
      track.setAttribute('aria-label', progressLabel);
    }
    if (pct != null) {
      const val = String(pct);
      if (track.getAttribute('aria-valuenow') !== val) track.setAttribute('aria-valuenow', val);
    } else if (track.hasAttribute('aria-valuenow')) {
      track.removeAttribute('aria-valuenow');
    }
  }
  if (bar) {
    const width = `${pct != null ? pct : (indeterminate ? 35 : 0)}%`;
    if (bar.style.width !== width) bar.style.width = width;
  }

  const progressBits = [];
  if (job.totalRows != null) {
    progressBits.push(`${formatRows(job.rows)} / ${formatRows(job.totalRows)}`);
  } else if (job.rows > 0) {
    progressBits.push(`${formatRows(job.rows)} righe`);
  }
  if (job.bytes > 0) progressBits.push(formatBytes(job.bytes));
  if (speed) progressBits.push(speed);
  if (eta) progressBits.push(eta);
  if (job.currentObject && job.status === 'in_corso') progressBits.push(job.currentObject);

  const statsEl = row.querySelector('.transfer-stats');
  if (statsEl) {
    const statsText = progressBits.join(' · ');
    statsEl.classList.toggle('hidden', !progressBits.length);
    if (statsEl.textContent !== statsText) statsEl.textContent = statsText;
  }

  const isExpanded = expandedDetails.has(job.id);
  const showPause = job.status === 'in_corso' || job.status === 'in_coda';
  const showResume = job.status === 'in_pausa';
  const showCancel = showPause || showResume;
  const showRetry = job.status === 'fallito';
  const showDownload = job.status === 'completato' && Boolean(job.artifact?.id);
  const showRemove = ['completato', 'fallito', 'annullato'].includes(job.status);

  const actions = row.querySelector('.transfer-actions');
  if (actions) {
    const ordinati = [
      impostaBottoneAzione(actions, 'download', job.id, {
        visibile: showDownload,
        className: 'primary btn-sm',
        testo: 'Scarica',
        title: 'Scarica file',
      }),
      impostaBottoneAzione(actions, 'pause', job.id, {
        visibile: showPause,
        className: 'ghost btn-icon-sm',
        icona: 'pause',
        disabled: job.pausable === false,
        title: job.pausable === false ? 'Pausa non disponibile durante la promozione finale' : 'Metti in pausa',
        ariaLabel: 'Metti in pausa',
      }),
      impostaBottoneAzione(actions, 'resume', job.id, {
        visibile: showResume,
        className: 'ghost btn-icon-sm',
        icona: 'play',
        title: 'Riprendi',
        ariaLabel: 'Riprendi',
      }),
      impostaBottoneAzione(actions, 'retry', job.id, {
        visibile: showRetry,
        className: 'ghost btn-icon-sm',
        icona: 'rotate-cw',
        title: 'Riprova',
        ariaLabel: 'Riprova',
      }),
      impostaBottoneAzione(actions, 'cancel', job.id, {
        visibile: showCancel,
        className: 'ghost btn-icon-sm',
        icona: 'x',
        title: 'Annulla',
        ariaLabel: 'Annulla',
      }),
      impostaBottoneAzione(actions, 'details', job.id, {
        visibile: true,
        className: 'ghost btn-icon-sm',
        icona: isExpanded ? 'chevron-up' : 'chevron-down',
        title: 'Dettagli e resoconto',
        ariaLabel: 'Dettagli',
        ariaExpanded: isExpanded,
      }),
      impostaBottoneAzione(actions, 'remove', job.id, {
        visibile: showRemove,
        className: 'ghost btn-icon-sm',
        icona: 'trash-2',
        title: 'Rimuovi dalla lista',
        ariaLabel: 'Rimuovi',
      }),
    ].filter(Boolean);

    ordinati.forEach((btn, idx) => {
      if (actions.children[idx] !== btn) {
        actions.insertBefore(btn, actions.children[idx] || null);
      }
    });
  }

  const detailsEl = row.querySelector('.transfer-details');
  if (detailsEl) {
    detailsEl.classList.toggle('hidden', !isExpanded);
    if (isExpanded) {
      const html = renderSummaryHtml(job);
      if (lastDetailsHtml.get(detailsEl) !== html) {
        detailsEl.innerHTML = html;
        lastDetailsHtml.set(detailsEl, html);
        refreshLucideIcons(detailsEl);
      }
    }
  }
}

export function renderTray() {
  const el = trayEl();
  if (!el) return;
  const list = currentList();
  const agg = aggregateHeader(list);

  if (!agg.hasAny) {
    el.classList.add('hidden');
    const body = $('#transfers-tray-list');
    if (body) body.innerHTML = '';
    return;
  }

  el.classList.toggle('collapsed', collapsed);
  const titleEl = $('#transfers-tray-title');
  if (titleEl && titleEl.textContent !== agg.title) titleEl.textContent = agg.title;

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
    const labelToggle = collapsed ? 'Espandi trasferimenti' : 'Riduci trasferimenti';
    toggleBtn.setAttribute('aria-expanded', String(!collapsed));
    toggleBtn.title = labelToggle;
    toggleBtn.setAttribute('aria-label', labelToggle);
    impostaIconaLucide(toggleBtn, collapsed ? 'chevron-up' : 'chevron-down');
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
    const esistenti = new Map();
    for (const child of [...body.children]) {
      if (child.dataset && child.dataset.transferId) {
        esistenti.set(child.dataset.transferId, child);
      } else {
        child.remove();
      }
    }
    const attiviIds = new Set(list.map((j) => j.id));
    for (const [id, nodo] of esistenti.entries()) {
      if (!attiviIds.has(id)) nodo.remove();
    }
    list.forEach((job, idx) => {
      let row = esistenti.get(job.id);
      if (!row) {
        row = creaRigaTrasferimento(job);
      }
      aggiornaRigaTrasferimento(row, job);
      if (body.children[idx] !== row) {
        body.insertBefore(row, body.children[idx] || null);
      }
    });
  }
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
