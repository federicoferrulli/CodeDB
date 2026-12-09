package com.codedb.android;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;
import static org.junit.Assert.*;

public class AggiornamentiLogicaTest {
    private static final String SHA_VALIDO = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

    @Test public void whitelistHostConsenteSoloGithubHttps() {
        assertTrue(AggiornamentiLogica.isHostConsentito("https://github.com/federicoferrulli/CodeDB/releases.atom"));
        assertTrue(AggiornamentiLogica.isHostConsentito("https://objects.githubusercontent.com/github-production-release-asset/123"));
        assertTrue(AggiornamentiLogica.isHostConsentito("https://release-assets.githubusercontent.com/file.apk"));
        assertFalse(AggiornamentiLogica.isHostConsentito("http://github.com/federicoferrulli/CodeDB/releases"));
        assertFalse(AggiornamentiLogica.isHostConsentito("https://github.com.evil.test/file.apk"));
        assertFalse(AggiornamentiLogica.isHostConsentito("https://evil.test/file.apk"));
        assertFalse(AggiornamentiLogica.isHostConsentito("https://utente@github.com/file.apk"));
        assertFalse(AggiornamentiLogica.isHostConsentito("https://github.com:8443/file.apk"));
        assertFalse(AggiornamentiLogica.isHostConsentito(""));
        assertFalse(AggiornamentiLogica.isHostConsentito(null));
    }

    @Test public void confrontoSemVerGestisceBetaNumericheEStabili() {
        assertTrue(AggiornamentiLogica.confrontaVersioni("1.2.0", "1.2.0-beta.1") > 0);
        assertTrue(AggiornamentiLogica.confrontaVersioni("0.3.0-beta.10", "0.3.0-beta.9") > 0);
        assertTrue(AggiornamentiLogica.confrontaVersioni("0.3.0-beta.1", "0.3.0-beta") > 0);
        assertEquals(0, AggiornamentiLogica.confrontaVersioni("v1.0.0", "1.0.0"));
        assertTrue(AggiornamentiLogica.versioneDiPreRelease("0.3.0-beta.3"));
        assertFalse(AggiornamentiLogica.versioneDiPreRelease("1.0.0"));
        assertEquals("latest-android.json", AggiornamentiLogica.nomeManifestDaTag("v1.0.0"));
        assertEquals("beta-android.json", AggiornamentiLogica.nomeManifestDaTag("v0.3.0-beta.4"));
        assertEquals("rc-android.json", AggiornamentiLogica.nomeManifestDaTag("0.3.0-rc.1"));
    }

    @Test public void atomEstraeEOrdinaTagFiltrandoPreRelease() {
        String xml = "<feed>"
            + "<entry><link href=\"https://github.com/federicoferrulli/CodeDB/releases/tag/v0.3.0-beta.9\"/></entry>"
            + "<entry><link href=\"https://github.com/federicoferrulli/CodeDB/releases/tag/v0.3.0-beta.10\"/></entry>"
            + "<entry><link href=\"https://github.com/federicoferrulli/CodeDB/releases/tag/v0.2.0\"/></entry>"
            + "<entry><link href=\"https://github.com/federicoferrulli/CodeDB/releases/tag/non-semver\"/></entry>"
            + "</feed>";
        List<String> soloStabili = AggiornamentiLogica.estraiTagCandidatiDaAtom(xml, false);
        assertEquals(Arrays.asList("v0.2.0"), soloStabili);
        List<String> conBeta = AggiornamentiLogica.estraiTagCandidatiDaAtom(xml, true);
        assertEquals(Arrays.asList("v0.3.0-beta.10", "v0.3.0-beta.9", "v0.2.0"), conBeta);
    }

    @Test public void manifestValidoEValutazioneAggiornamento() throws Exception {
        String json = "{\"schemaVersion\":1,\"version\":\"0.3.0-beta.4\",\"versionCode\":42,\"prerelease\":true,"
            + "\"channel\":\"beta\",\"apk\":\"CodeDB-0.3.0-beta.4-android.apk\",\"sha256\":\"" + SHA_VALIDO + "\","
            + "\"size\":123456,\"releaseDate\":\"2026-12-09T20:00:00Z\"}";
        AggiornamentiLogica.Manifest m = AggiornamentiLogica.parsaManifest(json, "v0.3.0-beta.4");
        assertEquals("0.3.0-beta.4", m.version);
        assertEquals(42, m.versionCode);
        assertTrue(m.prerelease);
        assertEquals("https://github.com/federicoferrulli/CodeDB/releases/download/v0.3.0-beta.4/CodeDB-0.3.0-beta.4-android.apk", m.downloadUrl);

        assertTrue(AggiornamentiLogica.eAggiornamentoValido(m, "0.3.0-beta.3", 41, true));
        assertFalse("Beta non deve essere offerta sul canale stabile", AggiornamentiLogica.eAggiornamentoValido(m, "0.3.0-beta.3", 41, false));
        assertFalse("versionCode uguale non è aggiornabile su Android", AggiornamentiLogica.eAggiornamentoValido(m, "0.3.0-beta.3", 42, true));
        assertFalse("Stessa versione non va riproposta", AggiornamentiLogica.eAggiornamentoValido(m, "0.3.0-beta.4", 41, true));
    }

    @Test public void manifestMalformatoVieneRifiutato() {
        String[] invalidi = new String[] {
            "{\"schemaVersion\":2,\"version\":\"1.0.0\",\"versionCode\":2,\"prerelease\":false,\"apk\":\"a.apk\",\"sha256\":\"" + SHA_VALIDO + "\",\"size\":10}",
            "{\"schemaVersion\":1,\"version\":\"1.0.0\",\"versionCode\":0,\"prerelease\":false,\"apk\":\"a.apk\",\"sha256\":\"" + SHA_VALIDO + "\",\"size\":10}",
            "{\"schemaVersion\":1,\"version\":\"1.0.0\",\"versionCode\":2,\"prerelease\":true,\"apk\":\"a.apk\",\"sha256\":\"" + SHA_VALIDO + "\",\"size\":10}",
            "{\"schemaVersion\":1,\"version\":\"1.0.0\",\"versionCode\":2,\"prerelease\":false,\"apk\":\"../evil.apk\",\"sha256\":\"" + SHA_VALIDO + "\",\"size\":10}",
            "{\"schemaVersion\":1,\"version\":\"1.0.0\",\"versionCode\":2,\"prerelease\":false,\"apk\":\"a.exe\",\"sha256\":\"" + SHA_VALIDO + "\",\"size\":10}",
            "{\"schemaVersion\":1,\"version\":\"1.0.0\",\"versionCode\":2,\"prerelease\":false,\"apk\":\"a.apk\",\"sha256\":\"errato\",\"size\":10}",
            "{\"schemaVersion\":1,\"version\":\"1.0.0\",\"versionCode\":2,\"prerelease\":false,\"apk\":\"a.apk\",\"sha256\":\"" + SHA_VALIDO + "\",\"size\":0}"
        };
        for (String raw : invalidi) {
            try {
                AggiornamentiLogica.parsaManifest(raw, "v1.0.0");
                fail("Atteso rifiuto per manifest non valido: " + raw);
            } catch (IOException expected) {
                assertNotNull(expected.getMessage());
            }
        }
    }

    @Test public void sha256StreamCorrispondeAlDigestAtteso() throws Exception {
        String digest = AggiornamentiLogica.calcolaSha256(new ByteArrayInputStream("hello".getBytes(StandardCharsets.UTF_8)));
        assertEquals(SHA_VALIDO, digest);
    }
}
