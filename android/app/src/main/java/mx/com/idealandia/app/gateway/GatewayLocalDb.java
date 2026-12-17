package mx.com.idealandia.app.gateway;

import android.Manifest;
import android.app.Activity;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import androidx.core.content.ContextCompat;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Persistencia local SQLite en modo WAL para el estado transaccional de despacho
 * (PREPARING_SEND, SENT_INVOKED, SENT_OK, DELIVERY_FAILED, DELIVERED_OK,
 * PRE_SEND_ERROR, UNCERTAIN_DISPATCH), las correlaciones de callbacks
 * SENT/DELIVERED por parte y la bandeja de salida (outbox) de reportes al backend.
 * Nunca almacena secretos ni tokens de autenticación del dispositivo; el
 * lease_token del mensaje sí se conserva localmente para poder re-reportar
 * resultados (incluido el reporte de recuperación) tras fallos transitorios.
 */
public class GatewayLocalDb extends SQLiteOpenHelper
        implements SequentialDispatchEngine.DispatchStore,
        SequentialDispatchEngine.OutboxStore,
        AndroidSmsTransport.CorrelationStore {

    public static final String DB_NAME = "gateway_local.db";
    private static final int DB_VERSION = 2;
    public static final String TABLE_DISPATCH_LOG = "gateway_dispatch_log";
    public static final String TABLE_PENDING_CALLBACKS = "gateway_pending_callbacks";
    public static final String TABLE_REPORT_OUTBOX = "gateway_report_outbox";

    public static class DispatchRecord {
        public long id;
        public String mensajeUuid;
        public int claimedSimEpoch;
        public String state;
        public int subIdUsado;
        public int carrierResultCode;
        public String errorCodigo;
        public String errorDetalle;
        public String leaseToken;
        public long createdAtMs;
        public long updatedAtMs;
    }

    public static class CallbackRecord {
        public long id;
        public String correlationId;
        public String mensajeUuid;
        public int partIndex;
        public int totalParts;
        public String leaseToken;
        public int subIdUsado;
        public String state;
        public Integer sentResultCode;
        public Integer deliveredResultCode;
        public long createdAtMs;
        public long updatedAtMs;
    }

    public static class OutboxRecord {
        public long id;
        public String mensajeUuid;
        public String eventKey;
        public String estadoResultado;
        public String leaseToken;
        public String payloadJson;
        public String state;
        public int attempts;
        public long nextRetryAtMs;
        public String lastError;
        public long createdAtMs;
        public long updatedAtMs;
    }

    private final Context appContext;

    public GatewayLocalDb(Context context) {
        super(context, DB_NAME, null, DB_VERSION);
        this.appContext = context != null ? context.getApplicationContext() : null;
        setWriteAheadLoggingEnabled(true);
    }

    public boolean hasSendSmsPermission() {
        return appContext != null
                && ContextCompat.checkSelfPermission(appContext, Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onConfigure(SQLiteDatabase db) {
        super.onConfigure(db);
        db.enableWriteAheadLogging();
    }

    private void createDispatchTable(SQLiteDatabase db) {
        db.execSQL(
                "CREATE TABLE IF NOT EXISTS " + TABLE_DISPATCH_LOG + " ("
                        + "id INTEGER PRIMARY KEY AUTOINCREMENT, "
                        + "mensaje_uuid TEXT NOT NULL UNIQUE, "
                        + "claimed_sim_epoch INTEGER NOT NULL DEFAULT 0, "
                        + "state TEXT NOT NULL, "
                        + "sub_id_usado INTEGER NULL, "
                        + "carrier_result_code INTEGER NULL, "
                        + "error_codigo TEXT NULL, "
                        + "error_detalle TEXT NULL, "
                        + "lease_token TEXT NULL, "
                        + "created_at_ms INTEGER NOT NULL, "
                        + "updated_at_ms INTEGER NOT NULL"
                        + ")"
        );
        db.execSQL(
                "CREATE INDEX IF NOT EXISTS idx_gw_dispatch_state_updated "
                        + "ON " + TABLE_DISPATCH_LOG + " (state, updated_at_ms)"
        );
    }

    private void createCallbackAndOutboxTables(SQLiteDatabase db) {
        db.execSQL(
                "CREATE TABLE IF NOT EXISTS " + TABLE_PENDING_CALLBACKS + " ("
                        + "id INTEGER PRIMARY KEY AUTOINCREMENT, "
                        + "correlation_id TEXT NOT NULL, "
                        + "mensaje_uuid TEXT NOT NULL, "
                        + "part_index INTEGER NOT NULL, "
                        + "total_parts INTEGER NOT NULL, "
                        + "lease_token TEXT NULL, "
                        + "sub_id_usado INTEGER NULL, "
                        + "state TEXT NOT NULL, "
                        + "sent_result_code INTEGER NULL, "
                        + "delivered_result_code INTEGER NULL, "
                        + "created_at_ms INTEGER NOT NULL, "
                        + "updated_at_ms INTEGER NOT NULL, "
                        + "UNIQUE(correlation_id, part_index)"
                        + ")"
        );
        db.execSQL(
                "CREATE INDEX IF NOT EXISTS idx_gw_callbacks_message "
                        + "ON " + TABLE_PENDING_CALLBACKS + " (mensaje_uuid, part_index)"
        );
        db.execSQL(
                "CREATE TABLE IF NOT EXISTS " + TABLE_REPORT_OUTBOX + " ("
                        + "id INTEGER PRIMARY KEY AUTOINCREMENT, "
                        + "mensaje_uuid TEXT NOT NULL, "
                        + "event_key TEXT NOT NULL UNIQUE, "
                        + "estado_resultado TEXT NOT NULL, "
                        + "lease_token TEXT NULL, "
                        + "payload_json TEXT NOT NULL, "
                        + "state TEXT NOT NULL, "
                        + "attempts INTEGER NOT NULL DEFAULT 0, "
                        + "next_retry_at_ms INTEGER NOT NULL, "
                        + "last_error TEXT NULL, "
                        + "created_at_ms INTEGER NOT NULL, "
                        + "updated_at_ms INTEGER NOT NULL"
                        + ")"
        );
        db.execSQL(
                "CREATE INDEX IF NOT EXISTS idx_gw_outbox_state_retry "
                        + "ON " + TABLE_REPORT_OUTBOX + " (state, next_retry_at_ms)"
        );
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        createDispatchTable(db);
        createCallbackAndOutboxTables(db);
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        if (oldVersion < 2) {
            db.execSQL("ALTER TABLE " + TABLE_DISPATCH_LOG + " ADD COLUMN lease_token TEXT NULL");
            createCallbackAndOutboxTables(db);
        }
    }

    @Override
    public boolean markPreparingSend(String mensajeUuid, int claimedSimEpoch, int subIdUsado, long nowMs) {
        return markPreparingSend(mensajeUuid, claimedSimEpoch, subIdUsado, null, nowMs);
    }

    @Override
    public boolean markPreparingSend(String mensajeUuid, int claimedSimEpoch, int subIdUsado, String leaseToken, long nowMs) {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransactionNonExclusive();
        try {
            try (Cursor c = db.query(
                    TABLE_DISPATCH_LOG,
                    new String[]{"id"},
                    "mensaje_uuid = ?",
                    new String[]{mensajeUuid},
                    null, null, null, "1"
            )) {
                if (c.moveToFirst()) {
                    return false;
                }
            }
            ContentValues cv = new ContentValues();
            cv.put("mensaje_uuid", mensajeUuid);
            cv.put("claimed_sim_epoch", claimedSimEpoch);
            cv.put("state", "PREPARING_SEND");
            cv.put("sub_id_usado", subIdUsado);
            if (leaseToken != null) cv.put("lease_token", leaseToken);
            cv.put("created_at_ms", nowMs);
            cv.put("updated_at_ms", nowMs);
            long inserted = db.insertOrThrow(TABLE_DISPATCH_LOG, null, cv);
            db.setTransactionSuccessful();
            return inserted > 0;
        } finally {
            db.endTransaction();
        }
    }

    @Override
    public int updateState(String mensajeUuid, String newState, Integer carrierResultCode, String errorCodigo, String errorDetalle, long nowMs) {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransactionNonExclusive();
        try {
            ContentValues cv = new ContentValues();
            cv.put("state", newState);
            if (carrierResultCode != null) cv.put("carrier_result_code", carrierResultCode);
            if (errorCodigo != null) cv.put("error_codigo", errorCodigo);
            if (errorDetalle != null) cv.put("error_detalle", errorDetalle);
            cv.put("updated_at_ms", nowMs);
            int rows = db.update(TABLE_DISPATCH_LOG, cv, "mensaje_uuid = ?", new String[]{mensajeUuid});
            db.setTransactionSuccessful();
            return rows;
        } finally {
            db.endTransaction();
        }
    }

    public int updateStateIfInStates(String mensajeUuid, String newState, Integer carrierResultCode,
                                     String errorCodigo, String errorDetalle, long nowMs, String... allowedStates) {
        if (allowedStates == null || allowedStates.length == 0) return 0;
        GatewayConcurrencyHooks.beforeStateCas();
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransactionNonExclusive();
        try {
            ContentValues cv = new ContentValues();
            cv.put("state", newState);
            if (carrierResultCode != null) cv.put("carrier_result_code", carrierResultCode);
            if (errorCodigo != null) cv.put("error_codigo", errorCodigo);
            if (errorDetalle != null) cv.put("error_detalle", errorDetalle);
            cv.put("updated_at_ms", nowMs);
            StringBuilder placeholders = new StringBuilder();
            List<String> args = new ArrayList<>();
            args.add(mensajeUuid);
            for (int i = 0; i < allowedStates.length; i++) {
                if (i > 0) placeholders.append(", ");
                placeholders.append("?");
                args.add(allowedStates[i]);
            }
            String where = "mensaje_uuid = ? AND state IN (" + placeholders + ")";
            int rows = db.update(TABLE_DISPATCH_LOG, cv, where, args.toArray(new String[0]));
            db.setTransactionSuccessful();
            return rows;
        } finally {
            db.endTransaction();
        }
    }

    public DispatchRecord findDispatchRecord(String mensajeUuid) {
        SQLiteDatabase db = getReadableDatabase();
        String sql = "SELECT id, mensaje_uuid, claimed_sim_epoch, state, sub_id_usado, carrier_result_code, error_codigo, error_detalle, lease_token, created_at_ms, updated_at_ms "
                + "FROM " + TABLE_DISPATCH_LOG + " WHERE mensaje_uuid = ? LIMIT 1";
        try (Cursor c = db.rawQuery(sql, new String[]{mensajeUuid})) {
            if (!c.moveToFirst()) return null;
            return mapDispatch(c);
        }
    }

    private DispatchRecord mapDispatch(Cursor c) {
        DispatchRecord r = new DispatchRecord();
        r.id = c.getLong(0);
        r.mensajeUuid = c.getString(1);
        r.claimedSimEpoch = c.getInt(2);
        r.state = c.getString(3);
        r.subIdUsado = c.isNull(4) ? -1 : c.getInt(4);
        r.carrierResultCode = c.isNull(5) ? 0 : c.getInt(5);
        r.errorCodigo = c.getString(6);
        r.errorDetalle = c.getString(7);
        r.leaseToken = c.getString(8);
        r.createdAtMs = c.getLong(9);
        r.updatedAtMs = c.getLong(10);
        return r;
    }

    @Override
    public List<DispatchRecord> findStaleInFlight(long preparingCutoffMs, long sentInvokedCutoffMs) {
        SQLiteDatabase db = getReadableDatabase();
        List<DispatchRecord> out = new ArrayList<>();
        String sql = "SELECT id, mensaje_uuid, claimed_sim_epoch, state, sub_id_usado, carrier_result_code, error_codigo, error_detalle, lease_token, created_at_ms, updated_at_ms "
                + "FROM " + TABLE_DISPATCH_LOG
                + " WHERE (state = 'PREPARING_SEND' AND updated_at_ms <= ?) "
                + "    OR (state = 'SENT_INVOKED' AND updated_at_ms <= ?) "
                + "ORDER BY id ASC";
        try (Cursor c = db.rawQuery(sql, new String[]{String.valueOf(preparingCutoffMs), String.valueOf(sentInvokedCutoffMs)})) {
            while (c.moveToNext()) {
                out.add(mapDispatch(c));
            }
        }
        return out;
    }

    @Override
    public List<DispatchRecord> findDispatchesByStates(String... states) {
        List<DispatchRecord> out = new ArrayList<>();
        if (states == null || states.length == 0) return out;
        SQLiteDatabase db = getReadableDatabase();
        StringBuilder placeholders = new StringBuilder();
        List<String> args = new ArrayList<>();
        for (int i = 0; i < states.length; i++) {
            if (i > 0) placeholders.append(", ");
            placeholders.append("?");
            args.add(states[i]);
        }
        String sql = "SELECT id, mensaje_uuid, claimed_sim_epoch, state, sub_id_usado, carrier_result_code, error_codigo, error_detalle, lease_token, created_at_ms, updated_at_ms "
                + "FROM " + TABLE_DISPATCH_LOG
                + " WHERE state IN (" + placeholders + ") ORDER BY id ASC LIMIT 100";
        try (Cursor c = db.rawQuery(sql, args.toArray(new String[0]))) {
            while (c.moveToNext()) {
                out.add(mapDispatch(c));
            }
        }
        return out;
    }

    public DispatchRecord findLatestDispatchRecord() {
        SQLiteDatabase db = getReadableDatabase();
        String sql = "SELECT id, mensaje_uuid, claimed_sim_epoch, state, sub_id_usado, carrier_result_code, error_codigo, error_detalle, lease_token, created_at_ms, updated_at_ms "
                + "FROM " + TABLE_DISPATCH_LOG + " ORDER BY id DESC LIMIT 1";
        try (Cursor c = db.rawQuery(sql, null)) {
            if (!c.moveToFirst()) return null;
            return mapDispatch(c);
        }
    }

    public DispatchRecord findDispatchByUuid(String mensajeUuid) {
        if (mensajeUuid == null || mensajeUuid.isEmpty()) return null;
        SQLiteDatabase db = getReadableDatabase();
        String sql = "SELECT id, mensaje_uuid, claimed_sim_epoch, state, sub_id_usado, carrier_result_code, error_codigo, error_detalle, lease_token, created_at_ms, updated_at_ms "
                + "FROM " + TABLE_DISPATCH_LOG + " WHERE mensaje_uuid = ? LIMIT 1";
        try (Cursor c = db.rawQuery(sql, new String[]{mensajeUuid})) {
            if (!c.moveToFirst()) return null;
            return mapDispatch(c);
        }
    }

    @Override
    public boolean createCorrelation(String correlationId, String mensajeUuid, int partIndex, int totalParts,
                                     String leaseToken, int subIdUsado, long nowMs) {
        if (correlationId == null || correlationId.isEmpty() || mensajeUuid == null || mensajeUuid.isEmpty()) {
            return false;
        }
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransactionNonExclusive();
        try {
            ContentValues cv = new ContentValues();
            cv.put("correlation_id", correlationId);
            cv.put("mensaje_uuid", mensajeUuid);
            cv.put("part_index", partIndex);
            cv.put("total_parts", totalParts);
            if (leaseToken != null) cv.put("lease_token", leaseToken);
            cv.put("sub_id_usado", subIdUsado);
            cv.put("state", "PENDING_SENT");
            cv.put("created_at_ms", nowMs);
            cv.put("updated_at_ms", nowMs);
            db.insertOrThrow(TABLE_PENDING_CALLBACKS, null, cv);
            db.setTransactionSuccessful();
            return true;
        } catch (RuntimeException e) {
            CallbackRecord existing = getCallback(correlationId, partIndex);
            return existing != null && mensajeUuid.equals(existing.mensajeUuid);
        } finally {
            db.endTransaction();
        }
    }

    private CallbackRecord mapCallback(Cursor c) {
        CallbackRecord r = new CallbackRecord();
        r.id = c.getLong(0);
        r.correlationId = c.getString(1);
        r.mensajeUuid = c.getString(2);
        r.partIndex = c.getInt(3);
        r.totalParts = c.getInt(4);
        r.leaseToken = c.getString(5);
        r.subIdUsado = c.isNull(6) ? -1 : c.getInt(6);
        r.state = c.getString(7);
        r.sentResultCode = c.isNull(8) ? null : c.getInt(8);
        r.deliveredResultCode = c.isNull(9) ? null : c.getInt(9);
        r.createdAtMs = c.getLong(10);
        r.updatedAtMs = c.getLong(11);
        return r;
    }

    private static final String CALLBACK_COLUMNS =
            "id, correlation_id, mensaje_uuid, part_index, total_parts, lease_token, sub_id_usado, state, sent_result_code, delivered_result_code, created_at_ms, updated_at_ms";

    public CallbackRecord getCallback(String correlationId, int partIndex) {
        SQLiteDatabase db = getReadableDatabase();
        String sql = "SELECT " + CALLBACK_COLUMNS + " FROM " + TABLE_PENDING_CALLBACKS
                + " WHERE correlation_id = ? AND part_index = ? LIMIT 1";
        try (Cursor c = db.rawQuery(sql, new String[]{correlationId, String.valueOf(partIndex)})) {
            if (!c.moveToFirst()) return null;
            return mapCallback(c);
        }
    }

    public List<CallbackRecord> findCallbacksForMessage(String mensajeUuid) {
        SQLiteDatabase db = getReadableDatabase();
        List<CallbackRecord> out = new ArrayList<>();
        String sql = "SELECT " + CALLBACK_COLUMNS + " FROM " + TABLE_PENDING_CALLBACKS
                + " WHERE mensaje_uuid = ? ORDER BY part_index ASC";
        try (Cursor c = db.rawQuery(sql, new String[]{mensajeUuid})) {
            while (c.moveToNext()) {
                out.add(mapCallback(c));
            }
        }
        return out;
    }

    public CallbackRecord recordCallback(String correlationId, int partIndex, String kind, int resultCode, long nowMs) {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransactionNonExclusive();
        try {
            CallbackRecord current;
            String sql = "SELECT " + CALLBACK_COLUMNS + " FROM " + TABLE_PENDING_CALLBACKS
                    + " WHERE correlation_id = ? AND part_index = ? LIMIT 1";
            try (Cursor c = db.rawQuery(sql, new String[]{correlationId, String.valueOf(partIndex)})) {
                if (!c.moveToFirst()) {
                    return null;
                }
                current = mapCallback(c);
            }
            boolean ok = resultCode == Activity.RESULT_OK;
            ContentValues cv = new ContentValues();
            String newState = null;
            if ("SENT".equals(kind)) {
                if ("PENDING_SENT".equals(current.state)) {
                    newState = ok ? "SENT_OK" : "SENT_FAILED";
                    cv.put("sent_result_code", resultCode);
                }
            } else if ("DELIVERED".equals(kind)) {
                if ("SENT_OK".equals(current.state)) {
                    newState = ok ? "DELIVERED_OK" : "DELIVERED_FAILED";
                    cv.put("delivered_result_code", resultCode);
                }
            }
            if (newState != null) {
                cv.put("state", newState);
                cv.put("updated_at_ms", nowMs);
                db.update(TABLE_PENDING_CALLBACKS, cv, "id = ? AND state = ?",
                        new String[]{String.valueOf(current.id), current.state});
            }
            db.setTransactionSuccessful();
            return getCallback(correlationId, partIndex);
        } finally {
            db.endTransaction();
        }
    }

    @Override
    public boolean enqueueReport(String mensajeUuid, String leaseToken, JSONObject payload, String estadoResultado,
                                 long nowMs, long nextRetryAtMs) {
        if (mensajeUuid == null || mensajeUuid.isEmpty() || payload == null) return false;
        String eventKey = mensajeUuid + ":" + estadoResultado;
        try (Cursor c = getReadableDatabase().query(TABLE_REPORT_OUTBOX, new String[]{"id"}, "event_key = ?",
                new String[]{eventKey}, null, null, null, "1")) {
            if (c.moveToFirst()) {
                return true;
            }
        }
        GatewayConcurrencyHooks.beforeEnqueueInsert();
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransactionNonExclusive();
        try {
            try (Cursor c = db.query(TABLE_REPORT_OUTBOX, new String[]{"id"}, "event_key = ?",
                    new String[]{eventKey}, null, null, null, "1")) {
                if (c.moveToFirst()) {
                    db.setTransactionSuccessful();
                    return true;
                }
            }
            ContentValues cv = new ContentValues();
            cv.put("mensaje_uuid", mensajeUuid);
            cv.put("event_key", eventKey);
            cv.put("estado_resultado", estadoResultado);
            if (leaseToken != null) cv.put("lease_token", leaseToken);
            cv.put("payload_json", payload.toString());
            cv.put("state", "PENDING");
            cv.put("attempts", 0);
            cv.put("next_retry_at_ms", nextRetryAtMs);
            cv.put("created_at_ms", nowMs);
            cv.put("updated_at_ms", nowMs);
            long inserted = db.insertOrThrow(TABLE_REPORT_OUTBOX, null, cv);
            db.setTransactionSuccessful();
            return inserted > 0;
        } finally {
            db.endTransaction();
        }
    }

    @Override
    public boolean hasOutboxEvent(String eventKey) {
        if (eventKey == null || eventKey.isEmpty()) return false;
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor c = db.query(TABLE_REPORT_OUTBOX, new String[]{"id"}, "event_key = ?",
                new String[]{eventKey}, null, null, null, "1")) {
            return c.moveToFirst();
        }
    }

    @Override
    public List<OutboxRecord> findOutboxRecordsForMessage(String mensajeUuid) {
        List<OutboxRecord> out = new ArrayList<>();
        if (mensajeUuid == null || mensajeUuid.isEmpty()) return out;
        SQLiteDatabase db = getReadableDatabase();
        String sql = "SELECT id, mensaje_uuid, event_key, estado_resultado, lease_token, payload_json, state, attempts, next_retry_at_ms, last_error, created_at_ms, updated_at_ms "
                + "FROM " + TABLE_REPORT_OUTBOX
                + " WHERE mensaje_uuid = ? ORDER BY id ASC";
        try (Cursor c = db.rawQuery(sql, new String[]{mensajeUuid})) {
            while (c.moveToNext()) {
                out.add(mapOutbox(c));
            }
        }
        return out;
    }

    public OutboxRecord findOutboxRecordByEventKey(String eventKey) {
        if (eventKey == null || eventKey.isEmpty()) return null;
        SQLiteDatabase db = getReadableDatabase();
        String sql = "SELECT id, mensaje_uuid, event_key, estado_resultado, lease_token, payload_json, state, attempts, next_retry_at_ms, last_error, created_at_ms, updated_at_ms "
                + "FROM " + TABLE_REPORT_OUTBOX
                + " WHERE event_key = ? ORDER BY id ASC LIMIT 1";
        try (Cursor c = db.rawQuery(sql, new String[]{eventKey})) {
            if (!c.moveToFirst()) return null;
            return mapOutbox(c);
        }
    }

    private OutboxRecord mapOutbox(Cursor c) {
        OutboxRecord r = new OutboxRecord();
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
        return r;
    }

    @Override
    public List<OutboxRecord> findDueReports(long nowMs, int limit) {
        SQLiteDatabase db = getReadableDatabase();
        List<OutboxRecord> out = new ArrayList<>();
        int safeLimit = Math.max(1, Math.min(limit, 100));
        // F10.6A (R-105-1): seleccion consciente de la dependencia. Un
        // ENTREGA_FALLIDA/ENTREGADO cuyo hermano ENVIADO sigue PENDING (due o
        // en backoff) NO se selecciona: no puede monopolizar el lote LIMIT ni
        // bloquear a su habilitador. Si el ENVIADO esta SENT, el dependiente
        // es elegible; si esta DEAD, tambien (para que el motor lo escale con
        // ORDER_DEPENDENT, OBS-2); si no hay hermano ENVIADO, es elegible.
        // La espera sigue sin consumir intentos (el evento ni se toca).
        // El ORDER BY por rango de evento (mismo criterio que
        // SequentialDispatchEngine.outboxEventRank) preserva el orden total
        // por mensaje ENTRE lotes: sin el, un ENTREGADO con id menor podia
        // salir en un lote anterior que el ENTREGA_FALLIDA de su mensaje.
        String sql = "SELECT e.id, e.mensaje_uuid, e.event_key, e.estado_resultado, e.lease_token, e.payload_json, e.state, e.attempts, e.next_retry_at_ms, e.last_error, e.created_at_ms, e.updated_at_ms "
                + "FROM " + TABLE_REPORT_OUTBOX + " e "
                + "WHERE e.state = 'PENDING' AND e.next_retry_at_ms <= ? "
                + "AND NOT (e.estado_resultado IN ('ENTREGA_FALLIDA', 'ENTREGADO') "
                + "AND EXISTS (SELECT 1 FROM " + TABLE_REPORT_OUTBOX + " s "
                + "WHERE s.mensaje_uuid = e.mensaje_uuid AND s.estado_resultado = 'ENVIADO' AND s.state = 'PENDING')) "
                + "ORDER BY CASE e.estado_resultado WHEN 'ENVIADO' THEN 0 WHEN 'ENTREGA_FALLIDA' THEN 2 WHEN 'ENTREGADO' THEN 3 ELSE 1 END, e.id ASC LIMIT " + safeLimit;
        try (Cursor c = db.rawQuery(sql, new String[]{String.valueOf(nowMs)})) {
            while (c.moveToNext()) {
                out.add(mapOutbox(c));
            }
        }
        return out;
    }

    @Override
    public boolean markReportSent(long id, long nowMs) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("state", "SENT");
        cv.put("updated_at_ms", nowMs);
        return db.update(TABLE_REPORT_OUTBOX, cv, "id = ? AND state = 'PENDING'",
                new String[]{String.valueOf(id)}) > 0;
    }

    @Override
    public boolean markReportRetry(long id, int attempts, long nextRetryAtMs, String lastError, long nowMs) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("attempts", attempts);
        cv.put("next_retry_at_ms", nextRetryAtMs);
        if (lastError != null) cv.put("last_error", lastError);
        cv.put("updated_at_ms", nowMs);
        return db.update(TABLE_REPORT_OUTBOX, cv, "id = ? AND state = 'PENDING'",
                new String[]{String.valueOf(id)}) > 0;
    }

    @Override
    public boolean markReportDead(long id, String lastError, long nowMs) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("state", "DEAD");
        if (lastError != null) cv.put("last_error", lastError);
        cv.put("updated_at_ms", nowMs);
        return db.update(TABLE_REPORT_OUTBOX, cv, "id = ? AND state = 'PENDING'",
                new String[]{String.valueOf(id)}) > 0;
    }

    // F10.1/H-04: versión con intentos persistidos. El diagnóstico DEAD debe
    // conservar cuántos intentos ocurrieron y qué clase de error lo causó
    // (la clase viaja prefijada en last_error, p. ej. "TERMINAL:CODIGO").
    @Override
    public boolean markReportDead(long id, int attempts, String lastError, long nowMs) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("state", "DEAD");
        cv.put("attempts", attempts);
        if (lastError != null) cv.put("last_error", lastError);
        cv.put("updated_at_ms", nowMs);
        return db.update(TABLE_REPORT_OUTBOX, cv, "id = ? AND state = 'PENDING'",
                new String[]{String.valueOf(id)}) > 0;
    }

    @Override
    public List<OutboxRecord> findDeadReports(int limit) {
        SQLiteDatabase db = getReadableDatabase();
        List<OutboxRecord> out = new ArrayList<>();
        int safeLimit = Math.max(1, Math.min(limit, 100));
        String sql = "SELECT id, mensaje_uuid, event_key, estado_resultado, lease_token, payload_json, state, attempts, next_retry_at_ms, last_error, created_at_ms, updated_at_ms "
                + "FROM " + TABLE_REPORT_OUTBOX
                + " WHERE state = 'DEAD' ORDER BY id ASC LIMIT " + safeLimit;
        try (Cursor c = db.rawQuery(sql, null)) {
            while (c.moveToNext()) {
                out.add(mapOutbox(c));
            }
        }
        return out;
    }

    // F10.1/H-04: recuperación EXPLÍCITA e idempotente de un evento DEAD.
    // Solo transitiva el estado del reporte (DEAD -> PENDING, attempts=0,
    // next_retry inmediato) conservando la traza del error previo en
    // last_error. Nunca toca el registro de despacho: el flush posterior
    // únicamente vuelve a REPORTAR el resultado al backend; es
    // estructuralmente imposible que esto reenvíe el SMS. La segunda
    // invocación es no-op (el registro ya no está DEAD).
    @Override
    public boolean recoverDeadReport(long id, long nowMs) {
        OutboxRecord current = null;
        try (Cursor c = getReadableDatabase().query(TABLE_REPORT_OUTBOX,
                new String[]{"id", "last_error"}, "id = ? AND state = 'DEAD'",
                new String[]{String.valueOf(id)}, null, null, null, "1")) {
            if (c.moveToFirst()) current = mapDeadBrief(c);
        }
        if (current == null) return false;
        String recoveredError = "RECOVERED_FROM_DEAD:" + (current.lastError != null ? current.lastError : "");
        if (recoveredError.length() > 240) recoveredError = recoveredError.substring(0, 240);
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("state", "PENDING");
        cv.put("attempts", 0);
        cv.put("next_retry_at_ms", nowMs);
        cv.put("last_error", recoveredError);
        cv.put("updated_at_ms", nowMs);
        return db.update(TABLE_REPORT_OUTBOX, cv, "id = ? AND state = 'DEAD'",
                new String[]{String.valueOf(id)}) > 0;
    }

    private OutboxRecord mapDeadBrief(Cursor c) {
        OutboxRecord r = new OutboxRecord();
        r.id = c.getLong(0);
        r.lastError = c.getString(1);
        return r;
    }
}
