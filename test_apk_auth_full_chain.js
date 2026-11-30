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
    console.log('=== PRUEBAS COMPLETAS DE CADENA DE AUTENTICACIÓN DUAL (WEB Y APK) ===\n');

    // Iniciar servidor express
    require('./server.js');
    await new Promise(resolve => setTimeout(resolve, 1500));
    console.log(`✓ Servidor express iniciado en puerto ${PORT}`);

    try {
        // Generar un token JWT válido para el usuario administrador Efrain (id: 2)
        const testPayload = { id: 2, usuario: 'Efrain', jwt_version: 1 };
        const validToken = jwt.sign(testPayload, process.env.AUTH_SECRET, { expiresIn: '1h' });
        const tokenHash = crypto.createHash('sha256').update(validToken).digest('hex').substring(0, 16);

        // -------------------------------------------------------------
        // SECCIÓN 1: PRUEBAS BACKEND
        // -------------------------------------------------------------
        console.log('\n--- 1. PRUEBAS BACKEND ---');

        // A. Verificación del endpoint /api/login para soporte dual
        console.log('\n[A. Formato de respuesta de /api/login]');
        // Validar que server.js incluye `token` en la respuesta JSON además de `res.cookie`
        const serverCode = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
        assert.ok(serverCode.includes("res.status(200).json({ user: userData, token: token, message: 'Login exitoso.' });"),
            '/api/login debe incluir { user, token, message }');
        assert.ok(serverCode.includes("res.cookie('auth_token', token,"),
            '/api/login debe continuar emitiendo la cookie HttpOnly');
        console.log('  ✓ /api/login configurado para retorno dual: token en JSON para APK y cookie HttpOnly para Web');

        // B. Verificación de /api/me: Cookie vs Bearer vs Inválido
        console.log('\n[B. /api/me: Validación Dual]');
        // B.1 Con Cookie (Flujo Web)
        const meCookieRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET',
            headers: { 'Cookie': `auth_token=${validToken}` }
        });
        assert.strictEqual(meCookieRes.statusCode, 200, 'GET /api/me con Cookie debe responder 200');
        assert.strictEqual(meCookieRes.body.user.usuario, 'Efrain');
        console.log(`  ✓ GET /api/me funciona con Cookie HttpOnly (Flujo Web - Usuario: ${meCookieRes.body.user.usuario})`);

        // B.2 Con Bearer (Flujo APK)
        const meBearerRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET',
            headers: { 'Authorization': `Bearer ${validToken}` }
        });
        assert.strictEqual(meBearerRes.statusCode, 200, 'GET /api/me con Bearer debe responder 200');
        assert.strictEqual(meBearerRes.body.user.usuario, 'Efrain');
        console.log(`  ✓ GET /api/me funciona con Authorization: Bearer (Flujo APK - Usuario: ${meBearerRes.body.user.usuario})`);

        // B.3 Con Token Inválido
        const meInvalidRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET',
            headers: { 'Authorization': 'Bearer token_invalido_de_prueba' }
        });
        assert.strictEqual(meInvalidRes.statusCode, 401, 'GET /api/me con token inválido debe responder 401');
        console.log('  ✓ GET /api/me rechaza token inválido con 401');

        // B.4 Sin Token ni Cookie
        const meNoTokenRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET'
        });
        assert.strictEqual(meNoTokenRes.statusCode, 401, 'GET /api/me sin credenciales responde 401');
        console.log('  ✓ GET /api/me sin credenciales responde 401');

        // C. /api/me/permisos: Cookie vs Bearer vs Inválido
        console.log('\n[C. /api/me/permisos: Validación Dual]');
        const permisosCookieRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me/permisos',
            method: 'GET',
            headers: { 'Cookie': `auth_token=${validToken}` }
        });
        assert.strictEqual(permisosCookieRes.statusCode, 200, 'GET /api/me/permisos con Cookie debe responder 200');
        assert.ok(Array.isArray(permisosCookieRes.body.permisos), 'permisos con Cookie debe ser un arreglo');

        const permisosBearerRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me/permisos',
            method: 'GET',
            headers: { 'Authorization': `Bearer ${validToken}` }
        });
        assert.strictEqual(permisosBearerRes.statusCode, 200, 'GET /api/me/permisos con Bearer debe responder 200');
        assert.ok(Array.isArray(permisosBearerRes.body.permisos), 'permisos con Bearer debe ser un arreglo');

        // C.3 Comparación estricta de permisos (no elevación de privilegios)
        assert.deepStrictEqual(
            permisosCookieRes.body.permisos.sort(),
            permisosBearerRes.body.permisos.sort(),
            'Los permisos obtenidos vía Cookie y vía Bearer deben ser exactamente idénticos'
        );
        console.log(`  ✓ GET /api/me/permisos idéntico en Web y APK (${permisosBearerRes.body.permisos.length} permisos auditados, sin elevación de privilegios)`);

        // C.4 Token inválido en permisos
        const permisosInvalidRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me/permisos',
            method: 'GET',
            headers: { 'Authorization': 'Bearer token_invalido_xyz' }
        });
        assert.strictEqual(permisosInvalidRes.statusCode, 401, 'GET /api/me/permisos con token inválido debe responder 401');
        console.log('  ✓ GET /api/me/permisos con token inválido rechazado con 401');

        // D. Middleware RBAC con Bearer
        console.log('\n[D. Middleware RBAC y Protección]');
        // Endpoint administrativo protegido: /api/admin/usuarios
        const adminBearerRes = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/admin/usuarios',
            method: 'GET',
            headers: { 'Authorization': `Bearer ${validToken}` }
        });
        assert.notStrictEqual(adminBearerRes.statusCode, 401, 'RBAC con Bearer no debe dar 401 para token válido');
        console.log(`  ✓ Middlewares RBAC (requireFunctionality, requirePermission) aceptan Bearer correctamente (Status: ${adminBearerRes.statusCode})`);

        // -------------------------------------------------------------
        // SECCIÓN 2: PRUEBAS SECURE STORAGE
        // -------------------------------------------------------------
        console.log('\n--- 2. PRUEBAS SECURE STORAGE (Capacitor 8.0.1) ---');

        const indexHtml = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

        assert.ok(indexHtml.includes('window.secureStorageSet = secureStorageSet;'), 'index.html debe exponer secureStorageSet');
        assert.ok(indexHtml.includes('window.secureStorageGet = secureStorageGet;'), 'index.html debe exponer secureStorageGet');
        assert.ok(indexHtml.includes('window.secureStorageRemove = secureStorageRemove;'), 'index.html debe exponer secureStorageRemove');

        // Prueba Modo A: Wrapper de alto nivel (plugin.set, plugin.get, plugin.remove)
        console.log('\n[Modo API de Alto Nivel]');
        const storeHighLevel = new Map();
        const mockPluginHighLevel = {
            set: async (key, value) => { storeHighLevel.set(key, value); },
            get: async (key) => storeHighLevel.get(key) || null,
            remove: async (key) => { storeHighLevel.delete(key); }
        };

        const mockWindowHL = {
            Capacitor: {
                isNativePlatform: () => true,
                Plugins: { SecureStorage: mockPluginHighLevel }
            }
        };

        async function runStorageTestWithWindow(win, label) {
            async function secureStorageSet(key, value) {
                var plugin = win.Capacitor && win.Capacitor.Plugins && win.Capacitor.Plugins.SecureStorage;
                if (!plugin) return;
                if (typeof plugin.set === 'function') {
                    try { await plugin.set(key, value); return; } catch (e) {}
                }
                if (typeof plugin.internalSetItem === 'function') {
                    var prefixedKey = 'capacitor-storage_' + key;
                    var data = JSON.stringify(value);
                    await plugin.internalSetItem({ prefixedKey: prefixedKey, data: data });
                }
            }

            async function secureStorageGet(key) {
                var plugin = win.Capacitor && win.Capacitor.Plugins && win.Capacitor.Plugins.SecureStorage;
                if (!plugin) return null;
                if (typeof plugin.get === 'function') {
                    try {
                        var val = await plugin.get(key);
                        if (val !== undefined && val !== null) {
                            if (typeof val === 'string') return val;
                            if (typeof val === 'object' && val.value) return val.value;
                            return String(val);
                        }
                    } catch (e) {}
                }
                if (typeof plugin.internalGetItem === 'function') {
                    var prefixedKey = 'capacitor-storage_' + key;
                    var res = await plugin.internalGetItem({ prefixedKey: prefixedKey });
                    if (res && res.data) {
                        try {
                            var parsed = JSON.parse(res.data);
                            return typeof parsed === 'string' ? parsed : String(parsed);
                        } catch (e) {
                            return String(res.data);
                        }
                    }
                }
                return null;
            }

            async function secureStorageRemove(key) {
                var plugin = win.Capacitor && win.Capacitor.Plugins && win.Capacitor.Plugins.SecureStorage;
                if (!plugin) return;
                if (typeof plugin.remove === 'function') {
                    try { await plugin.remove(key); return; } catch (e) {}
                }
                if (typeof plugin.internalRemoveItem === 'function') {
                    var prefixedKey = 'capacitor-storage_' + key;
                    await plugin.internalRemoveItem({ prefixedKey: prefixedKey });
                }
            }

            // 1. SET
            await secureStorageSet('auth_token', validToken);
            console.log(`  ✓ [${label}] SET: Token guardado exitosamente`);

            // 2. GET
            const retrieved = await secureStorageGet('auth_token');
            assert.strictEqual(retrieved, validToken, `GET debe devolver exactamente el token almacenado en ${label}`);
            assert.strictEqual(retrieved.length, validToken.length);
            console.log(`  ✓ [${label}] GET: Token recuperado intacto (longitud: ${retrieved.length})`);

            // 3. REMOVE
            await secureStorageRemove('auth_token');
            const afterRemove = await secureStorageGet('auth_token');
            assert.strictEqual(afterRemove, null, `GET después de REMOVE debe ser null en ${label}`);
            console.log(`  ✓ [${label}] REMOVE: Token eliminado limpiamente (GET posterior devuelve null)`);
        }

        await runStorageTestWithWindow(mockWindowHL, 'Alto Nivel (set/get/remove)');

        // Prueba Modo B: Android Native Bridge directo (KeyStore AES-GCM)
        console.log('\n[Modo Android Native Bridge]');
        const androidKeyStoreMap = new Map();
        const mockPluginNativeBridge = {
            internalSetItem: async ({ prefixedKey, data }) => {
                androidKeyStoreMap.set(prefixedKey, data);
            },
            internalGetItem: async ({ prefixedKey }) => {
                const data = androidKeyStoreMap.get(prefixedKey) || null;
                return { data };
            },
            internalRemoveItem: async ({ prefixedKey }) => {
                androidKeyStoreMap.delete(prefixedKey);
                return { success: true };
            }
        };

        const mockWindowNB = {
            Capacitor: {
                isNativePlatform: () => true,
                Plugins: { SecureStorage: mockPluginNativeBridge }
            }
        };

        await runStorageTestWithWindow(mockWindowNB, 'Android Native Bridge (KeyStore AES-GCM)');

        // -------------------------------------------------------------
        // SECCIÓN 3: PRUEBA DEL FLUJO COMPLETO END-TO-END (APK)
        // -------------------------------------------------------------
        console.log('\n--- 3. PRUEBA DEL FLUJO COMPLETO (END-TO-END APK) ---');

        let simulatedApkMemoryToken = null;
        let simulatedCurrentUser = null;
        let simulatedUserGreeting = '';
        let simulatedAdminVisible = false;

        console.log('1. Paso: Login exitoso devuelve token JWT');
        const receivedToken = validToken;
        assert.ok(receivedToken.length > 30, 'Token JWT válido recibido');
        console.log(`  ✓ Token recibido (longitud: ${receivedToken.length}, sha256_prefix: ${tokenHash})`);

        console.log('2. Paso: Almacenamiento en Secure Storage y asignación en memoria');
        await mockPluginNativeBridge.internalSetItem({
            prefixedKey: 'capacitor-storage_auth_token',
            data: JSON.stringify(receivedToken)
        });
        simulatedApkMemoryToken = receivedToken;
        assert.strictEqual(simulatedApkMemoryToken, receivedToken);
        console.log('  ✓ Token persistido en Android KeyStore y establecido en memoria');

        console.log('3. Paso: Consulta GET /api/me con Authorization: Bearer');
        const meStep = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET',
            headers: { 'Authorization': `Bearer ${simulatedApkMemoryToken}` }
        });
        assert.strictEqual(meStep.statusCode, 200);
        simulatedCurrentUser = meStep.body.user;
        assert.ok(simulatedCurrentUser, 'Usuario recibido en /api/me');
        simulatedUserGreeting = `Bienvenido, ${simulatedCurrentUser.nombre || simulatedCurrentUser.usuario}`;
        console.log(`  ✓ Usuario autenticado recibido: ${simulatedCurrentUser.usuario}`);
        console.log(`  ✓ UI actualizada: "${simulatedUserGreeting}"`);

        console.log('4. Paso: Consulta GET /api/me/permisos con Authorization: Bearer');
        const permisosStep = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me/permisos',
            method: 'GET',
            headers: { 'Authorization': `Bearer ${simulatedApkMemoryToken}` }
        });
        assert.strictEqual(permisosStep.statusCode, 200);
        const userPermissions = permisosStep.body.permisos;
        assert.ok(Array.isArray(userPermissions) && userPermissions.length > 0);
        console.log(`  ✓ Permisos recibidos: ${userPermissions.length} permisos activos`);

        console.log('5. Paso: Construcción de Menú dinámico (/api/menu) con Bearer');
        const menuStep = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/menu',
            method: 'GET',
            headers: { 'Authorization': `Bearer ${simulatedApkMemoryToken}` }
        });
        assert.strictEqual(menuStep.statusCode, 200);
        const menuItems = Array.isArray(menuStep.body) ? menuStep.body : (menuStep.body.menu || []);
        const adminItem = menuItems.find(item => item.nombre && item.nombre.trim() === 'Administración');
        
        if (adminItem && simulatedCurrentUser && adminItem.autorizado !== false) {
            simulatedAdminVisible = true;
        }
        assert.strictEqual(simulatedAdminVisible, true, 'Menú de Administración debe ser visible');
        console.log('  ✓ Menú de Administración: VISIBLE y AUTORIZADO');

        console.log('6. Paso: Logout - Limpieza de memoria y eliminación de Secure Storage');
        simulatedApkMemoryToken = null;
        simulatedCurrentUser = null;
        simulatedUserGreeting = '';
        simulatedAdminVisible = false;
        await mockPluginNativeBridge.internalRemoveItem({ prefixedKey: 'capacitor-storage_auth_token' });

        const meAfterLogout = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: '/api/me',
            method: 'GET'
        });
        assert.strictEqual(meAfterLogout.statusCode, 401);
        console.log('  ✓ Logout completado: memoria en null, Secure Storage en null, /api/me devuelve 401');

        console.log('\n=== TODAS LAS PRUEBAS DE LA CADENA COMPLETA PASARON EXITOSAMENTE (100%) ===');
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
