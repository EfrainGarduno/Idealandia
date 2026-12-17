package mx.com.idealandia.app.gateway;

import android.content.Context;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * Fase 10 E2E-02 — Enrolamiento manual real contra el backend desechable.
 * Equivalente nativo de GatewaySmsPlugin.enrollDevice (el puente Capacitor/JS
 * no se ejercita; el metodo llamado es el mismo GatewayApiClient.enroll que
 * usa el plugin). Sin QR de laboratorio (H-01 no se corrige).
 */
@RunWith(AndroidJUnit4.class)
public class Fase10EnrollTest {

    @Test
    public void enrollManualContraBackendDesechable() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        JSONObject setup = Fase10SetupReader.readSetup(ctx);
        String baseUrl = setup.getString("baseUrl");
        String token = setup.getString("enrollmentToken");
        String expectedUuid = setup.getString("deviceUuid");

        GatewayConfigStore store = new GatewayConfigStore(ctx);
        GatewayApiClient client = new GatewayApiClient(store);

        // HTTPS obligatorio (sin red): la URL http debe rechazarse en el cliente.
        GatewayApiClient.ApiResult httpAttempt = client.enroll("http://127.0.0.1:18443", token, new JSONObject());
        assertEquals("HTTPS_REQUIRED", httpAttempt.code);

        JSONObject telemetry = new JSONObject();
        telemetry.put("modelo", "sdk_gphone64_x86_64 (Medium_Phone_API_37.0)");
        telemetry.put("android_version", "37");
        telemetry.put("app_version", "fase10-e2e");
        telemetry.put("send_sms_concedido", true);
        telemetry.put("read_phone_state_concedido", true);
        JSONObject sim = setup.getJSONObject("sim");
        telemetry.put("sim", sim);

        GatewayApiClient.ApiResult res = client.enroll(baseUrl, token, telemetry);
        assertTrue("enroll debe ser ok: code=" + res.code + " msg=" + res.message, res.ok);

        JSONObject cfg = store.readDecryptedConfig();
        assertNotNull(cfg);
        assertEquals(expectedUuid, cfg.optString("device_uuid", ""));
        assertTrue("device_secret persistido (no impreso)", !cfg.optString("device_secret", "").isEmpty());
        assertEquals(baseUrl, cfg.optString("api_base_url", ""));

        JSONObject ev = new JSONObject();
        ev.put("ok", true);
        ev.put("http_https_required_code", httpAttempt.code);
        ev.put("device_uuid_match", true);
        ev.put("secret_persisted", true);
        if (res.data != null) {
            ev.put("estado_devuelto", res.data.optString("estado", ""));
            ev.put("sim_identity_mode", res.data.optString("sim_identity_mode", ""));
            ev.put("sim_validada", res.data.optInt("sim_validada", -1));
        }
        Fase10SetupReader.writeEvidence(ctx, "f10_enroll_evidence.json", ev);
    }
}
