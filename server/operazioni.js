'use strict';

const { collectionDiSistema } = require('../db/DbStrategy');

// CodeDB — operazioni. Stato e dipendenze appartengono alla singola istanza.
const path = require('path');
const crypto = require('crypto');
const { createImportOperationRegistry } = require('../db/importOperations');
const { createRestoreOperationRegistry } = require('../db/restoreOperations');
const { creaDiario } = require('../db/diarioOperazioni');
const { createImportUploadRegistry } = require('../db/importUploads');
const { createTransferManager } = require('../db/transferManager');
const { createArchivioUpload } = require('../db/uploadDisco');
const { creaModuloArtefatti } = require('./http-artefatti');
const { resolveBackupPath: confineBackupPath, backupRootFor } = require('../backup/lib/policy');
const { pianoRinomina, improntaDatabase, confrontaStatoCorrente } = require('../db/rinominaSicura');
const fs = require('fs');
const os = require('os');
const MAX_LOG_TRASFERIMENTI_BYTES = 5 * 1024 * 1024;

function createModule({ config, identita }) {
  const BACKUP_ROOT = config.env.CODEDB_BACKUPS_DIR || path.join(config.rootDir, 'backups');

  // Radice dei backup del tenant a cui appartiene il principal: con RBAC attivo
  // ogni owner ha la propria (`tenants/<ownerId>`), come per connections.ini.
  // Vedi backupRootFor in backup/lib/policy.js per il perché.
  const backupRootOf = (principal) =>
    backupRootFor(BACKUP_ROOT, principal && principal.ownerId, { rbac: config.rbacOn() });

  // Diario durevole delle operazioni di import (Fase 4): sopravvive al riavvio
  // e dichiara a esito incerto ciò che era in volo al crash.
  const diarioImport = creaDiario({
    radicePer: (ownerId) => path.join(backupRootOf({ ownerId }), 'import-diario'),
  });
  const importOperations = createImportOperationRegistry({ diario: diarioImport });
  const restoreOperations = createRestoreOperationRegistry();
  const transferManager = createTransferManager({
    maxConcurrent: Number(config.env.CODEDB_MAX_CONCURRENT_TRANSFERS) || 3,
  });

  const importUploads = createImportUploadRegistry({
    maxBytes: Number(config.env.CODEDB_MAX_IMPORT_BYTES) || 64 * 1024 * 1024,
    maxActive: Number(config.env.CODEDB_MAX_IMPORT_UPLOADS) || 4,
    maxPerOwner: Number(config.env.CODEDB_MAX_IMPORT_UPLOADS_PER_OWNER) || 2,
    maxTotalBytes: Number(config.env.CODEDB_MAX_IMPORT_TOTAL_BYTES) || Number(config.env.CODEDB_MAX_IMPORT_BYTES) || 64 * 1024 * 1024,
  });

  // Data-plane HTTP degli artefatti (§7 del piano): i byte su disco stanno sotto
  // la radice del tenant, nella stessa partizione dei backup. Il segreto dei
  // ticket vive in chiaro solo in memoria: se non è configurato se ne genera
  // uno effimero e un riavvio invalida i ticket precedenti — fail-closed, con
  // ticket da cinque minuti è il comportamento sicuro, non un difetto.
  const archivioUpload = createArchivioUpload({
    radicePer: (ownerId) => path.join(backupRootOf({ ownerId }), 'artefatti'),
    maxBytes: Number(config.env.CODEDB_ARTEFATTI_MAX_BYTES) || 10 * 1024 * 1024 * 1024,
    maxChunkBytes: Number(config.env.CODEDB_ARTEFATTI_MAX_BLOCCO) || 4 * 1024 * 1024,
  });
  const artefatti = creaModuloArtefatti({
    archivio: archivioUpload,
    // Revoca: un ticket firmato scade ma non si revoca da solo. La revoca a
    // caldo di CodeDB chiude i socket del soggetto, quindi un socket vivo di
    // quell'attore E' la prova che l'accesso non e' stato revocato. Fuori
    // dall'RBAC non c'e' revoca da onorare e non ci sono nemmeno soggetti
    // distinti: il predicato lascia passare.
    attoreAncoraValido: (attore) => {
      if (!config.rbacOn()) return true;
      return identita.soggettoConnesso(attore);
    },
    segreto: config.env.CODEDB_ARTEFATTI_SECRET || crypto.randomBytes(32).toString('hex'),
    // Traccia di audit del data-plane: una riga JSON per evento di ciclo di
    // vita, nella cartella del tenant. Mai ticket né segreti: `traccia`
    // riceve solo risorsa, attore ed esito, e qui si scrive così com'è.
    registraEvento: (evento) => {
      try {
        const dir = path.join(backupRootOf({ ownerId: evento.ownerId }), 'artefatti');
        fs.mkdirSync(dir, { recursive: true });
        const logFile = path.join(dir, 'trasferimenti.log');
        try {
          if (fs.statSync(logFile).size >= MAX_LOG_TRASFERIMENTI_BYTES) {
            try { fs.unlinkSync(`${logFile}.1`); } catch { /* assente */ }
            fs.renameSync(logFile, `${logFile}.1`);
          }
        } catch { /* file nuovo */ }
        fs.appendFileSync(logFile, `${JSON.stringify(evento)}\n`, 'utf8');
      } catch (_) { /* l'audit non ferma il trasferimento */ }
    },
  });

  // Confina un percorso indicato dal client dentro la radice del SUO tenant.
  const resolveBackupPath = (principal, raw, what) => confineBackupPath(raw, backupRootOf(principal), what);

  /**
   * Rinomina un database su MongoDB e MySQL, che non hanno un comando nativo.
   *
   * Il percorso è dump → verifica → restore nel nuovo nome, cioè lo stesso
   * motore dei backup e non una copia scritta apposta. È una scelta deliberata:
   * la vecchia emulazione spostava le sole tabelle base (o copiava le collection)
   * e perdeva view, routine, trigger, eventi, validatori e opzioni, in silenzio.
   * Passando dal motore, la rinomina eredita checksum, verifica preventiva
   * dell'intera catena e ripristino degli oggetti di schema — e ogni
   * miglioramento futuro del backup vale anche qui.
   *
   * Cosa questa funzione NON può garantire, e per cui esiste `eliminaOrigine`:
   * dump e restore non sono atomici. Una scrittura che arriva nell'originale
   * mentre la copia è in corso non finisce nella destinazione. Per questo
   * l'originale non viene MAI eliminato per impostazione predefinita: chi
   * rinomina decide, dopo aver controllato.
   */
  async function rinominaViaDump(sess, dbOrigine, nuovoNome, { eliminaOrigine = false, principal } = {}) {
    if (!sess) throw new Error('Nessuna connessione attiva per questo tab.');
    const db = String(dbOrigine || '').trim();
    const nuovo = String(nuovoNome || '').trim();
    if (!db || !nuovo) throw new Error('Nome del database mancante.');
    if (db === nuovo) throw new Error('Il nuovo nome coincide con quello attuale.');

    const dbType = sess.dbType || sess.strategy.type;
    const piano = pianoRinomina(dbType, false);
    // La rinomina legge l'INTERO database dal driver nativo (fuori dal Proxy) e
    // ne crea un altro: è un'operazione amministrativa sulla connessione, non una
    // scrittura su una collection. Vedi la stessa scelta in backup:run.
    identita.assertWholeConnection(principal, sess.connName, 'manage', 'rinominare un database');

    const esistenti = await sess.strategy.listDatabases();
    if (esistenti.some((d) => String(d.name) === nuovo)) {
      throw new Error(
        `Esiste già un database "${nuovo}": scegli un altro nome, oppure eliminalo prima di rinominare.`
      );
    }

    // I file della rinomina non sono un backup dell'utente: vivono in una
    // cartella temporanea e spariscono comunque vada. Metterli fra i backup del
    // tenant sporcherebbe il catalogo con voci che nessuno ha chiesto.
    const { createLogger } = require('../backup/lib/logger');
    const { runBackup } = require('../backup/lib/engine');
    const { runRestore } = require('../backup/lib/restore');
    const destRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codedb-rinomina-'));
    const log = createLogger(path.join(destRoot, 'rinomina.log'), { quiet: true });
    const connName = sess.connName || 'ui-session';
    try {
      const backup = await runBackup({
        session: { strategy: sess.strategy, dbType }, connName, db, type: 'full',
        onlyCollections: null, sinceField: null, destRoot, compress: true, level: 6, log,
      });

      // La destinazione va creata prima del restore: su MySQL il restore esegue
      // CREATE TABLE dentro uno schema che deve esistere.
      await sess.strategy.createDatabase(nuovo);

      const esito = await runRestore({
        session: { strategy: sess.strategy, dbType }, backupDir: backup.backupDir,
        targetDb: nuovo, drop: false, log,
      });

      // --- Barriera prima di qualunque eliminazione --------------------------
      //
      // Regola: l'originale si elimina SOLO dopo che la copia è stata dimostrata
      // completa. Non basta che il restore non abbia lanciato — un errore su una
      // singola riga (per esempio una geometria non reinseribile) può lasciare la
      // destinazione parziale — quindi si ricontrolla qui, in modo indipendente
      // dalla contabilità del restore, e ogni controllo che non torna è un
      // errore: `dropDatabase` sta DOPO, e un throw non ci arriva mai.
      if (esito.problems && esito.problems.length) {
        throw new Error(
          `Copia incompleta (${esito.problems.length} problemi): ${esito.problems.slice(0, 3).join('; ')}. `
          + `Il database "${db}" NON è stato toccato.`
        );
      }
      if (esito.totalDocs !== esito.expectedDocs) {
        throw new Error(
          `Copia incompleta: ${esito.totalDocs} di ${esito.expectedDocs} documenti/righe attesi. `
          + `Il database "${db}" NON è stato toccato; rimuovi "${nuovo}" e riprova.`
        );
      }
      // Controllo indipendente: le collection/tabelle presenti nell'originale
      // devono esistere anche nella copia. Il conteggio dei documenti non lo
      // dimostra — una tabella che non si è creata affatto dichiara zero righe
      // attese e zero applicate, e i totali tornano.
      const nomiDi = async (nome) => new Set(
        (await sess.strategy.listCollections(nome))
          .filter((c) => !collectionDiSistema(dbType, c.name))
          .map((c) => String(c.name))
      );
      const attese = await nomiDi(db);
      const ottenute = await nomiDi(nuovo);
      const mancanti = [...attese].filter((n) => !ottenute.has(n));
      if (mancanti.length) {
        throw new Error(
          `Copia incompleta: mancano ${mancanti.length} collection/tabelle nella destinazione `
          + `(${mancanti.slice(0, 5).join(', ')}). Il database "${db}" NON è stato toccato.`
        );
      }

      const verificaCorrente = confrontaStatoCorrente(
        await improntaDatabase(sess.strategy, db),
        await improntaDatabase(sess.strategy, nuovo)
      );
      // MongoDB e MySQL non offrono un lock di scrittura limitato al database
      // che chiuda la finestra dopo il confronto: l'origine resta sempre sana.
      const completata = verificaCorrente.ok && !eliminaOrigine;
      return {
        modo: 'dump-restore',
        piano,
        origine: db,
        destinazione: nuovo,
        documenti: esito.totalDocs,
        origineEliminata: false,
        completata,
        verificaCorrente,
        intervento: !verificaCorrente.ok
          ? `La sorgente è cambiata durante la copia. "${db}" e "${nuovo}" sono stati conservati: ripeti in una finestra senza scritture.`
          : (eliminaOrigine
            ? `Il motore ${dbType} non offre una rinomina atomica o un lock sicuro limitato al database. La copia è verificata, ma "${db}" è stato conservato e va rimosso in una finestra di manutenzione.`
            : null),
      };
    } finally {
      // I file temporanei se ne vanno sempre: riuscita o fallita, non sono un
      // backup che qualcuno andrà a cercare.
      try { fs.rmSync(destRoot, { recursive: true, force: true }); } catch { /* già sparita */ }
    }
  }

  function aggiornaLimiti(env = config.liveEnv || config.env) {
    transferManager.aggiornaLimiti?.({
      maxConcurrent: Number(env.CODEDB_MAX_CONCURRENT_TRANSFERS) || 3,
    });
    const maxBytes = Number(env.CODEDB_MAX_IMPORT_BYTES) || 64 * 1024 * 1024;
    importUploads.aggiornaLimiti?.({
      maxBytes,
      maxActive: Number(env.CODEDB_MAX_IMPORT_UPLOADS) || 4,
      maxPerOwner: Number(env.CODEDB_MAX_IMPORT_UPLOADS_PER_OWNER) || 2,
      maxTotalBytes: Number(env.CODEDB_MAX_IMPORT_TOTAL_BYTES) || maxBytes,
    });
    const quota = Number(env.CODEDB_ARTEFATTI_QUOTA_BYTES);
    const retention = Number(env.CODEDB_ARTEFATTI_RETENTION_MS);
    archivioUpload.aggiornaLimiti?.({
      ttlMs: Number(env.CODEDB_ARTEFATTI_TTL_MS) || 24 * 60 * 60 * 1000,
      maxBytes: Number(env.CODEDB_ARTEFATTI_MAX_BYTES) || 10 * 1024 * 1024 * 1024,
      maxChunkBytes: Number(env.CODEDB_ARTEFATTI_MAX_BLOCCO) || 4 * 1024 * 1024,
      maxPerOwner: Number(env.CODEDB_MAX_IMPORT_UPLOADS_PER_OWNER) || 2,
      quotaTenantBytes: quota > 0 ? quota : Infinity,
      conservaFinaliMs: retention > 0 ? retention : Infinity,
    });
  }

  return {
    importOperations,
    restoreOperations,
    importUploads,
    transferManager,
    archivioUpload,
    artefatti,
    backupRootOf,
    resolveBackupPath,
    rinominaViaDump,
    aggiornaLimiti,
  };
}

module.exports = { createModule };
