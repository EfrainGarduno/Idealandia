package mx.com.idealandia.app.gateway;

import android.Manifest;
import android.app.Activity;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.telephony.SmsManager;

import androidx.core.content.ContextCompat;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Transporte SMS real basado en SmsManager ligado estrictamente a la SIM del perfil
 * autorizado vigente (obtenido del backend). Nunca utiliza el SmsManager
 * predeterminado como fallback ni constantes de identidad SIM.
 * Persiste la correlación callback por parte antes de invocar la radio.
 */
public class AndroidSmsTransport implements SequentialDispatchEngine.SmsTransport {

    public static final String ACTION_SMS_SENT = "mx.com.idealandia.app.gateway.SMS_SENT";
    public static final String ACTION_SMS_DELIVERED = "mx.com.idealandia.app.gateway.SMS_DELIVERED";

    public interface PermissionChecker {
        boolean hasSendSmsPermission();
    }

    public interface SimInspector {
        List<SimValidator.SimTelemetry> inspect();
    }

    public interface SmsSender {
        void sendSingle(int subId, String destinationE164, String body, PendingIntent sentIntent, PendingIntent deliveredIntent);
        void sendMultipart(int subId, String destinationE164, ArrayList<String> parts, ArrayList<PendingIntent> sentIntents, ArrayList<PendingIntent> deliveredIntents);
        ArrayList<String> divideMessage(String body);
    }

    public interface CorrelationStore {
        boolean createCorrelation(String correlationId, String mensajeUuid, int partIndex, int totalParts,
                                  String leaseToken, int subIdUsado, long nowMs);
    }

    public enum CallbackOutcome {
        SENT_OK,
        SENT_FAILED,
        DELIVERED_OK,
        DELIVERED_FAILED,
        UNCERTAIN_CALLBACK_TIMEOUT
    }

    private final Context appContext;
    private final PermissionChecker permissionChecker;
    private final SimInspector simInspector;
    private final SmsSender smsSender;
    private final CorrelationStore correlationStore;
    // Instancia SQLite OWNED: solo no-null en el ctor de 1 argumento, que la crea
    // internamente. En los demas ctores correlationStore es BORROWED (inyectada)
    // y este transporte nunca debe cerrarla.
    private final GatewayLocalDb ownedCorrelationDb;
    private final AtomicBoolean ownedDbClosed = new AtomicBoolean(false);

    public AndroidSmsTransport(Context context) {
        this.appContext = context.getApplicationContext();
        this.permissionChecker = () -> ContextCompat.checkSelfPermission(appContext, Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED;
        this.simInspector = () -> SimValidator.inspectFromSystem(appContext);
        this.smsSender = new SystemSmsSender(appContext);
        this.ownedCorrelationDb = new GatewayLocalDb(appContext);
        this.correlationStore = this.ownedCorrelationDb;
    }

    public AndroidSmsTransport(Context context, CorrelationStore correlationStore) {
        this.appContext = context.getApplicationContext();
        this.permissionChecker = () -> ContextCompat.checkSelfPermission(appContext, Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED;
        this.simInspector = () -> SimValidator.inspectFromSystem(appContext);
        this.smsSender = new SystemSmsSender(appContext);
        this.correlationStore = correlationStore;
        this.ownedCorrelationDb = null;
    }

    public AndroidSmsTransport(Context context, PermissionChecker permissionChecker, SimInspector simInspector, SmsSender smsSender) {
        this(context, permissionChecker, simInspector, smsSender, null);
    }

    public AndroidSmsTransport(Context context, PermissionChecker permissionChecker, SimInspector simInspector, SmsSender smsSender, CorrelationStore correlationStore) {
        this.appContext = context != null ? context.getApplicationContext() : null;
        this.permissionChecker = permissionChecker;
        this.simInspector = simInspector;
        this.smsSender = smsSender;
        this.correlationStore = correlationStore;
        this.ownedCorrelationDb = null;
    }

    /**
     * Cierra la correlacion SQLite solo si este transporte la creo (ctor de 1
     * argumento). Si la instancia fue inyectada (BORROWED), no la toca: su
     * propietario es quien la cedio. Idempotente.
     */
    public void close() {
        if (ownedCorrelationDb != null && ownedDbClosed.compareAndSet(false, true)) {
            try {
                ownedCorrelationDb.close();
            } catch (RuntimeException ignored) {
            }
        }
    }

    @Override
    public void send(int subId, String destinationE164, String body) throws Exception {
        throw new SequentialDispatchEngine.PreSendException(
                "AUTHORIZED_SIM_PROFILE_REQUIRED",
                "El transporte exige el perfil SIM autorizado vigente; prohibido enviar sin perfil.",
                false
        );
    }

    @Override
    public void sendForMessage(int subId, String destinationE164, String body,
                               SimValidator.AuthorizedSimProfile profile, String mensajeUuid, String leaseToken) throws Exception {
        if (!permissionChecker.hasSendSmsPermission()) {
            throw new SequentialDispatchEngine.PreSendException("SMS_PERMISSION_DENIED", "Permiso SEND_SMS denegado o revocado.", false);
        }
        if (subId <= 0) {
            throw new SequentialDispatchEngine.PreSendException("INVALID_SUB_ID", "subId inválido o ausente.", false);
        }
        if (destinationE164 == null || destinationE164.trim().isEmpty()) {
            throw new SequentialDispatchEngine.PreSendException("INVALID_DESTINATION", "Destinatario E.164 obligatorio.", false);
        }
        if (body == null || body.trim().isEmpty()) {
            throw new SequentialDispatchEngine.PreSendException("EMPTY_SMS_BODY", "El cuerpo del SMS es obligatorio.", false);
        }
        if (profile == null) {
            throw new SequentialDispatchEngine.PreSendException("AUTHORIZED_SIM_PROFILE_REQUIRED", "Se requiere el perfil SIM autorizado vigente.", false);
        }
        if (mensajeUuid == null || mensajeUuid.trim().isEmpty()) {
            throw new SequentialDispatchEngine.PreSendException("MISSING_MESSAGE_UUID", "Se requiere mensaje_uuid para persistir la correlación de callbacks.", false);
        }

        List<SimValidator.SimTelemetry> sims = simInspector.inspect();
        SimValidator.ValidationResult validation = SimValidator.resolveAndVerify(sims, profile, profile.simIdentityEpoch);
        if (!validation.ok) {
            throw new SequentialDispatchEngine.PreSendException(
                    validation.code,
                    validation.message,
                    "SIM_NOT_LOADED".equals(validation.code)
            );
        }
        if (validation.matchedSim.subId != subId) {
            throw new SequentialDispatchEngine.PreSendException(
                    "SUB_ID_MISMATCH",
                    "El subId verificado del perfil autorizado difiere del subId solicitado; prohibido fallback.",
                    false
            );
        }

        ArrayList<String> parts = smsSender.divideMessage(body);
        if (parts == null || parts.isEmpty()) {
            throw new SequentialDispatchEngine.PreSendException("EMPTY_SMS_PARTS", "No se pudieron dividir las partes del SMS.", false);
        }

        String correlationId = UUID.randomUUID().toString();
        long nowMs = System.currentTimeMillis();
        for (int i = 0; i < parts.size(); i++) {
            if (correlationStore != null
                    && !correlationStore.createCorrelation(correlationId, mensajeUuid, i, parts.size(), leaseToken, subId, nowMs)) {
                throw new SequentialDispatchEngine.PreSendException(
                        "CORRELATION_PERSIST_FAILED",
                        "No fue posible persistir la correlación de callbacks antes de invocar la radio.",
                        false
                );
            }
        }

        if (parts.size() == 1) {
            PendingIntent sentPi = buildPendingIntent(ACTION_SMS_SENT, correlationId, mensajeUuid, 0);
            PendingIntent delivPi = buildPendingIntent(ACTION_SMS_DELIVERED, correlationId, mensajeUuid, 0);
            smsSender.sendSingle(subId, destinationE164, parts.get(0), sentPi, delivPi);
        } else {
            ArrayList<PendingIntent> sentIntents = new ArrayList<>(parts.size());
            ArrayList<PendingIntent> delivIntents = new ArrayList<>(parts.size());
            for (int i = 0; i < parts.size(); i++) {
                sentIntents.add(buildPendingIntent(ACTION_SMS_SENT, correlationId, mensajeUuid, i));
                delivIntents.add(buildPendingIntent(ACTION_SMS_DELIVERED, correlationId, mensajeUuid, i));
            }
            smsSender.sendMultipart(subId, destinationE164, parts, sentIntents, delivIntents);
        }
    }

    public static CallbackOutcome evaluateSentCallback(int resultCode) {
        return resultCode == Activity.RESULT_OK ? CallbackOutcome.SENT_OK : CallbackOutcome.SENT_FAILED;
    }

    public static CallbackOutcome evaluateDeliveredCallback(Integer resultCode) {
        if (resultCode == null) return CallbackOutcome.UNCERTAIN_CALLBACK_TIMEOUT;
        return resultCode == Activity.RESULT_OK ? CallbackOutcome.DELIVERED_OK : CallbackOutcome.DELIVERED_FAILED;
    }

    PendingIntent buildPendingIntent(String action, String correlationId, String mensajeUuid, int partIndex) {
        if (appContext == null) return null;
        Intent intent = buildCallbackIntent(appContext, action, correlationId, mensajeUuid, partIndex);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        int reqCode = (correlationId + ":" + action + ":" + partIndex).hashCode();
        return PendingIntent.getBroadcast(appContext, reqCode, intent, flags);
    }

    static Intent buildCallbackIntent(Context context, String action, String correlationId,
                                      String mensajeUuid, int partIndex) {
        Intent intent = new Intent(action);
        intent.setPackage(context.getPackageName());
        // Componente explícito (1N-W): en API 37 el framework no entrega el
        // broadcast implícito al receiver interno no exportado declarado en
        // manifest; el explícito sí llega a SmsCallbackReceiver.
        intent.setComponent(new ComponentName(context, SmsCallbackReceiver.class));
        intent.setData(Uri.parse("gateway-sms://callback/" + correlationId + "/" + partIndex));
        intent.putExtra("correlation_id", correlationId);
        intent.putExtra("mensaje_uuid", mensajeUuid);
        intent.putExtra("part_index", partIndex);
        return intent;
    }

    private static class SystemSmsSender implements SmsSender {
        private final Context ctx;

        SystemSmsSender(Context ctx) {
            this.ctx = ctx;
        }

        private SmsManager getManagerForSub(int subId) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                SmsManager base = ctx.getSystemService(SmsManager.class);
                return base != null ? base.createForSubscriptionId(subId) : SmsManager.getSmsManagerForSubscriptionId(subId);
            }
            return SmsManager.getSmsManagerForSubscriptionId(subId);
        }

        @Override
        public ArrayList<String> divideMessage(String body) {
            return SmsManager.getDefault().divideMessage(body);
        }

        @Override
        public void sendSingle(int subId, String destinationE164, String body, PendingIntent sentIntent, PendingIntent deliveredIntent) {
            getManagerForSub(subId).sendTextMessage(destinationE164, null, body, sentIntent, deliveredIntent);
        }

        @Override
        public void sendMultipart(int subId, String destinationE164, ArrayList<String> parts, ArrayList<PendingIntent> sentIntents, ArrayList<PendingIntent> deliveredIntents) {
            getManagerForSub(subId).sendMultipartTextMessage(destinationE164, null, parts, sentIntents, deliveredIntents);
        }
    }
}
