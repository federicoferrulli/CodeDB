'use strict';

/* ---------------------------------------------------------------------------
 * Test unitari di regressione per i fix funzionali dell'audit (#7, #8, #13,
 * #14, #15, #16, #29, #30).
 *
 * Copre senza database live:
 *  - #7  db/importSql.js: scansione bilanciata quote-aware su CREATE TABLE
 *        (PARTITION BY, WITH, COMMENT con parentesi), colonne quotate con `)`,
 *        PRIMARY KEY, INSERT, COPY, ALTER TABLE ADD CONSTRAINT e modificaColonna.
 *  - #8  db/PostgreSqlStrategy.js: docUpdate con identificatori contenenti `$1`
 *        (sia con PK sia con fallback ctid senza PK).
 *  - #13 db/VirtualJoinEngine.js: $numberDecimal, $date ISO/$numberLong, join
 *        cross-tipo ObjectId(A)→Stringa(B) con fallback mirato, commento `--`
 *        finale in sourceB.query.
 *  - #14 db/MongoDbStrategy.js: promozione consapevole dello schema per `_id`
 *        stringa 24-hex vs ObjectId su find/count/explain/deleteMany/updateMany.
 *  - #15 db/MongoShell.js: Date(y, m, d, ...) multi-argomento, date invalide
 *        senza RangeError e validazione NumberLong/Int/Decimal/Double.
 *  - #16 db/filtro.js: ILIKE su PostgreSQL ed ESCAPE '=' su entrambi i motori.
 *  - #29 public/js/insert.js: null distinto da json e sync inert/dataset.mode.
 *  - #30 db/MySqlStrategy.js: scarto `_id` virtuale in docUpdate e insertedId
 *        reale/null in docInsert senza AUTO_INCREMENT.
 * ------------------------------------------------------------------------- */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parse: parseJs } = require('@babel/parser');
const { ObjectId } = require('bson');

const { creaLettoreSql } = require('../db/importSql');
const PostgreSqlStrategy = require('../db/PostgreSqlStrategy');
const MySqlStrategy = require('../db/MySqlStrategy');
const MongoDbStrategy = require('../db/MongoDbStrategy');
const VirtualJoinEngine = require('../db/VirtualJoinEngine');
const MongoShell = require('../db/MongoShell');
const { normalizzaFiltro, rendiSql } = require('../db/filtro');
const DbFactory = require('../db/DbFactory');

let falliti = 0;
async function prova(nome, fn) {
  try {
    await fn();
    console.log(`  OK   ${nome}`);
  } catch (err) {
    falliti++;
    console.error(`  FAIL ${nome}\n       ${err.stack || err.message}`);
  }
}

function leggiDump(sql, dbType) {
  const lettore = creaLettoreSql({ dbType });
  lettore.scrivi(sql + '\n');
  return lettore.fine();
}

async function main() {
  console.log('--- Test Audit Funzionalità (#7, #8, #13, #14, #15, #16, #29, #30) ---');

  /* ==================== #7 db/importSql.js ==================== */

  await prova('#7 importSql: PostgreSQL CREATE TABLE con PARTITION BY, WITH, ALTER COLUMN e ADD CONSTRAINT', () => {
    const art = leggiDump(`
      CREATE TABLE orders (
        id BIGINT NOT NULL,
        created_at DATE NOT NULL
      ) PARTITION BY RANGE (created_at);
      ALTER TABLE ONLY orders ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY;
      ALTER TABLE ONLY orders ADD CONSTRAINT orders_pkey PRIMARY KEY (id, created_at);
      INSERT INTO orders (id, created_at) VALUES (1, '2026-01-15');
    `, 'postgresql');
    assert.strictEqual(art.collections.length, 1);
    const t = art.collections[0];
    assert.strictEqual(t.name, 'orders');
    assert.deepStrictEqual(t.identity, { kind: 'primary-key', columns: ['id', 'created_at'] });
    assert.deepStrictEqual(t.docs, [{ id: '1', created_at: '2026-01-15' }]);
    assert.ok(
      t.ddl.indexOf('CONSTRAINT orders_pkey') < t.ddl.indexOf('PARTITION BY RANGE'),
      'ADD CONSTRAINT deve essere inserito dentro le colonne, prima di PARTITION BY'
    );
    assert.ok(t.ddl.includes('GENERATED ALWAYS AS IDENTITY'));

    const artWith = leggiDump(`
      CREATE TABLE voci (id INT PRIMARY KEY, testo TEXT) WITH (fillfactor = 70);
      INSERT INTO voci VALUES (1, 'ok');
    `, 'postgresql');
    assert.deepStrictEqual(artWith.collections[0].docs, [{ id: '1', testo: 'ok' }]);
  });

  await prova('#7 importSql: MySQL CREATE TABLE con COMMENT contenente parentesi e nomi quotati con )', () => {
    const artMy = leggiDump(`
      CREATE TABLE \`t (v1)\` (
        \`val (eur)\` INT NOT NULL,
        id INT NOT NULL,
        CONSTRAINT \`pk (1)\` PRIMARY KEY (\`val (eur)\`, id)
      ) ENGINE=InnoDB COMMENT='tabella (v1)';
      INSERT INTO \`t (v1)\` (\`val (eur)\`, id) VALUES (100, 1);
    `, 'mysql');
    const tMy = artMy.collections[0];
    assert.strictEqual(tMy.name, 't (v1)');
    assert.deepStrictEqual(tMy.identity, { kind: 'primary-key', columns: ['val (eur)', 'id'] });
    assert.deepStrictEqual(tMy.docs, [{ 'val (eur)': '100', id: '1' }]);

    const artPg = leggiDump(
      'CREATE TABLE "t (v2)" ("val (eur)" INT, id INT, CONSTRAINT "pk (2)" PRIMARY KEY ("val (eur)", id));\n'
      + 'COPY "t (v2)" ("val (eur)", id) FROM stdin;\n'
      + '250\t2\n'
      + '\\.\n',
      'postgresql'
    );
    const tPg = artPg.collections[0];
    assert.strictEqual(tPg.name, 't (v2)');
    assert.deepStrictEqual(tPg.identity, { kind: 'primary-key', columns: ['val (eur)', 'id'] });
    assert.deepStrictEqual(tPg.docs, [{ 'val (eur)': '250', id: '2' }]);
  });

  await prova('#7 importSql: parentesi davvero non bilanciate continuano a fallire', () => {
    assert.throws(() => leggiDump('CREATE TABLE rotta (id INT;', 'postgresql'), /incomplet|bilanciat/i);
  });

  /* ==================== #8 db/PostgreSqlStrategy.js ==================== */

  await prova('#8 PostgreSqlStrategy.docUpdate preserva identificatori con $<cifra> (PK e fallback ctid)', async () => {
    // 1. Tabella con PK contenente `$1` e colonna aggiornata contenente `$2`
    const pgPk = new PostgreSqlStrategy();
    const callsPk = [];
    pgPk.primaryKey = async () => ['price$1'];
    pgPk.tableColumnsInfo = async () => ({
      columns: [{ name: 'price$1', type: 'integer' }, { name: 'val$2', type: 'text' }],
      geo: new Map(),
      geoNativo: new Map(),
    });
    pgPk.pool = {
      query: async (sql, params) => {
        callsPk.push({ sql, params });
        return { rowCount: 1 };
      },
    };
    const resPk = await pgPk.docUpdate('schema$1', 'tab$1', {
      id: JSON.stringify({ 'price$1': 42 }),
      set: { 'val$2': 'nuovo' },
    });
    assert.strictEqual(resPk.modified, 1);
    assert.strictEqual(
      callsPk[0].sql,
      'UPDATE "schema$1"."tab$1" SET "val$2" = $1 WHERE "price$1" = $2'
    );
    assert.deepStrictEqual(callsPk[0].params, ['nuovo', 42]);

    // 2. Tabella SENZA PK (fallback ctid) con `$1` in schema, tabella e colonne + valore null
    const pgNoPk = new PostgreSqlStrategy();
    const callsNoPk = [];
    pgNoPk.primaryKey = async () => [];
    pgNoPk.tableColumnsInfo = async () => ({
      columns: [
        { name: 'col$1', type: 'text' },
        { name: 'note$2', type: 'text' },
        { name: 'vuoto$3', type: 'text' },
      ],
      geo: new Map(),
      geoNativo: new Map(),
    });
    pgNoPk.pool = {
      query: async (sql, params) => {
        callsNoPk.push({ sql, params });
        return { rowCount: 1 };
      },
    };
    await pgNoPk.docUpdate('schema$1', 'tab$1', {
      id: JSON.stringify({ 'col$1': 'chiave', 'vuoto$3': null, 'note$2': 'vecchio' }),
      set: { 'note$2': 'aggiornato' },
      unset: ['vuoto$3'],
    });
    assert.strictEqual(
      callsNoPk[0].sql,
      'UPDATE "schema$1"."tab$1" SET "note$2" = $1, "vuoto$3" = NULL '
      + 'WHERE (tableoid, ctid) = (SELECT tableoid, ctid FROM "schema$1"."tab$1" '
      + 'WHERE "col$1" = $2 AND "vuoto$3" IS NULL AND "note$2" = $3 LIMIT 1)'
    );
    assert.deepStrictEqual(callsNoPk[0].params, ['aggiornato', 'chiave', 'vecchio']);
  });

  /* ==================== #13 db/VirtualJoinEngine.js ==================== */

  await prova('#13 VirtualJoinEngine: normalizza $numberDecimal e uniforma $date ISO vs $numberLong', async () => {
    let sqlB = '';
    let paramsB = null;
    const stratDecA = {
      type: 'postgresql',
      async collectionAggregate() {
        return { docs: [{ id: 1, importo: { $numberDecimal: '123.45' } }] };
      },
    };
    const stratDecB = {
      type: 'postgresql',
      async collectionAggregate(_db, _tbl, payload) {
        sqlB = payload.pipeline;
        paramsB = payload.params;
        return { docs: [{ cifra: '123.45', fascia: 'A' }] };
      },
    };
    const resDec = await VirtualJoinEngine.execute({
      virtualJoin: {
        sourceA: { dbType: 'postgresql', db: 'public', table: 'fatture' },
        sourceB: { dbType: 'postgresql', db: 'public', table: 'fasce' },
        on: { leftKey: 'importo', rightKey: 'cifra' },
      },
    }, stratDecA, stratDecB);
    assert.deepStrictEqual(paramsB, ['123.45']);
    assert.ok(sqlB.includes('IN ($1)'));
    assert.strictEqual(resDec[0].joined_data.fascia, 'A');

    // Date ISO senza millisecondi ↔ Date $numberLong
    const stratDateA = {
      type: 'mongodb',
      async collectionAggregate() {
        return { docs: [{ id: 1, ts: { $date: '2024-01-01T00:00:00Z' } }] };
      },
    };
    const stratDateB = {
      type: 'mongodb',
      async collectionAggregate() {
        return { docs: [{ when: { $date: { $numberLong: '1704067200000' } }, label: 'capodanno' }] };
      },
    };
    const resDate = await VirtualJoinEngine.execute({
      virtualJoin: {
        sourceA: { dbType: 'mongodb', db: 'd', collection: 'a' },
        sourceB: { dbType: 'mongodb', db: 'd', collection: 'b' },
        on: { leftKey: 'ts', rightKey: 'when' },
      },
    }, stratDateA, stratDateB);
    assert.strictEqual(resDate[0].joined_data.label, 'capodanno');
  });

  await prova('#13 VirtualJoinEngine: join cross-tipo ObjectId(A)→Stringa(B) con fallback mirato e commento --', async () => {
    const oid1 = '507f1f77bcf86cd799439011';
    const oid2 = '507f1f77bcf86cd799439022';
    const chiamateB = [];
    const stratA = {
      type: 'mongodb',
      async collectionAggregate() {
        return {
          docs: [
            { n: 1, ref: { $oid: oid1 } },
            { n: 2, ref: { $oid: oid2 } },
          ],
        };
      },
    };
    // B memorizza oid1 come ObjectId e oid2 come stringa 24-hex
    const docsB = [
      { uid: { $oid: oid1 }, nome: 'Mario' },
      { uid: oid2, nome: 'Lucia' },
    ];
    const stratB = {
      type: 'mongodb',
      async collectionAggregate(_db, _coll, payload) {
        const pl = JSON.parse(payload.pipeline);
        const inList = pl[0].$match.uid.$in;
        chiamateB.push(inList);
        return {
          docs: docsB.filter((d) => inList.some((k) => {
            if (typeof k === 'string') return d.uid === k;
            return d.uid && typeof d.uid === 'object' && d.uid.$oid === k.$oid;
          })),
        };
      },
    };
    const res = await VirtualJoinEngine.execute({
      virtualJoin: {
        sourceA: { dbType: 'mongodb', db: 'd', collection: 'ordini' },
        sourceB: { dbType: 'mongodb', db: 'd', collection: 'utenti' },
        on: { leftKey: 'ref', rightKey: 'uid' },
      },
    }, stratA, stratB);
    assert.strictEqual(chiamateB.length, 2, 'deve eseguire il fallback mirato per la sola chiave $oid mancante');
    assert.deepStrictEqual(chiamateB[0], [{ $oid: oid1 }, { $oid: oid2 }]);
    assert.deepStrictEqual(chiamateB[1], [oid2], 'il secondo lookup deve chiedere solo lo $oid rimasto scoperto');
    assert.strictEqual(res[0].joined_data.nome, 'Mario');
    assert.strictEqual(res[1].joined_data.nome, 'Lucia');

    // Verifica newline prima di `)` quando sourceB.query termina con `-- commento`
    let capturedSql = '';
    await VirtualJoinEngine.execute({
      virtualJoin: {
        sourceA: { dbType: 'postgresql', db: 'public', table: 'a' },
        sourceB: {
          dbType: 'postgresql',
          db: 'public',
          query: 'SELECT id, nome FROM utenti -- commento finale',
        },
        on: { leftKey: 'uid', rightKey: 'id' },
      },
    }, {
      type: 'postgresql',
      async collectionAggregate() { return { docs: [{ uid: 7 }] }; },
    }, {
      type: 'postgresql',
      async collectionAggregate(_db, _t, payload) { capturedSql = payload.pipeline; return { docs: [] }; },
    });
    assert.ok(
      capturedSql.includes('-- commento finale\n) AS codedb_join'),
      `manca newline prima di ') AS codedb_join': ${capturedSql}`
    );
  });

  /* ==================== #14 db/MongoDbStrategy.js ==================== */

  await prova('#14 MongoDbStrategy: non promuove _id stringa 24-hex su collezioni con _id stringa, promuove se ObjectId', async () => {
    const hexId = '507f1f77bcf86cd799439011';

    function creaStrategiaMock(probeHits) {
      const m = new MongoDbStrategy({ env: { CODEDB_QUERY_TIMEOUT_MS: '0' } });
      const filtri = { find: [], count: [], deleteMany: [], updateMany: [] };
      const collection = {
        dbName: 'app',
        collectionName: 'items',
        aggregate: () => ({ toArray: async () => probeHits }),
        find: (f) => {
          filtri.find.push(f);
          return {
            sort() { return this; },
            skip() { return this; },
            limit() { return this; },
            async *[Symbol.asyncIterator]() {},
          };
        },
        countDocuments: async (f) => { filtri.count.push(f); return 0; },
        estimatedDocumentCount: async () => 0,
        deleteMany: async (f) => { filtri.deleteMany.push(f); return { deletedCount: 0 }; },
        updateMany: async (f) => { filtri.updateMany.push(f); return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 }; },
      };
      m.client = { db: () => ({ collection: () => collection, listCollections: () => ({ toArray: async () => [] }) }) };
      return { m, filtri };
    }

    // 1. Collezione con _id STRINGA (probe non trova alcun ObjectId)
    const { m: mStr, filtri: fStr } = creaStrategiaMock([]);
    await mStr.collectionFind('app', 'items', { filter: JSON.stringify({ _id: hexId }), deferCount: true });
    assert.strictEqual(typeof fStr.find[0]._id, 'string', 'con _id stringa il filtro grezzo deve restare stringa');
    assert.strictEqual(fStr.find[0]._id, hexId);

    await mStr.collectionFind('app', 'items', {
      filtro: { condizioni: [{ campo: '_id', operatore: 'uguale', valore: hexId }] },
      deferCount: true,
    });
    assert.strictEqual(typeof fStr.find[1]._id.$eq, 'string', 'con _id stringa il filtro strutturato deve restare stringa');

    await mStr.collectionCount('app', 'items', { filter: JSON.stringify({ _id: hexId }) });
    assert.strictEqual(typeof fStr.count[0]._id, 'string');

    await mStr.collectionDeleteMany('app', 'items', { filter: JSON.stringify({ _id: hexId }) });
    assert.strictEqual(typeof fStr.deleteMany[0]._id, 'string');

    await mStr.collectionUpdateMany('app', 'items', { filter: JSON.stringify({ _id: hexId }), set: '{"ok":true}' });
    assert.strictEqual(typeof fStr.updateMany[0]._id, 'string');

    // Un $oid esplicito resta sempre ObjectId anche su collezione con _id stringa
    await mStr.collectionFind('app', 'items', { filter: JSON.stringify({ _id: { $oid: hexId } }), deferCount: true });
    assert.ok(fStr.find[2]._id instanceof ObjectId, 'un $oid esplicito deve rimanere ObjectId');

    // 2. Collezione con _id OBJECTID (probe trova ObjectId)
    const { m: mOid, filtri: fOid } = creaStrategiaMock([{ _id: new ObjectId(hexId) }]);
    await mOid.collectionFind('app', 'items', { filter: JSON.stringify({ _id: hexId }), deferCount: true });
    assert.ok(fOid.find[0]._id instanceof ObjectId, 'con _id ObjectId nello schema deve promuovere 24-hex a ObjectId');

    await mOid.collectionDeleteMany('app', 'items', { filter: JSON.stringify({ _id: hexId }) });
    assert.ok(fOid.deleteMany[0]._id instanceof ObjectId);

    await mOid.collectionUpdateMany('app', 'items', { filter: JSON.stringify({ _id: hexId }), set: '{"ok":true}' });
    assert.ok(fOid.updateMany[0]._id instanceof ObjectId);
  });

  /* ==================== #15 db/MongoShell.js ==================== */

  await prova('#15 MongoShell: Date(y, m, d) multi-argomento, date invalide controllate e costruttori senza argomenti', () => {
    const multi = MongoShell.translate('db.ev.find({ d: new Date(2024, 0, 15) })');
    assert.deepStrictEqual(multi.filter.d, { $date: new Date(2024, 0, 15).toISOString() });
    assert.notStrictEqual(multi.filter.d.$date, '1970-01-01T00:00:02.024Z');

    const full = MongoShell.translate('db.ev.find({ d: new Date(2024, 5, 1, 10, 30, 45, 500) })');
    assert.deepStrictEqual(full.filter.d, { $date: new Date(2024, 5, 1, 10, 30, 45, 500).toISOString() });

    // Date invalide: errore controllato (mai RangeError)
    for (const bad of [
      'db.ev.find({ d: new Date(999999999999999999) })',
      'db.ev.find({ d: ISODate("non-una-data") })',
      'db.ev.find({ d: Date(null) })',
      'db.ev.find({ d: ISODate(2024, 0, 15) })',
      'db.ev.find({ d: new Date(2024, "01", 15) })',
    ]) {
      assert.throws(() => MongoShell.translate(bad), (err) => !(err instanceof RangeError) && /non valid|richiede|accetta/i.test(err.message), bad);
    }

    // Costruttori numerici senza argomenti o invalidi: mai "undefined" o NaN
    for (const bad of [
      'db.ev.find({ n: NumberLong() })',
      'db.ev.find({ n: NumberInt() })',
      'db.ev.find({ n: NumberDecimal() })',
      'db.ev.find({ n: NumberDouble() })',
      'db.ev.find({ n: Double() })',
      'db.ev.find({ n: NumberLong("abc") })',
      'db.ev.find({ n: NumberInt("1.5") })',
      'db.ev.find({ n: NumberDecimal("xyz") })',
      'db.ev.find({ n: NumberDouble("abc") })',
    ]) {
      assert.throws(() => MongoShell.translate(bad), /richiede|non valido/i, bad);
    }

    // Valori validi preservati
    assert.deepStrictEqual(MongoShell.translate('db.ev.find({ n: NumberLong(9007199254740993) })').filter.n, { $numberLong: '9007199254740993' });
    assert.deepStrictEqual(MongoShell.translate('db.ev.find({ n: NumberInt("42") })').filter.n, { $numberInt: '42' });
    assert.deepStrictEqual(MongoShell.translate('db.ev.find({ n: NumberDecimal("12.34") })').filter.n, { $numberDecimal: '12.34' });
    assert.strictEqual(MongoShell.translate('db.ev.find({ n: Double(3.5) })').filter.n, 3.5);
    assert.deepStrictEqual(MongoShell.translate('db.ev.find({ d: ISODate("2026-01-01T00:00:00Z") })').filter.d, { $date: '2026-01-01T00:00:00Z' });
  });

  /* ==================== #16 db/filtro.js ==================== */

  await prova('#16 filtro.js: PostgreSQL usa ILIKE, entrambi usano ESCAPE \'=\' e neutralizzano %, _, =', () => {
    const f = normalizzaFiltro({
      condizioni: [
        { campo: 'nome', operatore: 'contiene', valore: '50%_a=b' },
        { campo: 'cod', operatore: 'iniziaCon', valore: 'X_1' },
        { campo: 'tag', operatore: 'finisceCon', valore: '100%' },
      ],
    });
    const pg = DbFactory.getStrategy('postgresql').buildSelect('public', 'utenti', { filtro: f });
    assert.strictEqual(
      pg.whereSql,
      ` WHERE "nome"::text ILIKE $1 ESCAPE '=' AND "cod"::text ILIKE $2 ESCAPE '=' AND "tag"::text ILIKE $3 ESCAPE '='`
    );
    assert.deepStrictEqual(pg.whereParams, ['%50=%=_a==b%', 'X=_1%', '%100=%']);

    const my = DbFactory.getStrategy('mysql').buildSelect('shop', 'utenti', { filtro: f });
    assert.strictEqual(
      my.whereSql,
      " WHERE `nome` LIKE ? ESCAPE '=' AND `cod` LIKE ? ESCAPE '=' AND `tag` LIKE ? ESCAPE '='"
    );
    assert.deepStrictEqual(my.whereParams, ['%50=%=_a==b%', 'X=_1%', '%100=%']);

    // Verifica anche chiamata diretta rendiSql
    const pgDirect = rendiSql(f, { qid: (n) => `"${n}"`, segnaposto: (i) => `$${i}` });
    assert.ok(pgDirect.sql.includes("ILIKE $1 ESCAPE '='"));
  });

  /* ==================== #29 public/js/insert.js ==================== */

  await prova('#29 insert.js: null non diventa kind "json" e sincronizza mapButton.inert e tr.dataset.mode', () => {
    const sorgente = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'insert.js'), 'utf8');
    const ast = parseJs(sorgente, { sourceType: 'module' });

    function trovaFunzione(nome) {
      let trovata = null;
      const visita = (n) => {
        if (!n || typeof n !== 'object' || trovata) return;
        if (n.type === 'FunctionDeclaration' && n.id?.name === nome) { trovata = n; return; }
        for (const [k, v] of Object.entries(n)) {
          if (['loc', 'comments', 'tokens'].includes(k)) continue;
          if (Array.isArray(v)) v.forEach(visita);
          else if (v && typeof v === 'object') visita(v);
        }
      };
      visita(ast);
      return trovata;
    }

    const fnSelect = trovaFunzione('selectInsertTab');
    assert.ok(fnSelect, 'selectInsertTab non trovata');
    const bodySelect = sorgente.slice(fnSelect.start, fnSelect.end);
    assert.ok(
      /item\.value\s*!==\s*null\s*&&\s*typeof\s+item\.value\s*===\s*'object'/.test(bodySelect),
      'selectInsertTab deve escludere null prima di assegnare kind: json'
    );
    assert.ok(
      /row\.tr\.dataset\.mode\s*=\s*'omit'/.test(bodySelect),
      'selectInsertTab deve resettare row.tr.dataset.mode a omit'
    );
    assert.ok(
      /row\.mapButton\.inert\s*=\s*false/.test(bodySelect),
      'selectInsertTab deve resettare row.mapButton.inert a false'
    );

    const fnFk = trovaFunzione('impostaValoreFk');
    assert.ok(fnFk, 'impostaValoreFk non trovata');
    const bodyFk = sorgente.slice(fnFk.start, fnFk.end);
    assert.ok(
      /row\.mapButton\.inert\s*=\s*valore\s*===\s*null/.test(bodyFk),
      'impostaValoreFk deve sincronizzare row.mapButton.inert con valore === null'
    );
  });

  /* ==================== #30 db/MySqlStrategy.js ==================== */

  await prova('#30 MySqlStrategy: docUpdate scarta _id virtuale e docInsert non restituisce "0" senza AUTO_INCREMENT', async () => {
    // 1. docUpdate senza colonna reale `_id`: ignora `_id` in set e unset
    const myUpd = new MySqlStrategy();
    const updCalls = [];
    myUpd.tableColumnsInfo = async () => ({
      columns: [{ name: 'id', type: 'int' }, { name: 'nome', type: 'varchar' }],
      geo: new Map(),
    });
    myUpd.pool = {
      query: async (sql, params) => {
        updCalls.push({ sql, params });
        return [{ affectedRows: 1, changedRows: 1 }];
      },
    };
    await myUpd.docUpdate('db', 'utenti', {
      id: JSON.stringify({ id: 1 }),
      set: { _id: 'finto', nome: 'Ada' },
      unset: ['_id'],
    });
    assert.ok(!updCalls[0].sql.includes('`_id`'), `SQL non deve includere _id virtuale: ${updCalls[0].sql}`);
    assert.deepStrictEqual(updCalls[0].params, ['Ada', 1]);

    await assert.rejects(
      () => myUpd.docUpdate('db', 'utenti', { id: JSON.stringify({ id: 1 }), set: { _id: 'solo-virtuale' } }),
      /Nessuna modifica da applicare/
    );

    // 2. docInsert su tabella senza AUTO_INCREMENT (PK VARCHAR) → PK reale, non "0"
    async function eseguiInsert(fields, docObj, driverInsertId) {
      const my = new MySqlStrategy();
      my.tableFields = async () => fields;
      my.tableColumnsInfo = async () => ({ columns: fields.map((f) => ({ name: f.name, type: f.types[0] })), geo: new Map() });
      const conn = {
        query: async (sql) => {
          if (/SELECT @@SESSION\.sql_mode/.test(sql)) return [[{ mode: 'STRICT_TRANS_TABLES' }]];
          return [{}];
        },
        execute: async () => [{ insertId: driverInsertId, affectedRows: 1 }],
        release() {},
        destroy() {},
      };
      my.pool = { getConnection: async () => conn };
      return my.docInsert('db', 't', { doc: JSON.stringify(docObj) });
    }

    const rUuid = await eseguiInsert(
      [{ name: 'id', types: ['varchar(36)'], key: 'PRI', autoIncrement: false }, { name: 'nome', types: ['varchar(50)'], key: '', autoIncrement: false }],
      { id: 'uuid-123', nome: 'Ada' },
      0
    );
    assert.strictEqual(rUuid.insertedId, '{"id":"uuid-123"}');

    const rNoPk = await eseguiInsert(
      [{ name: 'nome', types: ['varchar(50)'], key: '', autoIncrement: false }],
      { nome: 'Ada' },
      0
    );
    assert.strictEqual(rNoPk.insertedId, 'null', 'senza PK né AUTO_INCREMENT deve restituire null, non "0"');

    const rAuto = await eseguiInsert(
      [{ name: 'id', types: ['int'], key: 'PRI', autoIncrement: true }, { name: 'nome', types: ['varchar(50)'], key: '', autoIncrement: false }],
      { nome: 'Ada' },
      42
    );
    assert.strictEqual(rAuto.insertedId, '42');

    const rAutoZero = await eseguiInsert(
      [{ name: 'id', types: ['int'], key: 'PRI', autoIncrement: true }],
      { id: 0 },
      0
    );
    assert.strictEqual(rAutoZero.insertedId, '0', 'inserimento esplicito di 0 in colonna AUTO_INCREMENT resta "0"');
  });

  await prova('PostgreSQL restore selettivo: contieneOid rileva oid diretti, array e compositi, salta solo tabelle senza oid', async () => {
    const { contieneOid } = require('../backup/lib/restore-postgres');
    assert.strictEqual(contieneOid(null), false);
    assert.strictEqual(contieneOid({ kind: 'reg', type: 'regclass' }), false);
    assert.strictEqual(contieneOid({ kind: 'oid' }), true);
    assert.strictEqual(contieneOid({ kind: 'array', child: { kind: 'oid' } }), true);
    assert.strictEqual(contieneOid({ kind: 'array', child: { kind: 'reg', type: 'regtype' } }), false);
    assert.strictEqual(contieneOid({
      kind: 'record',
      names: ['desc', 'nested'],
      children: [null, { kind: 'array', child: { kind: 'oid' } }],
    }), true);
    assert.strictEqual(contieneOid({
      kind: 'record',
      names: ['desc', 'rel'],
      children: [null, { kind: 'reg', type: 'regclass' }],
    }), false);
  });

  if (falliti) {
    console.error(`\n${falliti} verifiche fallite.`);
    process.exitCode = 1;
    return;
  }
  console.log('\n--- Tutti i test Audit Funzionalità superati! ---');
}

module.exports = main();
if (require.main === module) {
  module.exports.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
