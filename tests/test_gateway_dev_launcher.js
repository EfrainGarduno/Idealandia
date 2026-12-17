const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const request = require('supertest');

const launcher = require('../scripts/dev-https-launcher');
const { createSmsGatewayService } = require('../smsGatewayService');

const ROOT = path.resolve(__dirname, '..');
const VALID_UUID = '85e67b77-0889-48f6-8574-fade91135274';
const VALID_TOKEN = 'gw1_test_secret_value';
const REVOKED_UUID = '11111111-2222-3333-4444-555555555555';
const DUMMY_PASSWORD = 'dummy-password-for-tests-only';

function sha256Hex(value) {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function stateRow() {
    return {
        sim_validada: 1,
        sim_identity_mode: 'CARD_ID',
        sim_card_id: 10,
        sim_is_embedded: 0,
        sim_carrier_id: 2476,
        sim_mcc: '334',
        sim_mnc: '140',
        sim_mcc_mnc: '334140',
        sim_slot_index: 0,
        sim_identity_epoch: 7,
        requires_revalidation: 0,
        estado: 'ACTIVO',
        auth_generation: 1,
        send_sms_concedido: 0,
    };
}

function createFakeRawPool({ databaseName = 'idealandia_dev' } = {}) {
    const devicesByUuid = new Map([
        [VALID_UUID, { id: 35, device_uuid: VALID_UUID, secret_hash: sha256Hex(VALID_TOKEN), estado: 'ACTIVO' }],
        [REVOKED_UUID, { id: 36, device_uuid: REVOKED_UUID, secret_hash: sha256Hex('gw1_revoked_token'), estado: 'REVOCADO' }],
    ]);
    const calls = [];
    let ended = false;
    return {
        calls,
        get ended() { return ended; },
        async execute(sql, params = []) {
            calls.push({ sql: String(sql), params: Array.isArray(params) ? [...params] : params });
            const normalized = String(sql).replace(/\s+/g, ' ').trim();
            if (normalized === 'SELECT DATABASE()') {
                return [[{ database: databaseName }]];
            }
            if (normalized.includes('INSERT INTO sms_gateway_auditoria')) {
                return [{ affectedRows: 1 }];
            }
            if (normalized.includes('WHERE device_uuid = ?')) {
                const dev = devicesByUuid.get(params[0]);
                return [dev ? [{ ...dev }] : []];
            }
            if (normalized.includes('WHERE id = ?')) {
                return [params[0] === 35 ? [stateRow()] : []];
            }
            throw new Error(`SQL inesperado en fake pool: ${normalized.slice(0, 60)}`);
        },
        async end() { ended = true; },
    };
}

function createServiceWithGuard(fakePool) {
    const guarded = launcher.createReadOnlyPoolGuard(fakePool);
    return { service: createSmsGatewayService({ pool: guarded }), guarded };
}

function validEnv(overrides = {}) {
    return {
        DB_HOST: '127.0.0.1',
        DB_PORT: '3306',
        DB_USER: 'dev_user',
        DB_PASSWORD: DUMMY_PASSWORD,
        DB_NAME: 'idealandia_dev',
        HTTPS_HOST: '127.0.0.1',
        HTTPS_PORT: '8443',
        TLS_CERT_PATH: 'C:\\fake\\cert.pem',
        TLS_KEY_PATH: 'C:\\fake\\key.pem',
        ...overrides,
    };
}

class FakeHttpsServer extends EventEmitter {
    listen(port, host) {
        this.listenArgs = [port, host];
        process.nextTick(() => this.emit('listening'));
        return this;
    }
    close(cb) { if (cb) cb(); }
}

function fakeStartDeps(fakePool, { databaseName, readFileSync } = {}) {
    let createPoolCalls = 0;
    let httpsServerCalls = 0;
    const servers = [];
    const deps = {
        createPool: () => { createPoolCalls++; return fakePool; },
        readFileSync: readFileSync || (() => Buffer.from('fake-tls-material')),
        createHttpsServer: (_opts, _app) => {
            httpsServerCalls++;
            const server = new FakeHttpsServer();
            servers.push(server);
            return server;
        },
    };
    return {
        deps,
        servers,
        stats: () => ({ createPoolCalls, httpsServerCalls }),
    };
}

function assertNoWrites(calls) {
    for (const call of calls) {
        const sql = call.sql.replace(/\s+/g, ' ').trim().toUpperCase();
        assert.ok(!/\bINSERT\b|\bUPDATE\b|\bDELETE\b|\bREPLACE\b|\bALTER\b|\bDROP\b|\bCREATE\b|\bTRUNCATE\b/.test(sql), `no debe haber escrituras: ${sql.slice(0, 80)}`);
    }
}

let passed = 0;
function ok(name) {
    passed++;
    console.log(`ok ${passed} - ${name}`);
}

async function testEnvironmentGuards() {
    const cfg = launcher.validateDevEnvironment(validEnv());
    assert.strictEqual(cfg.dbName, 'idealandia_dev');
    assert.strictEqual(cfg.httpsPort, 8443);
    ok('entorno válido pasa las validaciones');

    assert.throws(
        () => launcher.validateDevEnvironment(validEnv({ DB_NAME: 'idealandia' })),
        (e) => e.code === 'DEV_ENV_INVALID' && /DB_NAME debe ser exactamente idealandia_dev/.test(e.message)
    );
    ok('1. DB_NAME distinto de idealandia_dev aborta');

    assert.throws(
        () => launcher.validateDevEnvironment(validEnv({ DB_HOST: '192.168.1.10' })),
        (e) => e.code === 'DEV_ENV_INVALID' && /DB_HOST debe ser loopback/.test(e.message)
    );
    ok('2. DB_HOST no loopback aborta');

    assert.throws(
        () => launcher.validateDevEnvironment(validEnv({ HTTPS_HOST: '0.0.0.0' })),
        (e) => e.code === 'DEV_ENV_INVALID' && /HTTPS_HOST debe ser exactamente 127\.0\.0\.1/.test(e.message)
    );
    ok('3. HTTPS_HOST distinto de 127.0.0.1 aborta');

    assert.throws(
        () => launcher.validateDevEnvironment(validEnv({ DB_USER: undefined })),
        (e) => e.code === 'DEV_ENV_INVALID' && /DB_USER ausente/.test(e.message) && !e.message.includes(DUMMY_PASSWORD)
    );
    ok('4. variable obligatoria ausente aborta sin mostrar secretos');

    assert.throws(
        () => launcher.validateDevEnvironment(validEnv({ HTTPS_PORT: '3000' })),
        (e) => e.code === 'DEV_ENV_INVALID' && /HTTPS_PORT debe ser exactamente 8443/.test(e.message)
    );
    ok('extra. HTTPS_PORT distinto de 8443 aborta');

    assert.strictEqual(launcher.loadExplicitEnvFile(null), false);
    assert.throws(
        () => launcher.loadExplicitEnvFile('../fuera.env'),
        (e) => e.code === 'DEV_ENV_FILE_INVALID'
    );
    assert.throws(
        () => launcher.loadExplicitEnvFile('.env.dev.no-existe'),
        (e) => e.code === 'DEV_ENV_FILE_INVALID'
    );
    ok('6. sin --env-file no se carga ningún .env; fuera del proyecto se rechaza');

    const source = fs.readFileSync(path.join(ROOT, 'scripts', 'dev-https-launcher.js'), 'utf8');
    assert.ok(!source.includes("require('../server')"), 'el lanzador no debe importar server.js');
    assert.ok(!source.includes('Idealandia-local'), 'el lanzador no debe referenciar otros proyectos');
    assert.ok(!source.includes("require('dotenv').config()"), 'no debe haber dotenv por defecto');
    assert.ok(source.includes("require('dotenv').config({ path: resolved })"), 'dotenv solo con ruta explícita');
    assert.ok(!source.includes('express.static'), 'sin express.static');
    assert.ok(!source.includes('createNotificacionesService'), 'sin inicializar notificaciones');
    assert.ok(!source.includes('initMailTransporter'), 'sin inicializar correo');
    assert.ok(!source.includes('registerSmsGatewayRoutes'), 'sin registrar todas las rutas Gateway');
    const serverJsPath = path.join(ROOT, 'server.js');
    assert.ok(!Object.keys(require.cache).includes(serverJsPath), 'server.js no debe estar cargado en este proceso');
    ok('7/8/10. no importa server.js ni inicializa módulos generales del servidor');
}

async function testStartLauncher() {
    // 1-5 a nivel de arranque: validación antes de crear pool.
    {
        const fakePool = createFakeRawPool();
        const { deps, stats } = fakeStartDeps(fakePool);
        await assert.rejects(
            () => launcher.startDevHttpsLauncher({ env: validEnv({ DB_NAME: 'idealandia' }), deps }),
            (e) => e.code === 'DEV_ENV_INVALID'
        );
        assert.strictEqual(stats().createPoolCalls, 0);
        ok('1. DB_NAME incorrecto aborta antes de crear el pool');
    }
    {
        const fakePool = createFakeRawPool();
        const { deps, stats } = fakeStartDeps(fakePool, {
            readFileSync: () => { throw new Error('ENOENT fake'); },
        });
        await assert.rejects(
            () => launcher.startDevHttpsLauncher({ env: validEnv(), deps }),
            (e) => e.code === 'DEV_TLS_FILES_UNREADABLE'
        );
        assert.strictEqual(stats().createPoolCalls, 0);
        ok('extra. TLS ilegible aborta antes de crear el pool y sin contenido en el mensaje');
    }
    {
        const fakePool = createFakeRawPool({ databaseName: 'otra_base' });
        const { deps, stats } = fakeStartDeps(fakePool);
        await assert.rejects(
            () => launcher.startDevHttpsLauncher({ env: validEnv(), deps }),
            (e) => e.code === 'DEV_DB_MISMATCH'
        );
        assert.strictEqual(fakePool.ended, true);
        assert.strictEqual(stats().httpsServerCalls, 0);
        ok('5. SELECT DATABASE() distinto cierra el pool y no levanta HTTPS');
    }
    {
        const fakePool = createFakeRawPool();
        const { deps, servers } = fakeStartDeps(fakePool);
        const started = await launcher.startDevHttpsLauncher({ env: validEnv(), deps });
        assert.strictEqual(servers.length, 1);
        assert.deepStrictEqual(servers[0].listenArgs, [8443, '127.0.0.1']);
        assert.strictEqual(started.config.dbName, 'idealandia_dev');
        assert.strictEqual(fakePool.calls[0].sql.replace(/\s+/g, ' ').trim(), 'SELECT DATABASE()');
        assertNoWrites(fakePool.calls);
        ok('arranque feliz: verifica DATABASE() y escucha solo en 127.0.0.1:8443 sin escrituras');
    }
}

async function testSqlGuard() {
    const fakePool = createFakeRawPool();
    const guard = launcher.createReadOnlyPoolGuard(fakePool);

    const AUTH_SQL = 'SELECT id, device_uuid, secret_hash, estado, sim_validada, sim_identity_mode, sim_card_id, sim_iccid_hash, iccid_accesible, sim_is_embedded, sim_mcc, sim_mnc, sim_slot_index, sim_carrier_id, sim_mcc_mnc, sim_sub_id_actual, sim_identity_epoch, requires_revalidation, send_sms_concedido FROM sms_gateway_dispositivos WHERE device_uuid = ? LIMIT 1';
    const accepted = [
        ['SELECT id, device_uuid, secret_hash, estado,\n sim_validada, sim_identity_mode, sim_card_id, sim_iccid_hash, iccid_accesible,\n sim_is_embedded, sim_mcc, sim_mnc, sim_slot_index, sim_carrier_id, sim_mcc_mnc, sim_sub_id_actual,\n sim_identity_epoch, requires_revalidation, send_sms_concedido\n FROM sms_gateway_dispositivos\n WHERE device_uuid = ?\n LIMIT 1', [VALID_UUID]],
        ['SELECT sim_validada, sim_identity_mode, sim_card_id, sim_is_embedded, sim_carrier_id, sim_mcc, sim_mnc, sim_mcc_mnc, sim_slot_index, sim_identity_epoch,\n requires_revalidation, estado, auth_generation, send_sms_concedido\n FROM sms_gateway_dispositivos\n WHERE id = ?\n LIMIT 1', [35]],
        ['SELECT DATABASE()', []],
    ];
    for (const [sql, params] of accepted) {
        const rule = launcher.matchAllowedSql(sql, params);
        assert.ok(rule && typeof rule.id === 'string');
    }
    ok('11. acepta únicamente las consultas exactas autorizadas');

    const rejected = [
        ['SELECT * FROM sms_gateway_dispositivos WHERE device_uuid = ? LIMIT 1', [VALID_UUID]],
        [AUTH_SQL, []],
        [AUTH_SQL, [VALID_UUID, 'extra']],
        [AUTH_SQL, [35]],
        [`SELECT id, device_uuid, secret_hash, estado FROM sms_gateway_dispositivos WHERE device_uuid = '${VALID_UUID}' LIMIT 1`, []],
        ['SELECT DATABASE(); SELECT 1', []],
        ['SELECT DATABASE() INTO OUTFILE \'/tmp/x\'', []],
        ['SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE', [35]],
        ['WITH t AS (SELECT 1) SELECT * FROM t', []],
        ['INSERT INTO sms_gateway_auditoria (evento_tipo) VALUES (?)', ['X']],
        ['UPDATE sms_gateway_dispositivos SET estado = ? WHERE id = ?', ['ACTIVO', 35]],
        ['DELETE FROM sms_gateway_dispositivos WHERE id = ?', [35]],
        ['ALTER TABLE sms_gateway_dispositivos ADD COLUMN x INT', []],
        ['DROP TABLE sms_gateway_dispositivos', []],
        ['SELECT SLEEP(5)', []],
        ['CALL algun_procedimiento()', []],
        ['SELECT sim_validada FROM sms_gateway_dispositivos WHERE id = ?', [35]],
    ];
    for (const [sql, params] of rejected) {
        assert.throws(() => launcher.matchAllowedSql(sql, params), (e) => e.code === 'SQL_NOT_ALLOWED' && !e.message.includes(VALID_UUID));
    }
    ok('12-17. rechaza distintas, escrituras, INTO/FOR UPDATE, múltiples, CTE, sin parametrizar y con params incorrectos');

    await assert.rejects(() => guard.query('SELECT DATABASE()'), (e) => e.code === 'SQL_NOT_ALLOWED');
    assert.throws(() => guard.getConnection(), (e) => e.code === 'SQL_NOT_ALLOWED');
    ok('extra. el guard no expone query() ni getConnection()');

    await guard.execute('SELECT DATABASE()', []);
    assert.strictEqual(fakePool.calls.length, 1);
}

async function testAuthQueryColumns() {
    const EXPECTED_COLUMNS = [
        'id', 'device_uuid', 'secret_hash', 'estado',
        'sim_validada', 'sim_identity_mode', 'sim_card_id', 'sim_iccid_hash', 'iccid_accesible',
        'sim_is_embedded', 'sim_mcc', 'sim_mnc', 'sim_slot_index', 'sim_carrier_id', 'sim_mcc_mnc', 'sim_sub_id_actual',
        'sim_identity_epoch', 'requires_revalidation', 'send_sms_concedido',
    ];
    const EXPECTED_AUTH_SQL = 'SELECT id, device_uuid, secret_hash, estado, sim_validada, sim_identity_mode, sim_card_id, sim_iccid_hash, iccid_accesible, sim_is_embedded, sim_mcc, sim_mnc, sim_slot_index, sim_carrier_id, sim_mcc_mnc, sim_sub_id_actual, sim_identity_epoch, requires_revalidation, send_sms_concedido FROM sms_gateway_dispositivos WHERE device_uuid = ? LIMIT 1';

    const fakePool = createFakeRawPool();
    const service = createSmsGatewayService({ pool: fakePool });
    const authed = await service.autenticarDispositivo({ deviceUuid: VALID_UUID, bearerToken: VALID_TOKEN, auditFailedAttempts: false });
    assert.strictEqual(authed.id, 35);
    assert.strictEqual(authed.estado, 'ACTIVO');

    const authCall = fakePool.calls.find((c) => c.sql.includes('FROM sms_gateway_dispositivos'));
    assert.ok(authCall, 'la autenticación debe ejecutar una consulta al pool');
    const normalized = authCall.sql.replace(/\s+/g, ' ').trim();
    assert.strictEqual(normalized, EXPECTED_AUTH_SQL);
    assert.ok(!normalized.includes('*'), 'la consulta de autenticación no debe usar SELECT *');
    const columnList = normalized.slice('SELECT '.length, normalized.indexOf(' FROM ')).split(',').map((s) => s.trim());
    assert.deepStrictEqual(columnList, EXPECTED_COLUMNS);
    assert.deepStrictEqual(authCall.params, [VALID_UUID], 'el UUID debe viajar como parámetro enlazado único');
    assertNoWrites(fakePool.calls);
    ok('auth: SQL exacta con lista explícita de columnas, sin SELECT *, parámetro enlazado y sin escrituras');

    const launcherSource = fs.readFileSync(path.join(ROOT, 'scripts', 'dev-https-launcher.js'), 'utf8');
    assert.ok(!launcherSource.includes('SELECT *'), 'el lanzador no debe contener SELECT *');
    const serviceSource = fs.readFileSync(path.join(ROOT, 'smsGatewayService.js'), 'utf8');
    const authStart = serviceSource.indexOf('async function autenticarDispositivo');
    const authEnd = serviceSource.indexOf('async function obtenerEstadoDispositivoSoloLectura');
    assert.ok(authStart > -1 && authEnd > authStart, 'debe localizarse autenticarDispositivo en el servicio');
    const authSection = serviceSource.slice(authStart, authEnd);
    assert.ok(!authSection.includes('SELECT *'), 'autenticarDispositivo no debe usar SELECT *');
    ok('auth: ni el lanzador ni la ruta de autenticación reutilizada contienen SELECT *');
}

async function testAuditBehavior() {
    // Con auditFailedAttempts=false (ruta dev): ningún INSERT ni siquiera fallando.
    {
        const fakePool = createFakeRawPool();
        const service = createSmsGatewayService({ pool: fakePool });
        await assert.rejects(
            () => service.autenticarDispositivo({ deviceUuid: '00000000-0000-0000-0000-000000000000', bearerToken: 'gw1_x', auditFailedAttempts: false }),
            (e) => e.code === 'GATEWAY_INVALID_CREDENTIALS'
        );
        await assert.rejects(
            () => service.autenticarDispositivo({ deviceUuid: VALID_UUID, bearerToken: 'gw1_wrong', auditFailedAttempts: false }),
            (e) => e.code === 'GATEWAY_INVALID_CREDENTIALS'
        );
        await assert.rejects(
            () => service.autenticarDispositivo({ deviceUuid: REVOKED_UUID, bearerToken: 'gw1_revoked_token', auditFailedAttempts: false }),
            (e) => e.code === 'GATEWAY_REVOKED'
        );
        assertNoWrites(fakePool.calls);
        ok('22. auth fallida con auditFailedAttempts=false no inserta auditoría');
    }
    // Por defecto (resto de rutas): la auditoría de fallos se mantiene.
    {
        const fakePool = createFakeRawPool();
        const service = createSmsGatewayService({ pool: fakePool });
        await assert.rejects(
            () => service.autenticarDispositivo({ deviceUuid: VALID_UUID, bearerToken: 'gw1_wrong' }),
            (e) => e.code === 'GATEWAY_INVALID_CREDENTIALS'
        );
        assert.ok(fakePool.calls.some((c) => c.sql.includes('INSERT INTO sms_gateway_auditoria')));
        ok('24. sin la opción, la auditoría de fallos de las demás rutas se conserva');
    }
}

async function testEndpoint() {
    const fakePool = createFakeRawPool();
    const { service } = createServiceWithGuard(fakePool);
    const app = launcher.createDevApp({ service });
    const agent = request.agent(app);

    const validHeaders = {
        'X-Gateway-Device-Id': VALID_UUID,
        Authorization: `Bearer ${VALID_TOKEN}`,
    };

    const res = await agent.get('/api/gateway/sms/authorized-sim?id=999').set(validHeaders);
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(Object.keys(res.body).sort(), [
        'auth_generation', 'estado_dispositivo', 'requires_revalidation', 'send_sms_concedido',
        'sim_card_id', 'sim_carrier_id', 'sim_identity_epoch', 'sim_identity_mode', 'sim_is_embedded',
        'sim_mcc', 'sim_mcc_mnc', 'sim_mnc', 'sim_slot_index', 'sim_validada',
    ]);
    assert.strictEqual(res.body.sim_identity_epoch, 7);
    assert.strictEqual(res.body.sim_carrier_id, 2476);
    assert.strictEqual(res.body.sim_is_embedded, false);
    assert.strictEqual(res.body.send_sms_concedido, false);
    assert.ok(!JSON.stringify(res.body).includes(VALID_TOKEN));
    assert.ok(!JSON.stringify(res.body).includes('secret_hash'));
    const estadoCall = fakePool.calls.find((c) => c.sql.includes('WHERE id = ?'));
    assert.ok(estadoCall, 'debe consultar el estado por el id autenticado');
    assert.deepStrictEqual(estadoCall.params, [35], 'el ?id=999 del frontend debe ignorarse');
    ok('18/21/27. GET válido responde la identidad del dispositivo autenticado, sin secretos');

    const postRes = await agent.post('/api/gateway/sms/authorized-sim').set(validHeaders).send({});
    assert.strictEqual(postRes.status, 404);
    ok('19. POST responde 404');

    for (const p of ['/', '/api/gateway/sms/heartbeat', '/api/gateway/sms/pull', '/api/gateway/sms/authorized-sim/', '/api/live-token']) {
        const r = await agent.get(p).set(validHeaders);
        assert.strictEqual(r.status, 404, `${p} debe ser 404`);
    }
    ok('20. cualquier otra ruta GET responde 404');

    const noCreds = await agent.get('/api/gateway/sms/authorized-sim');
    assert.strictEqual(noCreds.status, 401);
    const wrongSecret = await agent.get('/api/gateway/sms/authorized-sim')
        .set({ 'X-Gateway-Device-Id': VALID_UUID, Authorization: 'Bearer gw1_wrong' });
    assert.strictEqual(wrongSecret.status, 401);
    const revoked = await agent.get('/api/gateway/sms/authorized-sim')
        .set({ 'X-Gateway-Device-Id': REVOKED_UUID, Authorization: 'Bearer gw1_revoked_token' });
    assert.strictEqual(revoked.status, 403);
    assert.strictEqual(revoked.body.code, 'GATEWAY_REVOKED');
    ok('extra. sin credenciales 401, secreto incorrecto 401, revocado 403');

    assertNoWrites(fakePool.calls);
    ok('23/36. autenticación correcta y fallida: cero escrituras en toda la sesión');
}

async function testLimitersInDevelopment() {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
        // Limiter por dispositivo: 120 OK y la 121ª es 429 (solo tras autenticar).
        {
            const fakePool = createFakeRawPool();
            const { service } = createServiceWithGuard(fakePool);
            const agent = request.agent(launcher.createDevApp({ service }));
            const headers = { 'X-Gateway-Device-Id': VALID_UUID, Authorization: `Bearer ${VALID_TOKEN}` };
            let lastStatus = null;
            for (let i = 1; i <= 121; i++) {
                const r = await agent.get('/api/gateway/sms/authorized-sim').set(headers);
                lastStatus = r.status;
                if (i <= 120) assert.strictEqual(r.status, 200, `petición ${i} debe pasar`);
            }
            assert.strictEqual(lastStatus, 429);
            ok('25/26. limiter por dispositivo (120/15min) funciona en development y solo tras autenticar');
        }
        // Sin autenticar nunca se alcanza el limiter por dispositivo: todo 401.
        {
            const fakePool = createFakeRawPool();
            const { service } = createServiceWithGuard(fakePool);
            const agent = request.agent(launcher.createDevApp({ service }));
            for (let i = 1; i <= 130; i++) {
                const r = await agent.get('/api/gateway/sms/authorized-sim')
                    .set({ 'X-Gateway-Device-Id': VALID_UUID, Authorization: 'Bearer gw1_wrong' });
                assert.strictEqual(r.status, 401, `fallo ${i} debe ser 401, no 429`);
            }
            assertNoWrites(fakePool.calls);
            ok('26. los fallos pre-auth no cuentan para el limiter por dispositivo ni escriben nada');
        }
    } finally {
        if (prevEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevEnv;
    }
}

async function runTests() {
    await testEnvironmentGuards();
    await testStartLauncher();
    await testSqlGuard();
    await testAuthQueryColumns();
    await testAuditBehavior();
    await testEndpoint();
    await testLimitersInDevelopment();
    console.log(`ALL_GATEWAY_DEV_LAUNCHER_TESTS_PASSED (${passed} grupos)`);
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
