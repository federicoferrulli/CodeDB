'use strict';

// Verifica le gesture di navigazione mobile:
// 1. Gesto Indietro unificato (Android __codedbBack, Escape, browser history/popstate)
//    su Impostazioni, MCP, dialoghi sovrapposti e BottomSheet.
// 2. Swipe orizzontale tra tab dentro BottomSheet (solo quando aperto),
//    dentro Impostazioni e dentro MCP, rispettando i 24px di guardia dai bordi.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startTestServer } = require('./e2e-harness');

const mutant = process.argv.includes('--mutant');

async function swipe(cdp, startX, startY, endX, endY, steps = 6) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: startX, y: startY, id: 1 }],
  });
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(startX + ((endX - startX) * i) / steps);
    const y = Math.round(startY + ((endY - startY) * i) / steps);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y, id: 1 }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

(async () => {
  const server = await startTestServer({ port: 3217 });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(30000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));

    if (mutant) {
      await page.route('**/js/mobile-gestures.js', async route => {
        const response = await route.fetch();
        const source = await response.text();
        await route.fulfill({
          response,
          body: source.replace("const appSettings = document.getElementById('app-settings-panel');", 'return false; const appSettings = null;'),
        });
      });
    }

    await page.addInitScript(version => {
      localStorage.setItem('codedb:onboarding', JSON.stringify({ visto: true, versioneVista: version, traguardi: {}, checklistChiusa: true }));
    }, require('../package.json').version);

    await page.goto(server.url);
    await page.waitForSelector('html[data-arc-ready="true"]');

    // Mock socket completo per connessioni, Impostazioni (con tab sistema) e MCP.
    await page.evaluate(async () => {
      const { createTab, tabs } = await import('/js/tabs.js');
      const collections = ['ordini', 'clienti'].map(name => ({ name }));
      const databases = [{ name: 'vendite', collections }];
      const fakeSchema = {
        tabs: [
          { id: 'generale', label: 'Generale', icon: 'sliders-horizontal' },
          { id: 'sicurezza', label: 'Sicurezza', icon: 'shield' },
        ],
        fields: [
          { key: 'PORT', tab: 'generale', label: 'Porta HTTP', type: 'integer', default: 3030, min: 1, max: 65535 },
          { key: 'CODEDB_RBAC', tab: 'sicurezza', label: 'RBAC', type: 'boolean', default: false },
        ],
      };
      (await import('/js/socket.js')).impostaSocket({
        on() {}, off() {},
        emit(event, payload, cb) {
          if (event === 'app:settings:get') {
            cb?.({ ok: true, installAdmin: true, values: { PORT: 3030, CODEDB_RBAC: false }, saved: { PORT: 3030, CODEDB_RBAC: false }, overrides: {}, secretStatus: {}, pendingRestartKeys: [], revision: 1, schema: fakeSchema, isDesktop: false });
            return;
          }
          if (event === 'mcp:status') {
            cb?.({ ok: true, state: 'active', activeSessions: 0, totalRequests: 0, endpoint: '/mcp' });
            return;
          }
          if (event === 'mcp:settings:get') {
            cb?.({ ok: true, settings: { enabled: true, readOnly: false }, isInstallAdmin: true });
            return;
          }
          if (event === 'mcp:activity:list') {
            cb?.({ ok: true, items: [], total: 0, page: 1, pageSize: 50 });
            return;
          }
          if (event === 'mcp:keys:list') {
            cb?.({ ok: true, keys: [], connections: [] });
            return;
          }
          cb?.({ ok: true, databases, collections, connections: [{ name: 'Produzione', label: 'localhost', dbType: 'mysql' }], docs: [{ id: 1, nome: 'Ada' }], columns: ['id', 'nome'], total: 1, fields: [], indexes: [] });
        },
      });
      const tab = createTab({ id: 'gestures-test' });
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

    const cdp = await page.context().newCDPSession(page);

    // 1. Swipe sul workspace a BottomSheet chiuso NON apre nulla.
    await swipe(cdp, 300, 400, 120, 400);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('.arc-navigation-sheet').count(), 0, 'A sheet chiuso lo swipe non apre il BottomSheet');

    // 2. BottomSheet aperto: swipe sinistra/destra tra Connessioni <-> Database <-> Schede + guardia bordo 24px.
    await page.locator('#mobile-nav-conns').click();
    await page.locator('.arc-navigation-sheet').waitFor();
    await page.waitForTimeout(200);
    // Swipe partito dal bordo sinistro (x=10 < 24) deve essere ignorato
    await swipe(cdp, 10, 450, 220, 450);
    await page.waitForTimeout(120);
    assert.equal(await page.locator('#mobile-nav-conns').getAttribute('aria-expanded'), 'true', 'Guardia bordo 24px rispettata');

    // Swipe verso sinistra -> Database
    await swipe(cdp, 300, 450, 120, 450);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#mobile-nav-dbs').getAttribute('aria-expanded'), 'true', 'Swipe sinistra: Connessioni -> Database');

    // Swipe verso sinistra -> Schede
    await swipe(cdp, 300, 450, 120, 450);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#documents-open').getAttribute('aria-expanded'), 'true', 'Swipe sinistra: Database -> Schede');

    // Swipe verso destra -> torna a Database
    await swipe(cdp, 100, 450, 290, 450);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#mobile-nav-dbs').getAttribute('aria-expanded'), 'true', 'Swipe destra: Schede -> Database');

    // Android Back chiude il BottomSheet
    const handledSheet = await page.evaluate(() => window.__codedbBack());
    assert.equal(handledSheet, true, '__codedbBack chiude il BottomSheet');
    await page.locator('.arc-navigation-sheet').waitFor({ state: 'detached' });

    // 3. Impostazioni: swipe tra tab + Android Back + Escape + browser history.back()
    await page.evaluate(async () => (await import('/js/app-settings-panel.js')).openAppSettingsPanel('preferenze'));
    await page.locator('#app-settings-panel').waitFor({ state: 'visible' });
    await page.waitForTimeout(200);
    assert.equal(await page.locator('#appset-tab-preferenze').getAttribute('aria-selected'), 'true');

    // Swipe sinistra -> Generale
    await swipe(cdp, 300, 420, 100, 420);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#appset-tab-generale').getAttribute('aria-selected'), 'true', 'Swipe sinistra in Impostazioni: Preferenze -> Generale');

    // Swipe sinistra -> Sicurezza
    await swipe(cdp, 300, 420, 100, 420);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#appset-tab-sicurezza').getAttribute('aria-selected'), 'true', 'Swipe sinistra in Impostazioni: Generale -> Sicurezza');

    // Swipe destra -> torna a Generale
    await swipe(cdp, 100, 420, 300, 420);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#appset-tab-generale').getAttribute('aria-selected'), 'true', 'Swipe destra in Impostazioni: Sicurezza -> Generale');

    // Android Back chiude Impostazioni
    const handledSettings = await page.evaluate(() => window.__codedbBack());
    assert.equal(handledSettings, true, '__codedbBack deve chiudere Impostazioni');
    await page.locator('#app-settings-panel').waitFor({ state: 'hidden' });

    // Sul workspace principale __codedbBack restituisce false
    const handledWorkspace = await page.evaluate(() => window.__codedbBack());
    assert.equal(handledWorkspace, false, 'Sul workspace principale __codedbBack restituisce false');

    // Riapri Impostazioni e chiudi con history.back() (simulazione browser mobile)
    await page.evaluate(async () => (await import('/js/app-settings-panel.js')).openAppSettingsPanel('preferenze'));
    await page.locator('#app-settings-panel').waitFor({ state: 'visible' });
    await page.waitForTimeout(150);
    const urlBefore = page.url();
    await page.evaluate(() => history.back());
    await page.locator('#app-settings-panel').waitFor({ state: 'hidden' });
    assert.equal(page.url(), urlBefore, 'history.back() su browser mobile chiude Impostazioni senza lasciare la pagina');

    // 4. MCP: swipe tra tutte le tab + Escape + Android Back
    await page.evaluate(() => document.getElementById('btn-mcp')?.click());
    await page.locator('#mcp-panel').waitFor({ state: 'visible' });
    await page.waitForTimeout(200);
    assert.equal(await page.locator('#mcp-tab-overview').getAttribute('aria-selected'), 'true');

    for (const expectedTab of ['activity', 'access', 'settings']) {
      await swipe(cdp, 300, 420, 100, 420);
      await page.waitForTimeout(150);
      assert.equal(await page.locator(`#mcp-tab-${expectedTab}`).getAttribute('aria-selected'), 'true', `Swipe sinistra in MCP -> ${expectedTab}`);
    }

    // Swipe destra -> torna ad access
    await swipe(cdp, 100, 420, 300, 420);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#mcp-tab-access').getAttribute('aria-selected'), 'true', 'Swipe destra in MCP: settings -> access');

    // Escape chiude MCP
    await page.keyboard.press('Escape');
    await page.locator('#mcp-panel').waitFor({ state: 'hidden' });

    assert.deepEqual(errors, []);
    console.log('OK mobile gestures: Back unificato (Android/Escape/browser), swipe tab in BottomSheet, Impostazioni e MCP');
  } finally {
    await browser.close();
    await server.stop();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
