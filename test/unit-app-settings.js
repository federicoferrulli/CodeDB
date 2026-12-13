'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { createAppSettings, readBootstrapPort, DEFAULTS } = require('../server/appSettings');
const { configurazione } = require('../server/configurazione');
const DbStrategy = require('../db/DbStrategy');
const eventiApp = require('../server/eventi-app');
const { ROOT_PRINCIPAL } = require('../auth/principal');

module.exports = (async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codedb-app-settings-'));
  try {
    const filePath = path.join(dir, 'app-settings.json');
    const settings = createAppSettings({ filePath });
    assert.deepStrictEqual(settings.get(), DEFAULTS);
    assert.strictEqual(fs.existsSync(filePath), false, 'la lettura iniziale non crea il file');

    // 1. Persistenza, revisione e riavvio
    const saved = await settings.update({ values: { queryTimeoutMs: 45000, port: 4040 } }, 0);
    assert.strictEqual(saved.revision, 1);
    assert.deepStrictEqual(saved.restartRequiredKeys, ['port']);
    assert.deepStrictEqual(saved.pendingRestartKeys, ['port']);
    assert.strictEqual(readBootstrapPort(filePath), 4040);

    const reloaded = createAppSettings({ filePath });
    assert.strictEqual(reloaded.get().queryTimeoutMs, 45000);
    assert.strictEqual(reloaded.get().port, 4040);
    assert.deepStrictEqual(reloaded.snapshot().pendingRestartKeys, []);

    // Riportare port al valore di avvio azzera pendingRestartKeys
    const reverted = await settings.update({ values: { port: 3030 } }, 1);
    assert.deepStrictEqual(reverted.pendingRestartKeys, []);

    // 2. Concorrenza ottimistica
    await assert.rejects(settings.update({ values: { queryTimeoutMs: 10000 } }, 0), /modificate da un’altra sessione/);
    const concurrent = await Promise.allSettled([
      settings.update({ values: { queryTimeoutMs: 15000 } }, 2),
      settings.update({ values: { queryTimeoutMs: 25000 } }, 2),
    ]);
    assert.strictEqual(concurrent.filter(r => r.status === 'fulfilled').length, 1, 'una sola scrittura per revisione');

    // 3. Precedenza ambiente + nessun override copiato su disco
    const locked = createAppSettings({
      filePath,
      env: { PORT: '5050', CODEDB_QUERY_TIMEOUT_MS: '60000', CODEDB_APP_DB_URI: 'mongodb://user:segreto@localhost:27017' },
    });
    assert.strictEqual(locked.get().port, 5050);
    assert.strictEqual(locked.snapshot().overrides.port, 'PORT');
    assert.match(locked.snapshot().values.appDbUri, /user:\*\*\*@localhost:27017/, 'la password URI da env va mascherata in UI');
    await assert.rejects(locked.update({ values: { port: 6060 } }, 3), /imposto da PORT/);
    await locked.update({ values: { countTimeoutMs: 8000 } }, 3);
    const afterEnv = createAppSettings({ filePath });
    assert.strictEqual(afterEnv.get().port, 3030, 'l’override env non viene copiato su disco');
    assert.strictEqual(afterEnv.get().countTimeoutMs, 8000);

    // 4. Validazione stretta e anti-blocco
    for (const bad of [
      { host: '0.0.0.0', trustProxyTls: false },
      { host: '0.0.0.0', trustProxyTls: true, rbac: false, allowUnauthenticatedNetwork: false },
      { rbac: true, appDbUri: '' },
      { entitlement: 'external', billingUrl: '' },
      { appDbUri: 'mongodb://u:pass@localhost:27017' },
      { maxImportBytes: 100 * 1024 * 1024, maxImportTotalBytes: 64 * 1024 * 1024 },
      { host: '127.0.0.1\nEVIL=1' },
      { ownerPassword: 'segreto-in-chiaro' },
    ]) {
      await assert.rejects(async () => settings.update({ values: bad }, settings.snapshot().revision));
    }

    // 5. Segreti a runtime cifrati col Vault + clearSecrets
    let vaultLocked = true;
    const fakeVault = {
      stato: () => ({ locked: vaultLocked }),
      encryptSecret: s => `ENC:${Buffer.from(s, 'utf8').toString('base64')}`,
      decryptSecret: s => (s.startsWith('ENC:') ? Buffer.from(s.slice(4), 'base64').toString('utf8') : s),
    };
    settings.attachVault(fakeVault);
    await assert.rejects(
      settings.update({ secretUpdates: { slackWebhookUrl: 'https://hooks.slack.com/services/T/B/X' } }, settings.snapshot().revision),
      /sbloccare il Vault/,
    );
    vaultLocked = false;
    const withSecret = await settings.update({
      values: { countTimeoutMs: 8000 },
      secretUpdates: { slackWebhookUrl: 'https://hooks.slack.com/services/T/B/X' },
    }, settings.snapshot().revision);
    assert.strictEqual(withSecret.secretStatus.slackWebhookUrl, 'saved');
    assert.strictEqual(withSecret.values.slackWebhookUrl, undefined, 'il segreto non viene mai esposto in values');
    const rawDisk = fs.readFileSync(filePath, 'utf8');
    assert(!rawDisk.includes('hooks.slack.com'), 'nessun segreto in chiaro su disco');
    assert(rawDisk.includes('ENC:'), 'segreto cifrato su disco');

    // exportEnv emette solo chiavi diverse dai predefiniti e maschera segreti
    const exp = createAppSettings({ filePath }).exportEnv();
    assert(exp.count >= 2);
    assert(exp.content.includes('CODEDB_COUNT_TIMEOUT_MS=8000'));
    assert(exp.content.includes('# SLACK_WEBHOOK_URL='));
    assert(!exp.content.includes('hooks.slack.com'));

    const cleared = await settings.update({ clearSecrets: ['slackWebhookUrl'] }, settings.snapshot().revision);
    assert.strictEqual(cleared.secretStatus.slackWebhookUrl, 'unset');

    // 6. Errore disco: nessun file temporaneo e stato in memoria integro
    const dirConflict = path.join(dir, 'conflict.json');
    const failing = createAppSettings({ filePath: dirConflict });
    fs.mkdirSync(dirConflict);
    await assert.rejects(failing.update({ values: { countTimeoutMs: 7000 } }, 0));
    assert.strictEqual(failing.get().countTimeoutMs, DEFAULTS.countTimeoutMs);
    assert(!fs.readdirSync(dir).some(f => f.endsWith('.tmp')), 'nessun file .tmp abbandonato');

    // 7. Integrazione configurazione.js (liveEnv) + gate RBAC su eventi-app.js
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codedb-cfg-live-'));
    try {
      const cfg = configurazione({ rootDir: cfgDir, env: {} });
      assert.strictEqual(cfg.appSettings.snapshot().overrides.port, undefined, 'PORT di default non deve risultare override');
      assert.strictEqual(DbStrategy.queryTimeoutMs(cfg.liveEnv), 30000);
      await cfg.appSettings.update({ values: { queryTimeoutMs: 45000 } }, 0);
      cfg.syncLiveEnv();
      assert.strictEqual(DbStrategy.queryTimeoutMs(cfg.liveEnv), 45000, 'liveEnv si aggiorna subito a caldo');

      const reg = eventiApp.createModule({
        informazioni: { APP_VERSION: '1.0.0', capacitaDesktop: () => ({}), ponteDesktop: () => null },
        identita: {},
        config: cfg,
        appSettings: cfg.appSettings,
      });
      const callEvent = async (principal, event, payload = {}) => {
        const handlers = {};
        const lifecycle = { amministrativo: (n, fn) => { handlers[n] = fn; } };
        reg({ principal }, lifecycle);
        return new Promise((resolve, reject) => {
          Promise.resolve(handlers[event](payload, resolve)).catch(reject);
        });
      };
      const nonAdmin = { id: 'u2', ownerId: 'o1', email: 'sub@test.it', root: false };
      await assert.rejects(callEvent(nonAdmin, 'app:settings:get'), /amministratore/);
      await assert.rejects(callEvent(nonAdmin, 'app:settings:update', { values: {}, revision: 1 }), /amministratore/);
      await assert.rejects(callEvent(nonAdmin, 'app:settings:exportEnv'), /amministratore/);
      const okGet = await callEvent(ROOT_PRINCIPAL, 'app:settings:get');
      assert.strictEqual(okGet.ok, true);
      assert.strictEqual(okGet.values.queryTimeoutMs, 45000);
    } finally {
      fs.rmSync(cfgDir, { recursive: true, force: true });
    }

    console.log('  OK   Impostazioni app: persistenza, override, segreti Vault, anti-blocco, liveEnv e gate RBAC');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

if (require.main === module && process.argv.includes('--sensitivity')) {
  module.exports = module.exports.then(() => {
    const modulePath = require.resolve('../server/appSettings');
    const original = fs.readFileSync(modulePath, 'utf8');
    for (const [label, target, replacement] of [
      ['controllo revisione', 'if (expectedRevision !== revision) {', 'if (false) {'],
      ['anti-blocco esposizione rete', 'if (fuoriDalLoopback(bind)) {', 'if (false) {'],
    ]) {
      const mutated = original.replace(target, replacement);
      assert.notStrictEqual(original, mutated, `Mutante non applicato: ${label}`);
      const script = `const Module=require('module');const m=new Module(${JSON.stringify(modulePath)});m.filename=${JSON.stringify(modulePath)};m.paths=Module._nodeModulePaths(require('path').dirname(m.filename));require.cache[m.filename]=m;m._compile(${JSON.stringify(mutated)},m.filename);require(${JSON.stringify(__filename)});`;
      const child = spawnSync(process.execPath, ['-'], { input: script, encoding: 'utf8', timeout: 20000 });
      assert.notStrictEqual(child.status, 0, `Il test deve fallire senza ${label}`);
      assert.match(child.stderr || '', /AssertionError/, child.stderr || String(child.error));
    }
    console.log('  OK   Sensibilità impostazioni app: mutanti revisione e anti-blocco rilevati');
  });
}
