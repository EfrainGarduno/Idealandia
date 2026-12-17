package mx.com.idealandia.app.gateway;

import android.database.sqlite.SQLiteException;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.locks.ReentrantLock;

/**
 * Motor de despacho secuencial Gateway SMS (Fase 3B.3).
 * Garantiza exclusión mutua local, máximo 1 mensaje EN_PROCESO, validación estricta CARD_ID
 * antes de cada despacho y política at-most-once con UNCERTAIN_DISPATCH.
 */
public class SequentialDispatchEngine {

    public interface DispatchStore {
        List<GatewayLocalDb.DispatchRecord> findStaleInFlight(long preparingCutoffMs, long sentInvokedCutoffMs);
        boolean markPreparingSend(String mensajeUuid, int claimedSimEpoch, int subIdUsado, long nowMs);
        int updateState(String mensajeUuid, String newState, Integer carrierResultCode, String errorCodigo, String errorDetalle, long nowMs);

        default boolean markPreparingSend(String mensajeUuid, int claimedSimEpoch, int subIdUsado, String leaseToken, long nowMs) {
            return markPreparingSend(mensajeUuid, claimedSimEpoch, subIdUsado, nowMs);
        }

        default boolean hasSendSmsPermission() {
            return false;
        }

        default List<GatewayLocalDb.DispatchRecord> findDispatchesByStates(String... states) {
            return new ArrayList<>();
        }
    }

    public interface OutboxStore {
        boolean enqueueReport(String mensajeUuid, String leaseToken, JSONObject payload, String estadoResultado, long nowMs, long nextRetryAtMs);
        List<GatewayLocalDb.OutboxRecord> findDueReports(long nowMs, int limit);
        boolean markReportSent(long id, long nowMs);
        boolean markReportRetry(long id, int attempts, long nextRetryAtMs, String lastError, long nowMs);
        boolean markReportDead(long id, String lastError, long nowMs);

        // F10.1/H-04: variante con intentos persistidos (diagnóstico DEAD).
        default boolean markReportDead(long id, int attempts, String lastError, long nowMs) {
            return markReportDead(id, lastError, nowMs);
        }

        // F10.1/H-04: recuperación explícita DEAD -> PENDING (default no-op).
        default boolean recoverDeadReport(long id, long nowMs) {
            return false;
        }

        // F10.1/H-04: listado de eventos DEAD observables.
        default List<GatewayLocalDb.OutboxRecord> findDeadReports(int limit) {
            return new ArrayList<>();
        }

        // F10.1/H-05: consulta de eventos del mismo mensaje (dependencia).
        default List<GatewayLocalDb.OutboxRecord> findOutboxRecordsForMessage(String mensajeUuid) {
            return new ArrayList<>();
        }

        default boolean hasOutboxEvent(String eventKey) {
            return false;
        }
    }

    public interface SimProvider {
        List<SimValidator.SimTelemetry> getActiveSims();
    }

    public interface SmsTransport {
        /**
         * Envía físicamente el SMS usando el subId verificado.
         * @throws PreSendException si falló síncronamente antes de entregar a radio.
         */
        void send(int subId, String destinationE164, String body) throws Exception;

        default void sendForMessage(int subId, String destinationE164, String body,
                                    SimValidator.AuthorizedSimProfile profile, String mensajeUuid, String leaseToken) throws Exception {
            send(subId, destinationE164, body);
        }
    }

    public static class PreSendException extends Exception {
        public final String errorCode;
        public final boolean retryable;

        public PreSendException(String errorCode, String message, boolean retryable) {
            super(message);
            this.errorCode = errorCode;
            this.retryable = retryable;
        }
    }

    public static class EngineOutcome {
        public final boolean ok;
        public final String code;
        public final String message;
        public final int processedCount;

        public EngineOutcome(boolean ok, String code, String message, int processedCount) {
            this.ok = ok;
            this.code = code;
            this.message = message;
            this.processedCount = processedCount;
        }
    }

    private static final ReentrantLock GLOBAL_DISPATCH_LOCK = new ReentrantLock();

    // F10.6A/E: serializa flushOutbox/reconcileOutbox dentro del proceso.
    // Dos flush concurrentes ya no pueden seleccionar ni reportar las mismas
    // filas; el orden de locks es siempre GLOBAL_DISPATCH_LOCK -> OUTBOX_LOCK
    // (flush/reconcile nunca toman GLOBAL), sin riesgo de deadlock.
    private static final Object OUTBOX_LOCK = new Object();

    private static final String TAG = "GWOutbox";

    /** Centinela de error de lectura en {@link #flushOutbox(long)}: nunca es un conteo de envios. */
    public static final int FLUSH_OUTBOX_READ_ERROR = -1;

    /** Centinela de error de lectura en {@link #reconcileOutbox(long)}: nunca es un conteo de encolados. */
    public static final int RECONCILE_OUTBOX_READ_ERROR = -1;

    private volatile String lastOutboxReadErrorCode = "";
    private volatile String lastOutboxReadErrorDetail = "";

    private final GatewayConfigStore configStore;
    private final GatewayApiClient apiClient;
    private final DispatchStore localDb;
    private final OutboxStore outboxStore;
    private final SimProvider simProvider;
    private final SmsTransport smsTransport;

    public SequentialDispatchEngine(
            GatewayConfigStore configStore,
            GatewayApiClient apiClient,
            DispatchStore localDb,
            SimProvider simProvider,
            SmsTransport smsTransport
    ) {
        this(configStore, apiClient, localDb,
                localDb instanceof OutboxStore ? (OutboxStore) localDb : null,
                simProvider, smsTransport);
    }

    public SequentialDispatchEngine(
            GatewayConfigStore configStore,
            GatewayApiClient apiClient,
            DispatchStore localDb,
            OutboxStore outboxStore,
            SimProvider simProvider,
            SmsTransport smsTransport
    ) {
        this.configStore = configStore;
        this.apiClient = apiClient;
        this.localDb = localDb;
        this.outboxStore = outboxStore;
        this.simProvider = simProvider;
        this.smsTransport = smsTransport;
    }

    public EngineOutcome runSequentialCycle(long nowMs) {
        if (!GLOBAL_DISPATCH_LOCK.tryLock()) {
            return new EngineOutcome(false, "LOCAL_DISPATCH_BUSY", "Ya existe un despacho secuencial en ejecución.", 0);
        }
        try {
            // 1. Recuperar registros huérfanos en PREPARING_SEND / SENT_INVOKED -> UNCERTAIN_DISPATCH sin reenviar
            recoverStaleInFlight(nowMs);

            // 1a. Reconstruir reportes Outbox faltantes de estados terminales locales (sin reenviar SMS)
            int reconciled = reconcileOutbox(nowMs);
            if (reconciled == RECONCILE_OUTBOX_READ_ERROR) {
                Log.w(TAG, "gw_outbox_cycle_abort phase=reconcileOutbox error=OUTBOX_READ_ERROR");
                return new EngineOutcome(false, "OUTBOX_READ_ERROR",
                        "No se pudo reconstruir/verificar el Outbox; ciclo abortado sin despacho.", 0);
            }

            // 1b. Reintentar reportes pendientes de la bandeja de salida (sin reenviar SMS)
            int flushed = flushOutbox(nowMs);
            if (flushed == FLUSH_OUTBOX_READ_ERROR) {
                String errCode = lastOutboxReadErrorCode != null && !lastOutboxReadErrorCode.isEmpty()
                        ? lastOutboxReadErrorCode : "OUTBOX_READ_ERROR";
                Log.w(TAG, "gw_outbox_cycle_abort phase=flushOutbox error=" + errCode);
                return new EngineOutcome(false, "OUTBOX_READ_ERROR",
                        "No se pudo verificar el Outbox (" + errCode + "); ciclo abortado sin despacho.", 0);
            }

            // 2. Credenciales locales presentes (sin leer sealed_authorized_sim)
            JSONObject cfg = configStore.readDecryptedConfig();
            if (cfg == null) {
                return new EngineOutcome(false, "NO_GATEWAY_CONFIG", "Dispositivo no enrolado.", 0);
            }

            // 2b. Gate temprano SEND_SMS: antes de GET de perfil, Pull, ACK o autorización
            if (!localDb.hasSendSmsPermission()) {
                return new EngineOutcome(false, "SMS_PERMISSION_DENIED", "Permiso SEND_SMS denegado o revocado.", 0);
            }

            // 2c. Perfil SIM autorizado vigente del backend, solo en memoria para esta sesión
            GatewayApiClient.ApiResult simRes = apiClient.getAuthorizedSim();
            if (!simRes.ok || simRes.data == null) {
                return new EngineOutcome(false, simRes.code, simRes.message, 0);
            }
            SimValidator.AuthorizedSimProfile expected = SimValidator.AuthorizedSimProfile.fromApiJson(simRes.data);
            if (expected == null || "UNVERIFIED".equalsIgnoreCase(expected.identityMode)) {
                return new EngineOutcome(false, "SIM_IDENTITY_UNVERIFIED", "La identidad SIM no ha sido autorizada.", 0);
            }
            if (!simRes.data.optBoolean("sim_validada", false)) {
                return new EngineOutcome(false, "SIM_NOT_VALIDATED", "La SIM no está validada en el backend.", 0);
            }
            if (expected.requiresRevalidation) {
                return new EngineOutcome(false, "SIM_REVALIDATION_REQUIRED", "La SIM requiere revalidación administrativa.", 0);
            }
            if (!"ACTIVO".equals(simRes.data.optString("estado_dispositivo", ""))) {
                return new EngineOutcome(false, "DEVICE_NOT_ACTIVE", "El dispositivo no está ACTIVO.", 0);
            }
            if (!simRes.data.optBoolean("send_sms_concedido", false)) {
                return new EngineOutcome(false, "SEND_SMS_NOT_CONCEDED", "El backend no tiene concedido el permiso de envío.", 0);
            }
            int deviceEpoch = expected.simIdentityEpoch;
            if (deviceEpoch <= 0) {
                return new EngineOutcome(false, "SIM_EPOCH_MISMATCH", "Época SIM autorizada inválida.", 0);
            }

            // 3. Validar SIM BAIT antes de pull
            List<SimValidator.SimTelemetry> activeSims = simProvider.getActiveSims();
            SimValidator.ValidationResult preSim = SimValidator.resolveAndVerify(activeSims, expected, deviceEpoch);
            if (!preSim.ok) {
                return new EngineOutcome(false, preSim.code, preSim.message, 0);
            }

            // 4. Pull secuencial (limit=1)
            GatewayApiClient.ApiResult pullRes = apiClient.pull(1, preSim.matchedSim.toSanitizedJson());
            if (!pullRes.ok) {
                return new EngineOutcome(false, pullRes.code, pullRes.message, 0);
            }
            JSONArray mensajes = pullRes.data != null ? pullRes.data.optJSONArray("mensajes") : null;
            if (mensajes == null || mensajes.length() == 0) {
                return new EngineOutcome(true, "QUEUE_EMPTY", "Sin mensajes pendientes.", 0);
            }
            int serverEpoch = pullRes.data.optInt("sim_identity_epoch", deviceEpoch);
            if (serverEpoch != deviceEpoch) {
                return new EngineOutcome(false, "SIM_EPOCH_MISMATCH", "Epoch del servidor difiere del perfil sellado.", 0);
            }

            JSONObject msg = mensajes.getJSONObject(0);
            String uuid = msg.getString("mensaje_uuid");
            String leaseToken = msg.getString("lease_token");
            String dest = msg.getString("destinatario_e164");
            String body = msg.getString("cuerpo_sms");

            // 5. Re-validar SIM justo antes de ACK y resolver subId actual
            List<SimValidator.SimTelemetry> freshSims = simProvider.getActiveSims();
            SimValidator.ValidationResult ackSim = SimValidator.resolveAndVerify(freshSims, expected, deviceEpoch);
            if (!ackSim.ok) {
                return new EngineOutcome(false, ackSim.code, ackSim.message, 0);
            }
            int verifiedSubId = ackSim.matchedSim.subId;

            // 6. ACK en línea
            GatewayApiClient.ApiResult ackRes = apiClient.ack(uuid, leaseToken, ackSim.matchedSim.toSanitizedJson());
            if (!ackRes.ok) {
                return new EngineOutcome(false, ackRes.code, ackRes.message, 0);
            }

            // 6b. Autorización temporal de despacho (en memoria)
            GatewayApiClient.ApiResult authRes = apiClient.authorizeDispatch(uuid);
            if (!authRes.ok || authRes.data == null) {
                return new EngineOutcome(false, authRes.code, authRes.message, 0);
            }
            String dispatchAuthToken = authRes.data.optString("dispatch_auth_token", "");
            if (dispatchAuthToken.isEmpty()) {
                return new EngineOutcome(false, "DISPATCH_AUTH_MISSING", "Token de autorización de despacho ausente.", 0);
            }

            // 7. Persistencia WAL PREPARING_SEND antes de comprometer despacho
            boolean marked = localDb.markPreparingSend(uuid, deviceEpoch, verifiedSubId, leaseToken, nowMs);
            if (!marked) {
                return new EngineOutcome(false, "DUPLICATE_LOCAL_DISPATCH", "Mensaje ya registrado en SQLite local.", 0);
            }

            // 7b. Comprometer despacho atómicamente en backend antes de invocar radio
            GatewayApiClient.ApiResult commitRes = apiClient.commitDispatch(uuid, dispatchAuthToken);
            dispatchAuthToken = null;
            if (!commitRes.ok) {
                boolean preCommitReject = commitRes.statusCode == 403 || commitRes.statusCode == 409 || commitRes.statusCode == 400;
                localDb.updateState(uuid, preCommitReject ? "PRE_SEND_ERROR" : "UNCERTAIN_DISPATCH", null, commitRes.code, commitRes.message, nowMs);
                return new EngineOutcome(false, commitRes.code, commitRes.message, 0);
            }

            // 8. Envío físico mediante transport desacoplado
            try {
                smsTransport.sendForMessage(verifiedSubId, dest, body, expected, uuid, leaseToken);
                localDb.updateState(uuid, "SENT_INVOKED", null, null, null, nowMs);
                return new EngineOutcome(true, "SENT_INVOKED", "Despacho invocado en radio; esperando callback SENT.", 1);
            } catch (PreSendException pse) {
                localDb.updateState(uuid, "PRE_SEND_ERROR", null, pse.errorCode, pse.getMessage(), nowMs);
                JSONObject errPayload = new JSONObject();
                errPayload.put("lease_token", leaseToken);
                errPayload.put("estado", "ERROR");
                errPayload.put("error_codigo", pse.errorCode);
                errPayload.put("error_detalle", pse.getMessage());
                errPayload.put("pre_send_failure", true);
                errPayload.put("retryable", pse.retryable);
                errPayload.put("sub_id_usado", verifiedSubId);
                enqueueReport(uuid, leaseToken, errPayload, "ERROR", nowMs);
                logDeferredFlush(flushOutbox(nowMs), "preSendError");
                return new EngineOutcome(false, pse.errorCode, pse.getMessage(), 0);
            } catch (Exception ex) {
                String safeErr = GatewayConfigStore.sanitizeErrorMessage(ex);
                localDb.updateState(uuid, "UNCERTAIN_DISPATCH", null, "UNCERTAIN_DISPATCH_EXCEPTION", safeErr, nowMs);
                JSONObject uncPayload = new JSONObject();
                uncPayload.put("lease_token", leaseToken);
                uncPayload.put("estado", "UNCERTAIN_DISPATCH");
                uncPayload.put("error_codigo", "UNCERTAIN_DISPATCH_EXCEPTION");
                uncPayload.put("error_detalle", safeErr);
                uncPayload.put("pre_send_failure", false);
                uncPayload.put("retryable", false);
                uncPayload.put("sub_id_usado", verifiedSubId);
                enqueueReport(uuid, leaseToken, uncPayload, "UNCERTAIN_DISPATCH", nowMs);
                logDeferredFlush(flushOutbox(nowMs), "uncertainDispatch");
                return new EngineOutcome(false, "UNCERTAIN_DISPATCH", safeErr, 0);
            }
        } catch (Exception e) {
            return new EngineOutcome(false, "ENGINE_ERROR", GatewayConfigStore.sanitizeErrorMessage(e), 0);
        } finally {
            GLOBAL_DISPATCH_LOCK.unlock();
        }
    }

    public int recoverStaleInFlight(long nowMs) {
        long preparingCutoff = nowMs - 15000L;
        long sentInvokedCutoff = nowMs - 110000L;
        List<GatewayLocalDb.DispatchRecord> stale = localDb.findStaleInFlight(preparingCutoff, sentInvokedCutoff);
        int count = 0;
        for (GatewayLocalDb.DispatchRecord rec : stale) {
            localDb.updateState(rec.mensajeUuid, "UNCERTAIN_DISPATCH", null,
                    "UNCERTAIN_DISPATCH_RECOVERY", "Proceso interrumpido tras ACK/sendTextMessage; prohibido reintento automático.", nowMs);
            try {
                if (rec.leaseToken != null && !rec.leaseToken.isEmpty()) {
                    JSONObject payload = new JSONObject();
                    payload.put("lease_token", rec.leaseToken);
                    payload.put("estado", "UNCERTAIN_DISPATCH");
                    payload.put("error_codigo", "UNCERTAIN_DISPATCH_RECOVERY");
                    payload.put("error_detalle", "Recuperación WAL tras cierre inesperado.");
                    payload.put("pre_send_failure", false);
                    payload.put("retryable", false);
                    payload.put("sub_id_usado", rec.subIdUsado);
                    enqueueReport(rec.mensajeUuid, rec.leaseToken, payload, "UNCERTAIN_DISPATCH", nowMs);
                }
            } catch (Exception ignored) {
            }
            count++;
        }
        return count;
    }

    public int reconcileOutbox(long nowMs) {
        synchronized (OUTBOX_LOCK) {
            return reconcileOutboxLocked(nowMs);
        }
    }

    private int reconcileOutboxLocked(long nowMs) {
        if (outboxStore == null || localDb == null) return 0;
        List<GatewayLocalDb.DispatchRecord> terminal;
        try {
            terminal = localDb.findDispatchesByStates("SENT_OK", "DELIVERED_OK", "DELIVERY_FAILED", "UNCERTAIN_DISPATCH", "PRE_SEND_ERROR");
        } catch (Exception e) {
            boolean busy = isSqliteBusy(e);
            String detail = GatewayConfigStore.sanitizeErrorMessage(e);
            Log.w(TAG, "gw_outbox_reconcile phase=findDispatchesByStates error="
                    + (busy ? "SQLITE_BUSY" : "OUTBOX_READ_ERROR")
                    + " sqliteCode=" + (busy ? 5 : 0)
                    + " exception=" + e.getClass().getSimpleName()
                    + " message=" + detail);
            return RECONCILE_OUTBOX_READ_ERROR;
        }
        if (terminal == null || terminal.isEmpty()) return 0;
        int enqueued = 0;
        for (GatewayLocalDb.DispatchRecord rec : terminal) {
            if (rec == null || rec.mensajeUuid == null || rec.mensajeUuid.isEmpty()) continue;
            if (rec.leaseToken == null || rec.leaseToken.isEmpty()) continue;
            if ("DELIVERED_OK".equals(rec.state)) {
                if (enqueueReconciledReport(rec, "ENVIADO", nowMs)) enqueued++;
                if (enqueueReconciledReport(rec, "ENTREGADO", nowMs)) enqueued++;
            } else if ("SENT_OK".equals(rec.state)) {
                if (enqueueReconciledReport(rec, "ENVIADO", nowMs)) enqueued++;
            } else if ("DELIVERY_FAILED".equals(rec.state)) {
                // F10.4/C1: tras reinicio, DELIVERY_FAILED reconcilia ENVIADO y
                // luego ENTREGA_FALLIDA (diagnostico), sin reenviar el SMS.
                if (enqueueReconciledReport(rec, "ENVIADO", nowMs)) enqueued++;
                if (enqueueReconciledReport(rec, "ENTREGA_FALLIDA", nowMs)) enqueued++;
            } else if ("UNCERTAIN_DISPATCH".equals(rec.state)) {
                if (enqueueReconciledReport(rec, "UNCERTAIN_DISPATCH", nowMs)) enqueued++;
            } else if ("PRE_SEND_ERROR".equals(rec.state)) {
                if (enqueueReconciledReport(rec, "ERROR", nowMs)) enqueued++;
            }
        }
        return enqueued;
    }

    private boolean enqueueReconciledReport(GatewayLocalDb.DispatchRecord rec, String estadoResultado, long nowMs) {
        try {
            String eventKey = rec.mensajeUuid + ":" + estadoResultado;
            // F10.1/H-04: un evento existente en cualquier estado (incl. DEAD)
            // no se re-encola ciegamente; DEAD requiere recuperación explícita
            // (recoverDeadReport) tras corregir la causa raíz.
            if (outboxStore.hasOutboxEvent(eventKey)) return false;
            JSONObject payload = new JSONObject();
            payload.put("lease_token", rec.leaseToken);
            payload.put("estado", estadoResultado);
            if ("UNCERTAIN_DISPATCH".equals(estadoResultado)) {
                payload.put("error_codigo", rec.errorCodigo != null && !rec.errorCodigo.isEmpty() ? rec.errorCodigo : "UNCERTAIN_DISPATCH_RECOVERY");
                payload.put("error_detalle", rec.errorDetalle != null && !rec.errorDetalle.isEmpty() ? rec.errorDetalle : "Recuperación Outbox: despacho incierto sin reintento automático.");
                payload.put("pre_send_failure", false);
            } else if ("ERROR".equals(estadoResultado)) {
                payload.put("error_codigo", rec.errorCodigo != null && !rec.errorCodigo.isEmpty() ? rec.errorCodigo : "SMS_SEND_ERROR");
                payload.put("error_detalle", rec.errorDetalle != null && !rec.errorDetalle.isEmpty() ? rec.errorDetalle : "Error enviando SMS.");
                payload.put("pre_send_failure", true);
            } else if ("ENTREGA_FALLIDA".equals(estadoResultado)) {
                payload.put("error_codigo", rec.errorCodigo != null && !rec.errorCodigo.isEmpty() ? rec.errorCodigo : "DELIVERED_CALLBACK_FAILED");
                payload.put("error_detalle", rec.errorDetalle != null && !rec.errorDetalle.isEmpty() ? rec.errorDetalle : "Callback DELIVERED fallido; SMS enviado, no entregado.");
                payload.put("pre_send_failure", false);
            } else {
                payload.put("pre_send_failure", false);
            }
            payload.put("retryable", false);
            if (rec.subIdUsado > 0) payload.put("sub_id_usado", rec.subIdUsado);
            payload.put("carrier_result_code", rec.carrierResultCode);
            return outboxStore.enqueueReport(rec.mensajeUuid, rec.leaseToken, payload, estadoResultado, nowMs, nowMs);
        } catch (Exception ignored) {
            return false;
        }
    }

    boolean enqueueReport(String mensajeUuid, String leaseToken, JSONObject payload, String estadoResultado, long nowMs) {
        if (payload == null) return false;
        if (outboxStore != null) {
            try {
                return outboxStore.enqueueReport(mensajeUuid, leaseToken, payload, estadoResultado, nowMs, nowMs);
            } catch (Exception ignored) {
                return false;
            }
        }
        try {
            return apiClient.reportResult(mensajeUuid, payload).ok;
        } catch (Exception ignored) {
            return false;
        }
    }

    public String getLastOutboxReadErrorCode() {
        return lastOutboxReadErrorCode;
    }

    public String getLastOutboxReadErrorDetail() {
        return lastOutboxReadErrorDetail;
    }

    /**
     * Diagnostico cuando el flush posterior a un fallo de transporte no puede leer el
     * Outbox: el ciclo ya retorna con su propio outcome y el reporte queda PENDING
     * para un ciclo posterior; nunca se libera ni se reenvia por esta via.
     */
    private void logDeferredFlush(int flushed, String phase) {
        if (flushed == FLUSH_OUTBOX_READ_ERROR) {
            String errCode = lastOutboxReadErrorCode != null && !lastOutboxReadErrorCode.isEmpty()
                    ? lastOutboxReadErrorCode : "OUTBOX_READ_ERROR";
            Log.w(TAG, "gw_outbox_flush_deferred phase=" + phase
                    + " error=" + errCode + " report=PENDING_RETRY_NEXT_CYCLE");
        }
    }

    private static boolean isSqliteBusy(Throwable t) {
        if (!(t instanceof SQLiteException)) return false;
        String msg = t.getMessage();
        if (msg == null) return false;
        String upper = msg.toUpperCase(java.util.Locale.ROOT);
        return upper.contains("SQLITE_BUSY")
                || upper.contains("DATABASE IS LOCKED")
                || upper.contains("DATABASE TABLE IS LOCKED");
    }

    public int flushOutbox(long nowMs) {
        synchronized (OUTBOX_LOCK) {
            return flushOutboxLocked(nowMs);
        }
    }

    private int flushOutboxLocked(long nowMs) {
        if (outboxStore == null) return 0;
        int sent = 0;
        // F10.6A: drenaje multibatch acotado. Con la seleccion consciente de
        // la dependencia (GatewayLocalDb.findDueReports), el dependiente de
        // un ENVIADO que este mismo flush acaba de confirmar solo es elegible
        // en una seleccion posterior; antes ambos compartian lote y el
        // dependiente salia en el mismo flush. Se repite la seleccion hasta
        // agotar los vencidos, sin reprocesar registros (guarda de ids) y con
        // tope de lotes para no retener el ciclo indefinidamente si llegan
        // eventos nuevos concurrentes; el resto drena en el ciclo siguiente.
        // Todo desenlace retira el registro del conjunto vencido (SENT, DEAD
        // o reintento con nextRetry futuro), por lo que el bucle progresa.
        Set<Long> seenIds = new HashSet<>();
        for (int batch = 0; batch < 1000; batch++) {
            List<GatewayLocalDb.OutboxRecord> due;
            try {
                due = outboxStore.findDueReports(nowMs, 20);
                lastOutboxReadErrorCode = "";
                lastOutboxReadErrorDetail = "";
            } catch (Exception e) {
                boolean busy = isSqliteBusy(e);
                String code = busy ? "SQLITE_BUSY" : "OUTBOX_READ_ERROR";
                String detail = GatewayConfigStore.sanitizeErrorMessage(e);
                lastOutboxReadErrorCode = code;
                lastOutboxReadErrorDetail = detail;
                Log.w(TAG, "gw_outbox_flush phase=findDueReports error=" + code
                        + " sqliteCode=" + (busy ? 5 : 0)
                        + " exception=" + e.getClass().getSimpleName()
                        + " message=" + detail);
                return FLUSH_OUTBOX_READ_ERROR;
            }
            if (due == null || due.isEmpty()) break;
            sortDueReportsForOrdering(due);
            boolean anyNew = false;
            for (GatewayLocalDb.OutboxRecord rec : due) {
                if (rec == null || !seenIds.add(rec.id)) continue;
                anyNew = true;
                try {
                    // F10.1/H-05 + F10.3/D: ENTREGADO nunca se intenta antes que
                    // ENVIADO del mismo mensaje. Si ENVIADO está PENDING se difiere
                    // sin consumir intentos; si está DEAD se escala a DEAD con
                    // diagnóstico WAITING_FOR_ENVIADO_DEAD_SIBLING (sin reenviar SMS).
                    if (isEntregadoWaitingForEnviado(rec, nowMs)) {
                        continue;
                    }
                    JSONObject payload = new JSONObject(rec.payloadJson);
                    GatewayApiClient.ApiResult res = apiClient.reportResult(rec.mensajeUuid, payload);
                    if (res.ok) {
                        outboxStore.markReportSent(rec.id, nowMs);
                        sent++;
                    } else {
                        scheduleOutboxRetry(rec, res.code != null ? res.code : "HTTP_" + res.statusCode, res.statusCode, nowMs);
                    }
                } catch (Exception ex) {
                    scheduleOutboxRetry(rec, GatewayConfigStore.sanitizeErrorMessage(ex), 0, nowMs);
                }
            }
            if (!anyNew) break;
        }
        return sent;
    }

    // F10.3/D (H-06): orden total y transitivo para lotes >32 (TimSort).
    // El comparador anterior devolvía 0 entre mensajes distintos pero rango
    // dentro del mismo mensaje, lo que viola transitividad. Ahora la clave
    // es una función pura del registro: (orden del grupo, rango del evento,
    // createdAtMs, id, eventKey), donde el orden del grupo es el id mínimo
    // del mensaje en el lote. Así los eventos quedan agrupados por mensaje,
    // ENVIADO siempre antes que ENTREGADO del mismo mensaje y el orden entre
    // grupos es determinista y estable entre ejecuciones.
    static void sortDueReportsForOrdering(List<GatewayLocalDb.OutboxRecord> due) {
        if (due == null || due.size() < 2) return;
        final Map<String, Long> firstIdByMessage = new HashMap<>();
        for (GatewayLocalDb.OutboxRecord rec : due) {
            if (rec != null && rec.mensajeUuid != null) {
                Long cur = firstIdByMessage.get(rec.mensajeUuid);
                if (cur == null || rec.id < cur) {
                    firstIdByMessage.put(rec.mensajeUuid, rec.id);
                }
            }
        }
        Collections.sort(due, new Comparator<GatewayLocalDb.OutboxRecord>() {
            @Override
            public int compare(GatewayLocalDb.OutboxRecord a, GatewayLocalDb.OutboxRecord b) {
                int c = Long.compare(outboxGroupOrder(a, firstIdByMessage), outboxGroupOrder(b, firstIdByMessage));
                if (c != 0) return c;
                c = Integer.compare(outboxEventRank(a), outboxEventRank(b));
                if (c != 0) return c;
                c = Long.compare(a != null ? a.createdAtMs : 0L, b != null ? b.createdAtMs : 0L);
                if (c != 0) return c;
                c = Long.compare(a != null ? a.id : 0L, b != null ? b.id : 0L);
                if (c != 0) return c;
                String ea = a != null && a.eventKey != null ? a.eventKey : "";
                String eb = b != null && b.eventKey != null ? b.eventKey : "";
                return ea.compareTo(eb);
            }
        });
    }

    private static long outboxGroupOrder(GatewayLocalDb.OutboxRecord rec, Map<String, Long> firstIdByMessage) {
        if (rec == null || rec.mensajeUuid == null) return Long.MAX_VALUE;
        Long first = firstIdByMessage.get(rec.mensajeUuid);
        return first != null ? first : rec.id;
    }

    private static int outboxEventRank(GatewayLocalDb.OutboxRecord rec) {
        if (rec == null) return 1;
        if ("ENVIADO".equals(rec.estadoResultado)) return 0;
        // F10.4/C1: ENTREGA_FALLIDA siempre despues de ENVIADO del mismo mensaje.
        if ("ENTREGA_FALLIDA".equals(rec.estadoResultado)) return 2;
        if ("ENTREGADO".equals(rec.estadoResultado)) return 3;
        return 1;
    }

    private boolean isEntregadoWaitingForEnviado(GatewayLocalDb.OutboxRecord rec, long nowMs) {
        // F10.4/C1: ENTREGADO y ENTREGA_FALLIDA esperan al hermano ENVIADO con
        // la misma politica (diferir sin consumir intentos; DEAD si ENVIADO DEAD).
        if (!"ENTREGADO".equals(rec.estadoResultado) && !"ENTREGA_FALLIDA".equals(rec.estadoResultado)) return false;
        List<GatewayLocalDb.OutboxRecord> siblings;
        try {
            siblings = outboxStore.findOutboxRecordsForMessage(rec.mensajeUuid);
        } catch (Exception ignored) {
            return false;
        }
        if (siblings == null) return false;
        for (GatewayLocalDb.OutboxRecord sib : siblings) {
            if (sib == null || !"ENVIADO".equals(sib.estadoResultado) || "SENT".equals(sib.state)) {
                continue;
            }
            if ("DEAD".equals(sib.state)) {
                // F10.3/D (H-06): un ENVIADO en DEAD nunca se confirmará sin
                // recuperación explícita; diferir ENTREGADO para siempre lo
                // dejaría invisible. Se escala a DEAD con diagnóstico de
                // dependencia, sin consumir un intento de reporte. Si el
                // operador recupera el ENVIADO (y este ENTREGADO), el orden
                // total vuelve a reportar ENVIADO -> ENTREGADO.
                outboxStore.markReportDead(rec.id, rec.attempts,
                        OUTBOX_ERR_ORDER_DEPENDENT + ":WAITING_FOR_ENVIADO_DEAD_SIBLING", nowMs);
                return true;
            }
            outboxStore.markReportRetry(rec.id, rec.attempts, nowMs + OUTBOX_ORDER_WAIT_MS, "WAITING_FOR_ENVIADO", nowMs);
            return true;
        }
        return false;
    }

    // F10.1/H-04: recuperación EXPLÍCITA de eventos DEAD (acción del
    // operador/mantenimiento, nunca automática en reconcile). Idempotente:
    // solo actúa sobre registros DEAD y únicamente cambia el estado del
    // REPORTE; el registro de despacho no se toca, por lo que es imposible
    // reenviar el SMS por esta vía. El siguiente flush re-reporta el
    // resultado al backend con el mismo payload persistido.
    public boolean recoverDeadReport(long id, long nowMs) {
        boolean recovered = outboxStore != null && outboxStore.recoverDeadReport(id, nowMs);
        return recovered;
    }

    public int recoverAllDeadReports(long nowMs) {
        if (outboxStore == null) return 0;
        List<GatewayLocalDb.OutboxRecord> dead = outboxStore.findDeadReports(50);
        int recovered = 0;
        if (dead != null) {
            for (GatewayLocalDb.OutboxRecord rec : dead) {
                if (rec != null && recoverDeadReport(rec.id, nowMs)) recovered++;
            }
        }
        return recovered;
    }

    // F10.1/H-04: clases de error del Outbox. El diagnóstico persistido en
    // last_error lleva el formato "<CLASE>:<codigo>" para observabilidad.
    static final String OUTBOX_ERR_TRANSIENT = "TRANSIENT";
    static final String OUTBOX_ERR_ORDER_DEPENDENT = "ORDER_DEPENDENT";
    static final String OUTBOX_ERR_TERMINAL = "TERMINAL";
    static final String OUTBOX_ERR_IDENTITY = "IDENTITY";
    static final String OUTBOX_ERR_MESSAGE_MISSING = "MESSAGE_MISSING";
    private static final int OUTBOX_MAX_ATTEMPTS = 8;
    private static final long OUTBOX_ORDER_WAIT_MS = 5000L;

    static String classifyOutboxError(String code, int statusCode) {
        if ("INVALID_RESULT_TRANSITION".equals(code)) return OUTBOX_ERR_ORDER_DEPENDENT;
        if (statusCode == 404 || "SMS_MESSAGE_NOT_FOUND".equals(code)) return OUTBOX_ERR_MESSAGE_MISSING;
        if (statusCode == 401 || statusCode == 403) return OUTBOX_ERR_IDENTITY;
        if (statusCode == 400 || statusCode == 409) return OUTBOX_ERR_TERMINAL;
        return OUTBOX_ERR_TRANSIENT;
    }

    private void scheduleOutboxRetry(GatewayLocalDb.OutboxRecord rec, String error, int statusCode, long nowMs) {
        int attempts = rec.attempts + 1;
        String errorCode = error != null && !error.isEmpty() ? error : "HTTP_" + statusCode;
        String errorClass = classifyOutboxError(errorCode, statusCode);
        String diagnostic = errorClass + ":" + errorCode;
        if (diagnostic.length() > 240) diagnostic = diagnostic.substring(0, 240);
        boolean retryable = OUTBOX_ERR_TRANSIENT.equals(errorClass)
                || OUTBOX_ERR_ORDER_DEPENDENT.equals(errorClass);
        if (!retryable || attempts >= OUTBOX_MAX_ATTEMPTS) {
            // DEAD con diagnóstico completo: clase, código e intentos quedan
            // persistidos; la recuperación es explícita (recoverDeadReport).
            outboxStore.markReportDead(rec.id, attempts, diagnostic, nowMs);
            return;
        }
        long backoffMs = Math.min(30000L * (1L << Math.min(attempts, 4)), 300000L);
        outboxStore.markReportRetry(rec.id, attempts, nowMs + backoffMs, diagnostic, nowMs);
    }
}
