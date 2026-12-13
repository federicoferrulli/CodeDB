'use strict';

/* ---------------------------------------------------------------------------
 * Test unitari di regressione sicurezza — Audit piattaforma CodeDB
 *
 * Copre in modo mirato tutti i finding risolti in Fase 2 (sicurezza & lexer):
 *  - #1  [Critico] Lexer SQL `[...]` su PG/MySQL (sqlText, sql-split,
 *        capabilities, sqlTables, mcp/guardie, backup assertSafeSchemaSql)
 *  - #2  [Alto]    Desync escape backslash MySQL (`'\''`, `"\""`) in sqlText,
 *        capabilities (`isFileIoSql`, `analyzeSql`), sqlTables, mcp/guardie
 *  - #3  [Alto]    Bypass scope SQL (`WHERE`/`ORDER BY`) su MySQL via `"\""` e
 *        `'\''` in auth/sqlClause.js
 *  - #12 [Medio]   Bypass controllo dotfiles su Windows nel middleware gzip
 *        statico di server/trasporto.js (`/%5c.hidden.json`)
 *  - #27 [Basso]   Hardening `Object.*` su OGGETTO_HOST / FUNZIONE_* in
 *        db/MongoScript.js
 *  - #28 [Basso]   Tokenizer db/MongoScript.js: `}` in stringhe/regex/template
 *        dentro `${...}` e regex non chiusa a EOF
 * ------------------------------------------------------------------------- */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { pathToFileURL } = require('url');

const { stripSqlNoise, splitStatements, splitStatementsDetailed } = require('../db/sqlText');
const { analyzeSql, isWriteSql, isFileIoSql } = require('../auth/capabilities');
const { tabelleCitate, assertTabelleNelloScope } = require('../auth/sqlTables');
const { assertScopedClauses } = require('../auth/sqlClause');
const { assertReadOnlySql, assertWriteSql, assertDdlSql } = require('../mcp/guardie');
const { assertSafeSchemaSql } = require('../backup/lib/restore-catena');
const { tokenize } = require('../db/MongoScript');
const { eseguiScript } = require('../db/MongoScriptRunner');
const trasportoModule = require('../server/trasporto');

let falliti = 0;

async function prova(nome, fn) {
  try {
    await fn();
    console.log(`  OK   ${nome}`);
  } catch (err) {
    falliti++;
    console.error(`  FAIL ${nome}\n       ${err && err.stack ? err.stack : err}`);
  }
}

function richiestaHttp(port, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: rawPath,
      method: 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  console.log('--- Test unitari regressioni sicurezza (Audit CodeDB) ---');

  const sqlSplitUrl = pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'sql-split.js')).href;
  const sqlSplitClient = await import(sqlSplitUrl);

  /* =========================================================================
   * #1 [Critico] — `[...]` non è un identificatore su PostgreSQL/MySQL
   * ========================================================================= */

  await prova('#1 sqlText + sql-split client: ARRAY[\']\'] non nasconde istruzioni accodate', () => {
    const q = "SELECT ARRAY[']']; DROP TABLE users;";
    const serverDefault = splitStatementsDetailed(q).map((s) => s.sql);
    const serverPg = splitStatementsDetailed(q, { dbms: 'postgresql' }).map((s) => s.sql);
    const clientPg = sqlSplitClient.splitStatements(q, { dbms: 'postgresql' }).map((s) => s.sql);

    assert.deepStrictEqual(serverDefault, ["SELECT ARRAY[']']", 'DROP TABLE users']);
    assert.deepStrictEqual(serverPg, ["SELECT ARRAY[']']", 'DROP TABLE users']);
    assert.deepStrictEqual(clientPg, serverPg);
    assert.strictEqual(sqlSplitClient.isScript(q, { dbms: 'postgresql' }), true);

    const norm = stripSqlNoise(q);
    assert.ok(/\bDROP\b/i.test(norm), `DROP deve restare visibile dopo stripSqlNoise: ${norm}`);
    assert.strictEqual(splitStatements(q).length, 2);
  });

  await prova('#1 capabilities + mcp/guardie: ARRAY[\']\'] bloccato su lettura, scrittura, DDL e file I/O', () => {
    const qDrop = "SELECT ARRAY[']']; DROP TABLE users;";
    const aDrop = analyzeSql(qDrop);
    assert.strictEqual(aDrop.multipleStatements, true);
    assert.strictEqual(aDrop.write, true);
    assert.ok(aDrop.capabilities.includes('ddl'));
    assert.strictEqual(isWriteSql(qDrop), true);

    const qFile = "SELECT ARRAY[']']; SELECT pg_read_file('/etc/passwd');";
    assert.strictEqual(isFileIoSql(qFile), true);
    assert.strictEqual(analyzeSql(qFile).fileIo, true);
    assert.strictEqual(analyzeSql(qFile).multipleStatements, true);

    assert.throws(() => assertReadOnlySql(qDrop), /un solo statement/i);
    assert.throws(() => assertReadOnlySql(qFile), /un solo statement|I\/O su file/i);
    assert.throws(
      () => assertWriteSql("INSERT INTO t VALUES (ARRAY[']']); DROP TABLE users; -- '"),
      /un solo statement/i,
    );
    assert.throws(
      () => assertDdlSql("CREATE TABLE t (a text[] DEFAULT ARRAY[']']); COPY (SELECT 1) TO PROGRAM 'id';"),
      /un solo statement|I\/O su file/i,
    );
  });

  await prova('#1 backup assertSafeSchemaSql: ARRAY[\']\'] non bypassa la validazione DDL su PostgreSQL', () => {
    const malevola = "CREATE TABLE t (a text[] DEFAULT ARRAY[']']); DROP TABLE users; -- '";
    assert.throws(
      () => assertSafeSchemaSql(malevola, 't', { dbType: 'postgresql' }),
      /non è una definizione di tabella valida|non ammessa/i,
    );
    const legittima = "CREATE TABLE t (a text[] DEFAULT ARRAY[']'])";
    assert.doesNotThrow(() => assertSafeSchemaSql(legittima, 't', { dbType: 'postgresql' }));
  });

  await prova('#1 sqlTables: ARRAY[\']\'] non occulta tabelle fuori scope', () => {
    const scope = { databases: ['shop'], collections: ['ordini'] };
    const q = "SELECT ARRAY[']'] FROM ordini UNION SELECT * FROM segreti -- '";
    const nomi = tabelleCitate(q).tabelle.map((t) => t.tabella);
    assert.ok(nomi.includes('segreti'), `segreti deve essere estratta, trovate: ${nomi}`);
    assert.throws(() => assertTabelleNelloScope(q, scope, 'shop'), /"segreti" è fuori dal tuo ambito/);
  });

  await prova('#1 classe desync dialetti in capabilities: #, $$, /* /* */, --x senza spazio', () => {
    const vettori = [
      'SELECT 1 # 2; DROP TABLE users;',
      'SELECT $$ ; DROP TABLE users',
      '/* /* */ DROP TABLE users */',
      'SELECT 1--1; DROP TABLE users',
    ];
    for (const q of vettori) {
      assert.strictEqual(isWriteSql(q), true, `doveva essere classificata scrittura: ${q}`);
      assert.throws(() => assertReadOnlySql(q), /MCP/i, `assertReadOnlySql doveva rifiutare: ${q}`);
    }
  });

  /* =========================================================================
   * #2 [Alto] — Desync escape backslash MySQL (`'\''`, `"\""`)
   * ========================================================================= */

  await prova('#2 capabilities + mcp/guardie: bypass MySQL con escape backslash su apici singoli e doppi', () => {
    const outfileSingle = "SELECT '\\'' INTO OUTFILE '/tmp/x' # '";
    const loadFileSingle = "SELECT '\\'', LOAD_FILE('/etc/passwd') # '";
    const outfileDouble = 'SELECT "\\"" INTO OUTFILE "/tmp/x" # "';
    const stackedDouble = 'SELECT "a\\""; DROP TABLE utenti; -- "';

    for (const q of [outfileSingle, loadFileSingle, outfileDouble]) {
      assert.strictEqual(isFileIoSql(q), true, `isFileIoSql deve rilevare: ${q}`);
      const a = analyzeSql(q);
      assert.strictEqual(a.fileIo, true, `analyzeSql.fileIo deve essere true: ${q}`);
      assert.strictEqual(a.write, true, `analyzeSql.write deve essere true: ${q}`);
      assert.throws(() => assertReadOnlySql(q), /I\/O su file|sola lettura/i);
    }

    assert.strictEqual(analyzeSql(stackedDouble).multipleStatements, true);
    assert.strictEqual(isWriteSql(stackedDouble), true);
    assert.throws(() => assertReadOnlySql(stackedDouble), /un solo statement/i);

    // UPDATE con WHERE nascosta dentro stringa MySQL via \' deve essere respinto fail-closed
    assert.throws(
      () => assertWriteSql("UPDATE t SET a = 'x\\' WHERE id = 1'"),
      /senza clausola WHERE/i,
    );
  });

  await prova('#2 sqlTables: tabelle dopo escape backslash MySQL (\'\\\' e "\\") rilevate nello scope', () => {
    const scope = { databases: ['shop'], collections: ['ordini'] };
    const q1 = "SELECT * FROM ordini WHERE x = '\\'' UNION SELECT * FROM segreti # '";
    const q2 = 'SELECT * FROM ordini WHERE x = "\\"" UNION SELECT * FROM segreti # "';

    for (const q of [q1, q2]) {
      const nomi = tabelleCitate(q).tabelle.map((t) => t.tabella);
      assert.ok(nomi.includes('segreti'), `segreti non rilevata in: ${q}`);
      assert.throws(() => assertTabelleNelloScope(q, scope, 'shop'), /"segreti" è fuori dal tuo ambito/);
    }
  });

  await prova('#2 non regressione su query legittime in capabilities e sqlTables', () => {
    const letture = [
      "SELECT * FROM note WHERE testo = 'a;b'",
      "SELECT * FROM ordini WHERE nome = 'O''Brien'",
      'SELECT a."update" FROM t a',
      'SELECT * FROM t -- commento con DELETE',
      'SELECT * FROM t /* commento con DROP TABLE */',
    ];
    for (const q of letture) {
      assert.strictEqual(isWriteSql(q), false, `falso positivo isWriteSql su: ${q}`);
      assert.strictEqual(isFileIoSql(q), false, `falso positivo isFileIoSql su: ${q}`);
      assert.doesNotThrow(() => assertReadOnlySql(q), `falso positivo assertReadOnlySql su: ${q}`);
    }
    const scope = { databases: ['shop'], collections: ['ordini'] };
    assert.doesNotThrow(() => assertTabelleNelloScope('SELECT * FROM "ordini" WHERE x = \'O\'\'Brien\'', scope, 'shop'));
  });

  /* =========================================================================
   * #3 [Alto] — Bypass scope SQL (`WHERE`/`ORDER BY`) in auth/sqlClause.js
   * ========================================================================= */

  await prova('#3 sqlClause: bloccati bypass con doppi apici e backslash su MySQL e senza dbms', () => {
    const malevole = [
      'a = "\\"" OR (SELECT 1 FROM secret LIMIT 1)=1 # "',
      'a = "\\" OR (SELECT 1 FROM secret LIMIT 1)=1 # "',
      'a = "\\\\" OR (SELECT 1 FROM secret LIMIT 1)=1 # "',
      "a = '\\'' OR (SELECT 1 FROM secret LIMIT 1)=1 # '",
      "a = 'x\\' OR (SELECT 1 FROM secret LIMIT 1)=1 -- '",
    ];
    for (const filter of malevole) {
      assert.throws(
        () => assertScopedClauses({ filter }, { dbms: 'mysql' }),
        /non consentito/i,
        `MySQL filter doveva essere respinto: ${filter}`,
      );
      assert.throws(
        () => assertScopedClauses({ filter }),
        /non consentito/i,
        `filter senza dbms doveva essere respinto: ${filter}`,
      );
    }

    assert.throws(
      () => assertScopedClauses({ sort: 'a, (CASE WHEN "\\"" = "" THEN (SELECT 1 FROM secret) END) # "' }, { dbms: 'mysql' }),
      /non consentito/i,
      'sort MySQL con escape doppio apice deve essere respinto',
    );
  });

  await prova('#3 sqlClause: clausole legittime continuano a passare su MySQL e PostgreSQL', () => {
    assert.doesNotThrow(() => assertScopedClauses({ filter: 'a = "ciao" AND nome = \'O\'\'Brien\'' }, { dbms: 'mysql' }));
    assert.doesNotThrow(() => assertScopedClauses({ filter: "`col` = 'valore' AND stato = 'ok'" }, { dbms: 'mysql' }));
    assert.doesNotThrow(() => assertScopedClauses({ filter: '"col\\name" = \'O\'\'Brien\' AND note = E\'x\\\'\'' }, { dbms: 'postgresql' }));
  });

  /* =========================================================================
   * #12 [Medio] — Bypass controllo dotfiles Windows nel middleware gzip
   * ========================================================================= */

  await prova('#12 server/trasporto.js: dotfiles con backslash (%5c) rifiutati dal middleware gzip', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codedb-sec-dotfiles-'));
    const pubDir = path.join(tmpRoot, 'public');
    const subDir = path.join(pubDir, 'sub');
    fs.mkdirSync(subDir, { recursive: true });

    const payload = JSON.stringify({ segreto: 'x'.repeat(2048) });
    fs.writeFileSync(path.join(pubDir, '.hidden.json'), payload, 'utf8');
    fs.writeFileSync(path.join(subDir, '.secret.js'), `const k = "${'s'.repeat(2048)}";`, 'utf8');
    fs.writeFileSync(path.join(pubDir, 'ok.json'), payload, 'utf8');

    const t = trasportoModule.createModule({
      config: {
        rootDir: tmpRoot,
        env: { PORT: 0, HOST: '127.0.0.1' },
        liveEnv: { PORT: 0, HOST: '127.0.0.1' },
        rbacOn: () => false,
      },
    });

    await new Promise((resolve, reject) => {
      t.server.once('error', reject);
      t.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = t.server.address();

    try {
      for (const badPath of ['/%5c.hidden.json', '/sub/%5c.secret.js', '/.hidden.json', '/%5csub%5c.secret.js']) {
        const res = await richiestaHttp(port, badPath, { 'Accept-Encoding': 'gzip' });
        assert.notStrictEqual(res.status, 200, `dotfile non deve essere servito (${badPath})`);
        assert.notStrictEqual(res.headers['content-encoding'], 'gzip', `dotfile non deve essere compresso (${badPath})`);
      }

      const okRes = await richiestaHttp(port, '/ok.json', { 'Accept-Encoding': 'gzip' });
      assert.strictEqual(okRes.status, 200);
      assert.strictEqual(okRes.headers['content-encoding'], 'gzip');
      assert.strictEqual(zlib.gunzipSync(okRes.body).toString('utf8'), payload);
    } finally {
      await new Promise((resolve) => t.io.close(() => t.server.close(() => resolve())));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  /* =========================================================================
   * #27 [Basso] — Hardening Object.* su oggetti host e funzioni in MongoScript
   * ========================================================================= */

  await prova('#27 MongoScript: Object.keys/values/entries/assign/hasOwn non espongono membri interni host/funzioni', async () => {
    const hostFinto = {
      async listCollections() { return []; },
    };
    const r = await eseguiScript(`
      const f = (x) => x + 1;
      const dati = { a: 1, b: 2 };
      const assegnato = Object.assign({}, Math, db, print, f, dati);
      printjson({
        kMath: Object.keys(Math),
        vMath: Object.values(Math),
        eMath: Object.entries(Math),
        kDb: Object.keys(db),
        vDb: Object.values(db),
        kPrint: Object.keys(print),
        vPrint: Object.values(print),
        kFn: Object.keys(f),
        vFn: Object.values(f),
        hasGet: Object.hasOwn(Math, '__get'),
        hasNome: Object.hasOwn(db, '__nome'),
        hasInvoca: Object.hasOwn(print, 'invoca'),
        hasDatiA: Object.hasOwn(dati, 'a'),
        assegnato,
      });
    `, hostFinto, { db: 'test' });

    const out = JSON.parse(r.output[0]);
    assert.deepStrictEqual(out.kMath, []);
    assert.deepStrictEqual(out.vMath, []);
    assert.deepStrictEqual(out.eMath, []);
    assert.deepStrictEqual(out.kDb, []);
    assert.deepStrictEqual(out.vDb, []);
    assert.deepStrictEqual(out.kPrint, []);
    assert.deepStrictEqual(out.vPrint, []);
    assert.deepStrictEqual(out.kFn, []);
    assert.deepStrictEqual(out.vFn, []);
    assert.strictEqual(out.hasGet, false);
    assert.strictEqual(out.hasNome, false);
    assert.strictEqual(out.hasInvoca, false);
    assert.strictEqual(out.hasDatiA, true);
    assert.deepStrictEqual(out.assegnato, { a: 1, b: 2 });
  });

  /* =========================================================================
   * #28 [Basso] — Tokenizer MongoScript: `${...}` con `}` in stringhe/regex
   *               e regex non chiusa a EOF
   * ========================================================================= */

  await prova('#28 MongoScript: interpolazioni `${...}` rispettano stringhe, commenti, regex e template annidati', async () => {
    const r = await eseguiScript(`
      const x = '';
      printjson([
        \`\${x || "}"}\`,
        \`\${x || '}'}\`,
        \`\${({ a: "}" }).a}\`,
        \`\${\`annidato \${"}"} ok\`}\`,
        \`\${/}/.test("}")}\`,
        \`\${/* } */ "ok"}\`,
      ]);
    `, {}, { db: 'test' });

    assert.deepStrictEqual(JSON.parse(r.output[0]), [
      '}', '}', '}', 'annidato } ok', 'true', 'ok',
    ]);
    assert.throws(() => tokenize('`${x'), /Interpolazione template non chiusa/);
  });

  await prova('#28 MongoScript: regex non chiusa a EOF lancia errore esplicito', () => {
    assert.throws(() => tokenize('/abc'), /Regex non chiusa/);
    assert.throws(() => tokenize('const r = /abc\\'), /Regex non chiusa/);
    assert.throws(() => tokenize('/[a-z'), /Regex non chiusa/);
    const ok = tokenize('const r = /a\\/b/gi');
    assert.ok(ok.some((t) => t.t === 'regex' && t.v.pattern === 'a\\/b' && t.v.flags === 'gi'));
  });

  await prova('MySQL 8.4 SHOW CREATE TABLE: svolge solo metadati standard, preserva letterali e blocca /*! arbitrari', () => {
    const { normalizzaCommentiShowCreateMySql } = require('../db/mysql-ddl');
    const { validaDdlCollezione } = require('../db/artefatti');

    const ddl84 = `CREATE TABLE \`tutti\` (
  \`id\` int NOT NULL,
  \`g\` point /*!80003 SRID 4326 */ DEFAULT NULL,
  \`inv\` int DEFAULT NULL /*!80023 INVISIBLE */,
  \`cf\` int /*!50606 STORAGE MEMORY */ /*!50606 COLUMN_FORMAT FIXED */ DEFAULT NULL,
  \`lit\` varchar(80) DEFAULT '/*!80003 SRID 4326 */' COMMENT '/*!50100 nota */',
  \`select\` int DEFAULT 1,
  PRIMARY KEY (\`id\`),
  KEY \`idx_inv\` (\`inv\`) /*!80000 INVISIBLE */,
  FULLTEXT KEY \`ft\` (\`lit\`) /*!50100 WITH PARSER \`ngram\` */,
  CONSTRAINT \`t_chk_1\` CHECK ((\`id\` > 0)) /*!80016 NOT ENFORCED */,
  /*!80016 CONSTRAINT \`t_chk_2\` CHECK ((\`select\` > -1) AND (\`lit\` <> '-- ok # stringa')) ENFORCED */
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
/*!50100 PARTITION BY RANGE (\`id\`)
SUBPARTITION BY HASH (\`id\`)
SUBPARTITIONS 2
(PARTITION p0 VALUES LESS THAN (10) COMMENT = 'fascia 0'
 (SUBPARTITION s0 ENGINE = InnoDB,
  SUBPARTITION s1 ENGINE = InnoDB),
 PARTITION p1 VALUES LESS THAN MAXVALUE
 (SUBPARTITION s2 ENGINE = InnoDB,
  SUBPARTITION s3 ENGINE = InnoDB)) */`;

    const norm = normalizzaCommentiShowCreateMySql(ddl84);
    assert.ok(norm.includes('`g` point SRID 4326 DEFAULT NULL'), norm);
    assert.ok(norm.includes('`inv` int DEFAULT NULL INVISIBLE'), norm);
    assert.ok(norm.includes('`cf` int STORAGE MEMORY COLUMN_FORMAT FIXED DEFAULT NULL'), norm);
    assert.ok(norm.includes("DEFAULT '/*!80003 SRID 4326 */' COMMENT '/*!50100 nota */'"), 'i letterali stringa non vanno mai alterati');
    assert.ok(norm.includes('WITH PARSER `ngram`'), norm);
    assert.ok(norm.includes('NOT ENFORCED'), norm);
    assert.ok(norm.includes("CONSTRAINT `t_chk_2` CHECK ((`select` > -1) AND (`lit` <> '-- ok # stringa')) ENFORCED"), norm);
    assert.ok(norm.includes('PARTITION BY RANGE (`id`)'), norm);
    assert.doesNotThrow(() => validaDdlCollezione(norm, { dbType: 'mysql', database: 'shop', collection: 'tutti' }));

    // Altre forme legittime di PARTITION BY (KEY vuoto, KEY ALGORITHM, LIST COLUMNS)
    for (const valida of [
      'CREATE TABLE `tutti` (`id` int PRIMARY KEY) /*!50100 PARTITION BY KEY () PARTITIONS 4 */',
      'CREATE TABLE `tutti` (`id` int PRIMARY KEY) /*!50100 PARTITION BY KEY ALGORITHM = 2 (`id`) PARTITIONS 4 */',
      "CREATE TABLE `tutti` (`r` varchar(10)) /*!50100 PARTITION BY LIST COLUMNS (`r`) (PARTITION p_n VALUES IN ('MI','TO') ENGINE = InnoDB) */",
    ]) {
      const dopo = normalizzaCommentiShowCreateMySql(valida);
      assert.ok(!dopo.includes('/*!'), `clausola standard doveva essere svolta: ${valida}`);
      assert.doesNotThrow(() => validaDdlCollezione(dopo, { dbType: 'mysql', database: 'shop', collection: 'tutti' }));
    }

    // Commenti eseguibili ostili o arbitrari NON devono MAI essere svolti e devono restare rifiutati in artefatti.js.
    for (const ostile of [
      'CREATE TABLE `tutti` (`id` int) /*!50000 DROP TABLE users */',
      'CREATE TABLE `tutti` (`id` int) /*!80003 SRID 4326; DROP TABLE users */',
      "CREATE TABLE `tutti` (`id` int) /*!50000 INTO OUTFILE '/tmp/pwn' */",
      "CREATE TABLE `tutti` (`id` int) /*M!100301 SELECT LOAD_FILE('/etc/passwd') */",
      'CREATE TABLE `tutti` (`id` int /*! SRID 4326 */)',
      'CREATE TABLE `tutti` (`id` int) /*!50100 PARTITION BY RANGE (`id`) (PARTITION p0 VALUES LESS THAN (10)); DROP TABLE x */',
      // Bypass 1: commenti di linea `#` e `--` dentro commento versionato (sia in coda sia dentro espressione)
      'CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (id > 0) -- (1) */)',
      'CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (id > 0)--commento */)',
      'CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (id > 0 # x) */)',
      'CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (id > 0 -- x) */)',
      'CREATE TABLE `tutti` (`id` int) /*!50100 PARTITION BY HASH (id) # x */',
      'CREATE TABLE `tutti` (`id` int) /*!50100 PARTITION BY HASH (id) -- x */',
      // Bypass 2: greedy CHECK (...) con coda oltre la `)` bilanciata
      'CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (1=1) DROP TABLE users (1) */)',
      'CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (1=1) EXTRA (1) */)',
      'CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (1=1) ENFORCED EXTRA */)',
      'CREATE TABLE `tutti` (`id` int, /*!80016 CONSTRAINT `c` CHECK (id > 0) (1) */)',
      // Bypass 3: clausole DML/DDL/directory arbitrarie in PARTITION BY e CHECK
      'CREATE TABLE `tutti` (`id` int) /*!50100 PARTITION BY HASH (id) DROP TABLE users */',
      "CREATE TABLE `tutti` (`id` int) /*!50100 PARTITION BY HASH (id) DATA DIRECTORY = '/tmp' */",
      "CREATE TABLE `tutti` (`id` int) /*!50100 PARTITION BY RANGE (id) (PARTITION p0 VALUES LESS THAN (10) DATA DIRECTORY = '/tmp' ENGINE = InnoDB) */",
      "CREATE TABLE `tutti` (`id` int) /*!50100 PARTITION BY RANGE (id) (PARTITION p0 VALUES LESS THAN (10) INDEX DIRECTORY = '/tmp') */",
      'CREATE TABLE `tutti` (`id` int) /*!50100 PARTITION BY RANGE (id) (PARTITION p0 VALUES LESS THAN (10) ENGINE = InnoDB) ALTER TABLE users ADD x int */',
      'CREATE TABLE `tutti` (`id` int) /*!50100 PARTITION BY HASH (id) GRANT ALL ON *.* TO x */',
      'CREATE TABLE `tutti` (`id` int) /*!50100 PARTITION BY HASH (id) REVOKE ALL ON *.* FROM x */',
      'CREATE TABLE `tutti` (`id` int) /*!50100 PARTITION BY HASH (id) CALL pwn() */',
      'CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (id IN (SELECT id FROM users)) */)',
      'CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (1=1 UNION SELECT 1) */)',
      'CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (DELETE(id) > 0) */)',
      "CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (INSERT(id, 1, 1, 'a') = 'a') */)",
      'CREATE TABLE `tutti` (`id` int, /*!80016 CHECK (UPDATE(id) > 0) */)',
    ]) {
      const dopo = normalizzaCommentiShowCreateMySql(ostile);
      assert.strictEqual(dopo, ostile, `commento ostile non deve essere svolto: ${ostile}`);
      assert.throws(
        () => validaDdlCollezione(dopo, { dbType: 'mysql', database: 'shop', collection: 'tutti' }),
        /commenti SQL eseguibili/i,
        `artefatti.js deve rifiutare: ${ostile}`,
      );
    }
  });

  await prova('SSH strict host key: liveEnv, process.env dinamico e isolamento esplicito di istanza', async () => {
    const { configurazione } = require('../server/configurazione');
    const connessioniMod = require('../server/connessioni');
    const errori = require('../server/errori').createModule({});
    const prev = process.env.CODEDB_SSH_STRICT_HOST_KEY;
    delete process.env.CODEDB_SSH_STRICT_HOST_KEY;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codedb-ssh-strict-'));
    try {
      const seen = [];
      const mkConn = (envOpt) => {
        const cfg = configurazione({ rootDir: tmpDir, env: {
          CODEDB_CONNECTIONS_FILE: path.join(tmpDir, 'connections.ini'),
          ...envOpt,
        } });
        const mod = connessioniMod.createModule({
          vault: {
            preserveConnSecrets: (c) => c,
            connDbType: () => 'mongodb',
            sshEnabled: () => true,
          },
          dependencies: {
            openSshTunnel: async (_ssh, _target, opts) => {
              seen.push(opts.strictHostKey);
              throw new Error('stop-probe');
            },
            DbFactory: { defaultPort: () => 27017, getStrategy: () => ({ type: 'mongodb' }) },
          },
          errori,
          config: cfg,
        });
        return { cfg, mod };
      };

      const sampleCfg = { dbType: 'mongodb', host: '127.0.0.1', port: '27017', sshHost: 'bastion', sshUser: 'u', sshPassword: 'p' };
      const { cfg: dynCfg, mod: dynMod } = mkConn({});
      // 1. Default senza env esplicito -> undefined (SshTunnel legge process.env live)
      await assert.rejects(() => dynMod.establishConnection(sampleCfg), /stop-probe/);
      assert.strictEqual(seen.at(-1), undefined);

      // 2. Attivato a caldo via liveEnv (impostazioni UI) -> strictHostKey: true
      dynCfg.liveEnv.CODEDB_SSH_STRICT_HOST_KEY = 'on';
      await assert.rejects(() => dynMod.establishConnection(sampleCfg), /stop-probe/);
      assert.strictEqual(seen.at(-1), true);

      // 3. Disattivato in liveEnv + attivato su process.env -> undefined (SshTunnel applica strict=true)
      dynCfg.liveEnv.CODEDB_SSH_STRICT_HOST_KEY = 'off';
      process.env.CODEDB_SSH_STRICT_HOST_KEY = 'on';
      await assert.rejects(() => dynMod.establishConnection(sampleCfg), /stop-probe/);
      assert.strictEqual(seen.at(-1), undefined);

      // 4. Disattivazione esplicita nell'env dell'istanza -> strictHostKey: false
      const { mod: isoMod } = mkConn({ CODEDB_SSH_STRICT_HOST_KEY: 'off' });
      await assert.rejects(() => isoMod.establishConnection(sampleCfg), /stop-probe/);
      assert.strictEqual(seen.at(-1), false);
    } finally {
      if (prev === undefined) delete process.env.CODEDB_SSH_STRICT_HOST_KEY;
      else process.env.CODEDB_SSH_STRICT_HOST_KEY = prev;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await prova('Query Engine MongoDB: engine="mongodb" non scala mai a mongosh anche per ROOT_PRINCIPAL', async () => {
    const { ROOT_PRINCIPAL } = require('../auth/principal');
    const queryMod = require('../server/query').createModule({
      config: { env: {}, liveEnv: {} },
      connessioni: { executeWithReconnect: (_s, fn) => fn(_s.strategy) },
      dependencies: { DbFactory: { isSqlType: () => false } },
    });
    const session = {
      principal: ROOT_PRINCIPAL,
      strategy: { type: 'mongodb', uri: 'mongodb://127.0.0.1:27017' },
    };
    const { payloadEsecuzione } = require('../db/payloadEsecuzione');
    for (const code of ['print(require("fs"))', 'print(process.env)']) {
      await assert.rejects(
        () => queryMod.executeQueryCode(session, payloadEsecuzione({ db: 'test', engine: 'mongodb', code })),
        /Nome non definito/i,
        `engine="mongodb" deve bloccare in sandbox: ${code}`,
      );
    }
  });

  if (falliti) {
    console.error(`\n${falliti} test falliti.`);
    process.exitCode = 1;
    return;
  }
  console.log('\nTutti i test di regressione sicurezza superati!');
}

module.exports = main();
if (require.main === module) {
  module.exports.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
