'use strict';

const crypto = require('crypto');
const { errorePausa, erroreAnnullamento, isTransferPausedError } = require('./transferManager');

const CHUNK = 500;

/**
 * Esporta una singola collection o tabella direttamente su disco tramite
 * `archivioUpload`, a blocchi di 500 righe, senza accumulare il file in RAM
 * nel browser e con pieno supporto a pausa/ripresa cooperativa.
 */
async function exportCollectionFile({
  strategy,
  db,
  coll,
  format = 'json',
  csvMode = 'sicura',
  archivio,
  ownerId,
  actorId,
  check = () => {},
  control = null,
}) {
  if (!['json', 'csv', 'sql'].includes(format)) {
    throw new Error(`Formato di export "${format}" non supportato.`);
  }
  const cp = control?.getCheckpoint?.() || null;
  const opened = cp?.uploadId
    ? { uploadId: cp.uploadId, maxChunkBytes: cp.maxChunkBytes || 1024 * 1024 }
    : archivio.avvia(ownerId, actorId, { esportazione: true });
  const hash = cp?.hash || crypto.createHash('sha256');
  const size = Math.min(opened.maxChunkBytes, 1024 * 1024);
  let pending = [];
  let buffered = 0;
  let offset = cp?.offset || 0;

  let skip = cp?.skip || 0;
  let after = cp?.after ?? null;
  let total = cp?.total ?? null;
  let headerWritten = Boolean(cp?.headerWritten);
  let anyWritten = Boolean(cp?.anyWritten);
  let rows = cp?.rows || 0;
  let snapshotSpezzato = Boolean(cp?.snapshotSpezzato);

  const flush = async () => {
    if (!buffered) return;
    const contenuto = Buffer.concat(pending, buffered);
    await archivio.aggiungi(opened.uploadId, ownerId, { offset, contenuto, attore: actorId });
    hash.update(contenuto);
    offset += contenuto.length;
    pending = [];
    buffered = 0;
    control?.updateProgress?.({ bytes: offset });
    await new Promise((resolve) => setImmediate(resolve));
  };

  const writeText = async (text) => {
    if (!text) return;
    const bytes = Buffer.from(text, 'utf8');
    for (let start = 0; start < bytes.length;) {
      const part = bytes.subarray(start, start + Math.min(size - buffered, bytes.length - start));
      pending.push(part);
      buffered += part.length;
      start += part.length;
      if (buffered === size) await flush();
    }
  };

  try {
    if (format === 'json' && !headerWritten) {
      await writeText('[\n');
      headerWritten = true;
    }

    for (;;) {
      check();
      if (control?.isCancelled?.()) throw erroreAnnullamento();
      if (control?.isPaused?.()) {
        if (rows > 0) {
          snapshotSpezzato = true;
          control.addWarning?.('Snapshot spezzato dalla pausa: i dati esportati potrebbero riflettere scritture intermedie.');
        }
        throw errorePausa();
      }

      const res = await strategy.collectionExport(db, coll, {
        skip, after, limit: CHUNK, format, csvMode,
      });
      if (res.total != null && total == null) total = res.total;

      if (format === 'csv' && !headerWritten && res.header != null) {
        await writeText(`${res.header}\n`);
        headerWritten = true;
      }

      const lines = Array.isArray(res.lines) ? res.lines : [];
      if (lines.length) {
        if (format === 'json') {
          const prefix = anyWritten ? ',\n' : '';
          await writeText(prefix + lines.join(',\n'));
        } else {
          await writeText(lines.join('\n') + '\n');
        }
        anyWritten = true;
      }

      const count = Number(res.count != null ? res.count : lines.length);
      skip += count;
      rows += count;
      if (res.nextAfter != null) after = res.nextAfter;

      control?.updateProgress?.({
        rows,
        totalRows: total,
        bytes: offset + buffered,
        currentObject: coll,
      });

      if (count < CHUNK || (total != null && skip >= total)) break;
    }

    if (format === 'json') {
      await writeText(anyWritten ? '\n]\n' : ']\n');
    }

    await flush();
    check();
    if (control?.isCancelled?.()) throw erroreAnnullamento();

    const ext = format === 'csv' ? 'csv' : (format === 'sql' ? 'sql' : 'json');
    const manifest = await archivio.finalizza(opened.uploadId, ownerId, {
      dimensioneAttesa: offset,
      digestAtteso: hash.digest('hex'),
      attore: actorId,
      check,
      nome: `${coll}.${ext}`,
    });
    return {
      rows,
      totalRows: total != null ? total : rows,
      bytes: offset,
      snapshotSpezzato,
      manifest,
    };
  } catch (err) {
    if (isTransferPausedError(err)) {
      await flush().catch(() => {});
      control?.saveCheckpoint?.({
        uploadId: opened.uploadId,
        maxChunkBytes: opened.maxChunkBytes,
        offset,
        hash,
        skip,
        after,
        total,
        headerWritten,
        anyWritten,
        rows,
        snapshotSpezzato,
      });
      throw err;
    }
    try { archivio.scarta(opened.uploadId, ownerId, actorId); } catch { /* già scartato */ }
    control?.saveCheckpoint?.(null);
    throw err;
  }
}

module.exports = { exportCollectionFile };
