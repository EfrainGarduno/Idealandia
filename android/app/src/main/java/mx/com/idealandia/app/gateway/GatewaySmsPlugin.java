package mx.com.idealandia.app.gateway;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;

import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Plugin Capacitor para el núcleo Gateway SMS (Fase 3B.2).
 * Expone únicamente estado, telemetría SIM sanitizada, validación y limpieza.
 * Jamás expone device_secret hacia JavaScript/WebView.
 */
@CapacitorPlugin(
        name = "GatewaySms",
        permissions = {
                @Permission(strings = {Manifest.permission.READ_PHONE_STATE}, alias = "phoneState"),
                @Permission(strings = {Manifest.permission.SEND_SMS}, alias = "sendSms"),
                @Permission(strings = {Manifest.permission.POST_NOTIFICATIONS}, alias = "notifications")
        }
)
public class GatewaySmsPlugin extends Plugin {

    private final AtomicBoolean dispatchInFlight = new AtomicBoolean(false);
    private final AtomicBoolean authorizedSimInFlight = new AtomicBoolean(false);
    private final AtomicBoolean rotateSecretInFlight = new AtomicBoolean(false);

    // Estado runtime real de Android (fuente única de verdad para permisos). Nunca se
    // deriva de lo guardado en gateway_creds.enc: un permiso concedido o denegado en
    // Android debe reflejarse tal cual, sin confundirlo con hasCredentials.
    private boolean isAndroidPermissionGranted(String permission) {
        return ContextCompat.checkSelfPermission(getContext(), permission) == PackageManager.PERMISSION_GRANTED;
    }

    @PluginMethod
    public void requestSendSmsPermission(PluginCall call) {
        if (getPermissionState("sendSms") == PermissionState.GRANTED) {
            JSObject res = new JSObject();
            res.put("granted", true);
            call.resolve(res);
            return;
        }
        requestPermissionForAlias("sendSms", call, "sendSmsPermsCallback");
    }

    @PermissionCallback
    private void sendSmsPermsCallback(PluginCall call) {
        boolean granted = getPermissionState("sendSms") == PermissionState.GRANTED;
        JSObject res = new JSObject();
        res.put("granted", granted);
        call.resolve(res);
    }

    @PluginMethod
    public void runDispatchCycle(PluginCall call) {
        if (!dispatchInFlight.compareAndSet(false, true)) {
            call.reject("Ciclo de despacho ya en curso", "DISPATCH_IN_FLIGHT");
            return;
        }
        getBridge().execute(() -> {
            try {
                GatewayDispatchCoordinator.IterationResult out = GatewayDispatchCoordinator.getInstance(getContext()).runManualCycle();
                JSObject res = new JSObject();
                res.put("ok", out.ok);
                res.put("code", out.code);
                res.put("message", out.message);
                res.put("state", out.state);
                res.put("blockedReason", out.blockedReason);
                call.resolve(res);
            } catch (Exception e) {
                call.reject(GatewayConfigStore.sanitizeErrorMessage(e));
            } finally {
                dispatchInFlight.set(false);
            }
        });
    }

    SequentialDispatchEngine createDispatchEngine() {
        return GatewayDispatchCoordinator.getInstance(getContext()).ensureDispatchEngine();
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            JSObject res = new JSObject();
            res.put("granted", true);
            call.resolve(res);
            return;
        }
        if (getPermissionState("notifications") == PermissionState.GRANTED) {
            JSObject res = new JSObject();
            res.put("granted", true);
            call.resolve(res);
            return;
        }
        requestPermissionForAlias("notifications", call, "notificationsPermsCallback");
    }

    @PermissionCallback
    private void notificationsPermsCallback(PluginCall call) {
        boolean granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                || getPermissionState("notifications") == PermissionState.GRANTED;
        JSObject res = new JSObject();
        res.put("granted", granted);
        call.resolve(res);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        try {
            GatewayConfigStore store = new GatewayConfigStore(getContext());
            JSONObject safe = store.getSafePublicStatus();
            JSObject res = JSObject.fromJSONObject(safe);
            putCoordinatorSnapshot(res);
            res.put("readPhoneStateGranted", isAndroidPermissionGranted(Manifest.permission.READ_PHONE_STATE));
            res.put("sendSmsGranted", isAndroidPermissionGranted(Manifest.permission.SEND_SMS));
            call.resolve(res);
        } catch (Exception e) {
            call.reject(GatewayConfigStore.sanitizeErrorMessage(e));
        }
    }

    @PluginMethod
    public void requestReadPhoneState(PluginCall call) {
        if (isAndroidPermissionGranted(Manifest.permission.READ_PHONE_STATE)) {
            JSObject res = new JSObject();
            res.put("granted", true);
            call.resolve(res);
            return;
        }
        requestPermissionForAlias("phoneState", call, "phoneStatePermissionCallback");
    }

    @PermissionCallback
    private void phoneStatePermissionCallback(PluginCall call) {
        JSObject res = new JSObject();
        res.put("granted", isAndroidPermissionGranted(Manifest.permission.READ_PHONE_STATE));
        call.resolve(res);
    }

    @PluginMethod
    public void inspectSimTelemetry(PluginCall call) {
        if (!isAndroidPermissionGranted(Manifest.permission.READ_PHONE_STATE)) {
            call.reject("READ_PHONE_STATE no concedido", "PERMISSION_DENIED");
            return;
        }
        try {
            List<SimValidator.SimTelemetry> list = SimValidator.inspectFromSystem(getContext());
            JSArray arr = new JSArray();
            for (SimValidator.SimTelemetry t : list) {
                arr.put(t.toSanitizedJson());
            }
            JSObject res = new JSObject();
            res.put("subscriptions", arr);
            call.resolve(res);
        } catch (Exception e) {
            call.reject(GatewayConfigStore.sanitizeErrorMessage(e));
        }
    }

    // Consulta autenticada de solo lectura (GET) de la identidad SIM autorizada en el
    // backend, a través de GatewayApiClient y GatewayConfigStore. Nunca expone
    // device_secret a JavaScript, no ejecuta heartbeat/Pull/ACK/reportResult ni guarda
    // sealed_authorized_sim. F10.3/H-01: el cliente solo limpia credenciales locales
    // ante 403 GATEWAY_REVOKED explícito.
    @PluginMethod
    public void getAuthorizedSim(PluginCall call) {
        if (!authorizedSimInFlight.compareAndSet(false, true)) {
            JSObject busy = new JSObject();
            busy.put("ok", false);
            busy.put("code", "AUTHORIZED_SIM_IN_FLIGHT");
            busy.put("message", "Ya hay una consulta de identidad autorizada en curso.");
            busy.put("connectivity", "UNKNOWN");
            call.resolve(busy);
            return;
        }
        getBridge().execute(() -> {
            try {
                GatewayConfigStore store = new GatewayConfigStore(getContext());
                GatewayApiClient client = createReadOnlyApiClient(store);
                GatewayApiClient.ApiResult resp = client.getAuthorizedSim();
                JSObject res = new JSObject();
                res.put("ok", resp.ok);
                res.put("code", resp.code != null ? resp.code : "UNKNOWN");
                res.put("message", resp.message != null ? resp.message : "");
                res.put("connectivity", describeConnectivity(resp));
                if (resp.ok && resp.data != null) {
                    putAuthorizedSimField(res, resp.data, "sim_validada", true);
                    putAuthorizedSimField(res, resp.data, "sim_identity_mode", false);
                    putAuthorizedSimField(res, resp.data, "sim_card_id", true);
                    putAuthorizedSimField(res, resp.data, "sim_is_embedded", false);
                    putAuthorizedSimField(res, resp.data, "sim_carrier_id", true);
                    putAuthorizedSimField(res, resp.data, "sim_mcc", false);
                    putAuthorizedSimField(res, resp.data, "sim_mnc", false);
                    putAuthorizedSimField(res, resp.data, "sim_mcc_mnc", false);
                    putAuthorizedSimField(res, resp.data, "sim_slot_index", true);
                    putAuthorizedSimField(res, resp.data, "sim_identity_epoch", true);
                    putAuthorizedSimField(res, resp.data, "requires_revalidation", false);
                    putAuthorizedSimField(res, resp.data, "estado_dispositivo", false);
                    putAuthorizedSimField(res, resp.data, "auth_generation", true);
                    putAuthorizedSimField(res, resp.data, "send_sms_concedido", false);
                }
                call.resolve(res);
            } catch (Exception e) {
                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("code", "AUTHORIZED_SIM_ERROR");
                res.put("message", GatewayConfigStore.sanitizeErrorMessage(e));
                res.put("connectivity", "UNKNOWN");
                call.resolve(res);
            } finally {
                authorizedSimInFlight.set(false);
            }
        });
    }

    // F10.3/H-08.2: rotación del secreto del dispositivo desde el propio
    // dispositivo. GatewayApiClient.rotateSecret persiste el nuevo secreto
    // en Secure Storage (CAS sobre el presentado) y nunca lo devuelve aquí.
    @PluginMethod
    public void rotateSecret(PluginCall call) {
        if (!rotateSecretInFlight.compareAndSet(false, true)) {
            JSObject busy = new JSObject();
            busy.put("ok", false);
            busy.put("code", "ROTATE_SECRET_IN_FLIGHT");
            busy.put("message", "Ya hay una rotación de secreto en curso.");
            busy.put("connectivity", "UNKNOWN");
            call.resolve(busy);
            return;
        }
        getBridge().execute(() -> {
            try {
                GatewayConfigStore store = new GatewayConfigStore(getContext());
                GatewayApiClient client = createGatewayApiClient(store);
                GatewayApiClient.ApiResult resp = client.rotateSecret();
                JSObject res = new JSObject();
                res.put("ok", resp.ok);
                res.put("code", resp.code != null ? resp.code : "UNKNOWN");
                res.put("message", resp.message != null ? resp.message : "");
                res.put("connectivity", describeConnectivity(resp));
                if (resp.ok && resp.data != null) {
                    res.put("device_uuid", resp.data.optString("device_uuid", ""));
                    res.put("secret_version", resp.data.optInt("secret_version", 0));
                    res.put("secret_prefix", resp.data.optString("secret_prefix", ""));
                }
                call.resolve(res);
            } catch (Exception e) {
                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("code", "ROTATE_SECRET_ERROR");
                res.put("message", GatewayConfigStore.sanitizeErrorMessage(e));
                res.put("connectivity", "UNKNOWN");
                call.resolve(res);
            } finally {
                rotateSecretInFlight.set(false);
            }
        });
    }

    private static String describeConnectivity(GatewayApiClient.ApiResult resp) {
        if (resp == null) return "UNKNOWN";
        if (resp.ok) return "OK";
        String code = resp.code != null ? resp.code : "";
        if ("TLS_ERROR".equals(code)) return "TLS_ERROR";
        if ("NETWORK_ERROR".equals(code)) return "NETWORK_ERROR";
        if ("HTTPS_REQUIRED".equals(code)) return "HTTPS_REQUIRED";
        if ("DEVICE_NOT_FOUND".equals(code)) return "DEVICE_NOT_FOUND";
        if ("GATEWAY_AUTH_REQUIRED".equals(code)
                || "GATEWAY_INVALID_CREDENTIALS".equals(code)
                || "GATEWAY_REVOKED".equals(code)
                || "GATEWAY_DEVICE_NOT_ACTIVE".equals(code)) {
            return "AUTH_ERROR";
        }
        return "UNKNOWN";
    }

    private static void putAuthorizedSimField(JSObject res, JSONObject data, String key, boolean numericOrBool) {
        try {
            if (!data.has(key) || data.isNull(key)) {
                res.put(key, JSONObject.NULL);
                return;
            }
            if ("sim_validada".equals(key) || "requires_revalidation".equals(key) || "send_sms_concedido".equals(key) || "sim_is_embedded".equals(key)) {
                res.put(key, data.optBoolean(key, false));
            } else if (numericOrBool) {
                res.put(key, data.optInt(key, 0));
            } else {
                res.put(key, data.optString(key, ""));
            }
        } catch (Exception ignored) {
            try { res.put(key, JSONObject.NULL); } catch (Exception ignored2) {}
        }
    }

    GatewayApiClient createReadOnlyApiClient(GatewayConfigStore store) {
        return createGatewayApiClient(store);
    }

    GatewayApiClient createGatewayApiClient(GatewayConfigStore store) {
        return new GatewayApiClient(store);
    }

    @PluginMethod
    public void validateCurrentSim(PluginCall call) {
        if (!isAndroidPermissionGranted(Manifest.permission.READ_PHONE_STATE)) {
            call.reject("READ_PHONE_STATE no concedido", "PERMISSION_DENIED");
            return;
        }
        try {
            GatewayConfigStore store = new GatewayConfigStore(getContext());
            JSONObject cfg = store.readDecryptedConfig();
            if (cfg == null) {
                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("code", "NO_GATEWAY_CONFIG");
                res.put("message", "El dispositivo no está enrolado.");
                call.resolve(res);
                return;
            }
            SimValidator.AuthorizedSimProfile expected = SimValidator.AuthorizedSimProfile.fromJson(
                    cfg.optJSONObject("sealed_authorized_sim")
            );
            int epoch = expected != null ? expected.simIdentityEpoch : 0;
            List<SimValidator.SimTelemetry> active = SimValidator.inspectFromSystem(getContext());
            SimValidator.ValidationResult vr = SimValidator.resolveAndVerify(active, expected, epoch);

            JSObject res = new JSObject();
            res.put("ok", vr.ok);
            res.put("code", vr.code);
            res.put("message", vr.message);
            if (vr.matchedSim != null) {
                res.put("matchedSim", vr.matchedSim.toSanitizedJson());
            }
            call.resolve(res);
        } catch (Exception e) {
            call.reject(GatewayConfigStore.sanitizeErrorMessage(e));
        }
    }

    @PluginMethod
    public void clearCredentials(PluginCall call) {
        try {
            GatewayDispatchCoordinator.getInstance(getContext()).stopAutonomousService();
            getContext().stopService(new Intent(getContext(), GatewayForegroundService.class));
            GatewayConfigStore store = new GatewayConfigStore(getContext());
            store.clearAll();
            JSObject res = new JSObject();
            res.put("cleared", true);
            call.resolve(res);
        } catch (Exception e) {
            call.reject(GatewayConfigStore.sanitizeErrorMessage(e));
        }
    }

    @PluginMethod
    public void enrollFromQrPayload(PluginCall call) {
        String qrJsonRaw = call.getString("qrPayload", "").trim();
        String expectedUuidRaw = call.getString("expectedDeviceUuid", "");
        String expectedUuid = expectedUuidRaw == null ? "" : expectedUuidRaw.trim();
        if (qrJsonRaw.isEmpty()) {
            call.reject("qrPayload is required");
            return;
        }
        String enrollmentToken = null;
        try {
            JSONObject qr = new JSONObject(qrJsonRaw);
            String apiBaseUrl = qr.optString("api_base_url", "").trim();
            String deviceUuid = qr.optString("device_uuid", "").trim();
            enrollmentToken = qr.optString("enrollment_token", "").trim();
            java.net.URI apiUri;
            try {
                apiUri = new java.net.URI(apiBaseUrl);
            } catch (Exception uriErr) {
                call.reject("La api_base_url del QR debe ser una URL HTTPS válida", "INVALID_API_BASE_URL");
                return;
            }
            if (!"https".equalsIgnoreCase(apiUri.getScheme()) || apiUri.getHost() == null || apiUri.getHost().isEmpty()
                    || apiUri.getUserInfo() != null) {
                call.reject("La api_base_url del QR debe ser una URL HTTPS válida", "INVALID_API_BASE_URL");
                return;
            }
            if (!deviceUuid.matches("(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")) {
                call.reject("El device_uuid del QR no es un UUID válido", "INVALID_DEVICE_UUID");
                return;
            }
            if (!expectedUuid.isEmpty() && !expectedUuid.equals(deviceUuid)) {
                call.reject("El device_uuid del QR no corresponde al dispositivo autorizado", "INVALID_DEVICE_UUID");
                return;
            }
            if (enrollmentToken.isEmpty()) {
                call.reject("enrollment_token obligatorio en QR", "INVALID_ENROLLMENT_TOKEN");
                return;
            }
            boolean simulatedDebugOnly = call.getBoolean("simulatedDebugOnly", false);
            if (simulatedDebugOnly) {
                boolean isDebuggable = (getContext().getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
                if (!isDebuggable) {
                    call.reject("Modo simulado deshabilitado en RELEASE", "DEBUG_ONLY");
                    return;
                }
                JSObject simRes = new JSObject();
                simRes.put("simulated", true);
                simRes.put("received", true);
                simRes.put("device_uuid", deviceUuid);
                call.resolve(simRes);
                return;
            }
            GatewayConfigStore store = new GatewayConfigStore(getContext());
            GatewayApiClient client = new GatewayApiClient(store);
            JSONObject telemetry = new JSONObject();
            GatewayApiClient.ApiResult resp = client.enroll(apiBaseUrl, enrollmentToken, telemetry);
            if (!resp.ok) {
                call.reject(resp.message != null ? resp.message : "Enroll failed", resp.code);
                return;
            }
            String enrolledUuid = resp.data != null ? resp.data.optString("device_uuid", "") : "";
            if (enrolledUuid == null || enrolledUuid.isEmpty()) {
                enrolledUuid = deviceUuid;
            }
            if (!enrolledUuid.equals(deviceUuid)) {
                store.clearAll();
                call.reject("El device_uuid devuelto por el servidor no corresponde al QR", "DEVICE_UUID_MISMATCH");
                return;
            }
            JSObject res = new JSObject();
            res.put("enrolled", true);
            res.put("device_uuid", enrolledUuid);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("Error procesando QR de enrolamiento: " + e.getMessage(), "QR_ENROLL_ERROR");
        } finally {
            enrollmentToken = null;
        }
    }

    @PluginMethod
    public void enrollDevice(PluginCall call) {
        String apiBaseUrl = call.getString("apiBaseUrl", "").trim();
        String enrollmentToken = call.getString("enrollmentToken", "").trim();
        if (apiBaseUrl.isEmpty() || enrollmentToken.isEmpty()) {
            call.reject("apiBaseUrl and enrollmentToken are required");
            return;
        }

        try {
            org.json.JSONObject telemetry = new org.json.JSONObject();
            String deviceName = call.getString("deviceName", "").trim();
            if (!deviceName.isEmpty()) {
                telemetry.put("device_name", deviceName);
            }
            GatewayConfigStore store = new GatewayConfigStore(getContext());
            GatewayApiClient client = new GatewayApiClient(store);
            GatewayApiClient.ApiResult resp = client.enroll(apiBaseUrl, enrollmentToken, telemetry);

            if (!resp.ok || resp.data == null) {
                call.reject(resp.message != null ? resp.message : "Enroll failed", resp.code);
                return;
            }

            JSObject res = new JSObject();
            res.put("enrolled", true);
            res.put("deviceUuid", resp.data.optString("device_uuid", ""));
            res.put("estado", resp.data.optString("estado", "ACTIVO"));
            res.put("simIdentityMode", resp.data.optString("sim_identity_mode", "UNVERIFIED"));
            res.put("simValidada", resp.data.optInt("sim_validada", 0));
            call.resolve(res);
        } catch (Exception e) {
            call.reject(GatewayConfigStore.sanitizeErrorMessage(e));
        }
    }

    @PluginMethod
    public void getGatewayServiceStatus(PluginCall call) {
        try {
            call.resolve(buildGatewayServiceStatus(true, "OK", ""));
        } catch (Exception e) {
            call.reject(GatewayConfigStore.sanitizeErrorMessage(e));
        }
    }

    @PluginMethod
    public void setGatewayServiceEnabled(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("enabled requerido", "INVALID_ENABLED");
            return;
        }
        getBridge().execute(() -> {
            try {
                GatewayConfigStore store = new GatewayConfigStore(getContext());
                GatewayDispatchCoordinator coordinator = GatewayDispatchCoordinator.getInstance(getContext());
                if (enabled) {
                    if (!store.hasCredentials()) {
                        call.resolve(buildGatewayServiceStatus(false, "NO_GATEWAY_CONFIG", "El dispositivo no está enrolado."));
                        return;
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                            && !isAndroidPermissionGranted(Manifest.permission.POST_NOTIFICATIONS)) {
                        call.resolve(buildGatewayServiceStatus(false, "NOTIFICATION_PERMISSION_REQUIRED", "Permiso de notificaciones requerido para el servicio en primer plano."));
                        return;
                    }
                    coordinator.startAutonomousService();
                    try {
                        ContextCompat.startForegroundService(getContext(), GatewayForegroundService.createStartIntent(getContext()));
                    } catch (RuntimeException e) {
                        coordinator.stopAutonomousService();
                        call.resolve(buildGatewayServiceStatus(false, "FGS_START_FAILED", GatewayConfigStore.sanitizeErrorMessage(e)));
                        return;
                    }
                    call.resolve(buildGatewayServiceStatus(true, "SERVICE_ENABLED", "Servicio autónomo activado."));
                } else {
                    coordinator.stopAutonomousService();
                    getContext().stopService(new Intent(getContext(), GatewayForegroundService.class));
                    call.resolve(buildGatewayServiceStatus(true, "SERVICE_DISABLED", "Servicio autónomo apagado."));
                }
            } catch (Exception e) {
                call.reject(GatewayConfigStore.sanitizeErrorMessage(e));
            }
        });
    }

    private JSObject buildGatewayServiceStatus(boolean ok, String code, String message) throws Exception {
        GatewayConfigStore store = new GatewayConfigStore(getContext());
        JSObject res = JSObject.fromJSONObject(store.getSafePublicStatus());
        putCoordinatorSnapshot(res);
        res.put("ok", ok);
        res.put("code", code != null ? code : "");
        res.put("message", message != null ? message : "");
        return res;
    }

    private void putCoordinatorSnapshot(JSObject res) {
        GatewayDispatchCoordinator.Snapshot snapshot = GatewayDispatchCoordinator.getInstance(getContext()).getSnapshot();
        res.put("autonomousEnabled", snapshot.enabled);
        res.put("serviceEnabled", snapshot.enabled);
        res.put("enabled", snapshot.enabled);
        res.put("serviceState", snapshot.state);
        res.put("state", snapshot.state);
        res.put("lastHeartbeatAtMs", snapshot.lastHeartbeatAtMs);
        res.put("lastCycleAtMs", snapshot.lastCycleAtMs);
        res.put("lastOutcomeCode", snapshot.lastOutcomeCode);
        res.put("lastErrorCode", snapshot.lastErrorCode);
        res.put("lastErrorMessage", snapshot.lastErrorMessage);
        res.put("blockedReason", snapshot.blockedReason);
        res.put("bootResultCode", snapshot.bootResultCode);
        res.put("lastBootAtMs", snapshot.lastBootAtMs);
        res.put("loopRunning", GatewayDispatchCoordinator.getInstance(getContext()).isAutonomousLoopRunning());
    }

    @PluginMethod
    public void sendHeartbeat(PluginCall call) {
        getBridge().execute(() -> {
            try {
                GatewayDispatchCoordinator.HeartbeatResult resp = GatewayDispatchCoordinator.getInstance(getContext()).sendHeartbeatOnce();
                if (!resp.ok) {
                    call.reject(resp.message != null ? resp.message : "Heartbeat failed", resp.code);
                    return;
                }
                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("code", resp.code);
                res.put("message", resp.message);
                call.resolve(res);
            } catch (Exception e) {
                call.reject(GatewayConfigStore.sanitizeErrorMessage(e));
            }
        });
    }
}
