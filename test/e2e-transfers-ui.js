'use strict';

// Test E2E UI del pannello Trasferimenti stile Google Drive (Playwright + socket simulato).
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startTestServer } = require('./e2e-harness');

(async () => {
  const server = await startTestServer({ port: 3215 });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  try {
    await page.addInitScript((version) => {
      localStorage.setItem('codedb:onboarding', JSON.stringify({ visto: true, versioneVista: version, checklistChiusa: true }));
    }, require('../package.json').version);

    await page.goto(server.url);
    await page.waitForSelector('html[data-arc-ready="true"]');

    await page.evaluate(async () => {
      const [{ createTab, tabs }, { impostaSocket }, { bindTransfersSocket, syncTransfers }] = await Promise.all([
        import('/js/tabs.js'),
        import('/js/socket.js'),
        import('/js/transfers.js'),
      ]);

      const tab = createTab({ id: 'tab-tr' });
      tab.dbType = 'mysql';
      tab.connName = 'Locale';
      Object.assign(tab.state, { connected: true, dbType: 'mysql', db: 'negozio', coll: 'ordini' });
      tabs.activeId = tab.id;

      const listeners = new Map();
      const jobs = new Map([
        ['job-exp', {
          id: 'job-exp',
          kind: 'export-collection',
          tabId: 'tab-tr',
          connection: 'Locale',
          db: 'negozio',
          coll: 'ordini',
          label: 'Export ordini (CSV)',
          status: 'in_corso',
          phase: 'in_corso',
          pausable: true,
          confirmCancelNeeded: false,
          rows: 250,
          totalRows: 1000,
          bytes: 12000,
          speedRowsPerSec: 500,
          etaSec: 2,
          snapshotSpezzato: false,
          warnings: [],
          createdAt: '2026-12-07T10:00:00Z',
        }],
        ['job-imp', {
          id: 'job-imp',
          kind: 'import-collection',
          tabId: 'tab-tr',
          connection: 'Locale',
          db: 'negozio',
          coll: 'clienti',
          label: 'Import in clienti',
          status: 'in_corso',
          phase: 'in_corso',
          pausable: true,
          confirmCancelNeeded: true,
          rows: 100,
          totalRows: 500,
          bytes: 0,
          speedRowsPerSec: 200,
          etaSec: 2,
          snapshotSpezzato: false,
          warnings: [],
          createdAt: '2026-12-07T10:01:00Z',
        }],
      ]);

      const calls = window.__trCalls = [];
      const emitUpdate = (job, type = 'update') => {
        for (const fn of listeners.get('transfers:update') || []) fn({ type, job });
      };

      const fake = {
        connected: true,
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, new Set());
          listeners.get(ev).add(fn);
        },
        off(ev, fn) {
          listeners.get(ev)?.delete(fn);
        },
        timeout() {
          return { emit: (name, p, cb) => fake.emit(name, p, (r) => cb(null, r)) };
        },
        emit(name, p, cb) {
          calls.push({ name, ...p });
          if (name === 'transfers:list') return cb({ ok: true, transfers: [...jobs.values()] });
          if (name === 'transfers:pause') {
            const j = { ...jobs.get(p.id), status: 'in_pausa', phase: 'in_pausa', snapshotSpezzato: true };
            jobs.set(p.id, j);
            emitUpdate(j);
            return cb({ ok: true, transfer: j });
          }
          if (name === 'transfers:resume') {
            const j = { ...jobs.get(p.id), status: 'in_corso', phase: 'in_corso' };
            jobs.set(p.id, j);
            emitUpdate(j);
            return cb({ ok: true, transfer: j });
          }
          if (name === 'transfers:pause-all') {
            for (const [id, j] of jobs) {
              const next = { ...j, status: 'in_pausa', phase: 'in_pausa' };
              jobs.set(id, next);
              emitUpdate(next);
            }
            return cb({ ok: true, transfers: [...jobs.values()] });
          }
          if (name === 'transfers:resume-all') {
            for (const [id, j] of jobs) {
              const next = { ...j, status: 'in_corso', phase: 'in_corso' };
              jobs.set(id, next);
              emitUpdate(next);
            }
            return cb({ ok: true, transfers: [...jobs.values()] });
          }
          if (name === 'transfers:cancel') {
            const j = { ...jobs.get(p.id), status: 'annullato', phase: 'annullato' };
            jobs.set(p.id, j);
            emitUpdate(j);
            return cb({ ok: true, transfer: j });
          }
          if (name === 'transfers:download-ticket') {
            return cb({ ok: true, url: '/artefatti/a1/scarica?ticket=t1', filename: 'ordini.csv' });
          }
          return cb({ ok: true });
        },
      };

      window.__completeExport = () => {
        const j = {
          ...jobs.get('job-exp'),
          status: 'completato',
          phase: 'completato',
          rows: 1000,
          snapshotSpezzato: true,
          warnings: ['Snapshot spezzato dalla pausa: i dati esportati potrebbero riflettere scritture intermedie.'],
          artifact: { id: 'a1', filename: 'ordini.csv', size: 48000 },
          summary: { righe: 1000, formato: 'CSV' },
        };
        jobs.set('job-exp', j);
        emitUpdate(j);
      };

      impostaSocket(fake);
      bindTransfersSocket();
      await syncTransfers();
    });

    // 1. Pannello visibile e con 2 trasferimenti
    await page.waitForSelector('#transfers-tray:not(.hidden)');
    assert.match(await page.locator('#transfers-tray-title').innerText(), /2 trasferimenti in corso/);
    assert.equal(await page.locator('.transfer-row').count(), 2);

    // 2. Collassa / Espandi
    await page.locator('#transfers-toggle-collapse').click();
    assert.equal(await page.locator('#transfers-tray').evaluate((el) => el.classList.contains('collapsed')), true);
    await page.locator('#transfers-toggle-collapse').click();
    assert.equal(await page.locator('#transfers-tray').evaluate((el) => el.classList.contains('collapsed')), false);

    // 3. Pausa singola e Pausa tutto / Riprendi tutto
    await page.locator('.transfer-row[data-transfer-id="job-exp"] [data-action="pause"]').click();
    assert.match(await page.locator('.transfer-row[data-transfer-id="job-exp"] .transfer-badge').innerText(), /In pausa/);

    await page.locator('#transfers-pause-all').click();
    assert.match(await page.locator('#transfers-tray-title').innerText(), /2 trasferimenti in pausa/);

    await page.locator('#transfers-resume-all').click();
    assert.match(await page.locator('#transfers-tray-title').innerText(), /2 trasferimenti in corso/);

    // 4. Completamento export mostra Scarica senza auto-download + dettagli con snapshotSpezzato
    await page.evaluate(() => window.__completeExport());
    const dlBtn = page.locator('.transfer-row[data-transfer-id="job-exp"] [data-action="download"]');
    await dlBtn.waitFor({ state: 'visible' });
    const callsBeforeDl = await page.evaluate(() => window.__trCalls.filter((c) => c.name === 'transfers:download-ticket').length);
    assert.equal(callsBeforeDl, 0, 'Nessun download automatico a sorpresa');

    await dlBtn.click();
    const callsAfterDl = await page.evaluate(() => window.__trCalls.filter((c) => c.name === 'transfers:download-ticket').length);
    assert.equal(callsAfterDl, 1, 'Click su Scarica emette transfers:download-ticket');

    await page.locator('.transfer-row[data-transfer-id="job-exp"] [data-action="details"]').click();
    assert.match(await page.locator('.transfer-row[data-transfer-id="job-exp"] .transfer-warning').innerText(), /Snapshot spezzato/);

    // 5. Annullamento import-collection chiede conferma esplicita
    let dialogMessage = '';
    page.once('dialog', async (dialog) => {
      dialogMessage = dialog.message();
      await dialog.accept();
    });
    await page.locator('.transfer-row[data-transfer-id="job-imp"] [data-action="cancel"]').click();
    await page.waitForFunction(() => {
      const el = document.querySelector('.transfer-row[data-transfer-id="job-imp"] .transfer-badge');
      return el && /Annullato/.test(el.textContent || '');
    });
    assert.match(dialogMessage, /batch già confermati/);

    assert.deepEqual(errors, [], `Errori pagina imprevisti: ${errors.join('; ')}`);
    console.log('  OK   E2E UI Trasferimenti: tray, collassa, pausa/ripresa, dettagli snapshot, scarica e conferma annullamento verificati');
  } finally {
    await browser.close();
    await server.stop();
  }
})();
