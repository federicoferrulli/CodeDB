'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function run() {
  const mod = await import(pathToFileURL(path.resolve(__dirname, '../public/js/transfers-state.js')).href);

  assert.equal(mod.formatBytes(0), '0 B');
  assert.equal(mod.formatBytes(512), '512 B');
  assert.equal(mod.formatBytes(2048), '2.0 KB');
  assert.equal(mod.formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(mod.formatEta(45), '~45s');
  assert.equal(mod.formatEta(125), '~2m 5s');
  assert.equal(mod.formatSpeed({ status: 'in_corso', speedRowsPerSec: 1200, speedBytesPerSec: 0 }), `${mod.formatRows(1200)} righe/s`);
  assert.equal(mod.formatSpeed({ status: 'in_pausa', speedRowsPerSec: 1200 }), '');

  assert.equal(mod.transferPercent({ status: 'completato', rows: 5, totalRows: 10 }), 100);
  assert.equal(mod.transferPercent({ status: 'in_corso', rows: 25, totalRows: 100 }), 25);
  assert.equal(mod.transferPercent({ status: 'in_corso', rows: 25, totalRows: null }), null);

  const list = [
    { id: '1', status: 'completato', createdAt: '2026-12-07T10:00:00Z', tabId: 't1' },
    { id: '2', status: 'in_pausa', createdAt: '2026-12-07T10:01:00Z', tabId: 't1', pausable: true },
    { id: '3', status: 'in_corso', rows: 50, totalRows: 100, createdAt: '2026-12-07T10:02:00Z', tabId: 't2', pausable: true },
    { id: '4', status: 'in_coda', createdAt: '2026-12-07T10:03:00Z', tabId: 't2', pausable: true },
  ];

  const sorted = mod.sortTransfers(list);
  assert.deepEqual(sorted.map((j) => j.id), ['3', '4', '2', '1']);

  const agg = mod.aggregateHeader(list);
  assert.equal(agg.hasActive, true);
  assert.equal(agg.canPauseAll, true);
  assert.equal(agg.canResumeAll, true);
  assert.equal(agg.canClearCompleted, true);
  assert.equal(agg.globalPercent, 50);
  assert.match(agg.title, /1 trasferimento in corso/);

  assert.equal(mod.hasActiveForTab(list, 't1'), true);
  assert.equal(mod.hasActiveForTab(list, 't3'), false);

  console.log('  OK   transfers-state: formattazione, ordinamento e aggregazione pannello verificati');
}

module.exports = run();

if (require.main === module) {
  module.exports.catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
