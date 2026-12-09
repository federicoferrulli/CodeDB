import { socket, statoRipresaSocket } from './socket.js';
import { tabs, createTab } from './tabs.js';
import { safeUUID } from './valori.js';
import * as pending from './pending-queries.js';
import { azioneDiEvento } from './scorciatoie.js';
import { getCurrentUser } from './auth.js';
import { scritturaRighe } from './trasporto.js';

export const contestoIncorporato = typeof window !== 'undefined' ? window.frameElement?.codedbPanel : null;

// I controller vanilla conservano variabili di modulo e id DOM: un documento
// incorporato li isola senza duplicare editor, Arc o sessioni del server.
export function creaRuntimePane(pane, slot, onFocus, onClose, onContext) {
  const tab = tabs.list.find(t => t.id === pane.tabId);
  if (!tab) return null;
  const frame = document.createElement('iframe');
  frame.className = 'pane-runtime';
  frame.title = `${tab.label} / ${pane.db} / ${pane.coll || 'Query'}`;
  frame.setAttribute('aria-label', frame.title);
  const listeners = [];
  const runs = new Map();
  let ready;
  const loaded = new Promise(resolve => { ready = resolve; });
  let disposed = false;
  let writes = 0;
  const bridge = {
    get id() { return socket.id; },
    get connected() { return socket.connected; },
    on(event, fn) {
      const wrapped = data => {
        if (data?.tabId && data.tabId !== pane.tabId) return;
        if (['collection:changed', 'watch:unavailable'].includes(event) && data?.watchId !== pane.id) return;
        fn(data);
      };
      listeners.push([event, fn, wrapped]);
      socket.on(event, wrapped);
      return bridge;
    },
    off(event, fn) {
      for (let i = listeners.length - 1; i >= 0; i--) {
        const [name, original, wrapped] = listeners[i];
        if (event === name && (!fn || original === fn)) { socket.off(name, wrapped); listeners.splice(i, 1); }
      }
      return bridge;
    },
    emit(event, payload, ack, timeoutMs = 0) {
      if (disposed || !tabs.list.includes(tab)) { ack?.({ ok: false, error: 'La connessione di questo pannello è stata chiusa.' }); return bridge; }
      if (event === 'mongo:disconnect') { ack?.({ ok: false, error: 'Chiudi la connessione dalla barra delle connessioni.' }); return bridge; }
      if (payload?.runId && ['query:execute', 'script:execute', 'collection:find', 'collection:aggregate'].includes(event)) runs.set(payload.runId, event);
      const scrittura = scritturaRighe(event) || /^(column:|index:|collection:(create|drop|rename)|db:(create|drop|rename)|import:)/.test(event);
      if (scrittura) { writes++; tab.state.writesInFlight = (tab.state.writesInFlight || 0) + 1; }
      if (event === 'collection:watch' || event === 'collection:unwatch') payload = { ...payload, watchId: pane.id };
      const message = { ...payload, tabId: pane.tabId };
      let conclusa = false;
      const interrotta = () => done({ ok: false, error: 'Collegamento interrotto: esito da verificare prima di ripetere la scrittura.' });
      const done = res => {
        if (conclusa) return;
        conclusa = true;
        if (scrittura) { socket.off('disconnect', interrotta); writes--; tab.state.writesInFlight--; }
        if (event === 'script:execute' && res?.ok && payload.previousRunId) runs.delete(payload.previousRunId);
        const finita = event === 'script:abort' || (event === 'query:state' && payload.received)
          || (event !== 'script:execute' && event === runs.get(payload?.runId));
        if (finita) runs.delete(payload?.runId);
        if (!disposed) ack?.(res);
      };
      if (scrittura) {
        socket.on('disconnect', interrotta);
        if (socket.connected === false) { interrotta(); return bridge; }
      }
      if (timeoutMs && typeof socket.timeout === 'function') socket.timeout(timeoutMs).emit(event, message, (err, res) => done(err ? { ok: false, error: 'Risposta non ricevuta: esito da verificare.' } : res));
      else socket.emit(event, message, done);
      return bridge;
    },
    timeout(ms) {
      return { emit(event, payload, ack) {
        bridge.emit(event, payload, res => ack(null, res), ms);
      } };
    },
  };
  const descriptor = frame.codedbPanel = {
    id: safeUUID(), tabId: pane.tabId, db: pane.db, coll: pane.coll,
    label: tab.label, dbType: tab.dbType, databases: tab.state.databases,
    query: pane.query || null, data: pane.data || pane, socket: bridge, onFocus, pending,
    paneId: pane.id, getUser: getCurrentUser, statoRipresaSocket,
    get dbSessionId() { return tab.state.dbSessionId; },
    set dbSessionId(id) { tab.state.dbSessionId = id; },
    onContext(db, coll, view) {
      if (!descriptor.ready) return;
      const changed = pane.db !== db || pane.coll !== coll || pane.view !== view;
      Object.assign(pane, { db, coll, view });
      frame.title = `${tab.label} / ${db} / ${coll || 'Query'}`;
      if (changed) onContext();
    },
    onKey(event) {
      const action = azioneDiEvento(event);
      const global = ['sidebarConnessioni', 'chiudiScheda', 'paletteComandi', 'tabellaSuccessiva', 'databaseSuccessivo'].includes(action);
      if ((action === 'tabellaSuccessiva' || action === 'databaseSuccessivo')
        && event.target?.ownerDocument?.querySelector('.overlay:not(.hidden)')) return false;
      const splitKey = event.altKey && !event.target?.closest?.('input, textarea, select, [contenteditable="true"], [role="combobox"]');
      if (!global && !splitKey) return false;
      onFocus();
      if (action === 'chiudiScheda') onClose();
      else document.dispatchEvent(new KeyboardEvent('keydown', { key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey, altKey: event.altKey, bubbles: true, cancelable: true }));
      return true;
    },
  };
  frame.src = './index.html';
  // Il frame resta sempre montato: spostare un iframe nel DOM ne riavvia il runtime.
  let deck = document.getElementById('pane-runtime-deck');
  if (!deck) {
    deck = document.createElement('div'); deck.id = 'pane-runtime-deck';
    document.getElementById('workspace').append(deck);
  }
  deck.append(frame);
  let rafAllinea = 0;
  const eseguiAllinea = () => {
    // Fase 1 — sole letture di layout (evita forced reflow alternando letture e scritture).
    const visible = !disposed && slot.isConnected && slot.getClientRects().length > 0;
    if (!visible) {
      frame.hidden = true;
      return;
    }
    const rect = slot.getBoundingClientRect();
    const origin = deck.getBoundingClientRect();
    const container = slot.closest('.split-container');
    const bounds = container ? container.getBoundingClientRect() : null;

    // Fase 2 — sole scritture di stile.
    frame.hidden = false;
    Object.assign(frame.style, {
      left: `${rect.left - origin.left}px`,
      top: `${rect.top - origin.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      clipPath: bounds
        ? `inset(${Math.max(0, bounds.top - rect.top)}px 0 ${Math.max(0, rect.bottom - bounds.bottom)}px 0)`
        : 'none',
    });
  };
  const allinea = () => {
    if (disposed || rafAllinea) return;
    if (typeof requestAnimationFrame !== 'function') { eseguiAllinea(); return; }
    rafAllinea = requestAnimationFrame(() => {
      rafAllinea = 0;
      if (!disposed) eseguiAllinea();
    });
  };
  const onScroll = (event) => {
    const target = event?.target;
    // Ignora gli scroll di aree non antenate del pannello (es. sidebar o modali).
    if (target && target !== document && target !== document.documentElement
      && typeof target.contains === 'function' && !target.contains(slot)) return;
    allinea();
  };
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  const observer = new ResizeObserver(allinea);
  observer.observe(slot);

  // Osserva solo i nodi strutturali del layout Split-View (`#workspace`,
  // `.split-container`, `.split-pane`), evitando `subtree: true` su `#workspace`.
  const workspaceEl = document.getElementById('workspace');
  const paneEl = slot.closest?.('.split-pane') || null;
  let containerOsservato = null;
  const osservaStruttura = () => {
    mutazioni.disconnect();
    if (workspaceEl) mutazioni.observe(workspaceEl, { attributes: true, attributeFilter: ['class', 'hidden'], childList: true });
    if (paneEl) mutazioni.observe(paneEl, { attributes: true, attributeFilter: ['class', 'hidden'] });
    containerOsservato = slot.closest?.('.split-container') || null;
    if (containerOsservato) mutazioni.observe(containerOsservato, { attributes: true, attributeFilter: ['class', 'hidden'] });
  };
  const mutazioni = new MutationObserver(() => {
    const corrente = slot.closest?.('.split-container') || null;
    if (corrente !== containerOsservato) osservaStruttura();
    allinea();
  });
  osservaStruttura();

  const sincronizzaMotion = () => {
    const doc = frame.contentDocument;
    if (!doc?.documentElement || !descriptor.ready) return;
    const motion = document.documentElement.getAttribute('data-motion');
    if (motion) doc.documentElement.setAttribute('data-motion', motion);
    else doc.documentElement.removeAttribute('data-motion');
  };
  let ultimaFirmaTema = null;
  const tema = () => {
    const doc = frame.contentDocument;
    if (!doc?.documentElement || !descriptor.ready) return;
    sincronizzaMotion();
    const stileCustom = document.getElementById('codedb-tema-custom');
    const firma = [
      document.documentElement.getAttribute('data-theme') || '',
      document.documentElement.getAttribute('data-theme-custom') || '',
      document.documentElement.getAttribute('style') || '',
      stileCustom?.textContent || '',
    ].join('\0');
    if (firma === ultimaFirmaTema) return;
    ultimaFirmaTema = firma;
    for (const name of ['data-theme', 'data-theme-custom']) {
      const value = document.documentElement.getAttribute(name);
      if (value) doc.documentElement.setAttribute(name, value); else doc.documentElement.removeAttribute(name);
    }
    const style = doc.getElementById('tema-pannello') || doc.head.appendChild(Object.assign(doc.createElement('style'), { id: 'tema-pannello' }));
    const computed = getComputedStyle(document.documentElement);
    // Si ereditano i colori, non le misure della viewport del documento ospite.
    style.textContent = ':root[data-theme]{' + [...computed].filter(k => k.startsWith('--') && /^(#|rgba?\(|hsla?\(|oklch\(|color-mix\(|transparent)/.test(computed.getPropertyValue(k).trim())).map(k => `${k}:${computed.getPropertyValue(k)};`).join('') + '}';
    doc.dispatchEvent(new CustomEvent('codedb:tema'));
  };
  // Osserva gli attributi tema/motion su `documentElement` e solo il foglio
  // `<style id="codedb-tema-custom">`, ignorando le altre mutazioni di `<head>`.
  let customStyleOsservato = null;
  const customStyleObserver = new MutationObserver(() => tema());
  const aggiornaOsservatoreStileCustom = () => {
    const el = document.getElementById('codedb-tema-custom');
    if (el === customStyleOsservato) return;
    customStyleObserver.disconnect();
    customStyleOsservato = el;
    if (el) customStyleObserver.observe(el, { childList: true, characterData: true, subtree: true });
  };
  const themeObserver = new MutationObserver((records) => {
    let soloMotion = true;
    let rilevante = false;
    for (const r of records) {
      if (r.type === 'attributes') {
        rilevante = true;
        if (r.attributeName !== 'data-motion') soloMotion = false;
      } else if (r.type === 'childList') {
        const toccaCustom = [...(r.addedNodes || []), ...(r.removedNodes || [])]
          .some((n) => n && n.id === 'codedb-tema-custom');
        if (toccaCustom) {
          aggiornaOsservatoreStileCustom();
          rilevante = true;
          soloMotion = false;
        }
      }
    }
    if (!rilevante) return;
    if (soloMotion) sincronizzaMotion();
    else tema();
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-theme-custom', 'data-motion', 'style'] });
  if (document.head) themeObserver.observe(document.head, { childList: true });
  aggiornaOsservatoreStileCustom();
  document.addEventListener('codedb:tema', tema);
  descriptor.onReady = () => { tema(); descriptor.setView(pane.view || 'data'); allinea(); ready(true); };
  return {
    frame, allinea,
    setView(view) { pane.view = view; descriptor.setView?.(view); allinea(); },
    snapshot() { return descriptor.snapshot?.() || pane.query || null; },
    dataSnapshot() { return descriptor.dataSnapshot?.() || pane; },
    async refresh(opts) { if (await loaded) return descriptor.refresh?.(opts); },
    dirty() { return descriptor.dirty ? descriptor.dirty() : !!pane.query?.dirty; },
    writing() { return writes > 0 || !!descriptor.writing?.(); },
    dispose() {
      disposed = true;
      if (rafAllinea && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafAllinea);
        rafAllinea = 0;
      }
      ready(false);
      for (const [runId, event] of runs) socket.emit(event === 'script:execute' ? 'script:abort' : 'query:cancel', { tabId: pane.tabId, runId });
      socket.emit('collection:unwatch', { tabId: pane.tabId, watchId: pane.id });
      for (const [event, , fn] of listeners) socket.off(event, fn);
      observer.disconnect(); mutazioni.disconnect(); themeObserver.disconnect(); customStyleObserver.disconnect(); frame.remove();
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('codedb:tema', tema);
    },
  };
}

export function preparaPannelloIncorporato() {
  const ctx = contestoIncorporato;
  if (!ctx) return;
  document.documentElement.classList.add('embedded-panel');
  const tab = createTab({ id: ctx.tabId });
  Object.defineProperty(tab.state, 'dbSessionId', {
    configurable: true, get: () => ctx.dbSessionId, set: id => { ctx.dbSessionId = id; },
  });
  tab.label = ctx.label; tab.dbType = ctx.dbType;
  const d = ctx.data || {};
  const data = {};
  for (const key of ['filter', 'filterMode', 'quickSearch', 'advancedCondition', 'sort', 'skip', 'limit', 'total', 'docs', 'columns', 'columnMeta', 'pageSize', 'infiniteScroll', 'selectedDocs', 'cellSel']) {
    if (d[key] !== undefined) data[key] = structuredClone(d[key]);
  }
  data.filterMode ||= 'rapido';
  data.quickSearch ??= data.filterMode === 'rapido' ? data.filter || '' : '';
  data.advancedCondition ??= data.filterMode === 'condizione' ? data.filter || '' : '';
  data.pageSize ||= String(data.limit || 50);
  Object.assign(tab.state, { connected: true, connLabel: ctx.label, dbType: ctx.dbType,
    ...data, db: ctx.db, coll: ctx.coll, databases: ctx.databases,
    activeCollId: ctx.id, collTabs: [{ id: ctx.id, db: ctx.db, coll: ctx.coll, isDbTab: !ctx.coll, gridWidths: new Map(d.gridWidths || []), snapQuery: ctx.query || undefined }] });
  document.addEventListener('pointerdown', ctx.onFocus);
  document.addEventListener('focusin', ctx.onFocus);
  document.addEventListener('keydown', event => {
    if (ctx.onKey(event)) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
}
