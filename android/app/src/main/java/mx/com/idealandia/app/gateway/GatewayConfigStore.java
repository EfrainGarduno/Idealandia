package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.UUID;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Almacén nativo cifrado para credenciales y huella SIM autorizada del Gateway SMS.
 * Utiliza AndroidKeyStore (AES/GCM/NoPadding) y archivo privado en noBackupFilesDir.
 * Nunca persiste secretos en SharedPreferences ni los expone en logs o WebView.
 */
public class GatewayConfigStore {

    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "idealandia_sms_gateway_aes_key";
    private static final String CIPHER_TRANSFORMATION = "AES/GCM/NoPadding";
    private static final String CREDS_FILENAME = "gateway_creds.enc";
    private static final int GCM_IV_LENGTH = 12;
    private static final int GCM_TAG_BITS = 128;

    private final File credsFile;

    protected GatewayConfigStore() {
        this.credsFile = null;
    }

    public GatewayConfigStore(Context context) {
        if (context == null) {
            throw new IllegalArgumentException("Context requerido para GatewayConfigStore");
        }
        File noBackupDir = context.getNoBackupFilesDir();
        if (!noBackupDir.exists() && !noBackupDir.mkdirs()) {
            throw new IllegalStateException("No se pudo inicializar noBackupFilesDir");
        }
        this.credsFile = new File(noBackupDir, CREDS_FILENAME);
    }

    public static String sanitizeErrorMessage(Throwable t) {
        if (t == null || t.getMessage() == null) {
            return "Error interno de almacenamiento seguro";
        }
        String msg = t.getMessage();
        msg = msg.replaceAll("gw[1e]_[A-Za-z0-9_-]{6,}", "[REDACTED]");
        msg = msg.replaceAll("Bearer\\s+[A-Za-z0-9\\-._~+/]+=*", "Bearer [REDACTED]");
        return msg;
    }

    public synchronized boolean hasCredentials() {
        try {
            JSONObject obj = readDecryptedConfig();
            return obj != null
                    && obj.optString("device_uuid", "").length() > 0
                    && obj.optString("device_secret", "").length() > 0;
        } catch (Exception e) {
            return false;
        }
    }

    public synchronized boolean isGatewayServiceEnabled() {
        try {
            JSONObject cfg = readDecryptedConfig();
            if (cfg == null) {
                return false;
            }
            if (cfg.has("gateway_service_enabled")) {
                return cfg.optBoolean("gateway_service_enabled", false);
            }
            JSONObject diag = cfg.optJSONObject("gateway_service_diagnostics");
            return diag != null && diag.optBoolean("enabled", false);
        } catch (Exception e) {
            return false;
        }
    }

    public synchronized void setGatewayServiceEnabled(boolean enabled) throws Exception {
        JSONObject cfg = readDecryptedConfig();
        if (cfg == null) {
            throw new IllegalStateException("NO_GATEWAY_CONFIG");
        }
        cfg.put("gateway_service_enabled", enabled);
        JSONObject diag = cfg.optJSONObject("gateway_service_diagnostics");
        if (diag == null) {
            diag = new JSONObject();
        }
        diag.put("enabled", enabled);
        diag.put("updated_at_ms", System.currentTimeMillis());
        if (!enabled) {
            diag.put("state", "DISABLED");
        }
        cfg.put("gateway_service_diagnostics", diag);
        saveConfig(cfg);
    }

    public synchronized JSONObject getGatewayServiceDiagnostics() {
        try {
            JSONObject cfg = readDecryptedConfig();
            if (cfg == null) {
                return new JSONObject();
            }
            JSONObject diag = cfg.optJSONObject("gateway_service_diagnostics");
            JSONObject out = diag != null ? new JSONObject(diag.toString()) : new JSONObject();
            if (!out.has("enabled")) {
                out.put("enabled", cfg.optBoolean("gateway_service_enabled", false));
            }
            return out;
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    public synchronized void recordGatewayServiceDiagnostic(JSONObject diagnostic) throws Exception {
        if (diagnostic == null) {
            return;
        }
        JSONObject cfg = readDecryptedConfig();
        if (cfg == null) {
            return;
        }
        JSONObject diag = cfg.optJSONObject("gateway_service_diagnostics");
        if (diag == null) {
            diag = new JSONObject();
        }
        java.util.Iterator<String> keys = diagnostic.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            String lower = key.toLowerCase(java.util.Locale.US);
            if (lower.contains("secret")
                    || lower.contains("token")
                    || lower.contains("lease")
                    || lower.contains("destination")
                    || lower.contains("phone")
                    || lower.contains("body")
                    || lower.contains("password")
                    || lower.contains("credential")) {
                continue;
            }
            Object value = diagnostic.opt(key);
            if (value == null || value == JSONObject.NULL) {
                diag.remove(key);
            } else {
                diag.put(key, value);
            }
        }
        if (diagnostic.has("enabled")) {
            cfg.put("gateway_service_enabled", diagnostic.optBoolean("enabled", false));
        }
        diag.put("updated_at_ms", System.currentTimeMillis());
        cfg.put("gateway_service_diagnostics", diag);
        saveConfig(cfg);
    }

    public synchronized void saveConfig(JSONObject config) throws Exception {
        if (config == null) {
            throw new IllegalArgumentException("Configuración nula");
        }
        JSONObject toSave = new JSONObject(config.toString());
        if (toSave.optString("app_instance_id", "").isEmpty()) {
            toSave.put("app_instance_id", UUID.randomUUID().toString());
        }
        byte[] plaintext = toSave.toString().getBytes(StandardCharsets.UTF_8);
        SecretKey key = getOrCreateSecretKey();
        Cipher cipher = Cipher.getInstance(CIPHER_TRANSFORMATION);
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] iv = cipher.getIV();
        byte[] ciphertext = cipher.doFinal(plaintext);

        JSONObject envelope = new JSONObject();
        envelope.put("v", 1);
        envelope.put("iv", Base64.encodeToString(iv, Base64.NO_WRAP));
        envelope.put("ct", Base64.encodeToString(ciphertext, Base64.NO_WRAP));

        File tmpFile = new File(credsFile.getParentFile(), CREDS_FILENAME + ".tmp");
        try (FileOutputStream fos = new FileOutputStream(tmpFile, false)) {
            fos.write(envelope.toString().getBytes(StandardCharsets.UTF_8));
            fos.getFD().sync();
        }
        if (!tmpFile.renameTo(credsFile)) {
            if (credsFile.exists() && !credsFile.delete()) {
                throw new IllegalStateException("No se pudo reemplazar el almacenamiento seguro");
            }
            if (!tmpFile.renameTo(credsFile)) {
                throw new IllegalStateException("No se pudo reemplazar el almacenamiento seguro");
            }
        }
    }

    /**
     * Reemplazo CAS del secreto tras una rotación exitosa en backend: solo
     * persiste el nuevo secreto si la credencial local sigue siendo la que
     * se presentó al backend. Preserva el resto de la configuración y
     * verifica la relectura descifrada antes de reportar éxito.
     */
    public synchronized boolean replaceDeviceSecret(String expectedUuid, String expectedCurrentSecret,
                                                     String newSecret, String newSecretPrefix,
                                                     int newSecretVersion) throws Exception {
        if (expectedUuid == null || expectedUuid.isEmpty()
                || expectedCurrentSecret == null || expectedCurrentSecret.isEmpty()
                || newSecret == null || newSecret.isEmpty()) {
            return false;
        }
        JSONObject cfg = readDecryptedConfig();
        if (cfg == null
                || !expectedUuid.equals(cfg.optString("device_uuid", ""))
                || !expectedCurrentSecret.equals(cfg.optString("device_secret", ""))) {
            return false;
        }
        cfg.put("device_secret", newSecret);
        if (newSecretPrefix != null && !newSecretPrefix.isEmpty()) {
            cfg.put("secret_prefix", newSecretPrefix);
        }
        if (newSecretVersion > 0) {
            cfg.put("secret_version", newSecretVersion);
        }
        saveConfig(cfg);
        JSONObject verified = readDecryptedConfig();
        return verified != null
                && expectedUuid.equals(verified.optString("device_uuid", ""))
                && newSecret.equals(verified.optString("device_secret", ""));
    }

    // F10.6B: estado pendiente de rotación en dos fases, dentro del mismo
    // blob cifrado (device_secret activo NO se toca hasta promover). Claves
    // pending_*: secreto propuesto en claro (solo local, cifrado), su
    // prefijo, versión propuesta, operación y expiración epoch ms.
    private static final String[] PENDING_ROTATION_KEYS = {
            "pending_secret", "pending_secret_prefix", "pending_secret_version",
            "pending_operacion_id", "pending_expires_at_ms"
    };

    public synchronized boolean savePendingRotation(String expectedUuid, String expectedCurrentSecret,
                                                    String pendingSecret, String pendingPrefix,
                                                    int pendingVersion, String operacionId,
                                                    long expiresAtMs) throws Exception {
        if (expectedUuid == null || expectedUuid.isEmpty()
                || expectedCurrentSecret == null || expectedCurrentSecret.isEmpty()
                || pendingSecret == null || pendingSecret.isEmpty()
                || operacionId == null || operacionId.isEmpty()
                || pendingVersion <= 0 || expiresAtMs <= 0) {
            return false;
        }
        JSONObject cfg = readDecryptedConfig();
        if (cfg == null
                || !expectedUuid.equals(cfg.optString("device_uuid", ""))
                || !expectedCurrentSecret.equals(cfg.optString("device_secret", ""))) {
            return false;
        }
        cfg.put("pending_secret", pendingSecret);
        if (pendingPrefix != null && !pendingPrefix.isEmpty()) {
            cfg.put("pending_secret_prefix", pendingPrefix);
        } else {
            cfg.remove("pending_secret_prefix");
        }
        cfg.put("pending_secret_version", pendingVersion);
        cfg.put("pending_operacion_id", operacionId);
        cfg.put("pending_expires_at_ms", expiresAtMs);
        saveConfig(cfg);
        JSONObject verified = readDecryptedConfig();
        return verified != null
                && pendingSecret.equals(verified.optString("pending_secret", ""))
                && operacionId.equals(verified.optString("pending_operacion_id", ""));
    }

    public synchronized JSONObject readPendingRotation() {
        try {
            JSONObject cfg = readDecryptedConfig();
            if (cfg == null) return null;
            String secret = cfg.optString("pending_secret", "");
            String operacionId = cfg.optString("pending_operacion_id", "");
            int version = cfg.optInt("pending_secret_version", 0);
            if (secret.isEmpty() || operacionId.isEmpty() || version <= 0) return null;
            JSONObject pending = new JSONObject();
            pending.put("pending_secret", secret);
            pending.put("pending_secret_prefix", cfg.optString("pending_secret_prefix", ""));
            pending.put("pending_secret_version", version);
            pending.put("pending_operacion_id", operacionId);
            pending.put("pending_expires_at_ms", cfg.optLong("pending_expires_at_ms", 0L));
            return pending;
        } catch (Exception e) {
            return null;
        }
    }

    public synchronized boolean promotePendingRotation(String expectedUuid, String expectedCurrentSecret,
                                                       String operacionId) throws Exception {
        if (expectedUuid == null || expectedUuid.isEmpty()
                || expectedCurrentSecret == null || expectedCurrentSecret.isEmpty()
                || operacionId == null || operacionId.isEmpty()) {
            return false;
        }
        JSONObject cfg = readDecryptedConfig();
        if (cfg == null
                || !expectedUuid.equals(cfg.optString("device_uuid", ""))
                || !expectedCurrentSecret.equals(cfg.optString("device_secret", ""))
                || !operacionId.equals(cfg.optString("pending_operacion_id", ""))) {
            return false;
        }
        String pendingSecret = cfg.optString("pending_secret", "");
        int pendingVersion = cfg.optInt("pending_secret_version", 0);
        if (pendingSecret.isEmpty() || pendingVersion <= 0) {
            return false;
        }
        cfg.put("device_secret", pendingSecret);
        String pendingPrefix = cfg.optString("pending_secret_prefix", "");
        if (!pendingPrefix.isEmpty()) {
            cfg.put("secret_prefix", pendingPrefix);
        }
        cfg.put("secret_version", pendingVersion);
        for (String key : PENDING_ROTATION_KEYS) {
            cfg.remove(key);
        }
        saveConfig(cfg);
        JSONObject verified = readDecryptedConfig();
        return verified != null
                && expectedUuid.equals(verified.optString("device_uuid", ""))
                && pendingSecret.equals(verified.optString("device_secret", ""))
                && verified.optString("pending_operacion_id", "").isEmpty();
    }

    public synchronized void clearPendingRotation() throws Exception {
        JSONObject cfg = readDecryptedConfig();
        if (cfg == null) return;
        boolean hadPending = false;
        for (String key : PENDING_ROTATION_KEYS) {
            if (cfg.has(key)) {
                hadPending = true;
                cfg.remove(key);
            }
        }
        if (hadPending) {
            saveConfig(cfg);
        }
    }

    public synchronized JSONObject readDecryptedConfig() throws Exception {
        if (!credsFile.exists()) {
            return null;
        }
        byte[] rawBytes;
        try (FileInputStream fis = new FileInputStream(credsFile);
             ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[1024];
            int n;
            while ((n = fis.read(buf)) != -1) {
                bos.write(buf, 0, n);
            }
            rawBytes = bos.toByteArray();
        }
        JSONObject envelope = new JSONObject(new String(rawBytes, StandardCharsets.UTF_8));
        byte[] iv = Base64.decode(envelope.getString("iv"), Base64.NO_WRAP);
        byte[] ct = Base64.decode(envelope.getString("ct"), Base64.NO_WRAP);
        if (iv.length != GCM_IV_LENGTH) {
            throw new IllegalStateException("IV inválido en almacenamiento seguro");
        }

        SecretKey key = getExistingSecretKey();
        if (key == null) {
            return null;
        }
        Cipher cipher = Cipher.getInstance(CIPHER_TRANSFORMATION);
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
        byte[] plain = cipher.doFinal(ct);
        return new JSONObject(new String(plain, StandardCharsets.UTF_8));
    }

    public synchronized JSONObject getSafePublicStatus() {
        JSONObject out = new JSONObject();
        try {
            JSONObject cfg = readDecryptedConfig();
            if (cfg == null) {
                out.put("hasCredentials", false);
                out.put("hasAuthorizedSim", false);
                out.put("simIdentityEpoch", 0);
                out.put("apiBaseUrl", "");
                out.put("autonomousEnabled", false);
                out.put("serviceEnabled", false);
                out.put("enabled", false);
                out.put("serviceState", "DISABLED");
                out.put("lastHeartbeatAtMs", 0L);
                out.put("lastCycleAtMs", 0L);
                out.put("lastOutcomeCode", "");
                out.put("lastErrorCode", "");
                out.put("lastErrorMessage", "");
                out.put("blockedReason", "");
                out.put("bootResultCode", "");
                out.put("lastBootAtMs", 0L);
                return out;
            }
            out.put("hasCredentials", cfg.optString("device_uuid", "").length() > 0
                    && cfg.optString("device_secret", "").length() > 0);
            out.put("deviceUuid", cfg.optString("device_uuid", ""));
            out.put("appInstanceId", cfg.optString("app_instance_id", ""));
            out.put("apiBaseUrl", cfg.optString("api_base_url", ""));
            JSONObject sim = cfg.optJSONObject("sealed_authorized_sim");
            out.put("hasAuthorizedSim", sim != null);
            out.put("simIdentityEpoch", sim != null ? sim.optInt("sim_identity_epoch", 0) : 0);
            if (sim != null) {
                out.put("identityMode", sim.optString("identity_mode", "UNVERIFIED"));
            }
            JSONObject diag = cfg.optJSONObject("gateway_service_diagnostics");
            boolean serviceEnabled = cfg.has("gateway_service_enabled")
                    ? cfg.optBoolean("gateway_service_enabled", false)
                    : (diag != null && diag.optBoolean("enabled", false));
            out.put("autonomousEnabled", serviceEnabled);
            out.put("serviceEnabled", serviceEnabled);
            out.put("enabled", serviceEnabled);
            out.put("serviceState", diag != null ? diag.optString("state", serviceEnabled ? "STARTING" : "DISABLED") : (serviceEnabled ? "STARTING" : "DISABLED"));
            out.put("lastHeartbeatAtMs", diag != null ? diag.optLong("last_heartbeat_at_ms", 0L) : 0L);
            out.put("lastCycleAtMs", diag != null ? diag.optLong("last_cycle_at_ms", 0L) : 0L);
            out.put("lastOutcomeCode", diag != null ? diag.optString("last_outcome_code", "") : "");
            out.put("lastErrorCode", diag != null ? diag.optString("last_error_code", "") : "");
            out.put("lastErrorMessage", diag != null ? diag.optString("last_error_message", "") : "");
            out.put("blockedReason", diag != null ? diag.optString("blocked_reason", "") : "");
            out.put("bootResultCode", diag != null ? diag.optString("boot_result_code", "") : "");
            out.put("lastBootAtMs", diag != null ? diag.optLong("last_boot_at_ms", 0L) : 0L);
        } catch (Exception e) {
            try {
                out.put("hasCredentials", false);
                out.put("error", sanitizeErrorMessage(e));
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    public synchronized void clearAll() {
        if (credsFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            credsFile.delete();
        }
        try {
            KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
            ks.load(null);
            if (ks.containsAlias(KEY_ALIAS)) {
                ks.deleteEntry(KEY_ALIAS);
            }
        } catch (Exception ignored) {
        }
    }

    private SecretKey getOrCreateSecretKey() throws Exception {
        SecretKey existing = getExistingSecretKey();
        if (existing != null) {
            return existing;
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build();
        kg.init(spec);
        return kg.generateKey();
    }

    private SecretKey getExistingSecretKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
        ks.load(null);
        if (!ks.containsAlias(KEY_ALIAS)) {
            return null;
        }
        KeyStore.Entry entry = ks.getEntry(KEY_ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry) {
            return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        }
        return null;
    }
}
