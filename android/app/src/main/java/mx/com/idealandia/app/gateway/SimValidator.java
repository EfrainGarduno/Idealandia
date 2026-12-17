package mx.com.idealandia.app.gateway;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.telephony.SubscriptionInfo;
import android.telephony.SubscriptionManager;
import android.telephony.TelephonyManager;

import androidx.core.content.ContextCompat;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Validador estricto de identidad SIM física BAIT mediante CARD_ID y atributos complementarios.
 * Nunca utiliza GANE eSIM como alternativa, nunca confunde subId con identidad permanente
 * y nunca identifica solo por operador o MCC/MNC.
 */
public class SimValidator {

    public static class SimTelemetry {
        public int slotIndex = -1;
        public int carrierId = -1;
        public int subId = -1;
        public int cardId = -1;
        public String carrier;
        public String displayName;
        public String mcc;
        public String mnc;
        public String mccMnc;
        public boolean isEmbedded;
        public boolean loaded;
        public String simState;

        public JSONObject toSanitizedJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("slotIndex", slotIndex);
                o.put("carrierId", carrierId);
                o.put("subId", subId);
                o.put("cardId", cardId);
                o.put("carrier", carrier != null ? carrier : "");
                o.put("displayName", displayName != null ? displayName : "");
                o.put("mcc", mcc != null ? mcc : "");
                o.put("mnc", mnc != null ? mnc : "");
                o.put("mccMnc", mccMnc != null ? mccMnc : "");
                o.put("isEmbedded", isEmbedded);
                o.put("loaded", loaded);
                o.put("simState", simState != null ? simState : "");
            } catch (Exception ignored) {
            }
            return o;
        }
    }

    public static class AuthorizedSimProfile {
        public String identityMode = "UNVERIFIED";
        public int simIdentityEpoch = 0;
        public int cardId = -1;
        public boolean isEmbedded = false;
        public int carrierId = -1;
        public String mcc;
        public String mnc;
        public String mccMnc;
        public int slotIndex = -1;
        public int subId = -1;
        public boolean requiresRevalidation = false;

        public static AuthorizedSimProfile fromJson(JSONObject obj) {
            if (obj == null) return null;
            AuthorizedSimProfile p = new AuthorizedSimProfile();
            p.identityMode = obj.optString("identity_mode", "UNVERIFIED");
            p.simIdentityEpoch = obj.optInt("sim_identity_epoch", 0);
            p.cardId = obj.optInt("card_id", -1);
            p.isEmbedded = obj.optBoolean("is_embedded", false);
            p.carrierId = obj.optInt("carrier_id", -1);
            p.mcc = obj.optString("mcc", null);
            p.mnc = obj.optString("mnc", null);
            p.mccMnc = obj.optString("mcc_mnc", null);
            p.slotIndex = obj.optInt("slot_index", -1);
            p.subId = obj.optInt("sub_id", -1);
            p.requiresRevalidation = obj.optBoolean("requires_revalidation", false);
            return p;
        }

        public static AuthorizedSimProfile fromApiJson(JSONObject obj) {
            if (obj == null) return null;
            AuthorizedSimProfile p = new AuthorizedSimProfile();
            p.identityMode = obj.optString("sim_identity_mode", "UNVERIFIED");
            p.simIdentityEpoch = obj.optInt("sim_identity_epoch", 0);
            p.cardId = obj.optInt("sim_card_id", -1);
            p.isEmbedded = obj.optBoolean("sim_is_embedded", false);
            p.carrierId = obj.optInt("sim_carrier_id", -1);
            p.mcc = nullableString(obj, "sim_mcc");
            p.mnc = nullableString(obj, "sim_mnc");
            p.mccMnc = nullableString(obj, "sim_mcc_mnc");
            p.slotIndex = obj.optInt("sim_slot_index", -1);
            p.subId = -1;
            p.requiresRevalidation = obj.optBoolean("requires_revalidation", false);
            return p;
        }

        private static String nullableString(JSONObject obj, String key) {
            if (obj == null || !obj.has(key) || obj.isNull(key)) return null;
            String value = obj.optString(key, null);
            return value != null && value.isEmpty() ? null : value;
        }
    }

    public static class ValidationResult {
        public final boolean ok;
        public final String code;
        public final String message;
        public final SimTelemetry matchedSim;

        public ValidationResult(boolean ok, String code, String message, SimTelemetry matchedSim) {
            this.ok = ok;
            this.code = code;
            this.message = message;
            this.matchedSim = matchedSim;
        }
    }

    /**
     * Evalúa una lista de SIMs observadas contra el perfil autorizado sellado.
     * Método puro y determinista para pruebas unitarias JVM y ejecución en dispositivo.
     */
    public static ValidationResult resolveAndVerify(
            List<SimTelemetry> activeSims,
            AuthorizedSimProfile expected,
            int currentDeviceEpoch
    ) {
        if (expected == null || "UNVERIFIED".equalsIgnoreCase(expected.identityMode)) {
            return new ValidationResult(false, "SIM_IDENTITY_UNVERIFIED", "La identidad SIM no ha sido autorizada.", null);
        }
        if (expected.requiresRevalidation) {
            return new ValidationResult(false, "SIM_REVALIDATION_REQUIRED", "La SIM requiere revalidación administrativa.", null);
        }
        if (expected.simIdentityEpoch != currentDeviceEpoch) {
            return new ValidationResult(false, "SIM_EPOCH_MISMATCH", "Discrepancia de epoch entre dispositivo y perfil SIM.", null);
        }
        if (expected.isEmbedded) {
            return new ValidationResult(false, "SIM_EMBEDDED_REJECTED", "eSIM prohibida como perfil autorizado.", null);
        }
        if (activeSims == null || activeSims.isEmpty()) {
            return new ValidationResult(false, "SIM_TELEMETRY_REQUIRED", "No hay suscripciones SIM activas.", null);
        }

        List<SimTelemetry> physicalCandidates = new ArrayList<>();
        for (SimTelemetry s : activeSims) {
            if (s != null && !s.isEmbedded) {
                physicalCandidates.add(s);
            }
        }
        if (physicalCandidates.isEmpty()) {
            return new ValidationResult(false, "SIM_EMBEDDED_REJECTED", "Solo hay eSIM disponible; GANE/eSIM nunca es fallback.", null);
        }

        List<SimTelemetry> exactMatches = new ArrayList<>();
        String lastFailureCode = "SIM_IDENTITY_UNVERIFIED";
        String lastFailureMsg = "Ninguna SIM física coincide con la huella autorizada.";

        for (SimTelemetry s : physicalCandidates) {
            if (!s.loaded) {
                lastFailureCode = "SIM_NOT_LOADED";
                lastFailureMsg = "La SIM física no está en estado READY/LOADED.";
                continue;
            }
            if ("CARD_ID".equalsIgnoreCase(expected.identityMode)) {
                if (s.cardId < 0) {
                    lastFailureCode = "CARD_ID_UNAVAILABLE";
                    lastFailureMsg = "cardId no disponible (< 0).";
                    continue;
                }
                if (s.cardId != expected.cardId) {
                    lastFailureCode = "SIM_CARD_ID_MISMATCH";
                    lastFailureMsg = "El cardId observado (" + s.cardId + ") no coincide con el autorizado (" + expected.cardId + ").";
                    continue;
                }
            }
            if (s.carrierId != expected.carrierId) {
                lastFailureCode = "SIM_CARRIER_MISMATCH";
                lastFailureMsg = "carrierId distinto al autorizado.";
                continue;
            }
            if (expected.mccMnc != null && !expected.mccMnc.equals(s.mccMnc)) {
                lastFailureCode = "SIM_MCC_MNC_MISMATCH";
                lastFailureMsg = "MCC/MNC distinto al autorizado.";
                continue;
            }
            if (s.slotIndex != expected.slotIndex) {
                lastFailureCode = "SIM_SLOT_MISMATCH";
                lastFailureMsg = "slotIndex distinto al autorizado.";
                continue;
            }
            exactMatches.add(s);
        }

        if (exactMatches.size() == 1) {
            SimTelemetry matched = exactMatches.get(0);
            String okCode = (expected.subId > 0 && matched.subId != expected.subId)
                    ? "OK_SUB_ID_UPDATED"
                    : "OK";
            return new ValidationResult(true, okCode, "SIM física BAIT verificada.", matched);
        }
        if (exactMatches.size() > 1) {
            return new ValidationResult(false, "SIM_AMBIGUOUS", "Múltiples SIMs coinciden; despacho bloqueado.", null);
        }
        return new ValidationResult(false, lastFailureCode, lastFailureMsg, null);
    }

    @SuppressLint("MissingPermission")
    public static List<SimTelemetry> inspectFromSystem(Context context) {
        List<SimTelemetry> out = new ArrayList<>();
        if (context == null) return out;
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_PHONE_STATE) != PackageManager.PERMISSION_GRANTED) {
            return out;
        }
        SubscriptionManager sm = context.getSystemService(SubscriptionManager.class);
        TelephonyManager baseTm = context.getSystemService(TelephonyManager.class);
        if (sm == null) return out;

        List<SubscriptionInfo> list = sm.getActiveSubscriptionInfoList();
        if (list == null) return out;

        for (SubscriptionInfo info : list) {
            SimTelemetry t = new SimTelemetry();
            t.subId = info.getSubscriptionId();
            t.slotIndex = info.getSimSlotIndex();
            t.isEmbedded = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && info.isEmbedded();
            t.carrierId = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? info.getCarrierId() : -1;
            t.cardId = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? info.getCardId() : -1;
            t.carrier = info.getCarrierName() != null ? info.getCarrierName().toString() : "";
            t.displayName = info.getDisplayName() != null ? info.getDisplayName().toString() : "";
            t.mcc = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? info.getMccString() : String.valueOf(info.getMcc());
            t.mnc = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? info.getMncString() : String.valueOf(info.getMnc());
            t.mccMnc = (t.mcc != null && t.mnc != null) ? (t.mcc + t.mnc) : "";
            int st = TelephonyManager.SIM_STATE_UNKNOWN;
            if (baseTm != null) {
                st = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                        ? baseTm.getSimState(t.slotIndex)
                        : baseTm.createForSubscriptionId(t.subId).getSimState();
            }
            t.loaded = (st == TelephonyManager.SIM_STATE_READY || st == 10);
            t.simState = (st == TelephonyManager.SIM_STATE_READY) ? "READY" : (st == 10 ? "LOADED" : "STATE_" + st);
            out.add(t);
        }
        return out;
    }
}
