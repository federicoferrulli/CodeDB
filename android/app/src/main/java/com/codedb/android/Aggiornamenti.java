package com.codedb.android;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.ConnectivityManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Controller nativo per gli aggiornamenti in-app Android da GitHub Releases.
 * Esegue controllo, download, verifica SHA-256 + firma APK e avvio installer
 * su un worker dedicato, notificando lo stato alla UI WebView via CodeDBShell.
 */
final class Aggiornamenti {
    private static final String PREFS = "aggiornamenti";
    private static final String KEY_INCLUDI_BETA = "includi_beta";
    private static final String KEY_ULTIMO_CHECK = "ultimo_check_ms";
    private static final String KEY_IGNORATA = "versione_ignorata";
    private static final long INTERVALLO_CHECK_MS = 24L * 60L * 60L * 1000L;
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 30000;
    private static final int MAX_REDIRECTS = 5;
    private static final Pattern TAG_IN_URL = Pattern.compile("/releases/download/([^/]+)/");

    private final Activity activity;
    private final Context app;
    private final Consumer<JSONObject> emitter;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean annullato = new AtomicBoolean(false);
    private volatile boolean distrutto;

    private String stato = "inattivo";
    private AggiornamentiLogica.Manifest disponibile;
    private File apkPronto;
    private int progresso;
    private long scaricati;
    private long totale;
    private String errore;
    private boolean manuale;
    private boolean inAttesaPermesso;

    Aggiornamenti(Activity activity, Consumer<JSONObject> emitter) {
        this.activity = activity;
        this.app = activity.getApplicationContext();
        this.emitter = emitter;
    }

    /** Elimina eventuali APK residui dalla cache privata all'avvio dell'app. */
    static void pulisciCache(Context context) {
        File dir = new File(context.getCacheDir(), "updates");
        if (!dir.isDirectory()) return;
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.isFile()) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private SharedPreferences prefs() {
        return app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private boolean isBuildDebug() {
        return BuildConfig.DEBUG || app.getPackageName().endsWith(".debug");
    }

    private boolean includiBeta() {
        SharedPreferences p = prefs();
        if (!p.contains(KEY_INCLUDI_BETA)) {
            return AggiornamentiLogica.versioneDiPreRelease(BuildConfig.VERSION_NAME);
        }
        return p.getBoolean(KEY_INCLUDI_BETA, false);
    }

    private boolean isReteAConsumo() {
        try {
            ConnectivityManager cm = (ConnectivityManager) app.getSystemService(Context.CONNECTIVITY_SERVICE);
            return cm != null && cm.isActiveNetworkMetered();
        } catch (Exception ignored) {
            return false;
        }
    }

    void gestisciComando(JSONObject command) {
        if (distrutto || command == null) return;
        String op = command.optString("op", "");
        switch (op) {
            case "update:state":
                notificaStato();
                break;
            case "update:check":
                avviaControllo(command.optBoolean("manuale", true));
                break;
            case "update:setChannel": {
                boolean beta = command.optBoolean("includiBeta", false);
                prefs().edit().putBoolean(KEY_INCLUDI_BETA, beta).remove(KEY_IGNORATA).apply();
                if ("disponibile".equals(stato) || "aggiornato".equals(stato) || "errore".equals(stato)) {
                    stato = "inattivo";
                    disponibile = null;
                    apkPronto = null;
                    errore = null;
                }
                notificaStato();
                break;
            }
            case "update:ignore": {
                String v = command.optString("version", "").trim();
                if (!v.isEmpty()) prefs().edit().putString(KEY_IGNORATA, v).apply();
                if ("disponibile".equals(stato)) {
                    stato = "inattivo";
                    errore = null;
                }
                notificaStato();
                break;
            }
            case "update:download":
                avviaDownload();
                break;
            case "update:cancel":
                annullato.set(true);
                break;
            case "update:install":
                avviaInstallazione();
                break;
            default:
                break;
        }
    }

    void onResume() {
        if (distrutto || !inAttesaPermesso) return;
        inAttesaPermesso = false;
        if (Build.VERSION.SDK_INT >= 26 && app.getPackageManager().canRequestPackageInstalls()) {
            avviaInstallazione();
        } else {
            stato = apkPronto != null && apkPronto.isFile() ? "pronto" : "disponibile";
            errore = "Permesso «Installa app sconosciute» non concesso. Puoi riprovare quando vuoi.";
            notificaStato();
        }
    }

    void distruggi() {
        distrutto = true;
        annullato.set(true);
        executor.shutdownNow();
    }

    private synchronized void avviaControllo(boolean isManuale) {
        if ("controllo".equals(stato) || "download".equals(stato) || "verifica".equals(stato)) {
            notificaStato();
            return;
        }
        if (isBuildDebug()) {
            if (!isManuale) return;
            stato = "non_supportato_debug";
            manuale = true;
            errore = "Questa è una build di sviluppo (.debug): l'aggiornamento diretto richiede una versione firmata di CodeDB.";
            notificaStato();
            return;
        }
        long now = System.currentTimeMillis();
        if (!isManuale) {
            long ultimo = prefs().getLong(KEY_ULTIMO_CHECK, 0L);
            if (now - ultimo < INTERVALLO_CHECK_MS) return;
        }
        manuale = isManuale;
        stato = "controllo";
        errore = null;
        progresso = 0;
        scaricati = 0;
        totale = 0;
        notificaStato();

        final boolean beta = includiBeta();
        executor.execute(() -> {
            try {
                AggiornamentiLogica.Manifest trovato = cercaManifest(beta);
                prefs().edit().putLong(KEY_ULTIMO_CHECK, System.currentTimeMillis()).apply();
                if (trovato != null && AggiornamentiLogica.eAggiornamentoValido(trovato, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE, beta)) {
                    String ignorata = prefs().getString(KEY_IGNORATA, "");
                    if (!isManuale && trovato.version.equals(ignorata)) {
                        stato = "inattivo";
                        disponibile = trovato;
                        notificaStato();
                        return;
                    }
                    disponibile = trovato;
                    apkPronto = null;
                    stato = "disponibile";
                } else {
                    disponibile = null;
                    apkPronto = null;
                    stato = isManuale ? "aggiornato" : "inattivo";
                }
            } catch (Exception ex) {
                if (isManuale) {
                    stato = "errore";
                    errore = "Impossibile controllare gli aggiornamenti: " + ex.getMessage();
                } else {
                    stato = "inattivo";
                }
            }
            notificaStato();
        });
    }

    private AggiornamentiLogica.Manifest cercaManifest(boolean beta) throws IOException {
        if (!beta) {
            HttpResult res = httpGet(AggiornamentiLogica.LATEST_MANIFEST_URL);
            if (res.status == 404) return null;
            if (res.status != 200) throw new IOException("Risposta GitHub HTTP " + res.status);
            String tag = estraiTagDaUrl(res.finalUrl);
            return AggiornamentiLogica.parsaManifest(res.body, tag);
        }
        HttpResult atom = httpGet(AggiornamentiLogica.ATOM_URL);
        if (atom.status != 200) throw new IOException("Feed release non raggiungibile (HTTP " + atom.status + ")");
        List<String> tags = AggiornamentiLogica.estraiTagCandidatiDaAtom(atom.body, true);
        int tentativi = 0;
        for (String tag : tags) {
            if (AggiornamentiLogica.confrontaVersioni(tag, BuildConfig.VERSION_NAME) <= 0) break;
            if (++tentativi > 5) break;
            HttpResult res = httpGet(AggiornamentiLogica.urlManifestPerTag(tag));
            if (res.status == 404) continue; // Es. beta di prova non firmata senza manifest Android.
            if (res.status != 200) throw new IOException("Manifest non leggibile (HTTP " + res.status + ")");
            return AggiornamentiLogica.parsaManifest(res.body, tag);
        }
        return null;
    }

    private static String estraiTagDaUrl(String url) {
        if (url == null) return null;
        Matcher m = TAG_IN_URL.matcher(url);
        return m.find() ? m.group(1) : null;
    }

    private synchronized void avviaDownload() {
        if (disponibile == null) return;
        if ("download".equals(stato) || "verifica".equals(stato)) return;
        if (apkPronto != null && apkPronto.isFile() && apkPronto.length() == disponibile.size) {
            stato = "pronto";
            notificaStato();
            return;
        }
        final AggiornamentiLogica.Manifest target = disponibile;
        annullato.set(false);
        stato = "download";
        errore = null;
        progresso = 0;
        scaricati = 0;
        totale = target.size;
        notificaStato();

        executor.execute(() -> {
            File dir = new File(app.getCacheDir(), "updates");
            if (!dir.exists() && !dir.mkdirs()) {
                fallisci("Impossibile creare la cartella temporanea per l'aggiornamento.");
                return;
            }
            pulisciCache(app);
            File tmp = new File(dir, target.apk + ".tmp");
            File finale = new File(dir, target.apk);
            HttpURLConnection conn = null;
            try {
                conn = apriConnessioneSicura(target.downloadUrl);
                int code = conn.getResponseCode();
                if (code != 200) throw new IOException("Download APK non riuscito (HTTP " + code + ").");
                long contentLen = conn.getContentLengthLong();
                if (contentLen > 0) totale = contentLen;
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                long letti = 0;
                long ultimoInvio = 0;
                try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(tmp)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        if (annullato.get() || distrutto) {
                            throw new InterruptedException("Download annullato.");
                        }
                        out.write(buf, 0, n);
                        md.update(buf, 0, n);
                        letti += n;
                        if (letti > AggiornamentiLogica.MAX_APK_BYTES) {
                            throw new IOException("Il file scaricato supera il limite massimo consentito.");
                        }
                        long ora = System.currentTimeMillis();
                        if (ora - ultimoInvio >= 200) {
                            scaricati = letti;
                            progresso = totale > 0 ? (int) Math.min(100, (letti * 100L) / totale) : 0;
                            ultimoInvio = ora;
                            notificaStato();
                        }
                    }
                }
                scaricati = letti;
                progresso = 100;
                stato = "verifica";
                notificaStato();

                if (letti != target.size) {
                    throw new IOException("Dimensione dell'APK diversa da quella attesa (" + letti + " vs " + target.size + " byte).");
                }
                String actualSha = AggiornamentiLogica.bytesToHex(md.digest());
                if (!target.sha256.equals(actualSha)) {
                    throw new IOException("Verifica SHA-256 fallita: l'APK scaricato non corrisponde al manifest ufficiale.");
                }
                verificaPacchettoApk(tmp, target);
                if (finale.exists() && !finale.delete()) {
                    throw new IOException("Impossibile sostituire il pacchetto precedente in cache.");
                }
                if (!tmp.renameTo(finale)) {
                    throw new IOException("Impossibile preparare il pacchetto per l'installazione.");
                }
                apkPronto = finale;
                stato = "pronto";
                errore = null;
                notificaStato();
            } catch (InterruptedException canceled) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
                stato = "disponibile";
                progresso = 0;
                scaricati = 0;
                errore = null;
                notificaStato();
            } catch (Exception ex) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
                fallisci(ex.getMessage() != null ? ex.getMessage() : "Errore durante il download dell'aggiornamento.");
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    private void verificaPacchettoApk(File apkFile, AggiornamentiLogica.Manifest target) throws IOException {
        PackageManager pm = app.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo archivio = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), flags);
        if (archivio == null) {
            throw new IOException("Il file scaricato non è un pacchetto APK valido.");
        }
        if (!app.getPackageName().equals(archivio.packageName)) {
            throw new IOException("ID applicazione dell'APK non corrispondente (" + archivio.packageName + ").");
        }
        long archiveCode = Build.VERSION.SDK_INT >= 28 ? archivio.getLongVersionCode() : archivio.versionCode;
        if (archiveCode <= BuildConfig.VERSION_CODE || archiveCode != target.versionCode) {
            throw new IOException("VersionCode dell'APK non valido per l'aggiornamento.");
        }
        try {
            PackageInfo installato = pm.getPackageInfo(app.getPackageName(), flags);
            Set<String> firmeInstallate = estraiFirmeSha256(installato);
            Set<String> firmeArchivio = estraiFirmeSha256(archivio);
            if (firmeInstallate.isEmpty() || !firmeInstallate.equals(firmeArchivio)) {
                throw new IOException("La firma crittografica dell'APK non coincide con quella dell'app installata.");
            }
        } catch (PackageManager.NameNotFoundException e) {
            throw new IOException("Impossibile verificare la firma dell'app installata.", e);
        }
    }

    @SuppressWarnings("deprecation")
    private static Set<String> estraiFirmeSha256(PackageInfo info) throws IOException {
        Set<String> result = new HashSet<>();
        Signature[] sigs = null;
        if (Build.VERSION.SDK_INT >= 28) {
            SigningInfo si = info.signingInfo;
            if (si != null) {
                sigs = si.hasMultipleSigners() ? si.getApkContentsSigners() : si.getSigningCertificateHistory();
            }
        } else {
            sigs = info.signatures;
        }
        if (sigs == null) return result;
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            for (Signature sig : sigs) {
                if (sig != null) result.add(AggiornamentiLogica.bytesToHex(md.digest(sig.toByteArray())));
            }
        } catch (Exception e) {
            throw new IOException("Errore nel calcolo della firma APK.", e);
        }
        return result;
    }

    private void avviaInstallazione() {
        if (apkPronto == null || !apkPronto.isFile()) {
            fallisci("Pacchetto di aggiornamento non trovato in cache. Ripeti il download.");
            return;
        }
        if (Build.VERSION.SDK_INT >= 26 && !app.getPackageManager().canRequestPackageInstalls()) {
            inAttesaPermesso = true;
            stato = "permesso_richiesto";
            errore = null;
            notificaStato();
            Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + app.getPackageName()));
            try {
                activity.startActivity(settings);
            } catch (Exception ex) {
                inAttesaPermesso = false;
                fallisci("Impossibile aprire le impostazioni di sistema per «Installa app sconosciute».");
            }
            return;
        }
        try {
            Uri uri = FileProvider.getUriForFile(app, app.getPackageName() + ".aggiornamenti", apkPronto);
            Intent install = new Intent(Intent.ACTION_VIEW);
            install.setDataAndType(uri, "application/vnd.android.package-archive");
            install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(install);
            stato = "installazione";
            errore = null;
            notificaStato();
        } catch (Exception ex) {
            fallisci("Impossibile avviare l'installer Android: " + ex.getMessage());
        }
    }

    private void fallisci(String msg) {
        stato = "errore";
        errore = msg;
        notificaStato();
    }

    private static final class HttpResult {
        final int status;
        final String body;
        final String finalUrl;
        HttpResult(int status, String body, String finalUrl) {
            this.status = status;
            this.body = body;
            this.finalUrl = finalUrl;
        }
    }

    private static HttpResult httpGet(String url) throws IOException {
        HttpURLConnection conn = apriConnessioneSicura(url);
        try {
            int code = conn.getResponseCode();
            String finalUrl = conn.getURL().toString();
            if (code != 200) return new HttpResult(code, "", finalUrl);
            try (InputStream in = conn.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[16384];
                int n;
                int total = 0;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > 2 * 1024 * 1024) throw new IOException("Risposta metadati troppo grande.");
                    out.write(buf, 0, n);
                }
                return new HttpResult(code, out.toString(StandardCharsets.UTF_8.name()), finalUrl);
            }
        } finally {
            conn.disconnect();
        }
    }

    private static HttpURLConnection apriConnessioneSicura(String startUrl) throws IOException {
        String current = startUrl;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (!AggiornamentiLogica.isHostConsentito(current)) {
                throw new IOException("Host non autorizzato per gli aggiornamenti: " + current);
            }
            HttpURLConnection conn = (HttpURLConnection) new URL(current).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("User-Agent", "CodeDB-Android/" + BuildConfig.VERSION_NAME);
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.trim().isEmpty()) {
                    throw new IOException("Redirect HTTP senza destinazione.");
                }
                current = URI.create(current).resolve(location.trim()).toString();
                continue;
            }
            return conn;
        }
        throw new IOException("Troppi redirect durante il collegamento a GitHub.");
    }

    private void notificaStato() {
        if (distrutto) return;
        try {
            JSONObject obj = new JSONObject();
            obj.put("version", BuildConfig.VERSION_NAME);
            obj.put("versionCode", BuildConfig.VERSION_CODE);
            obj.put("debug", isBuildDebug());
            obj.put("includiBeta", includiBeta());
            obj.put("stato", stato);
            obj.put("manuale", manuale);
            obj.put("progresso", progresso);
            obj.put("scaricati", scaricati);
            obj.put("totale", totale);
            obj.put("metered", isReteAConsumo());
            obj.put("releaseUrl", disponibile != null ? disponibile.releaseUrl : AggiornamentiLogica.RELEASES_BASE);
            if (disponibile != null) {
                JSONObject m = new JSONObject();
                m.put("version", disponibile.version);
                m.put("versionCode", disponibile.versionCode);
                m.put("prerelease", disponibile.prerelease);
                m.put("channel", disponibile.channel);
                m.put("apk", disponibile.apk);
                m.put("sha256", disponibile.sha256);
                m.put("size", disponibile.size);
                m.put("releaseDate", disponibile.releaseDate);
                m.put("tag", disponibile.tag);
                m.put("releaseUrl", disponibile.releaseUrl);
                obj.put("disponibile", m);
            }
            if (errore != null) obj.put("errore", errore);
            emitter.accept(obj);
        } catch (JSONException ignored) { }
    }
}
