package mx.com.idealandia.app.gateway;

import org.junit.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class GatewayNavigationAndUiTest {

    private static String readProjectFile(String relativeFromAndroidOrRoot) throws IOException {
        Path p1 = Paths.get(relativeFromAndroidOrRoot);
        if (Files.exists(p1)) {
            return new String(Files.readAllBytes(p1), StandardCharsets.UTF_8);
        }
        Path p2 = Paths.get("..", relativeFromAndroidOrRoot);
        if (Files.exists(p2)) {
            return new String(Files.readAllBytes(p2), StandardCharsets.UTF_8);
        }
        throw new IOException("File not found: " + relativeFromAndroidOrRoot);
    }

    @Test
    public void apkJs_removesSimulatedQrAndSeparatesGatewayMenus() throws IOException {
        String androidApkJs = readProjectFile("app/src/main/assets/public/apk.js");
        String wwwApkJs = readProjectFile("../www/apk.js");

        for (String content : new String[]{androidApkJs, wwwApkJs}) {
            assertFalse("Probar lector QR (simulado) must not appear in menu", content.contains("Probar lector QR"));
            assertFalse("sim=1 must not appear in menu", content.contains("sim=1"));
            assertFalse("apk-gateway-enroll-sim-item must be removed", content.contains("apk-gateway-enroll-sim-item"));
            assertTrue("Enrolar Gateway menu item must exist", content.contains("gateway-enroll.html"));
            assertTrue("Gateway SMS menu item must exist", content.contains("gateway-sms.html"));
        }
    }

    @Test
    public void gatewayEnrollHtml_hasBackButtonAndNoOperationalButtonsOrSimMode() throws IOException {
        String html = readProjectFile("app/src/main/assets/public/gateway-enroll.html");

        assertTrue("Must have Volver a Idealandia button", html.contains("btn-back-idealandia") && html.contains("Volver a Idealandia"));
        assertTrue("Must navigate back to index.html", html.contains("index.html"));
        assertFalse("Must not expose sim=1 in production UI", html.contains("sim=1"));
        assertFalse("Must not contain SEND_SMS button", html.contains("btn-send-sms-perm"));
        assertFalse("Must not contain dispatch button", html.contains("btn-run-dispatch"));
    }

    @Test
    public void gatewaySmsHtml_isIndependentAndDoesNotAutoTriggerPermissionsOrDispatch() throws IOException {
        String html = readProjectFile("app/src/main/assets/public/gateway-sms.html");

        assertTrue("Must have Volver a Idealandia button", html.contains("btn-back-idealandia") && html.contains("Volver a Idealandia"));
        assertTrue("Must have explicit SEND_SMS button", html.contains("btn-send-sms-perm"));
        assertTrue("Must have explicit dispatch button", html.contains("btn-run-dispatch"));
        assertTrue("Must load read-only status", html.contains("getStatus"));
        assertFalse("Must not auto-call requestSendSmsPermission outside click listener",
                html.replaceAll("\\s+", " ").contains("loadReadOnlyStatus(); window.GatewayQrEnroll.requestSendSmsPermission"));
    }

    @Test
    public void mainActivity_handlesAndroidBackNavigationWithinIdealandia() throws IOException {
        String java = readProjectFile("app/src/main/java/mx/com/idealandia/app/MainActivity.java");

        assertTrue("Must register OnBackPressedCallback", java.contains("OnBackPressedCallback"));
        assertTrue("Must check webView.canGoBack()", java.contains("webView.canGoBack()"));
        assertTrue("Must fallback to index.html from gateway pages", java.contains("index.html"));
    }

    @Test
    public void gatewayEnrollJs_preservesInternalSimulatedDebugOnlyForDevTests() throws IOException {
        String js = readProjectFile("app/src/main/assets/public/gateway-enroll.js");
        assertTrue("Internal simulatedDebugOnly parameter must be preserved for dev tests", js.contains("simulatedDebugOnly"));
    }

    @Test
    public void gatewayConfigStore_exposesSafePublicStatusWithApiBaseUrlAndNoSecrets() throws IOException {
        String java = readProjectFile("app/src/main/java/mx/com/idealandia/app/gateway/GatewayConfigStore.java");
        int start = java.indexOf("public synchronized JSONObject getSafePublicStatus()");
        int end = java.indexOf("public synchronized void clearAll()");
        String method = java.substring(start, end);

        assertTrue("Must expose apiBaseUrl", method.contains("\"apiBaseUrl\""));
        assertTrue("Must read api_base_url", method.contains("\"api_base_url\""));
        assertTrue("Must check cfg == null", method.contains("cfg == null"));
        assertFalse("Must never put device_secret in public status", method.contains("out.put(\"device_secret\""));
        assertFalse("Must never put deviceSecret in public status", method.contains("out.put(\"deviceSecret\""));
    }

    @Test
    public void gatewaySmsHtml_mapsExactSafePublicStatusFields() throws IOException {
        String html = readProjectFile("app/src/main/assets/public/gateway-sms.html");

        assertTrue("Must use hasCredentials", html.contains("st.hasCredentials"));
        assertTrue("Must use deviceUuid", html.contains("st.deviceUuid"));
        assertTrue("Must use apiBaseUrl", html.contains("st.apiBaseUrl"));
        assertTrue("Must use sendSmsGranted", html.contains("st.sendSmsGranted"));
        assertTrue("Must use readPhoneStateGranted", html.contains("st.readPhoneStateGranted"));
        assertTrue("Must label endpoint as Endpoint configurado", html.contains("Endpoint configurado"));
        assertFalse("Must not derive authorized SIM from local sealed snapshot", html.contains("st.hasAuthorizedSim"));
        assertFalse("Must not use stale identityMode from local status", html.contains("st.identityMode"));
        assertFalse("Must not use stale simIdentityEpoch from local status", html.contains("st.simIdentityEpoch"));
        assertFalse("Must not use stale st.enrolled", html.contains("st.enrolled"));
        assertFalse("Must not use stale st.simValidated", html.contains("st.simValidated"));
    }

    @Test
    public void gatewaySmsHtml_separatesPhysicalAuthorizedAndConnectivity() throws IOException {
        String html = readProjectFile("app/src/main/assets/public/gateway-sms.html");

        assertTrue("Must separate physical SIM card", html.contains("A. SIM física detectada"));
        assertTrue("Must separate backend authorized SIM card", html.contains("B. Identidad SIM autorizada"));
        assertTrue("Must separate HTTPS connectivity card", html.contains("C. Conectividad HTTPS"));
        assertTrue("Must have explicit READ_PHONE_STATE button", html.contains("btn-phone-state-perm"));
        assertTrue("Must label READ_PHONE_STATE button", html.contains("Solicitar permiso de lectura telefónica"));
        assertTrue("Must read physical SIM locally", html.contains("inspectSimTelemetry"));
        assertTrue("Must query backend authorized SIM via enroll helper", html.contains("getAuthorizedSim"));
        assertTrue("Must show honest connectivity note", html.contains("Tener una URL configurada no significa estar conectado"));
        assertTrue("Must show not-checked state before query", html.contains("No comprobado"));
        assertFalse("Must not claim local storage has no authorized SIM as backend truth", html.contains("Sin identidad SIM registrada"));
        assertFalse("Must not use JavaScript fetch with a device token", html.contains("fetch("));
    }

    @Test
    public void gatewaySmsHtml_doesNotAutoRequestPhoneStatePermission() throws IOException {
        String html = readProjectFile("app/src/main/assets/public/gateway-sms.html");
        String compact = html.replaceAll("\\s+", " ");

        assertTrue("Phone-state request must be wired to the explicit button",
                html.contains("btnPhoneStatePerm.addEventListener"));
        assertFalse("Must not auto-call requestReadPhoneState on load",
                compact.contains("loadReadOnlyStatus(); window.GatewayQrEnroll.requestReadPhoneState"));
    }

    @Test
    public void gatewaySmsPlugin_usesRuntimePermissionAndReadOnlyGet() throws IOException {
        String java = readProjectFile("app/src/main/java/mx/com/idealandia/app/gateway/GatewaySmsPlugin.java");

        assertTrue("Must check runtime permission via ContextCompat", java.contains("ContextCompat.checkSelfPermission"));
        assertTrue("Must report real READ_PHONE_STATE runtime state",
                java.contains("isAndroidPermissionGranted(Manifest.permission.READ_PHONE_STATE)"));
        assertTrue("Must expose getAuthorizedSim to JS", java.contains("public void getAuthorizedSim(PluginCall call)"));
        assertTrue("Must delegate to the read-only GET client method", java.contains("client.getAuthorizedSim()"));

        int start = java.indexOf("public void getAuthorizedSim(PluginCall call)");
        int end = java.indexOf("private static String describeConnectivity");
        String section = java.substring(start, end);
        assertFalse("Read-only query must not persist config", section.contains("saveConfig"));
        assertFalse("Read-only query must not clear credentials", section.contains("clearAll"));
        assertFalse("Read-only query must not write sealed_authorized_sim", section.contains("put(\"sealed_authorized_sim\""));
    }

    @Test
    public void gatewayApiClient_getAuthorizedSimIsReadOnlyGet() throws IOException {
        String java = readProjectFile("app/src/main/java/mx/com/idealandia/app/gateway/GatewayApiClient.java");

        int start = java.indexOf("public ApiResult getAuthorizedSim()");
        int start2 = java.indexOf("private volatile String harnessTestToken");
        String method = java.substring(start, start2);
        assertTrue("getAuthorizedSim must delegate to getAuthenticated", method.contains("getAuthenticated"));
        assertTrue("Must target the authorized-sim endpoint", method.contains("/api/gateway/sms/authorized-sim"));

        int gStart = java.indexOf("private ApiResult getAuthenticated(String path)");
        int gEnd = java.indexOf("private static boolean isTlsFailure");
        String getSection = java.substring(gStart, gEnd);
        assertTrue("getAuthenticated must use transport.get", getSection.contains("transport.get("));
        assertFalse("getAuthenticated must not POST", getSection.contains("transport.post("));
        // F10.3/H-01: a diferencia del contrato anterior, GET sí limpia
        // credenciales, pero solo ante 403 GATEWAY_REVOKED explícito.
        assertTrue("getAuthenticated must clear credentials only on explicit GATEWAY_REVOKED",
                getSection.contains("store.clearAll()")
                        && getSection.contains("GATEWAY_REVOKED")
                        && getSection.contains("resp.statusCode == 403"));
        assertFalse("getAuthenticated must not persist config", getSection.contains("saveConfig"));
        assertTrue("Default transport must issue a real GET", java.contains("setRequestMethod(\"GET\")"));
    }

    @Test
    public void gatewayAndroidDebugTls_trustsOnlyDevCaForLoopbackAndNoPermissiveTrustManager() throws IOException {
        String plugin = readProjectFile("app/src/main/java/mx/com/idealandia/app/gateway/GatewaySmsPlugin.java");
        assertFalse("Plugin must not install a custom trust manager", plugin.contains("X509TrustManager"));
        assertFalse("Plugin must not accept any server certificate", plugin.contains("checkServerTrusted"));
        assertFalse("Plugin must not override hostname verification", plugin.contains("setHostnameVerifier"));
        assertFalse("Plugin must not override the platform SSL socket factory", plugin.contains("setSSLSocketFactory"));
        assertFalse("Plugin must not build a permissive SSLContext", plugin.contains("new javax.net.ssl.SSLContext"));
        assertFalse("Plugin must not keep the debug loopback transport", plugin.contains("debugLoopbackTransport"));

        String debugConfig = readProjectFile("app/src/debug/res/xml/network_security_config.xml");
        assertTrue("Debug config must trust the dev CA resource", debugConfig.contains("@raw/dev_ca"));
        assertTrue("Debug config must scope the dev CA to loopback", debugConfig.contains(">127.0.0.1<"));
        assertTrue("Debug config must keep cleartext disabled", debugConfig.contains("cleartextTrafficPermitted=\"false\""));
        assertFalse("Debug config must not trust user-added arbitrary certificates", debugConfig.contains("src=\"user\""));

        String debugManifest = readProjectFile("app/src/debug/AndroidManifest.xml");
        assertTrue("Debug manifest must apply the network security config",
                debugManifest.contains("android:networkSecurityConfig=\"@xml/network_security_config\""));

        String mainManifest = readProjectFile("app/src/main/AndroidManifest.xml");
        assertFalse("Release/main manifest must not apply the dev network security config",
                mainManifest.contains("networkSecurityConfig"));

        String ca = readProjectFile("app/src/debug/res/raw/dev_ca.pem");
        assertTrue("Debug CA resource must be a public certificate", ca.contains("BEGIN CERTIFICATE"));
        assertFalse("Debug CA resource must never contain a private key", ca.contains("PRIVATE KEY"));

        String gradle = readProjectFile("app/build.gradle");
        assertFalse("Release build type must not be debuggable", gradle.contains("debuggable true"));
    }
}
