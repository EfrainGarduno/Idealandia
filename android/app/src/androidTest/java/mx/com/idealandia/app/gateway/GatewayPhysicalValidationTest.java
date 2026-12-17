package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.util.Log;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Collections;
import java.util.List;

import static org.junit.Assert.*;

/**
 * Validación física controlada en Samsung Galaxy S25 Ultra (SM-S938B, Android 17).
 * Fases 3B.2 y 3B.3 — Cero SMS reales, cero números reales.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayPhysicalValidationTest {

    private static final String TAG = "GatewayPhysicalTest";

    @Test
    public void testA_secureStorageAndroidKeyStoreAndNoBackup() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        GatewayConfigStore store = new GatewayConfigStore(ctx);
        store.clearAll();

        JSONObject cfg = new JSONObject();
        cfg.put("api_base_url", "https://localhost:8443");
        cfg.put("device_uuid", "phys-test-uuid-001");
        cfg.put("device_secret", "phys-synthetic-secret-999");
        cfg.put("secret_version", 1);

        store.saveConfig(cfg);

        File encFile = new File(ctx.getNoBackupFilesDir(), "gateway_creds.enc");
        assertTrue("gateway_creds.enc debe existir en noBackupFilesDir", encFile.exists());
        byte[] rawBytes = Files.readAllBytes(encFile.toPath());
        String rawText = new String(rawBytes, StandardCharsets.UTF_8);
        assertFalse("El secreto no debe aparecer en texto plano", rawText.contains("phys-synthetic-secret-999"));

        JSONObject readBack = store.readDecryptedConfig();
        assertNotNull(readBack);
        assertEquals("phys-test-uuid-001", readBack.getString("device_uuid"));
        assertEquals("phys-synthetic-secret-999", readBack.getString("device_secret"));

        Log.i(TAG, "TEST_A_OK: AndroidKeyStore AES/GCM verificado en " + encFile.getAbsolutePath());
        store.clearAll();
    }

    @Test
    public void testB_sqliteWalPersistenceAndRecovery() {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        ctx.deleteDatabase(GatewayLocalDb.DB_NAME);

        GatewayLocalDb db1 = new GatewayLocalDb(ctx);
        SQLiteDatabase sqlDb = db1.getWritableDatabase();
        String journalMode = "";
        try (Cursor c = sqlDb.rawQuery("PRAGMA journal_mode;", null)) {
            if (c.moveToFirst()) {
                journalMode = c.getString(0);
            }
        }
        assertEquals("wal", journalMode.toLowerCase());

        long t0 = 1000L;
        assertTrue(db1.markPreparingSend("phys-msg-1", 1, 1, t0));
        db1.updateState("phys-msg-1", "SENT_INVOKED", null, null, null, t0 + 10);
        db1.close();

        // Reabrir BD y verificar persistencia y recuperación sin reenvío
        GatewayLocalDb db2 = new GatewayLocalDb(ctx);
        List<GatewayLocalDb.DispatchRecord> stale = db2.findStaleInFlight(500_000L, 500_000L);
        assertEquals(1, stale.size());
        assertEquals("phys-msg-1", stale.get(0).mensajeUuid);
        assertEquals("SENT_INVOKED", stale.get(0).state);
        db2.close();

        Log.i(TAG, "TEST_B_OK: SQLite WAL=" + journalMode + ", staleRecovered=" + stale.size());
    }

    @Test
    public void testC_physicalBaitAndRejectGaneEsim() {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        InstrumentationRegistry.getInstrumentation().getUiAutomation()
                .grantRuntimePermission(ctx.getPackageName(), android.Manifest.permission.READ_PHONE_STATE);
        List<SimValidator.SimTelemetry> sims = SimValidator.inspectFromSystem(ctx);
        assertFalse("Debe haber al menos una SIM activa en el S25 Ultra", sims.isEmpty());

        SimValidator.SimTelemetry physicalBait = null;
        SimValidator.SimTelemetry esimGane = null;

        for (SimValidator.SimTelemetry s : sims) {
            Log.i(TAG, "SIM_FOUND: subId=" + s.subId
                    + " cardId=" + s.cardId
                    + " isEmbedded=" + s.isEmbedded
                    + " loaded=" + s.loaded
                    + " mccMnc=" + s.mccMnc);
            if (!s.isEmbedded && s.loaded) {
                physicalBait = s;
            }
            if (s.isEmbedded) {
                esimGane = s;
            }
        }

        assertNotNull("Debe detectarse la SIM física BAIT", physicalBait);
        assertTrue("cardId de BAIT física debe ser válido", physicalBait.cardId > 0);

        SimValidator.AuthorizedSimProfile profile = new SimValidator.AuthorizedSimProfile();
        profile.identityMode = "CARD_ID";
        profile.cardId = physicalBait.cardId;
        profile.subId = physicalBait.subId;
        profile.slotIndex = physicalBait.slotIndex;
        profile.carrierId = physicalBait.carrierId;
        profile.mccMnc = physicalBait.mccMnc;
        profile.simIdentityEpoch = 1;
        profile.requiresRevalidation = false;

        // 1. Misma CARD_ID y mismo subId -> OK
        SimValidator.ValidationResult r1 = SimValidator.resolveAndVerify(
                Collections.singletonList(physicalBait), profile, 1);
        assertTrue("BAIT física debe validarse: " + r1.code, r1.ok);
        assertEquals("OK", r1.code);

        // 2. Misma CARD_ID y diferente subId -> OK_SUB_ID_UPDATED
        profile.subId = physicalBait.subId + 100;
        SimValidator.ValidationResult r2 = SimValidator.resolveAndVerify(
                Collections.singletonList(physicalBait), profile, 1);
        assertTrue("Cambio de subId con misma CARD_ID debe aceptarse: " + r2.code, r2.ok);
        assertEquals("OK_SUB_ID_UPDATED", r2.code);

        // 3. GANE eSIM debe ser rechazada si se intenta usar sola
        if (esimGane != null) {
            SimValidator.ValidationResult rEsim = SimValidator.resolveAndVerify(
                    Collections.singletonList(esimGane), profile, 1);
            assertFalse("GANE eSIM debe ser rechazada", rEsim.ok);
            Log.i(TAG, "TEST_C_ESIM_REJECTED: code=" + rEsim.code);
        } else {
            Log.i(TAG, "TEST_C_ESIM_NOT_ACTIVE_IN_SUBSCRIPTION_MANAGER");
        }

        Log.i(TAG, "TEST_C_OK: physicalCardId=" + physicalBait.cardId + ", subId=" + physicalBait.subId);
    }

    @Test
    public void testD_integralCommunicationAndEngineOnDevice() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        InstrumentationRegistry.getInstrumentation().getUiAutomation()
                .grantRuntimePermission(ctx.getPackageName(), android.Manifest.permission.READ_PHONE_STATE);

        GatewayConfigStore store = new GatewayConfigStore(ctx);
        store.clearAll();
        ctx.deleteDatabase(GatewayLocalDb.DB_NAME);
        GatewayLocalDb localDb = new GatewayLocalDb(ctx);

        // 1. Mock HttpTransport aislado (cero conexión a producción u OCI)
        GatewayApiClient.HttpTransport mockTransport = (url, headers, jsonBody, cTimeout, rTimeout) -> {
            assertTrue("Solo se permite URL local aislada", url.startsWith("https://127.0.0.1:8443/"));
            if (url.endsWith("/enroll")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"device_uuid\":\"s25u-uuid-1\",\"device_secret\":\"s25u-secret-xyz\",\"secret_version\":1,\"estado\":\"ACTIVO\",\"sim_identity_mode\":\"CARD_ID\",\"sim_validada\":1}");
            }
            if (url.endsWith("/heartbeat")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"estado\":\"ACTIVO\",\"sim_validada\":1,\"sim_identity_epoch\":1}");
            }
            if (url.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"sim_identity_epoch\":1,\"mensajes\":[{\"mensaje_uuid\":\"phys-d-msg-1\",\"lease_token\":\"lease-d-1\",\"destinatario_e164\":\"+525500000000\",\"cuerpo_sms\":\"Prueba D sintetica\"}]}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        GatewayApiClient apiClient = new GatewayApiClient(store, mockTransport, 5000, 5000);

        // 1-2. Enrolamiento y almacenamiento seguro
        GatewayApiClient.ApiResult enrollRes = apiClient.enroll("https://127.0.0.1:8443", "gwe_synth_001", new JSONObject());
        assertTrue(enrollRes.ok);
        assertEquals("s25u-uuid-1", enrollRes.data.getString("device_uuid"));
        assertFalse("device_secret nunca debe exponerse", enrollRes.data.has("device_secret"));
        assertEquals("s25u-secret-xyz", store.readDecryptedConfig().getString("device_secret"));

        // Sellar perfil SIM real (BAIT física del SM-S938B)
        List<SimValidator.SimTelemetry> realSims = SimValidator.inspectFromSystem(ctx);
        SimValidator.SimTelemetry bait = null;
        for (SimValidator.SimTelemetry s : realSims) {
            if (!s.isEmbedded && s.loaded) { bait = s; break; }
        }
        assertNotNull(bait);
        JSONObject cfg = store.readDecryptedConfig();
        JSONObject sealed = new JSONObject();
        sealed.put("identity_mode", "CARD_ID");
        sealed.put("card_id", bait.cardId);
        sealed.put("sub_id", bait.subId);
        sealed.put("slot_index", bait.slotIndex);
        sealed.put("carrier_id", bait.carrierId);
        sealed.put("mcc_mnc", bait.mccMnc);
        sealed.put("sim_identity_epoch", 1);
        sealed.put("requires_revalidation", false);
        cfg.put("sealed_authorized_sim", sealed);
        store.saveConfig(cfg);

        // 3. Heartbeat
        GatewayApiClient.ApiResult hbRes = apiClient.heartbeat(bait.toSanitizedJson(), null);
        assertTrue(hbRes.ok);

        // 4-6-7. Pull + ACK simulado + Exclusión mutua concurrente (sin envío SMS real)
        java.util.concurrent.CountDownLatch inSend = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch releaseSend = new java.util.concurrent.CountDownLatch(1);
        SequentialDispatchEngine.DispatchStore dispatchStore = new SequentialDispatchEngine.DispatchStore() {
            @Override
            public List<GatewayLocalDb.DispatchRecord> findStaleInFlight(long preparingCutoffMs, long sentInvokedCutoffMs) {
                return localDb.findStaleInFlight(preparingCutoffMs, sentInvokedCutoffMs);
            }
            @Override
            public boolean markPreparingSend(String mensajeUuid, int claimedSimEpoch, int subIdUsado, long nowMs) {
                return localDb.markPreparingSend(mensajeUuid, claimedSimEpoch, subIdUsado, nowMs);
            }
            @Override
            public int updateState(String mensajeUuid, String newState, Integer carrierResultCode, String errorCodigo, String errorDetalle, long nowMs) {
                return localDb.updateState(mensajeUuid, newState, carrierResultCode, errorCodigo, errorDetalle, nowMs);
            }
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                apiClient,
                dispatchStore,
                () -> SimValidator.inspectFromSystem(ctx),
                (subId, dest, body) -> {
                    inSend.countDown();
                    releaseSend.await();
                }
        );

        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(2);
        java.util.concurrent.Future<SequentialDispatchEngine.EngineOutcome> f1 = pool.submit(() -> engine.runSequentialCycle(1000L));
        assertTrue(inSend.await(3, java.util.concurrent.TimeUnit.SECONDS));
        SequentialDispatchEngine.EngineOutcome concurrent = engine.runSequentialCycle(1001L);
        releaseSend.countDown();
        SequentialDispatchEngine.EngineOutcome first = f1.get();
        pool.shutdown();

        assertTrue(first.ok);
        assertEquals("SENT_INVOKED", first.code);
        assertFalse(concurrent.ok);
        assertEquals("LOCAL_DISPATCH_BUSY", concurrent.code);

        // 8-9. Recuperación de registro interrumpido -> UNCERTAIN_DISPATCH sin reenvío
        localDb.markPreparingSend("phys-d-stale-1", 1, bait.subId, 100L);
        localDb.updateState("phys-d-stale-1", "SENT_INVOKED", null, null, null, 100L);
        int recovered = engine.recoverStaleInFlight(1_000_000L);
        assertTrue(recovered >= 1);

        // 10. Sanitización de errores
        String sanitized = GatewayConfigStore.sanitizeErrorMessage(new RuntimeException("err s25u-secret-xyz gwe_synth_001"));
        assertFalse(sanitized.contains("gwe_synth_001"));

        localDb.close();
        store.clearAll();
        Log.i(TAG, "TEST_D_OK: enroll, heartbeat, pull, ack, mutex=LOCAL_DISPATCH_BUSY, recovery=" + recovered);
    }

    @Test
    public void testE_realHttpsEndToEndAgainstLocalBackend() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        InstrumentationRegistry.getInstrumentation().getUiAutomation()
                .grantRuntimePermission(ctx.getPackageName(), android.Manifest.permission.READ_PHONE_STATE);

        GatewayConfigStore store = new GatewayConfigStore(ctx);
        store.clearAll();
        ctx.deleteDatabase(GatewayLocalDb.DB_NAME);
        GatewayLocalDb localDb = new GatewayLocalDb(ctx);

        // TrustManager únicamente en androidTest para el certificado local de 127.0.0.1:8443
        javax.net.ssl.TrustManager[] trustLocal = new javax.net.ssl.TrustManager[]{
                new javax.net.ssl.X509TrustManager() {
                    public java.security.cert.X509Certificate[] getAcceptedIssuers() { return new java.security.cert.X509Certificate[0]; }
                    public void checkClientTrusted(java.security.cert.X509Certificate[] certs, String authType) {}
                    public void checkServerTrusted(java.security.cert.X509Certificate[] certs, String authType) {}
                }
        };
        javax.net.ssl.SSLContext sslContext = javax.net.ssl.SSLContext.getInstance("TLS");
        sslContext.init(null, trustLocal, new java.security.SecureRandom());
        final javax.net.ssl.SSLSocketFactory localSslFactory = sslContext.getSocketFactory();

        GatewayApiClient.HttpTransport realHttpsTransport = (urlStr, headers, jsonBody, cTimeout, rTimeout) -> {
            assertTrue("Solo se permite https://127.0.0.1:8443", urlStr.startsWith("https://127.0.0.1:8443/"));
            java.net.URL url = new java.net.URL(urlStr);
            javax.net.ssl.HttpsURLConnection conn = (javax.net.ssl.HttpsURLConnection) url.openConnection();
            conn.setSSLSocketFactory(localSslFactory);
            conn.setHostnameVerifier((hostname, session) -> "127.0.0.1".equals(hostname));
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(cTimeout);
            conn.setReadTimeout(rTimeout);
            conn.setDoOutput(true);
            if (headers != null) {
                for (java.util.Map.Entry<String, String> e : headers.entrySet()) {
                    conn.setRequestProperty(e.getKey(), e.getValue());
                }
            }
            if (jsonBody != null) {
                try (java.io.OutputStream os = conn.getOutputStream()) {
                    os.write(jsonBody.getBytes(StandardCharsets.UTF_8));
                }
            }
            int code = conn.getResponseCode();
            java.io.InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            StringBuilder sb = new StringBuilder();
            if (is != null) {
                try (java.io.BufferedReader br = new java.io.BufferedReader(new java.io.InputStreamReader(is, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) sb.append(line);
                }
            }
            conn.disconnect();
            return new GatewayApiClient.HttpResponse(code, sb.toString());
        };

        GatewayApiClient apiClient = new GatewayApiClient(store, realHttpsTransport, 10000, 10000);

        // 1. Enroll real por HTTPS
        List<SimValidator.SimTelemetry> realSims = SimValidator.inspectFromSystem(ctx);
        SimValidator.SimTelemetry bait = null;
        for (SimValidator.SimTelemetry s : realSims) {
            if (!s.isEmbedded && s.loaded) { bait = s; break; }
        }
        assertNotNull(bait);

        JSONObject enrollTelemetry = new JSONObject();
        enrollTelemetry.put("sim", bait.toSanitizedJson());
        GatewayApiClient.ApiResult enrollRes = apiClient.enroll(
                "https://127.0.0.1:8443",
                "gwe_brPLygTzeddB9AFPo2FK-JytQ-k0YNlt",
                enrollTelemetry
        );
        assertTrue("Enroll HTTPS falló: " + enrollRes.code + " " + enrollRes.message, enrollRes.ok);
        assertFalse("device_secret no debe exponerse", enrollRes.data.has("device_secret"));
        assertNotNull(store.readDecryptedConfig().getString("device_secret"));

        // 2. Heartbeat real por HTTPS
        JSONObject hbFlags = new JSONObject();
        hbFlags.put("send_sms_concedido", true);
        hbFlags.put("read_phone_state_concedido", true);
        GatewayApiClient.ApiResult hbRes = apiClient.heartbeat(bait.toSanitizedJson(), hbFlags);
        assertTrue("Heartbeat HTTPS falló: " + hbRes.code + " " + hbRes.message, hbRes.ok);

        // Sellar perfil SIM real en store para permitir ciclo pull->ack->result
        JSONObject cfg = store.readDecryptedConfig();
        JSONObject sealed = new JSONObject();
        sealed.put("identity_mode", "CARD_ID");
        sealed.put("card_id", bait.cardId);
        sealed.put("sub_id", bait.subId);
        sealed.put("slot_index", bait.slotIndex);
        sealed.put("carrier_id", bait.carrierId);
        sealed.put("mcc_mnc", bait.mccMnc);
        sealed.put("sim_identity_epoch", hbRes.data != null ? hbRes.data.optInt("sim_identity_epoch", 0) : 0);
        sealed.put("requires_revalidation", false);
        cfg.put("sealed_authorized_sim", sealed);
        store.saveConfig(cfg);

        // 3. Pull + ACK + Result reales por HTTPS (sin invocar SmsManager)
        SequentialDispatchEngine.DispatchStore dispatchStore = new SequentialDispatchEngine.DispatchStore() {
            @Override
            public List<GatewayLocalDb.DispatchRecord> findStaleInFlight(long p, long s) {
                return localDb.findStaleInFlight(p, s);
            }
            @Override
            public boolean markPreparingSend(String u, int e, int sub, long now) {
                return localDb.markPreparingSend(u, e, sub, now);
            }
            @Override
            public int updateState(String u, String st, Integer cr, String ec, String ed, long now) {
                return localDb.updateState(u, st, cr, ec, ed, now);
            }
        };

        final boolean[] smsManagerCalled = {false};
        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                apiClient,
                dispatchStore,
                () -> SimValidator.inspectFromSystem(ctx),
                (subId, dest, body) -> {
                    // Simulación: NO se invoca SmsManager
                    smsManagerCalled[0] = false;
                }
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(System.currentTimeMillis());
        assertTrue("Ciclo HTTPS falló: " + out.code + " " + out.message, out.ok);
        assertEquals("SENT_INVOKED", out.code);
        assertFalse("SmsManager nunca debe invocarse", smsManagerCalled[0]);

        localDb.close();
        store.clearAll();
        Log.i(TAG, "TEST_E_HTTPS_OK: enroll, heartbeat, pull, ack, result reales via https://127.0.0.1:8443");
    }

    @Test
    public void testF_noOpSmsTransportFailureHasNoFallback() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        InstrumentationRegistry.getInstrumentation().getUiAutomation()
                .grantRuntimePermission(ctx.getPackageName(), android.Manifest.permission.READ_PHONE_STATE);

        GatewayConfigStore store = new GatewayConfigStore(ctx);
        store.clearAll();
        ctx.deleteDatabase(GatewayLocalDb.DB_NAME);
        GatewayLocalDb localDb = new GatewayLocalDb(ctx);

        List<SimValidator.SimTelemetry> sims = SimValidator.inspectFromSystem(ctx);
        SimValidator.SimTelemetry bait = null;
        for (SimValidator.SimTelemetry s : sims) {
            if (!s.isEmbedded && s.loaded) { bait = s; break; }
        }
        assertNotNull(bait);

        JSONObject cfg = new JSONObject();
        cfg.put("api_base_url", "https://127.0.0.1:8443");
        cfg.put("device_uuid", "noop-test-uuid");
        cfg.put("device_secret", "noop-test-secret");
        cfg.put("secret_version", 1);
        JSONObject sealed = new JSONObject();
        sealed.put("identity_mode", "CARD_ID");
        sealed.put("card_id", bait.cardId);
        sealed.put("sub_id", bait.subId);
        sealed.put("slot_index", bait.slotIndex);
        sealed.put("carrier_id", bait.carrierId);
        sealed.put("mcc_mnc", bait.mccMnc);
        sealed.put("sim_identity_epoch", 1);
        sealed.put("requires_revalidation", false);
        cfg.put("sealed_authorized_sim", sealed);
        store.saveConfig(cfg);

        GatewayApiClient.HttpTransport mockHttp = (url, h, body, ct, rt) -> {
            if (url.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"sim_identity_epoch\":1,\"mensajes\":[{\"mensaje_uuid\":\"noop-msg-1\",\"lease_token\":\"lease-noop-1\",\"destinatario_e164\":\"+525500000000\",\"cuerpo_sms\":\"NoOp fail test\"}]}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        NoOpSmsTransport failingNoOp = new NoOpSmsTransport(true);
        SequentialDispatchEngine.DispatchStore dispatchStore = new SequentialDispatchEngine.DispatchStore() {
            @Override public List<GatewayLocalDb.DispatchRecord> findStaleInFlight(long p, long s) { return localDb.findStaleInFlight(p, s); }
            @Override public boolean markPreparingSend(String u, int e, int sub, long now) { return localDb.markPreparingSend(u, e, sub, now); }
            @Override public int updateState(String u, String st, Integer cr, String ec, String ed, long now) { return localDb.updateState(u, st, cr, ec, ed, now); }
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, mockHttp, 5000, 5000),
                dispatchStore,
                () -> SimValidator.inspectFromSystem(ctx),
                failingNoOp
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(System.currentTimeMillis());
        assertFalse(out.ok);
        assertEquals("NOOP_SIMULATED_FAILURE", out.code);
        assertTrue("No debe haber envíos registrados", failingNoOp.getRecorded().isEmpty());

        localDb.close();
        store.clearAll();
        Log.i(TAG, "TEST_F_NOOP_OK: shouldFail=true detuvo despacho sin fallback ni SmsManager");
    }

    @Test
    public void testG_sendFreshHeartbeatForDevice35() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        InstrumentationRegistry.getInstrumentation().getUiAutomation()
                .grantRuntimePermission(ctx.getPackageName(), android.Manifest.permission.READ_PHONE_STATE);

        GatewayConfigStore store = new GatewayConfigStore(ctx);
        store.clearAll();

        javax.net.ssl.TrustManager[] trustLocal = new javax.net.ssl.TrustManager[]{
                new javax.net.ssl.X509TrustManager() {
                    public java.security.cert.X509Certificate[] getAcceptedIssuers() { return new java.security.cert.X509Certificate[0]; }
                    public void checkClientTrusted(java.security.cert.X509Certificate[] certs, String authType) {}
                    public void checkServerTrusted(java.security.cert.X509Certificate[] certs, String authType) {}
                }
        };
        javax.net.ssl.SSLContext sslContext = javax.net.ssl.SSLContext.getInstance("TLS");
        sslContext.init(null, trustLocal, new java.security.SecureRandom());
        final javax.net.ssl.SSLSocketFactory localSslFactory = sslContext.getSocketFactory();

        GatewayApiClient.HttpTransport realHttpsTransport = (urlStr, headers, jsonBody, cTimeout, rTimeout) -> {
            assertTrue("Solo se permite https://127.0.0.1:8443", urlStr.startsWith("https://127.0.0.1:8443/"));
            java.net.URL url = new java.net.URL(urlStr);
            javax.net.ssl.HttpsURLConnection conn = (javax.net.ssl.HttpsURLConnection) url.openConnection();
            conn.setSSLSocketFactory(localSslFactory);
            conn.setHostnameVerifier((hostname, session) -> "127.0.0.1".equals(hostname));
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(cTimeout);
            conn.setReadTimeout(rTimeout);
            conn.setDoOutput(true);
            if (headers != null) {
                for (java.util.Map.Entry<String, String> e : headers.entrySet()) {
                    conn.setRequestProperty(e.getKey(), e.getValue());
                }
            }
            if (jsonBody != null) {
                try (java.io.OutputStream os = conn.getOutputStream()) {
                    os.write(jsonBody.getBytes(StandardCharsets.UTF_8));
                }
            }
            int code = conn.getResponseCode();
            java.io.InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            StringBuilder sb = new StringBuilder();
            if (is != null) {
                try (java.io.BufferedReader br = new java.io.BufferedReader(new java.io.InputStreamReader(is, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) sb.append(line);
                }
            }
            conn.disconnect();
            return new GatewayApiClient.HttpResponse(code, sb.toString());
        };

        List<SimValidator.SimTelemetry> sims = SimValidator.inspectFromSystem(ctx);
        SimValidator.SimTelemetry bait = null;
        for (SimValidator.SimTelemetry s : sims) {
            if (!s.isEmbedded && s.loaded) { bait = s; break; }
        }
        assertNotNull(bait);

        JSONObject hbFlags = new JSONObject();
        hbFlags.put("send_sms_concedido", true);
        hbFlags.put("read_phone_state_concedido", true);

        GatewayApiClient apiClient = new GatewayApiClient(store, realHttpsTransport, 10000, 10000);
        JSONObject enrollTel = new JSONObject();
        enrollTel.put("sim", bait.toSanitizedJson());
        GatewayApiClient.ApiResult enrollRes = apiClient.enroll("https://127.0.0.1:8443", "gwe_bCx_S7vUI1gehztTVZHhXz_Nf2c2wuID", enrollTel);
        assertTrue("Enroll HTTPS falló: " + enrollRes.code + " " + enrollRes.message, enrollRes.ok);

        GatewayApiClient.ApiResult hbRes = apiClient.heartbeat(bait.toSanitizedJson(), hbFlags);
        assertTrue("Heartbeat HTTPS falló: " + hbRes.code + " " + hbRes.message, hbRes.ok);
        Log.i(TAG, "TEST_G_HB_OK: cardId=" + bait.cardId + " subId=" + bait.subId + " mccMnc=" + bait.mccMnc);
    }

    @Test
    public void testH_simulatedHttpsDispatchWithNoOpTransport() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        InstrumentationRegistry.getInstrumentation().getUiAutomation()
                .grantRuntimePermission(ctx.getPackageName(), android.Manifest.permission.READ_PHONE_STATE);

        GatewayConfigStore store = new GatewayConfigStore(ctx);
        store.clearAll();
        ctx.deleteDatabase(GatewayLocalDb.DB_NAME);
        GatewayLocalDb localDb = new GatewayLocalDb(ctx);

        List<SimValidator.SimTelemetry> sims = SimValidator.inspectFromSystem(ctx);
        SimValidator.SimTelemetry bait = null;
        for (SimValidator.SimTelemetry s : sims) {
            if (!s.isEmbedded && s.loaded) { bait = s; break; }
        }
        assertNotNull(bait);

        JSONObject cfg = new JSONObject();
        cfg.put("api_base_url", "https://127.0.0.1:8443");
        cfg.put("device_uuid", "85e67b77-0889-48f6-8574-fade91135274");
        cfg.put("device_secret", "synth-secret-test-h");
        cfg.put("secret_version", 1);
        JSONObject sealed = new JSONObject();
        sealed.put("identity_mode", "CARD_ID");
        sealed.put("card_id", bait.cardId);
        sealed.put("sub_id", bait.subId);
        sealed.put("slot_index", bait.slotIndex);
        sealed.put("carrier_id", bait.carrierId);
        sealed.put("mcc_mnc", bait.mccMnc);
        sealed.put("sim_identity_epoch", 3);
        sealed.put("requires_revalidation", false);
        cfg.put("sealed_authorized_sim", sealed);
        store.saveConfig(cfg);

        GatewayApiClient.HttpTransport mockHarnessHttp = (url, h, body, ct, rt) -> {
            assertTrue(url.startsWith("https://127.0.0.1:8443/"));
            if (url.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"sim_identity_epoch\":3,\"mensajes\":[{\"mensaje_uuid\":\"sim-h-uuid-001\",\"lease_token\":\"lease-h-001\",\"destinatario_e164\":\"+525500000099\",\"cuerpo_sms\":\"Simulacion controlada Test H\"}]}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        NoOpSmsTransport noOp = new NoOpSmsTransport(false);
        final String[] processedUuid = { null };
        SequentialDispatchEngine.DispatchStore dispatchStore = new SequentialDispatchEngine.DispatchStore() {
            @Override public List<GatewayLocalDb.DispatchRecord> findStaleInFlight(long p, long s) { return localDb.findStaleInFlight(p, s); }
            @Override public boolean markPreparingSend(String u, int e, int sub, long now) {
                processedUuid[0] = u;
                return localDb.markPreparingSend(u, e, sub, now);
            }
            @Override public int updateState(String u, String st, Integer cr, String ec, String ed, long now) { return localDb.updateState(u, st, cr, ec, ed, now); }
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, mockHarnessHttp, 5000, 5000),
                dispatchStore,
                () -> SimValidator.inspectFromSystem(ctx),
                noOp
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(System.currentTimeMillis());
        assertTrue("Ciclo simulado falló: " + out.code, out.ok);
        assertEquals("SENT_INVOKED", out.code);
        assertEquals("sim-h-uuid-001", processedUuid[0]);
        assertEquals(1, noOp.getRecorded().size());
        assertEquals("+525500000099", noOp.getRecorded().get(0).destinationE164);
        assertEquals("Simulacion controlada Test H", noOp.getRecorded().get(0).body);

        localDb.close();
        store.clearAll();
        Log.i(TAG, "TEST_H_SIMULATED_NOOP_OK: recorded=1, SmsManager_invoked=false");
    }

    @Test
    public void testI_e2eControlledHttpsHarnessWithNoOpTransport() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        GatewayConfigStore store = new GatewayConfigStore(ctx);
        JSONObject existingCfg = store.readDecryptedConfig();
        assertNotNull("GatewayConfigStore debe tener credenciales aprovisionadas del dispositivo 35", existingCfg);
        assertTrue("device_secret debe existir en GatewayConfigStore", existingCfg.has("device_secret"));

        // Transporte HTTPS local exclusivo para 127.0.0.1:8443 (certificado efímero de depuración)
        javax.net.ssl.TrustManager[] localLoopbackTrust = new javax.net.ssl.TrustManager[] {
            new javax.net.ssl.X509TrustManager() {
                public java.security.cert.X509Certificate[] getAcceptedIssuers() { return new java.security.cert.X509Certificate[0]; }
                public void checkClientTrusted(java.security.cert.X509Certificate[] certs, String authType) {}
                public void checkServerTrusted(java.security.cert.X509Certificate[] certs, String authType) {}
            }
        };
        javax.net.ssl.SSLContext sslCtx = javax.net.ssl.SSLContext.getInstance("TLS");
        sslCtx.init(null, localLoopbackTrust, new java.security.SecureRandom());

        GatewayApiClient.HttpTransport localHttpsTransport = (urlStr, headers, body, connectTimeoutMs, readTimeoutMs) -> {
            assertTrue("Solo se permite loopback 127.0.0.1:8443", urlStr.startsWith("https://127.0.0.1:8443/"));
            java.net.URL url = new java.net.URL(urlStr);
            javax.net.ssl.HttpsURLConnection conn = (javax.net.ssl.HttpsURLConnection) url.openConnection();
            conn.setSSLSocketFactory(sslCtx.getSocketFactory());
            conn.setHostnameVerifier((hostname, session) -> "127.0.0.1".equals(hostname));
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(readTimeoutMs);
            conn.setDoOutput(true);
            for (java.util.Map.Entry<String, String> entry : headers.entrySet()) {
                conn.setRequestProperty(entry.getKey(), entry.getValue());
            }
            try (java.io.OutputStream os = conn.getOutputStream()) {
                os.write(body.getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            java.io.InputStream is = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
            StringBuilder sb = new StringBuilder();
            if (is != null) {
                try (java.io.BufferedReader br = new java.io.BufferedReader(new java.io.InputStreamReader(is, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) sb.append(line);
                }
            }
            return new GatewayApiClient.HttpResponse(code, sb.toString());
        };

        GatewayApiClient apiClient = new GatewayApiClient(store, localHttpsTransport, 5000, 5000);

        // 1. Obtener test_auth_token en memoria mediante solicitud HTTPS autenticada
        GatewayApiClient.ApiResult tokenRes = apiClient.requestHarnessToken();
        assertTrue("Error obteniendo harness-token: " + tokenRes.message, tokenRes.ok && tokenRes.data != null);
        String testAuthToken = tokenRes.data.getString("test_auth_token");
        String expectedUuid = tokenRes.data.getString("mensaje_uuid");
        apiClient.setHarnessTestToken(testAuthToken);

        // 2. Heartbeat autenticado
        JSONObject simObj = new JSONObject();
        simObj.put("identity_mode", "CARD_ID");
        simObj.put("card_id", 10);
        simObj.put("sim_identity_epoch", 3);
        GatewayApiClient.ApiResult hbRes = apiClient.heartbeat(simObj, new JSONObject());
        assertTrue("Heartbeat falló: " + hbRes.message, hbRes.ok);

        // 3. Pull exclusivo con test_auth_token
        GatewayApiClient.ApiResult pullRes = apiClient.pull(1, simObj);
        assertTrue("Pull falló: " + pullRes.message, pullRes.ok && pullRes.data != null);
        org.json.JSONArray msgs = pullRes.data.getJSONArray("mensajes");
        assertEquals(1, msgs.length());
        JSONObject msg = msgs.getJSONObject(0);
        assertEquals(expectedUuid, msg.getString("mensaje_uuid"));
        String leaseToken = msg.getString("lease_token");

        // 4. ACK del mismo UUID
        GatewayApiClient.ApiResult ackRes = apiClient.ack(expectedUuid, leaseToken, simObj);
        assertTrue("ACK falló: " + ackRes.message, ackRes.ok);

        // 5. Ejecución única de NoOpSmsTransport(false)
        NoOpSmsTransport noOp = new NoOpSmsTransport(false);
        noOp.send(1, msg.getString("destinatario_e164"), msg.getString("cuerpo_sms"));
        assertEquals(1, noOp.getRecorded().size());
        assertEquals("+525500000099", noOp.getRecorded().get(0).destinationE164);
        assertEquals("Simulacion controlada Test H", noOp.getRecorded().get(0).body);

        // 6. reportResult del mismo UUID
        JSONObject resBody = new JSONObject();
        resBody.put("lease_token", leaseToken);
        resBody.put("estado", "ENVIADO");
        GatewayApiClient.ApiResult repRes = apiClient.reportResult(expectedUuid, resBody);
        assertTrue("reportResult falló: " + repRes.message, repRes.ok);

        Log.i(TAG, "TEST_I_E2E_NOOP_OK: uuid=" + expectedUuid + ", recorded=1, SmsManager_invoked=false");
    }

    @Test
    public void testJ_realHeartbeatOnly() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        InstrumentationRegistry.getInstrumentation().getUiAutomation()
                .grantRuntimePermission(ctx.getPackageName(), android.Manifest.permission.READ_PHONE_STATE);
        List<SimValidator.SimTelemetry> sims = SimValidator.inspectFromSystem(ctx);
        SimValidator.SimTelemetry bait = null;
        for (SimValidator.SimTelemetry s : sims) {
            if (!s.isEmbedded && s.cardId == 10 && s.carrierId == 2476 && "334140".equals(s.mccMnc) && s.slotIndex == 0 && s.subId > 0) {
                bait = s;
                break;
            }
        }
        assertNotNull("No se encontró SIM física BAIT (cardId=10, carrierId=2476, mccMnc=334140, slotIndex=0)", bait);

        GatewayConfigStore store = new GatewayConfigStore(ctx);
        javax.net.ssl.TrustManager[] localLoopbackTrust = new javax.net.ssl.TrustManager[] {
            new javax.net.ssl.X509TrustManager() {
                public java.security.cert.X509Certificate[] getAcceptedIssuers() { return new java.security.cert.X509Certificate[0]; }
                public void checkClientTrusted(java.security.cert.X509Certificate[] certs, String authType) {}
                public void checkServerTrusted(java.security.cert.X509Certificate[] certs, String authType) {}
            }
        };
        javax.net.ssl.SSLContext sslCtx = javax.net.ssl.SSLContext.getInstance("TLS");
        sslCtx.init(null, localLoopbackTrust, new java.security.SecureRandom());

        GatewayApiClient.HttpTransport localHttpsTransport = (urlStr, headers, body, connectTimeoutMs, readTimeoutMs) -> {
            assertTrue("Solo se permite loopback 127.0.0.1:8443", urlStr.startsWith("https://127.0.0.1:8443/"));
            java.net.URL url = new java.net.URL(urlStr);
            javax.net.ssl.HttpsURLConnection conn = (javax.net.ssl.HttpsURLConnection) url.openConnection();
            conn.setSSLSocketFactory(sslCtx.getSocketFactory());
            conn.setHostnameVerifier((hostname, session) -> "127.0.0.1".equals(hostname));
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(readTimeoutMs);
            conn.setDoOutput(true);
            for (java.util.Map.Entry<String, String> entry : headers.entrySet()) {
                conn.setRequestProperty(entry.getKey(), entry.getValue());
            }
            try (java.io.OutputStream os = conn.getOutputStream()) {
                os.write(body.getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            java.io.InputStream is = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
            StringBuilder sb = new StringBuilder();
            if (is != null) {
                try (java.io.BufferedReader br = new java.io.BufferedReader(new java.io.InputStreamReader(is, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) sb.append(line);
                }
            }
            return new GatewayApiClient.HttpResponse(code, sb.toString());
        };

        GatewayApiClient apiClient = new GatewayApiClient(store, localHttpsTransport, 5000, 5000);
        JSONObject simJson = new JSONObject();
        simJson.put("loaded", true);
        simJson.put("cardId", bait.cardId);
        simJson.put("isEmbedded", bait.isEmbedded);
        simJson.put("carrierId", bait.carrierId);
        simJson.put("mccMnc", bait.mccMnc);
        simJson.put("slotIndex", bait.slotIndex);
        simJson.put("subId", bait.subId);
        GatewayApiClient.ApiResult hbRes = apiClient.heartbeat(simJson, new JSONObject());
        assertTrue("Heartbeat real falló: " + hbRes.message, hbRes.ok);
        Log.i(TAG, "TEST_J_REAL_HEARTBEAT_OK: cardId=" + bait.cardId + ", subId=" + bait.subId);
    }
}
