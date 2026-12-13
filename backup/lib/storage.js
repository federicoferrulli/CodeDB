'use strict';

/* ---------------------------------------------------------------------------
 * Storage remoto opzionale per i file di backup: dopo il salvataggio locale
 * l'intera cartella del backup può essere caricata su S3, GCS o Azure Blob.
 *
 * Gli SDK cloud NON sono dipendenze del progetto: vengono caricati on-demand
 * e, se assenti, l'errore spiega quale pacchetto installare. Le credenziali
 * seguono i canali standard di ogni provider (variabili d'ambiente / file di
 * configurazione), mai argomenti della CLI.
 *   --storage s3://bucket/prefisso       (AWS_ACCESS_KEY_ID, AWS_REGION, ...)
 *   --storage gs://bucket/prefisso      (GOOGLE_APPLICATION_CREDENTIALS)
 *   --storage azure://container/prefisso (AZURE_STORAGE_CONNECTION_STRING)
 * ------------------------------------------------------------------------- */

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');

function parseStorage(spec) {
  if (!spec || spec === 'local') return null;
  const m = String(spec).match(/^(s3|gs|azure):\/\/([^/]+)\/?(.*)$/);
  if (!m) {
    throw new Error(`Destinazione storage non valida: "${spec}". Formati: s3://bucket/prefisso, gs://bucket/prefisso, azure://container/prefisso.`);
  }
  return { type: m[1], bucket: m[2], prefix: m[3].replace(/\/+$/, '') };
}

function requireOptional(pkg) {
  try {
    return require(pkg);
  } catch {
    throw new Error(`Modulo "${pkg}" non installato: esegui "npm install ${pkg}" per usare questo storage cloud.`);
  }
}

// Elenco ricorsivo dei file di una cartella, con percorso relativo POSIX
// (le chiavi degli object store usano sempre "/").
function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    // Un backup può arrivare da una sorgente non fidata. Non seguire link o
    // device speciali durante l'upload: altrimenti un symlink inserito nella
    // cartella fa esfiltrare un file arbitrario dell'host verso lo storage.
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      throw new Error(`Il backup contiene un link simbolico non caricabile: ${full}.`);
    }
    if (stat.isDirectory()) out.push(...listFiles(full, base));
    else if (stat.isFile()) out.push({ full, rel: path.relative(base, full).split(path.sep).join('/') });
    else throw new Error(`Il backup contiene un file speciale non caricabile: ${full}.`);
  }
  return out;
}

async function uploadS3(store, files, log, signal) {
  const { S3Client, PutObjectCommand } = requireOptional('@aws-sdk/client-s3');
  const client = new S3Client({});
  try { for (const f of files) {
    signal?.throwIfAborted();
    const Key = store.prefix ? `${store.prefix}/${f.rel}` : f.rel;
    const body = fs.createReadStream(f.full);
    try { await client.send(new PutObjectCommand({ Bucket: store.bucket, Key, Body: body }), { abortSignal: signal }); }
    finally { body.destroy(); }
    log.info(`Caricato su S3: s3://${store.bucket}/${Key}`);
  } } finally { client.destroy(); }
}

async function uploadGcs(store, files, log, signal) {
  const { Storage } = requireOptional('@google-cloud/storage');
  const bucket = new Storage().bucket(store.bucket);
  for (const f of files) {
    signal?.throwIfAborted();
    const destination = store.prefix ? `${store.prefix}/${f.rel}` : f.rel;
    await pipeline(fs.createReadStream(f.full), bucket.file(destination).createWriteStream(), { signal });
    log.info(`Caricato su GCS: gs://${store.bucket}/${destination}`);
  }
}

async function uploadAzure(store, files, log, signal, env = process.env) {
  const { BlobServiceClient } = requireOptional('@azure/storage-blob');
  const cs = env.AZURE_STORAGE_CONNECTION_STRING;
  if (!cs) throw new Error('Variabile AZURE_STORAGE_CONNECTION_STRING mancante per lo storage Azure.');
  const container = BlobServiceClient.fromConnectionString(cs).getContainerClient(store.bucket);
  for (const f of files) {
    signal?.throwIfAborted();
    const name = store.prefix ? `${store.prefix}/${f.rel}` : f.rel;
    await container.getBlockBlobClient(name).uploadFile(f.full, { abortSignal: signal });
    log.info(`Caricato su Azure: ${store.bucket}/${name}`);
  }
}

// Carica l'intera cartella del backup sullo storage remoto, mantenendo la
// struttura relativa sotto un prefisso che include l'id del backup.
async function uploadBackupDir(store, backupDir, log, { signal, env = process.env } = {}) {
  if (!store) return;
  signal?.throwIfAborted();
  // Il manifest si pubblica per ultimo: una copia remota interrotta non appare completa.
  const files = listFiles(backupDir).sort((a, b) => Number(a.rel === 'manifest.json') - Number(b.rel === 'manifest.json'));
  const withId = { ...store, prefix: [store.prefix, path.basename(backupDir)].filter(Boolean).join('/') };
  log.info(`Upload di ${files.length} file su ${store.type}://${store.bucket}/${withId.prefix} ...`);
  if (store.type === 's3') await uploadS3(withId, files, log, signal);
  else if (store.type === 'gs') await uploadGcs(withId, files, log, signal);
  else await uploadAzure(withId, files, log, signal, env);
}

module.exports = { parseStorage, uploadBackupDir, listFiles };
