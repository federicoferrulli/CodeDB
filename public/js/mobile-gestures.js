'use strict';

import { feedbackAptico } from './feedback.js';

const EDGE_GUARD_PX = 24;
const MIN_SWIPE_PX = 56;
const HORIZONTAL_RATIO = 1.5;

const SEL_POPOVER = '#context-menu:not(.hidden), .toolbar-dropdown-menu:not(.hidden), [role="menu"][data-state="open"], [data-arc-select-popup], .ac-list:not(.hidden), .onb-fumetto';
const SEL_DIALOG = '.overlay:not(.hidden), .palette-overlay:not(.hidden), [role="alertdialog"], [role="dialog"]:not(.arc-navigation-sheet)';
const SEL_SHEET = '.arc-navigation-sheet, #query-schema-sidebar.open, #fk-pannello[aria-hidden="false"]';
const SEL_MCP_DETAIL = '#mcp-panel:not([hidden]) #mcp-detail:not([hidden])';
const SEL_FULLPAGE = '#app-settings-panel:not([hidden]), #mcp-panel:not([hidden])';

function inviaEscape(target = document.activeElement || document.body) {
  (target || document.body).dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape', code: 'Escape', bubbles: true, cancelable: true,
  }));
}

function haScrollOrizzontale(target, root, dx) {
  let el = target instanceof Element ? target : null;
  while (el && el !== root && el !== document.body) {
    if (el.scrollWidth > el.clientWidth + 2) {
      const overflowX = getComputedStyle(el).overflowX;
      if (overflowX === 'auto' || overflowX === 'scroll') {
        // Se l'elemento può scorrere nella direzione del dito, lasciamo lo scroll nativo.
        const scorreSinistra = dx < 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
        const scorreDestra = dx > 0 && el.scrollLeft > 1;
        if (scorreSinistra || scorreDestra) return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

/**
 * Collega uno swipe orizzontale su un contenitore per passare alla tab adiacente.
 * Rispetta i bordi di sistema (24px), i campi editabili e lo scroll orizzontale interno.
 */
export function collegaSwipeTab(container, { onStep, guard } = {}) {
  if (!container || typeof onStep !== 'function') return () => {};
  let gesto = null;

  const onTouchStart = (e) => {
    if (e.touches.length !== 1) { gesto = null; return; }
    if (guard && !guard(e)) { gesto = null; return; }
    const t = e.touches[0];
    if (t.clientX < EDGE_GUARD_PX || t.clientX > window.innerWidth - EDGE_GUARD_PX) { gesto = null; return; }
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest('input, textarea, select, [contenteditable], [role="slider"]')) { gesto = null; return; }
    gesto = { x: t.clientX, y: t.clientY, lastX: t.clientX, lastY: t.clientY, target: e.target, cancelled: false };
  };

  const onTouchMove = (e) => {
    if (!gesto) return;
    if (e.touches.length !== 1) { gesto = null; return; }
    const t = e.touches[0];
    gesto.lastX = t.clientX;
    gesto.lastY = t.clientY;
    const dx = t.clientX - gesto.x;
    const dy = t.clientY - gesto.y;
    if (Math.abs(dy) > 20 && Math.abs(dy) >= Math.abs(dx)) gesto.cancelled = true;
  };

  const onTouchEnd = () => {
    const g = gesto;
    gesto = null;
    if (!g || g.cancelled) return;
    const dx = g.lastX - g.x;
    const dy = g.lastY - g.y;
    if (Math.abs(dx) < MIN_SWIPE_PX || Math.abs(dx) < Math.abs(dy) * HORIZONTAL_RATIO) return;
    if (haScrollOrizzontale(g.target, container, dx)) return;
    const moved = onStep(dx < 0 ? 1 : -1);
    if (moved !== false) feedbackAptico('selezione');
  };

  const onTouchCancel = () => { gesto = null; };

  container.addEventListener('touchstart', onTouchStart, { passive: true });
  container.addEventListener('touchmove', onTouchMove, { passive: true });
  container.addEventListener('touchend', onTouchEnd, { passive: true });
  container.addEventListener('touchcancel', onTouchCancel, { passive: true });

  return () => {
    container.removeEventListener('touchstart', onTouchStart);
    container.removeEventListener('touchmove', onTouchMove);
    container.removeEventListener('touchend', onTouchEnd);
    container.removeEventListener('touchcancel', onTouchCancel);
  };
}

/** Verifica se esiste almeno un livello chiudibile dal gesto Indietro. */
export function haLivelloAperto() {
  if (document.querySelector(`${SEL_POPOVER}, ${SEL_DIALOG}, ${SEL_SHEET}, ${SEL_MCP_DETAIL}, ${SEL_FULLPAGE}`)) return true;
  const tray = document.getElementById('transfers-tray');
  const closeTray = document.getElementById('transfers-close-tray');
  return Boolean(tray && !tray.classList.contains('hidden') && closeTray && !closeTray.disabled);
}

/**
 * Chiude il livello aperto più in alto in ordine di priorità.
 * Restituisce true se un livello è stato gestito, false se si è già sul workspace principale.
 */
export function gestisciIndietro() {
  if (document.querySelector(SEL_POPOVER)) { inviaEscape(); return true; }
  if (document.querySelector(SEL_DIALOG)) { inviaEscape(); return true; }
  if (document.querySelector(SEL_SHEET)) { inviaEscape(); return true; }
  const mcpDetail = document.querySelector(SEL_MCP_DETAIL);
  if (mcpDetail) { inviaEscape(mcpDetail); return true; }

  const appSettings = document.getElementById('app-settings-panel');
  if (appSettings && !appSettings.hidden) {
    appSettings.querySelector('[data-appset-action="close"]')?.click();
    return true;
  }

  const mcpPanel = document.getElementById('mcp-panel');
  if (mcpPanel && !mcpPanel.hidden) {
    mcpPanel.querySelector('[data-action="close"]')?.click();
    return true;
  }

  const tray = document.getElementById('transfers-tray');
  const closeTray = document.getElementById('transfers-close-tray');
  if (tray && !tray.classList.contains('hidden') && closeTray && !closeTray.disabled) {
    closeTray.click();
    return true;
  }

  return false;
}

/**
 * Collega la chiusura unificata a:
 * - window.__codedbBack (Android WebView)
 * - tasto Escape (per Impostazioni e MCP quando nessun livello superiore lo consuma)
 * - history/popstate sui browser mobile fuori dall'APK Android
 */
export function initBackNavigation() {
  window.__codedbBack = () => gestisciIndietro();

  // Escape chiude Impostazioni / MCP quando nessun dialog, menu, foglio o dettaglio MCP è sopra.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (document.querySelector(`${SEL_POPOVER}, ${SEL_DIALOG}, ${SEL_SHEET}, ${SEL_MCP_DETAIL}`)) return;
    const appSettings = document.getElementById('app-settings-panel');
    if (appSettings && !appSettings.hidden) {
      e.preventDefault();
      appSettings.querySelector('[data-appset-action="close"]')?.click();
      return;
    }
    const mcpPanel = document.getElementById('mcp-panel');
    if (mcpPanel && !mcpPanel.hidden) {
      e.preventDefault();
      mcpPanel.querySelector('[data-action="close"]')?.click();
    }
  });

  // Su browser mobile (fuori dall'app Android nativa) usa una sentinella nella history
  // così lo swipe Indietro del browser chiude i livelli a strati invece di uscire dal sito.
  if (typeof window.CodeDBShell === 'undefined' && typeof history?.pushState === 'function') {
    let sentinelActive = false;
    const syncSentinel = () => {
      const open = haLivelloAperto();
      if (open && !sentinelActive) {
        sentinelActive = true;
        try { history.pushState({ ...(history.state || {}), codedbBack: true }, ''); } catch { sentinelActive = false; }
      } else if (!open && sentinelActive) {
        sentinelActive = false;
        if (history.state?.codedbBack) {
          const next = { ...history.state };
          delete next.codedbBack;
          try { history.replaceState(next, ''); } catch { /* ignore */ }
        }
      }
    };

    const observer = new MutationObserver(() => syncSentinel());
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'hidden', 'aria-hidden', 'data-state'],
    });

    window.addEventListener('popstate', () => {
      if (!sentinelActive && !haLivelloAperto()) return;
      sentinelActive = false;
      if (gestisciIndietro()) {
        // Se dopo la chiusura restano ancora livelli aperti (es. dialog sopra Impostazioni),
        // ripristina subito la sentinella per intercettare anche il Back successivo.
        queueMicrotask(() => syncSentinel());
      }
    });
  }
}
