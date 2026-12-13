import { $, emit as emitSocket, esc, refreshLucideIcons, scaricaFile, toast, notifica } from './utils.js';
import { socket } from './socket.js';
import { chiediConferma } from './conferma.js';
import { closeDrawers } from './responsive.js';
import { collegaSwipeTab } from './mobile-gestures.js';
import { mountArcControls, renderDataEmpty, removeDialog } from '../arc/ui.js';
import { mountThemeSection, unmountThemeSection } from './theme.js';
import { mountScorciatoieSection } from './scorciatoie-ui.js';
import {
  isHapticAvailable, isHapticEnabled, setHapticEnabled,
  isAnimationsEnabled, setAnimationsEnabled,
} from './feedback.js';

let panel;
let activeTab = 'preferenze';
let generation = 0;
let opener = null;
let installAdmin = false;
let serverState = null; // { values, saved, overrides, secretStatus, pendingRestartKeys, revision, schema, isDesktop }
let draftValues = {};
let draftSecrets = {};
let draftClearSecrets = new Set();
let searchQuery = '';
let dirty = false;
let busy = false;
let unmountScorciatoie = null;
let systemHost = null;

const visible = () => !!panel && !panel.hidden;
const emit = (event, payload) => emitSocket(event, payload, {
  bindTab: false, reconnect: false, timeoutMs: 20000, rejectOnDisconnect: true,
});
const q = selector => panel?.querySelector(selector);

function paint(node = panel) {
  if (!node) return;
  mountArcControls(node);
  refreshLucideIcons(node);
}

function showError(err) {
  const box = q('#appset-message');
  if (!box) return;
  box.textContent = err?.message || String(err);
  box.hidden = false;
}

function clearError() {
  const box = q('#appset-message');
  if (!box) return;
  box.hidden = true;
  box.textContent = '';
}

function formatDisplayValue(field, rawValue) {
  if (!field.unit) return rawValue;
  const num = Number(rawValue);
  if (!Number.isFinite(num)) return 0;
  const converted = num / field.unit.factor;
  return Number.isInteger(converted) ? converted : Number(converted.toFixed(3));
}

function parseInputValue(field, rawInput) {
  if (field.type === 'boolean') return Boolean(rawInput);
  if (field.type === 'integer') {
    const num = Number(rawInput);
    if (!Number.isFinite(num)) return NaN;
    return field.unit ? Math.round(num * field.unit.factor) : Math.round(num);
  }
  return String(rawInput ?? '');
}

function unitBounds(field) {
  if (!field.unit) return { min: field.min, max: field.max, step: '1' };
  const min = Math.ceil(field.min / field.unit.factor);
  const max = Math.floor(field.max / field.unit.factor);
  return { min, max, step: '1' };
}

function fieldByKey(key) {
  return serverState?.schema?.fields?.find(f => f.key === key) || null;
}

function isFieldModifiedFromSaved(field) {
  if (!serverState) return false;
  if (field.type === 'secret_boot') return false;
  if (field.type === 'secret_runtime') {
    return Boolean(draftSecrets[field.key]) || draftClearSecrets.has(field.key);
  }
  return draftValues[field.key] !== serverState.values[field.key];
}

function isFieldDifferentFromDefault(field) {
  if (!serverState) return false;
  if (field.type === 'secret_boot' || field.type === 'secret_runtime') return false;
  if (serverState.overrides?.[field.key]) return false;
  return draftValues[field.key] !== field.default;
}

function tabDirty(tabId) {
  if (!serverState || tabId === 'preferenze') return false;
  return serverState.schema.fields.some(f => f.tab === tabId && isFieldModifiedFromSaved(f));
}

function computeDirtyCount() {
  if (!serverState) return 0;
  return serverState.schema.fields.filter(isFieldModifiedFromSaved).length;
}

function updateDirtyBar() {
  if (!panel || !serverState) return;
  const count = computeDirtyCount();
  dirty = count > 0;
  const footer = q('.appset-footer');
  if (footer) footer.dataset.dirty = String(dirty);
  const statusEl = q('#appset-dirty');
  if (statusEl) {
    statusEl.textContent = dirty
      ? (count === 1 ? '1 modifica non salvata' : `${count} modifiche non salvate`)
      : 'Impostazioni salvate';
  }
  const saveBtn = q('#appset-save');
  const discardBtn = q('#appset-discard');
  if (saveBtn) saveBtn.disabled = !dirty || busy;
  if (discardBtn) discardBtn.disabled = !dirty || busy;
  const resetSecBtn = q('#appset-reset-section');
  if (resetSecBtn) {
    const hasDefaultsToReset = !searchQuery && serverState.schema.fields
      .some(f => f.tab === activeTab && isFieldDifferentFromDefault(f));
    resetSecBtn.hidden = Boolean(searchQuery);
    resetSecBtn.disabled = !hasDefaultsToReset || busy;
  }
  panel.querySelectorAll('.appset-tabs button[data-tab]').forEach(btn => {
    const dot = btn.querySelector('.appset-tab-dot');
    if (dot) dot.hidden = !tabDirty(btn.dataset.tab);
  });
}

function renderTabs() {
  const nav = q('.appset-tabs');
  if (!nav) return;
  const tabs = [{ id: 'preferenze', label: 'Preferenze', icon: 'palette' }];
  if (installAdmin && serverState?.schema?.tabs) {
    tabs.push(...serverState.schema.tabs);
  }
  if (!tabs.some(t => t.id === activeTab)) activeTab = 'preferenze';
  nav.innerHTML = tabs.map(t => {
    const selected = t.id === activeTab;
    return `<button type="button" id="appset-tab-${esc(t.id)}" role="tab" aria-selected="${selected}" tabindex="${selected ? 0 : -1}" data-tab="${esc(t.id)}"><i data-lucide="${esc(t.icon)}" aria-hidden="true"></i><span>${esc(t.label)}</span><span class="appset-tab-dot" aria-hidden="true" hidden></span></button>`;
  }).join('');
  const exportBtn = q('#appset-export-env');
  if (exportBtn) exportBtn.hidden = !installAdmin;
  paint(nav);
}

function unmountPreferences() {
  unmountThemeSection();
  if (unmountScorciatoie) {
    unmountScorciatoie();
    unmountScorciatoie = null;
  }
}

function renderPreferences() {
  const host = q('#appset-preferences-body');
  if (!host) return;
  const hapticAvail = isHapticAvailable();
  host.innerHTML = `
    <div class="appset-prefs-stack">
      <section class="appset-prefs-card" aria-labelledby="appset-pref-tema-title">
        <h2 id="appset-pref-tema-title"><i data-lucide="palette" aria-hidden="true"></i> Tema e colori</h2>
        <p class="appset-muted">Scegli un tema predefinito o crea una palette personalizzata con anteprima dal vivo sul workspace.</p>
        <div id="appset-theme-host" class="appset-theme-host"></div>
      </section>
      <section class="appset-prefs-card" aria-labelledby="appset-pref-motion-title">
        <h2 id="appset-pref-motion-title"><i data-lucide="sparkles" aria-hidden="true"></i> Animazioni</h2>
        <div class="appset-row">
          <div class="appset-row-info">
            <label for="appset-animations-toggle">Animazioni dell’interfaccia</label>
            <p>Disattiva transizioni, cambio tema animato ed effetti di movimento.</p>
          </div>
          <div class="appset-control-wrap">
            <input type="checkbox" id="appset-animations-toggle" ${isAnimationsEnabled() ? 'checked' : ''} />
          </div>
        </div>
      </section>
      ${hapticAvail ? `
      <section class="appset-prefs-card" aria-labelledby="appset-pref-haptic-title">
        <h2 id="appset-pref-haptic-title"><i data-lucide="vibrate" aria-hidden="true"></i> Feedback aptico (Android)</h2>
        <div class="appset-row">
          <div class="appset-row-info">
            <label for="appset-haptic-toggle">Vibrazione tattile su pulsanti e selezioni</label>
            <p>Quando attivo, segue le preferenze di sistema Android durante le interazioni principali.</p>
          </div>
          <div class="appset-control-wrap">
            <input type="checkbox" id="appset-haptic-toggle" ${isHapticEnabled() ? 'checked' : ''} />
          </div>
        </div>
      </section>` : ''}
      <section class="appset-prefs-card" aria-labelledby="appset-pref-keys-title">
        <h2 id="appset-pref-keys-title"><i data-lucide="keyboard" aria-hidden="true"></i> Scorciatoie da tastiera</h2>
        <div id="appset-scorciatoie-host" class="appset-scorciatoie-host"></div>
      </section>
    </div>`;
  paint(host);
  mountThemeSection(q('#appset-theme-host'));
  if (unmountScorciatoie) unmountScorciatoie();
  unmountScorciatoie = mountScorciatoieSection(q('#appset-scorciatoie-host'));
  const animCheckbox = q('#appset-animations-toggle');
  if (animCheckbox) {
    animCheckbox.addEventListener('change', () => setAnimationsEnabled(animCheckbox.checked));
  }
  const hapticCheckbox = q('#appset-haptic-toggle');
  if (hapticCheckbox) {
    hapticCheckbox.addEventListener('change', () => setHapticEnabled(hapticCheckbox.checked));
  }
}

function renderFieldControl(field) {
  const override = serverState.overrides?.[field.key];
  const disabled = Boolean(override);
  const inputId = `appset-field-${field.key}`;
  const hintId = `appset-hint-${field.key}`;

  if (field.type === 'secret_boot') {
    const status = serverState.secretStatus?.[field.key] || 'unset';
    const label = status === 'env' ? 'Configurato via ambiente' : 'Non configurato';
    return `<div class="appset-control-wrap">
      <span class="appset-secret-status" data-status="${esc(status)}">${esc(label)}</span>
    </div>`;
  }

  if (field.type === 'secret_runtime') {
    const status = serverState.secretStatus?.[field.key] || 'unset';
    const markedClear = draftClearSecrets.has(field.key);
    const pendingVal = draftSecrets[field.key] || '';
    const statusLabel = override ? `Imposto da ${override}`
      : markedClear ? 'Verrà rimosso al salvataggio'
        : pendingVal ? 'Nuovo valore pronto'
          : status === 'saved' ? 'Impostato (cifrato nel Vault)'
            : status === 'locked' ? 'Salvato (Vault bloccato)'
              : 'Non impostato';
    const statusAttr = markedClear ? 'unset' : (pendingVal ? 'saved' : status);
    return `<div class="appset-control-wrap">
      <div class="appset-secret-box">
        <span class="appset-secret-status" data-status="${esc(statusAttr)}">${esc(statusLabel)}</span>
        <div class="appset-secret-actions">
          <input id="${inputId}" data-secret-key="${esc(field.key)}" type="password" class="appset-text-input"
            autocomplete="new-password" spellcheck="false"
            placeholder="${disabled ? 'Gestito da ambiente' : 'Inserisci per impostare o sostituire'}"
            value="${esc(pendingVal)}" aria-describedby="${hintId}" ${disabled ? 'disabled' : ''} />
          ${(!disabled && (status === 'saved' || status === 'locked' || pendingVal) && !markedClear)
            ? `<button type="button" class="ghost appset-reset-field" data-appset-action="clear-secret" data-key="${esc(field.key)}">Rimuovi</button>`
            : ''}
        </div>
      </div>
    </div>`;
  }

  const val = draftValues[field.key];
  const resetBtn = isFieldDifferentFromDefault(field)
    ? `<button type="button" class="ghost appset-reset-field" data-appset-action="reset-field" data-key="${esc(field.key)}" title="Ripristina valore predefinito">Ripristina</button>`
    : '';

  if (field.type === 'boolean') {
    return `<div class="appset-control-wrap">
      ${resetBtn}
      <input id="${inputId}" data-field-key="${esc(field.key)}" type="checkbox" ${val ? 'checked' : ''} aria-describedby="${hintId}" ${disabled ? 'disabled' : ''} />
    </div>`;
  }

  if (field.type === 'enum') {
    const options = (field.enumValues || []).map(opt => {
      const lbl = field.enumLabels?.[opt] || opt;
      return `<option value="${esc(opt)}" ${val === opt ? 'selected' : ''}>${esc(lbl)}</option>`;
    }).join('');
    return `<div class="appset-control-wrap">
      ${resetBtn}
      <select id="${inputId}" data-field-key="${esc(field.key)}" aria-describedby="${hintId}" ${disabled ? 'disabled' : ''}>${options}</select>
    </div>`;
  }

  if (field.type === 'integer') {
    const displayVal = formatDisplayValue(field, val);
    const bounds = unitBounds(field);
    const step = Number.isInteger(displayVal) ? bounds.step : 'any';
    return `<div class="appset-control-wrap">
      ${resetBtn}
      <div class="appset-input-unit">
        <input id="${inputId}" data-field-key="${esc(field.key)}" type="number"
          value="${esc(String(displayVal))}" min="${bounds.min}" max="${bounds.max}" step="${step}" required
          aria-describedby="${hintId}" ${disabled ? 'disabled' : ''} />
        <span class="appset-unit-label" aria-hidden="true">${field.unit ? esc(field.unit.label) : ''}</span>
      </div>
    </div>`;
  }

  const inputType = field.type === 'url' ? 'url' : field.type === 'email' ? 'email' : 'text';
  return `<div class="appset-control-wrap">
    ${resetBtn}
    <input id="${inputId}" data-field-key="${esc(field.key)}" type="${inputType}" class="appset-text-input"
      value="${esc(String(val ?? ''))}" placeholder="${esc(field.placeholder || '')}"
      autocomplete="off" spellcheck="false" aria-describedby="${hintId}" ${disabled ? 'disabled' : ''} />
  </div>`;
}

function renderFieldRow(field) {
  const override = serverState.overrides?.[field.key];
  const inputId = `appset-field-${field.key}`;
  const hintId = `appset-hint-${field.key}`;
  return `<div class="appset-row" data-row-key="${esc(field.key)}">
    <div class="appset-row-info">
      <div class="appset-row-head">
        <label for="${inputId}">${esc(field.label)}</label>
        <code class="appset-env-tag">${esc(field.envKey)}</code>
        ${field.restartRequired ? '<span class="appset-restart-badge">Richiede riavvio</span>' : ''}
      </div>
      <p id="${hintId}">${esc(field.hint)}</p>
      ${override ? `<strong class="appset-override">Imposto da ${esc(override)}.</strong>` : ''}
    </div>
    ${renderFieldControl(field)}
  </div>`;
}

function renderSystemPane() {
  if (!systemHost) return;
  if (!installAdmin || !serverState) {
    systemHost.replaceChildren();
    return;
  }

  const pendingCount = (serverState.pendingRestartKeys || []).length;
  const restartPill = pendingCount > 0
    ? `<span class="appset-restart-pill"><i data-lucide="rotate-ccw" aria-hidden="true"></i>Riavvio richiesto per ${pendingCount} ${pendingCount === 1 ? 'impostazione' : 'impostazioni'}</span>`
    : '';

  const query = searchQuery.trim().toLowerCase();
  let matchingFields;
  if (query) {
    matchingFields = serverState.schema.fields.filter(f =>
      f.label.toLowerCase().includes(query)
      || f.hint.toLowerCase().includes(query)
      || f.envKey.toLowerCase().includes(query)
      || f.group.toLowerCase().includes(query));
  } else {
    matchingFields = serverState.schema.fields.filter(f => f.tab === activeTab);
  }

  const groups = new Map();
  for (const field of matchingFields) {
    const tabMeta = serverState.schema.tabs.find(t => t.id === field.tab);
    const groupTitle = query ? `${tabMeta ? tabMeta.label : field.tab} · ${field.group}` : field.group;
    if (!groups.has(groupTitle)) groups.set(groupTitle, []);
    groups.get(groupTitle).push(field);
  }

  const groupsHtml = groups.size
    ? [...groups.entries()].map(([title, fields]) =>
      `<fieldset class="appset-group"><legend>${esc(title)}</legend>${fields.map(renderFieldRow).join('')}</fieldset>`).join('')
    : '<div class="appset-empty-search"></div>';

  const footerHtml = `<div class="appset-footer" data-dirty="${dirty}">
    <div class="appset-footer-status">
      <span id="appset-dirty" role="status">Impostazioni salvate</span>
      ${restartPill}
    </div>
    <div>
      <button type="button" id="appset-reset-section" data-appset-action="reset-section" class="ghost">Ripristina sezione</button>
      <button type="button" id="appset-discard" data-appset-action="discard" disabled>Scarta modifiche</button>
      <button type="submit" id="appset-save" class="primary" disabled>Salva impostazioni</button>
    </div>
  </div>`;

  const searchBarHtml = `<div class="appset-search-bar">
    <div class="appset-search-wrap">
      <i data-lucide="search" aria-hidden="true"></i>
      <input id="app-settings-search" type="search" aria-label="Cerca impostazione o variabile d'ambiente" placeholder="Cerca impostazione o variabile CODEDB_…" value="${esc(searchQuery)}" autocomplete="off" spellcheck="false" />
      <button type="button" class="appset-search-clear" data-appset-action="clear-search" aria-label="Pulisci ricerca" ${searchQuery ? '' : 'hidden'}><i data-lucide="x" aria-hidden="true"></i></button>
    </div>
    ${query ? `<span class="appset-search-count">${matchingFields.length} ${matchingFields.length === 1 ? 'risultato' : 'risultati'}</span>` : ''}
  </div>`;

  systemHost.innerHTML = `${searchBarHtml}<form id="appset-form">${footerHtml}${groupsHtml}</form>`;
  if (!groups.size && query) {
    renderDataEmpty(q('.appset-empty-search'), {
      kind: 'search',
      compact: true,
      title: 'Nessuna impostazione trovata',
      description: 'Prova con un altro termine o con il nome di una variabile d’ambiente.',
      actionLabel: 'Pulisci ricerca',
      onAction: () => { searchQuery = ''; renderSystemPane(); },
    });
  }
  paint(systemHost);
  updateDirtyBar();
}

function showRestartDialog(restartKeys) {
  const existing = document.getElementById('app-settings-restart-dialog');
  if (existing) removeDialog(existing);
  const items = restartKeys.map(k => {
    const f = fieldByKey(k);
    return f ? `<li><strong>${esc(f.label)}</strong> (<code class="appset-env-tag">${esc(f.envKey)}</code>)</li>` : `<li>${esc(k)}</li>`;
  }).join('');

  const overlay = document.createElement('div');
  overlay.id = 'app-settings-restart-dialog';
  overlay.className = 'overlay hidden';
  overlay.innerHTML = `<div class="modal">
    <h2 id="appset-restart-title"><i data-lucide="rotate-ccw" aria-hidden="true"></i> Riavvio richiesto</h2>
    <p>Le impostazioni sono state salvate. Per rendere attive le seguenti modifiche strutturali è necessario riavviare CodeDB:</p>
    <ul class="appset-restart-list">${items}</ul>
    <div class="modal-actions">
      <button type="button" class="primary" id="appset-restart-ok">Ho capito</button>
    </div>
  </div>`;
  document.body.appendChild(overlay);
  paint(overlay);
  overlay.classList.remove('hidden');
  overlay.addEventListener('click', e => { if (e.target === overlay) removeDialog(overlay); });
  overlay.querySelector('#appset-restart-ok').addEventListener('click', () => removeDialog(overlay));
}

async function openExportEnvDialog() {
  clearError();
  let res;
  try {
    res = await emit('app:settings:exportEnv', {});
  } catch (err) {
    showError(err);
    return;
  }
  const existing = document.getElementById('app-settings-env-dialog');
  if (existing) removeDialog(existing);

  const overlay = document.createElement('div');
  overlay.id = 'app-settings-env-dialog';
  overlay.className = 'overlay hidden';
  const hasContent = Boolean(res.content && res.count > 0);
  overlay.innerHTML = `<div class="modal appset-env-modal">
    <h2 id="appset-env-title"><i data-lucide="file-code-2" aria-hidden="true"></i> Esporta configurazione .env</h2>
    <p class="subtitle">${hasContent
      ? `${res.count} ${res.count === 1 ? 'impostazione diversa' : 'impostazioni diverse'} dai valori predefiniti. I segreti sono sostituiti da segnaposto.`
      : 'Tutte le impostazioni corrispondono ai valori predefiniti: non ci sono override da esportare.'}</p>
    ${hasContent ? `<textarea id="appset-env-preview" readonly spellcheck="false" aria-label="Anteprima configurazione .env"></textarea>` : ''}
    <div class="modal-actions">
      <button type="button" class="ghost" id="appset-env-close">Chiudi</button>
      ${hasContent ? '<button type="button" id="appset-env-copy"><i data-lucide="copy" aria-hidden="true"></i> Copia</button><button type="button" class="primary" id="appset-env-download"><i data-lucide="download" aria-hidden="true"></i> Scarica .env</button>' : ''}
    </div>
  </div>`;
  document.body.appendChild(overlay);
  if (hasContent) overlay.querySelector('#appset-env-preview').value = res.content;
  paint(overlay);
  overlay.classList.remove('hidden');
  overlay.addEventListener('click', e => { if (e.target === overlay) removeDialog(overlay); });
  overlay.querySelector('#appset-env-close').addEventListener('click', () => removeDialog(overlay));
  if (hasContent) {
    const copyBtn = overlay.querySelector('#appset-env-copy');
    copyBtn.addEventListener('click', async () => {
      if (!navigator.clipboard?.writeText) {
        notifica('Copia automatica non disponibile: seleziona il testo e copialo.', { tipo: 'errore', titolo: 'Esportazione .env' });
        return;
      }
      await navigator.clipboard.writeText(res.content);
      copyBtn.innerHTML = '<i data-lucide="check" aria-hidden="true"></i> Copiato';
      refreshLucideIcons(copyBtn);
      setTimeout(() => {
        if (!copyBtn.isConnected) return;
        copyBtn.innerHTML = '<i data-lucide="copy" aria-hidden="true"></i> Copia';
        refreshLucideIcons(copyBtn);
      }, 2000);
    });
    overlay.querySelector('#appset-env-download').addEventListener('click', async () => {
      await scaricaFile(new Blob([res.content], { type: 'text/plain;charset=utf-8' }), '.env');
    });
  }
}

async function loadSystemSettings({ preserveDraft = false } = {}) {
  const token = ++generation;
  clearError();
  try {
    const info = await emit('app:info', {});
    if (token !== generation || !visible()) return;
    installAdmin = info.installAdmin !== false;
    if (installAdmin) {
      const res = await emit('app:settings:get', {});
      if (token !== generation || !visible()) return;
      serverState = res;
      if (!preserveDraft) {
        draftValues = { ...res.values };
        draftSecrets = {};
        draftClearSecrets = new Set();
        dirty = false;
      }
    } else {
      serverState = null;
      draftValues = {};
      draftSecrets = {};
      draftClearSecrets = new Set();
      dirty = false;
    }
    renderTabs();
    selectTab(activeTab, { skipRenderPrefIfSame: false });
  } catch (err) {
    if (token === generation && visible()) showError(err);
  }
}

function selectTab(tabId) {
  if (tabId !== 'preferenze' && !installAdmin) tabId = 'preferenze';
  activeTab = tabId;
  clearError();
  panel.querySelectorAll('.appset-tabs [role="tab"]').forEach(btn => {
    const sel = btn.dataset.tab === tabId;
    btn.setAttribute('aria-selected', String(sel));
    btn.tabIndex = sel ? 0 : -1;
  });
  const prefSection = q('#appset-pane-preferenze');
  const sysSection = q('#appset-pane-sistema');
  if (tabId === 'preferenze') {
    prefSection.hidden = false;
    sysSection.hidden = true;
    renderPreferences();
  } else {
    unmountPreferences();
    prefSection.hidden = true;
    sysSection.hidden = false;
    renderSystemPane();
  }
}

async function saveSettings() {
  if (busy || !serverState) return;
  busy = true;
  clearError();
  q('#appset-operation-status').hidden = false;
  updateDirtyBar();
  try {
    const patch = {};
    for (const field of serverState.schema.fields) {
      if (field.type === 'secret_boot' || field.type === 'secret_runtime') continue;
      if (serverState.overrides?.[field.key]) continue;
      if (draftValues[field.key] !== serverState.values[field.key]) {
        patch[field.key] = draftValues[field.key];
      }
    }
    const secretUpdates = {};
    for (const [k, v] of Object.entries(draftSecrets)) {
      if (v) secretUpdates[k] = v;
    }
    const clearSecrets = [...draftClearSecrets];

    const res = await emit('app:settings:update', {
      values: patch,
      secretUpdates,
      clearSecrets,
      revision: serverState.revision,
    });
    serverState = { ...serverState, ...res };
    draftValues = { ...res.values };
    draftSecrets = {};
    draftClearSecrets = new Set();
    dirty = false;
    renderSystemPane();
    if (res.applied === false) {
      showError(res.applyError || 'Impostazioni salvate, ma applicazione a caldo incompleta.');
    } else {
      toast('Impostazioni dell’applicazione salvate.');
    }
    if (Array.isArray(res.restartRequiredKeys) && res.restartRequiredKeys.length > 0) {
      showRestartDialog(res.restartRequiredKeys);
    }
  } catch (err) {
    if (visible()) showError(err);
  } finally {
    busy = false;
    if (q('#appset-operation-status')) q('#appset-operation-status').hidden = true;
    updateDirtyBar();
  }
}

function handleSystemInput(e) {
  if (e.target.id === 'app-settings-search') {
    const pos = e.target.selectionStart;
    searchQuery = e.target.value;
    renderSystemPane();
    const restored = q('#app-settings-search');
    if (restored) {
      restored.focus();
      if (pos != null) restored.setSelectionRange(pos, pos);
    }
    return;
  }
  const key = e.target.dataset.fieldKey;
  if (key) {
    const field = fieldByKey(key);
    if (!field) return;
    if (field.type === 'boolean') {
      draftValues[key] = e.target.checked;
    } else if (field.type === 'integer') {
      const parsed = parseInputValue(field, e.target.value);
      if (Number.isFinite(parsed)) draftValues[key] = parsed;
    } else {
      draftValues[key] = e.target.value;
    }
    // Aggiorna visibilità pulsante Ripristina sul singolo campo senza distruggere il focus
    const row = e.target.closest('.appset-row');
    if (row && e.type === 'change') {
      const existingReset = row.querySelector('[data-appset-action="reset-field"]');
      const shouldShow = isFieldDifferentFromDefault(field);
      if (shouldShow && !existingReset) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ghost appset-reset-field';
        btn.dataset.appsetAction = 'reset-field';
        btn.dataset.key = key;
        btn.textContent = 'Ripristina';
        row.querySelector('.appset-control-wrap')?.prepend(btn);
      } else if (!shouldShow && existingReset) {
        existingReset.remove();
      }
    }
    updateDirtyBar();
    return;
  }
  const secretKey = e.target.dataset.secretKey;
  if (secretKey) {
    draftSecrets[secretKey] = e.target.value;
    if (e.target.value) draftClearSecrets.delete(secretKey);
    updateDirtyBar();
  }
}

async function handleClick(e) {
  const btn = e.target.closest('button');
  if (!btn || btn.disabled) return;
  if (btn.dataset.tab) {
    selectTab(btn.dataset.tab);
    return;
  }
  const action = btn.dataset.appsetAction;
  if (!action) return;
  if (action === 'close') { await closeAppSettingsPanel(); return; }
  if (action === 'export-env') { await openExportEnvDialog(); return; }
  if (action === 'clear-search') { searchQuery = ''; renderSystemPane(); q('#app-settings-search')?.focus(); return; }
  if (action === 'discard') {
    if (await chiediConferma('Scartare tutte le modifiche non salvate?')) {
      draftValues = { ...serverState.values };
      draftSecrets = {};
      draftClearSecrets = new Set();
      dirty = false;
      renderSystemPane();
    }
    return;
  }
  if (action === 'reset-field') {
    const field = fieldByKey(btn.dataset.key);
    if (!field || serverState?.overrides?.[field.key]) return;
    draftValues[field.key] = field.default;
    renderSystemPane();
    return;
  }
  if (action === 'clear-secret') {
    const key = btn.dataset.key;
    delete draftSecrets[key];
    draftClearSecrets.add(key);
    renderSystemPane();
    return;
  }
  if (action === 'reset-section') {
    if (!serverState) return;
    const tabMeta = serverState.schema.tabs.find(t => t.id === activeTab);
    if (!await chiediConferma(`Ripristinare i valori predefiniti per la sezione «${tabMeta ? tabMeta.label : activeTab}»? Le impostazioni bloccate dall’ambiente non verranno toccate.`)) return;
    for (const field of serverState.schema.fields) {
      if (field.tab !== activeTab) continue;
      if (serverState.overrides?.[field.key]) continue;
      if (field.type === 'secret_boot') continue;
      if (field.type === 'secret_runtime') {
        delete draftSecrets[field.key];
        if (serverState.secretStatus?.[field.key] === 'saved' || serverState.secretStatus?.[field.key] === 'locked') {
          draftClearSecrets.add(field.key);
        }
      } else {
        draftValues[field.key] = field.default;
      }
    }
    renderSystemPane();
  }
}

export function isAppSettingsOpen() {
  return visible();
}

export async function closeAppSettingsPanel() {
  if (!visible()) return true;
  if (dirty && !await chiediConferma('Chiudere Impostazioni e scartare le modifiche non salvate?')) return false;
  generation++;
  unmountPreferences();
  dirty = false;
  searchQuery = '';
  panel.hidden = true;
  panel.parentElement.classList.remove('app-settings-open');
  if (opener?.isConnected && opener.getClientRects().length) opener.focus();
  else $('#conn-settings-btn')?.focus();
  return true;
}

export async function openAppSettingsPanel(targetTab = 'preferenze') {
  if (!panel) initAppSettingsPanel();
  if (!panel) return;
  const mcpMod = await import('./mcp-panel.js').catch(() => null);
  if (mcpMod?.isMcpPanelOpen?.()) {
    const ok = await mcpMod.closeMcpPanel();
    if (!ok) return;
  }
  if (visible()) {
    if (targetTab) selectTab(targetTab);
    q('#appset-title')?.focus({ preventScroll: true });
    return;
  }
  opener = document.activeElement;
  closeDrawers({ immediate: true });
  activeTab = targetTab || 'preferenze';
  panel.hidden = false;
  panel.parentElement.classList.add('app-settings-open');
  q('#appset-title')?.focus({ preventScroll: true });
  await loadSystemSettings();
}

export function initAppSettingsPanel() {
  const area = document.querySelector('.main-area');
  if (!area || panel) return;
  panel = document.createElement('section');
  panel.id = 'app-settings-panel';
  panel.hidden = true;
  panel.setAttribute('aria-labelledby', 'appset-title');
  panel.innerHTML = `
    <div class="appset-header">
      <div class="appset-header-top">
        <div class="appset-heading">
          <button type="button" data-appset-action="close" class="appset-back"><i data-lucide="arrow-left" aria-hidden="true"></i><span>Torna ai dati</span></button>
          <h1 id="appset-title" tabindex="-1">Impostazioni</h1>
        </div>
        <div class="appset-header-actions">
          <button type="button" id="appset-export-env" data-appset-action="export-env" class="appset-export-btn" hidden><i data-lucide="file-code-2" aria-hidden="true"></i>Esporta .env</button>
        </div>
      </div>
      <p>Personalizza aspetto e scorciatoie oppure configura i parametri dell’installazione CodeDB.</p>
    </div>
    <nav class="appset-tabs" role="tablist" aria-label="Sezioni Impostazioni"></nav>
    <div id="appset-message" class="appset-message" role="alert" hidden></div>
    <p id="appset-operation-status" class="appset-operation-status" role="status" hidden>Salvataggio impostazioni in corso…</p>
    <div class="appset-content">
      <section id="appset-pane-preferenze" role="tabpanel" aria-labelledby="appset-tab-preferenze">
        <div id="appset-preferences-body" class="appset-section-body"></div>
      </section>
      <section id="appset-pane-sistema" role="tabpanel" hidden>
        <div id="appset-system-body" class="appset-section-body"></div>
      </section>
    </div>`;
  area.appendChild(panel);
  systemHost = q('#appset-system-body');
  paint(panel);

  $('#btn-app-settings')?.addEventListener('click', () => openAppSettingsPanel('preferenze'));
  panel.addEventListener('click', handleClick);
  panel.addEventListener('input', handleSystemInput);
  panel.addEventListener('change', handleSystemInput);
  panel.addEventListener('submit', e => {
    if (e.target.id === 'appset-form') {
      e.preventDefault();
      saveSettings();
    }
  });
  panel.addEventListener('keydown', e => {
    if (e.key === 'Escape' && e.target.id === 'app-settings-search' && e.target.value) {
      e.preventDefault();
      e.stopPropagation();
      searchQuery = '';
      renderSystemPane();
      q('#app-settings-search')?.focus();
      return;
    }
    if (e.target.matches('[role="tab"]') && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      const tabs = [...panel.querySelectorAll('.appset-tabs [role="tab"]')];
      const i = tabs.indexOf(e.target);
      const target = tabs[e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
      if (target) { selectTab(target.dataset.tab); target.focus(); }
    }
  });
  collegaSwipeTab(q('.appset-content'), {
    guard: () => visible() && !document.querySelector('.overlay:not(.hidden), [role="alertdialog"], [role="dialog"], [role="menu"][data-state="open"], [data-arc-select-popup]'),
    onStep: (step) => {
      const tabs = [...panel.querySelectorAll('.appset-tabs [role="tab"]:not([hidden])')];
      const i = tabs.findIndex(t => t.getAttribute('aria-selected') === 'true');
      const target = i >= 0 ? tabs[i + step] : null;
      if (!target) return false;
      selectTab(target.dataset.tab);
      target.scrollIntoView({ inline: 'nearest', block: 'nearest' });
      return true;
    },
  });

  document.addEventListener('codedb:feedback-aptico-changed', e => {
    const chk = q('#appset-haptic-toggle');
    if (chk && typeof e.detail?.enabled === 'boolean') chk.checked = e.detail.enabled;
  });

  socket.on('disconnect', () => {
    if (visible()) {
      const form = q('#appset-form');
      if (form) form.inert = true;
      showError('Connessione interrotta. Riconnessione in corso…');
    }
  });
  socket.on('connect', () => {
    if (visible()) {
      const form = q('#appset-form');
      if (form) form.inert = false;
      loadSystemSettings({ preserveDraft: dirty });
    }
  });
  $('#btn-logout')?.addEventListener('click', () => {
    generation++;
    unmountPreferences();
    serverState = null;
    draftValues = {};
    draftSecrets = {};
    draftClearSecrets = new Set();
    dirty = false;
    if (panel) {
      panel.hidden = true;
      panel.parentElement?.classList.remove('app-settings-open');
    }
  }, true);
  window.addEventListener('beforeunload', e => {
    if (visible() && dirty) { e.preventDefault(); e.returnValue = ''; }
  });
}
