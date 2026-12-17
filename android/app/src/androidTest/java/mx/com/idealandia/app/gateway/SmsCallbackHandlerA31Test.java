package mx.com.idealandia.app.gateway;

import android.app.Activity;
import android.content.Context;
import android.content.ContextWrapper;
import android.database.Cursor;
import android.util.Log;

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

@RunWith(AndroidJUnit4.class)
public class SmsCallbackHandlerA31Test {

    private static class TempDbContext extends ContextWrapper {
        private final File dbFile;

        TempDbContext(Context base, File file) {
            super(base);
            this.dbFile = file;
        }

        @Override
        public Context getApplicationContext() {
            return this;
        }

        @Override
        public File getDatabasePath(String name) {
            return dbFile;
        }
    }

    private static class StubConfigStore extends GatewayConfigStore {
    }

    private static class TempReader implements GatewayDispatchCoordinator.DispatchStatusReader {
        private final GatewayLocalDb db;

        TempReader(GatewayLocalDb db) {
            this.db = db;
        }

        @Override
        public GatewayLocalDb.DispatchRecord findLatestDispatch() {
            return db.findLatestDispatchRecord();
        }

        @Override
        public GatewayLocalDb.DispatchRecord findDispatchByUuid(String mensajeUuid) {
            return db.findDispatchByUuid(mensajeUuid);
        }

        @Override
        public List<GatewayLocalDb.OutboxRecord> findOutboxForMessage(String mensajeUuid) {
            return db.findOutboxRecordsForMessage(mensajeUuid);
        }

        @Override
        public int updateDispatchStateIfInStates(String mensajeUuid, String newState, String errorCodigo,
                                                 String errorDetalle, long nowMs, String... allowedStates) {
            return db.updateStateIfInStates(mensajeUuid, newState, null, errorCodigo, errorDetalle, nowMs, allowedStates);
        }

        @Override
        public boolean enqueueDispatchReport(String mensajeUuid, String leaseToken, JSONObject payload,
                                             String estadoResultado, long nowMs) {
            return db.enqueueReport(mensajeUuid, leaseToken, payload, estadoResultado, nowMs, nowMs);
        }
    }

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;
    private GatewayLocalDb db;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-a31-test.db");
        deleteDbFiles(tempDbFile);
        tempContext = new TempDbContext(baseContext, tempDbFile);
        db = new GatewayLocalDb(tempContext);
    }

    @After
    public void tearDown() {
        try {
            db.close();
        } catch (Exception ignored) {
        }
        deleteDbFiles(tempDbFile);
    }

    private void deleteDbFiles(File f) {
        if (f == null) return;
        new File(f.getAbsolutePath()).delete();
        new File(f.getAbsolutePath() + "-wal").delete();
        new File(f.getAbsolutePath() + "-shm").delete();
        new File(f.getAbsolutePath() + "-journal").delete();
    }

    private void seed(GatewayLocalDb target, String uuid, String lease) {
        assertTrue(target.markPreparingSend(uuid, 7, 13, lease, 1000L));
        assertEquals(1, target.updateState(uuid, "SENT_INVOKED", null, null, null, 1100L));
        assertTrue(target.createCorrelation("corr-" + uuid, uuid, 0, 1, lease, 13, 1200L));
    }

    private List<String> outboxKeys(GatewayLocalDb target, String uuid) {
        List<String> keys = new ArrayList<>();
        String sql = "SELECT event_key FROM " + GatewayLocalDb.TABLE_REPORT_OUTBOX
                + " WHERE mensaje_uuid = ? ORDER BY id ASC";
        try (Cursor c = target.getReadableDatabase().rawQuery(sql, new String[]{uuid})) {
            while (c.moveToNext()) {
                keys.add(c.getString(0));
            }
        }
        return keys;
    }

    @Test
    public void publicSignatureBehaviorPreserved() {
        seed(db, "uuid-a31-pub", "lease-a31-pub");

        SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(
                tempContext, "SENT", "corr-uuid-a31-pub", 0, Activity.RESULT_OK, 2000L);
        assertTrue(r.handled);
        assertEquals("SENT_OK", r.code);
        assertEquals("SENT_OK", r.dispatchState);
        assertEquals("SENT_OK", db.findDispatchRecord("uuid-a31-pub").state);
        assertEquals(Collections.singletonList("uuid-a31-pub:ENVIADO"), outboxKeys(db, "uuid-a31-pub"));

        SmsCallbackHandler.HandlerResult unknown = SmsCallbackHandler.handle(
                tempContext, "SENT", "corr-inexistente-a31", 0, Activity.RESULT_OK, 2100L);
        assertFalse(unknown.handled);
        assertEquals("UNKNOWN_CORRELATION", unknown.code);

        SmsCallbackHandler.HandlerResult nullContext = SmsCallbackHandler.handle(
                null, "SENT", "corr-uuid-a31-pub", 0, Activity.RESULT_OK, 2200L);
        assertFalse(nullContext.handled);
        assertEquals("UNKNOWN_CORRELATION", nullContext.code);
    }

    @Test
    public void overloadUsesReceivedGatewayLocalDb() {
        GatewayLocalDb receivedDb = new GatewayLocalDb(tempContext);
        try {
            seed(receivedDb, "uuid-a31-ovl", "lease-a31-ovl");

            SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(
                    tempContext, "SENT", "corr-uuid-a31-ovl", 0, Activity.RESULT_OK, 2000L, receivedDb);
            assertTrue(r.handled);
            assertEquals("SENT_OK", r.code);
            assertEquals("SENT_OK", receivedDb.findDispatchRecord("uuid-a31-ovl").state);
            assertEquals(Collections.singletonList("uuid-a31-ovl:ENVIADO"),
                    outboxKeys(receivedDb, "uuid-a31-ovl"));
            assertEquals("SENT_OK", db.findDispatchRecord("uuid-a31-ovl").state);

            SmsCallbackHandler.HandlerResult duplicate = SmsCallbackHandler.handle(
                    tempContext, "SENT", "corr-uuid-a31-ovl", 0, Activity.RESULT_OK, 2100L, receivedDb);
            assertEquals("SENT_OK_DUPLICATE", duplicate.code);
            assertEquals(Collections.singletonList("uuid-a31-ovl:ENVIADO"),
                    outboxKeys(receivedDb, "uuid-a31-ovl"));

            SmsCallbackHandler.HandlerResult nullDb = SmsCallbackHandler.handle(
                    tempContext, "SENT", "corr-uuid-a31-ovl", 0, Activity.RESULT_OK, 2200L, null);
            assertFalse(nullDb.handled);
            assertEquals("UNKNOWN_CORRELATION", nullDb.code);
        } finally {
            receivedDb.close();
        }
    }

    @Test
    public void correlationRulesViaOverload() {
        GatewayLocalDb receivedDb = new GatewayLocalDb(tempContext);
        try {
            seed(receivedDb, "uuid-a31-corr", "lease-a31-corr");

            SmsCallbackHandler.HandlerResult earlyDelivered = SmsCallbackHandler.handle(
                    tempContext, "DELIVERED", "corr-uuid-a31-corr", 0, Activity.RESULT_OK, 1500L, receivedDb);
            assertEquals("WAITING_CALLBACKS", earlyDelivered.code);
            GatewayLocalDb.CallbackRecord part = receivedDb.findCallbacksForMessage("uuid-a31-corr").get(0);
            assertEquals("PENDING_SENT", part.state);
            assertNull(part.deliveredResultCode);
            assertEquals("SENT_INVOKED", receivedDb.findDispatchRecord("uuid-a31-corr").state);

            SmsCallbackHandler.HandlerResult sent = SmsCallbackHandler.handle(
                    tempContext, "SENT", "corr-uuid-a31-corr", 0, Activity.RESULT_OK, 2000L, receivedDb);
            assertEquals("SENT_OK", sent.code);
            part = receivedDb.findCallbacksForMessage("uuid-a31-corr").get(0);
            assertEquals("SENT_OK", part.state);
            assertEquals(Integer.valueOf(Activity.RESULT_OK), part.sentResultCode);

            SmsCallbackHandler.HandlerResult delivered = SmsCallbackHandler.handle(
                    tempContext, "DELIVERED", "corr-uuid-a31-corr", 0, Activity.RESULT_OK, 2500L, receivedDb);
            assertEquals("DELIVERED_OK", delivered.code);
            part = receivedDb.findCallbacksForMessage("uuid-a31-corr").get(0);
            assertEquals("DELIVERED_OK", part.state);
            assertEquals("DELIVERED_OK", receivedDb.findDispatchRecord("uuid-a31-corr").state);

            List<String> expected = new ArrayList<>();
            expected.add("uuid-a31-corr:ENVIADO");
            expected.add("uuid-a31-corr:ENTREGADO");
            assertEquals(expected, outboxKeys(receivedDb, "uuid-a31-corr"));
        } finally {
            receivedDb.close();
        }
    }

    @Test
    public void handlerOverloadInteractsWithCoordinatorExistingSeam() {
        GatewayLocalDb handlerDb = new GatewayLocalDb(tempContext);
        GatewayLocalDb coordinatorDb = new GatewayLocalDb(tempContext);
        try {
            boolean distinctHandles = handlerDb.getWritableDatabase() != coordinatorDb.getWritableDatabase();
            Log.i("A31TEST", "handlerDb!=coordinatorDb=" + distinctHandles);
            assertTrue(distinctHandles);

            seed(handlerDb, "uuid-a31-coord", "lease-a31-coord");
            GatewayDispatchCoordinator coordinator = new GatewayDispatchCoordinator(
                    tempContext,
                    new StubConfigStore(),
                    () -> null,
                    new TempReader(coordinatorDb),
                    null,
                    Collections::emptyList);

            GatewayDispatchCoordinator.D1RecoveryResult recovered =
                    coordinator.recoverStaleDispatchIfExpired("uuid-a31-coord", 1100L + 111000L);
            assertEquals("RECOVERED", recovered.outcome);
            assertTrue(recovered.transitioned);
            assertEquals("UNCERTAIN_DISPATCH", coordinatorDb.findDispatchRecord("uuid-a31-coord").state);

            SmsCallbackHandler.HandlerResult late = SmsCallbackHandler.handle(
                    tempContext, "SENT", "corr-uuid-a31-coord", 0, Activity.RESULT_OK, 114000L, handlerDb);
            assertEquals("ALREADY_RESOLVED", late.code);
            assertFalse(late.reportEnqueued);
            assertEquals("UNCERTAIN_DISPATCH", handlerDb.findDispatchRecord("uuid-a31-coord").state);
            assertEquals("SENT_OK", handlerDb.findCallbacksForMessage("uuid-a31-coord").get(0).state);
            assertEquals(Collections.singletonList("uuid-a31-coord:UNCERTAIN_DISPATCH"),
                    outboxKeys(handlerDb, "uuid-a31-coord"));
            assertNotNull(handlerDb.findDispatchRecord("uuid-a31-coord"));
        } finally {
            coordinatorDb.close();
            handlerDb.close();
        }
    }
}
