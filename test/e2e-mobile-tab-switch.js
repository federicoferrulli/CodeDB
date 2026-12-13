'use strict';

// Verifica lo switch in-place tra le tab della barra inferiore mobile
// (Connessioni, Database, Schede): niente rimontaggio del BottomSheet,
// bottom bar ferma, detent preservato, crossfade leggero e chiusura animata
// al ritocco della tab attiva.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startTestServer } = require('./e2e-harness');

const mutant = process.argv.includes('--mutant');

async function preparaPagina(page, url) {
  await page.addInitScript(version => {
    localStorage.setItem('codedb:onboarding', JSON.stringify({ visto: true, versioneVista: version, traguardi: {}, checklistChiusa: true }));
  }, require('../package.json').version);
  if (mutant) {
    // Controprova: ripristina il vecchio comportamento (smontaggio immediato ad ogni switch).
    await page.route('**/js/responsive.js', async route => {
      const response = await route.fetch();
      const source = await response.text();
      await route.fulfill({
        response,
        body: source.replace(
          'openNavigationSheet(el, ({ replaced = false } = {}) => {',
          'closeDrawers({ immediate: true }); el.classList.add("open"); openNavigationSheet(el, ({ replaced = false } = {}) => {'
        ),
      });
    });
  }
  await page.goto(url);
  await page.waitForSelector('html[data-arc-ready="true"]');
  await page.evaluate(async () => {
    const { createTab, tabs } = await import('/js/tabs.js');
    const collections = ['ordini', 'clienti'].map(name => ({ name }));
    const databases = [{ name: 'vendite', collections }];
    (await import('/js/socket.js')).impostaSocket({
      on() {}, off() {},
      emit(event, payload, cb) {
        cb?.({ ok: true, databases, collections, connections: [{ name: 'Produzione', label: 'localhost', dbType: 'mysql' }], docs: [{ id: 1, nome: 'Ada' }], columns: ['id', 'nome'], total: 1, fields: [], indexes: [] });
      },
    });
    const tab = createTab({ id: 'switch-test' });
    tab.label = 'Produzione';
    tab.dbType = 'mysql';
    tabs.activeId = tab.id;
    Object.assign(tab.state, { connected: true, connLabel: tab.label, dbType: 'mysql', databases, expandedDbs: new Set(['vendite']) });
    (await import('/js/tabbar.js')).renderTabBar();
    (await import('/js/workspace.js')).renderWorkspace();
    const { openCollTab } = await import('/js/colltabs.js');
    openCollTab('vendite', 'ordini');
    (await import('/js/connmanager.js')).loadSavedConnections();
  });
}

(async () => {
  const server = await startTestServer({ port: 3209 });
  const browser = await chromium.launch();
  try {
    // 1. Animazioni attive: switch in-place, detent preservato, crossfade ~120ms, chiusura animata.
    {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'no-preference' });
      page.setDefaultTimeout(5000);
      page.setDefaultNavigationTimeout(30000);
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      try {
        await preparaPagina(page, server.url);

        // Traccia la posizione della bottom nav fin da prima dell'apertura fino a dopo la chiusura:
        // non deve mai scorrere via né risalire insieme al BottomSheet.
        await page.evaluate(() => {
          const nav = document.getElementById('mobile-bottom-nav');
          window.__navTopBefore = nav.getBoundingClientRect().top;
          window.__maxNavTopDelta = 0;
          window.__trackNav = true;
          const trackNav = () => {
            const cur = document.getElementById('mobile-bottom-nav');
            if (cur) window.__maxNavTopDelta = Math.max(window.__maxNavTopDelta, Math.abs(cur.getBoundingClientRect().top - window.__navTopBefore));
            if (window.__trackNav) requestAnimationFrame(trackNav);
          };
          requestAnimationFrame(trackNav);
        });

        // Apri Connessioni
        await page.locator('#mobile-nav-conns').tap();
        await page.locator('.arc-navigation-sheet').waitFor();
        await page.waitForTimeout(380); // attende fine animazione apertura

        // Espandi al detent alto (94%)
        await page.getByRole('button', { name: 'Espandi pannello', exact: true }).tap();
        await page.waitForFunction(() => document.querySelector('.arc-navigation-sheet')?.hasAttribute('data-expanded'));
        await page.waitForTimeout(380);

        // Installa sonde: stessa istanza DOM del sheet, nessun salto di top, nessuno spostamento di bottom-nav/tools, animazioni crossfade.
        await page.evaluate(() => {
          const sheet = document.querySelector('.arc-navigation-sheet');
          window.__sheetNode = sheet;
          window.__topBefore = sheet.getBoundingClientRect().top;
          window.__maxTopDelta = 0;
          window.__chromeMoves = 0;
          const nav = document.getElementById('mobile-bottom-nav');
          const tools = document.getElementById('navigator-tools');
          window.__obs = new MutationObserver(records => {
            for (const r of records) {
              for (const n of [...r.removedNodes, ...r.addedNodes]) {
                if (n === nav || n === tools) window.__chromeMoves++;
              }
            }
          });
          window.__obs.observe(document.body, { childList: true, subtree: true });
          const track = () => {
            const cur = document.querySelector('.arc-navigation-sheet');
            if (cur) window.__maxTopDelta = Math.max(window.__maxTopDelta, Math.abs(cur.getBoundingClientRect().top - window.__topBefore));
            if (window.__tracking) requestAnimationFrame(track);
          };
          window.__tracking = true;
          requestAnimationFrame(track);
        });

        // Switch: Connessioni -> Database -> Schede -> Connessioni
        for (const [trigger, expectedPanel, expectedTitle] of [
          ['mobile-nav-dbs', 'sidebar', 'vendite'],
          ['documents-open', 'documents-panel', 'Schede aperte'],
          ['mobile-nav-conns', 'conn-sidebar', 'Connessioni'],
        ]) {
          await page.locator(`#${trigger}`).tap();
          // Verifica immediata delle animazioni di crossfade sul pannello e sull'intestazione
          const snap = await page.evaluate(({ expectedPanel, trigger }) => {
            const sheet = document.querySelector('.arc-navigation-sheet');
            const panel = document.getElementById(expectedPanel);
            const head = sheet?.querySelector('[data-sheet-head-text]');
            const panelAnims = panel?.getAnimations().map(a => a.effect?.getTiming().duration) || [];
            const headAnims = head?.getAnimations().map(a => a.effect?.getTiming().duration) || [];
            return {
              sameSheet: sheet === window.__sheetNode,
              expanded: sheet?.hasAttribute('data-expanded') ?? false,
              title: sheet?.querySelector('h2')?.textContent?.trim(),
              panelInSheet: Boolean(sheet && panel && sheet.contains(panel)),
              expandedAttr: document.getElementById(trigger)?.getAttribute('aria-expanded'),
              panelAnims,
              headAnims,
            };
          }, { expectedPanel, trigger });

          assert.equal(snap.sameSheet, true, `Switch verso ${expectedPanel}: il BottomSheet non deve essere rimontato`);
          assert.equal(snap.expanded, true, `Switch verso ${expectedPanel}: il detent espanso deve restare preservato`);
          assert.equal(snap.panelInSheet, true, `Switch verso ${expectedPanel}: pannello presente nel sheet`);
          assert.equal(snap.expandedAttr, 'true', `Switch verso ${expectedPanel}: aria-expanded=true sul trigger`);
          assert(snap.title && (expectedTitle === 'vendite' ? snap.title.length > 0 : snap.title === expectedTitle), `Titolo aggiornato: ${snap.title}`);
          assert(snap.panelAnims.includes(120), `Crossfade 120ms attivo sul pannello ${expectedPanel}: ${JSON.stringify(snap.panelAnims)}`);
          assert(snap.headAnims.includes(120), `Crossfade 120ms attivo sull'intestazione per ${expectedPanel}: ${JSON.stringify(snap.headAnims)}`);
          await page.waitForTimeout(180);
        }

        const metrics = await page.evaluate(() => {
          window.__tracking = false;
          window.__obs.disconnect();
          return { maxTopDelta: window.__maxTopDelta, chromeMoves: window.__chromeMoves };
        });
        assert(metrics.maxTopDelta <= 2, `Il BottomSheet non deve saltare verticalmente allo switch (delta=${metrics.maxTopDelta}px)`);
        assert.equal(metrics.chromeMoves, 0, `Bottom bar e Strumenti non devono muoversi dal DOM allo switch (mosse=${metrics.chromeMoves})`);

        // Verifica chiusura animata ritoccando la tab attiva su tutte e 3 le tab
        for (const trigger of ['mobile-nav-conns', 'mobile-nav-dbs', 'documents-open']) {
          const isOpen = await page.locator('.arc-navigation-sheet').count();
          if (!isOpen) {
            await page.locator(`#${trigger}`).tap();
            await page.locator('.arc-navigation-sheet').waitFor();
            await page.waitForTimeout(350);
          } else {
            // Se già aperto su un'altra tab, passa a questa
            const expanded = await page.locator(`#${trigger}`).getAttribute('aria-expanded');
            if (expanded !== 'true') {
              await page.locator(`#${trigger}`).tap();
              await page.waitForTimeout(160);
            }
          }
          // Ritocco della tab attiva -> deve avviare chiusura animata (sheet ancora presente subito dopo il tap, poi staccato)
          await page.locator(`#${trigger}`).tap();
          const stillPresentRightAfterTap = await page.locator('.arc-navigation-sheet').count();
          assert.equal(stillPresentRightAfterTap, 1, `Ritocco ${trigger}: la chiusura deve essere animata, non istantanea`);
          await page.locator('.arc-navigation-sheet').waitFor({ state: 'detached' });
          assert.equal(await page.locator(`#${trigger}`).getAttribute('aria-expanded'), 'false');
        }

        const navDelta = await page.evaluate(() => {
          window.__trackNav = false;
          return window.__maxNavTopDelta;
        });
        assert(navDelta <= 1, `La bottom nav non deve mai muoversi durante apertura/switch/chiusura (delta=${navDelta}px)`);

        assert.deepEqual(errors, []);
        console.log('OK reducedMotion=no-preference: bottom nav sempre ferma, switch in-place, detent preservato, crossfade 120ms, chiusura animata su tutte e 3 le tab');
      } finally {
        await page.close();
      }
    }

    // 2. prefers-reduced-motion: nessun crossfade, switch comunque in-place.
    {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      try {
        await preparaPagina(page, server.url);
        await page.locator('#mobile-nav-conns').tap();
        await page.locator('.arc-navigation-sheet').waitFor();
        await page.evaluate(() => { window.__sheetNode = document.querySelector('.arc-navigation-sheet'); });
        await page.locator('#mobile-nav-dbs').tap();
        const reducedSnap = await page.evaluate(() => ({
          sameSheet: document.querySelector('.arc-navigation-sheet') === window.__sheetNode,
          panelAnims: document.getElementById('sidebar').getAnimations().length,
        }));
        assert.equal(reducedSnap.sameSheet, true, 'Switch in-place anche con reduced-motion');
        assert.equal(reducedSnap.panelAnims, 0, 'Nessun crossfade con prefers-reduced-motion: reduce');
        assert.deepEqual(errors, []);
        console.log('OK reducedMotion=reduce: switch in-place senza animazione');
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
    await server.stop();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
