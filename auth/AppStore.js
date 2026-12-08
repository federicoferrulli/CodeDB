'use strict';

/* ---------------------------------------------------------------------------
 * Control plane: il database applicativo di CodeDB (utenti, ruoli, grant, API
 * key, sessioni). È interno all'applicazione e non ha nulla a che vedere con le
 * connessioni dell'utente: per questo NON è una DbStrategy ma un piccolo
 * repository sul driver MongoDB (già dipendenza del progetto).
 *
 * Vive solo quando CODEDB_RBAC=on. Configurazione:
 *   CODEDB_APP_DB_URI   URI Mongo del control plane (obbligatorio)
 *   CODEDB_APP_DB_NAME  nome del database (default: codedb_control)
 * ------------------------------------------------------------------------- */

const crypto = require('crypto');
const { MongoClient } = require('mongodb');

const { ALL_CAPABILITIES, makePrincipal } = require('./principal');
const {
  SESSION_TTL_MS, hashPassword, verifyPassword, newSessionToken, newApiKey, hashToken,
} = require('./sessions');

// Ruoli predefiniti (ownerId: null = validi per tutti i tenant). `editor` non
// include `delete`: cancellare è una capability distinta, concessa da `admin`
// o da un ruolo custom.
const SEED_ROLES = {
  owner:  ALL_CAPABILITIES.slice(),
  admin:  ALL_CAPABILITIES.slice(),
  editor: ['read', 'write'],
  viewer: ['read'],
};

function normEmail(email) {
  return String(email || '').trim().toLowerCase();
}

// Scope di un grant: null = nessun limite; altrimenti liste di pattern glob.
function normScope(scope) {
  if (!scope || typeof scope !== 'object') return null;
  const list = (v) => (Array.isArray(v) ? v.map((s) => String(s).trim()).filter(Boolean) : []);
  const databases = list(scope.databases);
  const collections = list(scope.collections);
  if (!databases.length && !collections.length) return null;
  return { databases, collections };
}

class AppStore {
  constructor({ uri, dbName, env } = {}) {
    this.uri = uri ?? process.env.CODEDB_APP_DB_URI ?? '';
    this.dbName = dbName ?? process.env.CODEDB_APP_DB_NAME ?? 'codedb_control';
    this.env = env || process.env;
    this.client = null;
    this.db = null;
  }

  async connect() {
    if (!this.uri) {
      throw new Error('CODEDB_RBAC=on richiede CODEDB_APP_DB_URI: l\'URI del MongoDB che ospita il control plane (utenti, ruoli, permessi).');
    }
    this.client = new MongoClient(this.uri, { serverSelectionTimeoutMS: 8000 });
    await this.client.connect();
    this.db = this.client.db(this.dbName);
    await this.ensureIndexes();
    await this.seedRoles();
    return this;
  }

  async close() {
    if (this.client) await this.client.close().catch(() => {});
    this.client = null;
    this.db = null;
  }

  col(name) {
    if (!this.db) throw new Error('Control plane non inizializzato.');
    return this.db.collection(name);
  }

  async ensureIndexes() {
    await this.col('users').createIndex({ ownerId: 1, email: 1 }, { unique: true });
    await this.col('users').createIndex({ localOwner: 1 }, { unique: true, partialFilterExpression: { localOwner: true } });
    await this.col('roles').createIndex({ ownerId: 1, name: 1 }, { unique: true });
    await this.col('grants').createIndex({ subjectId: 1, connName: 1 }, { unique: true });
    await this.col('grants').createIndex({ ownerId: 1 });
    await this.col('api_keys').createIndex({ hashedKey: 1 }, { unique: true });
    await this.col('api_keys').createIndex({ ownerId: 1 });
    await this.col('sessions').createIndex({ tokenHash: 1 }, { unique: true });
    // Pulizia automatica delle sessioni scadute a carico di MongoDB.
    await this.col('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    // Il vecchio indice rendeva le preferenze implicitamente condivise fra
    // tutti i principal. La migrazione lo rimuove prima del nuovo confine.
    try { await this.col('prefs').dropIndex('ownerId_1_chiave_1'); } catch (err) {
      // Al primo avvio non esiste ancora nemmeno la collezione prefs.
      if (!['IndexNotFound', 'NamespaceNotFound'].includes(err.codeName) && ![27, 26].includes(err.code)) throw err;
    }
    await this.col('prefs').createIndex(
      { ownerId: 1, ambito: 1, subjectId: 1, chiave: 1 }, { unique: true },
    );
  }

  /**
   * Il valore di una preferenza di tenant, o null se mai salvata.
   * `valore` viaggia come oggetto JSON: il server non lo interpreta.
   */
  async getPrefs(ownerId, subjectId, ambito, chiave) {
    const doc = await this.col('prefs').findOne({
      ownerId: String(ownerId), ambito: String(ambito),
      subjectId: ambito === 'personale' ? String(subjectId) : null,
      chiave: String(chiave),
    });
    return doc ? doc.valore : null;
  }

  /** Scrive (o sovrascrive) una preferenza di tenant. */
  async setPrefs(ownerId, subjectId, ambito, chiave, valore) {
    const filter = {
      ownerId: String(ownerId), ambito: String(ambito),
      subjectId: ambito === 'personale' ? String(subjectId) : null,
      chiave: String(chiave),
    };
    await this.col('prefs').updateOne(
      filter,
      { $set: { valore, aggiornatoIl: new Date() } },
      { upsert: true },
    );
  }

  async seedRoles() {
    for (const [name, capabilities] of Object.entries(SEED_ROLES)) {
      await this.col('roles').updateOne(
        { ownerId: null, name },
        { $setOnInsert: { _id: crypto.randomUUID(), ownerId: null, name, capabilities, builtIn: true } },
        { upsert: true },
      );
    }
  }

  /* --- Utenti --------------------------------------------------------------- */

  findUserById(id) {
    return this.col('users').findOne({ _id: String(id) });
  }

  findOwnerByEmail(email) {
    return this.col('users').findOne({ type: 'owner', email: normEmail(email) });
  }

  /** Mantiene il tenant self-hosted anche quando il gestore ruota le credenziali. */
  async bootstrapLocalOwner({ email, password, legacyId }) {
    const users = this.col('users');
    const mail = normEmail(email);
    for (;;) {
      const associato = await users.findOne({ type: 'owner', localOwner: true });
      let owner = associato;
      if (!owner) {
        const candidati = { type: 'owner', plan: 'self-hosted' };
        if (legacyId) candidati._id = legacyId;
        const esistenti = await users.find(candidati).limit(2).toArray();
        if (esistenti.length > 1) throw new Error('Più tenant self-hosted nel control plane. Indica l’owner da conservare con CODEDB_LOCAL_OWNER_ID.');
        if (legacyId && !esistenti.length) throw new Error('CODEDB_LOCAL_OWNER_ID non identifica un owner self-hosted esistente.');
        owner = esistenti[0];
      }
      if (legacyId && owner?._id !== legacyId) throw new Error('CODEDB_LOCAL_OWNER_ID diverso dall’owner associato a questa installazione.');
      try {
        if (!owner) {
          const id = crypto.randomUUID();
          owner = { _id: id, ownerId: id, type: 'owner', plan: 'self-hosted', email: mail, displayName: mail,
            passwordHash: hashPassword(password), externalId: null, localOwner: true, status: 'active', createdAt: new Date() };
          await users.insertOne(owner);
        } else {
          const cambiaPassword = !verifyPassword(password, owner.passwordHash);
          const cambiaIdentita = owner.email !== mail || cambiaPassword;
          if (!associato || cambiaIdentita || owner.status !== 'active') {
            const patch = { localOwner: true, status: 'active', email: mail };
            if (cambiaPassword) patch.passwordHash = hashPassword(password);
            if (owner.displayName === owner.email) patch.displayName = mail;
            const update = { $set: patch };
            if (cambiaIdentita) update.$inc = { authRevision: 1 };
            const res = await users.updateOne({ _id: owner._id, email: owner.email, passwordHash: owner.passwordHash }, update);
            if (!res.matchedCount) continue;
            owner = await this.findUserById(owner._id);
          }
        }
      } catch (err) {
        if (err.code === 11000 && err.keyPattern?.localOwner) continue;
        throw err;
      }
      if (owner.authRevision) {
        const precedente = { $or: [{ authRevision: { $exists: false } }, { authRevision: { $lt: owner.authRevision } }] };
        await this.col('sessions').deleteMany({ userId: owner._id, ...precedente });
        await this.col('api_keys').updateMany({ subjectId: owner._id, revokedAt: null, ...precedente }, { $set: { revokedAt: new Date() } });
      }
      this.localOwnerId = owner._id;
      return owner;
    }
  }

  findUserByEmail(email, ownerId = null) {
    const q = { email: normEmail(email) };
    if (ownerId) q.ownerId = String(ownerId);
    return this.col('users').findOne(q);
  }

  listSubUsers(ownerId) {
    return this.col('users')
      .find({ ownerId: String(ownerId), type: 'subuser' })
      .project({ passwordHash: 0 })
      .toArray();
  }

  countSubUsers(ownerId) {
    return this.col('users').countDocuments({ ownerId: String(ownerId), type: 'subuser' });
  }

  /** Crea (o aggiorna) l'owner del tenant. Idempotente: usato al bootstrap. */
  async upsertOwner({ email, password, displayName, externalId = null, plan = null }) {
    const mail = normEmail(email);
    const existing = await this.findOwnerByEmail(mail);
    if (existing) {
      const patch = { externalId, plan, status: 'active' };
      // La password dell'owner resta quella del provider di identità: la si
      // riallinea solo se ne arriva una nuova (es. env cambiata).
      if (password) patch.passwordHash = hashPassword(password);
      await this.col('users').updateOne({ _id: existing._id }, { $set: patch });
      return this.findUserById(existing._id);
    }
    const id = crypto.randomUUID();
    const doc = {
      _id: id,
      type: 'owner',
      ownerId: id, // l'owner è il proprio tenant
      email: mail,
      displayName: displayName || mail,
      passwordHash: password ? hashPassword(password) : null,
      externalId,
      plan,
      status: 'active',
      createdAt: new Date(),
    };
    await this.col('users').insertOne(doc);
    return doc;
  }

  async createSubUser({ ownerId, email, password, displayName }) {
    const mail = normEmail(email);
    if (!mail) throw new Error('Email del sottoutente mancante.');
    if (!password || String(password).length < 8) {
      throw new Error('La password del sottoutente deve essere di almeno 8 caratteri.');
    }
    if (await this.findUserByEmail(mail, ownerId)) {
      throw new Error(`Esiste già un utente con l'email "${mail}".`);
    }
    const doc = {
      _id: crypto.randomUUID(),
      type: 'subuser',
      ownerId: String(ownerId),
      email: mail,
      displayName: displayName || mail,
      passwordHash: hashPassword(password),
      externalId: null,
      plan: null,
      tenantCapabilities: [],
      status: 'active',
      createdAt: new Date(),
    };
    await this.col('users').insertOne(doc);
    const { passwordHash, ...safe } = doc;
    return safe;
  }

  async updateSubUser(ownerId, subjectId, { status, displayName, password, tenantAdmin }) {
    const patch = {};
    if (status) {
      if (!['active', 'suspended'].includes(status)) throw new Error('Stato non valido: usa "active" o "suspended".');
      patch.status = status;
    }
    if (displayName != null) patch.displayName = String(displayName);
    if (password) {
      if (String(password).length < 8) throw new Error('La password deve essere di almeno 8 caratteri.');
      patch.passwordHash = hashPassword(password);
    }
    if (tenantAdmin != null) patch.tenantCapabilities = tenantAdmin === true ? ['admin'] : [];
    if (!Object.keys(patch).length) return { updated: 0 };
    const res = await this.col('users').updateOne(
      { _id: String(subjectId), ownerId: String(ownerId), type: 'subuser' }, { $set: patch },
    );
    if (!res.matchedCount) throw new Error('Sottoutente non trovato.');
    // Sospensione: le sessioni e le API key attive vanno chiuse subito.
    // `revocate` lo dice a chi chiama: cancellare la riga della sessione non
    // tocca un socket GIÀ connesso, che va chiuso a parte (server.js).
    const revocate = !!(patch.status === 'suspended' || patch.passwordHash || patch.tenantCapabilities);
    if (revocate) {
      // Le API key rappresentano lo stesso utente: lasciarle attive dopo un
      // cambio password o una sospensione vanificherebbe la revoca delle
      // sessioni UI. Manteniamo le righe per l'audit, marcandole come revocate.
      await Promise.all([
        this.deleteSessionsForUser(subjectId),
        this.col('api_keys').updateMany(
          { subjectId: String(subjectId), revokedAt: null },
          { $set: { revokedAt: new Date() } },
        ),
      ]);
    }
    return { updated: res.modifiedCount, revocate };
  }

  async deleteSubUser(ownerId, subjectId) {
    const res = await this.col('users').deleteOne({ _id: String(subjectId), ownerId: String(ownerId), type: 'subuser' });
    if (!res.deletedCount) throw new Error('Sottoutente non trovato.');
    await this.col('grants').deleteMany({ subjectId: String(subjectId) });
    await this.col('api_keys').deleteMany({ subjectId: String(subjectId) });
    await this.deleteSessionsForUser(subjectId);
    return { deleted: 1 };
  }

  /* --- Ruoli ---------------------------------------------------------------- */

  async listRoles(ownerId) {
    return this.col('roles').find({ $or: [{ ownerId: null }, { ownerId: String(ownerId) }] }).toArray();
  }

  /** Capability di un ruolo: il ruolo custom del tenant vince su quello globale. */
  async roleCapabilities(ownerId, name) {
    const own = await this.col('roles').findOne({ ownerId: String(ownerId), name: String(name) });
    if (own) return own.capabilities || [];
    const global = await this.col('roles').findOne({ ownerId: null, name: String(name) });
    return global ? global.capabilities || [] : null;
  }

  /* --- Grant ---------------------------------------------------------------- */

  listGrants(ownerId) {
    return this.col('grants').find({ ownerId: String(ownerId) }).toArray();
  }

  async setGrant({ ownerId, subjectId, connName, role, scope }) {
    const subject = await this.col('users').findOne({
      _id: String(subjectId),
      ownerId: String(ownerId),
      type: 'subuser',
    });
    if (!subject) throw new Error('Sottoutente non trovato.');
    const capabilities = await this.roleCapabilities(ownerId, role);
    if (!capabilities) throw new Error(`Ruolo "${role}" inesistente.`);
    const conn = String(connName || '').trim();
    if (!conn) throw new Error('Nome della connessione mancante.');
    const doc = { ownerId: String(ownerId), subjectId: String(subjectId), connName: conn, role: String(role), scope: normScope(scope) };
    await this.col('grants').updateOne(
      { subjectId: doc.subjectId, connName: doc.connName },
      { $set: doc, $setOnInsert: { _id: crypto.randomUUID(), createdAt: new Date() } },
      { upsert: true },
    );
    return doc;
  }

  async revokeGrant(ownerId, subjectId, connName) {
    const res = await this.col('grants').deleteOne({
      ownerId: String(ownerId), subjectId: String(subjectId), connName: String(connName),
    });
    return { deleted: res.deletedCount };
  }

  /**
   * Revoca tutti i grant legati al nome di una connessione.
   *
   * I grant sono indicizzati per connName: lasciarli nel control plane dopo
   * delete/rename farebbe riottenere l'accesso ai vecchi soggetti quando lo
   * stesso nome venisse creato di nuovo. Gli id distinti servono al server per
   * chiudere immediatamente i socket che hanno ancora il principal in memoria.
   */
  async revokeGrantsForConnection(ownerId, connName) {
    const query = {
      ownerId: String(ownerId),
      connName: String(connName),
    };
    const grants = this.col('grants');
    const rows = await grants.find(query).project({ subjectId: 1 }).toArray();
    const subjectIds = [...new Set(
      rows.map((row) => String(row && row.subjectId || '')).filter(Boolean)
    )];
    const res = await grants.deleteMany(query);
    return { deleted: res.deletedCount, subjectIds };
  }

  /** Grant di un soggetto, già denormalizzati con le capability del ruolo. */
  async grantsForSubject(ownerId, subjectId) {
    const grants = await this.col('grants').find({ subjectId: String(subjectId) }).toArray();
    if (!grants.length) return [];
    const roles = await this.listRoles(ownerId);
    // Il ruolo custom del tenant ha la precedenza su quello globale omonimo.
    const byName = new Map();
    for (const r of roles) if (r.ownerId === null) byName.set(r.name, r.capabilities || []);
    for (const r of roles) if (r.ownerId !== null) byName.set(r.name, r.capabilities || []);
    return grants.map((g) => ({
      connName: g.connName,
      role: g.role,
      scope: g.scope || null,
      capabilities: byName.get(g.role) || [],
    }));
  }

  /* --- API key -------------------------------------------------------------- */

  listApiKeys(ownerId) {
    return this.col('api_keys')
      .find({ ownerId: String(ownerId), revokedAt: null })
      .project({ hashedKey: 0 })
      .toArray();
  }

  async createApiKey({ ownerId, subjectId, label, connScope, onlySubUser = false }) {
    const subject = await this.col('users').findOne({ _id: String(subjectId), ownerId: String(ownerId) });
    if (!subject) throw new Error('Utente non trovato in questo account.');
    if (onlySubUser && subject.type !== 'subuser') {
      throw new Error('Permesso negato: solo l’owner può creare API key per l’account owner.');
    }
    const { raw, prefix } = newApiKey();
    const doc = {
      _id: crypto.randomUUID(),
      ownerId: String(ownerId),
      subjectId: String(subjectId),
      hashedKey: hashToken(raw),
      authRevision: subject.authRevision || 0,
      prefix,
      connScope: Array.isArray(connScope) && connScope.length ? connScope.map(String) : null,
      label: String(label || '').trim() || 'API key',
      createdAt: new Date(),
      lastUsedAt: null,
      revokedAt: null,
    };
    await this.col('api_keys').insertOne(doc);
    const { hashedKey, ...safe } = doc;
    // `key` è l'unico momento in cui la chiave in chiaro esiste fuori dal client.
    return { ...safe, key: raw };
  }

  async revokeApiKey(ownerId, keyId, { onlySubUser = false } = {}) {
    const existing = await this.col('api_keys').findOne({ _id: String(keyId), ownerId: String(ownerId) });
    if (!existing) throw new Error('API key non trovata.');
    if (onlySubUser) {
      const subject = await this.findUserById(existing.subjectId);
      if (!subject || subject.type !== 'subuser') {
        throw new Error('Permesso negato: solo l’owner può revocare le proprie API key.');
      }
    }
    await this.col('api_keys').updateOne(
      { _id: String(keyId), ownerId: String(ownerId) }, { $set: { revokedAt: new Date() } },
    );
    return { revoked: 1 };
  }

  /** Risolve una API key in chiaro nel principal corrispondente (o null). */
  async resolveApiKey(rawKey) {
    if (!rawKey) return null;
    const doc = await this.col('api_keys').findOne({ hashedKey: hashToken(rawKey), revokedAt: null });
    if (!doc) return null;
    const user = await this.findUserById(doc.subjectId);
    if (!this.credenzialeValida(user, doc)) return null;
    // Aggiornamento best-effort: non deve mai far fallire la richiesta.
    this.col('api_keys').updateOne({ _id: doc._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});
    return this.principalFor(user, doc.connScope);
  }

  /* --- Sessioni UI ---------------------------------------------------------- */

  async createSession(user) {
    const token = newSessionToken();
    await this.col('sessions').insertOne({
      _id: crypto.randomUUID(),
      tokenHash: hashToken(token),
      authRevision: user.authRevision || 0,
      userId: String(user._id),
      ownerId: String(user.ownerId),
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + Math.max(parseInt(this.env.CODEDB_SESSION_TTL_MS, 10) || SESSION_TTL_MS, 60 * 1000)),
      lastSeenAt: new Date(),
    });
    return token;
  }

  async resolveSession(token) {
    if (!token) return null;
    const sess = await this.col('sessions').findOne({ tokenHash: hashToken(token) });
    // L'indice TTL passa ogni minuto: la scadenza va verificata anche a mano.
    if (!sess || sess.expiresAt <= new Date()) return null;
    const user = await this.findUserById(sess.userId);
    if (!this.credenzialeValida(user, sess)) return null;
    this.col('sessions').updateOne({ _id: sess._id }, { $set: { lastSeenAt: new Date() } }).catch(() => {});
    return this.principalFor(user, null);
  }

  async deleteSession(token) {
    if (!token) return { deleted: 0 };
    const res = await this.col('sessions').deleteOne({ tokenHash: hashToken(token) });
    return { deleted: res.deletedCount };
  }

  credenzialeValida(user, credenziale) {
    return !!user && user.status === 'active' && (!this.localOwnerId || user.ownerId === this.localOwnerId)
      && (user.authRevision || 0) === (credenziale.authRevision || 0);
  }

  async deleteSessionsForUser(userId) {
    const res = await this.col('sessions').deleteMany({ userId: String(userId) });
    return { deleted: res.deletedCount };
  }

  /* --- Autenticazione ------------------------------------------------------- */

  /**
   * Verifica le credenziali di un sottoutente (l'owner passa dal provider).
   *
   * L'unicità delle email è per tenant (indice `{ownerId, email}`): due owner
   * diversi POSSONO avere un sottoutente con la stessa email, ed è corretto che
   * sia così in un SaaS. Cercare con un `findOne` senza ownerId però ne
   * selezionava uno arbitrario: se le password erano diverse, l'utente legittimo
   * dell'altro tenant si vedeva rifiutare credenziali giuste, senza alcun errore
   * lato server e senza modo di indicare il proprio tenant dall'interfaccia.
   *
   * Si verificano quindi TUTTI gli omonimi. Se più di uno accetta la stessa
   * password l'accesso viene rifiutato in modo esplicito invece di scegliere a
   * caso: è un caso raro, e sceglierne uno significherebbe far entrare qualcuno
   * nel tenant sbagliato.
   */
  async verifySubUser(email, password) {
    const candidates = await this.col('users')
      .find({ email: normEmail(email), type: 'subuser', ...(this.localOwnerId ? { ownerId: this.localOwnerId } : {}) })
      .toArray();

    const matches = [];
    for (const user of candidates) {
      // Il confronto (scrypt + timingSafeEqual) gira su ogni candidato attivo,
      // così il tempo di risposta non rivela quale record ha corrisposto.
      if (user.status !== 'active') continue;
      if (verifyPassword(password, user.passwordHash)) matches.push(user);
    }

    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const err = new Error(
        'Questa email esiste su più account con la stessa password: contatta l\'amministratore per distinguerli.'
      );
      err.ambiguousLogin = true;
      throw err;
    }
    return null;
  }

  /** Costruisce il principal completo (grant denormalizzati) per un utente. */
  async principalFor(user, connScope = null) {
    const grants = user.type === 'owner' ? [] : await this.grantsForSubject(user.ownerId, user._id);
    return makePrincipal(user, grants, connScope);
  }
}

module.exports = { AppStore, SEED_ROLES, normScope, normEmail };
