'use strict';

const path = require('path');
const { randomUUID } = require('crypto');
const { normalizzaExportDatabase } = require('../db/artefatti');
const { creaPianoImport } = require('../db/importPlan');
const { verificaImpronta } = require('../db/pianoComune');
const { createImportArtifactAdapter } = require('../db/importArtifactAdapter');
const { creaFileExport } = require('../db/exportFile');
const { exportCollectionFile } = require('../db/exportCollectionFile');
const { importCollectionRunner } = require('../db/importCollectionRunner');
const { invalidaSnapshot } = require('../db/schemaSnapshot');
const { erroreAnnullamento } = require('../db/transferManager');

function createModule({ operazioni, lock, identita, audit, dependencies }) {
  const transferManager = operazioni.transferManager;
  const liveSockets = new Set();
  const copieAttive = new WeakSet();

  function emettiAiSocketUtente(evento) {
    const job = evento && evento.job;
    if (!job) return;
    for (const ctx of liveSockets) {
      if (ctx.socket.disconnected) continue;
      const p = ctx.principal;
      if (!p) continue;
      if (String(p.ownerId) !== String(job.ownerId)) continue;
      if (job.actorId != null && String(p.id) !== String(job.actorId)) continue;
      ctx.socket.emit('transfers:update', evento);
    }
  }

  if (transferManager && typeof transferManager.subscribe === 'function') {
    transferManager.subscribe(emettiAiSocketUtente);
  }

  function registra(socketContext, lifecycle) {
    liveSockets.add(socketContext);
    socketContext.socket.on('disconnect', () => liveSockets.delete(socketContext));

    const ownerOf = () => socketContext.principal.ownerId;
    const actorOf = () => socketContext.principal.id;

    lifecycle.amministrativo('transfers:list', (_payload, cb) => {
      cb({ ok: true, transfers: transferManager.list(ownerOf(), actorOf()) });
    });

    lifecycle.amministrativo('transfers:pause', (payload, cb) => {
      cb({ ok: true, transfer: transferManager.pause(payload.id, ownerOf(), actorOf()) });
    });

    lifecycle.amministrativo('transfers:resume', (payload, cb) => {
      cb({ ok: true, transfer: transferManager.resume(payload.id, ownerOf(), actorOf()) });
    });

    lifecycle.amministrativo('transfers:pause-all', (_payload, cb) => {
      cb({ ok: true, transfers: transferManager.pauseAll(ownerOf(), actorOf()) });
    });

    lifecycle.amministrativo('transfers:resume-all', (_payload, cb) => {
      cb({ ok: true, transfers: transferManager.resumeAll(ownerOf(), actorOf()) });
    });

    lifecycle.amministrativo('transfers:cancel', (payload, cb) => {
      cb({ ok: true, transfer: transferManager.cancel(payload.id, ownerOf(), actorOf()) });
    });

    lifecycle.amministrativo('transfers:retry', (payload, cb) => {
      cb({ ok: true, transfer: transferManager.retry(payload.id, ownerOf(), actorOf()) });
    });

    lifecycle.amministrativo('transfers:remove', (payload, cb) => {
      cb(transferManager.remove(payload.id, ownerOf(), actorOf()));
    });

    lifecycle.amministrativo('transfers:clear-completed', (_payload, cb) => {
      cb({ ok: true, removed: transferManager.clearCompleted(ownerOf(), actorOf()) });
    });

    lifecycle.amministrativo('transfers:download-ticket', (payload, cb) => {
      const job = transferManager.get(payload.id, ownerOf(), actorOf());
      if (job.status !== 'completato' || !job.artifact || !job.artifact.id) {
        return cb({ ok: false, error: 'File di export non ancora pronto o scaduto.' });
      }
      const modulo = socketContext.artefatti || operazioni.artefatti;
      const ticket = modulo.emettiTicket({
        risorsa: `artefatto:${job.artifact.id}`,
        attore: actorOf(),
        ownerId: ownerOf(),
      });
      return cb({
        ok: true,
        url: `/artefatti/${job.artifact.id}/scarica?ticket=${encodeURIComponent(ticket)}`,
        filename: job.artifact.filename,
      });
    });

    // --- Export singola tabella/collection -----------------------------------
    lifecycle.delegate('transfers:collection-export:start', async (strategy, payload, sess) => {
      const tabId = lock.normTabId(payload.tabId);
      const db = String(payload.db || '').trim();
      const coll = String(payload.coll || '').trim();
      const format = payload.format || 'json';
      const csvMode = payload.csvMode || 'sicura';
      if (!db || !coll) throw new Error('Database o tabella/collection mancante.');

      const ownerId = ownerOf();
      const actorId = actorOf();
      const archivio = socketContext.archivioUpload || operazioni.archivioUpload;
      lifecycle.acquisisciLeaseOperazione(sess);

      const transfer = transferManager.enqueue({
        kind: 'export-collection',
        ownerId,
        actorId,
        tabId,
        connection: sess.connName || sess.label || 'ui-session',
        db,
        coll,
        targetKey: `${sess.connName || tabId}::${db}::${coll}::export`,
        label: `Export ${coll} (${format.toUpperCase()})`,
        format,
        pausable: true,
        confirmCancelNeeded: false,
        runner: async (control) => {
          const check = () => {
            if (sess.closed) throw new Error('Connessione chiusa.');
            if (control.isCancelled()) throw erroreAnnullamento();
          };
          const res = await exportCollectionFile({
            strategy, db, coll, format, csvMode, archivio, ownerId, actorId, check, control,
          });
          return {
            rows: res.rows,
            totalRows: res.totalRows,
            bytes: res.bytes,
            snapshotSpezzato: res.snapshotSpezzato,
            artifact: {
              id: res.manifest.id,
              filename: res.manifest.nome,
              size: res.manifest.dimensione,
            },
            summary: {
              righe: res.rows,
              formato: format.toUpperCase(),
            },
          };
        },
        onSettled: async (job) => {
          audit.auditWrite(sess, 'transfers:collection-export:start', { db, coll },
            { op: 'Export collection/tabella', transferId: job.id, format },
            job.status === 'completato' ? 'ok' : 'error',
            job.summary, job.error ? new Error(job.error) : null, 'read');
          await lifecycle.rilasciaLeaseOperazione(sess);
        },
      });
      return { transfer };
    });

    // --- Import singola tabella/collection -----------------------------------
    lifecycle.delegate('transfers:collection-import:start', async (strategy, payload, sess) => {
      const tabId = lock.normTabId(payload.tabId);
      const db = String(payload.db || '').trim();
      const coll = String(payload.coll || '').trim();
      const docs = payload.docs;
      if (!db || !coll || !Array.isArray(docs)) {
        throw new Error('Parametri di import mancanti o non validi.');
      }

      const ownerId = ownerOf();
      const actorId = actorOf();
      lifecycle.acquisisciLeaseOperazione(sess);

      const transfer = transferManager.enqueue({
        kind: 'import-collection',
        ownerId,
        actorId,
        tabId,
        connection: sess.connName || sess.label || 'ui-session',
        db,
        coll,
        targetKey: `${sess.connName || tabId}::${db}`,
        label: `Import in ${coll}`,
        format: payload.format || null,
        pausable: true,
        confirmCancelNeeded: true,
        totalRows: docs.length,
        runner: async (control) => {
          const check = () => {
            if (sess.closed) throw new Error('Connessione chiusa.');
            if (control.isCancelled()) throw erroreAnnullamento();
          };
          return await importCollectionRunner({
            strategy, db, coll, docs, check, control,
          });
        },
        onSettled: async (job) => {
          audit.auditWrite(sess, 'transfers:collection-import:start', { db, coll },
            { op: 'Import collection/tabella', transferId: job.id },
            job.status === 'completato' ? 'ok' : 'error',
            job.summary, job.error ? new Error(job.error) : null, 'write');
          await lifecycle.rilasciaLeaseOperazione(sess);
        },
      });
      return { transfer };
    });

    // --- Export intero database ----------------------------------------------
    lifecycle.delegate('transfers:database-export:start', async (strategy, payload, sess) => {
      const tabId = lock.normTabId(payload.tabId);
      identita.assertWholeConnection(socketContext.principal, sess.connName, 'read', 'esportare il database');
      const plan = sess.exportPlan;
      verificaImpronta(plan);
      if (plan.destinazioneMongo) throw new Error('Questo piano richiede la copia diretta MongoDB.');
      if (payload.fingerprint !== plan.fingerprint) throw new Error('Il piano di export è cambiato: riaprire l’anteprima.');

      const ownerId = ownerOf();
      const actorId = actorOf();
      const archivio = socketContext.archivioUpload || operazioni.archivioUpload;
      lifecycle.acquisisciLeaseOperazione(sess);

      const transfer = transferManager.enqueue({
        kind: 'export-database',
        ownerId,
        actorId,
        tabId,
        connection: sess.connName || sess.label || 'ui-session',
        db: plan.sourceDb,
        targetKey: `${sess.connName || tabId}::${plan.sourceDb}::export`,
        label: `Export DB ${plan.sourceDb} (${plan.formato})`,
        format: plan.formato,
        pausable: true,
        confirmCancelNeeded: false,
        runner: async (control) => {
          const check = () => {
            if (sess.closed) throw new Error('Connessione chiusa.');
            if (control.isCancelled()) throw erroreAnnullamento();
            identita.assertWholeConnection(socketContext.principal, sess.connName, 'read', 'continuare l’export');
          };
          const res = await creaFileExport({
            strategy,
            plan,
            check,
            control,
            archivio,
            ownerId,
            actorId,
            progress: (val) => control.updateProgress({
              rows: val.rows,
              currentObject: val.collection || null,
            }),
          });
          return {
            rows: res.rows,
            bytes: res.bytes,
            snapshotSpezzato: res.snapshotSpezzato,
            artifact: {
              id: res.manifest.id,
              filename: res.manifest.nome,
              size: res.manifest.dimensione,
            },
            summary: {
              tabelle: res.collections,
              viste: res.views,
              righe: res.rows,
            },
          };
        },
        onSettled: async (job) => {
          audit.auditWrite(sess, 'transfers:database-export:start', { db: plan.sourceDb },
            { op: 'Export database', transferId: job.id, fingerprint: plan.fingerprint, formato: plan.formato },
            job.status === 'completato' ? 'ok' : 'error',
            job.summary, job.error ? new Error(job.error) : null, 'read');
          await lifecycle.rilasciaLeaseOperazione(sess);
        },
      });
      return { transfer };
    });

    // --- Copia diretta MongoDB -----------------------------------------------
    lifecycle.delegate('transfers:mongo-copy:start', async (_strategy, payload, sess) => {
      const tabId = lock.normTabId(payload.tabId);
      const plan = sess?.exportPlan;
      const c = sess?.confermaExportMongo;
      if (!c || !plan?.destinazioneMongo || payload.planHash !== plan.fingerprint) {
        throw new Error('Piano di copia assente, superato o già utilizzato: riaprire l’anteprima.');
      }
      verificaImpronta(plan);
      if (c.sorgente.closed || c.arrivo.closed) {
        throw new Error('La connessione di origine o destinazione è stata chiusa.');
      }
      identita.assertWholeConnection(socketContext.principal, c.sorgente.connName, 'read', 'leggere il database di origine');
      identita.assertWholeConnection(socketContext.principal, c.arrivo.connName, 'manage', 'scrivere nel database di destinazione');

      const sessioni = [...new Set([sess, c.arrivo])];
      if (sessioni.some((s) => copieAttive.has(s))) {
        throw new Error('Una copia MongoDB è già in corso su una delle connessioni.');
      }
      sess.confermaExportMongo = null;
      for (const s of sessioni) {
        copieAttive.add(s);
        lifecycle.acquisisciLeaseOperazione(s);
      }

      const ownerId = ownerOf();
      const actorId = actorOf();

      const transfer = transferManager.enqueue({
        kind: 'copy-mongo',
        ownerId,
        actorId,
        tabId,
        connection: c.arrivo.connName || c.arrivo.label || 'ui-session',
        db: plan.destinazioneMongo.db,
        targetKey: `${c.arrivo.connName || c.tabArrivo}::${plan.destinazioneMongo.db}`,
        label: `Copia ${plan.sourceDb} → ${plan.destinazioneMongo.db}`,
        format: 'mongodb',
        pausable: true,
        confirmCancelNeeded: true,
        runner: async (control) => {
          const check = () => {
            if (c.sorgente.closed || c.arrivo.closed) throw new Error('Sessione chiusa.');
            if (control.isCancelled()) throw erroreAnnullamento();
            identita.assertWholeConnection(socketContext.principal, c.sorgente.connName, 'read', 'leggere il database di origine');
            identita.assertWholeConnection(socketContext.principal, c.arrivo.connName, 'manage', 'scrivere nel database di destinazione');
          };
          const risultato = await dependencies.eseguiExportMongo({
            sorgente: c.strategyOrigine,
            destinazione: c.strategyArrivo,
            plan,
            dbDestinazione: plan.destinazioneMongo.db,
            check,
            control,
            onProgress: (progresso) => {
              control.updateProgress({
                rows: progresso.rows,
                currentObject: progresso.collection,
                summary: progresso.risultato,
              });
            },
          });
          return {
            rows: (risultato.inseriti || 0) + (risultato.aggiornati || 0) + (risultato.sostituiti || 0) + (risultato.mantenuti || 0),
            snapshotSpezzato: risultato.snapshotSpezzato === true,
            summary: risultato,
          };
        },
        onSettled: async (job) => {
          invalidaSnapshot(c.arrivo);
          audit.auditWrite(c.arrivo, 'transfers:mongo-copy:start', { db: plan.destinazioneMongo.db },
            {
              op: 'Copia MongoDB diretta',
              transferId: job.id,
              fingerprint: plan.fingerprint,
              sourceDb: plan.sourceDb,
              sourceConnection: plan.connection,
            },
            job.status === 'completato' ? 'ok' : 'error',
            job.summary, job.error ? new Error(job.error) : null, 'write');
          for (const s of sessioni) copieAttive.delete(s);
          await Promise.allSettled(sessioni.map((s) => lifecycle.rilasciaLeaseOperazione(s)));
        },
      });
      return { transfer };
    });

    // --- Import intero database ----------------------------------------------
    lifecycle.delegate('transfers:database-import:start', async (strategy, payload, sess) => {
      const tabId = lock.normTabId(payload.tabId);
      identita.assertWholeConnection(socketContext.principal, sess.connName, 'manage', 'importare un database');
      const uploadRegistry = socketContext.importUploads || operazioni.importUploads;
      const ownerId = ownerOf();
      const actorId = actorOf();
      const artifact = payload.uploadId
        ? uploadRegistry.get(payload.uploadId, ownerId, actorId)
        : normalizzaExportDatabase(payload.artifact, { expectedDbType: sess.dbType || strategy.type });

      const plan = creaPianoImport({
        artifact,
        expectedDbType: sess.dbType || strategy.type,
        connection: sess.connName || sess.label || 'ui-session',
        targetDb: payload.targetDb,
        drop: !!payload.drop,
      });
      if (payload.expectedFingerprint !== plan.fingerprint) {
        throw new Error('Il piano è cambiato dopo la conferma: rileggi l’anteprima prima di eseguire.');
      }

      const totalRows = plan.collections.reduce((acc, c) => acc + (c.rows || 0), 0);
      const importRegistry = socketContext.importRegistry || operazioni.importOperations;
      const adapterFactory = socketContext.createImportAdapter || createImportArtifactAdapter;
      lifecycle.acquisisciLeaseOperazione(sess);
      let currentOpId = null;

      const transfer = transferManager.enqueue({
        kind: 'import-database',
        ownerId,
        actorId,
        tabId,
        connection: plan.connection,
        db: plan.targetDb,
        targetKey: `${plan.connection}::${plan.targetDb}`,
        label: `Import DB ${plan.targetDb}`,
        format: plan.dbType,
        pausable: true,
        confirmCancelNeeded: false,
        totalRows,
        onCancelRequest: () => {
          if (currentOpId) {
            try { importRegistry.cancel(currentOpId, ownerId, actorId); } catch { /* già terminata */ }
          }
        },
        runner: async (control) => {
          const adapter = adapterFactory({
            strategy: sess.strategy,
            dbType: sess.dbType || sess.strategy.type,
            connName: plan.connection,
            recoveryRoot: path.join(operazioni.backupRootOf(socketContext.principal), 'import-recovery'),
            signal: null,
          });
          const pauseGate = async () => {
            try {
              await control.waitWhilePaused();
            } catch (err) {
              if (err && err.code === 'TRANSFER_CANCELLED') {
                throw Object.assign(new Error('Import annullato cooperativamente.'), { code: 'IMPORT_ABORTED' });
              }
              throw err;
            }
          };
          return await new Promise((resolve, reject) => {
            const accepted = importRegistry.start({
              plan,
              adapter,
              ownerId,
              actorId,
              tabId,
              backupOriginId: sess.backupOriginId,
              pauseGate,
              onProgress: (state) => {
                control.updateProgress({
                  phase: state.phase,
                  pausable: state.pausable !== false,
                  importOperationId: state.operationId,
                  summary: {
                    phase: state.phase,
                    recovery: state.recovery,
                    staging: state.staging,
                    status: state.status,
                  },
                });
              },
              onSettled: (state) => {
                if (payload.uploadId && typeof uploadRegistry.remove === 'function') {
                  try { uploadRegistry.remove(payload.uploadId, ownerId, actorId); } catch { /* già rimosso */ }
                }
                const summary = {
                  status: state.status,
                  recovery: state.recovery,
                  staging: state.staging,
                  verification: state.verification,
                  promotion: state.promotion,
                  importOperationId: state.operationId,
                };
                if (state.status === 'completato') {
                  resolve({ rows: totalRows, totalRows, summary, importOperationId: state.operationId });
                } else if (control.isCancelled()) {
                  const err = erroreAnnullamento();
                  err.summary = summary;
                  reject(err);
                } else {
                  const err = new Error(state.error || 'Importazione del database non completata.');
                  err.summary = summary;
                  reject(err);
                }
              },
            });
            currentOpId = accepted.operationId;
            control.updateProgress({ importOperationId: currentOpId });
          });
        },
        onSettled: async (job) => {
          audit.auditWrite(sess, 'transfers:database-import:start', { db: plan.targetDb },
            { op: 'Import database', transferId: job.id, operationId: job.importOperationId, fingerprint: plan.fingerprint },
            job.status === 'completato' ? 'ok' : 'error',
            job.summary, job.error ? new Error(job.error) : null);
          await lifecycle.rilasciaLeaseOperazione(sess);
        },
      });
      return { transfer };
    });
  }

  return registra;
}

module.exports = { createModule };
