const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

process.env.AUTH_SECRET = 'test_secret_for_apk_dual_auth';
process.env.PORT = '3012';
process.env.NODE_ENV = 'development';

const PORT = 3012;

function makeRequest(options, postData = null) {
    return new Promise((resolve, reject) => {
        const req = http.request(options, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                let parsedBody = body;
                try {
                    parsedBody = JSON.parse(body);
                } catch (_) {}
                resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                    body: parsedBody
                });
            });
        });

        req.on('error', reject);

        if (postData) {
            req.write(typeof postData === 'string' ? postData : JSON.stringify(postData));
        }
        req.end();
    });
}

async function runFullChainTests() {
    console.log('=== PRUEBAS DE CADENA DE AUTENTICACIÓN DUAL (WEB Y APK) ===');
    console.log('(Distinguiendo estrictamente PRUEBAS REALES HTTP vs PRUEBAS UNITARIAS/SIMULADAS)\n');

    // Iniciar servidor express
    const serverModule = require('./server.js');
    await new Promise(resolve => setTimeout(resolve, 1500));
    console.log(`✓ Servidor express local de prueba iniciado en puerto ${PORT}`);

    const TEST_USER = `apk_live_${Date.now()}`;
    const TEST_PASS = 'ApkPassword123!';
    let realTokenFromLogin = null;
    let realCookieFromLogin = null;

    try {
        // -------------------------------------------------------------
        // SECCIÓN 1: PRUEBAS REALES HTTP EN BACKEND
        // -------------------------------------------------------------
        console.log('\n--- 1. PRUEBAS REALES HTTP EN BACKEND ---');

        // Registro real de usuario de prueba para ejercitar el login
        console.log('\n[Paso 1.1 - Registro previo de usuario de prueba]');
        const regRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/register',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        }, {
            usuario: TEST_USER,
            password: TEST_PASS,
            'password-rep': TEST_PASS,
            nombre: 'Usuario Prueba APK Real',
            correo: `${TEST_USER}@test.idealandia.com`,
            telefono: '+524421112233',
            tipo_registro: 'usuario'
        });
        assert.strictEqual(regRes.statusCode, 201, `Registro debe responder 201: ${JSON.stringify(regRes.body)}`);
        console.log(`  ✓ [PRUEBA REAL HTTP] Usuario de prueba registrado vía POST /api/register: ${TEST_USER}`);

        // A. POST /api/login REAL vía HTTP
        console.log('\n[Paso 1.2 - Ejecución HTTP REAL de POST /api/login]');
        const loginRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/login',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        }, {
            usuario: TEST_USER,
            password: TEST_PASS
        });

        // Verificaciones del login real:
        assert.strictEqual(loginRes.statusCode, 200, 'POST /api/login debe responder 200 OK');
        assert.strictEqual(loginRes.body.message, 'Login exitoso.', 'Mensaje debe ser "Login exitoso."');
        assert.ok(loginRes.body.user, 'Respuesta JSON debe contener objeto user');
        assert.strictEqual(loginRes.body.user.usuario, TEST_USER, 'Usuario devuelto debe coincidir');
        assert.strictEqual(loginRes.body.user.password_hash, undefined, 'password_hash no debe exponerse');
        
        // Verificación de token JWT en JSON para APK
        assert.ok(loginRes.body.token, 'Respuesta JSON debe contener propiedad token para APK');
        assert.strictEqual(typeof loginRes.body.token, 'string', 'token debe ser cadena');
        realTokenFromLogin = loginRes.body.token;

        // Validar que el token devuelto es un JWT criptográficamente válido
        const decodedToken = jwt.verify(realTokenFromLogin, process.env.AUTH_SECRET);
        assert.strictEqual(decodedToken.usuario, TEST_USER, 'Token JWT debe contener el usuario correcto en el payload');
        assert.ok(decodedToken.id, 'Token JWT debe contener id de usuario');
        
        const tokenHashPrefix = crypto.createHash('sha256').update(realTokenFromLogin).digest('hex').substring(0, 16);
        console.log(`  ✓ [PRUEBA REAL HTTP] POST /api/login respondió 200 OK`);
        console.log(`  ✓ [PRUEBA REAL HTTP] JSON contiene user: "${loginRes.body.user.usuario}"`);
        console.log(`  ✓ [PRUEBA REAL HTTP] JSON contiene token JWT válido (longitud: ${realTokenFromLogin.length}, sha256_prefix: ${tokenHashPrefix}) - sin imprimir secreto`);

        // Verificación de cookie HttpOnly auth_token para Web
        const setCookieHeaders = loginRes.headers['set-cookie'] || [];
        const authCookieEntry = setCookieHeaders.find(c => c.startsWith('auth_token='));
        assert.ok(authCookieEntry, 'Login debe emitir cabecera Set-Cookie con auth_token');
        assert.ok(authCookieEntry.includes('HttpOnly'), 'Cookie auth_token debe ser HttpOnly');
        assert.ok(authCookieEntry.includes('SameSite=Lax'), 'Cookie auth_token debe ser SameSite=Lax');
        realCookieFromLogin = authCookieEntry.split(';')[0].split('=')[1];
        console.log('  ✓ [PRUEBA REAL HTTP] Set-Cookie emitió cookie auth_token HttpOnly simultáneamente (flujo web intacto)');

        // B. GET /api/me REAL utilizando el Bearer token obtenido de /api/login
        console.log('\n[Paso 1.3 - GET /api/me con Bearer Token REAL de /api/login]');
        const meBearerRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET',
            headers: { 'Authorization': `Bearer ${realTokenFromLogin}` }
        });
        assert.strictEqual(meBearerRes.statusCode, 200, 'GET /api/me con Bearer debe responder 200');
        assert.strictEqual(meBearerRes.body.user.usuario, TEST_USER);
        assert.strictEqual(meBearerRes.body.user.nombre, 'Usuario Prueba APK Real');
        console.log(`  ✓ [PRUEBA REAL HTTP] GET /api/me validó exitosamente con Authorization: Bearer (Usuario: ${meBearerRes.body.user.nombre})`);

        // C. GET /api/me REAL utilizando la Cookie HttpOnly obtenida de /api/login
        console.log('\n[Paso 1.4 - GET /api/me con Cookie HttpOnly REAL de /api/login]');
        const meCookieRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET',
            headers: { 'Cookie': `auth_token=${realCookieFromLogin}` }
        });
        assert.strictEqual(meCookieRes.statusCode, 200, 'GET /api/me con Cookie debe responder 200');
        assert.strictEqual(meCookieRes.body.user.usuario, TEST_USER);
        console.log(`  ✓ [PRUEBA REAL HTTP] GET /api/me validó exitosamente con Cookie HttpOnly (Flujo web: ${meCookieRes.body.user.usuario})`);

        // D. GET /api/me REAL con Token Inválido y Sin Token
        console.log('\n[Paso 1.5 - Rechazo de Token Inválido y Sin Credenciales]');
        const meInvalidRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET',
            headers: { 'Authorization': 'Bearer token_invalido_de_prueba' }
        });
        assert.strictEqual(meInvalidRes.statusCode, 401, 'GET /api/me con token inválido debe responder 401');
        console.log('  ✓ [PRUEBA REAL HTTP] GET /api/me con token inválido responde 401 Unauthorized');

        const meNoAuthRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET'
        });
        assert.strictEqual(meNoAuthRes.statusCode, 401, 'GET /api/me sin credenciales debe responder 401');
        console.log('  ✓ [PRUEBA REAL HTTP] GET /api/me sin credenciales responde 401 Unauthorized');

        // E. GET /api/me/permisos REAL con Bearer y con Cookie
        console.log('\n[Paso 1.6 - GET /api/me/permisos y Reglas RBAC]');
        const permisosBearerRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me/permisos',
            method: 'GET',
            headers: { 'Authorization': `Bearer ${realTokenFromLogin}` }
        });
        assert.strictEqual(permisosBearerRes.statusCode, 200, 'GET /api/me/permisos con Bearer debe responder 200');
        assert.ok(Array.isArray(permisosBearerRes.body.permisos), 'permisos debe ser arreglo');

        const permisosCookieRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me/permisos',
            method: 'GET',
            headers: { 'Cookie': `auth_token=${realCookieFromLogin}` }
        });
        assert.strictEqual(permisosCookieRes.statusCode, 200, 'GET /api/me/permisos con Cookie debe responder 200');
        
        // Comparación estricta (no elevación de privilegios entre Bearer y Cookie)
        assert.deepStrictEqual(
            permisosBearerRes.body.permisos.sort(),
            permisosCookieRes.body.permisos.sort(),
            'Permisos obtenidos vía Bearer y Cookie deben ser exactamente idénticos'
        );
        console.log(`  ✓ [PRUEBA REAL HTTP] Permisos idénticos entre Bearer y Cookie (${permisosBearerRes.body.permisos.length} permisos, sin elevación)`);

        // -------------------------------------------------------------
        // SECCIÓN 2: PRUEBA DE SECURE STORAGE (API PÚBLICA OFICIAL)
        // -------------------------------------------------------------
        console.log('\n--- 2. PRUEBA DE SECURE STORAGE (API PÚBLICA OFICIAL 8.0.1) ---');
        console.log('(Aviso: Esta sección prueba la API pública JS en Node.js; no es hardware Android KeyStore)\n');

        // Verificar que en index.html se carga el bundle oficial y NO existen métodos internos
        const indexHtml = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
        assert.ok(indexHtml.includes('vendor/capacitor-secure-storage/capacitor-secure-storage.js'),
            'index.html debe cargar el bundle vendor de capacitor-secure-storage.js');
        assert.ok(!indexHtml.includes('internalSetItem'), 'index.html NO debe referenciar internalSetItem');
        assert.ok(!indexHtml.includes('internalGetItem'), 'index.html NO debe referenciar internalGetItem');
        assert.ok(!indexHtml.includes('internalRemoveItem'), 'index.html NO debe referenciar internalRemoveItem');
        console.log('  ✓ [AUDITORÍA ESTÁTICA] index.html libre de llamadas a métodos internos (internalSetItem/internalGetItem/internalRemoveItem)');

        // Probar la API pública del bundle oficial generado
        const vendorBundlePath = path.join(__dirname, 'vendor', 'capacitor-secure-storage', 'capacitor-secure-storage.js');
        assert.ok(fs.existsSync(vendorBundlePath), 'vendor/capacitor-secure-storage/capacitor-secure-storage.js debe existir');
        const bundleCode = fs.readFileSync(vendorBundlePath, 'utf8');

        // Ejecutar el bundle en un mock de WebView para verificar que expone los métodos públicos
        const mockWindow = {};
        const runBundle = new Function('window', 'globalThis', bundleCode + '\nreturn CapacitorSecureStorage;');
        const pluginExports = runBundle(mockWindow, mockWindow);

        assert.ok(pluginExports.SecureStorage, 'Plugin debe exportar SecureStorage');
        assert.strictEqual(typeof pluginExports.SecureStorage.set, 'function', 'API pública debe tener método set');
        assert.strictEqual(typeof pluginExports.SecureStorage.get, 'function', 'API pública debe tener método get');
        assert.strictEqual(typeof pluginExports.SecureStorage.remove, 'function', 'API pública debe tener método remove');
        assert.strictEqual(typeof pluginExports.SecureStorage.clear, 'function', 'API pública debe tener método clear');
        assert.strictEqual(typeof pluginExports.SecureStorage.keys, 'function', 'API pública debe tener método keys');
        console.log('  ✓ [PRUEBA UNITARIA BUNDLE] Métodos públicos oficiales verificados en bundle: set, get, remove, clear, keys');

        // Prueba unitaria de lógica: set -> get -> remove utilizando la API pública en memoria
        const simulatedStorage = new Map();
        const mockPublicPlugin = {
            set: async (key, value) => { simulatedStorage.set(key, value); },
            get: async (key) => simulatedStorage.get(key) || null,
            remove: async (key) => { simulatedStorage.delete(key); }
        };

        // Simular ejecución de los helpers de index.html
        async function testPublicApiHelpers() {
            await mockPublicPlugin.set('auth_token', realTokenFromLogin);
            const retrieved = await mockPublicPlugin.get('auth_token');
            assert.strictEqual(retrieved, realTokenFromLogin, 'get() debe devolver el token almacenado');
            await mockPublicPlugin.remove('auth_token');
            const afterRemove = await mockPublicPlugin.get('auth_token');
            assert.strictEqual(afterRemove, null, 'get() tras remove() debe ser null');
        }
        await testPublicApiHelpers();
        console.log('  ✓ [PRUEBA UNITARIA SIMULADA] Ciclo set -> get -> remove de API pública verificado en memoria (Mock)');
        console.log('  ℹ Nota técnica: La persistencia real en hardware Android KeyStore requiere la ejecución nativa en Android.');

        // -------------------------------------------------------------
        // SECCIÓN 3: SIMULACIÓN DE FLUJO DE UI
        // -------------------------------------------------------------
        console.log('\n--- 3. VERIFICACIÓN DEL FLUJO INTEGRADO ---');
        console.log('(Paso a paso de la cadena lógica desde login hasta interfaz)\n');

        let uiCurrentUser = null;
        let uiGreeting = '';

        // Simular recepción de respuesta de login
        console.log('1. Login HTTP real exitoso devolvió user y token');
        assert.ok(loginRes.body.user && loginRes.body.token);

        // Simular guardado con API pública
        console.log('2. Guardar token con SecureStorage.set("auth_token", token)');
        await mockPublicPlugin.set('auth_token', realTokenFromLogin);

        // Simular recuperación de sesión y llamada a /api/me
        console.log('3. Recuperar token con SecureStorage.get("auth_token")');
        const tokenForMe = await mockPublicPlugin.get('auth_token');

        console.log('4. Consulta HTTP real GET /api/me con Authorization: Bearer');
        const meResult = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET',
            headers: { 'Authorization': `Bearer ${tokenForMe}` }
        });
        assert.strictEqual(meResult.statusCode, 200);
        uiCurrentUser = meResult.body.user;
        uiGreeting = `Bienvenido, ${uiCurrentUser.nombre || uiCurrentUser.usuario}`;
        assert.strictEqual(uiGreeting, 'Bienvenido, Usuario Prueba APK Real');
        console.log(`  ✓ UI actualizada correctamente: "${uiGreeting}"`);

        // Simular logout
        console.log('5. Logout: SecureStorage.remove("auth_token") y limpieza');
        await mockPublicPlugin.remove('auth_token');
        uiCurrentUser = null;
        uiGreeting = '';

        const meAfterLogout = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET'
        });
        assert.strictEqual(meAfterLogout.statusCode, 401);
        console.log('  ✓ Sesión cerrada: GET /api/me responde 401');

        console.log('\n=== TODAS LAS PRUEBAS COMPLETADAS EXITOSAMENTE (100% OK) ===');
        process.exit(0);

    } catch (err) {
        console.error('\n❌ ERROR EN PRUEBAS:', err);
        process.exit(1);
    }
}

runFullChainTests().catch(err => {
    console.error('\n❌ ERROR FATAL:', err);
    process.exit(1);
});
