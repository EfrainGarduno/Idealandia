package mx.com.idealandia.app.gateway;

import android.Manifest;
import android.app.Activity;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;

import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

/**
 * Etapa 1N-V/1N-W: entrega REAL de PendingIntent de broadcast al
 * SmsCallbackReceiver declarado en el AndroidManifest de la aplicación, a
 * través del framework Android, en el emulador. Aquí NO se llama a
 * onReceive() directamente.
 *
 * Los PendingIntent se construyen con la FÁBRICA REAL de producción
 * (AndroidSmsTransport.buildPendingIntent / buildCallbackIntent, package-private
 * compartida): esta suite no replica manualmente el Intent. Desde 1N-W el
 * Intent de producción lleva componente explícito a SmsCallbackReceiver porque
 * en API 37 el broadcast implícito no llega al receiver interno no exportado.
 *
 * Qué valida: PendingIntent.send(context, code, ...) entrega al receiver
 * declarado; getResultCode() expone el código (RESULT_OK=-1 / cancelado=0);
 * el handler transiciona SQLite y crea el evento Outbox correcto, incluidos
 * duplicados, tardíos y correlaciones desconocidas.
 *
 * Qué NO valida: que el callback se origine en SmsManager/radio/SIM. Ningún
 * envío SMS ocurre en esta suite: el SmsSender inyectado lanza AssertionError
 * y el permiso SEND_SMS se verifica denegado. La emisión es exclusivamente
 * PendingIntent.send() desde el propio proceso; el callback de telefonía real
 * sigue pendiente de validación física.
 *
 * Aislamiento: el receiver declarado en manifest recibe el Context de la app,
 * por lo que SmsCallbackHandler abre la ruta de BD de la app. En el emulador esa
 * ruta es un archivo creado exclusivamente por esta suite (AGP instala la app
 * fresca para la corrida) y se elimina al final de CADA prueba (BD + WAL/SHM/
 * JOURNAL), verificando su ausencia. No existe BD física real involucrada.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayPendingIntentDeliveryTest {

    private Context appContext;
    private GatewayLocalDb db;
    private File dbFile;
    private AndroidSmsTransport productionTransportFactory;

    @Before
    public void setUp() {
        appContext = ApplicationProvider.getApplicationContext();
        dbFile = appContext.getDatabasePath(GatewayLocalDb.DB_NAME);
        deleteDbFilesCompletely();
        db = new GatewayLocalDb(appContext);
        // Transporte real de producción con sender prohibido: si algún camino
        // intentara enviar SMS, AssertionError inmediato. Solo se usa su
        // fábrica de PendingIntent (buildPendingIntent), jamás su envío.
        AndroidSmsTransport.SmsSender forbiddenSender = new AndroidSmsTransport.SmsSender() {
            @Override
            public void sendSingle(int subId, String destinationE164, String body,
                                   PendingIntent sentIntent, PendingIntent deliveredIntent) {
                throw new AssertionError("SmsManager prohibido en 1N-W");
            }

            @Override
            public void sendMultipart(int subId, String destinationE164, ArrayList<String> parts,
                                      ArrayList<PendingIntent> sentIntents,
                                      ArrayList<PendingIntent> deliveredIntents) {
                throw new AssertionError("SmsManager prohibido en 1N-W");
            }

            @Override
            public ArrayList<String> divideMessage(String body) {
                throw new AssertionError("SmsManager prohibido en 1N-W");
            }
        };
        productionTransportFactory = new AndroidSmsTransport(appContext,
                () -> false, Collections::emptyList, forbiddenSender, null);
    }

    @After
    public void tearDown() {
        try {
            db.close();
        } catch (Exception ignored) {
        }
        deleteDbFilesCompletely();
        assertFalse("La BD temporal de la prueba debe quedar eliminada",
                new File(dbFile.getAbsolutePath()).exists());
    }

    private void deleteDbFilesCompletely() {
        try {
            appContext.deleteDatabase(GatewayLocalDb.DB_NAME);
        } catch (Exception ignored) {
        }
        new File(dbFile.getAbsolutePath()).delete();
        new File(dbFile.getAbsolutePath() + "-wal").delete();
        new File(dbFile.getAbsolutePath() + "-shm").delete();
        new File(dbFile.getAbsolutePath() + "-journal").delete();
    }

    private void seedSentInvoked(String uuid, String lease, String correlationId) {
        assertTrue(db.markPreparingSend(uuid, 7, 13, lease, 1000L));
        assertEquals(1, db.updateState(uuid, "SENT_INVOKED", null, null, null, 1100L));
        assertTrue(db.createCorrelation(correlationId, uuid, 0, 1, lease, 13, 1200L));
    }

    /**
     * Delega en la fábrica REAL de producción (AndroidSmsTransport), sin
     * replicar manualmente el Intent: si producción cambia, este test cambia.
     */
    private PendingIntent buildProductionPendingIntent(String action, String correlationId,
                                                       String mensajeUuid, int partIndex) {
        PendingIntent pi = productionTransportFactory.buildPendingIntent(
                action, correlationId, mensajeUuid, partIndex);
        assertNotNull("La fábrica real de producción devolvió null", pi);
        return pi;
    }

    private void sendViaFramework(PendingIntent pi, int resultCode) {
        try {
            pi.send(appContext, resultCode, null);
        } catch (Exception e) {
            fail("PendingIntent.send falló: " + e);
        }
    }

    private String awaitState(String uuid, String expected, long timeoutMs) throws Exception {
        long deadline = System.currentTimeMillis() + timeoutMs;
        String state = null;
        while (System.currentTimeMillis() < deadline) {
            GatewayLocalDb.DispatchRecord rec = db.findDispatchRecord(uuid);
            state = rec != null ? rec.state : null;
            if (expected.equals(state)) return state;
            Thread.sleep(100L);
        }
        return state;
    }

    private List<GatewayLocalDb.OutboxRecord> allOutboxFor(String uuid) {
        List<GatewayLocalDb.OutboxRecord> out = new ArrayList<>();
        String sql = "SELECT id, mensaje_uuid, event_key, estado_resultado, lease_token, payload_json, state, attempts, next_retry_at_ms, last_error, created_at_ms, updated_at_ms "
                + "FROM " + GatewayLocalDb.TABLE_REPORT_OUTBOX + " WHERE mensaje_uuid = ? ORDER BY id ASC";
        try (Cursor c = db.getReadableDatabase().rawQuery(sql, new String[]{uuid})) {
            while (c.moveToNext()) {
                GatewayLocalDb.OutboxRecord r = new GatewayLocalDb.OutboxRecord();
                r.id = c.getLong(0);
                r.mensajeUuid = c.getString(1);
                r.eventKey = c.getString(2);
                r.estadoResultado = c.getString(3);
                r.leaseToken = c.getString(4);
                r.payloadJson = c.getString(5);
                r.state = c.getString(6);
                r.attempts = c.getInt(7);
                r.nextRetryAtMs = c.getLong(8);
                r.lastError = c.getString(9);
                r.createdAtMs = c.getLong(10);
                r.updatedAtMs = c.getLong(11);
                out.add(r);
            }
        }
        return out;
    }

    private int totalOutboxRows() {
        try (Cursor c = db.getReadableDatabase().rawQuery(
                "SELECT COUNT(*) FROM " + GatewayLocalDb.TABLE_REPORT_OUTBOX, null)) {
            assertTrue(c.moveToFirst());
            return c.getInt(0);
        }
    }

    @Test
    public void p0_productionIntentShapeAndPermissions() {
        // Forma exacta del Intent de la fábrica real de producción (1N-W §2.1-4).
        Intent sent = AndroidSmsTransport.buildCallbackIntent(appContext,
                AndroidSmsTransport.ACTION_SMS_SENT, "corr-shape", "uuid-shape", 2);
        ComponentName cn = sent.getComponent();
        assertNotNull(cn);
        assertEquals(SmsCallbackReceiver.class.getName(), cn.getClassName());
        assertEquals(appContext.getPackageName(), cn.getPackageName());
        assertEquals(AndroidSmsTransport.ACTION_SMS_SENT, sent.getAction());
        assertEquals(appContext.getPackageName(), sent.getPackage());
        assertEquals("gateway-sms://callback/corr-shape/2", sent.getDataString());
        assertEquals("corr-shape", sent.getStringExtra("correlation_id"));
        assertEquals("uuid-shape", sent.getStringExtra("mensaje_uuid"));
        assertEquals(2, sent.getIntExtra("part_index", -1));

        Intent deliv = AndroidSmsTransport.buildCallbackIntent(appContext,
                AndroidSmsTransport.ACTION_SMS_DELIVERED, "corr-shape", "uuid-shape", 0);
        assertEquals(AndroidSmsTransport.ACTION_SMS_DELIVERED, deliv.getAction());
        assertEquals(SmsCallbackReceiver.class.getName(), deliv.getComponent().getClassName());
        assertEquals("gateway-sms://callback/corr-shape/0", deliv.getDataString());

        // Seguridad §5: SEND_SMS sigue sin concederse en el emulador de prueba.
        assertEquals(PackageManager.PERMISSION_DENIED,
                appContext.checkSelfPermission(Manifest.permission.SEND_SMS));
    }

    @Test
    public void p1_sentOkViaPendingIntentTransitionsAndOutbox() throws Exception {
        seedSentInvoked("uuid-p1", "lease-p1", "corr-pi-p1");
        PendingIntent sentPi = buildProductionPendingIntent(
                AndroidSmsTransport.ACTION_SMS_SENT, "corr-pi-p1", "uuid-p1", 0);
        sendViaFramework(sentPi, Activity.RESULT_OK);
        assertEquals("SENT_OK", awaitState("uuid-p1", "SENT_OK", 10000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-p1");
        assertEquals(1, rows.size());
        assertEquals("uuid-p1:ENVIADO", rows.get(0).eventKey);
        assertEquals("PENDING", rows.get(0).state);
        JSONObject p = new JSONObject(rows.get(0).payloadJson);
        assertEquals("ENVIADO", p.getString("estado"));
        assertEquals("lease-p1", p.getString("lease_token"));
    }

    @Test
    public void p2_deliveredOkViaPendingIntentFullPath() throws Exception {
        seedSentInvoked("uuid-p2", "lease-p2", "corr-pi-p2");
        sendViaFramework(buildProductionPendingIntent(
                AndroidSmsTransport.ACTION_SMS_SENT, "corr-pi-p2", "uuid-p2", 0),
                Activity.RESULT_OK);
        assertEquals("SENT_OK", awaitState("uuid-p2", "SENT_OK", 10000L));
        sendViaFramework(buildProductionPendingIntent(
                AndroidSmsTransport.ACTION_SMS_DELIVERED, "corr-pi-p2", "uuid-p2", 0),
                Activity.RESULT_OK);
        assertEquals("DELIVERED_OK", awaitState("uuid-p2", "DELIVERED_OK", 10000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-p2");
        assertEquals(2, rows.size());
        assertEquals("uuid-p2:ENVIADO", rows.get(0).eventKey);
        assertEquals("uuid-p2:ENTREGADO", rows.get(1).eventKey);
    }

    @Test
    public void p3_duplicateAndLateViaPendingIntentNoDuplicates() throws Exception {
        seedSentInvoked("uuid-p3", "lease-p3", "corr-pi-p3");
        PendingIntent sentPi = buildProductionPendingIntent(
                AndroidSmsTransport.ACTION_SMS_SENT, "corr-pi-p3", "uuid-p3", 0);
        sendViaFramework(sentPi, Activity.RESULT_OK);
        assertEquals("SENT_OK", awaitState("uuid-p3", "SENT_OK", 10000L));
        // Duplicado exacto (mismo PendingIntent) y tardío tras DELIVERED_OK.
        sendViaFramework(sentPi, Activity.RESULT_OK);
        Thread.sleep(1500L);
        assertEquals(1, allOutboxFor("uuid-p3").size());
        sendViaFramework(buildProductionPendingIntent(
                AndroidSmsTransport.ACTION_SMS_DELIVERED, "corr-pi-p3", "uuid-p3", 0),
                Activity.RESULT_OK);
        assertEquals("DELIVERED_OK", awaitState("uuid-p3", "DELIVERED_OK", 10000L));
        sendViaFramework(sentPi, Activity.RESULT_OK);
        Thread.sleep(1500L);
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-p3");
        assertEquals(2, rows.size());
        assertEquals("DELIVERED_OK", db.findDispatchRecord("uuid-p3").state);
    }

    @Test
    public void p4_unknownCorrelationViaPendingIntentNoEffect() throws Exception {
        // Sin sembrar ninguna correlación: la entrega ocurre, el receiver la
        // diagnostica UNKNOWN_CORRELATION y no persiste efecto alguno.
        sendViaFramework(buildProductionPendingIntent(
                AndroidSmsTransport.ACTION_SMS_SENT, "corr-fantasma-pi", "uuid-fantasma", 0),
                Activity.RESULT_OK);
        Thread.sleep(2000L);
        assertEquals(0, totalOutboxRows());
        assertNull(db.findDispatchRecord("uuid-fantasma"));
    }

    @Test
    public void p5_sentFailedViaPendingIntentCanceledCode() throws Exception {
        seedSentInvoked("uuid-p5", "lease-p5", "corr-pi-p5");
        sendViaFramework(buildProductionPendingIntent(
                AndroidSmsTransport.ACTION_SMS_SENT, "corr-pi-p5", "uuid-p5", 0),
                Activity.RESULT_CANCELED);
        assertEquals("UNCERTAIN_DISPATCH", awaitState("uuid-p5", "UNCERTAIN_DISPATCH", 10000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-p5");
        assertEquals(1, rows.size());
        assertEquals("uuid-p5:UNCERTAIN_DISPATCH", rows.get(0).eventKey);
    }

    @Test
    public void p6_deliveredFailedViaPendingIntentCanceledCode() throws Exception {
        seedSentInvoked("uuid-p6", "lease-p6", "corr-pi-p6");
        sendViaFramework(buildProductionPendingIntent(
                AndroidSmsTransport.ACTION_SMS_SENT, "corr-pi-p6", "uuid-p6", 0),
                Activity.RESULT_OK);
        assertEquals("SENT_OK", awaitState("uuid-p6", "SENT_OK", 10000L));
        sendViaFramework(buildProductionPendingIntent(
                AndroidSmsTransport.ACTION_SMS_DELIVERED, "corr-pi-p6", "uuid-p6", 0),
                Activity.RESULT_CANCELED);
        assertEquals("DELIVERY_FAILED", awaitState("uuid-p6", "DELIVERY_FAILED", 10000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-p6");
        assertEquals(1, rows.size());
        assertEquals("uuid-p6:ENVIADO", rows.get(0).eventKey);
    }

    @Test
    public void p7_productionPendingIntentIsImmutable() throws Exception {
        // FLAG_IMMUTABLE conductual (§2.5): un fillInIntent con correlation_id
        // ajeno NO debe surtir efecto; si el PI fuera mutable, el receiver
        // vería la correlación falsa (UNKNOWN) y no habría transición.
        seedSentInvoked("uuid-p7", "lease-p7", "corr-pi-p7");
        PendingIntent sentPi = buildProductionPendingIntent(
                AndroidSmsTransport.ACTION_SMS_SENT, "corr-pi-p7", "uuid-p7", 0);
        Intent fillIn = new Intent();
        fillIn.putExtra("correlation_id", "corr-ajena-fillin");
        fillIn.putExtra("mensaje_uuid", "uuid-ajeno");
        try {
            sentPi.send(appContext, Activity.RESULT_OK, fillIn);
        } catch (Exception e) {
            fail("PendingIntent.send falló: " + e);
        }
        assertEquals("SENT_OK", awaitState("uuid-p7", "SENT_OK", 10000L));
        assertEquals(1, allOutboxFor("uuid-p7").size());
        assertNull(db.findDispatchRecord("uuid-ajeno"));
    }
}
