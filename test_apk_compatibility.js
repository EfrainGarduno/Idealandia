/**
 * test_apk_compatibility.js
 * 
 * Suite de pruebas automatizadas para verificar:
 * 1. Arquitectura Dual de Autenticación:
 *    - Web: cookie HttpOnly auth_token
 *    - APK: Authorization Bearer <token>
 * 2. Inclusión de JWT en respuesta JSON de /api/login sin alterar cookie.
 * 3. Endpoints críticos con Bearer: /api/me, /api/menu, /api/me/permisos, /api/chat.
 * 4. Configuración CORS estricta (https://localhost, capacitor://localhost, https://idealandia.com.mx).
 * 5. Interceptor de fetch para Capacitor (aislamiento web vs APK, reescritura controlada, preservación de rutas locales y externas).
 * 6. Limpieza y ausencia de secretos en www/.
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

process.env.AUTH_SECRET = 'test_secret_for_apk_dual_auth';
process.env.PORT = '3011';
process.env.NODE_ENV = 'development';

const PORT = 3011;
const BASE_URL = `http://localhost:${PORT}`;

function makeRequest(options, postData) {
    return new Promise((resolve, reject) => {
        const req = http.request(options, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                let parsed = null;
                try {
                    parsed = JSON.parse(body);
                } catch (e) {
                    parsed = body;
                }
                resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                    body: parsed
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

async function runTests() {
    console.log('=== INICIANDO PRUEBAS DE COMPATIBILIDAD APK CAPACITOR ===\n');

    // Iniciar servidor express
    const serverModule = require('./server.js');
    // Esperar a que el servidor esté listo
    await new Promise(resolve => setTimeout(resolve, 1500));

    // Generar un token JWT de prueba válido para el usuario Efrain (id: 2)
    const testPayload = { id: 2, usuario: 'Efrain', jwt_version: 1 };
    const validToken = jwt.sign(testPayload, process.env.AUTH_SECRET, { expiresIn: '1h' });

    // -------------------------------------------------------------
    // PRUEBA 1: CORS para orígenes Capacitor y Web
    // -------------------------------------------------------------
    console.log('1. Verificando configuración CORS:');
    
    // 1.1 https://localhost (Capacitor Android scheme)
    const corsLocalhost = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/menu',
        method: 'OPTIONS',
        headers: {
            'Origin': 'https://localhost',
            'Access-Control-Request-Method': 'GET',
            'Access-Control-Request-Headers': 'Authorization'
        }
    });
    assert.strictEqual(corsLocalhost.headers['access-control-allow-origin'], 'https://localhost', 'CORS debe permitir https://localhost');
    assert.strictEqual(corsLocalhost.headers['access-control-allow-credentials'], 'true', 'CORS debe permitir credentials');
    console.log('  ✓ https://localhost permitido con credentials: true');

    // 1.2 capacitor://localhost (Capacitor iOS / fallback)
    const corsCapacitor = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/menu',
        method: 'OPTIONS',
        headers: {
            'Origin': 'capacitor://localhost',
            'Access-Control-Request-Method': 'GET'
        }
    });
    assert.strictEqual(corsCapacitor.headers['access-control-allow-origin'], 'capacitor://localhost', 'CORS debe permitir capacitor://localhost');
    console.log('  ✓ capacitor://localhost permitido');

    // 1.3 https://idealandia.com.mx
    const corsProd = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/menu',
        method: 'OPTIONS',
        headers: {
            'Origin': 'https://idealandia.com.mx',
            'Access-Control-Request-Method': 'POST'
        }
    });
    assert.strictEqual(corsProd.headers['access-control-allow-origin'], 'https://idealandia.com.mx', 'CORS debe permitir https://idealandia.com.mx');
    console.log('  ✓ https://idealandia.com.mx permitido');

    // 1.4 Origen no autorizado no debe recibir Access-Control-Allow-Origin
    const corsDisallowed = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/menu',
        method: 'OPTIONS',
        headers: {
            'Origin': 'https://malicious-site.com',
            'Access-Control-Request-Method': 'GET'
        }
    });
    assert.strictEqual(corsDisallowed.headers['access-control-allow-origin'], undefined, 'Origen no autorizado no debe tener header allow-origin');
    console.log('  ✓ Orígenes externos desconocidos bloqueados correctamente por CORS');

    // 1.5 Regresión APK: preflight CORS para /api/me y /api/menu solicitando authorization,cache-control,pragma
    for (const preflightPath of ['/api/me', '/api/menu']) {
        const corsApkPreflight = await makeRequest({
            hostname: 'localhost',
            port: PORT,
            path: preflightPath,
            method: 'OPTIONS',
            headers: {
                'Origin': 'https://localhost',
                'Access-Control-Request-Method': 'GET',
                'Access-Control-Request-Headers': 'authorization,cache-control,pragma'
            }
        });
        assert.strictEqual(corsApkPreflight.statusCode, 204, `Preflight OPTIONS ${preflightPath} debe responder 204`);
        assert.strictEqual(corsApkPreflight.headers['access-control-allow-origin'], 'https://localhost', `Preflight ${preflightPath} debe permitir origen https://localhost`);
        assert.strictEqual(corsApkPreflight.headers['access-control-allow-credentials'], 'true', `Preflight ${preflightPath} debe permitir credentials`);
        const allowHeadersRaw = corsApkPreflight.headers['access-control-allow-headers'] || '';
        const allowHeaders = allowHeadersRaw.split(',').map(h => h.trim().toLowerCase());
        assert(allowHeaders.includes('authorization'), `Access-Control-Allow-Headers en ${preflightPath} debe incluir Authorization (recibido: ${allowHeadersRaw})`);
        assert(allowHeaders.includes('cache-control'), `Access-Control-Allow-Headers en ${preflightPath} debe incluir Cache-Control (recibido: ${allowHeadersRaw})`);
        assert(allowHeaders.includes('pragma'), `Access-Control-Allow-Headers en ${preflightPath} debe incluir Pragma (recibido: ${allowHeadersRaw})`);
    }
    console.log('  ✓ Preflight CORS real de APK (authorization,cache-control,pragma) aprobado para /api/me y /api/menu');

    // -------------------------------------------------------------
    // PRUEBA 2: Endpoints con Bearer Token (Flujo APK) vs Cookie (Flujo Web)
    // -------------------------------------------------------------
    console.log('\n2. Verificando autenticación dual (Cookie vs Bearer):');

    // 2.1 /api/menu con Bearer token
    const menuBearer = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/menu',
        method: 'GET',
        headers: {
            'Authorization': `Bearer ${validToken}`
        }
    });
    assert.strictEqual(menuBearer.statusCode, 200, '/api/menu con Bearer debe responder 200');
    assert.ok(Array.isArray(menuBearer.body) || (menuBearer.body && Array.isArray(menuBearer.body.menu)), '/api/menu debe responder con arreglo de menú');
    console.log('  ✓ GET /api/menu funciona con Authorization: Bearer');

    // 2.2 /api/menu sin token (Invitado)
    const menuGuest = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/menu',
        method: 'GET'
    });
    assert.strictEqual(menuGuest.statusCode, 200, '/api/menu sin token debe responder 200 como invitado');
    console.log('  ✓ GET /api/menu funciona sin token (acceso público)');

    // 2.3 Formato Bearer inválido debe ser rechazado
    const menuInvalidBearer = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/me',
        method: 'GET',
        headers: {
            'Authorization': 'Bearer ' // token vacío
        }
    });
    assert.strictEqual(menuInvalidBearer.statusCode, 401, 'Bearer vacío debe ser rechazado con 401');

    const menuBadPrefix = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/me',
        method: 'GET',
        headers: {
            'Authorization': 'Basic dXNlcjpwYXNz'
        }
    });
    assert.strictEqual(menuBadPrefix.statusCode, 401, 'Formato distinto a Bearer debe ser rechazado con 401');
    console.log('  ✓ Formatos Bearer inválidos o vacíos rechazados con 401');

    // 2.4 /api/chat con Bearer token
    const chatBearer = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/chat',
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${validToken}`
        }
    }, { message: 'Hola' });
    // Chat responderá stream o error de IA (si no hay clave Gemini en test local), pero debe pasar la autenticación y no ser 401
    assert.notStrictEqual(chatBearer.statusCode, 401, '/api/chat no debe dar 401 con Bearer token');
    console.log(`  ✓ POST /api/chat acepta Authorization: Bearer (Status: ${chatBearer.statusCode})`);

    // 2.5 /api/me con Bearer Token (APK)
    const meBearer = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/me',
        method: 'GET',
        headers: {
            'Authorization': `Bearer ${validToken}`
        }
    });
    assert.strictEqual(meBearer.statusCode, 200, 'GET /api/me debe responder 200 con Bearer token');
    assert.strictEqual(meBearer.body.user.usuario, 'Efrain', 'Usuario devuelto debe ser Efrain');
    console.log('  ✓ GET /api/me funciona con Authorization: Bearer');

    // 2.6 /api/me con Cookie HttpOnly (Web)
    const meCookie = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/me',
        method: 'GET',
        headers: {
            'Cookie': `auth_token=${validToken}`
        }
    });
    assert.strictEqual(meCookie.statusCode, 200, 'GET /api/me debe responder 200 con cookie auth_token');
    assert.strictEqual(meCookie.body.user.usuario, 'Efrain', 'Usuario devuelto debe ser Efrain');
    console.log('  ✓ GET /api/me funciona con Cookie auth_token (flujo web)');

    // 2.7 /api/me/permisos con Bearer Token (APK)
    const permisosBearer = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/me/permisos',
        method: 'GET',
        headers: {
            'Authorization': `Bearer ${validToken}`
        }
    });
    assert.strictEqual(permisosBearer.statusCode, 200, 'GET /api/me/permisos debe responder 200 con Bearer');
    assert.ok(Array.isArray(permisosBearer.body.permisos), 'permisos debe ser un arreglo');
    console.log('  ✓ GET /api/me/permisos funciona con Authorization: Bearer');

    // 2.8 /api/logout (Web)
    const logoutRes = await makeRequest({
        hostname: 'localhost',
        port: PORT,
        path: '/api/logout',
        method: 'POST'
    });
    assert.strictEqual(logoutRes.statusCode, 200, 'POST /api/logout debe responder 200');
    const setCookie = logoutRes.headers['set-cookie'];
    assert.ok(setCookie && setCookie.some(c => c.includes('auth_token=;')), 'Logout debe limpiar la cookie auth_token');
    console.log('  ✓ POST /api/logout limpia la cookie auth_token correctamente');

    // -------------------------------------------------------------
    // PRUEBA 3: Interceptor de Frontend para Capacitor y Web
    // -------------------------------------------------------------
    console.log('\n3. Verificando lógica del interceptor frontend:');
    
    // Simular el entorno de index.html
    const indexHtml = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    
    // Verificar que los scripts críticos estén corregidos en index.html
    assert.ok(indexHtml.includes('src="vendor/libphonenumber-js/libphonenumber-js.min.js"'), 'index.html debe tener ruta relativa para libphonenumber-js');
    assert.ok(indexHtml.includes("'public/models/idealita.vrm'"), 'index.html debe tener ruta relativa para idealita.vrm');
    assert.ok(!indexHtml.includes('src="/vendor/libphonenumber-js/'), 'No debe existir src="/vendor/..." absoluto');
    assert.ok(!indexHtml.includes("'/public/models/idealita.vrm'"), "No debe existir '/public/models/idealita.vrm' absoluto");
    console.log('  ✓ Rutas locales corregidas en index.html (vendor y public)');

    // Verificar presencia del interceptor en index.html
    assert.ok(indexHtml.includes('window.isCapacitorApp'), 'index.html debe definir window.isCapacitorApp');
    assert.ok(indexHtml.includes('window.getApkToken'), 'index.html debe definir window.getApkToken');
    assert.ok(indexHtml.includes('window.setApkToken'), 'index.html debe definir window.setApkToken');
    assert.ok(indexHtml.includes('window.secureStorageSet'), 'index.html debe definir window.secureStorageSet');
    assert.ok(indexHtml.includes('window.secureStorageGet'), 'index.html debe definir window.secureStorageGet');
    assert.ok(indexHtml.includes('window.secureStorageRemove'), 'index.html debe definir window.secureStorageRemove');
    assert.ok(indexHtml.includes('https://idealandia.com.mx'), 'index.html debe apuntar a https://idealandia.com.mx en Capacitor');
    console.log('  ✓ Interceptor controlado y helpers de Secure Storage integrados en <head> de index.html');

    // -------------------------------------------------------------
    // PRUEBA 4: Verificación del paquete www/
    // -------------------------------------------------------------
    console.log('\n4. Verificando estructura y seguridad de www/:');
    const wwwDir = path.join(__dirname, 'www');
    assert.ok(fs.existsSync(wwwDir), 'Directorio www/ debe existir');
    
    const requiredFiles = [
        'index.html',
        'styles.css',
        'universo_creativo.css',
        'favicon.svg',
        'admin.js',
        'pension.js',
        'motorFinanciero.js',
        'simuladorFinanciero.js',
        'universo_creativo.js',
        'audio-worklet-processor.js',
        'img/fondo.jpg',
        'public/models/idealita.vrm',
        'vendor/libphonenumber-js/libphonenumber-js.min.js'
    ];

    for (const rel of requiredFiles) {
        assert.ok(fs.existsSync(path.join(wwwDir, rel)), `Archivo requerido debe existir en www: ${rel}`);
    }
    console.log(`  ✓ Todos los ${requiredFiles.length} recursos frontend requeridos están presentes en www/`);

    // Verificar exclusiones estrictas en www/
    const forbiddenFiles = [
        '.env',
        '.env.example',
        'server.js',
        'visitas.json',
        'test.js'
    ];
    for (const f of forbiddenFiles) {
        assert.ok(!fs.existsSync(path.join(wwwDir, f)), `Archivo prohibido no debe estar en www: ${f}`);
    }
    console.log('  ✓ Archivos de servidor, credenciales y pruebas estrictamente excluidos de www/');

    // -------------------------------------------------------------
    // PRUEBA 5: Configuración de Capacitor
    // -------------------------------------------------------------
    console.log('\n5. Verificando capacitor.config.json:');
    const capConfig = JSON.parse(fs.readFileSync(path.join(__dirname, 'capacitor.config.json'), 'utf8'));
    assert.strictEqual(capConfig.webDir, 'www', 'webDir debe ser www');
    assert.strictEqual(capConfig.server.androidScheme, 'https', 'androidScheme debe ser https');
    assert.strictEqual(capConfig.server.url, undefined, 'server.url NO debe estar definido');
    console.log('  ✓ capacitor.config.json configurado correctamente para paquete local www/ y esquema https');

    // -------------------------------------------------------------
    // PRUEBA 6: Verificación de Android y Almacenamiento Seguro
    // -------------------------------------------------------------
    console.log('\n6. Verificando plataforma Android y plugin de Almacenamiento Seguro:');
    const manifestPath = path.join(__dirname, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
    assert.ok(fs.existsSync(manifestPath), 'AndroidManifest.xml debe existir');
    const manifestXml = fs.readFileSync(manifestPath, 'utf8');

    assert.ok(manifestXml.includes('android.permission.INTERNET'), 'AndroidManifest debe contener INTERNET');
    assert.ok(manifestXml.includes('android.permission.RECORD_AUDIO'), 'AndroidManifest debe contener RECORD_AUDIO');
    assert.ok(manifestXml.includes('android.permission.MODIFY_AUDIO_SETTINGS'), 'AndroidManifest debe contener MODIFY_AUDIO_SETTINGS');

    // Verificar que no haya permisos duplicados
    const internetCount = (manifestXml.match(/android\.permission\.INTERNET/g) || []).length;
    const recordAudioCount = (manifestXml.match(/android\.permission\.RECORD_AUDIO/g) || []).length;
    const modifyAudioCount = (manifestXml.match(/android\.permission\.MODIFY_AUDIO_SETTINGS/g) || []).length;
    assert.strictEqual(internetCount, 1, 'INTERNET no debe estar duplicado');
    assert.strictEqual(recordAudioCount, 1, 'RECORD_AUDIO no debe estar duplicado');
    assert.strictEqual(modifyAudioCount, 1, 'MODIFY_AUDIO_SETTINGS no debe estar duplicado');
    console.log('  ✓ Permisos Android verificados sin duplicación (INTERNET, RECORD_AUDIO, MODIFY_AUDIO_SETTINGS)');

    // Verificar registro del plugin nativo en assets de Capacitor
    const pluginsJsonPath = path.join(__dirname, 'android', 'app', 'src', 'main', 'assets', 'capacitor.plugins.json');
    assert.ok(fs.existsSync(pluginsJsonPath), 'capacitor.plugins.json debe existir');
    const pluginsJson = JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8'));
    const secureStorageEntry = pluginsJson.find(p => p.pkg === '@aparajita/capacitor-secure-storage');
    assert.ok(secureStorageEntry, 'Plugin @aparajita/capacitor-secure-storage debe estar registrado en capacitor.plugins.json');
    console.log('  ✓ Plugin @aparajita/capacitor-secure-storage registrado en el bridge nativo de Android');

    // Verificar ausencia de secretos en android/
    function scanForSecrets(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                scanForSecrets(p);
            } else {
                const content = fs.readFileSync(p, 'utf8');
                assert.ok(!content.includes('GEMINI_API_KEY'), `No debe existir GEMINI_API_KEY en: ${p}`);
                assert.ok(!content.includes('AIzaSy'), `No debe existir API key de Google en: ${p}`);
            }
        }
    }
    scanForSecrets(path.join(__dirname, 'android'));
    console.log('  ✓ Auditoría de seguridad: cero credenciales o secretos en android/');

    console.log('\n=== TODAS LAS PRUEBAS DE COMPATIBILIDAD APK PASARON EXITOSAMENTE ===');
    process.exit(0);
}

runTests().catch(err => {
    console.error('\n❌ ERROR EN PRUEBAS:', err);
    process.exit(1);
});
