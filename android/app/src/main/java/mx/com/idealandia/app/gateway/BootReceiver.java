package mx.com.idealandia.app.gateway;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

import androidx.core.content.ContextCompat;

import org.json.JSONObject;

public class BootReceiver extends BroadcastReceiver {

    public static final String BOOT_RESULT_SKIPPED_DISABLED = "SKIPPED_DISABLED";
    public static final String BOOT_RESULT_SKIPPED_NO_CREDENTIALS = "SKIPPED_NO_CREDENTIALS";
    public static final String BOOT_RESULT_FGS_REQUESTED = "FGS_REQUESTED";
    public static final String BOOT_RESULT_FGS_DENIED_SYSTEM = "FGS_DENIED_SYSTEM";
    public static final String BOOT_RESULT_FGS_PERMISSION = "FGS_PERMISSION";
    public static final String BOOT_RESULT_INTERNAL_ERROR = "INTERNAL_ERROR";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) {
            return;
        }
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }
        GatewayConfigStore configStore = null;
        try {
            configStore = new GatewayConfigStore(context);
            boolean enabled = configStore.isGatewayServiceEnabled();
            if (!enabled) {
                recordBootResult(configStore, BOOT_RESULT_SKIPPED_DISABLED, null);
                return;
            }
            if (!configStore.hasCredentials()) {
                recordBootResult(configStore, BOOT_RESULT_SKIPPED_NO_CREDENTIALS, null);
                return;
            }
            try {
                ContextCompat.startForegroundService(
                        context,
                        GatewayForegroundService.createStartIntent(context)
                );
                recordBootResult(configStore, BOOT_RESULT_FGS_REQUESTED, null);
            } catch (Throwable t) {
                recordBootResult(configStore, classifyBootFailure(t), t);
            }
        } catch (Throwable t) {
            if (configStore != null) {
                recordBootResult(configStore, BOOT_RESULT_INTERNAL_ERROR, t);
            }
        }
    }

    static String classifyBootCode(boolean enabled, boolean hasCredentials) {
        if (!enabled) {
            return BOOT_RESULT_SKIPPED_DISABLED;
        }
        if (!hasCredentials) {
            return BOOT_RESULT_SKIPPED_NO_CREDENTIALS;
        }
        return BOOT_RESULT_FGS_REQUESTED;
    }

    static String classifyBootFailure(Throwable throwable) {
        if (throwable == null) {
            return BOOT_RESULT_INTERNAL_ERROR;
        }
        String simpleName = throwable.getClass().getSimpleName();
        if ("ForegroundServiceStartNotAllowedException".equals(simpleName)) {
            return BOOT_RESULT_FGS_DENIED_SYSTEM;
        }
        if (throwable instanceof SecurityException) {
            return BOOT_RESULT_FGS_PERMISSION;
        }
        if (simpleName != null && simpleName.contains("Notification")) {
            return BOOT_RESULT_FGS_PERMISSION;
        }
        return BOOT_RESULT_INTERNAL_ERROR;
    }

    static JSONObject buildBootDiagnostic(String code, long nowMs, Throwable throwable) throws Exception {
        String safeCode = code != null && !code.isEmpty() ? code : BOOT_RESULT_INTERNAL_ERROR;
        JSONObject diag = new JSONObject();
        diag.put("boot_result_code", safeCode);
        diag.put("last_boot_at_ms", nowMs);
        diag.put("last_outcome_code", safeCode);
        boolean isError = BOOT_RESULT_FGS_DENIED_SYSTEM.equals(safeCode)
                || BOOT_RESULT_FGS_PERMISSION.equals(safeCode)
                || BOOT_RESULT_INTERNAL_ERROR.equals(safeCode);
        diag.put("last_error_code", isError ? safeCode : "");
        diag.put("last_error_message", genericBootMessage(safeCode));
        diag.put("blocked_reason", isError ? safeCode : "");
        if (throwable != null) {
            String simpleName = throwable.getClass().getSimpleName();
            if (simpleName != null && simpleName.matches("[A-Za-z0-9_$]{1,64}")) {
                diag.put("boot_error_type", simpleName);
            }
        }
        return diag;
    }

    private static String genericBootMessage(String code) {
        if (BOOT_RESULT_FGS_DENIED_SYSTEM.equals(code)) {
            return "Arranque del servicio denegado por el sistema";
        }
        if (BOOT_RESULT_FGS_PERMISSION.equals(code)) {
            return "Permiso denegado al arrancar el servicio";
        }
        if (BOOT_RESULT_INTERNAL_ERROR.equals(code)) {
            return "Error interno al arrancar el servicio";
        }
        if (BOOT_RESULT_SKIPPED_DISABLED.equals(code)) {
            return "Servicio autonomo desactivado";
        }
        if (BOOT_RESULT_SKIPPED_NO_CREDENTIALS.equals(code)) {
            return "Dispositivo sin credenciales gateway";
        }
        return "Arranque del servicio solicitado";
    }

    private static void recordBootResult(GatewayConfigStore configStore, String code, Throwable throwable) {
        if (configStore == null) {
            return;
        }
        try {
            configStore.recordGatewayServiceDiagnostic(
                    buildBootDiagnostic(code, System.currentTimeMillis(), throwable));
        } catch (Throwable ignored) {
        }
    }
}
