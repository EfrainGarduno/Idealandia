'use strict';
process.env.NODE_ENV = 'test';

/*
 * Etapa 1N-AE (host): backend Gateway REAL + MySQL desechable + instrumentacion
 * Android en emulator-5554 de la variante gwoutboxtest.
 *
 * - MySQL exclusivamente 127.0.0.1:33306 / gateway_1nae_test (verificado por SQL).
 * - Express en 127.0.0.1:<puerto efimero> con registerSmsGatewayRoutes() y
 *   createSmsGatewayService() reales; pool solo a gateway_1nae_test.
 * - Preparacion sintetica (seccion 7): INSERT directo de dispositivo/cola como
 *   fixture, y autorizacion+compromiso por rutas HTTP reales (host).
 * - Unico 500 transitorio inyectado por middleware ANTES del router real, solo
 *   en el primer POST /resultado del UUID E (seccion 10.E).
 * - adb reverse tcp:<puerto> creado tras comprobar que no existia; retirado al final.
 * - La instrumentacion Android ejecuta el motor real (PendingIntent -> receiver
 *   -> handler -> SQLite -> flushOutbox -> GatewayApiClient real). Este harness
 *   solo aporta el servidor, siembra, reverse, lanza la instrumentacion y
 *   verifica el estado final en MySQL y el registro HTTP (nunca imprime secretos).
 * - Sin Pull, sin ACK, sin heartbeat, sin SMS, sin Samsung, sin dispositivo 35.
 */

const assert = require('assert');
const { execFile } = require('child_process');
const express = require('express');
const mysql = require('mysql2/promise');
const { createSmsGatewayService } = require('../smsGatewayService');
const { registerSmsGatewayRoutes } = require('../smsGatewayRoutes');

const EXPECTED = { host: '127.0.0.1', port: 33306, database: 'gateway_1nae_test', user: 'gw1nae' };
const PASSWORD = 'solo-pruebas-locales-1NAE';
const PRIMARY = { uuid: '1NAE-device-uuid-000000000001', secret: 'gw1nae-secret-sintetico-primario' };
const ADB = process.env.GW1NAE_ADB || 'C:\\Users\\ASUS\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe';
const SERIAL = 'emulator-5554';
const TEST_CLASS = 'mx.com.idealandia.app.gateway.GatewayOutboxE2ETest';

const UUID_B = '1NAE-b-00000000-0001';
const LEASE_B = 'lease-1NAE-b-0001';
const UUID_E = '1NAE-e-00000000-0002';
const LEASE_E = 'lease-1NAE-e-0002';
const UUID_F = '1NAE-f-00000000-0003';
const LEASE_F_OK = 'lease-1NAE-f-0003-ok';
const UUID_G = '1NAE-g-00000000-0004';
const LEASE_G = 'lease-1NAE-g-0004';

if (EXPECTED.host !== '127.0.0.1' || EXPECTED.port !== 33306 || EXPECTED.database !== 'gateway_1nae_test') {
    console.error('ABORTADO: destino distinto de la instancia desechable 1N-AE.');
    process.exit(2);
}

let pool = null;
let server = null;
let baseUrl = '';
let httpPort = 0;
let primaryId = null;
let phase = 'prep';
let reverseCreated = false;
let transient500Used = false;
const httpLog = [];

function adb(args, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        execFile(ADB, ['-s', SERIAL].concat(args), { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
            (err, stdout, stderr) => {
                const out = `${stdout || ''}${stderr || ''}`;
                if (err) reject(new Error(`adb ${args.slice(0, 2).join(' ')} fallo (sin argumentos): ${out.trim()}`));
                else resolve(out);
            });
    });
}

async function httpPost(p, body, creds = PRIMARY) {
    const res = await fetch(baseUrl + p, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Gateway-Device-Id': creds.uuid,
            Authorization: `Bearer ${creds.secret}`
        },
        body: JSON.stringify(body || {})
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
    return { status: res.status, json };
}

async function insertDevice(creds) {
    const [ins] = await pool.execute(
        `INSERT INTO sms_gateway_dispositivos
         (device_uuid, nombre, estado, secret_hash, secret_prefix, secret_version, sim_identity_mode, sim_card_id,
          sim_is_embedded, sim_validada, requires_revalidation, sim_identity_epoch, auth_generation, send_sms_concedido)
         VALUES (?, ?, 'ACTIVO', SHA2(?, 256), 'gw1nae', 1, 'CARD_ID', 9101, 0, 1, 0, 7, 1, 1)`,
        [creds.uuid, 'Sintetico 1N-AE', creds.secret]
    );
    return ins.insertId;
}

async function seedMessage(uuid, lease) {
    await pool.execute(
        `INSERT INTO sms_gateway_cola
         (mensaje_uuid, idempotency_key, historial_id, dispositivo_asignado_id, destinatario_e164, cuerpo_sms,
          estado, prioridad, es_prueba, lease_token, lease_expires_at, expires_at)
         VALUES (?, ?, NULL, ?, '+525500000000', 'integracion outbox 1NAE', 'EN_PROCESO', 1, 0, ?,
                 DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR), DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR))`,
        [uuid, `idem-${uuid}`, primaryId, lease]
    );
}

async function colaRow(uuid) {
    const [rows] = await pool.execute(
        'SELECT estado, lease_token, dispositivo_asignado_id FROM sms_gateway_cola WHERE mensaje_uuid = ? LIMIT 1', [uuid]
    );
    return rows[0] || null;
}

async function authRows(uuid) {
    const [rows] = await pool.execute(
        'SELECT estado FROM sms_gateway_dispatch_authorizations WHERE mensaje_uuid = ? ORDER BY id ASC', [uuid]
    );
    return rows;
}

async function auditCount(uuid, eventoTipo) {
    const [rows] = await pool.execute(
        'SELECT COUNT(*) AS n FROM sms_gateway_auditoria WHERE mensaje_uuid = ? AND evento_tipo = ?', [uuid, eventoTipo]
    );
    return Number(rows[0].n);
}

async function prepareAndCommit(uuid) {
    const prep = await httpPost(`/api/gateway/sms/${uuid}/authorize-dispatch`, {});
    assert.strictEqual(prep.status, 200, `autorizar ${uuid}: code=${prep.json && prep.json.code}`);
    assert.ok(prep.json.dispatch_auth_token, `sin dispatch_auth_token en ${uuid}`);
    const commit = await httpPost(`/api/gateway/sms/${uuid}/commit-dispatch`, { dispatch_auth_token: prep.json.dispatch_auth_token });
    assert.strictEqual(commit.status, 200, `commit ${uuid}: code=${commit.json && commit.json.code}`);
    const rows = await authRows(uuid);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].estado, 'COMMITTED');
}

async function main() {
    pool = mysql.createPool({
        host: EXPECTED.host, port: EXPECTED.port, user: EXPECTED.user, password: PASSWORD,
        database: EXPECTED.database, connectionLimit: 10, waitForConnections: true, enableKeepAlive: false
    });

    const [[identity]] = await pool.execute('SELECT @@port AS port, @@datadir AS datadir, DATABASE() AS db, @@hostname AS hostName, VERSION() AS v');
    assert.strictEqual(Number(identity.port), 33306);
    assert.strictEqual(identity.db, 'gateway_1nae_test');
    assert.ok(String(identity.datadir).replace(/\\/g, '/').toLowerCase().includes('gw1nae-data'), identity.datadir);
    console.log(`MySQL desechable verificado: version=${identity.v} puerto=${identity.port} bd=${identity.db} datadir=${identity.datadir} host=${identity.hostName}`);

    const [[connInfo]] = await pool.execute(
        "SELECT CONNECTION_ID() AS cid, @@port AS p, DATABASE() AS d"
    );
    assert.strictEqual(connInfo.d, 'gateway_1nae_test');
    assert.strictEqual(Number(connInfo.p), 33306);

    await pool.execute('DELETE FROM sms_gateway_dispatch_authorizations');
    await pool.execute('DELETE FROM sms_gateway_cola');
    await pool.execute('DELETE FROM sms_gateway_auditoria');
    await pool.execute('DELETE FROM sms_gateway_dispositivos');
    await pool.execute('DELETE FROM notificaciones_historial');
    primaryId = await insertDevice(PRIMARY);

    const svc = createSmsGatewayService({ pool });
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        const entry = { phase, method: req.method, path: req.path, status: null };
        httpLog.push(entry);
        res.on('finish', () => { entry.status = res.statusCode; });
        next();
    });
    // 10.E: unico 500 transitorio, antes de que la solicitud llegue al router real.
    app.use((req, res, next) => {
        if (req.method === 'POST' && req.path === `/api/gateway/sms/${UUID_E}/resultado` && !transient500Used) {
            transient500Used = true;
            return res.status(500).json({ error: 'transient controlado 1NAE', code: 'GW1NAE_TRANSIENT_500' });
        }
        return next();
    });
    registerSmsGatewayRoutes(app, {
        smsGatewayService: svc,
        requireFunctionality: () => (req, res, next) => next(),
        requirePermission: () => (req, res, next) => next()
    });

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const addr = server.address();
    assert.strictEqual(addr.address, '127.0.0.1');
    httpPort = addr.port;
    assert.ok(httpPort > 0 && httpPort !== 3306 && httpPort !== 33306, `puerto efimero inesperado ${httpPort}`);
    baseUrl = `http://127.0.0.1:${httpPort}`;
    console.log(`Backend real escuchando solo en ${baseUrl}`);

    // Fixtures sinteticos + autorizacion/compromiso por rutas reales (host).
    await seedMessage(UUID_B, LEASE_B);
    await seedMessage(UUID_E, LEASE_E);
    await seedMessage(UUID_F, LEASE_F_OK);
    await seedMessage(UUID_G, LEASE_G);
    for (const uuid of [UUID_B, UUID_E, UUID_F, UUID_G]) {
        await prepareAndCommit(uuid);
    }
    console.log('Preparacion sintetica lista: 4 mensajes con autorizacion COMMITTED (rutas reales authorize/commit).');

    // Entorno Android: serial explicito, variante instalada, sin reverse previo en este puerto.
    const emuState = (await adb(['get-state'])).trim();
    assert.strictEqual(emuState, 'device', `emulador no disponible: ${emuState}`);
    const variantPath = await adb(['shell', 'pm', 'path', 'mx.com.idealandia.app.gwoutboxtest']);
    assert.ok(variantPath.includes('mx.com.idealandia.app.gwoutboxtest'), 'la variante gwoutboxtest no esta instalada');
    const reverseList = await adb(['reverse', '--list']);
    const conflict = reverseList.split(/\r?\n/).some((line) => line.trim().startsWith(`tcp:${httpPort} `) || line.trim().startsWith(`tcp:${httpPort}\t`));
    assert.ok(!conflict, `ya existe un mapeo adb reverse para el puerto ${httpPort}; detenerse`);
    await adb(['reverse', `tcp:${httpPort}`, `tcp:${httpPort}`]);
    reverseCreated = true;
    console.log(`adb reverse creado para 127.0.0.1:${httpPort} (serial ${SERIAL}).`);

    phase = 'instrumentation';
    const instArgs = [
        'shell', 'am', 'instrument', '-w',
        '-e', 'class', TEST_CLASS,
        '-e', 'gw1naePort', String(httpPort),
        '-e', 'gw1naeDeviceUuid', PRIMARY.uuid,
        '-e', 'gw1naeDeviceSecret', PRIMARY.secret,
        'mx.com.idealandia.app.gwoutboxtest.test/androidx.test.runner.AndroidJUnitRunner'
    ];
    console.log('Ejecutando instrumentacion E2E en emulator-5554 (sin imprimir secretos)...');
    let instOut = '';
    try {
        instOut = await adb(instArgs, 900000);
    } catch (e) {
        instOut = `${e.message}\n${e.stdout || ''}`;
        console.log(instOut);
        throw new Error('instrumentacion fallo al ejecutarse');
    }
    console.log(instOut.trim());
    assert.ok(!/FAILURES|FAILURE/.test(instOut), 'la instrumentacion reporto FAILURES');
    const okMatch = instOut.match(/OK \((\d+) tests?\)/);
    assert.ok(okMatch, 'la instrumentacion no reporto OK (n tests)');
    console.log(`Instrumentacion Android OK (${okMatch[1]} tests).`);
    phase = 'verification';

    // Verificacion backend en MySQL (transiciones y auditorias por UUID).
    checks: {
        const b = await colaRow(UUID_B);
        assert.strictEqual(b.estado, 'ENTREGADO', 'B: cola');
        assert.strictEqual(b.lease_token, null, 'B: lease liberado');
        assert.strictEqual(Number(b.dispositivo_asignado_id), primaryId);
        assert.strictEqual((await authRows(UUID_B)).length, 1, 'B: una autorizacion');
        assert.strictEqual((await authRows(UUID_B))[0].estado, 'COMPLETED', 'B: autorizacion');
        assert.strictEqual(await auditCount(UUID_B, 'COLA_ENVIADO'), 1, 'B: auditoria ENVIADO unica');
        assert.strictEqual(await auditCount(UUID_B, 'COLA_ENTREGADO'), 1, 'B: auditoria ENTREGADO unica');
        assert.strictEqual(await auditCount(UUID_B, 'DESPACHO_AUTORIZACION_RESUELTA'), 1, 'B: resolucion unica');
        assert.strictEqual(await auditCount(UUID_B, 'DESPACHO_COMPROMETIDO'), 1, 'B: compromiso');

        const e = await colaRow(UUID_E);
        assert.strictEqual(e.estado, 'ENVIADO', 'E: cola');
        assert.strictEqual((await authRows(UUID_E))[0].estado, 'COMPLETED', 'E: autorizacion');
        assert.strictEqual(await auditCount(UUID_E, 'COLA_ENVIADO'), 1, 'E: auditoria ENVIADO unica tras reintento');

        const f = await colaRow(UUID_F);
        assert.strictEqual(f.estado, 'EN_PROCESO', 'F: cola intacta');
        assert.strictEqual(f.lease_token, LEASE_F_OK, 'F: lease backend intacto');
        assert.strictEqual((await authRows(UUID_F))[0].estado, 'COMMITTED', 'F: autorizacion intacta');
        assert.strictEqual(await auditCount(UUID_F, 'COLA_ENVIADO'), 0, 'F: sin auditoria ENVIADO');

        const g = await colaRow(UUID_G);
        assert.strictEqual(g.estado, 'ENTREGADO', 'G: cola');
        assert.strictEqual((await authRows(UUID_G))[0].estado, 'COMPLETED', 'G: autorizacion');
        assert.strictEqual(await auditCount(UUID_G, 'COLA_ENVIADO'), 1, 'G: auditoria ENVIADO');
        assert.strictEqual(await auditCount(UUID_G, 'COLA_ENTREGADO'), 1, 'G: auditoria ENTREGADO');
    }
    console.log('Verificacion MySQL OK: B/E/F/G con estados, autorizaciones y auditorias esperados.');

    // Registro HTTP: prohibidos en todas las fases; allowlist estricta en la fase Android.
    const forbidden = httpLog.filter((x) => /\/(pull|ack)$/.test(x.path) || x.path.includes('heartbeat')
        || x.path.includes('/enroll') || x.path.includes('harness-token') || x.path.includes('rotate-secret'));
    assert.strictEqual(forbidden.length, 0, `rutas prohibidas detectadas: ${JSON.stringify(forbidden)}`);
    const androidReqs = httpLog.filter((x) => x.phase === 'instrumentation');
    const outside = androidReqs.filter((x) => !(x.path === '/api/gateway/sms/authorized-sim'
        || /^\/api\/gateway\/sms\/[^/]+\/resultado$/.test(x.path)));
    assert.strictEqual(outside.length, 0, `requests Android fuera del allowlist: ${JSON.stringify(outside)}`);
    const countPath = (re) => androidReqs.filter((x) => re.test(x.path)).length;
    assert.ok(countPath(/^\/api\/gateway\/sms\/authorized-sim$/) >= 3, 'A: se esperaban autenticaciones GET');
    assert.strictEqual(countPath(new RegExp(UUID_B + '/resultado')), 4, 'B/D: ENVIADO+replay y ENTREGADO+replay');
    assert.strictEqual(countPath(new RegExp(UUID_E + '/resultado')), 2, 'E: 500 + reintento real');
    assert.strictEqual(countPath(new RegExp(UUID_F + '/resultado')), 1, 'F: unico intento 409');
    assert.strictEqual(countPath(new RegExp(UUID_G + '/resultado')), 2, 'G: ENVIADO + ENTREGADO tras reinicio');
    const e500 = httpLog.filter((x) => x.path === `/api/gateway/sms/${UUID_E}/resultado` && x.status === 500);
    assert.strictEqual(e500.length, 1, 'E: exactamente un 500 transitorio');
    assert.ok(transient500Used, 'E: el 500 transitorio no se ejercito');
    console.log(`Registro HTTP OK: ${androidReqs.length} requests Android (solo authorized-sim + resultado), cero Pull/ACK/heartbeat.`);

    console.log('ALL_GATEWAY_OUTBOX_E2E_1NAE_TESTS_PASSED');
}

main()
    .catch((err) => {
        console.error('FALLO E2E 1N-AE:', err && err.stack ? err.stack : err);
        process.exitCode = 1;
    })
    .finally(async () => {
        if (reverseCreated && httpPort) {
            try {
                await adb(['reverse', '--remove', `tcp:${httpPort}`]);
                const after = await adb(['reverse', '--list']);
                const stillThere = after.split(/\r?\n/).some((line) => line.trim().startsWith(`tcp:${httpPort} `) || line.trim().startsWith(`tcp:${httpPort}\t`));
                console.log(stillThere ? `AVISO: reverse tcp:${httpPort} aun presente` : `adb reverse tcp:${httpPort} retirado.`);
            } catch (e) {
                console.log('AVISO: no se pudo retirar el adb reverse:', e.message);
            }
        }
        try { if (server) await new Promise((resolve) => server.close(resolve)); } catch (e) { void e; }
        try { if (pool) await pool.end(); } catch (e) { void e; }
    });
