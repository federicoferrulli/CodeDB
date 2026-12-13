/**
 * Pulizia uniforme per i campi di ricerca e filtraggio dell'applicazione.
 *
 * Avvolge l'input in un contenitore `.ricerca-clear-wrap` con un pulsante `×`
 * coerente con il tema (nascosto a campo vuoto) e gestisce il tasto `Escape`
 * per svuotare il campo prima che l'evento chiuda eventuali modali sottostanti.
 */

const ICONA_X_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
const EASING_CONTENUTO = 'cubic-bezier(0.16, 1, 0.3, 1)';

const registri = new WeakMap();

/**
 * Applica una transizione breve e fluida al contenitore dei risultati quando
 * una ricerca viene azzerata, evitando il salto secco fra vista filtrata e
 * vista completa. Rispetta `prefers-reduced-motion`.
 */
export function animaContenutoRicerca(target) {
  if (!target) return;
  const el = typeof target === 'string'
    ? (typeof document !== 'undefined' && document.querySelector ? document.querySelector(target) : null)
    : target;
  if (!el || typeof el.animate !== 'function') return;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  el.getAnimations?.().forEach((a) => a.cancel());
  const anim = el.animate(
    [
      { opacity: 0.65, transform: 'translateY(4px)' },
      { opacity: 1, transform: 'none' },
    ],
    { duration: 180, easing: EASING_CONTENUTO },
  );
  anim.finished?.then(() => anim.cancel(), () => {});
}

/**
 * Aggancia la gestione del tasto `Escape` a un input già dotato di pulsante di
 * pulizia (es. `#filter-input`, `#sort-input`, `#graph3d-search`).
 * Quando l'input ha contenuto, `Escape` lo svuota e ferma la propagazione così
 * una modale o un pannello si chiude solo al secondo `Escape`.
 */
export function attaccaEscapePulizia(input, onClear) {
  if (!input || typeof onClear !== 'function') return;
  if (input.dataset.escapePulizia === '1') return;
  input.dataset.escapePulizia = '1';
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !input.value || input.disabled || input.readOnly) return;
    e.preventDefault();
    e.stopPropagation();
    onClear();
  });
}

/**
 * Riallinea la visibilità del pulsante `×` dopo una modifica programmatica di
 * `input.value` (che non emette l'evento `input`).
 */
export function sincronizzaPuliziaRicerca(input) {
  const rec = input ? registri.get(input) : null;
  if (rec) rec.sync();
}

/**
 * Dota `input` di un pulsante `×` di pulizia coerente col tema e del reset su
 * `Escape`. È idempotente: richiamarlo sullo stesso input aggiorna `onClear`
 * senza duplicare wrapper o listener.
 *
 * @param {HTMLInputElement|null} input
 * @param {{ label?: string, onClear?: (input: HTMLInputElement) => void, mantieniFocus?: boolean, escape?: boolean }} [opzioni]
 */
export function attaccaPuliziaRicerca(input, opzioni = {}) {
  if (!input) return null;
  const esistente = registri.get(input);
  if (esistente) {
    if (typeof opzioni.onClear === 'function') esistente.onClear = opzioni.onClear;
    if (opzioni.target !== undefined) esistente.target = opzioni.target;
    if (opzioni.label) {
      esistente.button.setAttribute('aria-label', opzioni.label);
      esistente.button.title = opzioni.label;
    }
    esistente.sync();
    return esistente;
  }

  const label = opzioni.label || 'Pulisci ricerca';
  const mantieniFocus = opzioni.mantieniFocus !== false;
  const abilitaEscape = opzioni.escape !== false;

  const wrap = document.createElement('span');
  wrap.className = 'ricerca-clear-wrap';
  if (input.parentNode) {
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
  }

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ricerca-clear-btn';
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-hidden', 'true');
  button.tabIndex = -1;
  button.title = label;
  button.innerHTML = ICONA_X_SVG;
  wrap.appendChild(button);

  const rec = {
    input,
    wrap,
    button,
    onClear: typeof opzioni.onClear === 'function' ? opzioni.onClear : null,
    target: opzioni.target || null,
    sync() {
      const visibile = Boolean(input.value) && !input.disabled;
      button.classList.toggle('is-visible', visibile);
      button.setAttribute('aria-hidden', String(!visibile));
      button.tabIndex = visibile ? 0 : -1;
    },
    clear({ focus = mantieniFocus } = {}) {
      if (!input.value) {
        rec.sync();
        return;
      }
      input.value = '';
      rec.sync();
      if (rec.onClear) {
        rec.onClear(input);
      } else {
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (rec.target) animaContenutoRicerca(rec.target);
      if (focus) input.focus();
    },
  };

  registri.set(input, rec);

  input.addEventListener('input', rec.sync);
  input.addEventListener('change', rec.sync);
  button.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    rec.clear();
  });

  if (abilitaEscape) {
    attaccaEscapePulizia(input, () => rec.clear());
  }

  rec.sync();
  return rec;
}
