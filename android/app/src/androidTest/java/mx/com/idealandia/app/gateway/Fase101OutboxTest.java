package mx.com.idealandia.app.gateway;

import android.content.Context;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.util.UUID;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * Fase 10.1 — Verificacion de las correcciones H-04 (Outbox DEAD recuperable
 * de forma explicita, sin reenviar SMS) y H-05 (orden ENVIADO->ENTREGADO)
 * contra el backend desechable real. Unico doble: Fase10FakeSmsTransport.
 * Complementa a Fase10OutboxTest (que reproduce el comportamiento anterior
 * y se preserva como evidencia historica; no se ejecuta en Fase 10.1).
 */
@RunWith(AndroidJUnit4.class)
public class Fase101OutboxTest {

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
    public void h04DeadSeRecuperaExplicitamenteSinReenviarSms() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        GatewayLocalDb db = new GatewayLocalDb(ctx);
        try {
            Fase10FakeSmsTransport fake = new Fase10FakeSmsTransport(ctx, db);
            SequentialDispatchEngine engine = newEngine(ctx, db, fake);
            String fakeUuid = UUID.randomUUID().toString();
            long now = System.currentTimeMillis();

            assertTrue(db.markPreparingSend(fakeUuid, 1, 1, "lease-f101-inexistente", now));
            db.updateState(fakeUuid, "SENT_OK", null, null, null, now);
            JSONObject payload = new JSONObject();
            payload.put("lease_token", "lease-f101-inexistente");
            payload.put("estado", "ENVIADO");
            payload.put("pre_send_failure", false);
            payload.put("retryable", false);
            assertTrue(db.enqueueReport(fakeUuid, "lease-f101-inexistente", payload, "ENVIADO", now, now));

            JSONObject ev = new JSONObject();
            ev.put("h04_fake_uuid", fakeUuid);

            // 1er flush: el backend rechaza (lease inexistente) -> DEAD con
            // diagnostico persistido (clase:codigo) y attempts registrados.
            engine.flushOutbox(now);
            GatewayLocalDb.OutboxRecord rec = findByEstado(db, fakeUuid, "ENVIADO");
            assertNotNull(rec);
            ev.put("tras_flush1_state", rec.state);
            ev.put("tras_flush1_attempts", rec.attempts);
            ev.put("tras_flush1_last_error", rec.lastError);
            assertEquals("DEAD", rec.state);
            assertTrue("diagnostico con clase persistido: " + rec.lastError,
                    rec.lastError != null && rec.lastError.contains(":"));
            assertEquals("sin envios SMS en todo el escenario", 0, fake.invocationCount);

            // La reconciliacion automatica NO resucita el DEAD ni duplica.
            int before = db.findOutboxRecordsForMessage(fakeUuid).size();
            engine.reconcileOutbox(System.currentTimeMillis());
            int after = db.findOutboxRecordsForMessage(fakeUuid).size();
            assertEquals(before, after);

            // Recuperacion explicita: DEAD -> PENDING, attempts=0, traza en
            // last_error; el registro de despacho no se toca.
            long now2 = System.currentTimeMillis();
            boolean recovered = engine.recoverDeadReport(rec.id, now2);
            ev.put("recover_explicit_ok", recovered);
            assertTrue(recovered);
            GatewayLocalDb.OutboxRecord rec2 = findByEstado(db, fakeUuid, "ENVIADO");
            ev.put("tras_recuperar_state", rec2.state);
            ev.put("tras_recuperar_attempts", rec2.attempts);
            ev.put("tras_recuperar_last_error", rec2.lastError);
            assertEquals("PENDING", rec2.state);
            assertEquals(0, rec2.attempts);
            assertTrue(rec2.lastError != null && rec2.lastError.contains("RECOVERED_FROM_DEAD"));

            // Idempotente: una segunda recuperacion ya no aplica.
            ev.put("recover_segunda_vez", engine.recoverDeadReport(rec.id, System.currentTimeMillis()));
            assertTrue(!ev.getBoolean("recover_segunda_vez"));

            // El siguiente flush solo re-reporta el resultado persistido
            // (vuelve a DEAD con el mismo rechazo); jamas reenvia el SMS.
            engine.flushOutbox(System.currentTimeMillis());
            GatewayLocalDb.OutboxRecord rec3 = findByEstado(db, fakeUuid, "ENVIADO");
            ev.put("tras_flush2_state", rec3.state);
            ev.put("invocaciones_transporte_sms", fake.invocationCount);
            assertEquals("DEAD", rec3.state);
            assertEquals(0, fake.invocationCount);

            Fase10SetupReader.writeEvidence(ctx, "f101_h04_evidence.json", ev);
        } finally {
            db.close();
        }
    }

    @Test
    public void h05EntregadoEsperaAEnviadoSinMorir() throws Exception {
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
            db.markReportRetry(enviado.id, 1, now + 60000L, "F101_BACKOFF_FORZADO_POR_PRUEBA", now);

            fake.fireDeliveredNow();
            Thread.sleep(300);

            int flushed = engine.flushOutbox(System.currentTimeMillis());
            ev.put("flushed_con_entregado_difierido", flushed);

            GatewayLocalDb.OutboxRecord entregado = findByEstado(db, uuid2, "ENTREGADO");
            assertNotNull(entregado);
            ev.put("entregado_state_tras_flush", entregado.state);
            ev.put("entregado_last_error", entregado.lastError);
            ev.put("entregado_attempts", entregado.attempts);
            Fase10SetupReader.writeEvidence(ctx, "f101_h05_evidence.json", ev);

            // H-05 (F10.6A): con la seleccion consciente de la dependencia,
            // ENTREGADO ni siquiera entra al lote mientras su ENVIADO esta
            // PENDING: el registro no se toca. La garantia observable de
            // H-05 se conserva: sigue PENDING, attempts intactos, sin
            // diagnostico de error (antes WAITING_FOR_ENVIADO), sin reenviar.
            assertEquals("PENDING", entregado.state);
            assertEquals(0, entregado.attempts);
            assertTrue(entregado.lastError == null || entregado.lastError.isEmpty());

            // Liberar ENVIADO: el backend lo acepta y despues ENTREGADO.
            GatewayLocalDb.OutboxRecord enviado2 = findByEstado(db, uuid2, "ENVIADO");
            long now2 = System.currentTimeMillis();
            db.markReportRetry(enviado2.id, enviado2.attempts, now2, "F101_LIBERAR_ENVIADO", now2);
            engine.flushOutbox(now2);
            GatewayLocalDb.OutboxRecord enviado3 = findByEstado(db, uuid2, "ENVIADO");
            ev.put("enviado_state_final", enviado3 != null ? enviado3.state : null);
            assertEquals("SENT", enviado3.state);

            // ENTREGADO quedo diferido hasta now+OUTBOX_ORDER_WAIT_MS; se
            // vence la espera (misma manipulacion de fixture que en Fase 10)
            // y el flush final debe confirmarlo en orden, sin reenviar SMS.
            GatewayLocalDb.OutboxRecord entregadoPre = findByEstado(db, uuid2, "ENTREGADO");
            long now3 = System.currentTimeMillis();
            db.markReportRetry(entregadoPre.id, entregadoPre.attempts, now3, "F101_VENCER_ESPERA_ORDEN", now3);
            engine.flushOutbox(now3);
            GatewayLocalDb.OutboxRecord entregado2 = findByEstado(db, uuid2, "ENTREGADO");
            ev.put("entregado_state_final", entregado2 != null ? entregado2.state : null);
            ev.put("invocaciones_transporte_sms", fake.invocationCount);
            Fase10SetupReader.writeEvidence(ctx, "f101_h05_evidence.json", ev);
            assertEquals("SENT", entregado2.state);
            assertEquals("exactamente un envio SMS", 1, fake.invocationCount);
        } finally {
            db.close();
        }
    }
}
