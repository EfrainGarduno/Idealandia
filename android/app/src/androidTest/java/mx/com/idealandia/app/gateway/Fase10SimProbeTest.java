package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.content.pm.PackageManager;
import android.Manifest;

import androidx.core.content.ContextCompat;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * Fase 10 (temporal): sonda de solo lectura de la telemetría SIM real del emulador.
 * No invoca radio ni SmsManager. Vuelca el resultado a un archivo y también
 * en el mensaje de aserción para evidencia.
 */
@RunWith(AndroidJUnit4.class)
public class Fase10SimProbeTest {

    @Test
    public void probeEmulatorSimTelemetry() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        boolean granted = ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_PHONE_STATE)
                == PackageManager.PERMISSION_GRANTED;
        List<SimValidator.SimTelemetry> sims = SimValidator.inspectFromSystem(ctx);
        JSONArray arr = new JSONArray();
        for (SimValidator.SimTelemetry s : sims) {
            JSONObject o = s.toSanitizedJson();
            o.put("loaded", s.loaded);
            o.put("simState", s.simState);
            arr.put(o);
        }
        JSONObject out = new JSONObject();
        out.put("read_phone_state_granted", granted);
        out.put("count", sims.size());
        out.put("sims", arr);
        out.put("avd_name", System.getProperty("ro.boot.qemu.avd_name", ""));
        String text = out.toString(2);
        File dir = ctx.getExternalFilesDir(null);
        if (dir != null) {
            File f = new File(dir, "f10_sim_probe.json");
            try (FileOutputStream fos = new FileOutputStream(f)) {
                fos.write(text.getBytes(StandardCharsets.UTF_8));
            }
        }
        // Falla intencionalmente para surfacer la evidencia en el reporte de la prueba.
        throw new AssertionError("F10_SIM_PROBE " + text);
    }
}
