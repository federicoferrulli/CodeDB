'use strict';

const crypto = require('crypto');
const { esportaDatabase } = require('./databaseExport');
const { isTransferPausedError } = require('./transferManager');

// Riusa l'archivio HTTP: quote, checksum, pubblicazione atomica e download con
// Range restano gli stessi. Nessun file parziale viene offerto al browser.
async function creaFileExport({ archivio, ownerId, actorId, control = null, ...options }) {
  const cp = control?.getCheckpoint?.() || null;
  const opened = cp?.uploadId
    ? { uploadId: cp.uploadId, maxChunkBytes: cp.maxChunkBytes || 1024 * 1024 }
    : archivio.avvia(ownerId, actorId, { esportazione: true });
  const hash = cp?.hash || crypto.createHash('sha256');
  const size = Math.min(opened.maxChunkBytes, 1024 * 1024);
  let pending = [], buffered = 0, offset = cp?.offset || 0;
  const flush = async () => {
    if (!buffered) return;
    const contenuto = Buffer.concat(pending, buffered);
    await archivio.aggiungi(opened.uploadId, ownerId, { offset, contenuto, attore: actorId });
    hash.update(contenuto);
    offset += contenuto.length;
    pending = []; buffered = 0;
    control?.updateProgress?.({ bytes: offset });
    await new Promise(resolve => setImmediate(resolve));
  };
  try {
    const result = await esportaDatabase({ ...options, control, write: async text => {
      const bytes = Buffer.from(text);
      for (let start = 0; start < bytes.length;) {
        const part = bytes.subarray(start, start + Math.min(size - buffered, bytes.length - start));
        pending.push(part); buffered += part.length; start += part.length;
        if (buffered === size) await flush();
      }
    } });
    await flush();
    if (options.check) options.check();
    const estensione = { 'codedb-json': 'codedb.json', sql: 'sql', mongosh: 'mongosh.js' }[options.plan.formato];
    const manifest = await archivio.finalizza(opened.uploadId, ownerId, {
      dimensioneAttesa: offset, digestAtteso: hash.digest('hex'), attore: actorId,
      check: options.check,
      nome: `${options.plan.sourceDb}.${estensione}`,
    });
    return { ...result, bytes: offset, manifest };
  } catch (err) {
    if (isTransferPausedError(err)) {
      await flush().catch(() => {});
      const dbCp = control?.getCheckpoint?.() || {};
      control?.saveCheckpoint?.({
        ...dbCp,
        uploadId: opened.uploadId,
        maxChunkBytes: opened.maxChunkBytes,
        offset,
        hash,
      });
      throw err;
    }
    try { archivio.scarta(opened.uploadId, ownerId, actorId); } catch { /* già scartato */ }
    control?.saveCheckpoint?.(null);
    throw err;
  }
}

module.exports = { creaFileExport };
