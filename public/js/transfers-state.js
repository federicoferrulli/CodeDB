'use strict';

const PRIORITA_STATO = {
  in_corso: 0,
  in_coda: 1,
  in_pausa: 2,
  fallito: 3,
  annullato: 4,
  completato: 5,
};

const FASI_IMPORT_DB = {
  accettata: 'Preparazione…',
  validazione: 'Validazione piano…',
  destinazione: 'Controllo destinazione…',
  recupero: 'Copia di recupero…',
  staging: 'Creazione staging…',
  applicazione: 'Caricamento dati…',
  verifica_staging: 'Verifica staging…',
  promozione: 'Promozione destinazione…',
  verifica_finale: 'Verifica finale…',
  rollback: 'Ripristino originale…',
};

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRows(rows) {
  const n = Number(rows);
  if (!Number.isFinite(n) || n < 0) return '0';
  return Math.round(n).toLocaleString('it-IT');
}

export function formatEta(sec) {
  const s = Number(sec);
  if (!Number.isFinite(s) || s <= 0) return '';
  if (s < 60) return `~${Math.ceil(s)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  if (m < 60) return rem > 0 ? `~${m}m ${rem}s` : `~${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `~${h}h ${rm}m` : `~${h}h`;
}

export function formatSpeed(job) {
  if (!job || job.status !== 'in_corso') return '';
  if (job.speedBytesPerSec > 0) return `${formatBytes(job.speedBytesPerSec)}/s`;
  if (job.speedRowsPerSec > 0) return `${formatRows(job.speedRowsPerSec)} righe/s`;
  return '';
}

export function statusLabel(job) {
  if (!job) return '';
  if (job.status === 'in_corso') {
    if (job.phase === 'pausa_in_corso') return 'Messa in pausa…';
    if (job.phase === 'annullamento') return 'Annullamento…';
    if (job.kind === 'import-database' && FASI_IMPORT_DB[job.phase]) {
      return FASI_IMPORT_DB[job.phase];
    }
    return 'In corso';
  }
  const map = {
    in_coda: 'In coda',
    in_pausa: 'In pausa',
    completato: 'Completato',
    fallito: 'Errore',
    annullato: 'Annullato',
  };
  return map[job.status] || job.status;
}

export function transferPercent(job) {
  if (!job) return null;
  if (job.status === 'completato') return 100;
  if (job.totalRows != null && job.totalRows > 0) {
    return Math.min(100, Math.max(0, Math.round(((job.rows || 0) / job.totalRows) * 100)));
  }
  if (job.totalBytes != null && job.totalBytes > 0) {
    return Math.min(100, Math.max(0, Math.round(((job.bytes || 0) / job.totalBytes) * 100)));
  }
  return null;
}

export function sortTransfers(list = []) {
  return [...list].sort((a, b) => {
    const pa = PRIORITA_STATO[a.status] ?? 99;
    const pb = PRIORITA_STATO[b.status] ?? 99;
    if (pa !== pb) return pa - pb;
    const ta = new Date(a.createdAt || 0).getTime();
    const tb = new Date(b.createdAt || 0).getTime();
    return tb - ta;
  });
}

export function isActiveStatus(status) {
  return status === 'in_coda' || status === 'in_corso' || status === 'in_pausa';
}

export function hasActiveForTab(list = [], tabId) {
  if (!tabId) return false;
  return list.some((job) => job.tabId === tabId && isActiveStatus(job.status));
}

export function aggregateHeader(list = []) {
  let inCorso = 0;
  let inCoda = 0;
  let inPausa = 0;
  let falliti = 0;
  let completati = 0;
  let pausabili = 0;
  let riprendibili = 0;
  let terminali = 0;
  let sumPct = 0;
  let countedPct = 0;

  for (const job of list) {
    if (job.status === 'in_corso') {
      inCorso++;
      if (job.pausable !== false) pausabili++;
      const pct = transferPercent(job);
      if (pct != null) { sumPct += pct; countedPct++; }
    } else if (job.status === 'in_coda') {
      inCoda++;
      if (job.pausable !== false) pausabili++;
    } else if (job.status === 'in_pausa') {
      inPausa++;
      riprendibili++;
    } else if (job.status === 'fallito') {
      falliti++;
      terminali++;
    } else if (job.status === 'completato') {
      completati++;
      terminali++;
    } else if (job.status === 'annullato') {
      terminali++;
    }
  }

  let title = 'Trasferimenti';
  if (inCorso > 0) {
    title = inCorso === 1 ? '1 trasferimento in corso' : `${inCorso} trasferimenti in corso`;
    if (inCoda > 0) title += ` · ${inCoda} in coda`;
  } else if (inCoda > 0) {
    title = inCoda === 1 ? '1 trasferimento in coda' : `${inCoda} trasferimenti in coda`;
  } else if (inPausa > 0) {
    title = inPausa === 1 ? '1 trasferimento in pausa' : `${inPausa} trasferimenti in pausa`;
  } else if (falliti > 0) {
    title = falliti === 1 ? '1 trasferimento non riuscito' : `${falliti} trasferimenti non riusciti`;
  } else if (completati > 0) {
    title = completati === 1 ? '1 trasferimento completato' : `${completati} trasferimenti completati`;
  }

  return {
    title,
    hasActive: inCorso + inCoda + inPausa > 0,
    hasAny: list.length > 0,
    canPauseAll: pausabili > 0,
    canResumeAll: riprendibili > 0,
    canClearCompleted: terminali > 0,
    globalPercent: countedPct > 0 ? Math.round(sumPct / countedPct) : null,
  };
}
