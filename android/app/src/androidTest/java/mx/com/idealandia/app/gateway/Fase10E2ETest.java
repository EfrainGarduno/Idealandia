package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.database.sqlite.SQLiteDatabase;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

/**
 * Fase 10 — E2E principal con componentes reales:
 * GatewayApiClient real (HTTPS), SequentialDispatchEngine real, SQLite real,
 * SmsCallbackHandler real y Outbox real. Unico doble: el transporte SMS
 * (Fase10FakeSmsTransport, sin SmsManager).
 * Requiere: enrolamiento previo (Fase10EnrollTest), setup fase B aplicado y
 * backend desechable accesible por adb reverse (127.0.0.1:18443).
 */
@RunWith(AndroidJUnit4.class)
public class Fase10E2ETest {

    private static String pollState(GatewayLocalDb db, String uuid, String wanted, long deadlineMs) throws Exception {
        long end = System.currentTimeMillis() + deadlineMs;
        String state = null;
        while (System.currentTimeMillis() < end) {
            GatewayLocalDb.DispatchRecord rec = db.findDispatchRecord(uuid);
            state = rec != null ? rec.state : null;
            if (wanted.equals(state)) return state;
            Thread.sleep(150);
        }
        return state;
    }

    @Test
    public void flujoCompletoEventoAEntregado() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        JSONObject setup = Fase10SetupReader.readSetup(ctx);
        String uuid = setup.getString("mensajeUuid");

        GatewayConfigStore store = new GatewayConfigStore(ctx);
        JSONObject cfg = store.readDecryptedConfig();
        assertNotNull("Debe existir enrolamiento previo", cfg);
        assertTrue("Credenciales locales presentes", store.hasCredentials());

        GatewayLocalDb db = new GatewayLocalDb(ctx);
        try {
            SQLiteDatabase sqlite = db.getWritableDatabase();
            sqlite.execSQL("DELETE FROM " + GatewayLocalDb.TABLE_REPORT_OUTBOX);
            sqlite.execSQL("DELETE FROM " + GatewayLocalDb.TABLE_PENDING_CALLBACKS);
            sqlite.execSQL("DELETE FROM " + GatewayLocalDb.TABLE_DISPATCH_LOG);

            Fase10FakeSmsTransport fake = new Fase10FakeSmsTransport(ctx, db);
            fake.sentDelayMs = 400L;
            fake.deliveredDelayMs = 1500L;
            fake.deliverDelivered = true;

            GatewayApiClient client = new GatewayApiClient(store);
            SequentialDispatchEngine.SimProvider simProvider = () -> SimValidator.inspectFromSystem(ctx);
            SequentialDispatchEngine engine = new SequentialDispatchEngine(store, client, db, simProvider, fake);

            JSONObject ev = new JSONObject();
            JSONArray outcomes = new JSONArray();

            // Paso 3/4 del flujo: heartbeat real (sella perfil) y perfil por GET dentro del motor.
            List<SimValidator.SimTelemetry> sims = SimValidator.inspectFromSystem(ctx);
            assertTrue("Telemetria SIM del emulador requerida", !sims.isEmpty());
            GatewayApiClient.ApiResult hb = client.heartbeat(sims.get(0).toSanitizedJson(), new JSONObject());
            ev.put("heartbeat_ok", hb.ok);
            ev.put("heartbeat_code", hb.code);
            assertTrue("Heartbeat debe ser ok: " + hb.code + " " + hb.message, hb.ok);

            long now = System.currentTimeMillis();
            SequentialDispatchEngine.EngineOutcome o1 = engine.runSequentialCycle(now);
            outcomes.put(outcomeJson("cycle1", o1));
            assertEquals("SENT_INVOKED", o1.code);
            assertEquals(1, fake.invocationCount);

            String afterSent = pollState(db, uuid, "SENT_OK", 10000L);
            ev.put("state_after_sent_callback", String.valueOf(afterSent));
            assertEquals("SENT_OK", afterSent);

            SequentialDispatchEngine.EngineOutcome o2 = engine.runSequentialCycle(System.currentTimeMillis());
            outcomes.put(outcomeJson("cycle2_flush_enviado", o2));

            String afterDelivered = pollState(db, uuid, "DELIVERED_OK", 10000L);
            ev.put("state_after_delivered_callback", String.valueOf(afterDelivered));
            assertEquals("DELIVERED_OK", afterDelivered);

            SequentialDispatchEngine.EngineOutcome o3 = engine.runSequentialCycle(System.currentTimeMillis());
            outcomes.put(outcomeJson("cycle3_flush_entregado", o3));

            // Drenado final por si algun reporte quedo pendiente tras el callback.
            engine.flushOutbox(System.currentTimeMillis());

            GatewayLocalDb.DispatchRecord fin = db.findDispatchRecord(uuid);
            assertNotNull(fin);
            ev.put("local_final_state", fin.state);
            ev.put("fake_invocation_count", fake.invocationCount);
            ev.put("fake_destination", fake.lastDestination);
            ev.put("fake_sub_id", fake.lastSubId);
            ev.put("outcomes", outcomes);

            JSONArray outbox = new JSONArray();
            for (GatewayLocalDb.OutboxRecord r : db.findOutboxRecordsForMessage(uuid)) {
                JSONObject o = new JSONObject();
                o.put("event_key", r.eventKey);
                o.put("estado_resultado", r.estadoResultado);
                o.put("state", r.state);
                o.put("attempts", r.attempts);
                outbox.put(o);
            }
            ev.put("outbox", outbox);
            Fase10SetupReader.writeEvidence(ctx, "f10_e2e_evidence.json", ev);

            assertEquals("DELIVERED_OK", fin.state);
            assertEquals("El transporte simulado debe invocarse exactamente una vez", 1, fake.invocationCount);
            for (int i = 0; i < outbox.length(); i++) {
                JSONObject o = outbox.getJSONObject(i);
                if (!"SENT".equals(o.optString("state"))) {
                    fail("Outbox no confirmado para " + o.optString("event_key") + ": state=" + o.optString("state"));
                }
            }
        } finally {
            db.close();
        }
    }

    private static JSONObject outcomeJson(String label, SequentialDispatchEngine.EngineOutcome o) {
        JSONObject j = new JSONObject();
        try {
            j.put("label", label);
            j.put("ok", o.ok);
            j.put("code", o.code);
            j.put("processed", o.processedCount);
        } catch (Exception ignored) {
        }
        return j;
    }
}
