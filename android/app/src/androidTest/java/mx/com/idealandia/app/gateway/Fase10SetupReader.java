package mx.com.idealandia.app.gateway;

import android.content.Context;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/** Fase 10 — Lectura del setup local empujado al emulador y escritura de evidencias. */
final class Fase10SetupReader {

    private Fase10SetupReader() {
    }

    static JSONObject readSetup(Context ctx) throws Exception {
        File f = new File(ctx.getExternalFilesDir(null), "f10_setup.json");
        String raw = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
        return new JSONObject(raw);
    }

    static void writeEvidence(Context ctx, String fileName, JSONObject evidence) throws Exception {
        File dir = ctx.getExternalFilesDir(null);
        if (dir == null) return;
        File f = new File(dir, fileName);
        try (FileOutputStream fos = new FileOutputStream(f)) {
            fos.write(evidence.toString(2).getBytes(StandardCharsets.UTF_8));
        }
    }
}
