'use strict';

// Verifica il menu Strumenti strutturato: 4 sezioni con intestazioni, icone Lucide
// su trigger (chiave inglese) e voci, badge stato MCP reale, pallino Salute
// Connessioni reale, scorciatoia Ctrl+, funzionante, versione reale su Informazioni,
// evidenziazione da tastiera, tema scuro/chiaro e resa mobile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { startTestServer } = require('./e2e-harness');

(async () => {
  const server = await startTestServer({ port: 3225 });
  const browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const dir = 'test-reports/menu-strumenti';
  fs.mkdirSync(dir, { recursive: true });
  const expectedVersion = `v${require('../package.json').version}`;

  try {
    if (process.argv.includes('--mutant-badge')) {
      await page.route('**/js/mcp-panel.js', async route => {
        const res = await route.fetch();
        const body = (await res.text()).replace("btn.dataset.badgeText = 'Attivo';", "btn.dataset.badgeText = '';");
        await route.fulfill({ response: res, body });
      });
    }

    await page.addInitScript(version => {
      localStorage.setItem('codedb:onboarding', JSON.stringify({ visto: true, versioneVista: version, checklistChiusa: true }));
      localStorage.setItem('codedb:tema', 'dark');
    }, require('../package.json').version);

    await page.goto(server.url, { waitUntil: 'networkidle' });
    await page.waitForSelector('html[data-arc-ready="true"]');

    // Simula una connessione attiva sana così anche il pallino verde su Salute Connessioni è verificato.
    await page.evaluate(async () => {
      const { createTab, tabs } = await import('/js/tabs.js');
      const { impostaSocket } = await import('/js/socket.js');
      const tab = createTab({ id: 'health-tab', connName: 'Locale' });
      tab.state.connected = true;
      tabs.activeId = tab.id;
      const version = document.getElementById('btn-about')?.dataset.meta?.replace(/^v/, '') || '0.3.1-beta.1';
      const fake = {
        connected: true,
        on() {},
        off() {},
        timeout() {
          return { emit: (n, p, cb) => fake.emit(n, p, r => cb(null, r)) };
        },
        emit(name, _payload, cb) {
          if (name === 'mcp:status') return cb?.({ ok: true, state: 'active', sessions: [] });
          if (name === 'health:connections') return cb?.({ ok: true, connections: [{ tabId: 'health-tab', connName: 'Locale', dbType: 'mongodb', status: 'ok', latencyMs: 12 }] });
          if (name === 'app:info') return cb?.({ ok: true, version });
          return cb?.({ ok: true });
        },
      };
      impostaSocket(fake);
    });

    // Apertura da tastiera -> focus ring visibile sull'elemento selezionato
    await page.locator('#conn-settings-btn').focus();
    await page.keyboard.press('Enter');
    const menu = page.locator('[role="menu"][data-state="open"]');
    await menu.waitFor({ state: 'visible' });

    // Attendi che gli stati live (MCP + Salute + versione) siano popolati
    await page.waitForFunction(() => {
      const m = document.querySelector('[role="menu"][data-state="open"]');
      return m && m.textContent.includes('Attivo') && !!m.querySelector('[data-tone="ok"]');
    });

    // Muovi con ArrowDown su "Salute Connessioni" (3ª voce) per verificare focus ring stile mockup
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    const highlighted = await menu.locator('[role="menuitem"][data-highlighted]').innerText();
    assert.equal(highlighted.trim(), 'Salute Connessioni', `Voce evidenziata attesa Salute Connessioni, ottenuta: ${highlighted}`);

    await menu.screenshot({ path: `${dir}/strumenti-scuro.png` });
    // Screenshot comprensivo del trigger in fondo
    const clip = await page.evaluate(() => {
      const m = document.querySelector('[role="menu"][data-state="open"]').getBoundingClientRect();
      const t = document.getElementById('conn-settings-btn').getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(m.left, t.left) - 16),
        y: Math.max(0, m.top - 16),
        width: Math.max(m.right, t.right) - Math.min(m.left, t.left) + 32,
        height: t.bottom - m.top + 32,
      };
    });
    await page.screenshot({ path: `${dir}/strumenti-con-trigger-scuro.png`, clip });

    const info = await menu.evaluate(el => {
      const sections = [...el.querySelectorAll('[data-part="section"]')].map(s => s.textContent.trim().toUpperCase());
      const items = [...el.querySelectorAll('[role="menuitem"]')].map(it => ({
        label: it.querySelector('[data-part="label"]')?.textContent?.trim(),
        hasSvg: !!it.querySelector('[data-part="icon"] svg'),
        badgeText: it.querySelector('[data-part="pill"]')?.textContent?.trim() || null,
        badgeTone: it.querySelector('[data-part="pill"]')?.getAttribute('data-tone') || null,
        dotTone: it.querySelector('[data-part="dot"]')?.getAttribute('data-tone') || null,
        kbd: it.querySelector('kbd')?.textContent?.trim() || null,
        meta: it.querySelector('[data-part="meta"]')?.textContent?.trim() || null,
      }));
      const triggerSvg = !!document.querySelector('#conn-settings-btn svg');
      const r = el.getBoundingClientRect();
      return { sections, items, triggerSvg, overflow: el.scrollWidth > el.clientWidth + 1, kbdFocus: el.dataset.kbdFocus, width: Math.round(r.width) };
    });

    assert.equal(info.triggerSvg, true, 'Il pulsante Strumenti deve mostrare icona SVG');
    assert.equal(info.overflow, false, 'Nessun overflow orizzontale nel menu Strumenti');
    assert.equal(info.kbdFocus, 'true', 'Apertura da tastiera deve attivare data-kbd-focus');
    assert.deepEqual(info.sections, [
      'STRUMENTI & INTEGRAZIONI',
      'MONITORAGGIO & DIAGNOSTICA',
      'SICUREZZA & SISTEMA',
      'SUPPORTO',
    ]);
    assert.deepEqual(info.items.map(i => i.label), [
      'Server MCP',
      'Backup & Restore',
      'Salute Connessioni',
      'Sessioni & Query',
      'Storico Azioni',
      'Cambia Passphrase',
      'Impostazioni',
      'Guida Introduttiva',
      'Informazioni',
    ]);
    assert(info.items.every(i => i.hasSvg), `Tutte le voci devono avere icona Lucide SVG: ${JSON.stringify(info.items)}`);
    assert.equal(info.items[0].badgeText, 'Attivo');
    assert.equal(info.items[0].badgeTone, 'ok');
    assert.equal(info.items[2].dotTone, 'ok');
    assert.equal(info.items[6].kbd, 'Ctrl+,');
    assert.equal(info.items[8].meta, expectedVersion);

    // Verifica nomi accessibili puliti (senza testo badge/kbd/versione)
    assert.equal(await menu.getByRole('menuitem', { name: 'Server MCP', exact: true }).count(), 1);
    assert.equal(await menu.getByRole('menuitem', { name: 'Impostazioni', exact: true }).count(), 1);
    assert.equal(await menu.getByRole('menuitem', { name: 'Informazioni', exact: true }).count(), 1);

    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });

    // Verifica reale scorciatoia Ctrl+, -> apre il pannello Impostazioni
    await page.keyboard.press('Control+,');
    await page.locator('#app-settings-panel').waitFor({ state: 'visible' });
    await page.locator('#app-settings-panel [data-appset-action="close"]').click();
    await page.locator('#app-settings-panel').waitFor({ state: 'hidden' });

    // Tema chiaro
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.locator('#conn-settings-btn').focus();
    await page.keyboard.press('Enter');
    await menu.waitFor({ state: 'visible' });
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await menu.screenshot({ path: `${dir}/strumenti-chiaro.png` });
    await page.keyboard.press('Escape');

    // Mobile 390px: touch target >= 44px e nessuno straripamento
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#mobile-nav-conns').click();
    await page.locator('#conn-settings-btn').click();
    await menu.waitFor({ state: 'visible' });
    const mobileOk = await menu.evaluate(el => {
      const r = el.getBoundingClientRect();
      const heights = [...el.querySelectorAll('[role="menuitem"]')].map(i => Math.round(i.getBoundingClientRect().height));
      return { fits: r.left >= 0 && r.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1, heights };
    });
    assert(mobileOk.fits, `Menu Strumenti mobile fuori viewport: ${JSON.stringify(mobileOk)}`);
    assert(mobileOk.heights.every(h => h >= 44), `Target touch mobile < 44px: ${JSON.stringify(mobileOk.heights)}`);
    await menu.screenshot({ path: `${dir}/strumenti-mobile.png` });

    assert.deepEqual(errors, [], `Errori JS in pagina: ${errors.join('; ')}`);
    console.log('  OK menu-strumenti: 4 sezioni, icone Lucide, badge MCP, dot Salute, Ctrl+, reale, versione, focus tastiera, chiaro/scuro/mobile');
  } finally {
    await browser.close();
    await server.stop();
  }
})().catch(err => {
  console.error(err);
  process.exit(1);
});
