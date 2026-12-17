package mx.com.idealandia.app.gateway;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.json.JSONObject;
import org.junit.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Fase 10.6B — rotación en dos fases recuperable de GatewayApiClient contra
 * un servidor simulado en memoria que reproduce el contrato backend
 * (prepare con secreto activo + hash; confirm solo con secreto pendiente;
 * re-confirm idempotente). Se simula la pérdida de respuesta en prepare y
 * en confirm con excepciones de transporte tras procesar la petición.
 */
public class GatewaySecretRotationF106Test {

    private static final String UUID_DEV = "dev-uuid-rot-1";
    private static final String OLD_SECRET = "gw1_oldsecretvalue00000000000000000000000000";
    private static final int OLD_VERSION = 5;

    private static class FakeConfigStore extends GatewayConfigStore {
        private JSONObject config;
        boolean cleared = false;

        FakeConfigStore() {
            super();
            try {
                config = new JSONObject();
                config.put("api_base_url", "https://api.example.com");
                config.put("device_uuid", UUID_DEV);
                config.put("device_secret", OLD_SECRET);
                config.put("secret_version", OLD_VERSION);
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }

        void setNoConfig() {
            config = null;
            cleared = false;
        }

        @Override
        public synchronized JSONObject readDecryptedConfig() {
            if (config == null) return null;
            try {
                return new JSONObject(config.toString());
            } catch (Exception e) {
                return null;
            }
        }

        @Override
        public synchronized void saveConfig(JSONObject cfg) {
            try {
                this.config = cfg != null ? new JSONObject(cfg.toString()) : null;
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }

        @Override
        public synchronized void clearAll() {
            this.config = null;
            this.cleared = true;
        }
    }

    private static String sha256Hex(String value) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] hash = digest.digest(value.getBytes(StandardCharsets.UTF_8));
        StringBuilder hex = new StringBuilder(hash.length * 2);
        for (byte b : hash) {
            hex.append(Character.forDigit((b >> 4) & 0xF, 16));
            hex.append(Character.forDigit(b & 0xF, 16));
        }
        return hex.toString();
    }

    private static final class SimulatedServer implements GatewayApiClient.HttpTransport {
        String activeSecret = OLD_SECRET;
        int activeVersion = OLD_VERSION;
        String pendingHash;
        String pendingOperacion;
        int pendingVersion;
        String confirmedOperacion;
        boolean failPrepareResponseOnce;
        boolean failConfirmResponseOnce;

        static final class Call {
            final String url;
            final Map<String, String> headers;
            final String body;

            Call(String url, Map<String, String> headers, String body) {
                this.url = url;
                this.headers = new HashMap<>(headers);
                this.body = body;
            }

            String auth() {
                return headers.get("Authorization");
            }
        }

        final List<Call> calls = new ArrayList<>();

        @Override
        public GatewayApiClient.HttpResponse post(String url, Map<String, String> headers, String jsonBody, int connectTimeoutMs, int readTimeoutMs) throws Exception {
            calls.add(new Call(url, headers, jsonBody));
            String token = headers.getOrDefault("Authorization", "").replaceFirst("(?i)^Bearer\\s+", "");
            JSONObject body = new JSONObject(jsonBody);
            if (url.endsWith("/api/gateway/sms/rotate-secret/prepare")) {
                if (!OLD_SECRET.equals(activeSecret) && !token.equals(activeSecret)) {
                    return json(401, "GATEWAY_INVALID_CREDENTIALS");
                }
                if (!token.equals(activeSecret)) {
                    return json(401, "GATEWAY_INVALID_CREDENTIALS");
                }
                String op = body.optString("operacion_id", "");
                if (pendingOperacion != null && !pendingOperacion.equals(op)) {
                    return json(409, "ROTATION_IN_PROGRESS");
                }
                pendingHash = body.optString("secret_hash_pendiente", "");
                pendingOperacion = op;
                pendingVersion = body.optInt("secret_version_pendiente", 0);
                if (failPrepareResponseOnce) {
                    failPrepareResponseOnce = false;
                    throw new IOException("prepare response lost (simulado)");
                }
                JSONObject ok = new JSONObject();
                ok.put("success", true);
                ok.put("operacion_id", op);
                ok.put("secret_version_pendiente", pendingVersion);
                return new GatewayApiClient.HttpResponse(200, ok.toString());
            }
            if (url.endsWith("/api/gateway/sms/rotate-secret/confirm")) {
                String op = body.optString("operacion_id", "");
                if (pendingOperacion == null) {
                    if (op.equals(confirmedOperacion) && token.equals(activeSecret)) {
                        JSONObject ok = new JSONObject();
                        ok.put("success", true);
                        ok.put("secret_version", activeVersion);
                        ok.put("ya_confirmada", true);
                        return new GatewayApiClient.HttpResponse(200, ok.toString());
                    }
                    return json(404, "ROTATION_PENDING_NOT_FOUND");
                }
                if (!op.equals(pendingOperacion)) {
                    return json(409, "ROTATION_OPERATION_MISMATCH");
                }
                if (!sha256Hex(token).equals(pendingHash)) {
                    return json(401, "GATEWAY_INVALID_CREDENTIALS");
                }
                activeSecret = token;
                activeVersion = pendingVersion;
                confirmedOperacion = op;
                pendingOperacion = null;
                pendingHash = null;
                if (failConfirmResponseOnce) {
                    failConfirmResponseOnce = false;
                    throw new IOException("confirm response lost (simulado)");
                }
                JSONObject ok = new JSONObject();
                ok.put("success", true);
                ok.put("secret_version", activeVersion);
                ok.put("ya_confirmada", false);
                return new GatewayApiClient.HttpResponse(200, ok.toString());
            }
            fail("URL inesperada en transporte simulado: " + url);
            return null;
        }

        private static GatewayApiClient.HttpResponse json(int status, String code) throws Exception {
            JSONObject error = new JSONObject();
            error.put("code", code);
            error.put("error", code);
            return new GatewayApiClient.HttpResponse(status, error.toString());
        }
    }

    private static GatewayApiClient newClient(FakeConfigStore store, SimulatedServer server) {
        return new GatewayApiClient(store, server, 1000, 1000);
    }

    @Test
    public void happyPath_twoPhasePromotesLocally() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        SimulatedServer server = new SimulatedServer();
        GatewayApiClient client = newClient(store, server);

        GatewayApiClient.ApiResult res = client.rotateSecret();

        assertTrue(res.ok);
        assertEquals(OLD_VERSION + 1, res.data.optInt("secret_version", 0));
        assertFalse("data jamás debe exponer el secreto", res.data.has("device_secret"));
        JSONObject cfg = store.readDecryptedConfig();
        assertEquals(server.activeSecret, cfg.optString("device_secret", ""));
        assertEquals(OLD_VERSION + 1, cfg.optInt("secret_version", 0));
        assertNull("pendiente promovido no debe quedar", store.readPendingRotation());
        assertTrue("secreto propuesto gw1_ + 43 base64url",
                server.activeSecret.matches("^gw1_[A-Za-z0-9_-]{43}$"));

        assertEquals(2, server.calls.size());
        SimulatedServer.Call prepare = server.calls.get(0);
        SimulatedServer.Call confirm = server.calls.get(1);
        assertTrue(prepare.url.endsWith("/rotate-secret/prepare"));
        assertEquals("Bearer " + OLD_SECRET, prepare.auth());
        assertFalse("prepare solo envía el hash, nunca el secreto",
                prepare.body.contains(server.activeSecret));
        JSONObject prepareBody = new JSONObject(prepare.body);
        assertEquals(sha256Hex(server.activeSecret), prepareBody.optString("secret_hash_pendiente", ""));
        assertTrue(confirm.url.endsWith("/rotate-secret/confirm"));
        assertEquals("Bearer " + server.activeSecret, confirm.auth());
        assertFalse("confirm no lleva el secreto en el cuerpo",
                confirm.body.contains(server.activeSecret));
    }

    @Test
    public void prepareResponseLost_resumeViaConfirm() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        SimulatedServer server = new SimulatedServer();
        server.failPrepareResponseOnce = true;
        GatewayApiClient client = newClient(store, server);

        GatewayApiClient.ApiResult first = client.rotateSecret();
        assertFalse(first.ok);
        assertEquals("NETWORK_ERROR", first.code);
        assertNotNull("el pendiente local debe conservarse", store.readPendingRotation());
        assertNotNull("el servidor sí preparó la operación", server.pendingOperacion);
        assertEquals(OLD_SECRET, store.readDecryptedConfig().optString("device_secret", ""));

        GatewayApiClient.ApiResult second = client.rotateSecret();
        assertTrue(second.ok);
        assertEquals(OLD_VERSION + 1, second.data.optInt("secret_version", 0));
        assertEquals(server.activeSecret, store.readDecryptedConfig().optString("device_secret", ""));
        assertNull(store.readPendingRotation());
        long prepareCalls = server.calls.stream().filter(c -> c.url.endsWith("/prepare")).count();
        assertEquals("la reanudación confirma sin re-preparar", 1, prepareCalls);
    }

    @Test
    public void confirmResponseLost_idempotentReconfirm() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        SimulatedServer server = new SimulatedServer();
        server.failConfirmResponseOnce = true;
        GatewayApiClient client = newClient(store, server);

        GatewayApiClient.ApiResult first = client.rotateSecret();
        assertFalse(first.ok);
        assertEquals("NETWORK_ERROR", first.code);
        assertNotNull(store.readPendingRotation());
        assertEquals(OLD_VERSION + 1, server.activeVersion);
        assertEquals(OLD_SECRET, store.readDecryptedConfig().optString("device_secret", ""));

        GatewayApiClient.ApiResult second = client.rotateSecret();
        assertTrue(second.ok);
        assertEquals("la versión no debe incrementarse dos veces",
                OLD_VERSION + 1, second.data.optInt("secret_version", 0));
        JSONObject cfg = store.readDecryptedConfig();
        assertEquals(server.activeSecret, cfg.optString("device_secret", ""));
        assertEquals(OLD_VERSION + 1, cfg.optInt("secret_version", 0));
        assertNull(store.readPendingRotation());
    }

    @Test
    public void expiredPending_discardedAndFreshRotation() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        SimulatedServer server = new SimulatedServer();
        String seededOp = UUID.randomUUID().toString();
        assertTrue(store.savePendingRotation(UUID_DEV, OLD_SECRET,
                "gw1_pendingexpiredvalue00000000000000000000000", "gw1_pendingx",
                OLD_VERSION + 1, seededOp, System.currentTimeMillis() - 1000L));
        GatewayApiClient client = newClient(store, server);

        GatewayApiClient.ApiResult res = client.rotateSecret();

        assertTrue(res.ok);
        assertEquals(OLD_VERSION + 1, res.data.optInt("secret_version", 0));
        assertFalse(server.calls.isEmpty());
        assertFalse("la operación fresca difiere de la expirada",
                server.calls.get(0).body.contains(seededOp));
        assertEquals(server.activeSecret, store.readDecryptedConfig().optString("device_secret", ""));
    }

    @Test
    public void noCredentials_returns401WithoutNetwork() {
        FakeConfigStore store = new FakeConfigStore();
        store.setNoConfig();
        SimulatedServer server = new SimulatedServer();
        GatewayApiClient client = newClient(store, server);

        GatewayApiClient.ApiResult res = client.rotateSecret();

        assertFalse(res.ok);
        assertEquals(401, res.statusCode);
        assertEquals("GATEWAY_AUTH_REQUIRED", res.code);
        assertTrue(server.calls.isEmpty());
    }
}
