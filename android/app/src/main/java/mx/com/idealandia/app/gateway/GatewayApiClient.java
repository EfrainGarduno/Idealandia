package mx.com.idealandia.app.gateway;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

/**
 * Cliente HTTPS nativo Java para comunicación M2M con el Gateway SMS (/api/gateway/sms/*).
 * Lee credenciales exclusivamente desde GatewayConfigStore y jamás expone device_secret a JS.
 */
public class GatewayApiClient {

    public interface HttpTransport {
        HttpResponse post(String url, Map<String, String> headers, String jsonBody, int connectTimeoutMs, int readTimeoutMs) throws Exception;

        // GET de solo lectura (p. ej. identidad SIM autorizada). Método default para no
        // romper transportes existentes basados únicamente en POST (lambdas y fakes).
        default HttpResponse get(String url, Map<String, String> headers, int connectTimeoutMs, int readTimeoutMs) throws Exception {
            throw new UnsupportedOperationException("GET no soportado por este transporte");
        }
    }

    public static class HttpResponse {
        public final int statusCode;
        public final String body;

        public HttpResponse(int statusCode, String body) {
            this.statusCode = statusCode;
            this.body = body;
        }
    }

    public static class ApiResult {
        public final boolean ok;
        public final int statusCode;
        public final String code;
        public final String message;
        public final JSONObject data;

        public ApiResult(boolean ok, int statusCode, String code, String message, JSONObject data) {
            this.ok = ok;
            this.statusCode = statusCode;
            this.code = code;
            this.message = message;
            this.data = data;
        }
    }

    private final GatewayConfigStore store;
    private final HttpTransport transport;
    private final int connectTimeoutMs;
    private final int readTimeoutMs;

    public GatewayApiClient(GatewayConfigStore store) {
        this(store, new DefaultHttpsTransport(), 15000, 20000);
    }

    public GatewayApiClient(GatewayConfigStore store, HttpTransport transport, int connectTimeoutMs, int readTimeoutMs) {
        this.store = store;
        this.transport = transport;
        this.connectTimeoutMs = connectTimeoutMs;
        this.readTimeoutMs = readTimeoutMs;
    }

    public ApiResult enroll(String apiBaseUrl, String enrollmentToken, JSONObject telemetryPayload) {
        try {
            if (apiBaseUrl == null || !apiBaseUrl.trim().startsWith("https://")) {
                return new ApiResult(false, 400, "HTTPS_REQUIRED", "Se requiere URL base HTTPS.", null);
            }
            if (enrollmentToken == null || !enrollmentToken.trim().startsWith("gwe_")) {
                return new ApiResult(false, 400, "INVALID_ENROLLMENT_TOKEN", "Token de enrolamiento inválido.", null);
            }
            JSONObject body = telemetryPayload != null ? new JSONObject(telemetryPayload.toString()) : new JSONObject();
            body.put("enrollment_token", enrollmentToken.trim());

            String url = trimTrailingSlash(apiBaseUrl) + "/api/gateway/sms/enroll";
            Map<String, String> headers = new HashMap<>();
            headers.put("Content-Type", "application/json");
            headers.put("Accept", "application/json");

            HttpResponse resp = transport.post(url, headers, body.toString(), connectTimeoutMs, readTimeoutMs);
            JSONObject json = parseJsonSafe(resp.body);
            if (resp.statusCode >= 200 && resp.statusCode < 300 && json != null && json.optBoolean("success", false)) {
                JSONObject cfg = new JSONObject();
                cfg.put("api_base_url", trimTrailingSlash(apiBaseUrl));
                cfg.put("device_uuid", json.getString("device_uuid"));
                cfg.put("device_secret", json.getString("device_secret"));
                cfg.put("secret_version", json.optInt("secret_version", 1));
                store.saveConfig(cfg);
                JSONObject verified = store.readDecryptedConfig();
                if (verified == null
                        || !cfg.getString("device_uuid").equals(verified.optString("device_uuid", ""))
                        || verified.optString("device_secret", "").isEmpty()) {
                    return new ApiResult(false, 500, "SECURE_STORAGE_VERIFY_FAILED", "No se pudo verificar el almacenamiento cifrado.", null);
                }

                // Retornar únicamente metadatos seguros (sin device_secret)
                JSONObject safe = new JSONObject();
                safe.put("device_uuid", json.getString("device_uuid"));
                safe.put("estado", json.optString("estado", "ACTIVO"));
                safe.put("sim_identity_mode", json.optString("sim_identity_mode", "UNVERIFIED"));
                safe.put("sim_validada", json.optInt("sim_validada", 0));
                return new ApiResult(true, resp.statusCode, "OK", "Enrolamiento completado.", safe);
            }
            return buildErrorResult(resp.statusCode, json, "Error en enrolamiento.");
        } catch (Exception e) {
            return new ApiResult(false, 0, "NETWORK_ERROR", GatewayConfigStore.sanitizeErrorMessage(e), null);
        }
    }

    public ApiResult heartbeat(JSONObject simJson, JSONObject deviceFlags) {
        JSONObject body;
        try {
            body = deviceFlags != null ? new JSONObject(deviceFlags.toString()) : new JSONObject();
        } catch (Exception e) {
            body = new JSONObject();
        }
        if (simJson != null) {
            try { body.put("sim", simJson); } catch (Exception ignored) {}
        }
        ApiResult res = postAuthenticated("/api/gateway/sms/heartbeat", body);
        if (res.ok && res.data != null && res.data.optInt("sim_validada", 0) == 1) {
            JSONObject authProfile = res.data.optJSONObject("authorized_sim_profile");
            if (authProfile != null) {
                try {
                    JSONObject cfg = store.readDecryptedConfig();
                    if (cfg != null) {
                        authProfile.put("sim_identity_epoch", res.data.optInt("sim_identity_epoch", 0));
                        authProfile.put("requires_revalidation", res.data.optInt("requires_revalidation", 0) == 1);
                        cfg.put("sealed_authorized_sim", authProfile);
                        store.saveConfig(cfg);
                JSONObject verified = store.readDecryptedConfig();
                if (verified == null
                        || !cfg.getString("device_uuid").equals(verified.optString("device_uuid", ""))
                        || verified.optString("device_secret", "").isEmpty()) {
                    return new ApiResult(false, 500, "SECURE_STORAGE_VERIFY_FAILED", "No se pudo verificar el almacenamiento cifrado.", null);
                }
                    }
                } catch (Exception ignored) {
                }
            }
        }
        return res;
    }

    // Consulta autenticada estrictamente de solo lectura de la identidad SIM autorizada
    // en el backend. No ejecuta heartbeat/Pull/ACK/reportResult ni guarda
    // sealed_authorized_sim. Localmente solo limpia credenciales ante un 403
    // GATEWAY_REVOKED explícito (F10.3/H-01); ante red/TLS/401/5xx ambiguos las conserva.
    public ApiResult getAuthorizedSim() {
        return getAuthenticated("/api/gateway/sms/authorized-sim");
    }

    /**
     * Rotación de secreto del dispositivo en dos fases (F10.6B), recuperable
     * ante pérdida de respuesta en cualquier punto:
     * 1) Si existe un pendiente local vigente se reanuda confirmándolo.
     * 2) Si no, se genera el secreto propuesto (SecureRandom), se persiste
     *    cifrado localmente ANTES de hablar con el backend y se envía solo
     *    su hash SHA-256 en prepare (autenticado con el secreto activo).
     * 3) Confirm se autentica únicamente con el secreto pendiente.
     * 4) Solo tras la confirmación del backend se promueve el pendiente a
     *    activo (CAS en GatewayConfigStore). Ante error ambiguo de red el
     *    pendiente se conserva y la siguiente llamada reanuda; ante estados
     *    del servidor que ya no corresponden (no encontrado/expirado/
     *    mismatch) el pendiente local se descarta.
     * Nunca devuelve el secreto en ApiResult.data.
     */
    public ApiResult rotateSecret() {
        JSONObject before;
        try {
            before = store.readDecryptedConfig();
        } catch (Exception e) {
            return new ApiResult(false, 500, "SECURE_STORAGE_VERIFY_FAILED",
                    GatewayConfigStore.sanitizeErrorMessage(e), null);
        }
        if (before == null || before.optString("device_uuid", "").isEmpty()
                || before.optString("device_secret", "").isEmpty()) {
            return new ApiResult(false, 401, "GATEWAY_AUTH_REQUIRED", "Dispositivo sin credenciales locales.", null);
        }
        String uuid = before.optString("device_uuid", "");
        String currentSecret = before.optString("device_secret", "");

        JSONObject pending = store.readPendingRotation();
        if (pending != null) {
            long expiresAtMs = pending.optLong("pending_expires_at_ms", 0L);
            String pendingSecret = pending.optString("pending_secret", "");
            String pendingOperacion = pending.optString("pending_operacion_id", "");
            int pendingVersion = pending.optInt("pending_secret_version", 0);
            if (pendingSecret.isEmpty() || pendingOperacion.isEmpty() || pendingVersion <= 0
                    || expiresAtMs <= System.currentTimeMillis()) {
                try {
                    store.clearPendingRotation();
                } catch (Exception e) {
                    return new ApiResult(false, 500, "SECURE_STORAGE_VERIFY_FAILED",
                            GatewayConfigStore.sanitizeErrorMessage(e), null);
                }
            } else {
                JSONObject confirmBody = new JSONObject();
                try {
                    confirmBody.put("operacion_id", pendingOperacion);
                } catch (Exception ignored) {
                }
                ApiResult conf = postWithBearerToken("/api/gateway/sms/rotate-secret/confirm",
                        confirmBody, pendingSecret);
                if (!conf.ok) {
                    if (isRotationStateLostCode(conf.code)) {
                        clearPendingRotationQuietly();
                    }
                    return conf;
                }
                return promotePendingRotation(uuid, currentSecret, pendingOperacion,
                        pendingVersion, pending.optString("pending_secret_prefix", ""), conf.statusCode);
            }
        }

        String proposedSecret = generateProposedDeviceSecret();
        String operacionId = UUID.randomUUID().toString();
        String proposedHash = sha256Hex(proposedSecret);
        String proposedPrefix = proposedSecret.substring(0, Math.min(12, proposedSecret.length()));
        int currentVersion = before.optInt("secret_version", 1);
        if (currentVersion < 1) currentVersion = 1;
        int pendingVersion = currentVersion + 1;
        long expiresAtMs = System.currentTimeMillis() + ROTATION_PENDING_TTL_MS;
        boolean saved;
        try {
            saved = store.savePendingRotation(uuid, currentSecret, proposedSecret,
                    proposedPrefix, pendingVersion, operacionId, expiresAtMs);
        } catch (Exception e) {
            return new ApiResult(false, 500, "SECURE_STORAGE_VERIFY_FAILED",
                    GatewayConfigStore.sanitizeErrorMessage(e), null);
        }
        if (!saved) {
            return new ApiResult(false, 500, "SECURE_STORAGE_VERIFY_FAILED",
                    "No se pudo persistir la rotación pendiente en el almacenamiento cifrado.", null);
        }

        JSONObject prepareBody = new JSONObject();
        try {
            prepareBody.put("operacion_id", operacionId);
            prepareBody.put("secret_hash_pendiente", proposedHash);
            prepareBody.put("secret_prefix_pendiente", proposedPrefix);
            prepareBody.put("secret_version_pendiente", pendingVersion);
        } catch (Exception ignored) {
        }
        ApiResult prep = postAuthenticated("/api/gateway/sms/rotate-secret/prepare", prepareBody);
        if (!prep.ok) {
            // Pendiente conservado: el siguiente intento reanuda por confirm.
            return prep;
        }

        JSONObject confirmBody = new JSONObject();
        try {
            confirmBody.put("operacion_id", operacionId);
        } catch (Exception ignored) {
        }
        ApiResult conf = postWithBearerToken("/api/gateway/sms/rotate-secret/confirm",
                confirmBody, proposedSecret);
        if (!conf.ok) {
            if (isRotationStateLostCode(conf.code)) {
                clearPendingRotationQuietly();
            }
            return conf;
        }
        return promotePendingRotation(uuid, currentSecret, operacionId,
                pendingVersion, proposedPrefix, conf.statusCode);
    }

    private static final long ROTATION_PENDING_TTL_MS = 10L * 60L * 1000L;

    private ApiResult promotePendingRotation(String uuid, String currentSecret, String operacionId,
                                             int pendingVersion, String pendingPrefix, int statusCode) {
        boolean promoted;
        try {
            promoted = store.promotePendingRotation(uuid, currentSecret, operacionId);
        } catch (Exception e) {
            return new ApiResult(false, 500, "SECURE_STORAGE_VERIFY_FAILED",
                    GatewayConfigStore.sanitizeErrorMessage(e), null);
        }
        if (!promoted) {
            // El backend ya confirmó; el pendiente local se conserva para que
            // el siguiente intento re-confirme (idempotente) y promueva.
            return new ApiResult(false, 500, "SECURE_STORAGE_VERIFY_FAILED",
                    "No se pudo verificar el almacenamiento cifrado del secreto rotado.", null);
        }
        JSONObject safe = new JSONObject();
        try {
            safe.put("device_uuid", uuid);
            safe.put("secret_version", pendingVersion);
            if (pendingPrefix != null && !pendingPrefix.isEmpty()) {
                safe.put("secret_prefix", pendingPrefix);
            }
        } catch (Exception ignored) {
        }
        return new ApiResult(true, statusCode, "OK", "Rotación de secreto completada.", safe);
    }

    private void clearPendingRotationQuietly() {
        try {
            store.clearPendingRotation();
        } catch (Exception ignored) {
        }
    }

    private static boolean isRotationStateLostCode(String code) {
        return "ROTATION_PENDING_NOT_FOUND".equals(code)
                || "ROTATION_PENDING_EXPIRED".equals(code)
                || "ROTATION_OPERATION_MISMATCH".equals(code);
    }

    private static String generateProposedDeviceSecret() {
        byte[] randomBytes = new byte[32];
        new SecureRandom().nextBytes(randomBytes);
        return "gw1_" + base64UrlNoPadding(randomBytes);
    }

    private static String sha256Hex(String value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] hash = digest.digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(hash.length * 2);
            for (byte b : hash) {
                hex.append(Character.forDigit((b >> 4) & 0xF, 16));
                hex.append(Character.forDigit(b & 0xF, 16));
            }
            return hex.toString();
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 no disponible", e);
        }
    }

    private static String base64UrlNoPadding(byte[] data) {
        char[] alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".toCharArray();
        StringBuilder out = new StringBuilder((data.length * 4 + 2) / 3);
        int i = 0;
        while (i + 3 <= data.length) {
            int triple = ((data[i] & 0xFF) << 16) | ((data[i + 1] & 0xFF) << 8) | (data[i + 2] & 0xFF);
            out.append(alphabet[(triple >> 18) & 0x3F]);
            out.append(alphabet[(triple >> 12) & 0x3F]);
            out.append(alphabet[(triple >> 6) & 0x3F]);
            out.append(alphabet[triple & 0x3F]);
            i += 3;
        }
        int remaining = data.length - i;
        if (remaining == 1) {
            int value = (data[i] & 0xFF) << 16;
            out.append(alphabet[(value >> 18) & 0x3F]);
            out.append(alphabet[(value >> 12) & 0x3F]);
        } else if (remaining == 2) {
            int value = ((data[i] & 0xFF) << 16) | ((data[i + 1] & 0xFF) << 8);
            out.append(alphabet[(value >> 18) & 0x3F]);
            out.append(alphabet[(value >> 12) & 0x3F]);
            out.append(alphabet[(value >> 6) & 0x3F]);
        }
        return out.toString();
    }

    private ApiResult postWithBearerToken(String path, JSONObject body, String bearerToken) {
        try {
            JSONObject cfg = store.readDecryptedConfig();
            if (cfg == null || cfg.optString("device_uuid", "").isEmpty()) {
                return new ApiResult(false, 401, "GATEWAY_AUTH_REQUIRED", "Dispositivo sin credenciales locales.", null);
            }
            if (bearerToken == null || bearerToken.isEmpty()) {
                return new ApiResult(false, 401, "GATEWAY_AUTH_REQUIRED", "Dispositivo sin credenciales locales.", null);
            }
            String baseUrl = cfg.optString("api_base_url", "");
            if (!baseUrl.startsWith("https://")) {
                return new ApiResult(false, 400, "HTTPS_REQUIRED", "URL base inválida.", null);
            }
            Map<String, String> headers = new HashMap<>();
            headers.put("Content-Type", "application/json");
            headers.put("Accept", "application/json");
            headers.put("X-Gateway-Device-Id", cfg.getString("device_uuid"));
            headers.put("Authorization", "Bearer " + bearerToken);

            HttpResponse resp = transport.post(baseUrl + path, headers, body.toString(), connectTimeoutMs, readTimeoutMs);
            JSONObject json = parseJsonSafe(resp.body);
            if (resp.statusCode == 403 && json != null && "GATEWAY_REVOKED".equals(json.optString("code"))) {
                store.clearAll();
            }
            if (resp.statusCode >= 200 && resp.statusCode < 300) {
                return new ApiResult(true, resp.statusCode, "OK", "OK", json);
            }
            return buildErrorResult(resp.statusCode, json, "Error HTTP " + resp.statusCode);
        } catch (Exception e) {
            return new ApiResult(false, 0, "NETWORK_ERROR", GatewayConfigStore.sanitizeErrorMessage(e), null);
        }
    }

    private volatile String harnessTestToken = null;

    public void setHarnessTestToken(String token) {
        this.harnessTestToken = token;
    }

    public ApiResult requestHarnessToken() {
        return postAuthenticated("/api/gateway/sms/harness-token", new JSONObject());
    }

    public ApiResult pull(int limit, JSONObject simJson) {
        JSONObject body = new JSONObject();
        try {
            body.put("limit", Math.max(1, Math.min(limit, 10)));
            if (simJson != null) body.put("sim", simJson);
            if (harnessTestToken != null) body.put("test_auth_token", harnessTestToken);
        } catch (Exception ignored) {
        }
        return postAuthenticated("/api/gateway/sms/pull", body);
    }

    public ApiResult ack(String mensajeUuid, String leaseToken, JSONObject simJson) {
        JSONObject body = new JSONObject();
        try {
            body.put("lease_token", leaseToken);
            if (simJson != null) body.put("sim", simJson);
            if (harnessTestToken != null) body.put("test_auth_token", harnessTestToken);
        } catch (Exception ignored) {
        }
        return postAuthenticated("/api/gateway/sms/" + mensajeUuid + "/ack", body);
    }

    public ApiResult authorizeDispatch(String mensajeUuid) {
        return postAuthenticated("/api/gateway/sms/" + mensajeUuid + "/authorize-dispatch", new JSONObject());
    }

    public ApiResult commitDispatch(String mensajeUuid, String dispatchAuthToken) {
        JSONObject body = new JSONObject();
        try {
            body.put("dispatch_auth_token", dispatchAuthToken);
        } catch (Exception ignored) {}
        return postAuthenticated("/api/gateway/sms/" + mensajeUuid + "/commit-dispatch", body);
    }

    public ApiResult reportResult(String mensajeUuid, JSONObject resultPayload) {
        JSONObject body = resultPayload != null ? resultPayload : new JSONObject();
        try {
            if (harnessTestToken != null && !body.has("test_auth_token")) {
                body.put("test_auth_token", harnessTestToken);
            }
        } catch (Exception ignored) {}
        return postAuthenticated("/api/gateway/sms/" + mensajeUuid + "/resultado", body);
    }

    private ApiResult postAuthenticated(String path, JSONObject body) {
        try {
            JSONObject cfg = store.readDecryptedConfig();
            if (cfg == null || cfg.optString("device_uuid", "").isEmpty() || cfg.optString("device_secret", "").isEmpty()) {
                return new ApiResult(false, 401, "GATEWAY_AUTH_REQUIRED", "Dispositivo sin credenciales locales.", null);
            }
            String baseUrl = cfg.optString("api_base_url", "");
            if (!baseUrl.startsWith("https://")) {
                return new ApiResult(false, 400, "HTTPS_REQUIRED", "URL base inválida.", null);
            }
            Map<String, String> headers = new HashMap<>();
            headers.put("Content-Type", "application/json");
            headers.put("Accept", "application/json");
            headers.put("X-Gateway-Device-Id", cfg.getString("device_uuid"));
            headers.put("Authorization", "Bearer " + cfg.getString("device_secret"));

            HttpResponse resp = transport.post(baseUrl + path, headers, body.toString(), connectTimeoutMs, readTimeoutMs);
            JSONObject json = parseJsonSafe(resp.body);
            if (resp.statusCode == 403 && json != null && "GATEWAY_REVOKED".equals(json.optString("code"))) {
                store.clearAll();
            }
            if (resp.statusCode >= 200 && resp.statusCode < 300) {
                return new ApiResult(true, resp.statusCode, "OK", "OK", json);
            }
            return buildErrorResult(resp.statusCode, json, "Error HTTP " + resp.statusCode);
        } catch (Exception e) {
            return new ApiResult(false, 0, "NETWORK_ERROR", GatewayConfigStore.sanitizeErrorMessage(e), null);
        }
    }

    // GET autenticado de solo lectura respecto al backend. F10.3/H-01: ante un
    // 403 GATEWAY_REVOKED explícito sí limpia las credenciales locales (igual que
    // POST), pero nunca ante errores ambiguos (red, TLS, 401, 5xx u otros códigos).
    private ApiResult getAuthenticated(String path) {
        try {
            JSONObject cfg = store.readDecryptedConfig();
            if (cfg == null || cfg.optString("device_uuid", "").isEmpty() || cfg.optString("device_secret", "").isEmpty()) {
                return new ApiResult(false, 401, "GATEWAY_AUTH_REQUIRED", "Dispositivo sin credenciales locales.", null);
            }
            String baseUrl = cfg.optString("api_base_url", "");
            if (!baseUrl.startsWith("https://")) {
                return new ApiResult(false, 400, "HTTPS_REQUIRED", "URL base inválida.", null);
            }
            Map<String, String> headers = new HashMap<>();
            headers.put("Accept", "application/json");
            headers.put("X-Gateway-Device-Id", cfg.getString("device_uuid"));
            headers.put("Authorization", "Bearer " + cfg.getString("device_secret"));

            HttpResponse resp = transport.get(baseUrl + path, headers, connectTimeoutMs, readTimeoutMs);
            JSONObject json = parseJsonSafe(resp.body);
            if (resp.statusCode == 403 && json != null && "GATEWAY_REVOKED".equals(json.optString("code"))) {
                store.clearAll();
            }
            if (resp.statusCode >= 200 && resp.statusCode < 300) {
                return new ApiResult(true, resp.statusCode, "OK", "OK", json);
            }
            return buildErrorResult(resp.statusCode, json, "Error HTTP " + resp.statusCode);
        } catch (Exception e) {
            String code = isTlsFailure(e) ? "TLS_ERROR" : "NETWORK_ERROR";
            return new ApiResult(false, 0, code, GatewayConfigStore.sanitizeErrorMessage(e), null);
        }
    }

    private static boolean isTlsFailure(Throwable t) {
        Throwable cur = t;
        while (cur != null) {
            if (cur instanceof javax.net.ssl.SSLException) {
                return true;
            }
            cur = cur.getCause();
        }
        return false;
    }

    private ApiResult buildErrorResult(int statusCode, JSONObject json, String fallbackMsg) {
        String code = json != null ? json.optString("code", "HTTP_" + statusCode) : "HTTP_" + statusCode;
        String msg = json != null ? json.optString("error", fallbackMsg) : fallbackMsg;
        return new ApiResult(false, statusCode, code, msg, json);
    }

    private static JSONObject parseJsonSafe(String raw) {
        if (raw == null || raw.trim().isEmpty()) return null;
        try {
            return new JSONObject(raw);
        } catch (Exception e) {
            return null;
        }
    }

    private static String trimTrailingSlash(String url) {
        return url.endsWith("/") ? url.substring(0, url.length() - 1) : url;
    }

    public static class DefaultHttpsTransport implements HttpTransport {
        @Override
        public HttpResponse post(String urlStr, Map<String, String> headers, String jsonBody, int connectTimeoutMs, int readTimeoutMs) throws Exception {
            URL url = new URL(urlStr);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(readTimeoutMs);
            conn.setDoOutput(true);
            conn.setUseCaches(false);
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                conn.setRequestProperty(entry.getKey(), entry.getValue());
            }
            byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
            int status = conn.getResponseCode();
            InputStream is = (status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream();
            StringBuilder sb = new StringBuilder();
            if (is != null) {
                try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) {
                        sb.append(line);
                    }
                }
            }
            conn.disconnect();
            return new HttpResponse(status, sb.toString());
        }

        // GET sin cuerpo. Para URLs https://, URL.openConnection() devuelve un
        // HttpsURLConnection con la validación TLS y de hostname por defecto de la
        // plataforma; este transporte nunca instala un TrustManager permisivo.
        @Override
        public HttpResponse get(String urlStr, Map<String, String> headers, int connectTimeoutMs, int readTimeoutMs) throws Exception {
            URL url = new URL(urlStr);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(readTimeoutMs);
            conn.setDoOutput(false);
            conn.setUseCaches(false);
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                conn.setRequestProperty(entry.getKey(), entry.getValue());
            }
            int status = conn.getResponseCode();
            InputStream is = (status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream();
            StringBuilder sb = new StringBuilder();
            if (is != null) {
                try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) {
                        sb.append(line);
                    }
                }
            }
            conn.disconnect();
            return new HttpResponse(status, sb.toString());
        }
    }
}
