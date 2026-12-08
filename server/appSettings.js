'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fuoriDalLoopback } = require('./esposizione');

const KIB = 1024;
const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;
const SEC = 1000;
const MIN = 60 * 1000;
const HOUR = 3600 * 1000;

const TABS = Object.freeze([
  { id: 'rete', label: 'Rete & Sicurezza', icon: 'globe' },
  { id: 'rbac', label: 'RBAC & Accessi', icon: 'shield-check' },
  { id: 'query', label: 'Query & Script', icon: 'zap' },
  { id: 'backup', label: 'Backup & Import', icon: 'archive' },
  { id: 'sistema', label: 'Percorsi & Sistema', icon: 'folder-cog' },
]);

/**
 * Catalogo dichiarativo delle impostazioni applicative.
 * Ogni voce mappa esattamente una variabile d'ambiente reale di CodeDB.
 */
const FIELDS = Object.freeze([
  // ===========================================================================
  // TAB: Rete & Sicurezza
  // ===========================================================================
  {
    key: 'port', envKey: 'PORT', tab: 'rete', group: 'Server e indirizzi',
    label: 'Porta di ascolto HTTP',
    hint: 'Porta TCP su cui CodeDB accetta le connessioni web ed MCP (0 = porta dinamica).',
    type: 'integer', default: 3030, min: 0, max: 65535, restartRequired: true,
  },
  {
    key: 'host', envKey: 'HOST', tab: 'rete', group: 'Server e indirizzi',
    label: 'Indirizzo di bind',
    hint: 'Interfaccia locale su cui il server ascolta. Usa 127.0.0.1 per accesso solo locale, 0.0.0.0 in rete o container.',
    type: 'string', default: '127.0.0.1', maxLength: 255, restartRequired: true, placeholder: '127.0.0.1',
  },
  {
    key: 'publicBind', envKey: 'CODEDB_PUBLIC_BIND', tab: 'rete', group: 'Server e indirizzi',
    label: 'Indirizzo pubblico esposto',
    hint: 'Indirizzo effettivamente pubblicato all’esterno (es. in Docker dove HOST è 0.0.0.0 ma la porta è pubblicata su 127.0.0.1).',
    type: 'string', default: '', maxLength: 255, restartRequired: true, placeholder: '(uguale a HOST)',
  },
  {
    key: 'publicUrl', envKey: 'CODEDB_PUBLIC_URL', tab: 'rete', group: 'Server e indirizzi',
    label: 'URL pubblico dell’istanza',
    hint: 'URL HTTP(S) completo usato dietro reverse proxy per generare gli endpoint MCP senza credenziali, query o frammenti.',
    type: 'url', default: '', maxLength: 512, restartRequired: false, placeholder: 'https://codedb.esempio.it',
  },
  {
    key: 'allowedOrigins', envKey: 'CODEDB_ALLOWED_ORIGINS', tab: 'rete', group: 'Server e indirizzi',
    label: 'Origini consentite (CORS / WebSocket)',
    hint: 'Elenco separato da virgola di origini autorizzate quando si accede tramite reverse proxy o dominio alternativo.',
    type: 'string', default: '', maxLength: 2048, restartRequired: false, placeholder: 'https://codedb.esempio.it',
  },
  {
    key: 'trustProxyTls', envKey: 'CODEDB_TRUST_PROXY_TLS', tab: 'rete', group: 'Reverse proxy e trasporto',
    label: 'Reverse proxy HTTPS fidato',
    hint: 'Dichiara che davanti a CodeDB è attivo un reverse proxy che termina TLS/HTTPS. Obbligatorio per esporsi fuori dal loopback.',
    type: 'boolean', default: false, envFormat: '1_0', restartRequired: true,
  },
  {
    key: 'trustProxyCidrs', envKey: 'CODEDB_TRUST_PROXY_CIDRS', tab: 'rete', group: 'Reverse proxy e trasporto',
    label: 'Indirizzi o CIDR del proxy fidato',
    hint: 'Indirizzi IP o CIDR separati da virgola dei reverse proxy autorizzati a inoltrare X-Forwarded-For.',
    type: 'string', default: 'loopback', maxLength: 1024, restartRequired: true, placeholder: 'loopback',
  },
  {
    key: 'trustProxyHops', envKey: 'CODEDB_TRUST_PROXY_HOPS', tab: 'rete', group: 'Reverse proxy e trasporto',
    label: 'Numero di hop del proxy fidato',
    hint: 'Numero massimo di proxy attraversati prima di raggiungere CodeDB.',
    type: 'integer', default: 1, min: 1, max: 10, restartRequired: true,
  },
  {
    key: 'allowUnauthenticatedNetwork', envKey: 'CODEDB_ALLOW_UNAUTHENTICATED_NETWORK', tab: 'rete', group: 'Reverse proxy e trasporto',
    label: 'Consenti esposizione in rete senza RBAC',
    hint: 'Consente l’avvio fuori dal loopback anche con RBAC disattivato (da usare solo su VPN o rete isolata da firewall).',
    type: 'boolean', default: false, envFormat: '1_0', restartRequired: true,
  },
  {
    key: 'sshStrictHostKey', envKey: 'CODEDB_SSH_STRICT_HOST_KEY', tab: 'rete', group: 'Tunnel SSH',
    label: 'Verifica rigorosa impronta host SSH',
    hint: 'Richiede che l’impronta SHA-256 del server SSH sia già configurata prima di stabilire il tunnel.',
    type: 'boolean', default: false, envFormat: 'on_off', restartRequired: false,
  },
  {
    key: 'sshAllowHostAgent', envKey: 'CODEDB_SSH_ALLOW_HOST_AGENT', tab: 'rete', group: 'Tunnel SSH',
    label: 'Consenti agente SSH dell’host con RBAC',
    hint: 'Consente l’uso dell’agente SSH del processo server anche quando RBAC è attivo.',
    type: 'boolean', default: false, envFormat: '1_0', restartRequired: false,
  },

  // ===========================================================================
  // TAB: RBAC & Accessi
  // ===========================================================================
  {
    key: 'rbac', envKey: 'CODEDB_RBAC', tab: 'rbac', group: 'Autenticazione e control plane',
    label: 'Attiva controllo accessi RBAC',
    hint: 'Abilita login multi-utente, ruoli, permessi per connessione e API key MCP.',
    type: 'boolean', default: false, envFormat: 'on_off', restartRequired: true,
  },
  {
    key: 'appDbUri', envKey: 'CODEDB_APP_DB_URI', tab: 'rbac', group: 'Autenticazione e control plane',
    label: 'URI MongoDB del control plane',
    hint: 'Database applicativo dedicato a utenti, ruoli e sessioni RBAC. Eventuali credenziali nell’URI vanno fornite tramite .env.',
    type: 'string', default: '', maxLength: 1024, restartRequired: true, placeholder: 'mongodb://localhost:27017',
  },
  {
    key: 'appDbName', envKey: 'CODEDB_APP_DB_NAME', tab: 'rbac', group: 'Autenticazione e control plane',
    label: 'Nome database del control plane',
    hint: 'Database MongoDB usato per memorizzare i metadati RBAC.',
    type: 'string', default: 'codedb_control', maxLength: 120, restartRequired: true, placeholder: 'codedb_control',
  },
  {
    key: 'entitlement', envKey: 'CODEDB_ENTITLEMENT', tab: 'rbac', group: 'Autenticazione e control plane',
    label: 'Modalità diritti e licenze',
    hint: '«local» per installazioni autonome/community; «external» per interrogare un servizio di billing.',
    type: 'enum', default: 'local', enumValues: ['local', 'external'],
    enumLabels: { local: 'Locale (self-host)', external: 'Esterno (billing)' }, restartRequired: true,
  },
  {
    key: 'ownerEmail', envKey: 'CODEDB_OWNER_EMAIL', tab: 'rbac', group: 'Autenticazione e control plane',
    label: 'Email amministratore iniziale (bootstrap)',
    hint: 'Account owner creato al primo avvio con RBAC attivo.',
    type: 'email', default: '', maxLength: 255, restartRequired: true, placeholder: 'admin@esempio.it',
  },
  {
    key: 'ownerPassword', envKey: 'CODEDB_OWNER_PASSWORD', tab: 'rbac', group: 'Autenticazione e control plane',
    label: 'Password amministratore iniziale',
    hint: 'Usata solo al primo avvio per creare l’owner. Per sicurezza resta configurabile esclusivamente dal file .env o ambiente.',
    type: 'secret_boot', default: '', restartRequired: true,
  },
  {
    key: 'localOwnerId', envKey: 'CODEDB_LOCAL_OWNER_ID', tab: 'rbac', group: 'Autenticazione e control plane',
    label: 'ID tenant locale da mantenere',
    hint: 'Opzionale per installazioni self-host preesistenti con più owner nel control plane.',
    type: 'string', default: '', maxLength: 128, restartRequired: true, placeholder: '(automatico)',
  },
  {
    key: 'vaultAdmins', envKey: 'CODEDB_VAULT_ADMINS', tab: 'rbac', group: 'Autenticazione e control plane',
    label: 'Amministratori dell’installazione',
    hint: 'Email separate da virgola autorizzate a modificare passphrase del vault e impostazioni globali.',
    type: 'string', default: '', maxLength: 1024, restartRequired: true, placeholder: '(usa CODEDB_OWNER_EMAIL)',
  },
  {
    key: 'maxSubusers', envKey: 'CODEDB_MAX_SUBUSERS', tab: 'rbac', group: 'Limiti utenti, sessioni e billing',
    label: 'Limite massimo sottoutenti',
    hint: 'Valido con diritti «local». Imposta 0 per nessun limite.',
    type: 'integer', default: 0, min: 0, max: 100000, restartRequired: false,
  },
  {
    key: 'sessionTtlMs', envKey: 'CODEDB_SESSION_TTL_MS', tab: 'rbac', group: 'Limiti utenti, sessioni e billing',
    label: 'Durata sessione utente',
    hint: 'Durata di validità del token di accesso Web UI prima di richiedere un nuovo login.',
    type: 'integer', default: 12 * HOUR, min: HOUR, max: 30 * 24 * HOUR,
    unit: { kind: 'duration', factor: HOUR, label: 'ore' }, restartRequired: false,
  },
  {
    key: 'revalidatePrincipalMs', envKey: 'CODEDB_REVALIDATE_PRINCIPAL_MS', tab: 'rbac', group: 'Limiti utenti, sessioni e billing',
    label: 'Intervallo rivalidazione permessi',
    hint: 'Frequenza con cui i socket connessi verificano eventuali revoche o cambi di ruolo.',
    type: 'integer', default: 30 * SEC, min: 1 * SEC, max: 3600 * SEC,
    unit: { kind: 'duration', factor: SEC, label: 'secondi' }, restartRequired: false,
  },
  {
    key: 'recoveryWaitMs', envKey: 'CODEDB_RECOVERY_WAIT_MS', tab: 'rbac', group: 'Limiti utenti, sessioni e billing',
    label: 'Attesa ripristino sessione disconnessa',
    hint: 'Tempo in cui le sessioni DB restano recuperabili dopo una disconnessione temporanea del browser.',
    type: 'integer', default: 10 * MIN, min: 1 * SEC, max: 60 * MIN,
    unit: { kind: 'duration', factor: SEC, label: 'secondi' }, restartRequired: false,
  },
  {
    key: 'billingUrl', envKey: 'CODEDB_BILLING_URL', tab: 'rbac', group: 'Limiti utenti, sessioni e billing',
    label: 'Endpoint servizio billing esterno',
    hint: 'URL HTTP(S) del servizio di billing (richiesto quando la modalità diritti è «external»).',
    type: 'url', default: '', maxLength: 512, restartRequired: true, placeholder: 'https://billing.esempio.it',
  },
  {
    key: 'billingKey', envKey: 'CODEDB_BILLING_KEY', tab: 'rbac', group: 'Limiti utenti, sessioni e billing',
    label: 'Chiave API servizio billing',
    hint: 'Segreto di autenticazione verso il servizio di billing. Configurabile solo da .env o ambiente.',
    type: 'secret_boot', default: '', restartRequired: true,
  },

  // ===========================================================================
  // TAB: Query & Script
  // ===========================================================================
  {
    key: 'queryTimeoutMs', envKey: 'CODEDB_QUERY_TIMEOUT_MS', tab: 'query', group: 'Timeout e memoria delle query',
    label: 'Timeout query della griglia',
    hint: 'Tempo massimo per una lettura tabellare; 0 disabilita il limite.',
    type: 'integer', default: 30 * SEC, min: 0, max: 3600 * SEC,
    unit: { kind: 'duration', factor: SEC, label: 'secondi' }, restartRequired: false,
  },
  {
    key: 'countTimeoutMs', envKey: 'CODEDB_COUNT_TIMEOUT_MS', tab: 'query', group: 'Timeout e memoria delle query',
    label: 'Timeout conteggio righe',
    hint: 'Tempo massimo per il conteggio totale delle righe/documenti; 0 disabilita il limite.',
    type: 'integer', default: 5 * SEC, min: 0, max: 600 * SEC,
    unit: { kind: 'duration', factor: SEC, label: 'secondi' }, restartRequired: false,
  },
  {
    key: 'aggregateTimeoutMs', envKey: 'CODEDB_AGGREGATE_TIMEOUT_MS', tab: 'query', group: 'Timeout e memoria delle query',
    label: 'Timeout aggregazioni e query libere',
    hint: 'Tempo massimo per pipeline e query SQL complesse; 0 disabilita il limite.',
    type: 'integer', default: 120 * SEC, min: 0, max: 7200 * SEC,
    unit: { kind: 'duration', factor: SEC, label: 'secondi' }, restartRequired: false,
  },
  {
    key: 'maxResultBytes', envKey: 'CODEDB_MAX_RESULT_BYTES', tab: 'query', group: 'Timeout e memoria delle query',
    label: 'Memoria massima per singolo risultato',
    hint: 'Dimensione massima dei risultati di una query prima del troncamento sicuro; 0 disabilita il limite.',
    type: 'integer', default: 32 * MIB, min: 0, max: 512 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'queryResultsMaxBytes', envKey: 'CODEDB_QUERY_RESULTS_MAX_BYTES', tab: 'query', group: 'Timeout e memoria delle query',
    label: 'Memoria massima esiti per istruzione script',
    hint: 'Budget di memoria per ciascun risultato prodotto dentro uno script.',
    type: 'integer', default: 32 * MIB, min: 1 * MIB, max: 512 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'sqlRecursionLimit', envKey: 'CODEDB_SQL_RECURSION_LIMIT', tab: 'query', group: 'Timeout e memoria delle query',
    label: 'Profondità massima ricorsione SQL',
    hint: 'Limite di iterazioni ricorsive per CTE `WITH RECURSIVE` tradotte su MongoDB.',
    type: 'integer', default: 1000, min: 10, max: 100000, restartRequired: false,
  },
  {
    key: 'scriptTimeoutMs', envKey: 'CODEDB_SCRIPT_TIMEOUT_MS', tab: 'query', group: 'Script e risultati',
    label: 'Timeout interprete script MongoDB',
    hint: 'Durata massima concessa all’esecuzione di uno script JavaScript interpretato.',
    type: 'integer', default: 60 * SEC, min: 1 * SEC, max: 3600 * SEC,
    unit: { kind: 'duration', factor: SEC, label: 'secondi' }, restartRequired: false,
  },
  {
    key: 'scriptMaxStatements', envKey: 'CODEDB_SCRIPT_MAX_STATEMENTS', tab: 'query', group: 'Script e risultati',
    label: 'Numero massimo istruzioni per script',
    hint: 'Limite di istruzioni eseguibili in una singola esecuzione di script.',
    type: 'integer', default: 20000, min: 1, max: 200000, restartRequired: false,
  },
  {
    key: 'scriptMaxDbCalls', envKey: 'CODEDB_SCRIPT_MAX_DB_CALLS', tab: 'query', group: 'Script e risultati',
    label: 'Operazioni DB massime per script',
    hint: 'Numero massimo di chiamate verso il database in un singolo script MongoDB.',
    type: 'integer', default: 5000, min: 1, max: 100000, restartRequired: false,
  },
  {
    key: 'scriptMaxBytes', envKey: 'CODEDB_SCRIPT_MAX_BYTES', tab: 'query', group: 'Script e risultati',
    label: 'Memoria massima valori in script',
    hint: 'Budget di memoria per un singolo valore allocato nello script; 0 disabilita il controllo.',
    type: 'integer', default: 50 * MIB, min: 0, max: 512 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'scriptResultsMax', envKey: 'CODEDB_SCRIPT_RESULTS_MAX', tab: 'query', group: 'Script e risultati',
    label: 'Risultati script conservati su disco',
    hint: 'Numero massimo di depositi di risultati mantenuti per ciascuna esecuzione.',
    type: 'integer', default: 50, min: 1, max: 1000, restartRequired: false,
  },
  {
    key: 'scriptResultsMaxBytes', envKey: 'CODEDB_SCRIPT_RESULTS_MAX_BYTES', tab: 'query', group: 'Script e risultati',
    label: 'Spazio massimo risultati script',
    hint: 'Dimensione massima su disco per i risultati salvati di una sessione script.',
    type: 'integer', default: 256 * MIB, min: 1 * MIB, max: 4096 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'scriptResultsTtlMs', envKey: 'CODEDB_SCRIPT_RESULTS_TTL_MS', tab: 'query', group: 'Script e risultati',
    label: 'Conservazione risultati script',
    hint: 'Tempo trascorso il quale i risultati temporanei degli script vengono eliminati.',
    type: 'integer', default: 24 * HOUR, min: 1 * HOUR, max: 30 * 24 * HOUR,
    unit: { kind: 'duration', factor: HOUR, label: 'ore' }, restartRequired: false,
  },
  {
    key: 'mongoshTimeoutMs', envKey: 'CODEDB_MONGOSH_TIMEOUT_MS', tab: 'query', group: 'Runtime mongosh e cache schema',
    label: 'Timeout comandi mongosh',
    hint: 'Durata massima di una singola valutazione nel runtime mongosh dedicato.',
    type: 'integer', default: 60 * SEC, min: 1 * SEC, max: 3600 * SEC,
    unit: { kind: 'duration', factor: SEC, label: 'secondi' }, restartRequired: false,
  },
  {
    key: 'mongoshIdleMs', envKey: 'CODEDB_MONGOSH_IDLE_MS', tab: 'query', group: 'Runtime mongosh e cache schema',
    label: 'Inattività prima della chiusura mongosh',
    hint: 'Minuti di inattività oltre i quali un processo mongosh figlio viene terminato; 0 disabilita la chiusura automatica.',
    type: 'integer', default: 5 * MIN, min: 0, max: 1440 * MIN,
    unit: { kind: 'duration', factor: MIN, label: 'minuti' }, restartRequired: false,
  },
  {
    key: 'maxMongoshProcesses', envKey: 'CODEDB_MAX_MONGOSH_PROCESSES', tab: 'query', group: 'Runtime mongosh e cache schema',
    label: 'Processi mongosh contemporanei',
    hint: 'Numero massimo di processi mongosh figli attivi sull’istanza.',
    type: 'integer', default: 3, min: 1, max: 32, restartRequired: false,
  },
  {
    key: 'schemaSnapshotTtlMs', envKey: 'CODEDB_SCHEMA_SNAPSHOT_TTL_MS', tab: 'query', group: 'Runtime mongosh e cache schema',
    label: 'Durata cache snapshot schema',
    hint: 'Validità della fotografia dello schema usata da IntelliSense, UML e Grafo 3D.',
    type: 'integer', default: 60 * SEC, min: 1 * SEC, max: 3600 * SEC,
    unit: { kind: 'duration', factor: SEC, label: 'secondi' }, restartRequired: false,
  },
  {
    key: 'cleanupIntervalMs', envKey: 'CODEDB_CLEANUP_INTERVAL_MS', tab: 'query', group: 'Runtime mongosh e cache schema',
    label: 'Intervallo pulizia file temporanei',
    hint: 'Frequenza della pulizia periodica dei depositi temporanei degli script.',
    type: 'integer', default: 6 * HOUR, min: 1 * HOUR, max: 7 * 24 * HOUR,
    unit: { kind: 'duration', factor: HOUR, label: 'ore' }, restartRequired: false,
  },

  // ===========================================================================
  // TAB: Backup & Import
  // ===========================================================================
  {
    key: 'maxConcurrentTransfers', envKey: 'CODEDB_MAX_CONCURRENT_TRANSFERS', tab: 'backup', group: 'Trasferimenti e importazione',
    label: 'Trasferimenti contemporanei',
    hint: 'Numero massimo di esportazioni o copie parallele gestite dal server.',
    type: 'integer', default: 3, min: 1, max: 32, restartRequired: false,
  },
  {
    key: 'maxImportBytes', envKey: 'CODEDB_MAX_IMPORT_BYTES', tab: 'backup', group: 'Trasferimenti e importazione',
    label: 'Dimensione massima singolo file import',
    hint: 'Limite di dimensione per un singolo file caricato in importazione.',
    type: 'integer', default: 64 * MIB, min: 1 * MIB, max: 4096 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'maxImportTotalBytes', envKey: 'CODEDB_MAX_IMPORT_TOTAL_BYTES', tab: 'backup', group: 'Trasferimenti e importazione',
    label: 'Spazio complessivo upload import',
    hint: 'Somma massima dei caricamenti import attivi contemporaneamente in memoria/disco.',
    type: 'integer', default: 64 * MIB, min: 1 * MIB, max: 8192 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'maxImportUploads', envKey: 'CODEDB_MAX_IMPORT_UPLOADS', tab: 'backup', group: 'Trasferimenti e importazione',
    label: 'Upload import attivi globali',
    hint: 'Numero massimo di caricamenti import simultanei sull’intera istanza.',
    type: 'integer', default: 4, min: 1, max: 64, restartRequired: false,
  },
  {
    key: 'maxImportUploadsPerOwner', envKey: 'CODEDB_MAX_IMPORT_UPLOADS_PER_OWNER', tab: 'backup', group: 'Trasferimenti e importazione',
    label: 'Upload import attivi per tenant',
    hint: 'Numero massimo di caricamenti import simultanei per singolo account/tenant.',
    type: 'integer', default: 2, min: 1, max: 32, restartRequired: false,
  },
  {
    key: 'importDiarioGraziaMs', envKey: 'CODEDB_IMPORT_DIARIO_GRAZIA_MS', tab: 'backup', group: 'Trasferimenti e importazione',
    label: 'Periodo di grazia diario import',
    hint: 'Attesa prima di marcare come interrotto un import senza aggiornamenti di stato.',
    type: 'integer', default: 60 * SEC, min: 5 * SEC, max: 3600 * SEC,
    unit: { kind: 'duration', factor: SEC, label: 'secondi' }, restartRequired: false,
  },
  {
    key: 'artefattiMaxBytes', envKey: 'CODEDB_ARTEFATTI_MAX_BYTES', tab: 'backup', group: 'Artefatti e streaming',
    label: 'Dimensione massima singolo artefatto',
    hint: 'Limite massimo per file trasferiti tramite il data-plane HTTP degli artefatti.',
    type: 'integer', default: 10 * GIB, min: 1 * GIB, max: 1024 * GIB,
    unit: { kind: 'bytes', factor: GIB, label: 'GiB' }, restartRequired: false,
  },
  {
    key: 'artefattiMaxBlocco', envKey: 'CODEDB_ARTEFATTI_MAX_BLOCCO', tab: 'backup', group: 'Artefatti e streaming',
    label: 'Dimensione massima singolo blocco upload',
    hint: 'Dimensione massima di ogni chunk inviato al data-plane artefatti.',
    type: 'integer', default: 4 * MIB, min: 1 * MIB, max: 128 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'artefattiQuotaBytes', envKey: 'CODEDB_ARTEFATTI_QUOTA_BYTES', tab: 'backup', group: 'Artefatti e streaming',
    label: 'Quota artefatti per tenant',
    hint: 'Spazio massimo occupabile dagli artefatti di un tenant; 0 significa illimitato.',
    type: 'integer', default: 0, min: 0, max: 10240 * GIB,
    unit: { kind: 'bytes', factor: GIB, label: 'GiB' }, restartRequired: false,
  },
  {
    key: 'artefattiTtlMs', envKey: 'CODEDB_ARTEFATTI_TTL_MS', tab: 'backup', group: 'Artefatti e streaming',
    label: 'Scadenza upload artefatti incompleti',
    hint: 'Tempo dopo il quale gli upload artefatti non completati vengono rimossi.',
    type: 'integer', default: 24 * HOUR, min: 1 * HOUR, max: 30 * 24 * HOUR,
    unit: { kind: 'duration', factor: HOUR, label: 'ore' }, restartRequired: false,
  },
  {
    key: 'artefattiRetentionMs', envKey: 'CODEDB_ARTEFATTI_RETENTION_MS', tab: 'backup', group: 'Artefatti e streaming',
    label: 'Conservazione artefatti completati',
    hint: 'Ore di conservazione degli artefatti conclusi; 0 significa nessuna rimozione automatica.',
    type: 'integer', default: 0, min: 0, max: 365 * 24 * HOUR,
    unit: { kind: 'duration', factor: HOUR, label: 'ore' }, restartRequired: false,
  },
  {
    key: 'maxArtifactEnvelopeBytes', envKey: 'CODEDB_MAX_ARTIFACT_ENVELOPE_BYTES', tab: 'backup', group: 'Artefatti e streaming',
    label: 'Dimensione massima riga artefatto JSONL',
    hint: 'Limite in byte di una singola riga JSONL durante lo streaming degli artefatti.',
    type: 'integer', default: 64 * MIB, min: 1 * MIB, max: 512 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'maxArtifactDocBytes', envKey: 'CODEDB_MAX_ARTIFACT_DOC_BYTES', tab: 'backup', group: 'Artefatti e streaming',
    label: 'Dimensione massima documento in artefatto',
    hint: 'Limite massimo di un singolo documento BSON/JSON estratto da un artefatto.',
    type: 'integer', default: 48 * MIB, min: 1 * MIB, max: 512 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'artefattiSecret', envKey: 'CODEDB_ARTEFATTI_SECRET', tab: 'backup', group: 'Artefatti e streaming',
    label: 'Chiave firma ticket artefatti',
    hint: 'Se vuota viene generata automaticamente a ogni avvio. Configurabile solo da .env o ambiente.',
    type: 'secret_boot', default: '', restartRequired: true,
  },
  {
    key: 'maxBackupLineBytes', envKey: 'CODEDB_MAX_BACKUP_LINE_BYTES', tab: 'backup', group: 'Backup, cloud e notifiche',
    label: 'Dimensione massima riga di backup',
    hint: 'Limite di sicurezza per una singola riga letta durante la verifica/ripristino backup.',
    type: 'integer', default: 64 * MIB, min: 1 * MIB, max: 512 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'maxDecompressedBytes', envKey: 'CODEDB_MAX_DECOMPRESSED_BYTES', tab: 'backup', group: 'Backup, cloud e notifiche',
    label: 'Limite decompressione archivio backup',
    hint: 'Protezione contro zip-bomb in ripristino; 0 disabilita il limite.',
    type: 'integer', default: 0, min: 0, max: 16384 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'backupMargineMs', envKey: 'CODEDB_BACKUP_MARGINE_MS', tab: 'backup', group: 'Backup, cloud e notifiche',
    label: 'Margine di sicurezza backup incrementali',
    hint: 'Finestra temporale arretrata per non perdere scritture concorrenti al confine del backup; 0 disattiva il margine.',
    type: 'integer', default: 2 * SEC, min: 0, max: 60 * SEC,
    unit: { kind: 'duration', factor: SEC, label: 'secondi' }, restartRequired: false,
  },
  {
    key: 'toolMaxOutputBytes', envKey: 'CODEDB_TOOL_MAX_OUTPUT_BYTES', tab: 'backup', group: 'Backup, cloud e notifiche',
    label: 'Buffer massimo log tool nativi',
    hint: 'Quantità massima di output conservato in memoria da pg_dump/mongodump/mysqldump.',
    type: 'integer', default: 1 * MIB, min: 1 * MIB, max: 64 * MIB,
    unit: { kind: 'bytes', factor: MIB, label: 'MiB' }, restartRequired: false,
  },
  {
    key: 'backupStorage', envKey: 'CODEDB_BACKUP_STORAGE', tab: 'backup', group: 'Backup, cloud e notifiche',
    label: 'Alias storage cloud pre-approvati',
    hint: 'Coppie alias=url separate da virgola (es. prod=s3://bucket/prefisso). Cifrato col Vault.',
    type: 'secret_runtime', default: '', maxLength: 2048, restartRequired: false,
  },
  {
    key: 'azureStorageConnectionString', envKey: 'AZURE_STORAGE_CONNECTION_STRING', tab: 'backup', group: 'Backup, cloud e notifiche',
    label: 'Stringa connessione Azure Blob Storage',
    hint: 'Credenziale per destinazione backup az://. Cifrata col Vault.',
    type: 'secret_runtime', default: '', maxLength: 2048, restartRequired: false,
  },
  {
    key: 'slackWebhookUrl', envKey: 'SLACK_WEBHOOK_URL', tab: 'backup', group: 'Backup, cloud e notifiche',
    label: 'Webhook Slack notifiche backup',
    hint: 'URL HTTPS del webhook Slack per ricevere notifiche di backup/ripristino. Cifrato col Vault.',
    type: 'secret_runtime', default: '', maxLength: 1024, restartRequired: false,
  },

  // ===========================================================================
  // TAB: Percorsi & Sistema
  // ===========================================================================
  {
    key: 'connectionsFile', envKey: 'CODEDB_CONNECTIONS_FILE', tab: 'sistema', group: 'Percorsi file e cartelle',
    label: 'File connessioni salvate',
    hint: 'Percorso di connections.ini (vuoto = posizione predefinita nella cartella dati).',
    type: 'string', default: '', maxLength: 1024, restartRequired: true, placeholder: '(predefinito)',
  },
  {
    key: 'connectionsDir', envKey: 'CODEDB_CONNECTIONS_DIR', tab: 'sistema', group: 'Percorsi file e cartelle',
    label: 'Cartella connessioni multi-tenant',
    hint: 'Cartella per i file connessioni isolati per tenant con RBAC attivo (vuoto = conns accanto al file connessioni).',
    type: 'string', default: '', maxLength: 1024, restartRequired: true, placeholder: '(predefinita)',
  },
  {
    key: 'backupsDir', envKey: 'CODEDB_BACKUPS_DIR', tab: 'sistema', group: 'Percorsi file e cartelle',
    label: 'Cartella archivi di backup',
    hint: 'Radice su disco in cui vengono salvati e letti i backup (vuoto = cartella backups predefinita).',
    type: 'string', default: '', maxLength: 1024, restartRequired: true, placeholder: '(predefinita)',
  },
  {
    key: 'uiAuditFile', envKey: 'CODEDB_UI_AUDIT_FILE', tab: 'sistema', group: 'Percorsi file e cartelle',
    label: 'File registro storico azioni UI',
    hint: 'Percorso del file ui-audit.log (vuoto = predefinito).',
    type: 'string', default: '', maxLength: 1024, restartRequired: true, placeholder: '(predefinito)',
  },
  {
    key: 'mcpAuditFile', envKey: 'CODEDB_MCP_AUDIT_FILE', tab: 'sistema', group: 'Percorsi file e cartelle',
    label: 'File registro attività MCP',
    hint: 'Percorso del file mcp-audit.log (vuoto = predefinito).',
    type: 'string', default: '', maxLength: 1024, restartRequired: true, placeholder: '(predefinito)',
  },
  {
    key: 'mcpSettingsFile', envKey: 'CODEDB_MCP_SETTINGS_FILE', tab: 'sistema', group: 'Percorsi file e cartelle',
    label: 'File impostazioni MCP',
    hint: 'Percorso di mcp-settings.json (vuoto = predefinito).',
    type: 'string', default: '', maxLength: 1024, restartRequired: true, placeholder: '(predefinito)',
  },
  {
    key: 'scriptResultsDir', envKey: 'CODEDB_SCRIPT_RESULTS_DIR', tab: 'sistema', group: 'Percorsi file e cartelle',
    label: 'Cartella temporanea risultati script',
    hint: 'Percorso dei depositi temporanei dei risultati script (vuoto = cartella temporanea di sistema).',
    type: 'string', default: '', maxLength: 1024, restartRequired: true, placeholder: '(temporanea di sistema)',
  },
  {
    key: 'vaultFile', envKey: 'CODEDB_VAULT_FILE', tab: 'sistema', group: 'Percorsi file e cartelle',
    label: 'File metadati Vault',
    hint: 'Percorso personalizzato del file vault.json (vuoto = accanto a connections.ini).',
    type: 'string', default: '', maxLength: 1024, restartRequired: true, placeholder: '(accanto a connections.ini)',
  },
  {
    key: 'mongodumpBin', envKey: 'CODEDB_MONGODUMP', tab: 'sistema', group: 'Strumenti nativi',
    label: 'Percorso eseguibile mongodump',
    hint: 'Percorso personalizzato del binario mongodump per backup nativi MongoDB (vuoto = cerca nel PATH).',
    type: 'string', default: '', maxLength: 1024, restartRequired: false, placeholder: '(da PATH di sistema)',
  },
  {
    key: 'mysqldumpBin', envKey: 'CODEDB_MYSQLDUMP', tab: 'sistema', group: 'Strumenti nativi',
    label: 'Percorso eseguibile mysqldump',
    hint: 'Percorso personalizzato di mysqldump/mariadb-dump (vuoto = cerca nel PATH).',
    type: 'string', default: '', maxLength: 1024, restartRequired: false, placeholder: '(da PATH di sistema)',
  },
  {
    key: 'pgDumpBin', envKey: 'CODEDB_PG_DUMP', tab: 'sistema', group: 'Strumenti nativi',
    label: 'Percorso eseguibile pg_dump',
    hint: 'Percorso personalizzato di pg_dump per backup nativi PostgreSQL (vuoto = cerca nel PATH).',
    type: 'string', default: '', maxLength: 1024, restartRequired: false, placeholder: '(da PATH di sistema)',
  },
  {
    key: 'mongoshBin', envKey: 'MONGOSH_BIN', tab: 'sistema', group: 'Strumenti nativi',
    label: 'Percorso eseguibile mongosh',
    hint: 'Percorso personalizzato della shell mongosh esterna (vuoto = runtime integrato o PATH).',
    type: 'string', default: '', maxLength: 1024, restartRequired: false, placeholder: '(integrato / PATH)',
  },
  {
    key: 'noUpdateCheck', envKey: 'CODEDB_NO_UPDATE_CHECK', tab: 'sistema', group: 'Aggiornamenti desktop (Electron)',
    label: 'Disattiva controllo aggiornamenti all’avvio',
    hint: 'Se attivo, l’app desktop non verifica automaticamente nuove versioni su GitHub all’avvio.',
    type: 'boolean', default: false, envFormat: '1_0', restartRequired: false,
  },
  {
    key: 'updateChannel', envKey: 'CODEDB_UPDATE_CHANNEL', tab: 'sistema', group: 'Aggiornamenti desktop (Electron)',
    label: 'Canale aggiornamenti desktop',
    hint: 'Canale personalizzato per electron-updater (es. latest, beta). Lascia vuoto per il canale predefinito.',
    type: 'string', default: '', maxLength: 64, restartRequired: false, placeholder: '(predefinito)',
  },
]);

const BY_KEY = new Map(FIELDS.map(f => [f.key, f]));
const DEFAULTS = Object.freeze(Object.fromEntries(
  FIELDS.filter(f => f.type !== 'secret_boot' && f.type !== 'secret_runtime').map(f => [f.key, f.default]),
));
const RESTART_KEYS = new Set(FIELDS.filter(f => f.restartRequired).map(f => f.key));

function noControlChars(str, label) {
  if (/[\r\n\0]/.test(str)) throw new Error(`${label} contiene caratteri di controllo non consentiti.`);
}

function validateUrlString(raw, { requireHttps = false, noCredentialsOrQuery = false, label }) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let url;
  try { url = new URL(s); } catch { throw new Error(`${label} deve essere un URL valido.`); }
  const allowed = requireHttps ? ['https:'] : ['http:', 'https:'];
  if (!allowed.includes(url.protocol)) {
    throw new Error(`${label} deve usare il protocollo ${requireHttps ? 'HTTPS' : 'HTTP(S)'}.`);
  }
  if (noCredentialsOrQuery && (url.username || url.password || url.search || url.hash)) {
    throw new Error(`${label} non può contenere credenziali, query o frammenti.`);
  }
  return noCredentialsOrQuery ? url.href.replace(/\/$/, '') : s;
}

function maskMongoUri(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.password) {
      u.password = '***';
      return u.toString();
    }
    return s;
  } catch {
    return s.replace(/(:\/\/[^:@/]+:)[^@/]+(@)/, '$1***$2');
  }
}

function hasUriPassword(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    return Boolean(u.password);
  } catch {
    return /:[^:@/]+@/.test(s);
  }
}

function validateField(field, rawValue, { fromEnv = false } = {}) {
  const label = field.label || field.key;
  if (field.type === 'boolean') {
    if (typeof rawValue !== 'boolean') throw new Error(`${label}: il valore deve essere booleano.`);
    return rawValue;
  }
  if (field.type === 'integer') {
    if (fromEnv) {
      if (!Number.isSafeInteger(rawValue) || rawValue < 0) {
        throw new Error(`${label}: deve essere un intero non negativo.`);
      }
      return rawValue;
    }
    if (!Number.isSafeInteger(rawValue) || rawValue < field.min || rawValue > field.max) {
      throw new Error(`${label}: deve essere un intero tra ${field.min} e ${field.max}.`);
    }
    return rawValue;
  }
  if (field.type === 'enum') {
    const s = String(rawValue ?? '').trim().toLowerCase();
    if (!field.enumValues.includes(s)) {
      throw new Error(`${label}: valore non valido (ammessi: ${field.enumValues.join(', ')}).`);
    }
    return s;
  }
  if (field.type === 'url') {
    const s = String(rawValue ?? '').trim();
    noControlChars(s, label);
    if (field.maxLength && s.length > field.maxLength) throw new Error(`${label} supera ${field.maxLength} caratteri.`);
    return validateUrlString(s, { noCredentialsOrQuery: field.key === 'publicUrl', label });
  }
  if (field.type === 'email') {
    const s = String(rawValue ?? '').trim();
    noControlChars(s, label);
    if (field.maxLength && s.length > field.maxLength) throw new Error(`${label} supera ${field.maxLength} caratteri.`);
    if (s && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new Error(`${label}: inserisci un indirizzo email valido.`);
    return s;
  }
  if (field.type === 'secret_runtime' || field.type === 'secret_boot') {
    const s = String(rawValue ?? '').trim();
    noControlChars(s, label);
    if (field.maxLength && s.length > field.maxLength) throw new Error(`${label} supera ${field.maxLength} caratteri.`);
    if (field.key === 'slackWebhookUrl' && s) {
      validateUrlString(s, { requireHttps: true, label });
    }
    return s;
  }
  // string
  const s = String(rawValue ?? '').trim();
  noControlChars(s, label);
  if (field.maxLength && s.length > field.maxLength) throw new Error(`${label} supera ${field.maxLength} caratteri.`);
  if (field.key === 'appDbUri' && s) {
    if (!/^mongodb(\+srv)?:\/\//i.test(s)) {
      throw new Error(`${label}: deve iniziare con mongodb:// o mongodb+srv://.`);
    }
    if (!fromEnv && hasUriPassword(s)) {
      throw new Error(`${label}: per sicurezza non salvare password dentro app-settings.json; imposta CODEDB_APP_DB_URI nel file .env.`);
    }
  }
  if (field.key === 'allowedOrigins' && s) {
    for (const part of s.split(',').map(x => x.trim()).filter(Boolean)) {
      validateUrlString(part, { noCredentialsOrQuery: true, label: `${label} (${part})` });
    }
  }
  return s;
}

function validateValues(values, { allowEnvUriPassword = false, envAppDbUri = '' } = {}) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('Impostazioni dell’applicazione non valide: serve un oggetto.');
  }
  const normalized = {};
  for (const [key, val] of Object.entries(values)) {
    const field = BY_KEY.get(key);
    if (!field) throw new Error(`Impostazione sconosciuta: ${key}.`);
    if (field.type === 'secret_boot' || field.type === 'secret_runtime') {
      throw new Error(`Il campo segreto ${key} non può essere salvato come valore in chiaro.`);
    }
    normalized[key] = validateField(field, val, { fromEnv: allowEnvUriPassword && key === 'appDbUri' });
  }
  const merged = { ...DEFAULTS, ...normalized };
  if (Object.keys(values).length === Object.keys(DEFAULTS).length || Object.hasOwn(values, 'host') || Object.hasOwn(values, 'publicBind')) {
    const bind = String(merged.publicBind || '').trim() || String(merged.host || '127.0.0.1').trim();
    if (fuoriDalLoopback(bind)) {
      if (!merged.trustProxyTls) {
        throw new Error(`Esposizione fuori dal loopback (${bind}): attiva «Reverse proxy HTTPS fidato» (CODEDB_TRUST_PROXY_TLS) per evitare che l’avvio venga rifiutato.`);
      }
      if (!merged.rbac && !merged.allowUnauthenticatedNetwork) {
        throw new Error(`Esposizione fuori dal loopback (${bind}): attiva «Attiva controllo accessi RBAC» oppure «Consenti esposizione in rete senza RBAC», altrimenti il server non si avvierà.`);
      }
    }
  }
  if (merged.rbac) {
    const effectiveUri = String(merged.appDbUri || envAppDbUri || '').trim();
    if (!effectiveUri) {
      throw new Error('Con RBAC attivo è necessario indicare l’URI MongoDB del control plane (CODEDB_APP_DB_URI).');
    }
  }
  if (merged.entitlement === 'external' && !String(merged.billingUrl || '').trim()) {
    throw new Error('Con modalità diritti «Esterno» è necessario specificare l’endpoint del servizio billing (CODEDB_BILLING_URL).');
  }
  if (merged.maxImportBytes > merged.maxImportTotalBytes) {
    throw new Error('La dimensione massima di un singolo file di import non può superare lo spazio complessivo degli upload.');
  }
  if (merged.maxImportUploadsPerOwner > merged.maxImportUploads) {
    throw new Error('Il limite di upload import per tenant non può superare il limite globale.');
  }
  if (merged.maxArtifactDocBytes > merged.maxArtifactEnvelopeBytes) {
    throw new Error('La dimensione massima di un documento in artefatto non può superare il limite della riga JSONL.');
  }
  if (merged.artefattiMaxBlocco > merged.artefattiMaxBytes) {
    throw new Error('La dimensione di un blocco di upload artefatti non può superare la dimensione massima dell’artefatto.');
  }
  return normalized;
}

function parseBoolEnv(raw, envKey) {
  const s = String(raw).trim().toLowerCase();
  if (['true', '1', 'on'].includes(s)) return true;
  if (['false', '0', 'off'].includes(s)) return false;
  throw new Error(`${envKey}: usare true/false, on/off oppure 1/0.`);
}

function parseEnvOverrides(env = {}) {
  const values = {};
  const secretValues = {};
  const overrides = {};
  for (const field of FIELDS) {
    const raw = env[field.envKey];
    if (raw == null || raw === '') continue;
    overrides[field.key] = field.envKey;
    if (field.type === 'secret_boot' || field.type === 'secret_runtime') {
      secretValues[field.key] = validateField(field, String(raw), { fromEnv: true });
      continue;
    }
    if (field.type === 'boolean') {
      values[field.key] = parseBoolEnv(raw, field.envKey);
    } else if (field.type === 'integer') {
      const str = String(raw).trim();
      const num = /^\d+$/.test(str) ? Number(str) : NaN;
      values[field.key] = validateField(field, num, { fromEnv: true });
    } else {
      values[field.key] = validateField(field, String(raw), { fromEnv: true });
    }
  }
  return { values, secretValues, overrides };
}

function formatEnvValue(field, value) {
  if (field.type === 'boolean') {
    if (field.envFormat === 'on_off') return value ? 'on' : 'off';
    if (field.envFormat === 'true_false') return value ? 'true' : 'false';
    return value ? '1' : '0';
  }
  return String(value ?? '');
}

/**
 * Legge la sola porta salvata da app-settings.json (usata da electron-main.js prima dell'avvio del server).
 */
function readBootstrapPort(filePath) {
  if (!filePath) return null;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const port = data?.values?.port;
    if (Number.isInteger(port) && port >= 0 && port <= 65535) return port;
  } catch { /* file assente o non valido: usa fallback */ }
  return null;
}

function createAppSettings({ filePath, env = {} }) {
  if (!filePath) throw new Error('Percorso delle impostazioni dell’applicazione mancante.');
  const fromEnv = parseEnvOverrides(env);
  let saved = { ...DEFAULTS };
  let savedSecrets = {}; // { [key]: 'ENC:...' }
  let revision = 0;
  let vaultRef = null;

  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (data.version !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 0) {
      throw new Error('Versione o revisione non valida.');
    }
    const cleanValues = validateValues({ ...DEFAULTS, ...(data.values || {}) }, { envAppDbUri: fromEnv.values.appDbUri || '' });
    saved = { ...DEFAULTS, ...cleanValues };
    if (data.secrets && typeof data.secrets === 'object' && !Array.isArray(data.secrets)) {
      for (const [k, v] of Object.entries(data.secrets)) {
        const field = BY_KEY.get(k);
        if (field && field.type === 'secret_runtime' && typeof v === 'string' && v.startsWith('ENC:')) {
          savedSecrets[k] = v;
        }
      }
    }
    revision = data.revision;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error(`Impossibile caricare le impostazioni dell’applicazione: ${err.message}`, { cause: err });
    }
  }

  let effective = Object.freeze({ ...DEFAULTS, ...saved, ...fromEnv.values });

  // Fotografia dei valori di avvio per le chiavi che richiedono riavvio.
  const bootSnapshot = Object.freeze(
    Object.fromEntries([...RESTART_KEYS].map(k => [k, effective[k]])),
  );

  let queue = Promise.resolve();
  let applyError = null;
  const listeners = new Set();

  function attachVault(vault) {
    vaultRef = vault || null;
  }

  function decryptRuntimeSecret(key) {
    if (fromEnv.overrides[key]) return fromEnv.secretValues[key] || '';
    const enc = savedSecrets[key];
    if (!enc) return '';
    if (!vaultRef) return '';
    try {
      const dec = vaultRef.decryptSecret(enc);
      return typeof dec === 'string' && !dec.startsWith('ENC:') ? dec : '';
    } catch {
      return '';
    }
  }

  function isVaultLocked() {
    if (!vaultRef) return true;
    if (typeof vaultRef.stato === 'function') return !!vaultRef.stato().locked;
    if (typeof vaultRef.status === 'function') return !!vaultRef.status().locked;
    return true;
  }

  function computeSecretStatus() {
    const out = {};
    const locked = isVaultLocked();
    for (const field of FIELDS) {
      if (field.type !== 'secret_runtime' && field.type !== 'secret_boot') continue;
      if (fromEnv.overrides[field.key]) { out[field.key] = 'env'; continue; }
      if (field.type === 'secret_boot') { out[field.key] = 'unset'; continue; }
      if (!savedSecrets[field.key]) { out[field.key] = 'unset'; continue; }
      if (locked) { out[field.key] = 'locked'; continue; }
      const plain = decryptRuntimeSecret(field.key);
      out[field.key] = plain ? 'saved' : 'locked';
    }
    return out;
  }

  function computePendingRestartKeys() {
    const pending = [];
    for (const key of RESTART_KEYS) {
      if (effective[key] !== bootSnapshot[key]) pending.push(key);
    }
    return pending;
  }

  function uiValues() {
    const out = { ...effective };
    if (fromEnv.overrides.appDbUri && out.appDbUri) {
      out.appDbUri = maskMongoUri(out.appDbUri);
    }
    return out;
  }

  function uiSaved() {
    return { ...saved };
  }

  function snapshot() {
    return {
      values: uiValues(),
      saved: uiSaved(),
      overrides: { ...fromEnv.overrides },
      secretStatus: computeSecretStatus(),
      pendingRestartKeys: computePendingRestartKeys(),
      revision,
      applied: applyError === null,
      applyError,
    };
  }

  const ZERO_MEANS_UNLIMITED = new Set(['maxSubusers', 'artefattiQuotaBytes', 'artefattiRetentionMs', 'maxDecompressedBytes']);

  function toEnvMap({ includeRestartKeys = true, onlyChanged = true } = {}) {
    const out = {};
    for (const field of FIELDS) {
      if (!includeRestartKeys && field.restartRequired) continue;
      if (field.type === 'secret_boot') {
        if (fromEnv.overrides[field.key]) out[field.envKey] = fromEnv.secretValues[field.key];
        continue;
      }
      if (field.type === 'secret_runtime') {
        const val = decryptRuntimeSecret(field.key);
        if (val) out[field.envKey] = val;
        continue;
      }
      const val = effective[field.key];
      if (onlyChanged && !fromEnv.overrides[field.key] && val === field.default) continue;
      if (ZERO_MEANS_UNLIMITED.has(field.key) && val === 0 && !fromEnv.overrides[field.key]) {
        out[field.envKey] = '';
        continue;
      }
      out[field.envKey] = formatEnvValue(field, val);
    }
    return out;
  }

  async function update({ values = {}, secretUpdates = {}, clearSecrets = [] } = {}, expectedRevision) {
    const operation = queue.then(async () => {
      if (expectedRevision !== revision) {
        throw new Error('Le impostazioni sono state modificate da un’altra sessione. Ricaricale prima di salvare.');
      }
      if (!values || typeof values !== 'object' || Array.isArray(values)) {
        throw new Error('Dati impostazioni non validi.');
      }
      if (!secretUpdates || typeof secretUpdates !== 'object' || Array.isArray(secretUpdates)) {
        throw new Error('Aggiornamento segreti non valido.');
      }
      if (!Array.isArray(clearSecrets)) {
        throw new Error('Elenco rimozione segreti non valido.');
      }

      for (const [key, val] of Object.entries(values)) {
        const field = BY_KEY.get(key);
        if (!field) throw new Error(`Impostazione sconosciuta: ${key}.`);
        if (fromEnv.overrides[key]) {
          const currentUi = key === 'appDbUri' ? maskMongoUri(effective[key]) : effective[key];
          if (val !== currentUi && val !== effective[key]) {
            throw new Error(`${field.label} è imposto da ${fromEnv.overrides[key]}: modifica la configurazione del server e riavvialo.`);
          }
        }
      }

      const editable = Object.fromEntries(
        Object.entries(values).filter(([key]) => !fromEnv.overrides[key]),
      );
      const nextSaved = { ...saved, ...validateValues({ ...saved, ...editable }, { envAppDbUri: fromEnv.values.appDbUri || '' }) };
      const nextEffective = Object.freeze(validateValues({ ...DEFAULTS, ...nextSaved, ...fromEnv.values }, { allowEnvUriPassword: true, envAppDbUri: fromEnv.values.appDbUri || '' }));

      // Gestione segreti a runtime (cifrati con Vault).
      const nextSecrets = { ...savedSecrets };
      for (const key of clearSecrets) {
        const field = BY_KEY.get(key);
        if (!field || field.type !== 'secret_runtime') throw new Error(`Impossibile rimuovere il segreto ${key}.`);
        if (fromEnv.overrides[key]) throw new Error(`${field.label} è imposto da ${fromEnv.overrides[key]}.`);
        delete nextSecrets[key];
      }
      for (const [key, rawSecret] of Object.entries(secretUpdates)) {
        const field = BY_KEY.get(key);
        if (!field || field.type !== 'secret_runtime') throw new Error(`Campo segreto non valido: ${key}.`);
        if (fromEnv.overrides[key]) throw new Error(`${field.label} è imposto da ${fromEnv.overrides[key]}.`);
        const clean = validateField(field, rawSecret);
        if (!clean) { delete nextSecrets[key]; continue; }
        if (isVaultLocked()) {
          throw new Error('Per salvare questo segreto è necessario prima sbloccare il Vault delle connessioni.');
        }
        const enc = vaultRef.encryptSecret(clean);
        if (!enc || !String(enc).startsWith('ENC:')) {
          throw new Error('Cifratura del segreto con il Vault non riuscita.');
        }
        nextSecrets[key] = enc;
      }

      const changedKeys = [];
      for (const field of FIELDS) {
        if (field.type === 'secret_boot') continue;
        if (field.type === 'secret_runtime') {
          if (nextSecrets[field.key] !== savedSecrets[field.key]) changedKeys.push(field.key);
          continue;
        }
        if (nextEffective[field.key] !== effective[field.key]) changedKeys.push(field.key);
      }
      const restartRequiredKeys = changedKeys.filter(k => RESTART_KEYS.has(k));

      const nextRevision = revision + 1;
      const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      try {
        const handle = await fs.promises.open(temporary, 'wx', 0o600);
        try {
          const payload = { version: 1, revision: nextRevision, values: nextSaved, secrets: nextSecrets };
          await handle.writeFile(JSON.stringify(payload, null, 2) + '\n', 'utf8');
          await handle.sync();
        } finally { await handle.close(); }
        await fs.promises.rename(temporary, filePath);
      } finally {
        await fs.promises.unlink(temporary).catch(err => { if (err.code !== 'ENOENT') throw err; });
      }

      saved = nextSaved;
      savedSecrets = nextSecrets;
      effective = nextEffective;
      revision = nextRevision;

      const failures = [];
      for (const listener of listeners) {
        try { await listener(effective, { changedKeys, restartRequiredKeys }); }
        catch (err) { failures.push(err.message || String(err)); }
      }
      applyError = failures.length
        ? `Impostazioni salvate, applicazione incompleta: ${failures.join('; ')}. Riprova il salvataggio o riavvia CodeDB.`
        : null;

      return { ...snapshot(), changedKeys, restartRequiredKeys };
    });
    queue = operation.catch(() => {});
    return operation;
  }

  function exportEnv() {
    const lines = [];
    let count = 0;
    let lastHeader = '';
    for (const field of FIELDS) {
      let line = null;
      if (field.type === 'secret_boot' || field.type === 'secret_runtime') {
        const hasValue = !!fromEnv.overrides[field.key] || !!savedSecrets[field.key];
        if (hasValue) {
          line = `# ${field.envKey}=<inserisci_qui_il_segreto>`;
        }
      } else {
        const current = effective[field.key];
        if (current !== field.default) {
          if (field.key === 'appDbUri' && hasUriPassword(current)) {
            line = `# ${field.envKey}=${maskMongoUri(current)}`;
          } else {
            line = `${field.envKey}=${formatEnvValue(field, current)}`;
          }
        }
      }
      if (!line) continue;
      const tabObj = TABS.find(t => t.id === field.tab);
      const header = `# --- ${tabObj ? tabObj.label : field.tab} / ${field.group} ---`;
      if (header !== lastHeader) {
        if (lines.length) lines.push('');
        lines.push(header);
        lastHeader = header;
      }
      lines.push(line);
      count++;
    }
    return {
      content: lines.length ? `${lines.join('\n')}\n` : '',
      count,
      filename: '.env',
    };
  }

  function schemaMetadata() {
    return {
      tabs: TABS,
      fields: FIELDS.map(f => ({
        key: f.key,
        envKey: f.envKey,
        tab: f.tab,
        group: f.group,
        label: f.label,
        hint: f.hint,
        type: f.type,
        default: f.default,
        min: f.min,
        max: f.max,
        enumValues: f.enumValues,
        enumLabels: f.enumLabels,
        unit: f.unit || null,
        restartRequired: !!f.restartRequired,
        placeholder: f.placeholder || '',
      })),
    };
  }

  return {
    get: () => effective,
    snapshot,
    update,
    exportEnv,
    toEnvMap,
    attachVault,
    schemaMetadata,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

module.exports = {
  createAppSettings,
  readBootstrapPort,
  FIELDS,
  TABS,
  DEFAULTS,
  RESTART_KEYS,
  maskMongoUri,
  hasUriPassword,
  validateValues,
};
