'use strict';

const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startTestServer } = require('./e2e-harness');

const mutant = process.argv.includes('--mutant');

(async () => {
  const server = await startTestServer({ port: 3209 });
  const browser = await chromium.launch();
  const errors = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(7000);
    page.on('pageerror', err => errors.push(err.message));

    if (mutant) {
      await page.route('**/js/dbtree.js', async route => {
        const res = await route.fetch();
        const src = await res.text();
        assert(src.includes('const SOGLIA_SKELETON_MS = 250;'));
        await route.fulfill({
          response: res,
          body: src.replace('const SOGLIA_SKELETON_MS = 250;', 'const SOGLIA_SKELETON_MS = 0;'),
        });
      });
    }

    await page.addInitScript(versione => localStorage.setItem('codedb:onboarding', JSON.stringify({
      visto: true, versioneVista: versione, traguardi: {}, checklistChiusa: true,
    })), require('../package.json').version);

    await page.goto(server.url);
    await page.waitForSelector('html[data-arc-ready="true"]');

    await page.evaluate(async () => {
      const t = await import('/js/tabs.js');
      const bar = await import('/js/tabbar.js');
      const workspace = await import('/js/workspace.js');
      const dbtree = await import('/js/dbtree.js');

      const databases = [
        { name: 'meteo_db', collections: [{ name: 'rilevazioni', count: 120 }] },
        { name: 'admin' },
        { name: 'config' },
        { name: 'local' },
        { name: 'dropchecker' },
        { name: 'broken_db' },
      ];

      const pending = new Map();
      const delays = {
        admin: 60,
        config: 450,
        local: 500,
        dropchecker: 600,
        broken_db: 60,
      };
      let brokenFail = true;

      (await import('/js/socket.js')).impostaSocket({
        connected: true,
        on() {},
        off() {},
        emit(name, msg, cb) {
          if (name === 'db:collections') {
            const db = msg.db;
            const ms = delays[db] ?? 60;
            const entry = {
              resolve: () => {
                if (db === 'broken_db' && brokenFail) {
                  cb?.({ ok: false, error: 'Permesso negato su broken_db' });
                } else {
                  cb?.({
                    ok: true,
                    collections: [
                      { name: `${db}_alpha`, count: 42 },
                      { name: `${db}_beta`, count: 7 },
                    ],
                  });
                }
              },
            };
            pending.set(db, entry);
            setTimeout(() => {
              if (pending.get(db) === entry) {
                pending.delete(db);
                entry.resolve();
              }
            }, ms);
            return;
          }
          if (name === 'db:list') {
            cb?.({ ok: true, databases });
            return;
          }
          if (name === 'db:search') {
            setTimeout(() => {
              cb?.({
                ok: true,
                databases: [{ name: 'admin', collections: [{ name: 'admin_alpha', count: 42 }] }],
              });
            }, 350);
            return;
          }
          cb?.({ ok: true, connections: [], databases, collections: [] });
        },
      });

      const tab = t.createTab({ id: 'mongo-test', connName: 'mongodb' });
      tab.dbType = 'mongodb';
      Object.assign(tab.state, { connected: true, connLabel: 'localhost:27017', dbType: 'mongodb', databases });
      t.tabs.activeId = tab.id;
      bar.renderTabBar();
      workspace.renderWorkspace();
      dbtree.renderDbTree(databases);

      window.__testTree = {
        dbtree,
        t,
        setBrokenFail(v) { brokenFail = v; },
      };
    });

    await page.waitForSelector('#db-tree .db > [data-db="admin"]');

    // 1. Risposta veloce (60ms <= 250ms): spinner sul chevron, nodo chiuso, nessun skeleton, apertura in un unico passaggio
    const fastCheck = await page.evaluate(() => {
      const label = document.querySelector('#db-tree .db > [data-db="admin"]');
      const sub = label.parentElement.querySelector(':scope > ul');
      const iconBefore = label.querySelector('.icon-db').getBoundingClientRect().left;
      label.click();
      const iconDuring = label.querySelector('.icon-db').getBoundingClientRect().left;
      const spinner = label.querySelector(':scope > .node-spinner');
      const chevronStyle = getComputedStyle(label.querySelector(':scope > .node-chevron'));
      const spinnerRect = spinner ? spinner.getBoundingClientRect() : null;
      return {
        expanded: label.getAttribute('aria-expanded'),
        busy: label.getAttribute('aria-busy'),
        isLoading: label.classList.contains('is-loading'),
        subHidden: sub.classList.contains('hidden'),
        skeletonCount: sub.querySelectorAll('.node-skeleton').length,
        hasCaricamentoText: sub.textContent.includes('caricamento'),
        chevronDisplay: chevronStyle.display,
        spinnerW: spinnerRect?.width || 0,
        spinnerH: spinnerRect?.height || 0,
        iconShift: Math.abs(iconDuring - iconBefore),
      };
    });
    assert.equal(fastCheck.expanded, 'false', 'Al clic veloce il nodo non si espande subito');
    assert.equal(fastCheck.busy, 'true');
    assert.equal(fastCheck.isLoading, true);
    assert.equal(fastCheck.subHidden, true, 'Sub rimane hidden prima della risposta veloce');
    assert.equal(fastCheck.skeletonCount, 0, 'Nessuno skeleton su risposta veloce');
    assert.equal(fastCheck.hasCaricamentoText, false);
    assert.equal(fastCheck.chevronDisplay, 'none', 'Chevron nascosto durante lo spinner');
    assert(fastCheck.spinnerW >= 13.5 && fastCheck.spinnerW <= 16.5, `Spinner 14-16px, trovato ${fastCheck.spinnerW}`);
    assert(fastCheck.iconShift < 0.6, `Icona DB non deve spostarsi (${fastCheck.iconShift}px)`);

    await page.waitForSelector('#db-tree [data-db="admin"][data-coll="admin_alpha"]');
    const fastDone = await page.evaluate(() => {
      const label = document.querySelector('#db-tree .db > [data-db="admin"]');
      const sub = label.parentElement.querySelector(':scope > ul');
      return {
        expanded: label.getAttribute('aria-expanded'),
        busy: label.getAttribute('aria-busy'),
        isLoading: label.classList.contains('is-loading'),
        hasSpinner: !!label.querySelector(':scope > .node-spinner'),
        subHidden: sub.classList.contains('hidden'),
        colls: [...sub.querySelectorAll('.coll')].map(el => el.textContent.trim()),
      };
    });
    assert.equal(fastDone.expanded, 'true');
    assert.equal(fastDone.busy, null);
    assert.equal(fastDone.isLoading, false);
    assert.equal(fastDone.hasSpinner, false);
    assert.equal(fastDone.subHidden, false);
    assert.equal(fastDone.colls.length, 2);
    console.log('OK 1. Risposta veloce: spinner su chevron, zero skeleton, apertura unica');

    // 2. Risposta lenta (450ms > 250ms): prima chiuso con spinner, poi 2 skeleton allineati, poi collezioni reali
    await page.evaluate(() => {
      document.querySelector('#db-tree .db > [data-db="config"]').click();
    });
    const slowImmediate = await page.evaluate(() => {
      const label = document.querySelector('#db-tree .db > [data-db="config"]');
      const sub = label.parentElement.querySelector(':scope > ul');
      return {
        expanded: label.getAttribute('aria-expanded'),
        subHidden: sub.classList.contains('hidden'),
        skeletons: sub.querySelectorAll('.node-skeleton').length,
      };
    });
    assert.equal(slowImmediate.expanded, 'false');
    assert.equal(slowImmediate.subHidden, true);
    assert.equal(slowImmediate.skeletons, 0);

    await page.waitForTimeout(300);
    const slowSkeleton = await page.evaluate(() => {
      const label = document.querySelector('#db-tree .db > [data-db="config"]');
      const sub = label.parentElement.querySelector(':scope > ul');
      const rows = [...sub.querySelectorAll('.coll.node-skeleton')];
      const realCollH = document.querySelector('#db-tree .coll:not(.node-skeleton) > .node-label').getBoundingClientRect().height;
      return {
        expanded: label.getAttribute('aria-expanded'),
        isLoading: label.classList.contains('is-loading'),
        subHidden: sub.classList.contains('hidden'),
        count: rows.length,
        realCollH,
        rows: rows.map(r => {
          const icon = r.querySelector('.node-skeleton-icon').getBoundingClientRect();
          const bar = r.querySelector('.node-skeleton-bar');
          const barRect = bar.getBoundingClientRect();
          return {
            h: r.querySelector('.node-label').getBoundingClientRect().height,
            iconW: icon.width,
            iconH: icon.height,
            barStyleW: bar.style.width,
            barW: barRect.width,
          };
        }),
      };
    });
    assert.equal(slowSkeleton.expanded, 'true');
    assert.equal(slowSkeleton.isLoading, true, 'Spinner resta visibile mentre lo skeleton è mostrato');
    assert.equal(slowSkeleton.subHidden, false);
    assert.equal(slowSkeleton.count, 1, 'Deve comparire 1 riga skeleton');
    assert.equal(slowSkeleton.rows[0].barStyleW, '65%');
    for (const r of slowSkeleton.rows) {
      assert(Math.abs(r.iconW - 14) < 0.6 && Math.abs(r.iconH - 14) < 0.6, `Icona skeleton 14x14px, trovata ${r.iconW}x${r.iconH}`);
      assert(Math.abs(r.h - slowSkeleton.realCollH) < 1, `Altezza skeleton ${r.h}px != collezione ${slowSkeleton.realCollH}px`);
    }

    await page.waitForSelector('#db-tree [data-db="config"][data-coll="config_alpha"]');
    const slowDone = await page.evaluate(() => {
      const label = document.querySelector('#db-tree .db > [data-db="config"]');
      const sub = label.parentElement.querySelector(':scope > ul');
      return {
        isLoading: label.classList.contains('is-loading'),
        skeletons: sub.querySelectorAll('.node-skeleton').length,
        colls: sub.querySelectorAll('.coll:not(.node-skeleton)').length,
      };
    });
    assert.equal(slowDone.isLoading, false);
    assert.equal(slowDone.skeletons, 0);
    assert.equal(slowDone.colls, 2);
    console.log('OK 2. Risposta lenta: spinner -> 1 skeleton 14x14 + 65% -> collezioni reali');

    // 3. Secondo clic durante il caricamento (prima e dopo la soglia): annulla espansione e ignora risposta tardiva
    await page.evaluate(() => {
      const local = document.querySelector('#db-tree .db > [data-db="local"]');
      local.click();
      local.click(); // annulla subito prima della soglia
    });
    await page.evaluate(() => {
      document.querySelector('#db-tree .db > [data-db="dropchecker"]').click();
    });
    await page.waitForTimeout(300); // skeleton aperto su dropchecker
    await page.evaluate(() => {
      document.querySelector('#db-tree .db > [data-db="dropchecker"]').click(); // annulla con skeleton visibile
    });
    await page.waitForTimeout(450); // lascia arrivare le risposte tardive (500ms/600ms)
    const cancelled = await page.evaluate(() => {
      return ['local', 'dropchecker'].map(name => {
        const label = document.querySelector(`#db-tree .db > [data-db="${name}"]`);
        const sub = label.parentElement.querySelector(':scope > ul');
        return {
          name,
          expanded: label.getAttribute('aria-expanded'),
          isLoading: label.classList.contains('is-loading'),
          subHidden: sub.classList.contains('hidden'),
          realColls: sub.querySelectorAll('.coll:not(.node-skeleton)').length,
        };
      });
    });
    for (const c of cancelled) {
      assert.equal(c.expanded, 'false', `${c.name} deve restare chiuso`);
      assert.equal(c.isLoading, false, `${c.name} non deve restare in caricamento`);
      assert.equal(c.subHidden, true, `${c.name} sub deve essere nascosto`);
      assert.equal(c.realColls, 0, `${c.name} deve ignorare la risposta annullata`);
    }
    console.log('OK 3. Secondo clic annulla sia prima che dopo lo skeleton e ignora risposte in volo');

    // 4. Errore inline con Riprova + recupero al clic successivo
    await page.evaluate(() => {
      document.querySelector('#db-tree .db > [data-db="broken_db"]').click();
    });
    await page.waitForTimeout(180);
    const errState = await page.evaluate(() => {
      const label = document.querySelector('#db-tree .db > [data-db="broken_db"]');
      const sub = label.parentElement.querySelector(':scope > ul');
      return {
        expanded: label.getAttribute('aria-expanded'),
        isLoading: label.classList.contains('is-loading'),
        subHidden: sub.classList.contains('hidden'),
        text: sub.textContent,
      };
    });
    assert.equal(errState.expanded, 'true', 'Su errore il ramo si apre per mostrare il box inline');
    assert.equal(errState.isLoading, false);
    assert.equal(errState.subHidden, false);
    assert(errState.text.includes('Permesso negato'), `Box errore atteso, trovato: ${errState.text}`);

    await page.evaluate(() => {
      window.__testTree.setBrokenFail(false);
      const label = document.querySelector('#db-tree .db > [data-db="broken_db"]');
      label.click(); // chiude errore
      label.click(); // riapre e riprova
    });
    await page.waitForSelector('#db-tree [data-db="broken_db"][data-coll="broken_db_alpha"]');
    console.log('OK 4. Errore mostra box inline con Riprova e riapertura riprova il caricamento');

    // 5. Ricerca #db-search: mostra righe skeleton al posto di "ricerca in corso…"
    await page.locator('#db-search').fill('adm');
    await page.waitForTimeout(360); // debounce 300ms + 60ms dentro db:search (350ms)
    const searchLoading = await page.evaluate(() => {
      const tree = document.getElementById('db-tree');
      return {
        busy: tree.getAttribute('aria-busy'),
        skeletons: tree.querySelectorAll('.db.node-skeleton').length,
        hasOldText: tree.textContent.includes('ricerca in corso'),
      };
    });
    assert.equal(searchLoading.busy, 'true');
    assert.equal(searchLoading.skeletons, 3);
    assert.equal(searchLoading.hasOldText, false);
    await page.waitForSelector('#db-tree [data-db="admin"][data-coll="admin_alpha"]');
    assert.equal(await page.locator('#db-tree').getAttribute('aria-busy'), null);
    console.log('OK 5. Ricerca #db-search usa righe skeleton e rimuove aria-busy a fine ricerca');

    // 6. Riapertura automatica (state.expandedDbs) + prefers-reduced-motion: reduce
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => {
      // `config` è già in state.expandedDbs dallo scenario 2: renderDbTree lo riapre in automatico con logica ibrida
      window.__testTree.dbtree.renderDbTree([{ name: 'config' }]);
    });
    await page.waitForTimeout(300);
    const reduced = await page.evaluate(() => {
      const spinner = document.querySelector('#db-tree .node-spinner');
      const sk = document.querySelector('#db-tree .node-skeleton-bar');
      return {
        spinnerAnim: spinner ? getComputedStyle(spinner).animationName : null,
        skAnim: sk ? getComputedStyle(sk).animationName : null,
      };
    });
    assert.equal(reduced.spinnerAnim, 'none', 'Spinner senza animazione con reduced-motion');
    assert.equal(reduced.skAnim, 'none', 'Skeleton senza shimmer con reduced-motion');
    await page.waitForSelector('#db-tree [data-db="config"][data-coll="config_alpha"]');
    console.log('OK 6. Riapertura automatica e prefers-reduced-motion verificati');

    assert.deepEqual(errors, [], `Errori console: ${errors.join('; ')}`);
    console.log('PASS e2e-dbtree-loading');
  } finally {
    await browser.close();
    await server.stop();
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
