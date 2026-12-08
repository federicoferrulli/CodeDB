import { toast } from './avvisi.js';

const CHIAVE = 'codedb:feedback-aptico';
const CHIAVE_ANIMAZIONI = 'codedb:animazioni';
const ridotto = window.matchMedia('(prefers-reduced-motion: reduce)');
let abilitato = true;
let animazioniAbilitate = true;
let ultimoImpulso = -Infinity;
let inizializzato = false;
const animazioni = new WeakMap();

function leggiPreferenza() {
  try { abilitato = localStorage.getItem(CHIAVE) !== 'off'; } catch { /* Conserva la scelta in memoria. */ }
}
function leggiPreferenzaAnimazioni() {
  try { animazioniAbilitate = localStorage.getItem(CHIAVE_ANIMAZIONI) !== 'off'; } catch { /* Conserva la scelta in memoria. */ }
  if (animazioniAbilitate) document.documentElement.removeAttribute('data-motion');
  else document.documentElement.setAttribute('data-motion', 'reduced');
}
leggiPreferenza();
leggiPreferenzaAnimazioni();

// I pannelli incorporati passano dal frame principale, l'unico autorizzato dal contenitore.
export function feedbackAptico(tipo = 'pressione') {
  if (document.hidden) return;
  if (window.frameElement?.codedbPanel) {
    window.parent.__codedbFeedbackAptico?.(tipo);
    return;
  }
  if (!abilitato || typeof window.CodeDBShell?.postMessage !== 'function') return;
  const ora = performance.now();
  if (ora - ultimoImpulso < (tipo === 'selezione' ? 120 : 70)) return;
  try {
    window.CodeDBShell.postMessage(JSON.stringify({ op: 'haptic', kind: tipo }));
    ultimoImpulso = ora;
  } catch { /* Il feedback non deve interrompere l'operazione. */ }
}

function anima(elemento, fotogrammi) {
  if (!elemento || ridotto.matches || document.hidden) return;
  animazioni.get(elemento)?.cancel();
  const animazione = elemento.animate(fotogrammi, { duration: 140, easing: 'ease-out' });
  animazioni.set(elemento, animazione);
}

// Chiamato soltanto dal percorso di esecuzione, mai dal ripristino di una scheda.
export function feedbackQuery(stato) {
  const badge = document.getElementById('query-status-badge');
  if (!badge || document.hidden || !document.getElementById('view-query')?.getClientRects().length) return;
  anima(badge, [{ transform: 'translateY(2px)' }, { transform: 'translateY(0)' }]);
  feedbackAptico(stato === 'success' ? 'conferma' : stato === 'error' ? 'errore' : 'pressione');
}

export function annunciaFeedback(testo) {
  const live = document.getElementById('feedback-live');
  if (live && !document.hidden) live.textContent = testo;
}

export function isHapticAvailable() {
  return typeof window.CodeDBShell?.postMessage === 'function';
}

export function isHapticEnabled() {
  return abilitato;
}

export function setHapticEnabled(next) {
  abilitato = !!next;
  let salvata = true;
  try { localStorage.setItem(CHIAVE, abilitato ? 'on' : 'off'); } catch { salvata = false; }
  document.dispatchEvent(new CustomEvent('codedb:feedback-aptico-changed', { detail: { enabled: abilitato } }));
  toast((abilitato ? 'Feedback aptico secondo le preferenze Android.' : 'Feedback aptico disattivato.')
    + (salvata ? '' : ' Scelta valida solo per questa sessione.'));
}

export function isAnimationsEnabled() {
  return animazioniAbilitate;
}

export function setAnimationsEnabled(next) {
  animazioniAbilitate = !!next;
  let salvata = true;
  try { localStorage.setItem(CHIAVE_ANIMAZIONI, animazioniAbilitate ? 'on' : 'off'); } catch { salvata = false; }
  if (animazioniAbilitate) document.documentElement.removeAttribute('data-motion');
  else document.documentElement.setAttribute('data-motion', 'reduced');
  window.__codedbNotificaMotion?.();
  document.dispatchEvent(new CustomEvent('codedb:animazioni-changed', { detail: { enabled: animazioniAbilitate } }));
  toast((animazioniAbilitate ? 'Animazioni dell’interfaccia attivate.' : 'Animazioni dell’interfaccia disattivate.')
    + (salvata ? '' : ' Scelta valida solo per questa sessione.'));
}

export function initFeedback() {
  if (inizializzato) return;
  inizializzato = true;
  window.__codedbFeedbackAptico = feedbackAptico;
  const live = document.createElement('span');
  live.id = 'feedback-live';
  live.className = 'visually-hidden';
  live.setAttribute('role', 'status');
  live.setAttribute('aria-atomic', 'true');
  document.body.append(live);
  const opzione = document.getElementById('btn-feedback-aptico');
  const aggiorna = () => {
    if (!opzione) return;
    opzione.querySelector('span').textContent = `Feedback aptico: ${abilitato ? 'di sistema' : 'disattivato'}`;
  };
  opzione?.addEventListener('click', () => {
    setHapticEnabled(!abilitato);
    aggiorna();
  });
  document.addEventListener('codedb:feedback-aptico-changed', aggiorna);
  window.addEventListener('storage', e => {
    if (e.key === CHIAVE || e.key === null) {
      leggiPreferenza();
      aggiorna();
      document.dispatchEvent(new CustomEvent('codedb:feedback-aptico-changed', { detail: { enabled: abilitato } }));
    }
    if (e.key === CHIAVE_ANIMAZIONI || e.key === null) {
      leggiPreferenzaAnimazioni();
      window.__codedbNotificaMotion?.();
      document.dispatchEvent(new CustomEvent('codedb:animazioni-changed', { detail: { enabled: animazioniAbilitate } }));
    }
  });
  aggiorna();

  document.addEventListener('click', e => {
    if (!e.isTrusted) return;
    const pulsante = e.target.closest?.('button, [role="button"], [role="menuitem"], [role="tab"]');
    if (!pulsante || pulsante.matches(':disabled, [aria-disabled="true"]') || !pulsante.getClientRects().length) return;
    if (!pulsante.hasAttribute('data-tema')) {
      anima(pulsante, [{ scale: '.98' }, { scale: '1' }]);
    }
    // La scelta «disattivato» non deve produrre un ultimo impulso.
    if (pulsante.id !== 'btn-feedback-aptico' && !pulsante.textContent.includes('Feedback aptico:')) feedbackAptico();
  }, true);
  ridotto.addEventListener('change', () => {
    if (ridotto.matches) document.getAnimations().filter(a => animazioni.get(a.effect?.target) === a).forEach(a => a.cancel());
  });
}
