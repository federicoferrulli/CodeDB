'use strict';

/* ---------------------------------------------------------------------------
 * Aggiornamenti in-app per CodeDB Android.
 *
 * Dialoga con `Aggiornamenti.java` tramite il ponte nativo `CodeDBShell`
 * (vincolato alla sola origine locale della WebView). La rete, il download,
 * la verifica SHA-256, il controllo della firma APK e l'avvio dell'installer
 * Android restano nel codice nativo; questo modulo gestisce solo l'interfaccia
 * coerente con il tema di CodeDB.
 * ------------------------------------------------------------------------- */

import { $, esc } from './utils.js';

const RITARDO_AVVIO_MS = 8000;

let statoCorrente = null;
let modaleAperta = false;
let inizializzato = false;

export function formatDimensione(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}

export function descriviStatoAggiornamento(stato) {
  if (!stato || typeof stato !== 'object') {
    return { titolo: 'Aggiornamenti CodeDB', testo: 'Controlla se è disponibile una nuova versione.' };
  }
  switch (stato.stato) {
    case 'controllo':
      return { titolo: 'Controllo in corso…', testo: 'Verifica delle release ufficiali su GitHub.' };
    case 'aggiornato':
      return { titolo: 'CodeDB è aggiornato', testo: `Stai già usando l’ultima versione disponibile (${stato.version || ''}).` };
    case 'non_supportato_debug':
      return {
        titolo: 'Build di sviluppo (.debug)',
        testo: stato.errore || 'L’aggiornamento diretto richiede una versione firmata di CodeDB.',
      };
    case 'disponibile':
      return {
        titolo: `Nuova versione disponibile: ${stato.disponibile?.version || ''}`,
        testo: stato.disponibile?.prerelease
          ? 'Versione beta firmata pronta al download.'
          : 'Nuova versione stabile pronta al download.',
      };
    case 'download':
      return {
        titolo: `Download in corso (${stato.progresso || 0}%)`,
        testo: stato.totale > 0
          ? `${formatDimensione(stato.scaricati)} di ${formatDimensione(stato.totale)}`
          : 'Scaricamento del pacchetto APK…',
      };
    case 'verifica':
      return { titolo: 'Verifica di integrità…', testo: 'Controllo SHA-256 e firma crittografica del pacchetto APK.' };
    case 'pronto':
      return { titolo: 'Pronto per l’installazione', testo: 'Pacchetto verificato (SHA-256 e firma corrispondenti).' };
    case 'permesso_richiesto':
      return {
        titolo: 'Autorizzazione richiesta',
        testo: 'Abilita «Installa app sconosciute» per CodeDB nelle impostazioni Android appena aperte: al rientro l’installazione ripartirà automaticamente.',
      };
    case 'installazione':
      return {
        titolo: 'Installer Android avviato',
        testo: 'Conferma l’aggiornamento nella schermata di sistema. I tuoi dati locali restano invariati.',
      };
    case 'errore':
      return { titolo: 'Aggiornamento non riuscito', testo: stato.errore || 'Si è verificato un errore imprevisto.' };
    default:
      return { titolo: 'Aggiornamenti CodeDB', testo: 'Controlla se è disponibile una nuova versione su GitHub.' };
  }
}

function haPonteMobile() {
  return typeof window !== 'undefined' && typeof window.CodeDBShell?.postMessage === 'function';
}

function inviaComando(payload) {
  if (!haPonteMobile()) return;
  try {
    window.CodeDBShell.postMessage(JSON.stringify(payload));
  } catch { /* Ponte non disponibile */ }
}

function aggiornaBanner() {
  const banner = $('#mobile-update-banner');
  if (!banner) return;
  const mostra = Boolean(
    statoCorrente
    && statoCorrente.stato === 'disponibile'
    && !statoCorrente.manuale
    && !modaleAperta
    && statoCorrente.disponibile?.version
  );
  banner.classList.toggle('hidden', !mostra);
  if (!mostra) return;
  const testo = banner.querySelector('.mobile-update-banner-text');
  if (testo) {
    const dim = formatDimensione(statoCorrente.disponibile.size);
    testo.textContent = `Disponibile CodeDB ${statoCorrente.disponibile.version}${dim ? ` (${dim})` : ''}`;
  }
}

function disegnaModale() {
  const corpo = $('#mobile-update-body');
  if (!corpo || !statoCorrente) return;
  const s = statoCorrente;
  const info = descriviStatoAggiornamento(s);
  const disp = s.disponibile || null;
  const dim = disp ? formatDimensione(disp.size) : '';
  const betaChecked = s.includiBeta ? 'checked' : '';
  const linkRelease = s.releaseUrl
    ? `<a href="${esc(s.releaseUrl)}" target="_blank" rel="noopener noreferrer" class="mobile-update-link">Note di rilascio su GitHub</a>`
    : '';

  let dettagli = '';
  if (disp && ['disponibile', 'download', 'verifica', 'pronto', 'permesso_richiesto', 'installazione'].includes(s.stato)) {
    const badge = disp.prerelease ? '<span class="mobile-update-badge">Beta</span>' : '<span class="mobile-update-badge mobile-update-badge-stabile">Stabile</span>';
    dettagli = `
      <div class="mobile-update-meta">
        <span><strong>${esc(disp.version)}</strong> ${badge}</span>
        ${dim ? `<span>Dimensione: ${esc(dim)}</span>` : ''}
        ${linkRelease}
      </div>`;
  }

  let avvisoRete = '';
  if (s.stato === 'disponibile' && s.metered) {
    avvisoRete = `
      <div class="mobile-update-avviso">
        Sei connesso su rete mobile a consumo${dim ? ` (il pacchetto pesa ${esc(dim)})` : ''}. Puoi scaricare subito o attendere il Wi-Fi.
      </div>`;
  }

  let barra = '';
  if (s.stato === 'download' || s.stato === 'verifica') {
    const pct = s.stato === 'verifica' ? 100 : Math.max(0, Math.min(100, Number(s.progresso) || 0));
    barra = `
      <div class="mobile-update-progress" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
        <div class="mobile-update-progress-bar" style="width:${pct}%"></div>
      </div>`;
  }

  let azioni = '';
  switch (s.stato) {
    case 'controllo':
    case 'verifica':
      azioni = `<button type="button" class="btn-secondary" data-upd-act="chiudi">Chiudi</button>`;
      break;
    case 'disponibile':
      azioni = `
        <button type="button" class="btn-primary" data-upd-act="download">Scarica aggiornamento</button>
        <button type="button" class="btn-secondary" data-upd-act="ignore">Ignora versione</button>`;
      break;
    case 'download':
      azioni = `<button type="button" class="btn-secondary" data-upd-act="cancel">Annulla download</button>`;
      break;
    case 'pronto':
    case 'permesso_richiesto':
    case 'installazione':
      azioni = `
        <button type="button" class="btn-primary" data-upd-act="install">Installa ora</button>
        <button type="button" class="btn-secondary" data-upd-act="chiudi">Più tardi</button>`;
      break;
    case 'non_supportato_debug':
      azioni = `
        ${linkRelease}
        <button type="button" class="btn-secondary" data-upd-act="chiudi">Chiudi</button>`;
      break;
    default:
      azioni = `
        <button type="button" class="btn-primary" data-upd-act="check">Controlla ora</button>
        ${s.stato === 'errore' ? linkRelease : ''}
        <button type="button" class="btn-secondary" data-upd-act="chiudi">Chiudi</button>`;
      break;
  }

  const classeErrore = s.stato === 'errore' ? ' mobile-update-errore' : '';
  corpo.innerHTML = `
    <div class="mobile-update-header">
      <h3>${esc(info.titolo)}</h3>
      <p class="mobile-update-versione">Versione installata: <strong>${esc(s.version || '—')}</strong></p>
    </div>
    <p class="mobile-update-testo${classeErrore}">${esc(info.testo)}</p>
    ${dettagli}
    ${avvisoRete}
    ${barra}
    <label class="mobile-update-canale">
      <input type="checkbox" id="mobile-update-beta" ${betaChecked} ${s.stato === 'download' || s.stato === 'verifica' ? 'disabled' : ''} />
      <span>Includi versioni beta (pre-release)</span>
    </label>
    <div class="mobile-update-azioni">${azioni}</div>
  `;

  const toggle = corpo.querySelector('#mobile-update-beta');
  if (toggle) {
    toggle.addEventListener('change', () => {
      inviaComando({ op: 'update:setChannel', includiBeta: toggle.checked });
    });
  }
  corpo.querySelectorAll('[data-upd-act]').forEach((el) => {
    el.addEventListener('click', () => {
      const act = el.getAttribute('data-upd-act');
      if (act === 'chiudi') chiudiModaleAggiornamenti();
      else if (act === 'check') inviaComando({ op: 'update:check', manuale: true });
      else if (act === 'download') inviaComando({ op: 'update:download' });
      else if (act === 'cancel') inviaComando({ op: 'update:cancel' });
      else if (act === 'install') inviaComando({ op: 'update:install' });
      else if (act === 'ignore') {
        inviaComando({ op: 'update:ignore', version: disp?.version || '' });
        chiudiModaleAggiornamenti();
      }
    });
  });
}

export function apriModaleAggiornamenti({ controlla = false } = {}) {
  const ov = $('#mobile-update-overlay');
  if (!ov) return;
  modaleAperta = true;
  ov.classList.remove('hidden');
  aggiornaBanner();
  if (statoCorrente) disegnaModale();
  if (controlla && !['download', 'verifica', 'pronto', 'permesso_richiesto'].includes(statoCorrente?.stato)) {
    inviaComando({ op: 'update:check', manuale: true });
  } else if (!statoCorrente) {
    inviaComando({ op: 'update:state' });
  }
}

export function chiudiModaleAggiornamenti() {
  const ov = $('#mobile-update-overlay');
  if (ov) ov.classList.add('hidden');
  modaleAperta = false;
  aggiornaBanner();
}

export function initMobileUpdates() {
  if (inizializzato || !haPonteMobile()) return false;
  inizializzato = true;

  const btn = $('#btn-updates');
  if (btn) {
    btn.classList.remove('hidden');
    btn.addEventListener('click', () => apriModaleAggiornamenti({ controlla: true }));
  }

  const chiudi = $('#mobile-update-close');
  if (chiudi) chiudi.addEventListener('click', chiudiModaleAggiornamenti);

  const ov = $('#mobile-update-overlay');
  if (ov) ov.addEventListener('click', (e) => { if (e.target === ov) chiudiModaleAggiornamenti(); });

  const bannerDettagli = $('#mobile-update-banner-open');
  if (bannerDettagli) bannerDettagli.addEventListener('click', () => apriModaleAggiornamenti({ controlla: false }));

  const bannerIgnora = $('#mobile-update-banner-ignore');
  if (bannerIgnora) {
    bannerIgnora.addEventListener('click', () => {
      if (statoCorrente?.disponibile?.version) {
        inviaComando({ op: 'update:ignore', version: statoCorrente.disponibile.version });
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modaleAperta) chiudiModaleAggiornamenti();
  });

  window.__codedbUpdateEvent = (stato) => {
    statoCorrente = stato;
    if (modaleAperta) disegnaModale();
    aggiornaBanner();
  };

  inviaComando({ op: 'update:state' });
  setTimeout(() => inviaComando({ op: 'update:check', manuale: false }), RITARDO_AVVIO_MS);
  return true;
}
