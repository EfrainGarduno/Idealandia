package mx.com.idealandia.app.gateway;

import android.content.Context;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.util.List;
import java.util.UUID;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * Fase 10 — Reproduccion medida de H-04 (Outbox DEAD) y H-05 (orden
 * ENVIADO/ENTREGADO) contra el backend desechable real. Sin corregirlos.
 */
@RunWith(AndroidJUnit4.class)
public class Fase10OutboxTest {

    private SequentialDispatchEngine newEngine(Context ctx, GatewayLocalDb db, Fase10FakeSmsTransport fake) {
        GatewayConfigStore store = new GatewayConfigStore(ctx);
        GatewayApiClient client = new GatewayApiClient(store);
        SequentialDispatchEngine.SimProvider simProvider = () -> SimValidator.inspectFromSystem(ctx);
        return new SequentialDispatchEngine(store, client, db, simProvider, fake);
    }

    private static GatewayLocalDb.OutboxRecord findByEstado(GatewayLocalDb db, String uuid, String estado) {
        for (GatewayLocalDb.OutboxRecord r : db.findOutboxRecordsForMessage(uuid)) {
            if (estado.equals(r.estadoResultado)) return r;
        }
        return null;
    }

    @Test
    public void h04OutboxDeadNoSeReencola() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        GatewayLocalDb db = new GatewayLocalDb(ctx);
        try {
            Fase10FakeSmsTransport fake = new Fase10FakeSmsTransport(ctx, db);
            SequentialDispatchEngine engine = newEngine(ctx, db, fake);
            String fakeUuid = UUID.randomUUID().toString();
            long now = System.currentTimeMillis();

            assertTrue(db.markPreparingSend(fakeUuid, 1, 1, "lease-f10-inexistente", now));
            db.updateState(fakeUuid, "SENT_OK", null, null, null, now);
            JSONObject payload = new JSONObject();
            payload.put("lease_token", "lease-f10-inexistente");
            payload.put("estado", "ENVIADO");
            payload.put("pre_send_failure", false);
            payload.put("retryable", false);
            assertTrue(db.enqueueReport(fakeUuid, "lease-f10-inexistente", payload, "ENVIADO", now, now));

            engine.flushOutbox(now);

            GatewayLocalDb.OutboxRecord rec = findByEstado(db, fakeUuid, "ENVIADO");
            JSONObject ev = new JSONObject();
            ev.put("h04_fake_uuid", fakeUuid);
            assertNotNull(rec);
            ev.put("outbox_state_after_flush", rec.state);
            ev.put("outbox_attempts", rec.attempts);
            ev.put("outbox_last_error", rec.lastError);
            Fase10SetupReader.writeEvidence(ctx, "f10_h04_evidence.json", ev);

            assertEquals("DEAD", rec.state);

            int before = db.findOutboxRecordsForMessage(fakeUuid).size();
            engine.reconcileOutbox(System.currentTimeMillis());
            int after = db.findOutboxRecordsForMessage(fakeUuid).size();
            assertEquals("La reconciliacion NO debe re-encolar un DEAD existente", before, after);
        } finally {
            db.close();
        }
    }

    @Test
    public void h05EntregadoAdelantaAEnviadoEnBackoff() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        JSONObject setup = Fase10SetupReader.readSetup(ctx);
        String uuid2 = setup.getString("mensajeUuid2");

        GatewayLocalDb db = new GatewayLocalDb(ctx);
        try {
            Fase10FakeSmsTransport fake = new Fase10FakeSmsTransport(ctx, db);
            fake.sentDelayMs = 400L;
            fake.deliverDelivered = false; // DELIVERED lo dispara la prueba tras forzar el backoff
            SequentialDispatchEngine engine = newEngine(ctx, db, fake);
            JSONObject ev = new JSONObject();

            SequentialDispatchEngine.EngineOutcome o1 = engine.runSequentialCycle(System.currentTimeMillis());
            ev.put("cycle1_code", o1.code);
            assertEquals("SENT_INVOKED", o1.code);
            assertEquals(1, fake.invocationCount);

            long deadline = System.currentTimeMillis() + 10000L;
            String state = null;
            while (System.currentTimeMillis() < deadline) {
                GatewayLocalDb.DispatchRecord r = db.findDispatchRecord(uuid2);
                state = r != null ? r.state : null;
                if ("SENT_OK".equals(state)) break;
                Thread.sleep(150);
            }
            assertEquals("SENT_OK", state);

            GatewayLocalDb.OutboxRecord enviado = findByEstado(db, uuid2, "ENVIADO");
            assertNotNull("Debe existir evento ENVIADO en Outbox", enviado);
            long now = System.currentTimeMillis();
            db.markReportRetry(enviado.id, 1, now + 60000L, "F10_BACKOFF_FORZADO_POR_PRUEBA", now);

            fake.fireDeliveredNow();
            Thread.sleep(300);
            GatewayLocalDb.DispatchRecord trasDeliv = db.findDispatchRecord(uuid2);
            ev.put("local_state_after_delivered", trasDeliv != null ? trasDeliv.state : null);

            int flushed = engine.flushOutbox(System.currentTimeMillis());
            ev.put("flushed_entregado_primero", flushed);

            GatewayLocalDb.OutboxRecord entregado = findByEstado(db, uuid2, "ENTREGADO");
            assertNotNull(entregado);
            ev.put("entregado_state_tras_flush", entregado.state);
            ev.put("entregado_last_error", entregado.lastError);
            ev.put("entregado_attempts", entregado.attempts);
            Fase10SetupReader.writeEvidence(ctx, "f10_h05_evidence.json", ev);

            assertEquals("Se espera el 409 -> DEAD actual (H-05)", "DEAD", entregado.state);

            // Liberar ENVIADO: el backend lo acepta, pero ENTREGADO ya murio (divergencia).
            GatewayLocalDb.OutboxRecord enviado2 = findByEstado(db, uuid2, "ENVIADO");
            long now2 = System.currentTimeMillis();
            db.markReportRetry(enviado2.id, enviado2.attempts, now2, "F10_LIBERAR_ENVIADO", now2);
            engine.flushOutbox(now2);
            GatewayLocalDb.OutboxRecord enviado3 = findByEstado(db, uuid2, "ENVIADO");
            ev.put("enviado_state_final", enviado3 != null ? enviado3.state : null);
            int antes = db.findOutboxRecordsForMessage(uuid2).size();
            engine.reconcileOutbox(System.currentTimeMillis());
            int despues = db.findOutboxRecordsForMessage(uuid2).size();
            ev.put("reconcile_reencola_entregado", despues > antes);
            Fase10SetupReader.writeEvidence(ctx, "f10_h05_evidence.json", ev);
            assertEquals("ENVIADO debe confirmarse tras liberarlo", "SENT", enviado3.state);
        } finally {
            db.close();
        }
    }
}
