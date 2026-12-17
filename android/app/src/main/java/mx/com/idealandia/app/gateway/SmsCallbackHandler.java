package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.database.sqlite.SQLiteException;

import org.json.JSONObject;

import java.util.List;

/**
 * Procesa callbacks SENT/DELIVERED de Android SMS ya persistidos como correlaciones
 * locales. Nunca invoca SmsManager ni reenvía mensajes: solo transiciona el estado
 * local con CAS, agrega partes multipart y encola el reporte correspondiente en la
 * bandeja de salida para su confirmación HTTP posterior por el motor.
 */
public final class SmsCallbackHandler {

    public enum AggregateOutcome {
        WAITING,
        SENT_OK_ALL,
        SENT_FAILED_ANY,
        DELIVERED_OK_ALL,
        DELIVERED_FAILED_ANY
    }

    public static class HandlerResult {
        public final boolean handled;
        public final String code;
        public final String mensajeUuid;
        public final String dispatchState;
        public final String kind;
        public final Integer partIndex;
        public final int resultCode;
        public final boolean correlationPresent;
        public final boolean correlationRecovered;
        public final boolean callbackPersisted;
        public final boolean reportEnqueued;
        public final String errorKind;

        public HandlerResult(boolean handled, String code, String mensajeUuid, String dispatchState) {
            this(handled, code, mensajeUuid, dispatchState, null, null, 0,
                    false, false, false, false, "NONE");
        }

        public HandlerResult(boolean handled, String code, String mensajeUuid, String dispatchState,
                             String kind, Integer partIndex, int resultCode,
                             boolean correlationPresent, boolean correlationRecovered,
                             boolean callbackPersisted, boolean reportEnqueued, String errorKind) {
            this.handled = handled;
            this.code = code;
            this.mensajeUuid = mensajeUuid;
            this.dispatchState = dispatchState;
            this.kind = kind;
            this.partIndex = partIndex;
            this.resultCode = resultCode;
            this.correlationPresent = correlationPresent;
            this.correlationRecovered = correlationRecovered;
            this.callbackPersisted = callbackPersisted;
            this.reportEnqueued = reportEnqueued;
            this.errorKind = errorKind != null ? errorKind : "NONE";
        }
    }

    private SmsCallbackHandler() {
    }

    static String classifyError(Throwable t) {
        if (t instanceof SQLiteException) return "SQLITE_ERROR";
        if (t instanceof SecurityException) return "PERMISSION_ERROR";
        return "UNEXPECTED_ERROR";
    }

    private static HandlerResult diag(boolean handled, String code, String uuid, String state,
                                      String kind, Integer partIndex, int resultCode,
                                      boolean callbackPersisted, boolean reportEnqueued, String errorKind) {
        return new HandlerResult(handled, code, uuid, state, kind, partIndex, resultCode,
                true, true, callbackPersisted, reportEnqueued, errorKind);
    }

    public static AggregateOutcome evaluateAggregate(List<GatewayLocalDb.CallbackRecord> parts) {
        if (parts == null || parts.isEmpty()) return AggregateOutcome.WAITING;
        boolean allSentOk = true;
        boolean allDeliveredOk = true;
        for (GatewayLocalDb.CallbackRecord p : parts) {
            if (p == null || p.state == null) return AggregateOutcome.WAITING;
            if ("SENT_FAILED".equals(p.state)) return AggregateOutcome.SENT_FAILED_ANY;
            if (!"SENT_OK".equals(p.state) && !"DELIVERED_OK".equals(p.state) && !"DELIVERED_FAILED".equals(p.state)) {
                allSentOk = false;
            }
            if (!"DELIVERED_OK".equals(p.state)) {
                allDeliveredOk = false;
            }
        }
        boolean anyDeliveredFailed = false;
        for (GatewayLocalDb.CallbackRecord p : parts) {
            if ("DELIVERED_FAILED".equals(p.state)) anyDeliveredFailed = true;
        }
        if (allDeliveredOk) return AggregateOutcome.DELIVERED_OK_ALL;
        if (anyDeliveredFailed && allSentOk) return AggregateOutcome.DELIVERED_FAILED_ANY;
        if (allSentOk) return AggregateOutcome.SENT_OK_ALL;
        return AggregateOutcome.WAITING;
    }

    public static HandlerResult handle(Context context, String kind, String correlationId,
                                       Integer partIndex, int resultCode, long nowMs) {
        boolean correlationPresent = correlationId != null && !correlationId.isEmpty();
        if (context == null || !correlationPresent || partIndex == null || kind == null) {
            return new HandlerResult(false, "UNKNOWN_CORRELATION", null, null,
                    kind, partIndex, resultCode, correlationPresent, false, false, false,
                    "UNKNOWN_CORRELATION");
        }
        GatewayLocalDb ownedDb = new GatewayLocalDb(context.getApplicationContext());
        try {
            return handle(context, kind, correlationId, partIndex, resultCode, nowMs, ownedDb);
        } finally {
            try {
                ownedDb.close();
            } catch (Exception ignored) {
                // El cierre nunca debe ocultar el resultado del callback.
            }
        }
    }

    static HandlerResult handle(Context context, String kind, String correlationId,
                                Integer partIndex, int resultCode, long nowMs, GatewayLocalDb db) {
        boolean correlationPresent = correlationId != null && !correlationId.isEmpty();
        if (context == null || db == null || !correlationPresent || partIndex == null || kind == null) {
            return new HandlerResult(false, "UNKNOWN_CORRELATION", null, null,
                    kind, partIndex, resultCode, correlationPresent, false, false, false,
                    "UNKNOWN_CORRELATION");
        }
        GatewayLocalDb.CallbackRecord part;
        try {
            part = db.recordCallback(correlationId, partIndex, kind, resultCode, nowMs);
        } catch (Exception e) {
            return new HandlerResult(false, "CALLBACK_HANDLER_ERROR", null, null,
                    kind, partIndex, resultCode, true, false, false, false, classifyError(e));
        }
        if (part == null) {
            return new HandlerResult(false, "UNKNOWN_CORRELATION", null, null,
                    kind, partIndex, resultCode, true, false, false, false, "UNKNOWN_CORRELATION");
        }
        GatewayConcurrencyHooks.afterRecordCallback();
        String uuid = part.mensajeUuid;
        try {
            GatewayLocalDb.DispatchRecord dispatch = db.findDispatchRecord(uuid);
            String lease = part.leaseToken != null && !part.leaseToken.isEmpty()
                    ? part.leaseToken
                    : (dispatch != null ? dispatch.leaseToken : null);
            int subId = part.subIdUsado > 0 ? part.subIdUsado : (dispatch != null ? dispatch.subIdUsado : -1);
            AggregateOutcome aggregate = evaluateAggregate(db.findCallbacksForMessage(uuid));

            switch (aggregate) {
                case SENT_FAILED_ANY: {
                    int updated = db.updateStateIfInStates(uuid, "UNCERTAIN_DISPATCH", resultCode,
                            "SENT_CALLBACK_FAILED",
                            "Callback SENT fallido en al menos una parte; prohibido reenviar partes restantes.",
                            nowMs, "SENT_INVOKED", "PREPARING_SEND");
                    if (updated > 0) {
                        boolean enqueued = enqueue(db, uuid, lease, "UNCERTAIN_DISPATCH", subId, resultCode,
                                "SENT_CALLBACK_FAILED", "Callback SENT fallido; despacho incierto sin reintento automático.",
                                false, nowMs);
                        return diag(true, "SENT_FAILED", uuid, "UNCERTAIN_DISPATCH",
                                kind, partIndex, resultCode, true, enqueued, "NONE");
                    }
                    return diag(true, "ALREADY_RESOLVED", uuid, currentState(db, uuid),
                            kind, partIndex, resultCode, true, false, "ALREADY_RESOLVED");
                }
                case SENT_OK_ALL: {
                    int updated = db.updateStateIfInStates(uuid, "SENT_OK", resultCode, null, null,
                            nowMs, "SENT_INVOKED", "PREPARING_SEND");
                    if (updated > 0) {
                        boolean enqueued = enqueue(db, uuid, lease, "ENVIADO", subId, resultCode, null, null, false, nowMs);
                        return diag(true, "SENT_OK", uuid, "SENT_OK",
                                kind, partIndex, resultCode, true, enqueued, "NONE");
                    }
                    String state = currentState(db, uuid);
                    if ("SENT_OK".equals(state) || "DELIVERED_OK".equals(state) || "DELIVERY_FAILED".equals(state)) {
                        boolean enqueued = enqueue(db, uuid, lease, "ENVIADO", subId, resultCode, null, null, false, nowMs);
                        return diag(true, "SENT_OK_DUPLICATE", uuid, state,
                                kind, partIndex, resultCode, true, enqueued, "DUPLICATE");
                    }
                    return diag(true, "ALREADY_RESOLVED", uuid, state,
                            kind, partIndex, resultCode, true, false, "ALREADY_RESOLVED");
                }
                case DELIVERED_OK_ALL: {
                    int updated = db.updateStateIfInStates(uuid, "DELIVERED_OK", resultCode, null, null,
                            nowMs, "SENT_OK");
                    if (updated > 0) {
                        boolean enqueued = enqueue(db, uuid, lease, "ENTREGADO", subId, resultCode, null, null, false, nowMs);
                        return diag(true, "DELIVERED_OK", uuid, "DELIVERED_OK",
                                kind, partIndex, resultCode, true, enqueued, "NONE");
                    }
                    String state = currentState(db, uuid);
                    if ("DELIVERED_OK".equals(state)) {
                        boolean enqueued = enqueue(db, uuid, lease, "ENTREGADO", subId, resultCode, null, null, false, nowMs);
                        return diag(true, "DELIVERED_OK_DUPLICATE", uuid, state,
                                kind, partIndex, resultCode, true, enqueued, "DUPLICATE");
                    }
                    return diag(true, "ALREADY_RESOLVED", uuid, state,
                            kind, partIndex, resultCode, true, false, "ALREADY_RESOLVED");
                }
                case DELIVERED_FAILED_ANY: {
                    int updated = db.updateStateIfInStates(uuid, "DELIVERY_FAILED", resultCode,
                            "DELIVERED_CALLBACK_FAILED", "Callback DELIVERED fallido; el mensaje consta como enviado, no entregado.",
                            nowMs, "SENT_OK");
                    if (updated > 0) {
                        // F10.4/C1: el fallo de entrega SI se reporta al backend como
                        // ENTREGA_FALLIDA (diagnostico, no nuevo estado de cola):
                        // evento Outbox idempotente uuid:ENTREGA_FALLIDA, recuperable
                        // por reconcileOutbox tras reinicio. Nunca reenvia el SMS.
                        boolean enqueued = enqueue(db, uuid, lease, "ENTREGA_FALLIDA", subId, resultCode,
                                "DELIVERED_CALLBACK_FAILED", "Callback DELIVERED fallido; SMS enviado, no entregado.",
                                false, nowMs);
                        return diag(true, "DELIVERED_FAILED", uuid, "DELIVERY_FAILED",
                                kind, partIndex, resultCode, true, enqueued, "NONE");
                    }
                    String state = currentState(db, uuid);
                    if ("DELIVERY_FAILED".equals(state)) {
                        boolean enqueued = enqueue(db, uuid, lease, "ENTREGA_FALLIDA", subId, resultCode,
                                "DELIVERED_CALLBACK_FAILED", "Callback DELIVERED fallido; SMS enviado, no entregado.",
                                false, nowMs);
                        return diag(true, "DELIVERED_FAILED_DUPLICATE", uuid, state,
                                kind, partIndex, resultCode, true, enqueued, "DUPLICATE");
                    }
                    return diag(true, "ALREADY_RESOLVED", uuid, state,
                            kind, partIndex, resultCode, true, false, "ALREADY_RESOLVED");
                }
                default:
                    return diag(true, "WAITING_CALLBACKS", uuid, currentState(db, uuid),
                            kind, partIndex, resultCode, true, false, "NONE");
            }
        } catch (Exception e) {
            return diag(false, "CALLBACK_HANDLER_ERROR", uuid, currentStateOrNull(db, uuid),
                    kind, partIndex, resultCode, true, false, classifyError(e));
        }
    }

    private static String currentState(GatewayLocalDb db, String uuid) {
        GatewayLocalDb.DispatchRecord rec = db.findDispatchRecord(uuid);
        return rec != null ? rec.state : null;
    }

    private static String currentStateOrNull(GatewayLocalDb db, String uuid) {
        try {
            return currentState(db, uuid);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static boolean enqueue(GatewayLocalDb db, String uuid, String lease, String estado,
                                   int subId, int carrierResultCode, String errorCode, String errorDetalle,
                                   boolean preSendFailure, long nowMs) throws Exception {
        JSONObject payload = new JSONObject();
        if (lease != null && !lease.isEmpty()) payload.put("lease_token", lease);
        payload.put("estado", estado);
        if (errorCode != null) payload.put("error_codigo", errorCode);
        if (errorDetalle != null) payload.put("error_detalle", errorDetalle);
        payload.put("pre_send_failure", preSendFailure);
        payload.put("retryable", false);
        if (subId > 0) payload.put("sub_id_usado", subId);
        payload.put("carrier_result_code", carrierResultCode);
        return db.enqueueReport(uuid, lease, payload, estado, nowMs, nowMs);
    }
}
