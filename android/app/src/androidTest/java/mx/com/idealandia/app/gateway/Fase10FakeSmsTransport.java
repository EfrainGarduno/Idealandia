package mx.com.idealandia.app.gateway;

import android.app.Activity;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

/**
 * Fase 10 — Transporte SMS simulado para E2E aislado.
 * Estructuralmente incapaz de enviar por radio: esta clase NO importa
 * android.telephony.SmsManager ni SubscriptionManager, no pide permisos y
 * no usa subIds reales para nada (solo registra el verificado por el motor).
 * Persiste la correlacion real en SQLite (createCorrelation) y genera los
 * callbacks SENT/DELIVERED a traves del SmsCallbackHandler real, con retardo
 * configurable para que el motor complete su secuencia (p. ej. SENT_INVOKED).
 */
public class Fase10FakeSmsTransport implements SequentialDispatchEngine.SmsTransport {

    public int invocationCount = 0;
    public String lastDestination;
    public String lastBody;
    public String lastMensajeUuid;
    public String lastCorrelationId;
    public int lastSubId = -1;
    public long sentDelayMs = 400L;
    public long deliveredDelayMs = 1400L;
    public boolean deliverDelivered = true;
    public boolean duplicateSentCallback = false;

    private final Context appContext;
    private final GatewayLocalDb correlationDb;
    private final Handler handler = new Handler(Looper.getMainLooper());

    public Fase10FakeSmsTransport(Context context, GatewayLocalDb correlationDb) {
        this.appContext = context.getApplicationContext();
        this.correlationDb = correlationDb;
    }

    @Override
    public void send(int subId, String destinationE164, String body) throws Exception {
        // Espejo del transporte real: prohibido enviar sin perfil/mensaje.
        throw new SequentialDispatchEngine.PreSendException(
                "AUTHORIZED_SIM_PROFILE_REQUIRED",
                "Fase10FakeSmsTransport.send() sin perfil: prohibido (debe usarse sendForMessage).",
                false);
    }

    @Override
    public void sendForMessage(int subId, String destinationE164, String body,
                               SimValidator.AuthorizedSimProfile profile, String mensajeUuid, String leaseToken)
            throws Exception {
        if (profile == null) {
            throw new SequentialDispatchEngine.PreSendException(
                    "AUTHORIZED_SIM_PROFILE_REQUIRED", "Se requiere perfil SIM autorizado.", false);
        }
        if (mensajeUuid == null || mensajeUuid.isEmpty()) {
            throw new SequentialDispatchEngine.PreSendException(
                    "MISSING_MESSAGE_UUID", "Se requiere mensaje_uuid.", false);
        }
        invocationCount++;
        lastDestination = destinationE164;
        lastBody = body;
        lastMensajeUuid = mensajeUuid;
        lastSubId = subId;
        lastCorrelationId = UUID.randomUUID().toString();

        List<String> parts = divideSimulado(body == null ? "" : body);
        long nowMs = System.currentTimeMillis();
        for (int i = 0; i < parts.size(); i++) {
            if (!correlationDb.createCorrelation(lastCorrelationId, mensajeUuid, i, parts.size(), leaseToken, subId, nowMs)) {
                throw new SequentialDispatchEngine.PreSendException(
                        "CORRELATION_PERSIST_FAILED",
                        "No fue posible persistir la correlacion antes de la radio simulada.",
                        false);
            }
        }

        final String correlationId = lastCorrelationId;
        final String uuid = mensajeUuid;
        final int totalParts = parts.size();
        handler.postDelayed(() -> {
            for (int i = 0; i < totalParts; i++) {
                fireCallback(correlationId, uuid, i, "SENT", Activity.RESULT_OK);
                if (duplicateSentCallback) {
                    fireCallback(correlationId, uuid, i, "SENT", Activity.RESULT_OK);
                }
            }
        }, sentDelayMs);
        if (deliverDelivered) {
            handler.postDelayed(() -> {
                for (int i = 0; i < totalParts; i++) {
                    fireCallback(correlationId, uuid, i, "DELIVERED", Activity.RESULT_OK);
                }
            }, deliveredDelayMs);
        }
    }

    /** Dispara un callback DELIVERED manual (escenarios H-05 controlados por la prueba). */
    public void fireDeliveredNow() {
        if (lastCorrelationId == null) return;
        fireCallback(lastCorrelationId, lastMensajeUuid, 0, "DELIVERED", Activity.RESULT_OK);
    }

    private void fireCallback(String correlationId, String uuid, int partIndex, String kind, int resultCode) {
        try {
            SmsCallbackHandler.handle(appContext, kind, correlationId, partIndex, resultCode, System.currentTimeMillis());
        } catch (Exception ignored) {
            // La evidencia de fallo queda en SQLite/Outbox; la prueba polling lo detectara.
        }
    }

    private static List<String> divideSimulado(String body) {
        List<String> parts = new ArrayList<>();
        if (body.length() <= 160) {
            parts.add(body);
            return parts;
        }
        int max = 153;
        for (int i = 0; i < body.length(); i += max) {
            parts.add(body.substring(i, Math.min(body.length(), i + max)));
        }
        return parts;
    }
}
