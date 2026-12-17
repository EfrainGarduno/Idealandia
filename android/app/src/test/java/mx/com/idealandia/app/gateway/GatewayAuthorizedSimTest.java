package mx.com.idealandia.app.gateway;

import org.json.JSONObject;
import org.junit.Test;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import javax.net.ssl.SSLHandshakeException;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

public class GatewayAuthorizedSimTest {

    private static class FakeConfigStore extends GatewayConfigStore {
        private JSONObject config;
        boolean cleared = false;
        int saveCount = 0;

        FakeConfigStore() {
            super();
            try {
                config = new JSONObject();
                config.put("api_base_url", "https://api.example.com");
                config.put("device_uuid", "dev-uuid-1");
                config.put("device_secret", "super-secret-123");
                config.put("secret_version", 5);
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }

        void setNoConfig() {
            config = null;
            saveCount = 0;
            cleared = false;
        }

        void resetCounters() {
            saveCount = 0;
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
            saveCount++;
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

    private static class FakeGetTransport implements GatewayApiClient.HttpTransport {
        interface GetHandler {
            GatewayApiClient.HttpResponse handle(String url, Map<String, String> headers) throws Exception;
        }

        final List<String> getUrls = new ArrayList<>();
        final List<Map<String, String>> getHeaders = new ArrayList<>();
        int postCount = 0;
        GetHandler handler;

        @Override
        public GatewayApiClient.HttpResponse post(String url, Map<String, String> headers, String jsonBody, int connectTimeoutMs, int readTimeoutMs) throws Exception {
            postCount++;
            fail("getAuthorizedSim must never POST (heartbeat/Pull/ACK/despacho prohibidos en esta consulta)");
            return null;
        }

        @Override
        public GatewayApiClient.HttpResponse get(String url, Map<String, String> headers, int connectTimeoutMs, int readTimeoutMs) throws Exception {
            getUrls.add(url);
            getHeaders.add(new HashMap<>(headers));
            return handler.handle(url, headers);
        }
    }

    private static class FakePostTransport implements GatewayApiClient.HttpTransport {
        interface PostHandler {
            GatewayApiClient.HttpResponse handle(String url, Map<String, String> headers, String body) throws Exception;
        }

        final List<String> postUrls = new ArrayList<>();
        final List<Map<String, String>> postHeaders = new ArrayList<>();
        final List<String> postBodies = new ArrayList<>();
        PostHandler handler;

        @Override
        public GatewayApiClient.HttpResponse post(String url, Map<String, String> headers, String jsonBody, int connectTimeoutMs, int readTimeoutMs) throws Exception {
            postUrls.add(url);
            postHeaders.add(new HashMap<>(headers));
            postBodies.add(jsonBody);
            return handler.handle(url, headers, jsonBody);
        }

        boolean postBodiesLeak(String needle) {
            for (String body : postBodies) {
                if (body != null && body.contains(needle)) return true;
            }
            return false;
        }
    }

    private static final String OK_BODY = "{"
            + "\"success\":true,"
            + "\"sim_validada\":true,"
            + "\"sim_identity_mode\":\"CARD_ID\","
            + "\"sim_card_id\":10,"
            + "\"sim_is_embedded\":false,"
            + "\"sim_carrier_id\":2476,"
            + "\"sim_mcc\":\"334\","
            + "\"sim_mnc\":\"140\","
            + "\"sim_mcc_mnc\":\"334140\","
            + "\"sim_slot_index\":0,"
            + "\"sim_identity_epoch\":7,"
            + "\"requires_revalidation\":false,"
            + "\"estado_dispositivo\":\"ACTIVO\","
            + "\"auth_generation\":1,"
            + "\"send_sms_concedido\":false"
            + "}";

    @Test
    public void getAuthorizedSim_ok_returnsBackendIdentityWithoutWriting() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.resetCounters();
        FakeGetTransport http = new FakeGetTransport();
        http.handler = (u, h) -> new GatewayApiClient.HttpResponse(200, OK_BODY);

        GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
        GatewayApiClient.ApiResult resp = client.getAuthorizedSim();

        assertTrue(resp.ok);
        assertEquals(200, resp.statusCode);
        assertTrue(resp.data.getBoolean("sim_validada"));
        assertEquals("CARD_ID", resp.data.getString("sim_identity_mode"));
        assertEquals(10, resp.data.getInt("sim_card_id"));
        assertFalse(resp.data.getBoolean("sim_is_embedded"));
        assertEquals(2476, resp.data.getInt("sim_carrier_id"));
        assertEquals("334", resp.data.getString("sim_mcc"));
        assertEquals("140", resp.data.getString("sim_mnc"));
        assertEquals("334140", resp.data.getString("sim_mcc_mnc"));
        assertEquals(0, resp.data.getInt("sim_slot_index"));
        assertEquals(7, resp.data.getInt("sim_identity_epoch"));
        assertFalse(resp.data.getBoolean("requires_revalidation"));
        assertEquals("ACTIVO", resp.data.getString("estado_dispositivo"));
        assertEquals(1, resp.data.getInt("auth_generation"));
        assertFalse(resp.data.getBoolean("send_sms_concedido"));

        assertEquals(1, http.getUrls.size());
        assertTrue(http.getUrls.get(0).endsWith("/api/gateway/sms/authorized-sim"));
        assertEquals("Bearer super-secret-123", http.getHeaders.get(0).get("Authorization"));
        assertEquals("dev-uuid-1", http.getHeaders.get(0).get("X-Gateway-Device-Id"));
        assertEquals(0, http.postCount);

        assertEquals(0, store.saveCount);
        assertFalse(store.cleared);
        assertTrue(store.readDecryptedConfig() != null);
    }

    @Test
    public void getAuthorizedSim_explicitRevoked_clearsCredentials() {
        FakeConfigStore store = new FakeConfigStore();
        store.resetCounters();
        FakeGetTransport http = new FakeGetTransport();
        http.handler = (u, h) -> new GatewayApiClient.HttpResponse(403,
                "{\"code\":\"GATEWAY_REVOKED\",\"error\":\"revocado\"}");

        GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
        GatewayApiClient.ApiResult resp = client.getAuthorizedSim();

        assertFalse(resp.ok);
        assertEquals(403, resp.statusCode);
        assertEquals("GATEWAY_REVOKED", resp.code);
        assertTrue("403 GATEWAY_REVOKED explícito en GET debe limpiar credenciales locales", store.cleared);
        assertNull(store.readDecryptedConfig());
        assertEquals(0, store.saveCount);
        assertEquals(0, http.postCount);
    }

    @Test
    public void getAuthorizedSim_ambiguousErrors_doNotClearCredentials() {
        int[] statuses = {401, 500, 503};
        String[] codes = {"GATEWAY_INVALID_CREDENTIALS", "INTERNAL_ERROR", "UNAVAILABLE"};
        for (int i = 0; i < statuses.length; i++) {
            FakeConfigStore store = new FakeConfigStore();
            store.resetCounters();
            FakeGetTransport http = new FakeGetTransport();
            final int status = statuses[i];
            final String code = codes[i];
            http.handler = (u, h) -> new GatewayApiClient.HttpResponse(status,
                    "{\"code\":\"" + code + "\",\"error\":\"ambiguo\"}");

            GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
            GatewayApiClient.ApiResult resp = client.getAuthorizedSim();

            assertFalse(resp.ok);
            assertEquals(status, resp.statusCode);
            assertEquals(code, resp.code);
            assertFalse("error ambiguo " + status + " no debe limpiar credenciales", store.cleared);
            assertNotNull(store.readDecryptedConfig());
            assertEquals(0, store.saveCount);
            assertEquals(0, http.postCount);
        }
    }

    @Test
    public void getAuthorizedSim_networkError_classifiedAsNetwork() {
        FakeConfigStore store = new FakeConfigStore();
        FakeGetTransport http = new FakeGetTransport();
        http.handler = (u, h) -> { throw new IOException("connect failed"); };

        GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
        GatewayApiClient.ApiResult resp = client.getAuthorizedSim();

        assertFalse(resp.ok);
        assertEquals("NETWORK_ERROR", resp.code);
        assertEquals(0, http.postCount);
    }

    @Test
    public void getAuthorizedSim_tlsError_classifiedAsTls() {
        FakeConfigStore store = new FakeConfigStore();
        FakeGetTransport http = new FakeGetTransport();
        http.handler = (u, h) -> { throw new SSLHandshakeException("bad certificate"); };

        GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
        GatewayApiClient.ApiResult resp = client.getAuthorizedSim();

        assertFalse(resp.ok);
        assertEquals("TLS_ERROR", resp.code);
        assertEquals(0, http.postCount);
    }

    @Test
    public void getAuthorizedSim_noCredentials_makesNoRequest() {
        FakeConfigStore store = new FakeConfigStore();
        store.setNoConfig();
        FakeGetTransport http = new FakeGetTransport();
        http.handler = (u, h) -> { throw new AssertionError("no debe llamarse a la red sin credenciales locales"); };

        GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
        GatewayApiClient.ApiResult resp = client.getAuthorizedSim();

        assertFalse(resp.ok);
        assertEquals("GATEWAY_AUTH_REQUIRED", resp.code);
        assertEquals(0, http.getUrls.size());
        assertEquals(0, http.postCount);
    }

    // F10.6B: contrato de rotación en dos fases (prepare con el secreto
    // activo enviando solo el hash; confirm solo con el secreto pendiente).
    // Estos casos sustituyen las aserciones del contrato de un paso retirado,
    // conservando la intención: persistir sin exponer, red conserva el
    // activo, revocado limpia todo y respuesta inválida no promueve.
    @Test
    public void rotateSecret_success_persistsNewSecretWithoutExposingIt() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.resetCounters();
        FakePostTransport http = new FakePostTransport();
        final String[] proposedSecret = new String[1];
        final String[] preparedHash = new String[1];
        http.handler = (u, h, b) -> {
            if (u.endsWith("/api/gateway/sms/rotate-secret/prepare")) {
                JSONObject body = new JSONObject(b);
                preparedHash[0] = body.optString("secret_hash_pendiente", "");
                assertEquals(6, body.optInt("secret_version_pendiente", 0));
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"operacion_id\":\"" + body.optString("operacion_id", "")
                                + "\",\"secret_version_pendiente\":6}");
            }
            if (u.endsWith("/api/gateway/sms/rotate-secret/confirm")) {
                String token = h.get("Authorization").replaceFirst("(?i)^Bearer\\s+", "");
                proposedSecret[0] = token;
                java.security.MessageDigest digest = java.security.MessageDigest.getInstance("SHA-256");
                byte[] hash = digest.digest(token.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                StringBuilder hex = new StringBuilder();
                for (byte value : hash) {
                    hex.append(Character.forDigit((value >> 4) & 0xF, 16));
                    hex.append(Character.forDigit(value & 0xF, 16));
                }
                assertEquals("confirm debe acreditar el secreto cuyo hash se preparó",
                        preparedHash[0], hex.toString());
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"device_uuid\":\"dev-uuid-1\","
                                + "\"secret_version\":6,\"ya_confirmada\":false}");
            }
            throw new AssertionError("URL inesperada: " + u);
        };

        GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
        GatewayApiClient.ApiResult resp = client.rotateSecret();

        assertTrue(resp.ok);
        assertEquals(200, resp.statusCode);
        assertEquals("OK", resp.code);
        assertEquals(2, http.postUrls.size());
        assertTrue(http.postUrls.get(0).endsWith("/api/gateway/sms/rotate-secret/prepare"));
        assertEquals("Bearer super-secret-123", http.postHeaders.get(0).get("Authorization"));
        assertEquals("dev-uuid-1", http.postHeaders.get(0).get("X-Gateway-Device-Id"));
        assertTrue(http.postUrls.get(1).endsWith("/api/gateway/sms/rotate-secret/confirm"));
        assertNotNull(proposedSecret[0]);
        assertTrue(proposedSecret[0].startsWith("gw1_"));
        assertEquals("Bearer " + proposedSecret[0], http.postHeaders.get(1).get("Authorization"));
        assertFalse("ningún cuerpo debe llevar el secreto en claro",
                http.postBodiesLeak(proposedSecret[0]));

        JSONObject persisted = store.readDecryptedConfig();
        assertNotNull(persisted);
        assertEquals(proposedSecret[0], persisted.getString("device_secret"));
        assertEquals(proposedSecret[0].substring(0, 12), persisted.getString("secret_prefix"));
        assertEquals(6, persisted.getInt("secret_version"));
        assertEquals("dev-uuid-1", persisted.getString("device_uuid"));
        assertFalse(store.cleared);
        assertEquals("savePending + promote", 2, store.saveCount);
        assertNull(store.readPendingRotation());

        assertNotNull(resp.data);
        assertFalse(resp.data.has("device_secret"));
        assertFalse(resp.data.toString().contains(proposedSecret[0]));
        assertEquals(6, resp.data.getInt("secret_version"));
    }

    @Test
    public void rotateSecret_networkError_keepsCurrentSecret() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.resetCounters();
        FakePostTransport http = new FakePostTransport();
        http.handler = (u, h, b) -> { throw new IOException("connect failed"); };

        GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
        GatewayApiClient.ApiResult resp = client.rotateSecret();

        assertFalse(resp.ok);
        assertEquals("NETWORK_ERROR", resp.code);
        assertFalse(store.cleared);
        // F10.6B: el pendiente se persiste cifrado ANTES del primer POST por
        // diseño (recuperación ante pérdida); el secreto ACTIVO no se toca.
        assertEquals(1, store.saveCount);
        assertEquals("super-secret-123", store.readDecryptedConfig().getString("device_secret"));
        assertNotNull("el pendiente debe conservarse para reanudar", store.readPendingRotation());
    }

    @Test
    public void rotateSecret_explicitRevoked_clearsCredentials() {
        FakeConfigStore store = new FakeConfigStore();
        store.resetCounters();
        FakePostTransport http = new FakePostTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(403,
                "{\"code\":\"GATEWAY_REVOKED\",\"error\":\"revocado\"}");

        GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
        GatewayApiClient.ApiResult resp = client.rotateSecret();

        assertFalse(resp.ok);
        assertEquals(403, resp.statusCode);
        assertEquals("GATEWAY_REVOKED", resp.code);
        assertTrue(store.cleared);
        assertNull(store.readDecryptedConfig());
        // F10.6B: savePending precedió al POST que reveló la revocación; el
        // clearAll posterior elimina credenciales y pendiente por igual.
        assertEquals(1, store.saveCount);
    }

    @Test
    public void rotateSecret_pendingNotFound_discardsPendingWithoutClearingOrPromoting() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.resetCounters();
        FakePostTransport http = new FakePostTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/api/gateway/sms/rotate-secret/prepare")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
            }
            return new GatewayApiClient.HttpResponse(404,
                    "{\"code\":\"ROTATION_PENDING_NOT_FOUND\",\"error\":\"sin pendiente\"}");
        };

        GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
        GatewayApiClient.ApiResult resp = client.rotateSecret();

        assertFalse(resp.ok);
        assertEquals("ROTATION_PENDING_NOT_FOUND", resp.code);
        assertFalse(store.cleared);
        assertEquals("super-secret-123", store.readDecryptedConfig().getString("device_secret"));
        assertNull("el pendiente huérfano debe descartarse", store.readPendingRotation());
    }
}
