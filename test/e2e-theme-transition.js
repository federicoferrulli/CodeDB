'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { chromium } = require('playwright');
const { startTestServer } = require('./e2e-harness');

async function main() {
  const server = await startTestServer({
    port: Number(process.env.E2E_THEME_TRANSITION_PORT || 3261),
  });
  const browser = await chromium.launch();
  const isMutant = process.argv.includes('--mutant');

  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'no-preference',
      serviceWorkers: 'block',
    });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));

    if (isMutant) {
      await page.route('**/js/theme.js*', async route => {
        const res = await route.fetch();
        const src = await res.text();
        const mutated = src.replace(
          "typeof document.startViewTransition !== 'function'",
          'true',
        );
        assert.notEqual(src, mutated, 'La mutazione di sensibilità deve trovare il ramo startViewTransition');
        await route.fulfill({ response: res, body: mutated });
      });
    }

    await page.addInitScript(version => {
      localStorage.setItem('codedb:onboarding', JSON.stringify({
        visto: true, versioneVista: version, traguardi: {}, checklistChiusa: true,
      }));
      localStorage.setItem('codedb:tema', 'dark');

      window.__vtLog = { calls: 0, skips: 0, animations: [] };
      const origVT = document.startViewTransition?.bind(document);
      if (origVT) {
        document.startViewTransition = function (cb) {
          window.__vtLog.calls++;
          const tr = origVT(cb);
          const origSkip = tr.skipTransition.bind(tr);
          tr.skipTransition = () => {
            window.__vtLog.skips++;
            return origSkip();
          };
          return tr;
        };
      }
      const origAnimate = Element.prototype.animate;
      Element.prototype.animate = function (keyframes, options) {
        if ((options && (
          options.pseudoElement === '::view-transition-new(root)'
          || options.pseudoElement === '::view-transition-old(root)'
        )) || this.id === 'codedb-tema-inchiostro') {
          window.__vtLog.animations.push({ targetId: this.id || '', keyframes, options });
        }
        return origAnimate.call(this, keyframes, options);
      };
    }, require('../package.json').version);

    await page.goto(server.url, { waitUntil: 'networkidle' });
    await page.waitForSelector('html[data-arc-ready="true"]');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');

    // Apre Impostazioni -> Preferenze
    await page.locator('#conn-settings-btn').click();
    await page.getByRole('menuitem', { name: 'Impostazioni', exact: true }).click();
    await page.locator('#appset-theme-host .tema-card').first().waitFor({ state: 'visible' });

    // 1. Clic su "Chiaro": avvia View Transition con onda circolare dal punto cliccato
    const cardLight = page.locator('#appset-theme-host [data-tema="light"]');
    const boxLight = await cardLight.boundingBox();
    const clickX = Math.round(boxLight.x + boxLight.width * 0.35);
    const clickY = Math.round(boxLight.y + boxLight.height * 0.45);
    await page.mouse.click(clickX, clickY);

    await page.waitForFunction(() =>
      document.documentElement.getAttribute('data-theme') === 'light'
      && !document.documentElement.classList.contains('tema-in-transizione')
      && !document.getElementById('codedb-tema-inchiostro')
      && window.__vtLog.animations.length >= 2,
    );

    const log1 = await page.evaluate(() => window.__vtLog);
    assert.equal(log1.calls, 1, 'Il passaggio Scuro → Chiaro deve invocare startViewTransition una volta');
    const animNew = log1.animations.find(a => a.options.pseudoElement === '::view-transition-new(root)');
    const animInk = log1.animations.find(a => a.targetId === 'codedb-tema-inchiostro');
    const animOld = log1.animations.find(a => a.options.pseudoElement === '::view-transition-old(root)');
    assert(animNew, 'Deve animare ::view-transition-new(root)');
    assert(animInk, 'Deve animare il velo d’inchiostro nel DOM (solo opacity, un solo layer VT)');
    assert(!animOld, 'Non deve applicare animazioni pesanti su ::view-transition-old(root)');
    assert.equal(animNew.options.duration, 660, 'Durata attesa 660ms');
    assert.deepEqual(animInk.keyframes.opacity, [0.42, 0.2, 0], 'Il velo d’inchiostro deve schiarirsi fino a 0');
    const clip = animNew.keyframes.clipPath;
    assert(Array.isArray(clip) && clip.length === 2, 'clipPath deve avere 2 keyframe');
    const m = /^circle\(24px at ([0-9.]+)px ([0-9.]+)px\)$/.exec(clip[0]);
    assert(m, `Primo keyframe inatteso: ${clip[0]}`);
    assert(Math.abs(Number(m[1]) - clickX) <= 2, `Origine X attesa ~${clickX}, ottenuta ${m[1]}`);
    assert(Math.abs(Number(m[2]) - clickY) <= 2, `Origine Y attesa ~${clickY}, ottenuta ${m[2]}`);

    // 2. Ricliccare lo stesso tema attivo NON deve avviare una View Transition a vuoto
    await cardLight.click();
    await page.waitForTimeout(80);
    const callsAfterSame = await page.evaluate(() => window.__vtLog.calls);
    assert.equal(callsAfterSame, 1, 'Ricliccare il tema già attivo non deve riavviare la transizione');

    // 3. Cambio rapido durante una transizione attiva (es. tastiera/sistema): skipTransition senza errori
    const cardDark = page.locator('#appset-theme-host [data-tema="dark"]');
    await cardDark.click();
    await page.waitForTimeout(100);
    await page.evaluate(() => document.querySelector('#appset-theme-host [data-tema="light"]').click());
    await page.waitForFunction(() =>
      document.documentElement.getAttribute('data-theme') === 'light'
      && !document.documentElement.classList.contains('tema-in-transizione'),
    );
    const logRapid = await page.evaluate(() => window.__vtLog);
    assert(logRapid.calls >= 3, 'I due clic rapidi devono avviare le transizioni');
    assert(logRapid.skips >= 1, 'Un clic durante una transizione attiva deve chiamare skipTransition');

    // 4. Editor tema: cambio Base e Annulla usano la transizione circolare
    await page.locator('#btn-tema-nuovo').click();
    await page.locator('#theme-editor').waitFor({ state: 'visible' });
    const callsBeforeBase = await page.evaluate(() => window.__vtLog.calls);
    await page.locator('#tema-base').selectOption('dark', { force: true });
    await page.waitForFunction((prev) =>
      document.documentElement.getAttribute('data-theme') === 'dark'
      && !document.documentElement.classList.contains('tema-in-transizione')
      && window.__vtLog.calls > prev,
    callsBeforeBase);

    const callsBeforeCancel = await page.evaluate(() => window.__vtLog.calls);
    await page.locator('#theme-editor [data-editor="annulla"]').click();
    await page.waitForFunction((prev) =>
      document.documentElement.getAttribute('data-theme') === 'light'
      && document.getElementById('theme-editor').classList.contains('hidden')
      && !document.documentElement.classList.contains('tema-in-transizione')
      && window.__vtLog.calls > prev,
    callsBeforeCancel);

    // 5. Preferenza utente: disattiva "Animazioni dell’interfaccia" nelle Impostazioni
    const animToggle = page.getByRole('checkbox', { name: 'Animazioni dell’interfaccia' });
    await animToggle.waitFor({ state: 'visible' });
    assert.equal(await animToggle.isChecked(), true, 'Le animazioni devono essere attive di default');
    await animToggle.click();
    assert.equal(await animToggle.isChecked(), false);
    assert.equal(await page.locator('html').getAttribute('data-motion'), 'reduced');
    assert.equal(await page.evaluate(() => localStorage.getItem('codedb:animazioni')), 'off');
    assert.equal(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches), true);

    const callsBeforeDisabled = await page.evaluate(() => window.__vtLog.calls);
    await cardDark.click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    assert.equal(await page.evaluate(() => window.__vtLog.calls), callsBeforeDisabled,
      'Con animazioni disattivate nelle impostazioni non deve partire startViewTransition');

    // Persistenza al reload e riattivazione
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('html[data-arc-ready="true"]');
    assert.equal(await page.locator('html').getAttribute('data-motion'), 'reduced');
    await page.locator('#conn-settings-btn').click();
    await page.getByRole('menuitem', { name: 'Impostazioni', exact: true }).click();
    const animToggleReload = page.getByRole('checkbox', { name: 'Animazioni dell’interfaccia' });
    assert.equal(await animToggleReload.isChecked(), false, 'La preferenza disattivata deve persistere al reload');
    await animToggleReload.click();
    assert.equal(await page.locator('html').getAttribute('data-motion'), null);
    assert.equal(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches), false);

    const callsBeforeReenabled = await page.evaluate(() => window.__vtLog.calls);
    await page.locator('#appset-theme-host [data-tema="light"]').click();
    await page.waitForFunction((prev) =>
      document.documentElement.getAttribute('data-theme') === 'light'
      && !document.documentElement.classList.contains('tema-in-transizione')
      && window.__vtLog.calls > prev,
    callsBeforeReenabled);

    assert.deepEqual(errors, [], `Errori console imprevisti: ${errors.join('; ')}`);

    // 5. prefers-reduced-motion: reduce -> nessuna View Transition, cambio immediato
    const reducedPage = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    await reducedPage.addInitScript(version => {
      localStorage.setItem('codedb:onboarding', JSON.stringify({
        visto: true, versioneVista: version, traguardi: {}, checklistChiusa: true,
      }));
      localStorage.setItem('codedb:tema', 'light');
      window.__vtReducedCalls = 0;
      const origVT = document.startViewTransition?.bind(document);
      if (origVT) {
        document.startViewTransition = function (cb) {
          window.__vtReducedCalls++;
          return origVT(cb);
        };
      }
    }, require('../package.json').version);

    await reducedPage.goto(server.url, { waitUntil: 'networkidle' });
    await reducedPage.waitForSelector('html[data-arc-ready="true"]');
    await reducedPage.locator('#conn-settings-btn').click();
    await reducedPage.getByRole('menuitem', { name: 'Impostazioni', exact: true }).click();
    await reducedPage.locator('#appset-theme-host [data-tema="dark"]').click();
    assert.equal(await reducedPage.locator('html').getAttribute('data-theme'), 'dark');
    assert.equal(await reducedPage.evaluate(() => window.__vtReducedCalls), 0,
      'Con prefers-reduced-motion: reduce non deve partire la View Transition');
    await reducedPage.close();

    console.log('OK: E2E transizione circolare cambio tema (card, no-op, rapid click, editor, reduced-motion)');
  } finally {
    await browser.close();
    await server.stop();
  }
}

if (process.argv.includes('--sensitivity')) {
  const res = spawnSync(process.execPath, [__filename, '--mutant'], { encoding: 'utf8' });
  if (res.status === 0) {
    console.error('ERRORE SENSIBILITA: il mutante senza startViewTransition non ha fatto fallire il test!');
    process.exit(1);
  }
  console.log('OK: verifica sensibilità E2E transizione tema superata (mutante intercettato)');
  main().catch(err => { console.error(err); process.exit(1); });
} else {
  main().catch(err => { console.error(err); process.exit(1); });
}
