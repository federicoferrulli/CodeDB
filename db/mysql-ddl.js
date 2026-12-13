'use strict';

const { randomBytes } = require('node:crypto');
const { quotaSempre } = require('./identificatori');
const { isFileIoSql } = require('../auth/capabilities');
const qid = n => quotaSempre(n, 'mysql');

const IDENT_MYSQL = '(?:`(?:[^`]|``)+`|[A-Za-z_][A-Za-z0-9_$]*)';
const CLAUSOLE_SHOW_CREATE_SEMPLICI = [
  /^SRID\s+\d+$/i,
  /^INVISIBLE$/i,
  /^(?:NOT\s+)?ENFORCED$/i,
  /^STORAGE\s+(?:DISK|MEMORY|DEFAULT)$/i,
  /^COLUMN_FORMAT\s+(?:FIXED|DYNAMIC|DEFAULT)$/i,
  new RegExp(`^WITH\\s+PARSER\\s+${IDENT_MYSQL}$`, 'i'),
  new RegExp(`^TABLESPACE\\s+${IDENT_MYSQL}$`, 'i'),
  /^(?:DEFAULT\s+)?ENCRYPTION\s*=\s*'[YN]'$/i,
  /^(?:DEFAULT\s+)?(?:CHARACTER\s+SET|CHARSET|COLLATE)\s*=?\s*[A-Za-z0-9_]+(?:\s+COLLATE\s*=?\s*[A-Za-z0-9_]+)?$/i,
  /^(?:ROW_FORMAT|KEY_BLOCK_SIZE|STATS_PERSISTENT|STATS_AUTO_RECALC|STATS_SAMPLE_PAGES|COMPRESSION|AUTOEXTEND_SIZE|ENGINE_ATTRIBUTE|SECONDARY_ENGINE|SECONDARY_ENGINE_ATTRIBUTE)\s*=\s*(?:'(?:[^'\\]|\\.|'')*'|[A-Za-z0-9_]+)$/i,
  /^(?:WITH\s+SYSTEM\s+VERSIONING|COMPRESSED)$/i,
];

const PAROLE_VIETATE_COMPLESSE = new Set([
  'DROP', 'DELETE', 'INSERT', 'UPDATE', 'SELECT', 'UNION', 'ALTER',
  'CREATE', 'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE', 'CALL',
  'EXECUTE', 'PREPARE', 'DEALLOCATE', 'HANDLER', 'LOAD',
  'OUTFILE', 'DUMPFILE', 'LOCK', 'UNLOCK', 'FLUSH', 'SHUTDOWN',
  'INSTALL', 'UNINSTALL', 'INTO',
]);

const isWord = (tk, upper) => tk?.type === 'word' && (upper == null || tk.upper === upper);
const isIdent = (tk) => Boolean(tk && (tk.type === 'ident' || (tk.type === 'word' && /^[A-Za-z_][A-Za-z0-9_$]*$/.test(tk.value))));
const isDigits = (tk) => tk?.type === 'word' && /^\d+$/.test(tk.value);
const isSymbol = (tk, ch) => tk?.type === 'symbol' && tk.value === ch;

// Tokenizza il corpo del commento versionato rifiutando fuori da stringhe/identificatori
// `;`, commenti a blocchi (`/*`, `*/`), commenti di linea (`#`, `--`), quote non chiuse
// e parentesi sbilanciate. Restituisce `null` se il corpo non è strutturalmente pulito.
function tokenizzaCorpoClausola(body) {
  const tokens = [];
  let depth = 0;
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    const next = body[i + 1];
    if (/\s/.test(c)) { i++; continue; }
    if (c === ';') return null;
    if (c === '#') return null;
    if (c === '-' && next === '-') return null;
    if ((c === '/' && next === '*') || (c === '*' && next === '/')) return null;
    if (c === "'" || c === '"' || c === '`') {
      const start = i++;
      let closed = false;
      while (i < body.length) {
        if (body[i] === '\\' && c !== '`') {
          if (i + 1 >= body.length) return null;
          i += 2;
          continue;
        }
        if (body[i] === c) {
          if (body[i + 1] === c) { i += 2; continue; }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return null;
      const raw = body.slice(start, i);
      tokens.push({ type: c === '`' ? 'ident' : 'string', value: raw, upper: '', depth });
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      const start = i++;
      while (i < body.length && /[A-Za-z0-9_$]/.test(body[i])) i++;
      const value = body.slice(start, i);
      tokens.push({ type: 'word', value, upper: value.toUpperCase(), depth });
      continue;
    }
    if (c === '(') {
      tokens.push({ type: 'symbol', value: '(', upper: '(', depth });
      depth++;
      i++;
      continue;
    }
    if (c === ')') {
      depth--;
      if (depth < 0) return null;
      tokens.push({ type: 'symbol', value: ')', upper: ')', depth });
      i++;
      continue;
    }
    tokens.push({ type: 'symbol', value: c, upper: c, depth });
    i++;
  }
  return depth === 0 ? tokens : null;
}

function contieneClausolaPericolosa(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.type !== 'word') continue;
    if (PAROLE_VIETATE_COMPLESSE.has(tk.upper)) return true;
    if ((tk.upper === 'DATA' || tk.upper === 'INDEX')
      && tokens[i + 1]?.type === 'word'
      && tokens[i + 1].upper === 'DIRECTORY') {
      return true;
    }
  }
  return false;
}

function trovaChiusuraParen(tokens, openIdx) {
  const open = tokens[openIdx];
  if (!isSymbol(open, '(')) return -1;
  const targetDepth = open.depth;
  for (let i = openIdx + 1; i < tokens.length; i++) {
    if (isSymbol(tokens[i], ')') && tokens[i].depth === targetDepth) return i;
  }
  return -1;
}

function separaElementiParen(tokens, openIdx, closeIdx) {
  const itemDepth = tokens[openIdx].depth + 1;
  const items = [];
  let start = openIdx + 1;
  for (let i = openIdx + 1; i < closeIdx; i++) {
    if (isSymbol(tokens[i], ',') && tokens[i].depth === itemDepth) {
      if (i === start) return null;
      items.push([start, i]);
      start = i + 1;
    }
  }
  if (start >= closeIdx) return null;
  items.push([start, closeIdx]);
  return items;
}

// Verifica strutturalmente `[CONSTRAINT <ident>] CHECK (<expr>) [[NOT] ENFORCED]`
// senza regex greedy: dopo la `)` che chiude esattamente la prima `(` di `CHECK`
// sono ammessi solo fine stringa, `ENFORCED` o `NOT ENFORCED`.
function clausolaCheckSicura(tokens) {
  let i = 0;
  if (isWord(tokens[i], 'CONSTRAINT')) {
    i++;
    if (!isIdent(tokens[i])) return false;
    i++;
  }
  if (!isWord(tokens[i], 'CHECK')) return false;
  i++;
  const close = trovaChiusuraParen(tokens, i);
  if (close < 0 || close === i + 1) return false;
  if (contieneClausolaPericolosa(tokens.slice(i + 1, close))) return false;
  const tail = tokens.slice(close + 1);
  if (tail.length === 0) return true;
  if (tail.length === 1 && isWord(tail[0], 'ENFORCED')) return true;
  if (tail.length === 2 && isWord(tail[0], 'NOT') && isWord(tail[1], 'ENFORCED')) return true;
  return false;
}

function leggiOpzioniPartizione(tokens, start, end) {
  let i = start;
  while (i < end) {
    if (isSymbol(tokens[i], '(')) break;
    if (isWord(tokens[i], 'STORAGE')) {
      i++;
      if (!isWord(tokens[i], 'ENGINE')) return -1;
    }
    if (isWord(tokens[i], 'ENGINE')) {
      i++;
      if (i < end && isSymbol(tokens[i], '=')) i++;
      if (i >= end || (!isIdent(tokens[i]) && tokens[i].type !== 'string')) return -1;
      i++;
      continue;
    }
    if (isWord(tokens[i], 'COMMENT')) {
      i++;
      if (i < end && isSymbol(tokens[i], '=')) i++;
      if (i >= end || tokens[i].type !== 'string') return -1;
      i++;
      continue;
    }
    if (isWord(tokens[i], 'MIN_ROWS') || isWord(tokens[i], 'MAX_ROWS') || isWord(tokens[i], 'NODEGROUP')) {
      i++;
      if (i < end && isSymbol(tokens[i], '=')) i++;
      if (i >= end || !isDigits(tokens[i])) return -1;
      i++;
      continue;
    }
    if (isWord(tokens[i], 'TABLESPACE')) {
      i++;
      if (i < end && isSymbol(tokens[i], '=')) i++;
      if (i >= end || !isIdent(tokens[i])) return -1;
      i++;
      continue;
    }
    return -1;
  }
  return i;
}

function definizionePartizioneSicura(tokens, start, end) {
  let i = start;
  if (!isWord(tokens[i], 'PARTITION')) return false;
  i++;
  if (i >= end || !isIdent(tokens[i])) return false;
  i++;
  if (i < end && isWord(tokens[i], 'VALUES')) {
    i++;
    if (i + 1 < end && isWord(tokens[i], 'LESS') && isWord(tokens[i + 1], 'THAN')) {
      i += 2;
      if (i < end && isWord(tokens[i], 'MAXVALUE')) {
        i++;
      } else {
        const close = trovaChiusuraParen(tokens, i);
        if (close < 0 || close === i + 1 || close >= end) return false;
        if (contieneClausolaPericolosa(tokens.slice(i + 1, close))) return false;
        i = close + 1;
      }
    } else if (i < end && isWord(tokens[i], 'IN')) {
      i++;
      const close = trovaChiusuraParen(tokens, i);
      if (close < 0 || close === i + 1 || close >= end) return false;
      if (contieneClausolaPericolosa(tokens.slice(i + 1, close))) return false;
      i = close + 1;
    } else {
      return false;
    }
  }
  i = leggiOpzioniPartizione(tokens, i, end);
  if (i < 0) return false;
  if (i < end) {
    const subClose = trovaChiusuraParen(tokens, i);
    if (subClose !== end - 1) return false;
    const subs = separaElementiParen(tokens, i, subClose);
    if (!subs) return false;
    for (const [s, e] of subs) {
      if (!isWord(tokens[s], 'SUBPARTITION') || s + 1 >= e || !isIdent(tokens[s + 1])) return false;
      if (leggiOpzioniPartizione(tokens, s + 2, e) !== e) return false;
    }
    i = subClose + 1;
  }
  return i === end;
}

function leggiTipoPartizione(tokens, i, { allowRangeList }) {
  if (isWord(tokens[i], 'LINEAR')) i++;
  const kind = tokens[i];
  if (!isWord(kind)) return -1;
  const k = kind.upper;
  if (k !== 'HASH' && k !== 'KEY' && (!allowRangeList || (k !== 'RANGE' && k !== 'LIST'))) return -1;
  i++;
  if (k === 'KEY' && isWord(tokens[i], 'ALGORITHM')) {
    i++;
    if (!isSymbol(tokens[i], '=')) return -1;
    i++;
    if (!isDigits(tokens[i])) return -1;
    i++;
  } else if ((k === 'RANGE' || k === 'LIST') && isWord(tokens[i], 'COLUMNS')) {
    i++;
  }
  const close = trovaChiusuraParen(tokens, i);
  if (close < 0) return -1;
  if (k !== 'KEY' && close === i + 1) return -1;
  if (contieneClausolaPericolosa(tokens.slice(i + 1, close))) return -1;
  return close + 1;
}

function clausolaPartitionSicura(tokens) {
  if (!isWord(tokens[0], 'PARTITION') || !isWord(tokens[1], 'BY')) return false;
  if (contieneClausolaPericolosa(tokens)) return false;
  let i = leggiTipoPartizione(tokens, 2, { allowRangeList: true });
  if (i < 0) return false;
  if (isWord(tokens[i], 'PARTITIONS')) {
    i++;
    if (!isDigits(tokens[i])) return false;
    i++;
  }
  if (isWord(tokens[i], 'SUBPARTITION') && isWord(tokens[i + 1], 'BY')) {
    i = leggiTipoPartizione(tokens, i + 2, { allowRangeList: false });
    if (i < 0) return false;
    if (isWord(tokens[i], 'SUBPARTITIONS')) {
      i++;
      if (!isDigits(tokens[i])) return false;
      i++;
    }
  }
  if (i < tokens.length) {
    const close = trovaChiusuraParen(tokens, i);
    if (close !== tokens.length - 1) return false;
    const entries = separaElementiParen(tokens, i, close);
    if (!entries) return false;
    for (const [s, e] of entries) {
      if (!definizionePartizioneSicura(tokens, s, e)) return false;
    }
    i = close + 1;
  }
  return i === tokens.length;
}

function clausolaShowCreateSicura(body) {
  const trimmed = String(body || '').trim();
  if (!trimmed) return false;
  if (isFileIoSql(trimmed)) return false;
  const tokens = tokenizzaCorpoClausola(trimmed);
  if (!tokens || !tokens.length) return false;
  if (CLAUSOLE_SHOW_CREATE_SEMPLICI.some(re => re.test(trimmed))) return true;
  if (clausolaCheckSicura(tokens)) return true;
  if (clausolaPartitionSicura(tokens)) return true;
  return false;
}

/**
 * Svolge in SQL piano i soli commenti condizionali di metadati standard emessi
 * da `SHOW CREATE TABLE` su MySQL 5.x/8.x/8.4 e MariaDB (es. `/*!80003 SRID 4326 *\/`,
 * `/*!80023 INVISIBLE *\/`, `/*!80016 NOT ENFORCED *\/`, `/*!50606 STORAGE MEMORY *\/`,
 * `/*!50100 WITH PARSER ... *\/`, `/*!50100 PARTITION BY ... *\/`).
 *
 * Rispetta rigorosamente stringhe, identificatori quotati e commenti di riga;
 * qualunque altro commento eseguibile resta intatto, così il confine di fiducia
 * (`db/artefatti.js`) continua a rifiutare senza eccezioni `/*! ... *\/` arbitrari.
 */
function normalizzaCommentiShowCreateMySql(ddl) {
  const sql = String(ddl == null ? '' : ddl);
  if (!sql.includes('/*')) return sql;
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === "'" || c === '"' || c === '`') {
      const start = i++;
      while (i < sql.length) {
        if (sql[i] === '\\' && c !== '`') { i += 2; continue; }
        if (sql[i] === c) {
          if (sql[i + 1] === c) { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      out += sql.slice(start, i);
      continue;
    }
    if (c === '#' || (c === '-' && next === '-' && /\s/.test(sql[i + 2] || ' '))) {
      const start = i;
      while (i < sql.length && sql[i] !== '\n') i++;
      out += sql.slice(start, i);
      continue;
    }
    if (c === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) {
        out += sql.slice(i);
        break;
      }
      const comment = sql.slice(i, end + 2);
      const match = /^\/\*(?:M)?!\d{5,6}\s+([\s\S]*?)\s*\*\/$/i.exec(comment);
      if (match && clausolaShowCreateSicura(match[1])) {
        out += match[1].trim();
      } else {
        out += comment;
      }
      i = end + 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

async function mysqlTableDdl(conn, db, table, pool) {
  const [[row]] = await conn.query(`SHOW CREATE TABLE ${qid(db)}.${qid(table)}`);
  let ddl = row?.['Create Table'];
  if (!ddl) return null;
  ddl = normalizzaCommentiShowCreateMySql(ddl);
  if (!/\b(?:enum|set)\([^\n]*\?/i.test(ddl)) return ddl;
  // Il catalogo MySQL usa utf8mb3 e sostituisce i caratteri fuori BMP con '?'.
  // CTAS conserva i valori ENUM/SET interni: li leggiamo in una tabella TEMPORARY.
  const [columns] = await conn.query(`SELECT COLUMN_NAME AS name, DATA_TYPE AS type, COLUMN_TYPE AS definition
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND DATA_TYPE IN ('enum','set')`, [db, table]);
  const reader = await pool.getConnection();
  try {
    for (const c of columns.filter(c => c.definition.includes('?'))) {
      const values = [...c.definition.matchAll(/'(?:[^'\\]|\\.|'')*'/g)];
      const temp = `${qid(db)}.${qid('codedb_enum_' + randomBytes(10).toString('hex'))}`;
      let created = false;
      try {
        await reader.query(`CREATE TEMPORARY TABLE ${temp} AS SELECT ${qid(c.name)} FROM ${qid(db)}.${qid(table)} WHERE 0`);
        created = true;
        const labels = [];
        for (let offset = 0; offset < values.length; offset += 500) {
          const indices = Array.from({ length: Math.min(500, values.length - offset) }, (_, i) =>
            c.type === 'set' ? (1n << BigInt(offset + i)).toString() : String(offset + i + 1));
          await reader.query(`INSERT INTO ${temp} VALUES ${indices.map(n => `(${n})`).join(',')}`);
          const [rows] = await reader.query(`SELECT ${qid(c.name)} AS label FROM ${temp} ORDER BY ${qid(c.name)}+0`);
          labels.push(...rows.map(r => "'" + String(r.label).replace(/\\/g, '\\\\').replace(/'/g, "''") + "'"));
          await reader.query(`DELETE FROM ${temp}`);
        }
        const prefix = qid(c.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp('(' + prefix + '\\s+)' + c.type + "\\((?:'(?:[^'\\\\]|\\\\.|'')*'(?:,)?)*\\)", 'i');
        if (!pattern.test(ddl)) throw new Error(`Definizione ${c.type} di "${c.name}" non ricostruibile.`);
        ddl = ddl.replace(pattern, (_m, p) => p + c.type + '(' + labels.join(',') + ')');
      } finally { if (created) await reader.query(`DROP TEMPORARY TABLE ${temp}`); }
    }
  } finally { reader.release(); }
  return ddl;
}

// Lo scanner conserva le posizioni del testo originale e ignora stringhe,
// identificatori quotati e commenti quando riconosce le clausole SQL.
function tokenDdl(sql) {
  const tokens = [];
  let i = 0, depth = 0;
  while (i < sql.length) {
    if (/\s/.test(sql[i])) { i++; continue; }
    if (sql[i] === '#' || (sql.startsWith('--', i) && /\s/.test(sql[i + 2] || ' '))) {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2); i = end < 0 ? sql.length : end + 2; continue;
    }
    const start = i, quote = sql[i];
    if (["'", '"', '`'].includes(quote)) {
      i++;
      while (i < sql.length) {
        if (sql[i] === '\\' && quote !== '`') { i += 2; continue; }
        if (sql[i++] === quote) {
          if (sql[i] === quote) { i++; continue; }
          break;
        }
      }
      tokens.push({ start, end: i, value: sql.slice(start, i), quoted: true, depth });
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(sql[i])) {
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i++;
      tokens.push({ start, end: i, value: sql.slice(start, i), quoted: false, depth });
      continue;
    }
    const value = sql[i++];
    if (value === ')') depth--;
    tokens.push({ start, end: i, value, quoted: false, depth });
    if (value === '(') depth++;
  }
  return tokens;
}

function canonicalMySqlTableDdl(ddl, db = null) {
  const sql = normalizzaCommentiShowCreateMySql(String(ddl || '')), tokens = tokenDdl(sql);
  const positions = new Map(tokens.map((token, index) => [token, index]));
  const word = (token, value) => token && !token.quoted && token.value.toUpperCase() === value;
  const charsetAt = i => {
    const first = tokens[i];
    let next = word(first, 'CHARSET') ? i + 1
      : word(first, 'CHARACTER') && word(tokens[i + 1], 'SET') ? i + 2 : null;
    if (next == null) return null;
    if (word(tokens[next], '=')) next++;
    const value = tokens[next];
    return value && !value.quoted && /^[A-Za-z0-9_]+$/.test(value.value)
      ? { name: value.value.toLowerCase(), end: value.end } : null;
  };
  let tableCharset = null;
  for (let i = 0; i < tokens.length; i++) if (tokens[i].depth === 0) {
    const charset = charsetAt(i); if (charset) tableCharset = charset.name;
  }
  const removals = [];
  if (tableCharset) {
    let column = [];
    const inspect = () => {
      const first = column[0];
      if (!first || (!first.quoted && /^(?:CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|KEY|INDEX|CHECK|FULLTEXT|SPATIAL)$/i.test(first.value))) return;
      let collation = null;
      for (let j = 1; j < column.length - 1; j++) if (word(column[j], 'COLLATE')) {
        const value = word(column[j + 1], '=') ? column[j + 2] : column[j + 1];
        if (value && !value.quoted) collation = value.value.toLowerCase();
      }
      if (!collation || !collation.startsWith(tableCharset + '_')) return;
      for (const token of column) {
        const charset = charsetAt(positions.get(token));
        if (charset?.name === tableCharset) removals.push([token.start, charset.end]);
      }
    };
    for (const token of tokens) {
      if (token.depth === 1 && token.value !== ',') column.push(token);
      if ((token.depth === 1 && token.value === ',') || (token.depth === 0 && token.value === ')')) { inspect(); column = []; }
    }
  }
  let normalized = sql;
  for (const [start, end] of removals.reverse()) normalized = normalized.slice(0, start) + normalized.slice(end);
  return require('./schemaObjects').canonicalSqlForDb(normalized, db);
}

module.exports = { mysqlTableDdl, canonicalMySqlTableDdl, normalizzaCommentiShowCreateMySql };
