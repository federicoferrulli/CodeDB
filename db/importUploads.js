'use strict';

const { randomUUID } = require('crypto');

const { creaLettoreCodedbJson } = require('./artefattoStreaming');
const { creaLettoreSql } = require('./importSql');
const { congela } = require('./pianoComune');

function createImportUploadRegistry({
  id = randomUUID,
  now = () => Date.now(),
  ttlMs = 30 * 60 * 1000,
  maxBytes = Number(process.env.CODEDB_MAX_IMPORT_BYTES) || 64 * 1024 * 1024,
  maxChunkBytes = 2 * 1024 * 1024,
  maxActive = Number(process.env.CODEDB_MAX_IMPORT_UPLOADS) || 4,
  maxPerOwner = Number(process.env.CODEDB_MAX_IMPORT_UPLOADS_PER_OWNER) || 2,
  maxTotalBytes = Number(process.env.CODEDB_MAX_IMPORT_TOTAL_BYTES) || maxBytes,
  schedule = (fn, ms) => setTimeout(fn, ms),
  unschedule = (timer) => clearTimeout(timer),
} = {}) {
  const uploads = new Map();

  function discard(key) {
    const upload = uploads.get(String(key));
    if (!upload) return;
    if (upload.timer) unschedule(upload.timer);
    upload.chunks.length = 0;
    upload.artifact = null;
    uploads.delete(String(key));
  }

  function arm(key, upload) {
    if (upload.timer) unschedule(upload.timer);
    upload.timer = schedule(() => discard(key), ttlMs);
    if (upload.timer && typeof upload.timer.unref === 'function') upload.timer.unref();
  }

  function purge() {
    const threshold = now() - ttlMs;
    for (const [key, upload] of uploads) {
      if (upload.touchedAt < threshold) discard(key);
    }
  }

  function owned(uploadId, ownerId, actorId = null) {
    purge();
    const upload = uploads.get(String(uploadId));
    if (!upload || upload.ownerId !== ownerId || (actorId != null && upload.actorId !== actorId)) {
      throw new Error('Caricamento artefatto non trovato.');
    }
    upload.touchedAt = now();
    arm(String(uploadId), upload);
    return upload;
  }

  function totalBytes() {
    return [...uploads.values()].reduce((sum, upload) => sum + upload.bytes, 0);
  }

  function open(ownerId, actorId, format, dbType, runId = null) {
    purge();
    if (uploads.size >= maxActive) throw new Error('Troppi caricamenti di import contemporanei.');
    const ownerUploads = [...uploads.values()].filter((upload) => upload.ownerId === ownerId).length;
    if (ownerUploads >= maxPerOwner) throw new Error('Troppi caricamenti di import contemporanei per questo account.');
    const uploadId = String(id());
    const upload = {
      ownerId, actorId, format, dbType, runId, chunks: [], nextIndex: 0, bytes: 0, artifact: null, touchedAt: now(), timer: null,
    };
    uploads.set(uploadId, upload);
    arm(uploadId, upload);
    return { uploadId, maxChunkBytes, maxBytes };
  }

  return {
    close() {
      for (const key of uploads.keys()) discard(key);
    },
    start(ownerId, actorId = null, { format = 'codedb-json', dbType = null } = {}) {
      if (!['codedb-json', 'sql'].includes(format)) throw new Error('Formato di import non supportato.');
      if (format === 'sql' && !['mysql', 'postgresql'].includes(dbType)) throw new Error('Il dump SQL richiede una connessione SQL.');
      return open(ownerId, actorId, format, dbType);
    },
    startScript(ownerId, session, runId) {
      if (runId) {
        purge();
        for (const [uploadId, upload] of uploads) {
          if (upload.runId === runId && upload.actorId === session && upload.ownerId === ownerId) {
            owned(uploadId, ownerId, session);
            return { uploadId, maxChunkBytes, maxBytes };
          }
        }
      }
      return open(ownerId, session, 'script', null, runId);
    },
    takeScript(uploadId, ownerId, session, expectedBytes) {
      const upload = owned(uploadId, ownerId, session);
      if (upload.format !== 'script' || !upload.bytes || expectedBytes !== upload.bytes) {
        throw new Error('Il caricamento dello script è incompleto.');
      }
      const text = upload.chunks.join('');
      discard(uploadId);
      return text;
    },
    closeScriptSession(session) {
      for (const [key, upload] of uploads) if (upload.actorId === session) discard(key);
    },
    append(uploadId, ownerId, index, chunk, actorId = null) {
      const upload = owned(uploadId, ownerId, actorId);
      if (upload.artifact) throw new Error('Il caricamento artefatto e gia stato completato.');
      if (upload.runId && Number.isInteger(index) && index >= 0 && index < upload.nextIndex && upload.chunks[index] === chunk) {
        return { uploadId: String(uploadId), nextIndex: upload.nextIndex, bytes: upload.bytes };
      }
      if (Number(index) !== upload.nextIndex) throw new Error(`Blocco fuori sequenza: atteso ${upload.nextIndex}.`);
      // Oltre al budget dei byte limita la memoria delle singole voci: il client
      // invia 512 Ki caratteri per frammento (al massimo 129 per uno script).
      if (upload.format === 'script' && upload.nextIndex >= 256) throw new Error('Troppi frammenti per una singola istruzione SQL.');
      if (typeof chunk !== 'string') throw new Error('Il blocco dell artefatto deve essere testo.');
      const bytes = Buffer.byteLength(chunk, 'utf8');
      if (bytes > maxChunkBytes) throw new Error(`Blocco troppo grande: massimo ${maxChunkBytes} byte.`);
      if (upload.bytes + bytes > maxBytes) throw new Error(`Artefatto troppo grande: massimo ${maxBytes} byte.`);
      if (totalBytes() + bytes > maxTotalBytes) {
        throw new Error(`Quota complessiva dei caricamenti superata: massimo ${maxTotalBytes} byte.`);
      }
      upload.chunks.push(chunk);
      upload.bytes += bytes;
      upload.nextIndex++;
      return { uploadId: String(uploadId), nextIndex: upload.nextIndex, bytes: upload.bytes };
    },
    /**
     * Ricompone l'artefatto dai blocchi ricevuti.
     *
     * Non con `chunks.join('')` più `JSON.parse`: quella via tiene in memoria
     * DUE copie intere del file nello stesso istante — la stringa unita e
     * l'oggetto che ne esce — mentre i blocchi originali non sono ancora stati
     * liberati. Su un artefatto da mezzo giga è il punto in cui il server
     * muore, ed è il limite che §2 del piano registra: un trasferimento a
     * blocchi che finisce in una stringa unica non limita la memoria, la
     * sposta.
     *
     * Il lettore incrementale (`db/artefattoStreaming.js`) consuma un blocco
     * alla volta — e ogni blocco consumato viene LASCIATO ANDARE subito, che è
     * l'unica ragione per cui la copia in più sparisce davvero — tenendo
     * soltanto l'involucro e i documenti man mano che li riconosce. Porta con
     * sé anche i suoi tetti (involucro e singolo documento), che si applicano
     * DURANTE la lettura invece che dopo.
     */
    finish(uploadId, ownerId, normalize, actorId = null) {
      const upload = owned(uploadId, ownerId, actorId);
      if (!upload.artifact) {
        try {
          const gruppi = [];
          const lettore = upload.format === 'sql' ? creaLettoreSql({ dbType: upload.dbType }) : creaLettoreCodedbJson({
            // I documenti si raccolgono per POSIZIONE, nell'ordine in cui i
            // rispettivi `docs` si aprono: è lo stesso ordine dell'involucro.
            // Per nome non si potrebbe — un nome può mancare o ripetersi.
            onCollection: () => { gruppi.push([]); },
            onDocumento: (_nome, testo) => { gruppi[gruppi.length - 1].push(JSON.parse(testo)); },
          });
          for (let i = 0; i < upload.chunks.length; i += 1) {
            lettore.scrivi(upload.chunks[i]);
            upload.chunks[i] = null; // consumato: non deve sopravvivere al proprio uso
          }
          upload.chunks = [];
          const parsed = lettore.fine();
          const collections = Array.isArray(parsed.collections) ? parsed.collections : [];
          if (upload.format !== 'sql') for (let i = 0; i < collections.length; i += 1) collections[i].docs = gruppi[i] || [];
          upload.artifact = congela(normalize ? normalize(parsed) : parsed);
        } catch (err) {
          discard(uploadId);
          throw new Error(`File di import non valido: ${err.message}`);
        }
        upload.chunks = [];
      }
      return upload.artifact;
    },
    get(uploadId, ownerId, actorId = null) {
      const upload = owned(uploadId, ownerId, actorId);
      if (!upload.artifact) throw new Error('Il caricamento artefatto non e ancora completo.');
      return upload.artifact;
    },
    remove(uploadId, ownerId, actorId = null) {
      owned(uploadId, ownerId, actorId);
      discard(String(uploadId));
    },
    aggiornaLimiti(next = {}) {
      if (next.maxBytes != null) maxBytes = Number(next.maxBytes) || 64 * 1024 * 1024;
      if (next.maxActive != null) maxActive = Number(next.maxActive) || 4;
      if (next.maxPerOwner != null) maxPerOwner = Number(next.maxPerOwner) || 2;
      if (next.maxTotalBytes != null) maxTotalBytes = Number(next.maxTotalBytes) || maxBytes;
    },
  };
}

module.exports = { createImportUploadRegistry };
