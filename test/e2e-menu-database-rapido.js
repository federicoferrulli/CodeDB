'use strict';

// Verifica la barra superiore di azioni rapide dei menu contestuali database e
// collection/tabella: icone Lucide (zero emoji), divisori verticali, adattamento
// MongoDB/MySQL/PG, 4 card desktop vs 3 card mobile su collection/tabella,
// tooltip completi, navigazione tastiera 2D (←/→ nella barra, ↑/↓ tra barra e
// lista), click reali e resa desktop/mobile in tema scuro e chiaro.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { startTestServer } = require('./e2e-harness');

(async () => {
  const server = await startTestServer({ port: 3224 });
  const browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const dir = 'test-reports/menu-database-rapido';
  fs.mkdirSync(dir, { recursive: true });

  try {
    if (process.argv.includes('--mutant-layout')) {
      await page.route('**/css/arc-theme.css', async route => {
        const res = await route.fetch();
        await route.fulfill({
          response: res,
          body: (await res.text()) + '\n.context-menu:has(.menu-azioni-rapide) { min-width: 120px !important; width: 120px !important; }',
        });
      });
    }
    if (process.argv.includes('--mutant-kbd')) {
      await page.route('**/js/utils.js', async route => {
        const res = await route.fetch();
        const body = (await res.text()).replace("e.key === 'ArrowRight'", "e.key === '__Disabilitato__'");
        await route.fulfill({ response: res, body });
      });
    }
    if (process.argv.includes('--mutant-coll')) {
      await page.route('**/js/dbtree.js', async route => {
        const res = await route.fetch();
        const body = (await res.text()).replace("const split = splitDisponibile();", "const split = true;");
        await route.fulfill({ response: res, body });
      });
    }

    await page.addInitScript(version => {
      localStorage.setItem('codedb:onboarding', JSON.stringify({ visto: true, versioneVista: version, checklistChiusa: true }));
      localStorage.setItem('codedb:tema', 'dark');
    }, require('../package.json').version);

    await page.goto(server.url);
    await page.waitForSelector('html[data-arc-ready="true"]');

    const setupDb = async (dbType, dbName = 'negozio', collections = []) => {
      await page.evaluate(async ({ dbType, dbName, collections }) => {
        const { createTab, tabs } = await import('/js/tabs.js');
        const { state } = await import('/js/state.js');
        const { impostaSocket } = await import('/js/socket.js');
        const { renderDbTree } = await import('/js/dbtree.js');
        const { renderWorkspace } = await import('/js/workspace.js');
        if (!tabs.list.some(t => t.id === 'db-menu-test')) {
          createTab({ id: 'db-menu-test', connName: 'Test DB' });
        }
        const tab = tabs.list.find(t => t.id === 'db-menu-test');
        tab.dbType = dbType;
        tabs.activeId = tab.id;
        Object.assign(state, {
          connected: true,
          dbType,
          db: dbName,
          coll: null,
          databases: [{ name: dbName, collections }],
          docs: [],
          columns: [],
        });
        window.__menuEvents = [];
        const fake = {
          connected: true,
          on() {},
          off() {},
          timeout() {
            return { emit: (n, p, cb) => fake.emit(n, p, r => cb(null, r)) };
          },
          emit(name, payload, cb) {
            window.__menuEvents.push({ name, payload });
            cb?.({ ok: true, databases: [{ name: dbName, collections }], collections, relations: [], docs: [], columns: [], total: 0, indexes: [], stats: {} });
          },
        };
        impostaSocket(fake);
        renderWorkspace();
        renderDbTree([{ name: dbName, collections }]);
      }, { dbType, dbName, collections });
    };

    const menu = page.locator('#context-menu');
    const apriMenuDb = async () => {
      const node = page.locator('#db-tree .db > .node-label').first();
      await node.click({ button: 'right' });
      await menu.waitFor({ state: 'visible' });
    };
    const apriMenuColl = async () => {
      const node = page.locator('#db-tree .coll > .node-label').first();
      await node.click({ button: 'right' });
      await menu.waitFor({ state: 'visible' });
    };

    const verificaMenuInViewport = async () => {
      const b = await menu.evaluate(el => {
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          scrollW: el.scrollWidth,
          clientW: el.clientWidth,
          w: innerWidth,
          h: innerHeight,
        };
      });
      assert(b.scrollW <= b.clientW + 1, `Overflow orizzontale nel menu: ${JSON.stringify(b)}`);
      assert(b.left >= 0 && b.right <= b.w + 1 && b.top >= 0 && b.bottom <= b.h + 1, `Menu fuori viewport: ${JSON.stringify(b)}`);
    };

    // --- 1. MongoDB: struttura, icone Lucide, divisori verticali, etichette ---
    await setupDb('mongodb', 'negozio');
    await apriMenuDb();
    await verificaMenuInViewport();
    await menu.screenshot({ path: `${dir}/db-menu-scuro.png` });

    const infoMongo = await menu.evaluate(el => {
      const barra = el.querySelector('li.menu-azioni-rapide');
      const celle = [...el.querySelectorAll('.menu-azione-cella')];
      const bottoni = [...el.querySelectorAll('.menu-azione-rapida[role="menuitem"]')];
      const vociLista = [...el.querySelectorAll(':scope > li[role="menuitem"]')];
      const nonResi = [...el.querySelectorAll('i[data-lucide]')].length;
      const beforeBarra = barra ? getComputedStyle(barra, '::before').content : null;
      const divisori = celle.slice(1).map(c => {
        const st = getComputedStyle(c, '::before');
        return { content: st.content, width: parseFloat(st.width) };
      });
      return {
        haBarra: !!barra,
        ruoloBarra: barra?.getAttribute('role'),
        beforeBarra,
        divisori,
        nonResi,
        rapide: bottoni.map(b => {
          const et = b.querySelector('.menu-azione-etichetta');
          const r = b.getBoundingClientRect();
          return {
            label: et?.textContent?.trim(),
            ariaLabel: b.getAttribute('aria-label'),
            title: b.getAttribute('title'),
            haSvg: !!b.querySelector('svg.lucide'),
            width: Math.round(r.width),
            height: Math.round(r.height),
            troncata: et ? et.scrollWidth > et.clientWidth + 1 : false,
          };
        }),
        lista: vociLista.map(li => ({
          label: li.querySelector('.menu-label')?.textContent?.trim(),
          danger: li.classList.contains('danger'),
          haSvg: !!li.querySelector('svg.lucide'),
        })),
        tuttoTesto: el.textContent,
      };
    });

    assert.equal(infoMongo.haBarra, true, 'La barra azioni rapide deve essere presente');
    assert.equal(infoMongo.ruoloBarra, 'none', 'Il wrapper li della barra deve avere role="none"');
    assert.equal(infoMongo.beforeBarra, 'none', 'Nessun pseudo-elemento ::before fantasma sulla riga azioni rapide');
    assert.equal(infoMongo.nonResi, 0, 'Tutte le icone Lucide devono essere renderizzate in SVG');
    assert(!/\p{Extended_Pictographic}/u.test(infoMongo.tuttoTesto), 'Nessuna emoji nel menu contestuale');
    assert.equal(infoMongo.divisori.length, 3, 'Devono esserci 3 divisori verticali tra le 4 icone');
    assert(infoMongo.divisori.every(d => d.content !== 'none' && d.width >= 1), `Divisori non visibili: ${JSON.stringify(infoMongo.divisori)}`);

    assert.deepEqual(infoMongo.rapide.map(r => r.label), ['Query', 'UML', 'Collection', 'Aggiorna']);
    assert.deepEqual(infoMongo.rapide.map(r => r.ariaLabel), [
      'Query & Aggregate su questo database',
      'Diagramma UML del database',
      'Nuova collection…',
      'Aggiorna elenco',
    ]);
    assert.deepEqual(infoMongo.rapide.map(r => r.title), infoMongo.rapide.map(r => r.ariaLabel));
    assert(infoMongo.rapide.every(r => r.haSvg), 'Tutte le 4 azioni rapide devono avere un SVG Lucide');
    assert(infoMongo.rapide.every(r => !r.troncata), `Etichette rapide troncate: ${JSON.stringify(infoMongo.rapide)}`);
    const widths = infoMongo.rapide.map(r => r.width);
    assert(Math.max(...widths) - Math.min(...widths) <= 4, `Le 4 colonne devono avere larghezza uniforme: ${JSON.stringify(widths)}`);

    assert.deepEqual(infoMongo.lista.map(v => v.label), [
      'Nuovo database…',
      'Rinomina…',
      'Esporta o copia…',
      'Importa…',
      'Elimina database…',
    ]);
    assert(infoMongo.lista.every(v => v.haSvg), 'Tutte le 5 voci sotto devono avere un SVG Lucide');
    assert.equal(infoMongo.lista.at(-1).danger, true, 'Elimina database… deve avere stile danger');

    // --- 2. Navigazione da tastiera 2D ---
    const attivo = () => page.evaluate(() => {
      const el = document.activeElement;
      return el?.getAttribute('aria-label') || el?.textContent?.trim();
    });
    assert.equal(await attivo(), 'Query & Aggregate su questo database', 'Focus iniziale sulla prima azione rapida');
    await page.keyboard.press('ArrowRight');
    assert.equal(await attivo(), 'Diagramma UML del database');
    await page.keyboard.press('ArrowRight');
    assert.equal(await attivo(), 'Nuova collection…');
    await page.keyboard.press('ArrowRight');
    assert.equal(await attivo(), 'Aggiorna elenco');
    await page.keyboard.press('ArrowRight');
    assert.equal(await attivo(), 'Query & Aggregate su questo database', 'ArrowRight fa wrap sulla barra');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await attivo(), 'Aggiorna elenco', 'ArrowLeft fa wrap sulla barra');
    await page.keyboard.press('ArrowDown');
    assert.equal(await attivo(), 'Nuovo database…', 'ArrowDown scende dalla barra alla prima voce della lista');
    await page.keyboard.press('ArrowDown');
    assert.equal(await attivo(), 'Rinomina…');
    await page.keyboard.press('ArrowUp');
    assert.equal(await attivo(), 'Nuovo database…');
    await page.keyboard.press('ArrowUp');
    assert.equal(await attivo(), 'Query & Aggregate su questo database', 'ArrowUp risale dalla lista alla barra');
    await page.keyboard.press('ArrowUp');
    assert.equal(await attivo(), 'Elimina database…', 'ArrowUp dalla barra fa wrap in fondo');
    await page.keyboard.press('Home');
    assert.equal(await attivo(), 'Query & Aggregate su questo database');
    await page.keyboard.press('End');
    assert.equal(await attivo(), 'Elimina database…');

    // Invio su Aggiorna esegue il callback reale (`db:list`)
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await attivo(), 'Aggiorna elenco');
    await page.keyboard.press('Enter');
    await menu.waitFor({ state: 'hidden' });
    assert(await page.evaluate(() => window.__menuEvents.some(e => e.name === 'db:list')), 'Enter su Aggiorna chiama db:list');

    // Click reale su "+ Collection" apre la modale di creazione
    await apriMenuDb();
    await menu.getByRole('menuitem', { name: 'Nuova collection…' }).click();
    await menu.waitFor({ state: 'hidden' });
    await page.waitForSelector('#collcreate-overlay[data-arc-dialog="open"]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#collcreate-overlay[data-arc-dialog="open"]', { state: 'hidden' });

    // --- 3. Tema chiaro + PostgreSQL ("schema" / "Tabella") ---
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await setupDb('postgresql', 'public');
    await apriMenuDb();
    await verificaMenuInViewport();
    await menu.screenshot({ path: `${dir}/db-menu-chiaro.png` });

    const infoPg = await menu.evaluate(el => ({
      rapideLabel: [...el.querySelectorAll('.menu-azione-rapida .menu-azione-etichetta')].map(s => s.textContent.trim()),
      rapideAria: [...el.querySelectorAll('.menu-azione-rapida')].map(b => b.getAttribute('aria-label')),
      lista: [...el.querySelectorAll(':scope > li[role="menuitem"] .menu-label')].map(s => s.textContent.trim()),
    }));
    assert.deepEqual(infoPg.rapideLabel, ['Query', 'UML', 'Tabella', 'Aggiorna']);
    assert.deepEqual(infoPg.rapideAria, [
      'Query & Aggregate su questo schema',
      'Diagramma UML dello schema',
      'Nuova tabella…',
      'Aggiorna elenco',
    ]);
    assert.deepEqual(infoPg.lista, [
      'Nuovo schema…',
      'Rinomina…',
      'Esporta…',
      'Importa…',
      'Elimina schema…',
    ]);
    await page.keyboard.press('Escape');

    // --- 4. MySQL ("database" / "Tabella") ---
    await setupDb('mysql', 'vendite');
    await apriMenuDb();
    const infoMysql = await menu.evaluate(el => ({
      rapideLabel: [...el.querySelectorAll('.menu-azione-rapida .menu-azione-etichetta')].map(s => s.textContent.trim()),
      lista: [...el.querySelectorAll(':scope > li[role="menuitem"] .menu-label')].map(s => s.textContent.trim()),
    }));
    assert.deepEqual(infoMysql.rapideLabel, ['Query', 'UML', 'Tabella', 'Aggiorna']);
    assert.deepEqual(infoMysql.lista, [
      'Nuovo database…',
      'Rinomina…',
      'Esporta…',
      'Importa…',
      'Elimina database…',
    ]);
    await page.keyboard.press('Escape');

    // --- 5. Mobile 390px e 320px: target touch >= 44px e nessuno straripamento ---
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await setupDb('mongodb', 'negozio');
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 740 });
      await page.locator('#mobile-nav-dbs').click();
      await page.locator('#db-tree').waitFor({ state: 'visible' });
      await page.locator('#db-tree > .db > .node-actions').first().click();
      await menu.waitFor({ state: 'visible' });
      await verificaMenuInViewport();
      if (width === 390) await menu.screenshot({ path: `${dir}/db-menu-mobile.png` });
      const mobile = await menu.evaluate(el => [...el.querySelectorAll('.menu-azione-rapida')].map(b => {
        const r = b.getBoundingClientRect();
        const et = b.querySelector('.menu-azione-etichetta');
        return { h: Math.round(r.height), w: Math.round(r.width), troncata: et ? et.scrollWidth > et.clientWidth + 1 : false };
      }));
      assert(mobile.every(m => m.h >= 44 && !m.troncata), `Mobile ${width}px non valido: ${JSON.stringify(mobile)}`);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      await page.keyboard.press('Escape');
      await page.locator('.arc-navigation-sheet').waitFor({ state: 'detached' });
    }

    // --- 6. Menu collection/tabella (desktop MongoDB, scuro) ---
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await setupDb('mongodb', 'negozio', [{ name: 'ordini', count: 42 }]);
    await apriMenuColl();
    await verificaMenuInViewport();
    await menu.screenshot({ path: `${dir}/coll-menu-scuro.png` });

    const infoCollMongo = await menu.evaluate(el => {
      const barra = el.querySelector('li.menu-azioni-rapide');
      const celle = [...el.querySelectorAll('.menu-azione-cella')];
      const bottoni = [...el.querySelectorAll('.menu-azione-rapida[role="menuitem"]')];
      const figli = [...el.children];
      const vociLista = [...el.querySelectorAll(':scope > li[role="menuitem"]')];
      const nonResi = [...el.querySelectorAll('i[data-lucide]')].length;
      const divisori = celle.slice(1).map(c => {
        const st = getComputedStyle(c, '::before');
        return { content: st.content, width: parseFloat(st.width) };
      });
      const eliminaIdx = figli.findIndex(f => f.classList.contains('danger'));
      return {
        haBarra: !!barra,
        nonResi,
        divisori,
        eliminaPrecedutoDaSeparatore: eliminaIdx > 0 && figli[eliminaIdx - 1].classList.contains('separator'),
        rapide: bottoni.map(b => {
          const et = b.querySelector('.menu-azione-etichetta');
          const r = b.getBoundingClientRect();
          return {
            label: et?.textContent?.trim(),
            ariaLabel: b.getAttribute('aria-label'),
            title: b.getAttribute('title'),
            haSvg: !!b.querySelector('svg.lucide'),
            width: Math.round(r.width),
            troncata: et ? et.scrollWidth > et.clientWidth + 1 : false,
          };
        }),
        lista: vociLista.map(li => ({
          label: li.querySelector('.menu-label')?.textContent?.trim(),
          title: li.getAttribute('title'),
          danger: li.classList.contains('danger'),
          haSvg: !!li.querySelector('svg.lucide'),
        })),
        tuttoTesto: el.textContent,
      };
    });

    assert.equal(infoCollMongo.haBarra, true, 'La barra azioni rapide deve essere presente sul menu collection');
    assert.equal(infoCollMongo.nonResi, 0, 'Tutte le icone Lucide del menu collection devono essere renderizzate');
    assert(!/\p{Extended_Pictographic}/u.test(infoCollMongo.tuttoTesto), 'Nessuna emoji nel menu collection');
    assert.equal(infoCollMongo.divisori.length, 3, 'Devono esserci 3 divisori verticali tra le 4 card su desktop');
    assert(infoCollMongo.divisori.every(d => d.content !== 'none' && d.width >= 1));
    assert.equal(infoCollMongo.eliminaPrecedutoDaSeparatore, true, 'Elimina collection… deve essere isolata da un separatore');

    assert.deepEqual(infoCollMongo.rapide.map(r => r.label), ['Dati', 'Affianca', 'Dettagli', 'UML']);
    assert.deepEqual(infoCollMongo.rapide.map(r => r.ariaLabel), [
      'Apri dati',
      'Affianca in Split-View',
      'Dettagli collection',
      'Diagramma UML',
    ]);
    assert(infoCollMongo.rapide.every(r => r.haSvg && !r.troncata));
    const collWidths = infoCollMongo.rapide.map(r => r.width);
    assert(Math.max(...collWidths) - Math.min(...collWidths) <= 4, `Card collection non uniformi: ${JSON.stringify(collWidths)}`);

    assert.deepEqual(infoCollMongo.lista.map(v => v.label), [
      'Affianca in nuova area',
      'Rinomina…',
      'Esporta o copia…',
      'Esporta EJSON',
      'Importa…',
      'Elimina collection…',
    ]);
    assert.deepEqual(infoCollMongo.lista.map(v => v.title), [
      'Affianca in una nuova area Split-View',
      'Rinomina collection…',
      'Copia su MongoDB o esporta con opzioni…',
      'Esporta EJSON (interoperabilità)',
      'Importa nella collection…',
      null,
    ]);
    assert(infoCollMongo.lista.every(v => v.haSvg));
    assert.equal(infoCollMongo.lista.at(-1).danger, true);

    // Tastiera 2D sul menu collection
    assert.equal(await attivo(), 'Apri dati');
    await page.keyboard.press('ArrowRight');
    assert.equal(await attivo(), 'Affianca in Split-View');
    await page.keyboard.press('ArrowDown');
    assert.equal(await attivo(), 'Affianca in nuova area');
    await page.keyboard.press('End');
    assert.equal(await attivo(), 'Elimina collection…');
    await page.keyboard.press('Home');
    assert.equal(await attivo(), 'Apri dati');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    assert.equal(await attivo(), 'Dettagli collection');
    await page.keyboard.press('Enter');
    await menu.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(async () => (await import('/js/state.js')).state.view), 'details', 'Invio su Dettagli attiva la vista details');

    // --- 7. Menu tabella (desktop PostgreSQL/MySQL, tema chiaro) ---
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await setupDb('postgresql', 'public', [{ name: 'clienti', count: 10 }]);
    await apriMenuColl();
    await verificaMenuInViewport();
    await menu.screenshot({ path: `${dir}/coll-menu-chiaro.png` });

    const infoCollSql = await menu.evaluate(el => ({
      rapideLabel: [...el.querySelectorAll('.menu-azione-rapida .menu-azione-etichetta')].map(s => s.textContent.trim()),
      rapideAria: [...el.querySelectorAll('.menu-azione-rapida')].map(b => b.getAttribute('aria-label')),
      lista: [...el.querySelectorAll(':scope > li[role="menuitem"]')].map(li => ({
        label: li.querySelector('.menu-label')?.textContent?.trim(),
        title: li.getAttribute('title'),
      })),
    }));
    assert.deepEqual(infoCollSql.rapideLabel, ['Dati', 'Affianca', 'Dettagli', 'UML']);
    assert.deepEqual(infoCollSql.rapideAria, ['Apri dati', 'Affianca in Split-View', 'Dettagli tabella', 'Diagramma UML']);
    assert.deepEqual(infoCollSql.lista, [
      { label: 'Affianca in nuova area', title: 'Affianca in una nuova area Split-View' },
      { label: 'Rinomina…', title: 'Rinomina tabella…' },
      { label: 'Esporta con opzioni…', title: 'Esporta SQL o CodeDB con opzioni…' },
      { label: 'Esporta CSV (fogli)', title: 'Esporta CSV (sicuro per fogli di calcolo)' },
      { label: 'Esporta CSV letterale', title: null },
      { label: 'Esporta SQL (INSERT)', title: null },
      { label: 'Importa…', title: 'Importa nella tabella…' },
      { label: 'Elimina tabella…', title: null },
    ]);
    await page.keyboard.press('Escape');

    // --- 8. Menu collection su mobile (390px e 320px): 3 card senza Split-View ---
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await setupDb('mongodb', 'negozio', [{ name: 'ordini', count: 42 }]);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 740 });
      await page.locator('#mobile-nav-dbs').click();
      await page.locator('#db-tree .coll > .node-actions').first().waitFor({ state: 'visible' });
      await page.locator('#db-tree .coll > .node-actions').first().click();
      await menu.waitFor({ state: 'visible' });
      await verificaMenuInViewport();
      if (width === 390) await menu.screenshot({ path: `${dir}/coll-menu-mobile.png` });
      const mobileColl = await menu.evaluate(el => ({
        rapide: [...el.querySelectorAll('.menu-azione-rapida')].map(b => {
          const r = b.getBoundingClientRect();
          const et = b.querySelector('.menu-azione-etichetta');
          return {
            label: et?.textContent?.trim(),
            h: Math.round(r.height),
            w: Math.round(r.width),
            troncata: et ? et.scrollWidth > et.clientWidth + 1 : false,
          };
        }),
        lista: [...el.querySelectorAll(':scope > li[role="menuitem"] .menu-label')].map(s => s.textContent.trim()),
      }));
      assert.deepEqual(mobileColl.rapide.map(m => m.label), ['Dati', 'Dettagli', 'UML'], `Su mobile ${width}px devono esserci solo 3 card senza Affianca`);
      assert(mobileColl.rapide.every(m => m.h >= 44 && !m.troncata), `Mobile collection ${width}px non valido: ${JSON.stringify(mobileColl.rapide)}`);
      assert.deepEqual(mobileColl.lista, [
        'Rinomina…',
        'Esporta o copia…',
        'Esporta EJSON',
        'Importa…',
        'Elimina collection…',
      ]);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      await page.keyboard.press('Escape');
      await page.locator('.arc-navigation-sheet').waitFor({ state: 'detached' });
    }

    assert.deepEqual(errors, [], `Errori JS in pagina: ${errors.join('; ')}`);
    console.log('  OK menu-database-rapido: database e collection/tabella con barra azioni rapide Lucide, divisori, MongoDB/PG/MySQL, tastiera 2D, callback reali, desktop/mobile chiaro/scuro');
  } finally {
    await browser.close();
    await server.stop();
  }
})().catch(err => {
  console.error(err);
  process.exit(1);
});
