'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { startTestServer } = require('./e2e-harness');

async function main() {
  const server = await startTestServer({
    port: Number(process.env.E2E_APP_SETTINGS_PORT || 3259),
    env: {
      CODEDB_COUNT_TIMEOUT_MS: '7000',
    },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => d.accept());

    const isMutant = process.argv.includes('--mutant-restart');
    let mutantApplied = false;
    if (isMutant) {
      await page.route('**/js/app-settings-panel.js*', async route => {
        const res = await route.fetch();
        const src = await res.text();
        const mutated = src.replace('showRestartDialog(res.restartRequiredKeys)', 'void(res.restartRequiredKeys)');
        assert.notEqual(src, mutated);
        mutantApplied = true;
        await route.fulfill({ response: res, body: mutated });
      });
    }

    await page.addInitScript(version => {
      localStorage.setItem('codedb:onboarding', JSON.stringify({ visto: true, versioneVista: version, traguardi: {}, checklistChiusa: true }));
      window.haptics = [];
      window.CodeDBShell = {
        postMessage(raw) {
          const msg = JSON.parse(raw);
          if (msg.op === 'haptic') haptics.push(msg.kind);
        },
      };
    }, require('../package.json').version);

    await page.goto(server.url, { waitUntil: 'networkidle' });
    await page.waitForSelector('html[data-arc-ready="true"]');

    // 1. Verifica menu Strumenti unificato (niente voci separate Tema / Scorciatoie / Feedback aptico)
    await page.locator('#conn-settings-btn').click();
    const menuItems = await page.locator('[role="menuitem"]').allInnerTexts();
    assert(menuItems.some(t => t.trim().startsWith('Impostazioni')), 'La voce Impostazioni deve comparire nel menu Strumenti');
    assert(!menuItems.some(t => t.trim() === 'Tema'), 'Tema non deve più essere separato nel menu Strumenti');
    assert(!menuItems.some(t => t.trim() === 'Scorciatoie da tastiera'), 'Scorciatoie non deve più essere separato nel menu Strumenti');
    await page.getByRole('menuitem', { name: 'Impostazioni', exact: true }).click();

    const outDir = path.join(__dirname, '..', 'test-reports', 'app-settings');
    fs.mkdirSync(outDir, { recursive: true });
    await page.locator('#app-settings-panel').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#welcome').isVisible(), false, 'Il pannello Impostazioni occupa l’area principale');

    // 2. Tab Preferenze: Tema, Feedback aptico, Scorciatoie inline
    await page.locator('#appset-theme-host .tema-card').first().waitFor({ state: 'visible' });
    await page.getByRole('checkbox', { name: 'Vibrazione tattile su pulsanti e selezioni' }).waitFor({ state: 'visible' });
    await page.locator('#appset-scorciatoie-host .scorciatoie-riga').first().waitFor({ state: 'visible' });
    await page.screenshot({ path: path.join(outDir, 'preferenze-dark-1440.png') });

    // 3. Tutte le 5 tab di sistema presenti + modifica a caldo in unità leggibili (secondi)
    for (const id of ['rete', 'rbac', 'query', 'backup', 'sistema']) {
      await page.locator(`#appset-tab-${id}`).waitFor({ state: 'visible' });
    }
    await page.locator('#appset-tab-query').click();

    // Verifica campo bloccato da ambiente (CODEDB_COUNT_TIMEOUT_MS=7000 -> 7 secondi, disabled)
    const countInput = page.locator('#appset-field-countTimeoutMs');
    assert.equal(await countInput.isDisabled(), true, 'Il campo imposto da env deve essere disabilitato');
    assert.equal(await countInput.inputValue(), '7');
    assert.match(await page.locator('[data-row-key="countTimeoutMs"]').innerText(), /Imposto da CODEDB_COUNT_TIMEOUT_MS/);

    // Modifica a caldo: queryTimeoutMs 30 -> 45 secondi (nessun dialog riavvio)
    const queryInput = page.locator('#appset-field-queryTimeoutMs');
    assert.equal(await queryInput.inputValue(), '30');
    await page.screenshot({ path: path.join(outDir, 'query-dark-1440.png') });
    await queryInput.fill('45');
    await page.locator('#appset-save').click();
    await page.waitForFunction(() => document.querySelector('#appset-dirty')?.textContent?.includes('Impostazioni salvate'));
    assert.equal(await page.locator('#app-settings-restart-dialog').count(), 0, 'Modifica a caldo non deve aprire dialog riavvio');

    // Reload e verifica persistenza
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('#conn-settings-btn').click();
    await page.getByRole('menuitem', { name: 'Impostazioni', exact: true }).click();
    await page.locator('#appset-tab-query').click();
    assert.equal(await page.locator('#appset-field-queryTimeoutMs').inputValue(), '45');

    // 4. Modifica campo Richiede riavvio -> dialog di avviso riavvio + badge riavvio pendente
    await page.locator('#appset-tab-rete').click();
    await page.locator('#appset-field-trustProxyHops').fill('2');
    await page.locator('#appset-save').click();
    await page.locator('#app-settings-restart-dialog').waitFor({ state: 'visible', timeout: isMutant ? 2500 : 10000 });
    assert.match(await page.locator('#app-settings-restart-dialog').innerText(), /Numero di hop del proxy fidato/);
    await page.locator('#appset-restart-ok').click();
    await page.locator('.appset-restart-pill').waitFor({ state: 'visible' });

    // Ripristina singolo campo
    await page.locator('[data-row-key="trustProxyHops"] [data-appset-action="reset-field"]').click();
    await page.locator('#appset-save').click();
    await page.locator('#app-settings-restart-dialog').waitFor({ state: 'visible' });
    await page.locator('#appset-restart-ok').click();
    assert.equal(await page.locator('.appset-restart-pill').count(), 0, 'Il pill riavvio deve scomparire al ripristino al valore di avvio');

    // 5. Ricerca trasversale per nome variabile CODEDB_...
    await page.locator('#app-settings-search').fill('CODEDB_QUERY_TIMEOUT_MS');
    assert.equal(await page.locator('#appset-field-queryTimeoutMs').isVisible(), true);
    await page.locator('[data-appset-action="clear-search"]').click();

    // 6. Esporta .env (dialog anteprima compatto + copia + scarica)
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async text => { window.copiedEnv = text; } },
      });
    });
    await page.locator('#appset-export-env').click();
    await page.locator('#app-settings-env-dialog').waitFor({ state: 'visible' });
    const envPreview = await page.locator('#appset-env-preview').inputValue();
    assert(envPreview.includes('CODEDB_QUERY_TIMEOUT_MS=45000'), 'L’export .env deve contenere le chiavi modificate');
    assert(!envPreview.includes('CODEDB_SQL_RECURSION_LIMIT='), 'L’export .env non deve includere valori predefiniti');
    await page.locator('#appset-env-copy').click();
    assert.equal(await page.evaluate(() => window.copiedEnv), envPreview);
    const dlPromise = page.waitForEvent('download');
    await page.locator('#appset-env-download').click();
    const dl = await dlPromise;
    assert(['.env', 'env.txt'].includes(dl.suggestedFilename()), `Nome file scaricato inatteso: ${dl.suggestedFilename()}`);
    assert.equal(fs.readFileSync(await dl.path(), 'utf8'), envPreview);
    await page.locator('#appset-env-close').click();

    // 7. Mutua esclusione con pannello MCP + chiusura pulita
    await page.locator('#conn-settings-btn').click();
    await page.getByRole('menuitem', { name: 'Server MCP', exact: true }).click();
    await page.locator('#mcp-panel').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#app-settings-panel').isVisible(), false);
    await page.locator('#mcp-panel [data-action="close"]').click();

    // 8. Responsive 390px + tema chiaro senza overflow orizzontale
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(async () => {
      document.documentElement.setAttribute('data-theme', 'light');
      await (await import('/js/app-settings-panel.js')).openAppSettingsPanel('query');
    });
    await page.locator('#app-settings-panel').waitFor({ state: 'visible' });
    await page.screenshot({ path: path.join(outDir, 'query-light-390.png') });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false, 'Nessun overflow orizzontale a 390px');
    await page.locator('#app-settings-panel [data-appset-action="close"]').click();

    // 9. Utente RBAC non-admin vede solo Preferenze e nessun Esporta .env
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(async () => {
      const { socketReale, impostaSocket } = await import('/js/socket.js');
      const real = socketReale();
      impostaSocket({
        ...real,
        connected: real.connected,
        on: (...a) => real.on(...a),
        off: (...a) => real.off(...a),
        emit(ev, payload, ack) {
          if (ev === 'app:info' && typeof ack === 'function') {
            return real.emit(ev, payload, res => ack({ ...res, installAdmin: false }));
          }
          return real.emit(ev, payload, ack);
        },
      });
    });
    await page.locator('#conn-settings-btn').click();
    await page.getByRole('menuitem', { name: 'Impostazioni', exact: true }).click();
    await page.locator('#appset-tab-preferenze').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#appset-tab-rete').count(), 0, 'Un non-admin non deve vedere le tab di sistema');
    assert.equal(await page.locator('#appset-export-env').isVisible(), false, 'Un non-admin non deve vedere Esporta .env');

    assert.deepEqual(errors, [], `Errori JS in pagina: ${errors.join('; ')}`);
    if (isMutant) assert.equal(mutantApplied, true, 'Il mutante deve essere stato applicato');
    console.log('OK: E2E Impostazioni unificate, Preferenze, live/riavvio, ricerca, .env, mutua esclusione MCP e responsive');
  } finally {
    await browser.close();
    await server.stop();
  }
}

if (process.argv.includes('--sensitivity')) {
  main().then(() => {
    const { spawnSync } = require('node:child_process');
    const res = spawnSync(process.execPath, [__filename, '--mutant-restart'], {
      env: { ...process.env, E2E_APP_SETTINGS_PORT: '3260' },
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.notStrictEqual(res.status, 0, 'Il test E2E deve fallire con il mutante che sopprime il dialog di riavvio');
    console.log('OK: Sensibilità E2E Impostazioni confermata (mutante dialog riavvio rilevato)');
  }).catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
} else if (!process.argv.includes('--mutant-restart')) {
  main().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
} else {
  main().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
