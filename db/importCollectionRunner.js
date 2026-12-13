'use strict';

const { errorePausa, erroreAnnullamento } = require('./transferManager');

const DEFAULT_BATCH = 500;

/**
 * Esegue l'import di documenti/righe in una singola collection o tabella a
 * batch, con supporto a pausa/ripresa cooperativa e annullamento pulito
 * (mantiene i batch già confermati e restituisce il conteggio esatto).
 */
async function importCollectionRunner({
  strategy,
  db,
  coll,
  docs = [],
  batchSize = DEFAULT_BATCH,
  check = () => {},
  control = null,
}) {
  if (!Array.isArray(docs)) throw new Error('Dati di import non validi.');
  const cp = control?.getCheckpoint?.() || null;
  let i = cp?.nextIndex || 0;
  let inserted = cp?.inserted || 0;
  let failed = cp?.failed || 0;
  const errors = Array.isArray(cp?.errors) ? cp.errors.slice() : [];
  const total = docs.length;

  control?.updateProgress?.({
    rows: inserted + failed,
    totalRows: total,
    currentObject: coll,
    summary: { inserted, failed, total, remaining: total - i, errors: errors.slice() },
  });

  while (i < total) {
    check();
    if (control?.isCancelled?.()) {
      const err = erroreAnnullamento();
      err.summary = { inserted, failed, total, remaining: total - i, errors: errors.slice() };
      throw err;
    }
    if (control?.isPaused?.()) {
      control.saveCheckpoint?.({ nextIndex: i, inserted, failed, errors: errors.slice() });
      throw errorePausa();
    }

    const batch = docs.slice(i, i + batchSize);
    const res = await strategy.collectionImport(db, coll, { docs: batch });
    inserted += Number(res?.inserted || 0);
    failed += Number(res?.failed || 0);
    for (const e of res?.errors || []) {
      if (errors.length < 20) errors.push(e);
    }
    i += batch.length;

    control?.updateProgress?.({
      rows: inserted + failed,
      totalRows: total,
      currentObject: coll,
      summary: { inserted, failed, total, remaining: total - i, errors: errors.slice() },
    });
  }

  return {
    rows: inserted + failed,
    totalRows: total,
    summary: { inserted, failed, total, remaining: 0, errors: errors.slice() },
  };
}

module.exports = { importCollectionRunner };
