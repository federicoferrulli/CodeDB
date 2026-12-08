'use strict';

const { randomUUID } = require('crypto');

const STATI_ATTIVI = new Set(['in_coda', 'in_corso', 'in_pausa']);
const STATI_TERMINALI = new Set(['completato', 'fallito', 'annullato']);

function errorePausa() {
  const err = new Error('Trasferimento messo in pausa.');
  err.code = 'TRANSFER_PAUSED';
  return err;
}

function erroreAnnullamento() {
  const err = new Error('Trasferimento annullato.');
  err.code = 'TRANSFER_CANCELLED';
  return err;
}

function isTransferPausedError(err) {
  return Boolean(err && err.code === 'TRANSFER_PAUSED');
}

function isTransferCancelledError(err) {
  return Boolean(err && (err.code === 'TRANSFER_CANCELLED' || err.code === 'IMPORT_ABORTED'));
}

function copiaOggetto(val) {
  if (!val || typeof val !== 'object') return val ?? null;
  if (Array.isArray(val)) return val.map(copiaOggetto);
  return { ...val };
}

/**
 * Gestore unificato dei trasferimenti (coda, parallelismo controllato per
 * destinazione, pausa/ripresa cooperativa con checkpoint, velocità ed ETA).
 */
function createTransferManager({
  maxConcurrent = 3,
  id = randomUUID,
  now = () => Date.now(),
  throttleMs = 200,
  retentionMs = 24 * 60 * 60 * 1000,
  scheduleTimer = (fn, ms) => setTimeout(fn, ms),
  clearScheduledTimer = (t) => clearTimeout(t),
} = {}) {
  let limit = Math.max(1, Number(maxConcurrent) || 3);
  const jobs = new Map();
  const order = [];
  const subscribers = new Set();
  const pendingNotify = new Map();
  let closed = false;

  function vistaPubblica(job) {
    return {
      id: job.id,
      kind: job.kind,
      ownerId: job.ownerId,
      actorId: job.actorId,
      tabId: job.tabId || null,
      connection: job.connection || null,
      db: job.db || null,
      coll: job.coll || null,
      targetKey: job.targetKey || null,
      label: job.label || '',
      format: job.format || null,
      status: job.status,
      phase: job.phase || null,
      pausable: job.pausable !== false,
      confirmCancelNeeded: job.confirmCancelNeeded === true && (job.rows > 0 || job.bytes > 0),
      rows: job.rows || 0,
      totalRows: job.totalRows != null ? job.totalRows : null,
      bytes: job.bytes || 0,
      totalBytes: job.totalBytes != null ? job.totalBytes : null,
      speedRowsPerSec: job.speedRowsPerSec || 0,
      speedBytesPerSec: job.speedBytesPerSec || 0,
      etaSec: job.etaSec != null ? job.etaSec : null,
      currentObject: job.currentObject || null,
      snapshotSpezzato: job.snapshotSpezzato === true,
      warnings: job.warnings.slice(),
      summary: job.summary ? { ...job.summary } : null,
      error: job.error || null,
      artifact: job.artifact ? { ...job.artifact } : null,
      importOperationId: job.importOperationId || null,
      canRetry: job.status === 'fallito',
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
    };
  }

  function notificaSubito(job, tipo = 'update') {
    const entry = pendingNotify.get(job.id);
    if (entry) {
      clearScheduledTimer(entry.timer);
      pendingNotify.delete(job.id);
    }
    const payload = { type: tipo, job: vistaPubblica(job) };
    for (const fn of subscribers) {
      try { fn(payload); } catch { /* osservatore best-effort */ }
    }
  }

  function notificaConThrottle(job) {
    if (throttleMs <= 0) {
      notificaSubito(job, 'update');
      return;
    }
    const existing = pendingNotify.get(job.id);
    if (existing) return;
    const timer = scheduleTimer(() => {
      pendingNotify.delete(job.id);
      if (jobs.has(job.id)) notificaSubito(job, 'update');
    }, throttleMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    pendingNotify.set(job.id, { timer });
  }

  function appartiene(job, ownerId, actorId = null) {
    if (ownerId != null && job.ownerId !== ownerId) return false;
    if (actorId != null && job.actorId !== actorId) return false;
    return true;
  }

  function requireJob(jobId, ownerId, actorId = null) {
    const job = jobs.get(String(jobId));
    if (!job || !appartiene(job, ownerId, actorId)) {
      throw new Error('Trasferimento non trovato.');
    }
    return job;
  }

  function aggiornaVelocita(job, deltaRows, deltaBytes, elapsedMs) {
    if (elapsedMs <= 0) return;
    const sec = elapsedMs / 1000;
    const alpha = 0.35;
    if (deltaRows >= 0) {
      const istRows = deltaRows / sec;
      job.speedRowsPerSec = job.speedRowsPerSec > 0
        ? Math.round(alpha * istRows + (1 - alpha) * job.speedRowsPerSec)
        : Math.round(istRows);
    }
    if (deltaBytes >= 0) {
      const istBytes = deltaBytes / sec;
      job.speedBytesPerSec = job.speedBytesPerSec > 0
        ? Math.round(alpha * istBytes + (1 - alpha) * job.speedBytesPerSec)
        : Math.round(istBytes);
    }
    if (job.totalRows != null && job.totalRows > job.rows && job.speedRowsPerSec > 0) {
      job.etaSec = Math.max(1, Math.round((job.totalRows - job.rows) / job.speedRowsPerSec));
    } else if (job.totalBytes != null && job.totalBytes > job.bytes && job.speedBytesPerSec > 0) {
      job.etaSec = Math.max(1, Math.round((job.totalBytes - job.bytes) / job.speedBytesPerSec));
    } else {
      job.etaSec = null;
    }
  }

  function creaControllo(job) {
    return {
      isPaused: () => job.pauseRequested === true,
      isCancelled: () => job.cancelRequested === true,
      throwIfStopped: () => {
        if (job.cancelRequested) throw erroreAnnullamento();
        if (job.pauseRequested) throw errorePausa();
      },
      waitOrYield: () => new Promise((resolve) => setImmediate(resolve)),
      waitWhilePaused: async () => {
        if (job.cancelRequested) throw erroreAnnullamento();
        if (!job.pauseRequested) return;
        const prevPhase = job.phase;
        job.status = 'in_pausa';
        job.phase = 'in_pausa';
        job.speedRowsPerSec = 0;
        job.speedBytesPerSec = 0;
        job.etaSec = null;
        notificaSubito(job);
        await new Promise((resolve) => {
          job._resumeWaiter = resolve;
        });
        job._resumeWaiter = null;
        if (job.cancelRequested) throw erroreAnnullamento();
        if (job.status === 'in_pausa') {
          job.status = 'in_corso';
          job.phase = prevPhase;
          job._runStartedAt = now();
          job._lastProgressAt = job._runStartedAt;
          notificaSubito(job);
        }
      },
      setPausable: (val) => {
        const next = Boolean(val);
        if (job.pausable !== next) {
          job.pausable = next;
          notificaSubito(job);
        }
      },
      saveCheckpoint: (cp) => {
        job.checkpoint = cp ? { ...cp } : null;
      },
      getCheckpoint: () => (job.checkpoint ? { ...job.checkpoint } : null),
      addWarning: (msg) => {
        if (msg && !job.warnings.includes(msg)) {
          job.warnings.push(String(msg));
          notificaSubito(job);
        }
      },
      updateProgress: (patch = {}) => {
        const adesso = now();
        const prevRows = job.rows || 0;
        const prevBytes = job.bytes || 0;
        const deltaMs = adesso - (job._lastProgressAt || job._runStartedAt || adesso);
        if (patch.rows != null) job.rows = Math.max(0, Number(patch.rows) || 0);
        if (patch.totalRows !== undefined) job.totalRows = patch.totalRows != null ? Number(patch.totalRows) : null;
        if (patch.bytes != null) job.bytes = Math.max(0, Number(patch.bytes) || 0);
        if (patch.totalBytes !== undefined) job.totalBytes = patch.totalBytes != null ? Number(patch.totalBytes) : null;
        if (patch.phase !== undefined) job.phase = patch.phase;
        if (patch.currentObject !== undefined) job.currentObject = patch.currentObject;
        if (patch.pausable !== undefined) job.pausable = Boolean(patch.pausable);
        if (patch.snapshotSpezzato === true) job.snapshotSpezzato = true;
        if (patch.summary !== undefined) job.summary = patch.summary ? { ...patch.summary } : job.summary;
        if (patch.importOperationId !== undefined) job.importOperationId = patch.importOperationId;
        if (patch.warning) {
          if (!job.warnings.includes(patch.warning)) job.warnings.push(String(patch.warning));
        }
        if (deltaMs >= 150) {
          aggiornaVelocita(job, job.rows - prevRows, job.bytes - prevBytes, deltaMs);
          job._lastProgressAt = adesso;
        }
        notificaConThrottle(job);
      },
    };
  }

  function programmaRetention(job) {
    if (!Number.isFinite(retentionMs) || retentionMs <= 0) return;
    if (job._retentionTimer) clearScheduledTimer(job._retentionTimer);
    job._retentionTimer = scheduleTimer(() => {
      job._retentionTimer = null;
      if (jobs.get(job.id) === job && STATI_TERMINALI.has(job.status)) {
        eseguiCleanup(job);
        jobs.delete(job.id);
        const idx = order.indexOf(job.id);
        if (idx >= 0) order.splice(idx, 1);
        notificaSubito(job, 'removed');
      }
    }, retentionMs);
    if (job._retentionTimer && typeof job._retentionTimer.unref === 'function') {
      job._retentionTimer.unref();
    }
  }

  function eseguiCleanup(job) {
    if (typeof job.onCleanup === 'function') {
      try {
        Promise.resolve(job.onCleanup(vistaPubblica(job), job.checkpoint)).catch(() => {});
      } catch { /* best-effort */ }
    }
  }

  function avviaJob(job) {
    job.status = 'in_corso';
    job.pauseRequested = false;
    job.cancelRequested = false;
    job.error = null;
    if (!job.startedAt) job.startedAt = new Date(now()).toISOString();
    job._runStartedAt = now();
    job._lastProgressAt = job._runStartedAt;
    notificaSubito(job);

    const control = creaControllo(job);
    job._promise = Promise.resolve()
      .then(() => job.runner(control))
      .then((res) => {
        const result = res || {};
        if (job.cancelRequested) {
          job.status = 'annullato';
          job.phase = 'annullato';
          job.endedAt = new Date(now()).toISOString();
          if (result.summary) job.summary = { ...result.summary };
          eseguiCleanup(job);
        } else if (job.pauseRequested) {
          job.status = 'in_pausa';
          job.phase = 'in_pausa';
          job.speedRowsPerSec = 0;
          job.speedBytesPerSec = 0;
          job.etaSec = null;
        } else {
          job.status = 'completato';
          job.phase = 'completato';
          job.endedAt = new Date(now()).toISOString();
          job.speedRowsPerSec = 0;
          job.speedBytesPerSec = 0;
          job.etaSec = 0;
          if (result.rows != null) job.rows = result.rows;
          if (result.totalRows != null) job.totalRows = result.totalRows;
          if (result.bytes != null) job.bytes = result.bytes;
          if (result.artifact !== undefined) job.artifact = result.artifact;
          if (result.summary !== undefined) job.summary = result.summary ? { ...result.summary } : job.summary;
          if (result.snapshotSpezzato) job.snapshotSpezzato = true;
          if (Array.isArray(result.warnings)) {
            for (const w of result.warnings) {
              if (w && !job.warnings.includes(w)) job.warnings.push(w);
            }
          }
          if (result.importOperationId) job.importOperationId = result.importOperationId;
          programmaRetention(job);
        }
      })
      .catch((err) => {
        if (isTransferPausedError(err) || (job.pauseRequested && !job.cancelRequested)) {
          job.status = 'in_pausa';
          job.phase = 'in_pausa';
          job.snapshotSpezzato = job.snapshotSpezzato || Boolean(job.checkpoint && job.checkpoint.snapshotSpezzato);
          job.speedRowsPerSec = 0;
          job.speedBytesPerSec = 0;
          job.etaSec = null;
          return;
        }
        if (isTransferCancelledError(err) || job.cancelRequested) {
          job.status = 'annullato';
          job.phase = 'annullato';
          job.endedAt = new Date(now()).toISOString();
          if (err && err.risultato) job.summary = { ...err.risultato };
          if (err && err.summary) job.summary = { ...err.summary };
          eseguiCleanup(job);
          programmaRetention(job);
          return;
        }
        job.status = 'fallito';
        job.phase = 'fallito';
        job.endedAt = new Date(now()).toISOString();
        job.error = (err && err.message) || 'Errore durante il trasferimento.';
        if (err && err.risultato) job.summary = { ...err.risultato };
        if (err && err.summary) job.summary = { ...err.summary };
        job.speedRowsPerSec = 0;
        job.speedBytesPerSec = 0;
        job.etaSec = null;
        programmaRetention(job);
      })
      .finally(() => {
        job._promise = null;
        notificaSubito(job);
        if (typeof job.onSettled === 'function' && STATI_TERMINALI.has(job.status)) {
          try {
            Promise.resolve(job.onSettled(vistaPubblica(job))).catch(() => {});
          } catch { /* best-effort */ }
        }
        schedule();
      });
  }

  function schedule() {
    if (closed) return;
    let attivi = 0;
    const targetAttivi = new Set();
    for (const idJob of order) {
      const job = jobs.get(idJob);
      if (job && job.status === 'in_corso') {
        attivi++;
        if (job.targetKey) targetAttivi.add(job.targetKey);
      }
    }
    if (attivi >= limit) return;

    for (const idJob of order) {
      if (attivi >= limit) break;
      const job = jobs.get(idJob);
      if (!job || job.status !== 'in_coda') continue;
      if (job.targetKey && targetAttivi.has(job.targetKey)) continue;
      if (job.targetKey) targetAttivi.add(job.targetKey);
      attivi++;
      avviaJob(job);
    }
  }

  function enqueue({
    kind,
    ownerId,
    actorId = null,
    tabId = null,
    connection = null,
    db = null,
    coll = null,
    targetKey = null,
    label = '',
    format = null,
    pausable = true,
    confirmCancelNeeded = false,
    totalRows = null,
    totalBytes = null,
    runner,
    onCancelRequest = null,
    onCleanup = null,
    onSettled = null,
  }) {
    if (closed) throw new Error('Gestore trasferimenti in chiusura.');
    if (typeof runner !== 'function') throw new Error('Runner del trasferimento mancante.');
    const jobId = String(id());
    const job = {
      id: jobId,
      kind,
      ownerId: ownerId != null ? String(ownerId) : 'local',
      actorId: actorId != null ? String(actorId) : null,
      tabId,
      connection,
      db,
      coll,
      targetKey: targetKey || (connection && db ? `${connection}::${db}` : null),
      label,
      format,
      status: 'in_coda',
      phase: 'in_coda',
      pausable: Boolean(pausable),
      confirmCancelNeeded: Boolean(confirmCancelNeeded),
      rows: 0,
      totalRows,
      bytes: 0,
      totalBytes,
      speedRowsPerSec: 0,
      speedBytesPerSec: 0,
      etaSec: null,
      currentObject: null,
      snapshotSpezzato: false,
      warnings: [],
      summary: null,
      error: null,
      artifact: null,
      importOperationId: null,
      checkpoint: null,
      pauseRequested: false,
      cancelRequested: false,
      createdAt: new Date(now()).toISOString(),
      startedAt: null,
      endedAt: null,
      runner,
      onCancelRequest,
      onCleanup,
      onSettled,
      _promise: null,
      _retentionTimer: null,
    };
    jobs.set(jobId, job);
    order.push(jobId);
    notificaSubito(job, 'created');
    schedule();
    return vistaPubblica(job);
  }

  function pause(jobId, ownerId, actorId = null) {
    const job = requireJob(jobId, ownerId, actorId);
    if (job.status === 'in_pausa') return vistaPubblica(job);
    if (!STATI_ATTIVI.has(job.status)) throw new Error('Il trasferimento è già terminato.');
    if (!job.pausable) throw new Error('Questo trasferimento non può essere messo in pausa in questa fase.');
    if (job.status === 'in_coda') {
      job.status = 'in_pausa';
      job.phase = 'in_pausa';
      notificaSubito(job);
      return vistaPubblica(job);
    }
    job.pauseRequested = true;
    job.phase = 'pausa_in_corso';
    notificaSubito(job);
    return vistaPubblica(job);
  }

  function resume(jobId, ownerId, actorId = null) {
    const job = requireJob(jobId, ownerId, actorId);
    if (job.status === 'in_pausa' && typeof job._resumeWaiter === 'function') {
      job.pauseRequested = false;
      job.status = 'in_corso';
      job._runStartedAt = now();
      job._lastProgressAt = job._runStartedAt;
      const wake = job._resumeWaiter;
      job._resumeWaiter = null;
      notificaSubito(job);
      wake();
      return vistaPubblica(job);
    }
    if (job.status === 'in_corso') {
      job.pauseRequested = false;
      notificaSubito(job);
      return vistaPubblica(job);
    }
    if (job.status === 'in_coda') return vistaPubblica(job);
    if (job.status !== 'in_pausa') throw new Error('Il trasferimento non è in pausa.');
    job.pauseRequested = false;
    job.status = 'in_coda';
    job.phase = 'in_coda';
    notificaSubito(job);
    schedule();
    return vistaPubblica(job);
  }

  function pauseAll(ownerId, actorId = null) {
    const aggiornati = [];
    for (const idJob of order) {
      const job = jobs.get(idJob);
      if (!job || !appartiene(job, ownerId, actorId)) continue;
      if ((job.status === 'in_coda' || job.status === 'in_corso') && job.pausable) {
        aggiornati.push(pause(job.id, ownerId, actorId));
      }
    }
    return aggiornati;
  }

  function resumeAll(ownerId, actorId = null) {
    const aggiornati = [];
    for (const idJob of order) {
      const job = jobs.get(idJob);
      if (!job || !appartiene(job, ownerId, actorId)) continue;
      if (job.status === 'in_pausa' || (job.status === 'in_corso' && job.pauseRequested)) {
        aggiornati.push(resume(job.id, ownerId, actorId));
      }
    }
    return aggiornati;
  }

  function cancel(jobId, ownerId, actorId = null) {
    const job = requireJob(jobId, ownerId, actorId);
    if (STATI_TERMINALI.has(job.status)) return vistaPubblica(job);
    job.cancelRequested = true;
    job.pauseRequested = false;
    if (typeof job._resumeWaiter === 'function') {
      const wake = job._resumeWaiter;
      job._resumeWaiter = null;
      job.phase = 'annullamento';
      if (typeof job.onCancelRequest === 'function') {
        try { job.onCancelRequest(vistaPubblica(job)); } catch { /* best-effort */ }
      }
      notificaSubito(job);
      wake();
      return vistaPubblica(job);
    }
    if (job.status === 'in_coda' || job.status === 'in_pausa') {
      job.status = 'annullato';
      job.phase = 'annullato';
      job.endedAt = new Date(now()).toISOString();
      eseguiCleanup(job);
      programmaRetention(job);
      notificaSubito(job);
      if (typeof job.onSettled === 'function') {
        try { Promise.resolve(job.onSettled(vistaPubblica(job))).catch(() => {}); } catch { /* best-effort */ }
      }
      schedule();
      return vistaPubblica(job);
    }
    job.phase = 'annullamento';
    if (typeof job.onCancelRequest === 'function') {
      try { job.onCancelRequest(vistaPubblica(job)); } catch { /* best-effort */ }
    }
    notificaSubito(job);
    return vistaPubblica(job);
  }

  function retry(jobId, ownerId, actorId = null) {
    const job = requireJob(jobId, ownerId, actorId);
    if (job.status !== 'fallito') throw new Error('Solo i trasferimenti falliti possono essere riprovati.');
    if (job._retentionTimer) {
      clearScheduledTimer(job._retentionTimer);
      job._retentionTimer = null;
    }
    job.status = 'in_coda';
    job.phase = 'in_coda';
    job.error = null;
    job.endedAt = null;
    job.pauseRequested = false;
    job.cancelRequested = false;
    notificaSubito(job);
    schedule();
    return vistaPubblica(job);
  }

  function remove(jobId, ownerId, actorId = null) {
    const job = requireJob(jobId, ownerId, actorId);
    if (!STATI_TERMINALI.has(job.status)) {
      throw new Error('Annulla il trasferimento prima di rimuoverlo dalla lista.');
    }
    if (job._retentionTimer) {
      clearScheduledTimer(job._retentionTimer);
      job._retentionTimer = null;
    }
    eseguiCleanup(job);
    jobs.delete(job.id);
    const idx = order.indexOf(job.id);
    if (idx >= 0) order.splice(idx, 1);
    notificaSubito(job, 'removed');
    return { ok: true, id: job.id };
  }

  function clearCompleted(ownerId, actorId = null) {
    const rimossi = [];
    for (const idJob of [...order]) {
      const job = jobs.get(idJob);
      if (!job || !appartiene(job, ownerId, actorId)) continue;
      if (STATI_TERMINALI.has(job.status)) {
        remove(job.id, ownerId, actorId);
        rimossi.push(job.id);
      }
    }
    return rimossi;
  }

  function list(ownerId, actorId = null) {
    return order
      .map((idJob) => jobs.get(idJob))
      .filter((job) => job && appartiene(job, ownerId, actorId))
      .map(vistaPubblica);
  }

  function get(jobId, ownerId, actorId = null) {
    return vistaPubblica(requireJob(jobId, ownerId, actorId));
  }

  function hasActiveForTab(tabId, ownerId, actorId = null) {
    if (!tabId) return false;
    for (const job of jobs.values()) {
      if (!appartiene(job, ownerId, actorId)) continue;
      if (job.tabId === tabId && STATI_ATTIVI.has(job.status)) return true;
    }
    return false;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  }

  async function close() {
    closed = true;
    for (const entry of pendingNotify.values()) clearScheduledTimer(entry.timer);
    pendingNotify.clear();
    const promises = [];
    for (const job of jobs.values()) {
      if (job._retentionTimer) {
        clearScheduledTimer(job._retentionTimer);
        job._retentionTimer = null;
      }
      if (job.status === 'in_corso') {
        job.cancelRequested = true;
        if (typeof job.onCancelRequest === 'function') {
          try { job.onCancelRequest(vistaPubblica(job)); } catch { /* best-effort */ }
        }
        if (job._promise) promises.push(job._promise);
      }
    }
    await Promise.allSettled(promises);
    jobs.clear();
    order.length = 0;
  }

  return {
    enqueue,
    pause,
    resume,
    pauseAll,
    resumeAll,
    cancel,
    retry,
    remove,
    clearCompleted,
    list,
    get,
    hasActiveForTab,
    subscribe,
    close,
    aggiornaLimiti({ maxConcurrent: next } = {}) {
      if (next != null) limit = Math.max(1, Number(next) || 3);
      drain();
    },
  };
}

module.exports = {
  createTransferManager,
  errorePausa,
  erroreAnnullamento,
  isTransferPausedError,
  isTransferCancelledError,
  copiaOggetto,
};
