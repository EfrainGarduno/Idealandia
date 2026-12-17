package mx.com.idealandia.app.gateway;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.database.sqlite.SQLiteException;
import android.util.Log;

/**
 * Receptor explícito de callbacks SENT/DELIVERED del propio Gateway SMS.
 * No depende de que la actividad o el plugin Capacitor estén vivos: delega en
 * SmsCallbackHandler, que resuelve la correlación persistida en SQLite.
 * Registrado con exported=false; solo los PendingIntent de la propia app lo activan.
 */
public class SmsCallbackReceiver extends BroadcastReceiver {

    private static final String TAG = "GWCallback";

    static String classify(Throwable t) {
        if (t instanceof SQLiteException) return "SQLITE_ERROR";
        if (t instanceof SecurityException) return "PERMISSION_ERROR";
        return "UNEXPECTED_ERROR";
    }

    static String formatDiagnostic(SmsCallbackHandler.HandlerResult r) {
        if (r == null) {
            return "gw_callback kind=UNKNOWN resultCode=0 partIndex=-1 correlationPresent=false"
                    + " correlationRecovered=false callbackPersisted=false reportEnqueued=false"
                    + " handled=false code=NO_RESULT dispatchState=- errorKind=UNEXPECTED_ERROR";
        }
        String kind = "SENT".equals(r.kind) || "DELIVERED".equals(r.kind) ? r.kind : "UNKNOWN";
        int shownPart = (r.partIndex != null && r.partIndex >= 0 && r.partIndex <= 999) ? r.partIndex : -1;
        String state = (r.dispatchState != null && r.dispatchState.matches("[A-Z_]+")) ? r.dispatchState : "-";
        String code = (r.code != null && r.code.matches("[A-Z0-9_]+")) ? r.code : "UNKNOWN_CODE";
        String err = (r.errorKind != null && r.errorKind.matches("[A-Z_]+")) ? r.errorKind : "NONE";
        return "gw_callback kind=" + kind
                + " resultCode=" + r.resultCode
                + " partIndex=" + shownPart
                + " correlationPresent=" + r.correlationPresent
                + " correlationRecovered=" + r.correlationRecovered
                + " callbackPersisted=" + r.callbackPersisted
                + " reportEnqueued=" + r.reportEnqueued
                + " handled=" + r.handled
                + " code=" + code
                + " dispatchState=" + state
                + " errorKind=" + err;
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null || intent.getAction() == null) return;
        String kind;
        if (AndroidSmsTransport.ACTION_SMS_SENT.equals(intent.getAction())) {
            kind = "SENT";
        } else if (AndroidSmsTransport.ACTION_SMS_DELIVERED.equals(intent.getAction())) {
            kind = "DELIVERED";
        } else {
            return;
        }
        String correlationId = intent.getStringExtra("correlation_id");
        boolean correlationPresent = correlationId != null && !correlationId.isEmpty();
        int partIndex = intent.getIntExtra("part_index", -1);
        Integer part = partIndex >= 0 ? partIndex : null;
        int resultCode = getResultCode();
        try {
            SmsCallbackHandler.HandlerResult result = SmsCallbackHandler.handle(
                    context, kind, correlationId, part, resultCode, System.currentTimeMillis());
            String line = formatDiagnostic(result);
            if (result != null && !result.handled) {
                Log.w(TAG, line);
            } else {
                Log.i(TAG, line);
            }
        } catch (Exception e) {
            int shownPart = (partIndex >= 0 && partIndex <= 999) ? partIndex : -1;
            Log.w(TAG, "gw_callback kind=" + kind
                    + " resultCode=" + resultCode
                    + " partIndex=" + shownPart
                    + " correlationPresent=" + correlationPresent
                    + " correlationRecovered=false callbackPersisted=false reportEnqueued=false"
                    + " handled=false code=CALLBACK_HANDLER_ERROR dispatchState=- errorKind=" + classify(e));
        }
    }
}
