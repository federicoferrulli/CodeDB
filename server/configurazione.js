'use strict';

const path = require('path');
const os = require('os');
const { createAppSettings } = require('./appSettings');

/** Fotografia dell'ambiente: nessuna istanza scrive nella configurazione del processo. */
function configurazione(options = {}) {
  const explicitEnv = Object.freeze({ ...(options.env || {}) });
  const rawEnv = { ...process.env, ...explicitEnv };
  const rootDir = path.resolve(options.rootDir || path.join(__dirname, '..'));
  const dataDir = path.resolve(rawEnv.CODEDB_DATA_DIR || rootDir);
  const appSettingsFile = path.resolve(rawEnv.CODEDB_APP_SETTINGS_FILE || path.join(dataDir, 'app-settings.json'));

  const appSettings = createAppSettings({ filePath: appSettingsFile, env: rawEnv });
  const env = { ...appSettings.toEnvMap(), ...rawEnv };

  const defaults = {
    CODEDB_CONNECTIONS_FILE: path.join(dataDir, 'connections.ini'),
    CODEDB_BACKUPS_DIR: path.join(dataDir, 'backups'),
    CODEDB_UI_AUDIT_FILE: path.join(dataDir, 'ui-audit.log'),
    CODEDB_MCP_AUDIT_FILE: path.join(dataDir, 'mcp-audit.log'),
    CODEDB_MCP_SETTINGS_FILE: path.join(dataDir, 'mcp-settings.json'),
    CODEDB_SCRIPT_RESULTS_DIR: path.join(os.tmpdir(), 'codedb-risultati-script'),
  };
  for (const [key, fallback] of Object.entries(defaults)) env[key] = path.resolve(env[key] || fallback);
  env.CODEDB_CONNECTIONS_DIR = path.resolve(env.CODEDB_CONNECTIONS_DIR || path.join(path.dirname(env.CODEDB_CONNECTIONS_FILE), 'conns'));

  const port = Number(env.PORT ?? 3030);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT deve essere un intero tra 0 e 65535.');
  if (env.CODEDB_PUBLIC_URL) {
    let url;
    try { url = new URL(env.CODEDB_PUBLIC_URL); } catch { throw new Error('CODEDB_PUBLIC_URL deve essere un URL HTTP(S) valido.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('CODEDB_PUBLIC_URL deve essere un URL HTTP(S) senza credenziali, query o frammenti.');
    env.CODEDB_PUBLIC_URL = url.href.replace(/\/$/, '');
  }
  env.PORT = port;
  Object.freeze(env);

  // Ambiente mutabile per-istanza: aggiornato a caldo dalle impostazioni dinamiche
  // senza mai toccare `process.env` globale o i percorsi/parametri di avvio.
  const liveEnv = { ...env };

  function syncLiveEnv() {
    const runtimeMap = appSettings.toEnvMap({ includeRestartKeys: false, onlyChanged: false });
    for (const [key, value] of Object.entries(runtimeMap)) {
      liveEnv[key] = value;
    }
    // Se un segreto a runtime è stato rimosso o non è presente, svuota liveEnv per quella chiave.
    for (const key of ['CODEDB_BACKUP_STORAGE', 'AZURE_STORAGE_CONNECTION_STRING', 'SLACK_WEBHOOK_URL']) {
      if (!Object.hasOwn(runtimeMap, key)) liveEnv[key] = '';
    }
    return liveEnv;
  }

  return Object.freeze({
    env,
    explicitEnv,
    liveEnv,
    rootDir,
    dataDir,
    appSettings,
    syncLiveEnv,
    desktop: options.desktop === undefined ? globalThis.__codedbDesktop : options.desktop,
    rbacOn: () => String(env.CODEDB_RBAC || 'off').trim().toLowerCase() === 'on',
  });
}

module.exports = { configurazione };
