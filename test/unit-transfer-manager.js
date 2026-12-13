'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTransferManager, errorePausa } = require('../db/transferManager');
const { createArchivioUpload } = require('../db/uploadDisco');
const { exportCollectionFile } = require('../db/exportCollectionFile');
const { importCollectionRunner } = require('../db/importCollectionRunner');

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

async function run() {
  // 1. Parallelismo controllato e serializzazione per targetKey
  {
    const tm = createTransferManager({ maxConcurrent: 2, throttleMs: 0 });
    const attiviPerTarget = new Map();
    let maxTotalAttivi = 0;
    let totalAttivi = 0;
    let overlapSameTarget = false;

    const makeRunner = (targetKey, delay = 25) => async () => {
      totalAttivi++;
      maxTotalAttivi = Math.max(maxTotalAttivi, totalAttivi);
      const cur = (attiviPerTarget.get(targetKey) || 0) + 1;
      attiviPerTarget.set(targetKey, cur);
      if (cur > 1) overlapSameTarget = true;
      await tick(delay);
      attiviPerTarget.set(targetKey, attiviPerTarget.get(targetKey) - 1);
      totalAttivi--;
      return { rows: 10 };
    };

    const j1 = tm.enqueue({ kind: 'export-collection', ownerId: 'u1', targetKey: 'c1::db1', label: 'J1', runner: makeRunner('c1::db1', 35) });
    const j2 = tm.enqueue({ kind: 'export-collection', ownerId: 'u1', targetKey: 'c1::db1', label: 'J2', runner: makeRunner('c1::db1', 20) });
    const j3 = tm.enqueue({ kind: 'export-collection', ownerId: 'u1', targetKey: 'c2::db2', label: 'J3', runner: makeRunner('c2::db2', 25) });
    const j4 = tm.enqueue({ kind: 'export-collection', ownerId: 'u1', targetKey: 'c3::db3', label: 'J4', runner: makeRunner('c3::db3', 20) });

    assert.equal(tm.get(j1.id, 'u1').status, 'in_corso');
    assert.equal(tm.get(j2.id, 'u1').status, 'in_coda', 'Stesso targetKey deve attendere in coda');
    assert.equal(tm.get(j3.id, 'u1').status, 'in_corso', 'Target diverso parte subito entro maxConcurrent=2');
    assert.equal(tm.get(j4.id, 'u1').status, 'in_coda', 'Oltre maxConcurrent=2 attende in coda');

    await tick(150);
    assert.equal(overlapSameTarget, false, 'Due job sullo stesso targetKey non devono mai sovrapporsi');
    assert.equal(maxTotalAttivi, 2, 'Parallelismo massimo rispettato');
    for (const id of [j1.id, j2.id, j3.id, j4.id]) {
      assert.equal(tm.get(id, 'u1').status, 'completato');
    }
    await tm.close();
  }

  // 2. Pausa/ripresa con checkpoint (TRANSFER_PAUSED) e pausaAll/ripresaAll
  {
    const tm = createTransferManager({ maxConcurrent: 2, throttleMs: 0 });
    let gateRelease;
    const j1 = tm.enqueue({
      kind: 'export-database',
      ownerId: 'u1',
      actorId: 'a1',
      tabId: 'tab-1',
      targetKey: 'c1::db1',
      label: 'Export pausa',
      runner: async (control) => {
        const cp = control.getCheckpoint();
        let step = cp ? cp.step : 0;
        while (step < 4) {
          if (step === 1 && !cp) {
            await new Promise((r) => { gateRelease = r; });
          }
          if (control.isPaused()) {
            control.saveCheckpoint({ step, snapshotSpezzato: true });
            throw errorePausa();
          }
          step++;
          control.updateProgress({ rows: step * 10 });
          await tick(5);
        }
        return { rows: 40, snapshotSpezzato: Boolean(cp?.snapshotSpezzato) };
      },
    });

    await tick(15);
    tm.pause(j1.id, 'u1', 'a1');
    if (gateRelease) gateRelease();
    await tick(30);
    const paused = tm.get(j1.id, 'u1', 'a1');
    assert.equal(paused.status, 'in_pausa');
    assert.equal(paused.snapshotSpezzato, true);
    assert.equal(tm.hasActiveForTab('tab-1', 'u1', 'a1'), true);

    tm.resumeAll('u1', 'a1');
    await tick(60);
    const done = tm.get(j1.id, 'u1', 'a1');
    assert.equal(done.status, 'completato');
    assert.equal(done.rows, 40);
    assert.equal(tm.hasActiveForTab('tab-1', 'u1', 'a1'), false);
    await tm.close();
  }

  // 3. Pausa in-place con waitWhilePaused() e annullamento da pausa
  {
    const tm = createTransferManager({ maxConcurrent: 2, throttleMs: 0 });
    let step = 0;
    const job = tm.enqueue({
      kind: 'import-database',
      ownerId: 'u1',
      targetKey: 'c1::db1',
      label: 'Import DB',
      runner: async (control) => {
        while (step < 3) {
          await control.waitWhilePaused();
          step++;
          await tick(10);
        }
        return { rows: 3 };
      },
    });
    await tick(12);
    tm.pause(job.id, 'u1');
    await tick(25);
    assert.equal(tm.get(job.id, 'u1').status, 'in_pausa');

    tm.resume(job.id, 'u1');
    await tick(50);
    assert.equal(tm.get(job.id, 'u1').status, 'completato');
    assert.equal(step, 3);

    const job2 = tm.enqueue({
      kind: 'import-database',
      ownerId: 'u1',
      targetKey: 'c1::db2',
      label: 'Import DB cancel',
      runner: async (control) => {
        await tick(10);
        await control.waitWhilePaused();
        return { rows: 1 };
      },
    });
    tm.pause(job2.id, 'u1');
    await tick(25);
    assert.equal(tm.get(job2.id, 'u1').status, 'in_pausa');
    tm.cancel(job2.id, 'u1');
    await tick(25);
    assert.equal(tm.get(job2.id, 'u1').status, 'annullato');
    await tm.close();
  }

  // 4. Retry da checkpoint dopo errore e isolamento tenant/attore
  {
    const tm = createTransferManager({ maxConcurrent: 2, throttleMs: 0 });
    let attempts = 0;
    const job = tm.enqueue({
      kind: 'export-collection',
      ownerId: 'ownerA',
      actorId: 'actor1',
      targetKey: 'c1::db1',
      label: 'Retry test',
      runner: async (control) => {
        attempts++;
        const cp = control.getCheckpoint();
        if (attempts === 1) {
          control.saveCheckpoint({ nextOffset: 50 });
          throw new Error('Rete interrotta');
        }
        assert.equal(cp.nextOffset, 50, 'Retry deve ricevere il checkpoint salvato');
        return { rows: 100 };
      },
    });
    await tick(30);
    assert.equal(tm.get(job.id, 'ownerA', 'actor1').status, 'fallito');
    assert.throws(() => tm.get(job.id, 'ownerB', 'actor1'), /non trovato/);
    assert.throws(() => tm.get(job.id, 'ownerA', 'actor2'), /non trovato/);

    tm.retry(job.id, 'ownerA', 'actor1');
    await tick(30);
    assert.equal(tm.get(job.id, 'ownerA', 'actor1').status, 'completato');
    assert.equal(attempts, 2);
    await tm.close();
  }

  // 5. exportCollectionFile con pausa e ripresa produce file identico
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codedb-tm-'));
    try {
      const archivio = createArchivioUpload({ radicePer: (ownerId) => path.join(tmpDir, ownerId) });
      const rows = Array.from({ length: 1200 }, (_, i) => JSON.stringify({ id: i + 1, name: `Riga ${i + 1}` }));
      const strategy = {
        collectionExport: async (_db, _coll, { skip = 0, limit = 500 }) => {
          const slice = rows.slice(skip, skip + limit);
          await tick(5);
          return { lines: slice, total: rows.length, count: slice.length, nextAfter: null, header: null };
        },
      };

      const tm = createTransferManager({ maxConcurrent: 1, throttleMs: 0 });
      let releaseBlock1;
      const block1Gate = new Promise((r) => { releaseBlock1 = r; });
      let calls = 0;
      const gatedStrategy = {
        collectionExport: async (db, coll, opts) => {
          calls++;
          if (calls === 2) await block1Gate;
          return strategy.collectionExport(db, coll, opts);
        },
      };
      const job = tm.enqueue({
        kind: 'export-collection',
        ownerId: 'local',
        targetKey: 'c1::db1',
        label: 'Export CSV/JSON',
        runner: async (control) => {
          const res = await exportCollectionFile({
            strategy: gatedStrategy, db: 'testdb', coll: 'items', format: 'json', archivio, ownerId: 'local', actorId: 'u1', control,
          });
          return {
            rows: res.rows,
            totalRows: res.totalRows,
            bytes: res.bytes,
            snapshotSpezzato: res.snapshotSpezzato,
            artifact: { id: res.manifest.id, filename: res.manifest.nome, size: res.manifest.dimensione },
          };
        },
      });

      await tick(25);
      tm.pause(job.id, 'local');
      releaseBlock1();
      await tick(60);
      assert.equal(tm.get(job.id, 'local').status, 'in_pausa');

      tm.resume(job.id, 'local');
      await tick(100);
      const done = tm.get(job.id, 'local');
      assert.equal(done.status, 'completato');
      assert.equal(done.rows, 1200);
      assert.equal(done.snapshotSpezzato, true);
      assert.ok(done.warnings.some((w) => /Snapshot spezzato/i.test(w)));

      const { file } = archivio.percorsoDati(done.artifact.id, 'local');
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(parsed.length, 1200);
      assert.equal(parsed[0].id, 1);
      assert.equal(parsed[1199].id, 1200);
      await tm.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 6. importCollectionRunner: pausa tra batch e annullamento con conteggio esatto
  {
    const written = [];
    let releaseBatch2;
    const batch2Gate = new Promise((r) => { releaseBatch2 = r; });
    let batchCount = 0;
    const strategy = {
      collectionImport: async (_db, _coll, { docs }) => {
        batchCount++;
        if (batchCount === 2) await batch2Gate;
        await tick(5);
        written.push(...docs);
        return { inserted: docs.length, failed: 0, errors: [] };
      },
    };
    const docs = Array.from({ length: 1200 }, (_, i) => ({ id: i + 1 }));
    const tm = createTransferManager({ maxConcurrent: 1, throttleMs: 0 });
    const job = tm.enqueue({
      kind: 'import-collection',
      ownerId: 'local',
      targetKey: 'c1::db1',
      label: 'Import items',
      confirmCancelNeeded: true,
      totalRows: docs.length,
      runner: async (control) => await importCollectionRunner({
        strategy, db: 'testdb', coll: 'items', docs, batchSize: 400, control,
      }),
    });

    await tick(20);
    tm.pause(job.id, 'local');
    releaseBatch2();
    await tick(30);
    assert.equal(tm.get(job.id, 'local').status, 'in_pausa');
    assert.equal(written.length, 800);

    tm.cancel(job.id, 'local');
    await tick(20);
    assert.equal(tm.get(job.id, 'local').status, 'annullato');
    assert.equal(written.length, 800, 'Nessun altro batch deve partire dopo annullamento');
    await tm.close();
  }

  console.log('  OK   TransferManager: coda, parallelismo, pausa/ripresa, checkpoint, retry, isolamento e runner verificati');
}

module.exports = run();

if (require.main === module) {
  module.exports.catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
