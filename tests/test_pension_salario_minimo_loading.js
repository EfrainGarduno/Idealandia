/**
 * tests/test_pension_salario_minimo_loading.js
 *
 * Pruebas de regresión para la carga del indicador "Salario mínimo general vigente"
 * y el caché de contingencia de indicadores:
 * 1. Respuesta 200 con 315.04 (valor y origen OFICIAL).
 * 2. Respuesta 401 (placeholder liberado y mensaje específico de sesión).
 * 3. Respuesta 403 (placeholder liberado y mensaje específico de permiso).
 * 4. Respuesta 500 (placeholder liberado y mensaje específico de servidor).
 * 5. INDICATOR_NOT_FOUND (placeholder liberado y mensaje específico de indicador inexistente).
 * 6. JSON inválido (placeholder liberado y mensaje específico de respuesta inválida).
 * 7. Timeout mediante AbortController (placeholder liberado y mensaje de tiempo agotado).
 * 8. Error de red (placeholder liberado y mensaje de error de red).
 * 9. Verificación explícita en todos los casos de que placeholder !== "Cargando indicador...".
 * 10. Flujo autenticado APK: no consulta /api/pension/salario-minimo-vigente antes de recuperar token en initApkSession().
 * 11. Backend: ante fallo de MySQL, RESPALDO_CONTINGENCIA_VERIFICADO NO queda cacheado 1 hora.
 * 12. Backend: al recuperarse MySQL, vuelve a consultar BD y obtiene SALARIO_MINIMO_GENERAL (315.04).
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const {
    obtenerIndicadoresActivos,
    invalidarCacheIndicadores,
    obtenerSalarioMinimoVigente,
    RESPALDO_CONTINGENCIA_VERIFICADO
} = require('../pensionIndicadoresService');

const ROOT_DIR = path.resolve(__dirname, '..');

function createStaticServer() {
    return http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        let relPath = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
        const filePath = path.join(ROOT_DIR, relPath);
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
            const ext = path.extname(filePath).toLowerCase();
            const ct = ext === '.html' ? 'text/html; charset=utf-8'
                : ext === '.js' ? 'application/javascript; charset=utf-8'
                : ext === '.css' ? 'text/css; charset=utf-8'
                : ext === '.svg' ? 'image/svg+xml'
                : ext === '.png' ? 'image/png'
                : ext === '.jpg' ? 'image/jpeg'
                : 'application/octet-stream';
            res.writeHead(200, { 'Content-Type': ct });
            res.end(fs.readFileSync(filePath));
            return;
        }
        res.writeHead(404);
        res.end('Not found');
    });
}

async function runBackendCacheTests() {
    console.log('\n--- PARTE A: PRUEBAS BACKEND (CACHÉ DE CONTINGENCIA EN MYSQL) ---');

    // 11. Simular fallo de MySQL y verificar que el respaldo de contingencia NO queda cacheado durante 1 hora
    invalidarCacheIndicadores();
    const failingPool = {
        query: async () => {
            throw new Error('SIMULATED_MYSQL_DOWN');
        }
    };

    const resDuranteFalla = await obtenerIndicadoresActivos(failingPool);
    assert.strictEqual(
        resDuranteFalla,
        RESPALDO_CONTINGENCIA_VERIFICADO,
        'Ante falla de MySQL debe devolver el respaldo de contingencia para esa operación'
    );

    const smgDuranteFalla = await obtenerSalarioMinimoVigente(failingPool, '2026-06-15');
    assert.strictEqual(smgDuranteFalla.success, false, 'Durante falla de MySQL, SMG no debe inventarse');
    assert.strictEqual(smgDuranteFalla.error, 'INDICATOR_NOT_FOUND');
    console.log('  ✓ [Prueba 11] Falla de MySQL usa respaldo de contingencia solo para esa operación sin cachearlo');

    // 12. Verificar que inmediatamente después de recuperarse MySQL, SIN llamar invalidarCacheIndicadores(),
    // vuelve a consultar MySQL y encuentra SALARIO_MINIMO_GENERAL (315.04)
    let mysqlCallCount = 0;
    const recoveredPool = {
        query: async (sql) => {
            mysqlCallCount++;
            if (sql.includes('SELECT anio_referencia')) {
                return [[{ anio_referencia: 2026, valor: 315.04 }]];
            }
            return [[
                {
                    id: 7,
                    codigo: 'SALARIO_MINIMO_GENERAL',
                    regimen: 'general',
                    nombre: 'Salario Mínimo General 2026',
                    descripcion: 'SMG 2026',
                    valor: 315.04,
                    unidad: 'MXN_DIARIO',
                    tipo_valor: 'OFICIAL',
                    anio_referencia: 2026,
                    fecha_vigencia_inicio: '2026-01-01',
                    fecha_vigencia_fin: '2026-12-31',
                    fuente: 'Banco de México (SIE API) / CONASAMI',
                    fuente_url: 'https://www.banxico.org.mx',
                    fundamento_legal: 'DOF',
                    formula_calculo: null,
                    metodo_obtencion: 'API',
                    activo: 1
                }
            ]];
        }
    };

    const smgRecuperado = await obtenerSalarioMinimoVigente(recoveredPool, '2026-06-15');
    assert.strictEqual(smgRecuperado.success, true, 'Tras recuperarse MySQL debe encontrar inmediatamente el SMG');
    assert.strictEqual(smgRecuperado.salarioMinimo, 315.04, 'Debe recuperar 315.04 desde MySQL');
    assert.ok(mysqlCallCount >= 1, 'Debe haber consultado nuevamente a MySQL tras el fallo previo');
    console.log('  ✓ [Prueba 12] Tras recuperarse MySQL vuelve a consultar BD y recupera SALARIO_MINIMO_GENERAL ($315.04)');

    invalidarCacheIndicadores();
}

async function runFrontendTests() {
    console.log('\n--- PARTE B: PRUEBAS FRONTEND (ESTADOS HTTP, TIMEOUT, RED Y CONDICIÓN DE CARRERA APK) ---');

    const srv = createStaticServer();
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const browser = await chromium.launch({ headless: true });

    try {
        // Casos 1 al 9 en navegador real Chromium contra index.html real
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await context.newPage();

        let smgMode = 'ok_315';
        let smgFetchCount = 0;

        await page.route('**/api/**', async (route) => {
            const url = route.request().url();
            if (url.includes('/api/me/permisos')) {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ permisos: ['calculadora.avanzada'] })
                });
            }
            if (url.includes('/api/me')) {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ user: { id: 2, usuario: 'efrain', nombre: 'Efrain Garduño' } })
                });
            }
            if (url.includes('/api/menu')) {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify([])
                });
            }
            if (url.includes('/api/visitas')) {
                return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ visitas: 1 }) });
            }
            if (url.includes('/api/pension/salario-minimo-vigente')) {
                smgFetchCount++;
                if (smgMode === 'ok_315') {
                    return route.fulfill({
                        status: 200,
                        contentType: 'application/json',
                        body: JSON.stringify({ success: true, salarioMinimo: 315.04, anio: 2026, origen: 'OFICIAL' })
                    });
                }
                if (smgMode === '401') {
                    return route.fulfill({
                        status: 401,
                        contentType: 'application/json',
                        body: JSON.stringify({ error: 'No autorizado. Token no proporcionado.', code: 'AUTH_REQUIRED' })
                    });
                }
                if (smgMode === '403') {
                    return route.fulfill({
                        status: 403,
                        contentType: 'application/json',
                        body: JSON.stringify({ error: 'Acceso no autorizado.', code: 'RBAC_PERMISSION_DENIED' })
                    });
                }
                if (smgMode === '500') {
                    return route.fulfill({
                        status: 500,
                        contentType: 'application/json',
                        body: JSON.stringify({ error: 'Internal Server Error' })
                    });
                }
                if (smgMode === 'not_found') {
                    return route.fulfill({
                        status: 200,
                        contentType: 'application/json',
                        body: JSON.stringify({
                            success: false,
                            indicadorNoDisponible: true,
                            error: 'INDICATOR_NOT_FOUND',
                            mensaje: 'No se encontró indicador'
                        })
                    });
                }
                if (smgMode === 'invalid_json') {
                    return route.fulfill({
                        status: 200,
                        contentType: 'text/plain',
                        body: '<<<NO_ES_JSON_VALIDO>>>'
                    });
                }
                if (smgMode === 'timeout') {
                    await new Promise((r) => setTimeout(r, 1500));
                    return route.fulfill({
                        status: 200,
                        contentType: 'application/json',
                        body: JSON.stringify({ success: true, salarioMinimo: 315.04 })
                    });
                }
                if (smgMode === 'network_error') {
                    return route.abort('failed');
                }
            }
            return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        });

        await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(800);

        // Activar modalidad avanzada (que dispara fetchSalarioMinimoVigente tras auth)
        await page.waitForSelector('#card-modalidad-avanzada', { state: 'attached' });
        await page.evaluate(() => document.getElementById('card-modalidad-avanzada').click());
        await page.waitForTimeout(400);

        // 1. Respuesta 200 con 315.04
        const state200 = await page.evaluate(() => {
            const inp = document.getElementById('salario-minimo');
            const st = document.getElementById('salario-minimo-status');
            return { value: inp.value, placeholder: inp.placeholder, origen: inp.dataset.origen, status: st.innerText.trim() };
        });
        assert.strictEqual(state200.value, '315.04', '[Prueba 1] Debe cargar 315.04');
        assert.strictEqual(state200.origen, 'OFICIAL');
        assert.notStrictEqual(state200.placeholder, 'Cargando indicador...');
        console.log('  ✓ [Prueba 1] Respuesta 200 carga 315.04 (OFICIAL)');

        async function runCase(mode, expectedSubstring, forbiddenSubstring = null) {
            smgMode = mode;
            await page.evaluate(async () => {
                window.SALARIO_MINIMO_TIMEOUT_MS = 300;
                const inp = document.getElementById('salario-minimo');
                delete inp.dataset.manualEdited;
                inp.value = '';
                await window.fetchSalarioMinimoVigente();
            });
            const state = await page.evaluate(() => {
                const inp = document.getElementById('salario-minimo');
                const st = document.getElementById('salario-minimo-status');
                return { value: inp.value, placeholder: inp.placeholder, origen: inp.dataset.origen, status: st.innerText.trim() };
            });
            assert.strictEqual(state.value, '', `[${mode}] value debe limpiarse`);
            assert.strictEqual(state.origen, 'MANUAL', `[${mode}] origen debe pasar a MANUAL`);
            assert.notStrictEqual(state.placeholder, 'Cargando indicador...', `[${mode}] placeholder NO debe quedarse en "Cargando indicador..."`);
            assert(state.placeholder.includes('Capture manualmente'), `[${mode}] placeholder debe orientar a captura manual: ${state.placeholder}`);
            assert(
                state.status.toLowerCase().includes(expectedSubstring.toLowerCase()),
                `[${mode}] status "${state.status}" debe contener "${expectedSubstring}"`
            );
            if (forbiddenSubstring) {
                assert(
                    !state.status.toLowerCase().includes(forbiddenSubstring.toLowerCase()),
                    `[${mode}] status NO debe mostrar mensaje incorrecto "${forbiddenSubstring}": ${state.status}`
                );
            }
            return state;
        }

        // 2. Respuesta 401
        await runCase('401', 'Sesión no disponible', 'No se encontró un indicador vigente');
        console.log('  ✓ [Prueba 2] Respuesta 401 libera placeholder y muestra mensaje específico de sesión');

        // 3. Respuesta 403
        await runCase('403', 'Permiso insuficiente', 'No se encontró un indicador vigente');
        console.log('  ✓ [Prueba 3] Respuesta 403 libera placeholder y muestra mensaje específico de permisos');

        // 4. Respuesta 500
        await runCase('500', 'Error del servidor', 'No se encontró un indicador vigente');
        console.log('  ✓ [Prueba 4] Respuesta 500 libera placeholder y muestra mensaje específico de error del servidor');

        // 5. INDICATOR_NOT_FOUND
        await runCase('not_found', 'No se encontró un indicador vigente');
        console.log('  ✓ [Prueba 5] INDICATOR_NOT_FOUND libera placeholder y muestra mensaje de indicador inexistente');

        // 6. JSON inválido
        await runCase('invalid_json', 'Respuesta inválida', 'No se encontró un indicador vigente');
        console.log('  ✓ [Prueba 6] JSON inválido libera placeholder y muestra mensaje de respuesta inválida');

        // 7. Timeout
        await runCase('timeout', 'Tiempo de espera agotado', 'No se encontró un indicador vigente');
        console.log('  ✓ [Prueba 7] Timeout (AbortController) libera placeholder y muestra mensaje de tiempo agotado');

        // 8 y 9. Error de red + verificación explícita del placeholder en todos los casos
        await runCase('network_error', 'Error de red', 'No se encontró un indicador vigente');
        console.log('  ✓ [Prueba 8 y 9] Error de red libera placeholder; ninguno de los 9 casos queda en "Cargando indicador..."');

        // 13. Recuperación tras borrado manual al volver a seleccionar Intermedia o Avanzada (incluso la misma modalidad)
        smgMode = 'ok_315';
        await page.evaluate(() => {
            const inp = document.getElementById('salario-minimo');
            delete inp.dataset.manualEdited;
            inp.value = '';
        });

        for (const modalidadId of ['intermedia', 'avanzada']) {
            const cardSelector = `#card-modalidad-${modalidadId}`;
            await page.waitForSelector(cardSelector, { state: 'attached' });

            // Paso A: Seleccionar modalidad cuando el campo está vacío -> debe cargar 315.04
            const countBeforeFirst = smgFetchCount;
            await page.evaluate((sel) => document.querySelector(sel).click(), cardSelector);
            await page.waitForTimeout(350);
            assert.strictEqual(smgFetchCount, countBeforeFirst + 1, `[${modalidadId}] Debe consultar SMG al activarse con campo vacío`);
            let smgState = await page.evaluate(() => {
                const inp = document.getElementById('salario-minimo');
                const st = document.getElementById('salario-minimo-status');
                return { value: inp.value, origen: inp.dataset.origen, status: st.innerText.trim() };
            });
            assert.strictEqual(smgState.value, '315.04', `[${modalidadId}] Debe cargar 315.04 inicialmente`);
            assert.strictEqual(smgState.origen, 'OFICIAL');

            // Paso B: Volver a seleccionar con valor válido -> no debe hacer consulta innecesaria
            const countWithValidValue = smgFetchCount;
            await page.evaluate((sel) => document.querySelector(sel).click(), cardSelector);
            await page.waitForTimeout(200);
            assert.strictEqual(smgFetchCount, countWithValidValue, `[${modalidadId}] Con valor válido (${smgState.value}) no debe repetir consulta innecesaria`);

            // Paso C: Borrar manualmente el valor (evento DOM input real -> vacío)
            await page.evaluate(() => {
                const inp = document.getElementById('salario-minimo');
                inp.value = '';
                inp.dispatchEvent(new Event('input', { bubbles: true }));
            });
            const clearedVal = await page.$eval('#salario-minimo', el => el.value);
            assert.strictEqual(clearedVal, '', `[${modalidadId}] El campo debe quedar vacío tras borrado manual`);

            // Paso D: Volver a seleccionar la misma modalidad -> debe consultar nuevamente y recuperar 315.04 OFICIAL
            const countBeforeRetry = smgFetchCount;
            await page.evaluate((sel) => document.querySelector(sel).click(), cardSelector);
            await page.waitForTimeout(350);
            assert.strictEqual(smgFetchCount, countBeforeRetry + 1, `[${modalidadId}] Al re-seleccionar tras borrar debe volver a consultar /api/pension/salario-minimo-vigente`);
            smgState = await page.evaluate(() => {
                const inp = document.getElementById('salario-minimo');
                const st = document.getElementById('salario-minimo-status');
                return { value: inp.value, origen: inp.dataset.origen, status: st.innerText.trim() };
            });
            assert.strictEqual(smgState.value, '315.04', `[${modalidadId}] Debe recuperar nuevamente 315.04 tras borrado manual`);
            assert.strictEqual(smgState.origen, 'OFICIAL', `[${modalidadId}] Debe restaurar origen OFICIAL`);
            assert(smgState.status.includes('OFICIAL'), `[${modalidadId}] El mensaje de estado debe indicar origen OFICIAL`);

            // Limpiar para la siguiente iteración (y comprobar conservación de valor manual no vacío)
            await page.evaluate(() => {
                const inp = document.getElementById('salario-minimo');
                inp.value = '400';
                inp.dispatchEvent(new Event('input', { bubbles: true }));
            });
            const countWithManual = smgFetchCount;
            await page.evaluate((sel) => document.querySelector(sel).click(), cardSelector);
            await page.waitForTimeout(200);
            assert.strictEqual(smgFetchCount, countWithManual, `[${modalidadId}] Con valor manual válido (400) no debe sobrescribir ni consultar`);
            const preservedManual = await page.$eval('#salario-minimo', el => el.value);
            assert.strictEqual(preservedManual, '400', `[${modalidadId}] Debe respetar valor manual válido`);

            // Vaciar antes de probar la siguiente modalidad
            await page.evaluate(() => {
                const inp = document.getElementById('salario-minimo');
                delete inp.dataset.manualEdited;
                inp.value = '';
            });
        }
        console.log('  ✓ [Prueba 13] Borrado manual + re-selección de Intermedia y Avanzada recupera 315.04 (OFICIAL) y omite consultas si ya hay valor válido');

        await context.close();

        // 10. Condición de carrera en APK: initApkSession asíncrono lento leyendo token de Android KeyStore simulado
        const apkContext = await browser.newContext({ viewport: { width: 412, height: 915 } });
        const apkPage = await apkContext.newPage();

        const nativeBridgeCode = fs.readFileSync(
            path.join(ROOT_DIR, 'node_modules/@capacitor/android/capacitor/src/main/assets/native-bridge.js'),
            'utf8'
        );

        await apkPage.addInitScript(({ nb }) => {
            const store = new Map([['capacitor-storage_auth_token', JSON.stringify('apk.valid.jwt.token')]]);
            window.androidBridge = {
                postMessage: (msg) => {
                    const call = JSON.parse(msg);
                    // Simular latencia real de 250ms al leer Android KeyStore en arranque
                    setTimeout(() => {
                        if (call.pluginId === 'SecureStorage' && call.methodName === 'internalGetItem') {
                            const val = store.has(call.options.prefixedKey) ? store.get(call.options.prefixedKey) : null;
                            window.Capacitor.fromNative({
                                callbackId: call.callbackId,
                                pluginId: call.pluginId,
                                methodName: call.methodName,
                                success: true,
                                data: { data: val }
                            });
                        }
                    }, 250);
                }
            };
            window.WEBVIEW_SERVER_URL = 'https://localhost';
            window.Capacitor = { DEBUG: true, isLoggingEnabled: false, Plugins: {} };
            eval(nb);
            window.Capacitor.PluginHeaders = [{
                name: 'SecureStorage',
                methods: [
                    { name: 'internalGetItem', rtype: 'promise' },
                    { name: 'internalSetItem', rtype: 'promise' },
                    { name: 'internalRemoveItem', rtype: 'promise' },
                    { name: 'internalClearItemsWithPrefix', rtype: 'promise' },
                    { name: 'internalGetPrefixedKeys', rtype: 'promise' }
                ]
            }];
        }, { nb: nativeBridgeCode });

        const smgRequestsAuthHeaders = [];
        await apkPage.route('https://idealandia.com.mx/api/**', async (route) => {
            const req = route.request();
            const url = req.url();
            const authHeader = req.headers()['authorization'] || '';
            if (url.includes('/api/pension/salario-minimo-vigente')) {
                smgRequestsAuthHeaders.push(authHeader);
                if (authHeader === 'Bearer apk.valid.jwt.token') {
                    return route.fulfill({
                        status: 200,
                        contentType: 'application/json',
                        headers: { 'access-control-allow-origin': 'https://localhost' },
                        body: JSON.stringify({ success: true, salarioMinimo: 315.04, anio: 2026, origen: 'OFICIAL' })
                    });
                }
                return route.fulfill({
                    status: 401,
                    contentType: 'application/json',
                    headers: { 'access-control-allow-origin': 'https://localhost' },
                    body: JSON.stringify({ error: 'No autorizado', code: 'AUTH_REQUIRED' })
                });
            }
            if (url.includes('/api/me/permisos')) {
                return route.fulfill({
                    status: authHeader === 'Bearer apk.valid.jwt.token' ? 200 : 401,
                    contentType: 'application/json',
                    headers: { 'access-control-allow-origin': 'https://localhost' },
                    body: JSON.stringify({ permisos: ['calculadora.avanzada'] })
                });
            }
            if (url.includes('/api/me')) {
                return route.fulfill({
                    status: authHeader === 'Bearer apk.valid.jwt.token' ? 200 : 401,
                    contentType: 'application/json',
                    headers: { 'access-control-allow-origin': 'https://localhost' },
                    body: JSON.stringify({ user: { id: 2, usuario: 'efrain', nombre: 'Efrain Garduño' } })
                });
            }
            if (url.includes('/api/menu')) {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    headers: { 'access-control-allow-origin': 'https://localhost' },
                    body: JSON.stringify([])
                });
            }
            return route.fulfill({
                status: 200,
                contentType: 'application/json',
                headers: { 'access-control-allow-origin': 'https://localhost' },
                body: '{}'
            });
        });

        await apkPage.route('https://localhost/**', async (route) => {
            const u = new URL(route.request().url());
            let relPath = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
            const filePath = path.join(ROOT_DIR, relPath);
            if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
                const ext = path.extname(filePath).toLowerCase();
                const ct = ext === '.html' ? 'text/html; charset=utf-8'
                    : ext === '.js' ? 'application/javascript; charset=utf-8'
                    : ext === '.css' ? 'text/css; charset=utf-8'
                    : 'application/octet-stream';
                return route.fulfill({ status: 200, contentType: ct, body: fs.readFileSync(filePath) });
            }
            return route.fulfill({ status: 404, body: 'Not found' });
        });

        await apkPage.goto('https://localhost/', { waitUntil: 'domcontentloaded' });
        await apkPage.waitForTimeout(1000);

        // Antes de seleccionar intermedia/avanzada (o incluso si se invoca fetchSalarioMinimoVigente durante init),
        // nunca debe dispararse una petición sin Bearer
        assert.strictEqual(
            smgRequestsAuthHeaders.filter(h => h !== 'Bearer apk.valid.jwt.token').length,
            0,
            'En arranque APK nunca debe emitirse petición a salario-minimo-vigente sin Bearer'
        );

        await apkPage.waitForSelector('#card-modalidad-avanzada', { state: 'attached' });
        await apkPage.evaluate(() => document.getElementById('card-modalidad-avanzada').click());
        await apkPage.waitForTimeout(600);

        const apkValue = await apkPage.$eval('#salario-minimo', (el) => el.value);
        assert.strictEqual(
            smgRequestsAuthHeaders.length,
            1,
            `En flujo autenticado APK debe haber exactamente 1 consulta al SMG (hubo ${smgRequestsAuthHeaders.length}: ${JSON.stringify(smgRequestsAuthHeaders)})`
        );
        assert.strictEqual(
            smgRequestsAuthHeaders[0],
            'Bearer apk.valid.jwt.token',
            'La primera y única consulta SMG en APK debe incluir Authorization Bearer recuperado de SecureStorage'
        );
        assert.strictEqual(apkValue, '315.04', 'El input salario-minimo debe cargar 315.04 en APK tras recuperar el token');
        console.log('  ✓ [Prueba 10] Flujo autenticado APK espera a initApkSession() y envía Bearer desde el primer request sin 401 previo');

        await apkContext.close();
    } finally {
        await browser.close();
        srv.close();
    }
}

(async () => {
    console.log('=== INICIANDO PRUEBAS DE REGRESIÓN: SALARIO MÍNIMO LOADING Y CACHÉ DE CONTINGENCIA ===');
    try {
        await runBackendCacheTests();
        await runFrontendTests();
        console.log('\n=== TODAS LAS 13 PRUEBAS DE REGRESIÓN PASARON EXITOSAMENTE (100% OK) ===');
        process.exit(0);
    } catch (err) {
        console.error('\n❌ FALLO EN PRUEBAS:', err);
        process.exit(1);
    }
})();
