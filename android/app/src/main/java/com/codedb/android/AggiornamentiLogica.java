package com.codedb.android;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Logica pura del self-updater Android: confronto SemVer, whitelist host GitHub,
 * parsing del feed Atom e validazione del manifest JSON. Nessuna dipendenza
 * dal runtime Android così è interamente verificabile con JUnit su JVM.
 */
final class AggiornamentiLogica {
    static final String REPO_OWNER = "federicoferrulli";
    static final String REPO_NAME = "CodeDB";
    static final String RELEASES_BASE = "https://github.com/" + REPO_OWNER + "/" + REPO_NAME + "/releases";
    static final String ATOM_URL = RELEASES_BASE + ".atom";
    static final String LATEST_MANIFEST_URL = RELEASES_BASE + "/latest/download/latest-android.json";
    static final long MAX_APK_BYTES = 512L * 1024 * 1024;

    private static final Set<String> ALLOWED_HOSTS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com"
    )));

    private static final Pattern SEMVER_CORE = Pattern.compile("^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?(?:\\+[0-9A-Za-z.-]+)?$");
    private static final Pattern SAFE_APK = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._+-]*\\.apk$");
    private static final Pattern SHA256_HEX = Pattern.compile("^[a-f0-9]{64}$");
    private static final Pattern ATOM_TAG_LINK = Pattern.compile("/releases/tag/([^\"'<>\\s/]+)");

    static final class Manifest {
        final String version;
        final int versionCode;
        final boolean prerelease;
        final String channel;
        final String apk;
        final String sha256;
        final long size;
        final String releaseDate;
        final String tag;
        final String downloadUrl;
        final String releaseUrl;

        Manifest(String version, int versionCode, boolean prerelease, String channel,
                 String apk, String sha256, long size, String releaseDate,
                 String tag, String downloadUrl, String releaseUrl) {
            this.version = version;
            this.versionCode = versionCode;
            this.prerelease = prerelease;
            this.channel = channel;
            this.apk = apk;
            this.sha256 = sha256;
            this.size = size;
            this.releaseDate = releaseDate;
            this.tag = tag;
            this.downloadUrl = downloadUrl;
            this.releaseUrl = releaseUrl;
        }
    }

    private AggiornamentiLogica() {}

    /** Consente esclusivamente HTTPS verso gli host ufficiali GitHub delle release. */
    static boolean isHostConsentito(String url) {
        if (url == null || url.isEmpty()) return false;
        try {
            URI uri = URI.create(url.trim());
            if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
            if (uri.getUserInfo() != null) return false;
            if (uri.getPort() != -1 && uri.getPort() != 443) return false;
            String host = uri.getHost();
            return host != null && ALLOWED_HOSTS.contains(host.toLowerCase(Locale.ROOT));
        } catch (Exception ignored) {
            return false;
        }
    }

    static boolean versioneDiPreRelease(String v) {
        if (v == null) return false;
        Matcher m = SEMVER_CORE.matcher(v.trim());
        return m.matches() && m.group(4) != null && !m.group(4).isEmpty();
    }

    static boolean isSemVerValida(String v) {
        return v != null && SEMVER_CORE.matcher(v.trim()).matches();
    }

    /** Confronto SemVer fedele a `confrontaVersioni` in electron-aggiornamenti.js. */
    static int confrontaVersioni(String a, String b) {
        Matcher ma = SEMVER_CORE.matcher(a == null ? "" : a.trim());
        Matcher mb = SEMVER_CORE.matcher(b == null ? "" : b.trim());
        if (!ma.matches() || !mb.matches()) return 0;
        for (int i = 1; i <= 3; i++) {
            int da = Integer.parseInt(ma.group(i));
            int db = Integer.parseInt(mb.group(i));
            if (da != db) return da > db ? 1 : -1;
        }
        String pa = ma.group(4) == null ? "" : ma.group(4);
        String pb = mb.group(4) == null ? "" : mb.group(4);
        if (pa.equals(pb)) return 0;
        if (pa.isEmpty()) return 1;
        if (pb.isEmpty()) return -1;
        String[] xa = pa.split("\\.");
        String[] xb = pb.split("\\.");
        int len = Math.max(xa.length, xb.length);
        for (int i = 0; i < len; i++) {
            if (i >= xa.length) return -1;
            if (i >= xb.length) return 1;
            boolean na = xa[i].matches("\\d+");
            boolean nb = xb[i].matches("\\d+");
            if (na && nb) {
                long va = Long.parseLong(xa[i]);
                long vb = Long.parseLong(xb[i]);
                if (va != vb) return va > vb ? 1 : -1;
            } else if (na) {
                return -1;
            } else if (nb) {
                return 1;
            } else {
                int cmp = xa[i].compareTo(xb[i]);
                if (cmp != 0) return cmp > 0 ? 1 : -1;
            }
        }
        return 0;
    }

    /** Nome del manifest Android associato a un tag (es. v0.3.0-beta.4 -> beta-android.json). */
    static String nomeManifestDaTag(String tag) {
        Matcher m = SEMVER_CORE.matcher(tag == null ? "" : tag.trim());
        if (!m.matches()) return "latest-android.json";
        String pre = m.group(4);
        if (pre == null || pre.isEmpty()) return "latest-android.json";
        String channel = pre.split("\\.")[0].toLowerCase(Locale.ROOT);
        if (!channel.matches("[a-z0-9]+")) return "latest-android.json";
        return channel + "-android.json";
    }

    static String urlManifestPerTag(String tag) {
        return RELEASES_BASE + "/download/" + tag + "/" + nomeManifestDaTag(tag);
    }

    /**
     * Estrae i tag SemVer dal feed `releases.atom` di GitHub, filtrando le
     * pre-release quando non richieste e ordinando dalla versione più recente.
     */
    static List<String> estraiTagCandidatiDaAtom(String atomXml, boolean includiPreRelease) {
        if (atomXml == null || atomXml.isEmpty()) return Collections.emptyList();
        Set<String> trovati = new LinkedHashSet<>();
        Matcher matcher = ATOM_TAG_LINK.matcher(atomXml);
        while (matcher.find()) {
            String tag = matcher.group(1);
            if (!isSemVerValida(tag)) continue;
            if (!includiPreRelease && versioneDiPreRelease(tag)) continue;
            trovati.add(tag);
        }
        List<String> ordinati = new ArrayList<>(trovati);
        ordinati.sort((a, b) -> confrontaVersioni(b, a));
        return ordinati;
    }

    /** Parser JSON stretto per un oggetto piatto chiave -> scalare (senza stub Android su JVM). */
    private static Map<String, Object> parseFlatJsonObject(String raw) throws IOException {
        if (raw == null) throw new IOException("Manifest Android vuoto.");
        final String s = raw.trim();
        final int len = s.length();
        if (len < 2 || s.charAt(0) != '{' || s.charAt(len - 1) != '}') {
            throw new IOException("Manifest Android JSON malformato.");
        }
        Map<String, Object> map = new HashMap<>();
        int[] idx = { 1 };
        while (true) {
            skipWs(s, idx);
            if (idx[0] >= len) throw new IOException("Manifest Android JSON incompleto.");
            if (s.charAt(idx[0]) == '}') {
                idx[0]++;
                skipWs(s, idx);
                if (idx[0] != len) throw new IOException("Caratteri extra nel manifest Android JSON.");
                return map;
            }
            if (!map.isEmpty()) {
                if (s.charAt(idx[0]) != ',') throw new IOException("Virgola attesa nel manifest Android JSON.");
                idx[0]++;
                skipWs(s, idx);
            }
            String key = readJsonString(s, idx);
            skipWs(s, idx);
            if (idx[0] >= len || s.charAt(idx[0]) != ':') throw new IOException("Due punti attesi nel manifest Android JSON.");
            idx[0]++;
            skipWs(s, idx);
            Object val = readJsonScalar(s, idx);
            map.put(key, val);
        }
    }

    private static void skipWs(String s, int[] idx) {
        while (idx[0] < s.length() && Character.isWhitespace(s.charAt(idx[0]))) idx[0]++;
    }

    private static String readJsonString(String s, int[] idx) throws IOException {
        if (idx[0] >= s.length() || s.charAt(idx[0]) != '"') throw new IOException("Stringa JSON attesa.");
        idx[0]++;
        StringBuilder sb = new StringBuilder();
        while (idx[0] < s.length()) {
            char c = s.charAt(idx[0]++);
            if (c == '"') return sb.toString();
            if (c == '\\') {
                if (idx[0] >= s.length()) throw new IOException("Escape JSON incompleto.");
                char e = s.charAt(idx[0]++);
                switch (e) {
                    case '"': case '\\': case '/': sb.append(e); break;
                    case 'b': sb.append('\b'); break;
                    case 'f': sb.append('\f'); break;
                    case 'n': sb.append('\n'); break;
                    case 'r': sb.append('\r'); break;
                    case 't': sb.append('\t'); break;
                    case 'u':
                        if (idx[0] + 4 > s.length()) throw new IOException("Escape Unicode JSON incompleto.");
                        sb.append((char) Integer.parseInt(s.substring(idx[0], idx[0] + 4), 16));
                        idx[0] += 4;
                        break;
                    default: throw new IOException("Escape JSON non valido.");
                }
            } else {
                sb.append(c);
            }
        }
        throw new IOException("Stringa JSON non terminata.");
    }

    private static Object readJsonScalar(String s, int[] idx) throws IOException {
        if (idx[0] >= s.length()) throw new IOException("Valore JSON mancante.");
        char c = s.charAt(idx[0]);
        if (c == '"') return readJsonString(s, idx);
        if (s.startsWith("true", idx[0])) { idx[0] += 4; return Boolean.TRUE; }
        if (s.startsWith("false", idx[0])) { idx[0] += 5; return Boolean.FALSE; }
        if (s.startsWith("null", idx[0])) { idx[0] += 4; return null; }
        int start = idx[0];
        if (c == '-') idx[0]++;
        while (idx[0] < s.length() && Character.isDigit(s.charAt(idx[0]))) idx[0]++;
        if (idx[0] == start || (idx[0] == start + 1 && c == '-')) {
            throw new IOException("Valore JSON non supportato nel manifest Android.");
        }
        try {
            return Long.parseLong(s.substring(start, idx[0]));
        } catch (NumberFormatException e) {
            throw new IOException("Numero JSON non valido nel manifest Android.", e);
        }
    }

    private static String optStr(Map<String, Object> m, String k, String def) {
        Object v = m.get(k);
        return v instanceof String ? ((String) v).trim() : def;
    }

    private static long optLong(Map<String, Object> m, String k, long def) {
        Object v = m.get(k);
        return v instanceof Number ? ((Number) v).longValue() : def;
    }

    private static boolean optBool(Map<String, Object> m, String k, boolean def) {
        Object v = m.get(k);
        return v instanceof Boolean ? (Boolean) v : def;
    }

    static Manifest parsaManifest(String rawJson, String tagHint) throws IOException {
        Map<String, Object> obj = parseFlatJsonObject(rawJson);
        if (optLong(obj, "schemaVersion", -1L) != 1L) {
            throw new IOException("Versione schema manifest Android non supportata.");
        }
        String version = optStr(obj, "version", "");
        if (!isSemVerValida(version)) {
            throw new IOException("Versione nel manifest Android non valida.");
        }
        long codeLong = optLong(obj, "versionCode", -1L);
        if (codeLong < 1L || codeLong > 2100000000L) {
            throw new IOException("versionCode nel manifest Android non valido.");
        }
        int versionCode = (int) codeLong;
        if (!(obj.get("prerelease") instanceof Boolean)) {
            throw new IOException("Flag prerelease mancante nel manifest Android.");
        }
        boolean prerelease = optBool(obj, "prerelease", false);
        if (prerelease != versioneDiPreRelease(version)) {
            throw new IOException("Flag prerelease incoerente nel manifest Android.");
        }
        String apk = optStr(obj, "apk", "");
        if (!SAFE_APK.matcher(apk).matches() || apk.contains("..")) {
            throw new IOException("Nome file APK non valido nel manifest Android.");
        }
        String sha256 = optStr(obj, "sha256", "").toLowerCase(Locale.ROOT);
        if (!SHA256_HEX.matcher(sha256).matches()) {
            throw new IOException("Checksum SHA-256 non valido nel manifest Android.");
        }
        long size = optLong(obj, "size", -1L);
        if (size <= 0 || size > MAX_APK_BYTES) {
            throw new IOException("Dimensione APK non valida nel manifest Android.");
        }
        String channel = optStr(obj, "channel", prerelease ? "beta" : "latest");
        String releaseDate = optStr(obj, "releaseDate", "");
        String tag = (tagHint != null && !tagHint.trim().isEmpty()) ? tagHint.trim() : ("v" + version);
        if (!isSemVerValida(tag)) {
            throw new IOException("Tag release non valido.");
        }
        String downloadUrl = RELEASES_BASE + "/download/" + tag + "/" + apk;
        String releaseUrl = RELEASES_BASE + "/tag/" + tag;
        if (!isHostConsentito(downloadUrl)) {
            throw new IOException("URL di download non consentito.");
        }
        return new Manifest(version, versionCode, prerelease, channel, apk, sha256, size, releaseDate, tag, downloadUrl, releaseUrl);
    }

    static boolean eAggiornamentoValido(Manifest manifest, String currentVersion, int currentVersionCode, boolean includiPreRelease) {
        if (manifest == null) return false;
        if (manifest.prerelease && !includiPreRelease) return false;
        if (manifest.versionCode <= currentVersionCode) return false;
        return confrontaVersioni(manifest.version, currentVersion) > 0;
    }

    static String calcolaSha256(InputStream in) throws IOException {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) != -1) md.update(buf, 0, n);
            return bytesToHex(md.digest());
        } catch (NoSuchAlgorithmException e) {
            throw new IOException("Algoritmo SHA-256 non disponibile.", e);
        }
    }

    static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        return sb.toString();
    }
}
