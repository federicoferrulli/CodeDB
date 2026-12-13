'use strict';

/**
 * Test unitari — Audit Fase 2: Lifecycle, Concorrenza & Best Practice
 *
 * Copertura:
 *  - #4  electron-main.js: arresto ordinato del server incorporato su before-quit
 *  - #5  server/socket.js + server/connessioni.js: shutdown immediato durante reconnectSession()
 *  - #6  server/processo.js: uncaughtException avvia sempre gracefulShutdown
 *  - #17 db/SshNativeTunnel.js: retry su EBUSY/EPERM e chiusura sicura senza unhandledRejection
 *  - #18 db/errors.js + server/errori.js + server/createServer.js + server/query.js + server/eventi-script.js: liveEnv
 *  - #19 server/eventi-backup.js: backups su socketContext sopravvive a Socket Recovery
 *  - #20 server/connessioni.js: reconnectSession() chiude e azzera sess.mongosh
 *  - #21 public/js/graph3d.js: allaChiusura(tabId) distrugge solo il grafo del tab proprietario
 *  - #22 public/js/pane-runtime.js: rAF coalescing, read-before-write, observer mirati e data-motion
 *  - #31 pulizia package.json e rimozione 'use strict' morto in colltabs.js / splitview.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');
const { pathToFileURL } = require('url');

const { contestoFinto, sessioneFinta } = require('./contesto-finto');
const { giuntura } = require('./server-fixture');
const { ROOT_PRINCIPAL } = require('../auth/principal');

function differita() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

async function prova(nome, fn) {
  await fn();
  console.log('  OK   ' + nome);
}

/* ==========================================================================
 * #4 — electron-main.js: arresto server incorporato su before-quit
 * ========================================================================== */
async function testElectronStopOnQuit() {
  const electronApp = new EventEmitter();
  let windows = [{ id: 1 }];
  let quitCalls = 0;
  let exitCalls = 0;
  let stopCalls = 0;
  let startCalls = 0;
  const stopGate = differita();
  const readyDone = differita();

  electronApp.setName = () => {};
  electronApp.getPath = () => os.tmpdir();
  electronApp.setPath = () => {};
  electronApp.setAppUserModelId = () => {};
  electronApp.requestSingleInstanceLock = () => true;
  electronApp.isPackaged = false;
  electronApp.whenReady = () => Promise.resolve();
  electronApp.quit = () => {
    quitCalls++;
    const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    electronApp.emit('before-quit', ev);
    return ev;
  };
  electronApp.exit = () => { exitCalls++; };

  class FakeBrowserWindow {
    constructor() {
      this._listeners = new Map();
      this.webContents = Object.assign(new EventEmitter(), {
        session: { cookies: { set: async () => {} } },
        setWindowOpenHandler() {},
      });
      windows = [this];
      readyDone.resolve();
    }
    on(ev, fn) { this._listeners.set(ev, fn); }
    once(ev, fn) { this._listeners.set(ev, fn); }
    isDestroyed() { return false; }
    loadURL() {}
    show() {}
    close() {}
    static getAllWindows() { return windows; }
  }

  const fakeElectron = {
    app: electronApp,
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu() {}, buildFromTemplate: () => ({}) },
    dialog: { showErrorBox() {}, showMessageBoxSync: () => 1 },
    shell: { openExternal: async () => {} },
  };
  let probeCount = 0;
  const fakeAuth = {
    nuovoSegretoIstanza: () => 'segreto-test',
    probeServer: async () => (++probeCount > 1), // false prima di startServer, true in waitForServer
    proteggiDesktop() {},
  };
  const fakeServer = {
    server: {},
    async startServer() { startCalls++; },
    async stop() { stopCalls++; await stopGate.promise; },
  };
  const fakeAggiornamenti = {
    creaGestoreAggiornamenti: () => ({ controlla() {}, impostaEnv() {}, avviaControlloDifferito() {} }),
  };
  const fakeChiusura = {
    proteggiChiusura: () => ({ annullaChiusura() {} }),
  };

  const electronMainPath = require.resolve('../electron-main.js');
  const origLoad = Module._load;
  delete require.cache[electronMainPath];
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    if (parent && parent.filename === electronMainPath) {
      if (request === './server.js') return fakeServer;
      if (request === './electron-server-auth') return fakeAuth;
      if (request === './electron-aggiornamenti') return fakeAggiornamenti;
      if (request === './electron-chiusura') return fakeChiusura;
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    require(electronMainPath);
    await readyDone.promise;
    assert.strictEqual(startCalls, 1, 'electron-main deve avviare il server incorporato');

    // Con finestra ancora aperta, before-quit non deve fermare il server prima di will-prevent-unload.
    const evConFinestra = electronApp.quit();
    assert.strictEqual(evConFinestra.defaultPrevented, false);
    assert.strictEqual(stopCalls, 0, 'non deve arrestare il server finché ci sono finestre aperte');

    // Alla chiusura di tutte le finestre, before-quit deve bloccare l'uscita finché srv.stop() termina.
    windows = [];
    const quitPrima = quitCalls;
    const evChiusura = electronApp.quit();
    assert.strictEqual(evChiusura.defaultPrevented, true, 'before-quit deve chiamare preventDefault durante srv.stop()');
    assert.strictEqual(stopCalls, 1, 'srv.stop() deve essere invocato alla chiusura');

    // Un secondo before-quit mentre lo stop è in corso non deve rilanciare srv.stop().
    const evRientro = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    electronApp.emit('before-quit', evRientro);
    assert.strictEqual(evRientro.defaultPrevented, true);
    assert.strictEqual(stopCalls, 1, 'guard anti-rientro: srv.stop() non deve essere chiamato due volte');

    stopGate.resolve();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(quitCalls, quitPrima + 2, 'app.quit() deve essere richiamato al termine di srv.stop()');
    assert.strictEqual(stopCalls, 1);
    assert.strictEqual(exitCalls, 0);
  } finally {
    Module._load = origLoad;
    delete require.cache[electronMainPath];
    delete globalThis.__codedbDesktop;
  }
}

/* ==========================================================================
 * #5 — Shutdown non bloccato durante reconnectSession()
 * ========================================================================== */
async function testShutdownAbortsReconnect() {
  let establishCalls = 0;
  const primoFallito = differita();
  const errori = require('../server/errori').createModule({});
  const connessioni = require('../server/connessioni').createModule({
    vault: {
      preserveConnSecrets: (cfg) => cfg,
      connDbType: () => 'mongodb',
      sshEnabled: () => false,
      connLabel: () => 'test-db',
    },
    dependencies: {
      DbFactory: {
        defaultPort: () => 27017,
        getStrategy: () => ({
          type: 'mongodb',
          async connect() {
            establishCalls++;
            primoFallito.resolve();
            throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:27017'), { code: 'ECONNREFUSED' });
          },
          async disconnect() {},
        }),
      },
    },
    errori,
    config: { env: {}, liveEnv: {} },
  });

  const ctx = contestoFinto();
  const sess = sessioneFinta({
    effectiveCfg: { dbType: 'mongodb', host: '127.0.0.1', port: '27017' },
    strategy: {
      type: 'mongodb',
      async disconnect() {},
      async collectionFind() {
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      },
    },
  });
  ctx.sessions.set('tab-1', sess);

  const modulo = giuntura([(_c, lifecycle) => {
    lifecycle.delegate('collection:find', (strat, req) => strat.collectionFind(req.db, req.coll, req));
  }], { connessioni, errori });
  modulo.registraEventi(ctx);

  const reqPromise = ctx.socket.chiama('collection:find', { tabId: 'tab-1', db: 'app', coll: 'utenti' });
  await primoFallito.promise;
  // Attendi che reconnectSession installi il timer di backoff (5000ms sul tentativo 2).
  const deadline = Date.now() + 1000;
  while (typeof sess.cancelReconnectWait !== 'function' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.strictEqual(typeof sess.cancelReconnectWait, 'function', 'reconnectSession deve essere in attesa del timer');

  const t0 = Date.now();
  modulo.beginShutdown();
  let drainTimeout;
  try {
    await Promise.race([
      modulo.drain(),
      new Promise((_r, reject) => {
        drainTimeout = setTimeout(() => reject(new Error('socket.drain() bloccato dal ciclo reconnectSession()')), 1500);
        drainTimeout.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(drainTimeout);
  }
  const elapsed = Date.now() - t0;

  const res = await reqPromise;
  assert.strictEqual(res.ok, false, 'la richiesta interrotta dallo shutdown deve chiudersi con errore');
  assert.strictEqual(sess.shuttingDown, true, 'beginShutdown deve marcare sess.shuttingDown');
  assert.strictEqual(establishCalls, 1, 'dopo beginShutdown non deve avviare un nuovo tentativo di connessione');
  assert.ok(elapsed < 1000, `socket.drain() deve sbloccarsi subito (impiegati ${elapsed} ms invece di attendere il backoff)`);

  await modulo.close();
}

/* ==========================================================================
 * #6 — server/processo.js: uncaughtException avvia sempre gracefulShutdown
 * ========================================================================== */
async function testProcessoUncaughtAlwaysShutdowns() {
  const { creaProcesso } = require('../server/processo');
  const fakeProcess = new EventEmitter();
  let exitCode = null;
  let stopCalls = 0;
  fakeProcess.exit = (code) => { exitCode = code; };

  const lifecycle = creaProcesso(() => ({
    async stop() { stopCalls++; },
  }), fakeProcess);

  const unregister = lifecycle.registerGlobalExceptionHandlers();
  try {
    // Anche un TypeError ordinario (non OOM/stack overflow) deve avviare lo shutdown controllato.
    const origErr = console.error;
    console.error = () => {};
    try {
      fakeProcess.emit('uncaughtException', new TypeError('cannot read property of undefined'), 'uncaughtException');
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    } finally {
      console.error = origErr;
    }
    assert.strictEqual(stopCalls, 1, 'uncaughtException deve sempre chiamare server.stop()');
    assert.strictEqual(exitCode, 1, 'uncaughtException deve uscire con codice 1');
    assert.strictEqual(fakeProcess.listenerCount('uncaughtException'), 0, 'i listener devono essere rimossi durante lo shutdown');
  } finally {
    unregister();
  }
}

/* ==========================================================================
 * #17 — db/SshNativeTunnel.js: retry su EBUSY/EPERM e chiusura senza rejection
 * ========================================================================== */
async function testSshNativeTunnelCleanup() {
  const { eseguiCleanupTunnel, chiudiTunnelNativo } = require('../db/SshNativeTunnel');

  // Caso A: EBUSY transitorio risolto al 3° tentativo senza warning.
  let attempts = 0;
  const warningsA = [];
  let bridgeClosed = false;
  await eseguiCleanupTunnel({
    bridge: { async close() { bridgeClosed = true; } },
    temp: {
      close() {
        attempts++;
        if (attempts < 3) throw Object.assign(new Error('file busy'), { code: 'EBUSY' });
      },
    },
    tentativi: 5,
    attesaMs: 5,
    onWarning: (msg) => warningsA.push(msg),
  });
  assert.strictEqual(bridgeClosed, true);
  assert.strictEqual(attempts, 3, 'deve ritentare fino alla rimozione riuscita su EBUSY');
  assert.strictEqual(warningsA.length, 0);

  // Caso B: bridge.close() rigetta E temp.close() lancia EPERM permanente ->
  // temp.close() viene comunque tentato, nessuna unhandledRejection e close() si risolve.
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);
  try {
    let tempAttempts = 0;
    const warningsB = [];
    const fakeChild = Object.assign(new EventEmitter(), {
      kill() { setImmediate(() => this.emit('close', 0)); },
    });
    const cleanup = () => eseguiCleanupTunnel({
      bridge: { async close() { throw new Error('ponte guasto'); } },
      temp: {
        close() {
          tempAttempts++;
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        },
      },
      tentativi: 2,
      attesaMs: 5,
      onWarning: (msg) => warningsB.push(msg),
    });

    let closeTimeout;
    try {
      await Promise.race([
        chiudiTunnelNativo({
          child: fakeChild,
          isChildClosed: () => false,
          cleanup,
          killTimeoutMs: 200,
        }),
        new Promise((_r, reject) => {
          closeTimeout = setTimeout(() => reject(new Error('chiudiTunnelNativo bloccato su cleanup fallito')), 1500);
          closeTimeout.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(closeTimeout);
    }
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(unhandled, null, 'non deve generare unhandledRejection');
    assert.strictEqual(tempAttempts, 2, 'deve comunque tentare temp.close() anche se bridge.close() fallisce');
    assert.strictEqual(warningsB.length, 2, 'deve registrare i warning per bridge e temp');

    // Caso C: cleanup che rigetta comunque + figlio non responsivo -> SIGKILL escalation e resolve.
    const signals = [];
    const stuckChild = Object.assign(new EventEmitter(), {
      kill(sig) { signals.push(sig || 'SIGTERM'); },
    });
    await chiudiTunnelNativo({
      child: stuckChild,
      isChildClosed: () => false,
      cleanup: () => Promise.reject(new Error('cleanup esploso')),
      killTimeoutMs: 30,
    });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(unhandled, null, 'chiudiTunnelNativo non deve lasciare unhandledRejection');
    assert.deepStrictEqual(signals, ['SIGTERM', 'SIGKILL'], 'deve escalare a SIGKILL se il figlio non termina');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
}

/* ==========================================================================
 * #18 — liveEnv in db/errors.js, server/errori.js, server/query.js, createServer
 * ========================================================================== */
async function testLiveEnvErrorsAndQueryLimits() {
  const config = {
    env: {
      CODEDB_QUERY_TIMEOUT_MS: '30000',
      CODEDB_AGGREGATE_TIMEOUT_MS: '120000',
      CODEDB_QUERY_RESULTS_MAX_BYTES: String(32 * 1024 * 1024),
    },
    liveEnv: {
      CODEDB_QUERY_TIMEOUT_MS: '4500',
      CODEDB_AGGREGATE_TIMEOUT_MS: '9900',
      CODEDB_QUERY_RESULTS_MAX_BYTES: String(2 * 1024 * 1024),
    },
  };

  const errori = require('../server/errori').createModule({ config });
  const mongoMsg = errori.errMsg(Object.assign(new Error('operation exceeded time limit'), { code: 50 }));
  assert.ok(mongoMsg.includes('4500 ms') && mongoMsg.includes('9900 ms'), `atteso 4500/9900 ms da liveEnv, avuto: ${mongoMsg}`);

  const pgMsg = errori.errMsg(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
  assert.ok(pgMsg.includes('4500 ms'), `atteso 4500 ms su PG da liveEnv, avuto: ${pgMsg}`);

  const mysqlMsg = errori.errMsg(Object.assign(new Error('Query inactivity timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' }));
  assert.ok(mysqlMsg.includes('9900 ms'), `atteso 9900 ms su MySQL da liveEnv, avuto: ${mysqlMsg}`);

  // Aggiornamento a caldo di liveEnv senza toccare process.env.
  config.liveEnv.CODEDB_QUERY_TIMEOUT_MS = '7777';
  const updatedMsg = errori.errMsg(Object.assign(new Error('maximum statement execution time exceeded'), { code: 'ER_QUERY_TIMEOUT' }));
  assert.ok(updatedMsg.includes('7777 ms'), `atteso 7777 ms dopo modifica liveEnv, avuto: ${updatedMsg}`);

  // server/query.js legge CODEDB_QUERY_RESULTS_MAX_BYTES da liveEnv a caldo.
  const queryMod = require('../server/query').createModule({ config, connessioni: {}, dependencies: {} });
  assert.strictEqual(queryMod.maxQueryResultsBytes(), 2 * 1024 * 1024);
  config.liveEnv.CODEDB_QUERY_RESULTS_MAX_BYTES = String(5 * 1024 * 1024);
  assert.strictEqual(queryMod.maxQueryResultsBytes(), 5 * 1024 * 1024);

  // Verifica integrazione completa in createServer: errori.errMsg riceve config.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codedb-liveenv-'));
  const srv = require('../server/createServer').createServer({
    config: {
      desktop: null,
      env: {
        HOST: '127.0.0.1', PORT: 0, CODEDB_PUBLIC_BIND: '127.0.0.1', CODEDB_RBAC: 'off',
        CODEDB_QUERY_TIMEOUT_MS: '6123',
        CODEDB_CONNECTIONS_FILE: path.join(tmpDir, 'connections.ini'),
        CODEDB_CONNECTIONS_DIR: path.join(tmpDir, 'conns'),
        CODEDB_BACKUPS_DIR: path.join(tmpDir, 'backups'),
        CODEDB_SCRIPT_RESULTS_DIR: path.join(tmpDir, 'results'),
        CODEDB_UI_AUDIT_FILE: path.join(tmpDir, 'ui.log'),
        CODEDB_MCP_AUDIT_FILE: path.join(tmpDir, 'mcp.log'),
      },
    },
  });
  try {
    const ctx = contestoFinto();
    ctx.sessions.set('tab', sessioneFinta({
      dbType: 'postgresql',
      strategy: {
        type: 'postgresql',
        async disconnect() {},
        async collectionFind() {
          throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        },
      },
    }));
    srv.registraEventi(ctx);
    const res = await ctx.socket.chiama('collection:find', { tabId: 'tab', db: 'public', coll: 't' });
    assert.strictEqual(res.ok, false);
    assert.ok(res.error.includes('6123 ms'), `createServer deve passare config a server/errori.js, avuto: ${res.error}`);
  } finally {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ==========================================================================
 * #19 — server/eventi-backup.js: backup:cancel funziona dopo Socket Recovery
 * ========================================================================== */
async function testBackupCancelAfterSocketRecovery() {
  const backupStarted = differita();
  const backupSignalAborted = differita();
  const enginePath = require.resolve('../backup/lib/engine');
  const eventiBackupPath = require.resolve('../server/eventi-backup');
  const origEngine = require.cache[enginePath];
  const origEventiBackup = require.cache[eventiBackupPath];

  require.cache[enginePath] = {
    id: enginePath,
    filename: enginePath,
    loaded: true,
    exports: {
      async runBackup({ signal }) {
        backupStarted.resolve();
        await new Promise((_resolve, reject) => {
          if (signal.aborted) { backupSignalAborted.resolve(); reject(new Error('aborted')); return; }
          signal.addEventListener('abort', () => {
            backupSignalAborted.resolve();
            reject(new Error('Backup annullato'));
          }, { once: true });
        });
      },
    },
  };
  delete require.cache[eventiBackupPath];

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codedb-bk-rec-'));
  try {
    const creaEventiBackup = require('../server/eventi-backup').createModule;
    const io = new EventEmitter();
    io.engine = { clientsCount: 0 };
    const aperti = new Map();
    const regBackup = creaEventiBackup({
      lock: require('../server/lock').createModule({}),
      identita: { assertWholeConnection() {}, assertManage() {} },
      operazioni: { resolveBackupPath: () => tmpRoot, backupRootOf: () => tmpRoot },
      audit: { auditWrite() {} },
      errori: require('../server/errori').createModule({}),
      config: { env: {}, liveEnv: {} },
      vault: { loadConnections: () => ({}) },
    });
    const modulo = giuntura([
      (ctx, lifecycle) => { aperti.set(ctx.socket, ctx); regBackup(ctx, lifecycle); },
    ], {
      trasporto: { io },
      identita: { principalOf: (s) => s.principal },
      connessioni: { teardownConnection: async () => {} },
    });

    const key = 'a'.repeat(32);
    const apri = () => {
      const s = contestoFinto().socket;
      s.handshake.auth = { recoveryKey: key, token: 'tok' };
      s.principal = { ...ROOT_PRINCIPAL, id: 'u1', ownerId: 'o1' };
      io.emit('connection', s);
      return s;
    };

    try {
      const s1 = apri();
      aperti.get(s1).sessions.set('tab-bk', sessioneFinta({ connName: 'prod', dbType: 'mongodb' }));

      const runPromise = s1.chiama('backup:run', {
        tabId: 'tab-bk', db: 'mydb', type: 'full', operationId: 'bk-op-1',
      });
      await backupStarted.promise;

      // Simula caduta trasporto su s1 e riconnessione su s2 con la stessa recoveryKey.
      for (const fn of s1.handler.get('disconnect')) fn('transport close');
      const s2 = apri();
      assert.strictEqual(aperti.get(s2), aperti.get(s1), 's2 deve recuperare lo stesso socketContext di s1');

      const cancelRes = await s2.chiama('backup:cancel', { tabId: 'tab-bk', operationId: 'bk-op-1' });
      assert.strictEqual(cancelRes.ok, true);
      assert.strictEqual(cancelRes.cancelled, true, 'backup:cancel deve trovare e annullare il backup dopo Socket Recovery');

      await backupSignalAborted.promise;
      const runRes = await runPromise;
      assert.strictEqual(runRes.ok, true);
      assert.strictEqual(runRes.cancelled, true);
    } finally {
      await modulo.close();
    }
  } finally {
    if (origEngine) require.cache[enginePath] = origEngine; else delete require.cache[enginePath];
    if (origEventiBackup) require.cache[eventiBackupPath] = origEventiBackup; else delete require.cache[eventiBackupPath];
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/* ==========================================================================
 * #20 — server/connessioni.js: reconnectSession() chiude e azzera sess.mongosh
 * ========================================================================== */
async function testReconnectClosesMongosh() {
  const establishGate = differita();
  const establishEntered = differita();
  const newStrategy = { type: 'mongodb', uri: 'mongodb://127.0.0.1:44444', async connect() {}, async disconnect() {} };
  const newTunnel = { host: '127.0.0.1', port: 44444, alive: true, async close() {} };
  const errori = require('../server/errori').createModule({});
  const connessioni = require('../server/connessioni').createModule({
    vault: {
      preserveConnSecrets: (cfg) => cfg,
      connDbType: () => 'mongodb',
      sshEnabled: () => true,
      connLabel: () => 'mongo-ssh',
    },
    dependencies: {
      openSshTunnel: async () => {
        establishEntered.resolve();
        await establishGate.promise;
        return newTunnel;
      },
      DbFactory: {
        defaultPort: () => 27017,
        getStrategy: () => newStrategy,
      },
    },
    errori,
    config: { env: {}, liveEnv: {} },
  });

  let oldMongoshClosed = 0;
  let raceMongoshClosed = 0;
  let oldTunnelClosed = 0;
  const sess = {
    closed: false,
    effectiveCfg: { dbType: 'mongodb', host: 'db.internal', port: '27017', sshHost: 'bastion', sshUser: 'u' },
    strategy: { type: 'mongodb', uri: 'mongodb://127.0.0.1:33333', async disconnect() {} },
    tunnel: { host: '127.0.0.1', port: 33333, alive: false, async close() { oldTunnelClosed++; } },
    mongosh: { closed: false, async close() { oldMongoshClosed++; this.closed = true; } },
  };

  const recPromise = connessioni.reconnectSession(sess, 1);
  await establishEntered.promise;
  assert.strictEqual(oldMongoshClosed, 1, 'il vecchio sess.mongosh deve essere chiuso prima del nuovo tunnel');
  assert.strictEqual(oldTunnelClosed, 1);
  assert.strictEqual(sess.mongosh, null, 'sess.mongosh deve essere azzerato');

  // Simula anche una riapertura concorrente di mongosh mentre establishConnection è in volo.
  sess.mongosh = { closed: false, async close() { raceMongoshClosed++; this.closed = true; } };
  establishGate.resolve();
  await recPromise;

  assert.strictEqual(raceMongoshClosed, 1, 'anche un mongosh riaperto durante la riconnessione va chiuso prima di installare il nuovo tunnel');
  assert.strictEqual(sess.mongosh, null);
  assert.strictEqual(sess.tunnel, newTunnel);
  assert.strictEqual(sess.strategy.uri, newStrategy.uri);
}

/* ==========================================================================
 * #21 & #22 — Frontend ESM: graph3d.js (allaChiusura) e pane-runtime.js
 * ========================================================================== */
async function withBrowserGlobals(fn) {
  const keys = [
    'window', 'document', 'CustomEvent', 'localStorage', 'sessionStorage',
    'MutationObserver', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame',
    'getComputedStyle', 'ForceGraph3D', 'THREE', 'matchMedia',
  ];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  try {
    return await fn();
  } finally {
    for (const [k, desc] of prev) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  }
}

async function testGraph3dCloseOtherTab() {
  await withBrowserGlobals(async () => {
    const elements = new Map();
    const makeEl = (id = '') => ({
      id,
      innerHTML: '',
      textContent: '',
      value: '',
      hidden: false,
      disabled: false,
      title: '',
      dataset: {},
      style: { setProperty() {} },
      clientWidth: 800,
      clientHeight: 600,
      classList: {
        _set: new Set(),
        add(...xs) { xs.forEach((x) => this._set.add(x)); },
        remove(...xs) { xs.forEach((x) => this._set.delete(x)); },
        toggle(x, force) { if (force === undefined) this._set.has(x) ? this._set.delete(x) : this._set.add(x); else if (force) this._set.add(x); else this._set.delete(x); },
        contains(x) { return this._set.has(x); },
      },
      setAttribute() {},
      getAttribute: () => null,
      removeAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      appendChild(c) { return c; },
      append() {},
      replaceChildren() {},
      remove() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
    });
    const canvasEl = makeEl('graph3d-canvas');
    elements.set('#graph3d-canvas', canvasEl);

    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    globalThis.window = {
      matchMedia: globalThis.matchMedia,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      location: { href: 'http://localhost/' },
    };
    globalThis.document = {
      documentElement: makeEl('html'),
      head: makeEl('head'),
      body: makeEl('body'),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      getElementById: (id) => elements.get('#' + id) || null,
      querySelector: (sel) => elements.get(sel) || null,
      querySelectorAll: () => [],
      createElement: () => makeEl(),
    };
    globalThis.CustomEvent = class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } };
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    globalThis.MutationObserver = class { observe() {} disconnect() {} };
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });

    let destructorCalls = 0;
    const controls = {
      autoRotate: false, autoRotateSpeed: 0, target: { x: 0, y: 0, z: 0 },
      addEventListener() {}, removeEventListener() {},
    };
    const fakeGraph = new Proxy({
      graphData: (...a) => (a.length ? fakeGraph : { nodes: [], links: [] }),
      d3Force: () => ({ strength() {}, distance() {} }),
      controls: () => controls,
      cameraPosition: (...a) => (a.length ? fakeGraph : { x: 0, y: 0, z: 100 }),
      zoomToFit() { return fakeGraph; },
      _destructor() { destructorCalls++; },
    }, {
      get(target, prop) {
        if (prop in target) return target[prop];
        return () => fakeGraph;
      },
    });
    globalThis.THREE = { MOUSE: { ROTATE: 0, DOLLY: 1, PAN: 2 }, TOUCH: { ROTATE: 0, PAN: 1, DOLLY_PAN: 2 } };
    globalThis.ForceGraph3D = () => () => fakeGraph;

    const { impostaSocket } = await import(pathToFileURL(path.join(__dirname, '../public/js/socket.js')).href);
    impostaSocket({ on() {}, off() {}, emit(_ev, _p, cb) { cb?.({ ok: true }); }, connected: true });
    let hooksHandle = null;
    try {

    // `public/arc/ui.js` è il bundle React dell'intera pagina e monta subito il DOM
    // al caricamento: lo sostituiamo con uno stub minimo così `graph3d.js` reale gira in Node.
    let hookAttivo = true;
    const arcUiUrl = pathToFileURL(path.join(__dirname, '../public/arc/ui.js')).href;
    const mainJsUrl = pathToFileURL(path.join(__dirname, '../public/js/main.js')).href;
    if (typeof Module.registerHooks === 'function') {
      hooksHandle = Module.registerHooks({
        load(url, context, nextLoad) {
          if (hookAttivo && url === arcUiUrl) {
            return {
              format: 'module',
              shortCircuit: true,
              source: [
                'export const closeNavigationSheet = () => {};',
                'export const controlElement = () => null;',
                'export const createArcButton = () => null;',
                'export const createArcCheckbox = () => null;',
                'export const createArcInput = () => null;',
                'export const createArcSelect = () => null;',
                'export const createArcTextarea = () => null;',
                'export const mountArcControls = () => {};',
                'export const mountArcEditActions = () => {};',
                'export const openNavigationSheet = () => {};',
                'export const removeDialog = () => {};',
                'export const renderDataEmpty = () => {};',
                'export const startConnection = () => {};',
                'export const startProgress = () => ({ update() {}, close() {} });',
                'export const updateArcSelect = () => {};',
              ].join('\n'),
            };
          }
          if (hookAttivo && url === mainJsUrl) {
            return { format: 'module', shortCircuit: true, source: 'export const setView = () => {};' };
          }
          return nextLoad(url, context);
        },
      });
    }

    let tabsMod;
    let graph3dMod;
    try {
      tabsMod = await import(pathToFileURL(path.join(__dirname, '../public/js/tabs.js')).href);
      graph3dMod = await import(pathToFileURL(path.join(__dirname, '../public/js/graph3d.js')).href);
    } finally {
      hookAttivo = false;
    }

    const tabA = tabsMod.createTab({ id: 'tab-a', connName: 'connA' });
    const tabB = tabsMod.createTab({ id: 'tab-b', connName: 'connB' });
    tabsMod.switchTab(tabA.id);
    tabA.state.db = 'negozio';
    tabA.state.dbSchema = {
      collections: [{ name: 'ordini', count: 10, fields: [{ name: 'id', types: ['int'] }] }],
      relations: [],
    };

    graph3dMod.renderGraph3d();
    assert.strictEqual(destructorCalls, 0);

    // Chiudere un tab in background NON deve distruggere il grafo del tab attivo A.
    await tabsMod.closeTab(tabB.id);
    assert.strictEqual(destructorCalls, 0, 'chiudere un altro tab non deve distruggere il Grafo 3D del tab attivo');

    // Chiudere il tab proprietario A DEVE distruggere il grafo WebGL.
    await tabsMod.closeTab(tabA.id);
    assert.strictEqual(destructorCalls, 1, 'chiudere il tab proprietario deve distruggere il Grafo 3D');
    } finally {
      hooksHandle?.deregister?.();
      impostaSocket(null);
    }
  });
}

async function testPaneRuntimeOptimizationAndMotion() {
  await withBrowserGlobals(async () => {
    const ops = [];
    const docListeners = new Map();
    const rafQueue = new Map();
    let nextRafId = 1;
    let rafCalls = 0;
    let cancelRafCalls = 0;
    let computedStyleCalls = 0;
    const mutationObservers = [];
    const resizeObservers = [];

    const makeAttrs = (initial = {}) => {
      const map = new Map(Object.entries(initial));
      return {
        getAttribute: (k) => (map.has(k) ? map.get(k) : null),
        setAttribute: (k, v) => { map.set(k, String(v)); },
        removeAttribute: (k) => { map.delete(k); },
      };
    };

    const iframeDocEl = makeAttrs();
    const iframeStyleEl = { id: 'tema-pannello', textContent: '' };
    const iframeDispatched = [];
    const iframeDoc = {
      documentElement: iframeDocEl,
      head: { appendChild: () => iframeStyleEl },
      getElementById: (id) => (id === 'tema-pannello' ? iframeStyleEl : null),
      createElement: () => iframeStyleEl,
      dispatchEvent: (ev) => iframeDispatched.push(ev.type),
    };

    const frameStyle = new Proxy({}, {
      set(t, k, v) {
        ops.push('write:style.' + String(k));
        t[k] = v;
        return true;
      },
    });
    let frameHidden = false;
    const frameEl = {
      className: '',
      title: '',
      src: '',
      contentDocument: iframeDoc,
      get hidden() { return frameHidden; },
      set hidden(v) { ops.push('write:hidden'); frameHidden = v; },
      style: frameStyle,
      setAttribute() {},
      remove() { ops.push('frame:remove'); },
    };

    const deckEl = {
      id: 'pane-runtime-deck',
      append() {},
      getBoundingClientRect() {
        ops.push('read:deck.rect');
        return { left: 10, top: 20, width: 800, height: 600, bottom: 620 };
      },
    };
    const containerEl = {
      className: 'split-container',
      getBoundingClientRect() {
        ops.push('read:container.rect');
        return { left: 10, top: 30, width: 800, height: 500, bottom: 530 };
      },
    };
    const paneEl = { className: 'split-pane' };
    const workspaceEl = {
      id: 'workspace',
      append() {},
      contains: (node) => node === slotEl || node === containerEl || node === paneEl,
    };
    const sidebarEl = {
      id: 'sidebar',
      contains: () => false,
    };
    const slotEl = {
      isConnected: true,
      getClientRects() { ops.push('read:slot.clientRects'); return [{ width: 400, height: 300 }]; },
      getBoundingClientRect() { ops.push('read:slot.rect'); return { left: 10, top: 25, width: 400, height: 300, bottom: 325 }; },
      closest(sel) {
        if (sel === '.split-container') return containerEl;
        if (sel === '.split-pane') return paneEl;
        return null;
      },
    };

    const rootEl = makeAttrs({ 'data-theme': 'dark', 'data-motion': 'reduced' });
    const headEl = { id: 'head' };
    let customStyleEl = null;

    globalThis.requestAnimationFrame = (cb) => {
      rafCalls++;
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      cancelRafCalls++;
      rafQueue.delete(id);
    };
    const flushRaf = () => {
      const batch = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of batch) cb(16);
    };

    globalThis.MutationObserver = class FakeMutationObserver {
      constructor(cb) {
        this.cb = cb;
        this.observed = [];
        this.disconnected = false;
        mutationObservers.push(this);
      }
      observe(target, opts) { this.observed.push({ target, opts }); }
      disconnect() { this.disconnected = true; }
      trigger(records) { this.cb(records); }
    };
    globalThis.ResizeObserver = class FakeResizeObserver {
      constructor(cb) { this.cb = cb; this.disconnected = false; resizeObservers.push(this); }
      observe() {}
      disconnect() { this.disconnected = true; }
    };
    globalThis.getComputedStyle = () => {
      computedStyleCalls++;
      const props = { '--bg': '#111111', '--fg': '#eeeeee' };
      const res = Object.keys(props);
      res.getPropertyValue = (k) => props[k] || '';
      return res;
    };
    globalThis.CustomEvent = class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } };
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    globalThis.window = {
      matchMedia: globalThis.matchMedia,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
    };
    globalThis.document = {
      documentElement: rootEl,
      head: headEl,
      body: {},
      getElementById(id) {
        if (id === 'workspace') return workspaceEl;
        if (id === 'pane-runtime-deck') return deckEl;
        if (id === 'codedb-tema-custom') return customStyleEl;
        return null;
      },
      createElement(tag) { return tag === 'iframe' ? frameEl : { id: '' }; },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(type, fn, opts) {
        const list = docListeners.get(type) || [];
        list.push({ fn, opts });
        docListeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = docListeners.get(type) || [];
        docListeners.set(type, list.filter((e) => e.fn !== fn));
      },
      dispatchEvent() {},
    };

    const { impostaSocket } = await import(pathToFileURL(path.join(__dirname, '../public/js/socket.js')).href);
    impostaSocket({ on() {}, off() {}, emit(_ev, _p, cb) { cb?.({ ok: true }); }, connected: true });
    try {

    const tabsMod = await import(pathToFileURL(path.join(__dirname, '../public/js/tabs.js')).href);
    const { creaRuntimePane } = await import(pathToFileURL(path.join(__dirname, '../public/js/pane-runtime.js')).href);

    const tab = tabsMod.createTab({ id: 'tab-pane', connName: 'db1' });
    const runtime = creaRuntimePane(
      { id: 'pane-1', tabId: tab.id, db: 'app', coll: 'ordini', view: 'data' },
      slotEl,
      () => {},
      () => {},
      () => {},
    );

    // 1. Coalescing rAF + separazione fase lettura / fase scrittura.
    ops.length = 0;
    const rafPrima = rafCalls;
    runtime.allinea();
    runtime.allinea();
    runtime.allinea();
    assert.strictEqual(rafCalls - rafPrima, 1, 'chiamate ripetute a allinea() devono coalescere in 1 solo rAF');
    assert.strictEqual(ops.length, 0, 'nessuna lettura/scrittura sincrona prima del rAF');

    flushRaf();
    const firstWriteIdx = ops.findIndex((o) => o.startsWith('write:'));
    const lastReadIdx = ops.reduce((acc, o, i) => (o.startsWith('read:') ? i : acc), -1);
    assert.ok(firstWriteIdx > 0 && lastReadIdx >= 0, `attese letture e scritture in ops: ${ops.join(', ')}`);
    assert.ok(lastReadIdx < firstWriteIdx, `tutte le letture devono precedere le scritture (no forced reflow): ${ops.join(', ')}`);

    // 2. Observer ristretti: nessun subtree: true su #workspace o document.head.
    for (const mo of mutationObservers) {
      for (const { target, opts } of mo.observed) {
        if (target === workspaceEl) {
          assert.notStrictEqual(opts.subtree, true, 'MutationObserver su #workspace non deve usare subtree: true');
        }
        if (target === headEl) {
          assert.notStrictEqual(opts.subtree, true, 'themeObserver su document.head non deve usare subtree: true');
          assert.notStrictEqual(opts.characterData, true, 'themeObserver su document.head non deve usare characterData: true');
        }
      }
    }

    // 3. Scroll su elemento non antenato (sidebar) viene ignorato; su antenato (#workspace) programma rAF.
    const scrollListener = (docListeners.get('scroll') || [])[0];
    assert.ok(scrollListener, 'deve registrare listener scroll');
    assert.strictEqual(scrollListener.opts?.passive, true, 'scroll listener deve essere passive');
    const rafPrimaScroll = rafCalls;
    scrollListener.fn({ target: sidebarEl });
    assert.strictEqual(rafCalls, rafPrimaScroll, 'scroll sulla sidebar non deve programmare allinea()');
    scrollListener.fn({ target: workspaceEl });
    assert.strictEqual(rafCalls, rafPrimaScroll + 1, 'scroll su un antenato dello slot deve programmare allinea()');
    flushRaf();

    // 4. Propagazione data-motion all'init e a caldo + irrilevanza mutazioni <head> estranee.
    frameEl.codedbPanel.ready = true;
    frameEl.codedbPanel.setView = () => {};
    frameEl.codedbPanel.onReady();
    assert.strictEqual(iframeDocEl.getAttribute('data-motion'), 'reduced', 'data-motion deve propagarsi all\'init dell\'iframe');
    assert.strictEqual(computedStyleCalls, 1);

    const themeObs = mutationObservers.find((mo) => mo.observed.some((o) => o.target === rootEl));
    assert.ok(themeObs, 'deve esistere il themeObserver su documentElement');

    // Mutazione estranea su <head> (es. caricamento script) non deve chiamare getComputedStyle.
    themeObs.trigger([{ type: 'childList', addedNodes: [{ id: 'script-three' }], removedNodes: [] }]);
    assert.strictEqual(computedStyleCalls, 1, 'mutazione estranea in <head> non deve ricalcolare getComputedStyle');

    // Cambio solo data-motion a caldo: aggiorna l'iframe SENZA ricalcolare getComputedStyle!
    rootEl.removeAttribute('data-motion');
    themeObs.trigger([{ type: 'attributes', attributeName: 'data-motion' }]);
    assert.strictEqual(iframeDocEl.getAttribute('data-motion'), null, 'rimozione data-motion deve propagarsi a caldo');
    assert.strictEqual(computedStyleCalls, 1, 'cambio del solo data-motion non deve ricalcolare getComputedStyle');

    rootEl.setAttribute('data-motion', 'reduced');
    themeObs.trigger([{ type: 'attributes', attributeName: 'data-motion' }]);
    assert.strictEqual(iframeDocEl.getAttribute('data-motion'), 'reduced', 'riattivazione data-motion deve propagarsi a caldo');
    assert.strictEqual(computedStyleCalls, 1);

    // Inserimento di <style id="codedb-tema-custom"> deve invece aggiornare il tema.
    customStyleEl = { id: 'codedb-tema-custom', textContent: ':root{--bg:#222;}' };
    themeObs.trigger([{ type: 'childList', addedNodes: [customStyleEl], removedNodes: [] }]);
    assert.strictEqual(computedStyleCalls, 2, 'aggiunta di #codedb-tema-custom deve aggiornare il tema dell\'iframe');

    // 5. dispose() annulla eventuale rAF pendente, disconnette gli observer e rimuove i listener.
    runtime.allinea();
    runtime.dispose();
    assert.ok(cancelRafCalls >= 1, 'dispose() deve annullare eventuale rAF pendente');
    assert.strictEqual((docListeners.get('scroll') || []).length, 0, 'dispose() deve rimuovere il listener scroll');
    assert.strictEqual((docListeners.get('codedb:tema') || []).length, 0, 'dispose() deve rimuovere il listener codedb:tema');
    assert.ok(mutationObservers.every((mo) => mo.disconnected), 'dispose() deve disconnettere tutti i MutationObserver');
    assert.ok(resizeObservers.every((ro) => ro.disconnected), 'dispose() deve disconnettere ResizeObserver');

    await tabsMod.closeTab(tab.id);
    } finally {
      impostaSocket(null);
    }
  });
}

/* ==========================================================================
 * #31 — Pulizia package.json e direttive 'use strict' morte in ESM
 * ========================================================================== */
async function testCleanupMetadataAndEsmStrict() {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  assert.match(pkg.description, /MongoDB/i);
  assert.match(pkg.description, /MySQL/i);
  assert.match(pkg.description, /PostgreSQL/i);
  assert.strictEqual(pkg.devDependencies.leaflet, undefined, 'leaflet vendorizzato non deve restare in devDependencies');

  for (const rel of ['public/js/colltabs.js', 'public/js/splitview.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.ok(!/^'use strict';\s*$/m.test(src), `${rel} non deve contenere 'use strict' morto dopo gli import`);
  }
}

async function main() {
  console.log('--- Test Unitari Audit Fase 2 (Lifecycle, Concorrenza & Best Practice) ---');
  await prova('#4  electron-main.js arresta il server incorporato su before-quit', testElectronStopOnQuit);
  await prova('#5  beginShutdown() interrompe reconnectSession() senza bloccare socket.drain()', testShutdownAbortsReconnect);
  await prova('#6  server/processo.js avvia sempre gracefulShutdown su uncaughtException', testProcessoUncaughtAlwaysShutdowns);
  await prova('#17 db/SshNativeTunnel.js gestisce EBUSY/EPERM e chiude senza unhandledRejection', testSshNativeTunnelCleanup);
  await prova('#18 liveEnv propagato a db/errors.js, server/errori.js, server/query.js e createServer', testLiveEnvErrorsAndQueryLimits);
  await prova('#19 server/eventi-backup.js conserva backups dopo Socket Recovery', testBackupCancelAfterSocketRecovery);
  await prova('#20 server/connessioni.js chiude e azzera sess.mongosh in reconnectSession()', testReconnectClosesMongosh);
  await prova('#21 public/js/graph3d.js allaChiusura(tabId) rispetta il tab proprietario', testGraph3dCloseOtherTab);
  await prova('#22 public/js/pane-runtime.js rAF, read-before-write, observer mirati e data-motion', testPaneRuntimeOptimizationAndMotion);
  await prova('#31 pulizia package.json e direttive ESM morte', testCleanupMetadataAndEsmStrict);
  console.log('\nTutti i test unitari Audit Lifecycle superati!');
}

module.exports = main();
if (require.main === module) {
  module.exports.catch((err) => {
    console.error('FAIL:', err);
    process.exitCode = 1;
  });
}
