'use strict';
process.env.NODE_ENV = 'test';

/*
 * Etapa 1N-AF (host): backend Gateway REAL + MySQL desechable + TRES servidores
 * HTTPS loopback reales (bueno, CA desconocida, hostname incorrecto) +
 * instrumentacion Android en emulator-5554 de la variante gwoutboxtest, que
 * usa GatewayApiClient con su DefaultHttpsTransport predeterminado (ningun
 * transporte inyectado), PKI de pruebas anclada solo en src/debug de la variante.
 *
 * - MySQL exclusivamente 127.0.0.1:33306 / gateway_1naf_test (verificado por SQL).
 * - Express real detras de https.createServer por puerto efimero; el host
 *   autoriza/compromete por HTTPS real validando la CA buena.
 * - Unico 500 transitorio inyectado por middleware antes del router, solo en el
 *   primer POST /resultado del UUID E y solo en el servidor bueno.
 * - adb reverse por puerto (creados tras comprobar que no existian; retirados
 *   al final). Sin Pull, sin ACK, sin heartbeat, sin SMS, sin Samsung.
 * - Nunca imprime secretos.
 */

const assert = require('assert');
const { execFile } = require('child_process');
const fs = require('fs');
const https = require('https');
const path = require('path');
const express = require('express');
const mysql = require('mysql2/promise');
const { createSmsGatewayService } = require('../smsGatewayService');
const { registerSmsGatewayRoutes } = require('../smsGatewayRoutes');

const EXPECTED = { host: '127.0.0.1', port: 33306, database: 'gateway_1naf_test', user: 'gw1naf' };
const PASSWORD = 'solo-pruebas-locales-1NAF';
const PRIMARY = { uuid: '1NAF-device-uuid-000000000001', secret: 'gw1naf-secret-sintetico-primario' };
const ADB = process.env.GW1NAF_ADB || 'C:\\Users\\ASUS\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe';
const SERIAL = 'emulator-5554';
const TEST_CLASS = 'mx.com.idealandia.app.gateway.GatewayOutboxE2ETest';
const TLS_DIR = path.join(process.env.LOCALAPPDATA || 'C:\\Users\\ASUS\\AppData\\Local', 'Idealandia', 'gateway-1naf-tls');

const UUID_B = '1NAF-b-00000000-0001';
const LEASE_B = 'lease-1NAF-b-0001';
const UUID_E = '1NAF-e-00000000-0002';
const LEASE_E = 'lease-1NAF-e-0002';
const UUID_F = '1NAF-f-00000000-0003';
const LEASE_F_OK = 'lease-1NAF-f-0003-ok';
const UUID_R = '1NAF-r-00000000-0009';
const LEASE_R = 'lease-1NAF-r-0009';
const UUID_U = '1NAF-u-00000000-0005';
const LEASE_U = 'lease-1NAF-u-0005';
const UUID_P = '1NAF-p-00000000-0007';
const LEASE_P = 'lease-1NAF-p-0007';
const UUID_NA = '1NAF-na-00000000-0010';
const LEASE_NA = 'lease-1NAF-na-0010';
const UUID_NB = '1NAF-nb-00000000-0011';
const LEASE_NB = 'lease-1NAF-nb-0011';

if (EXPECTED.host !== '127.0.0.1' || EXPECTED.port !== 33306 || EXPECTED.database !== 'gateway_1naf_test') {
    console.error('ABORTADO: destino distinto de la instancia desechable 1N-AF.');
    process.exit(2);
}

let pool = null;
const servers = { good: null, badca: null, badhost: null };
const ports = { good: 0, badca: 0, badhost: 0 };
const tlsErrors = { good: 0, badca: 0, badhost: 0 };
let goodCa = null;
let phase = 'prep';
let reversesCreated = [];
let transient500Used = false;
let primaryId = null;
const httpLog = [];

function adb(args, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        execFile(ADB, ['-s', SERIAL].concat(args), { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
            (err, stdout, stderr) => {
                const out = `${stdout || ''}${stderr || ''}`;
                if (err) reject(new Error(`adb ${args.slice(0, 2).join(' ')} fallo: ${out.trim()}`));
                else resolve(out);
            });
    });
}

function httpsPost(tag, p, body, creds = PRIMARY) {
    const data = JSON.stringify(body || {});
    const options = {
        hostname: '127.0.0.1',
        port: ports[tag],
        path: p,
        method: 'POST',
        ca: goodCa,
        rejectUnauthorized: true,
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data),
            'X-Gateway-Device-Id': creds.uuid,
            Authorization: `Bearer ${creds.secret}`
        }
    };
    return new Promise((resolve, reject) => {
        const req = https.request(options, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
                resolve({ status: res.statusCode, json });
            });
        });
        req.on('error', reject);
        req.end(data);
    });
}

async function insertDevice(creds) {
    const [ins] = await pool.execute(
        `INSERT INTO sms_gateway_dispositivos
         (device_uuid, nombre, estado, secret_hash, secret_prefix, secret_version, sim_identity_mode, sim_card_id,
          sim_is_embedded, sim_validada, requires_revalidation, sim_identity_epoch, auth_generation, send_sms_concedido)
         VALUES (?, ?, 'ACTIVO', SHA2(?, 256), 'gw1naf', 1, 'CARD_ID', 9101, 0, 1, 0, 7, 1, 1)`,
        [creds.uuid, 'Sintetico 1N-AF', creds.secret]
    );
    return ins.insertId;
}

async function seedMessage(uuid, lease) {
    await pool.execute(
        `INSERT INTO sms_gateway_cola
         (mensaje_uuid, idempotency_key, historial_id, dispositivo_asignado_id, destinatario_e164, cuerpo_sms,
          estado, prioridad, es_prueba, lease_token, lease_expires_at, expires_at)
         VALUES (?, ?, NULL, ?, '+525500000000', 'integracion outbox 1NAF', 'EN_PROCESO', 1, 0, ?,
                 DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR), DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR))`,
        [uuid, `idem-${uuid}`, primaryId, lease]
    );
}

async function colaRow(uuid) {
    const [rows] = await pool.execute(
        'SELECT estado, lease_token, error_codigo, dispositivo_asignado_id FROM sms_gateway_cola WHERE mensaje_uuid = ? LIMIT 1', [uuid]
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
    const prep = await httpsPost('good', `/api/gateway/sms/${uuid}/authorize-dispatch`, {});
    assert.strictEqual(prep.status, 200, `autorizar ${uuid}: code=${prep.json && prep.json.code}`);
    assert.ok(prep.json.dispatch_auth_token, `sin dispatch_auth_token en ${uuid}`);
    const commit = await httpsPost('good', `/api/gateway/sms/${uuid}/commit-dispatch`, { dispatch_auth_token: prep.json.dispatch_auth_token });
    assert.strictEqual(commit.status, 200, `commit ${uuid}: code=${commit.json && commit.json.code}`);
    const rows = await authRows(uuid);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].estado, 'COMMITTED');
}

function startHttpsServer(tag, keyFile, certFile, app) {
    const key = fs.readFileSync(path.join(TLS_DIR, keyFile));
    const cert = fs.readFileSync(path.join(TLS_DIR, certFile));
    const server = https.createServer({ key, cert }, (req, res) => {
        req.serverTag = tag;
        app(req, res);
    });
    server.on('tlsClientError', () => { tlsErrors[tag] += 1; });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            assert.strictEqual(addr.address, '127.0.0.1');
            ports[tag] = addr.port;
            assert.ok(addr.port > 0 && addr.port !== 3306 && addr.port !== 33306, `puerto efimero inesperado ${addr.port}`);
            resolve(server);
        });
    });
}

async function main() {
    goodCa = fs.readFileSync(path.join(TLS_DIR, 'ca.crt'));
    for (const f of ['server.key', 'server.crt', 'badca-server.key', 'badca-server.crt', 'badhost.key', 'badhost.crt']) {
        assert.ok(fs.existsSync(path.join(TLS_DIR, f)), `falta PKI 1NAF: ${f}`);
    }

    pool = mysql.createPool({
        host: EXPECTED.host, port: EXPECTED.port, user: EXPECTED.user, password: PASSWORD,
        database: EXPECTED.database, connectionLimit: 10, waitForConnections: true, enableKeepAlive: false
    });

    const [[identity]] = await pool.execute('SELECT @@port AS port, @@datadir AS datadir, DATABASE() AS db, @@hostname AS hostName, VERSION() AS v');
    assert.strictEqual(Number(identity.port), 33306);
    assert.strictEqual(identity.db, 'gateway_1naf_test');
    assert.ok(String(identity.datadir).replace(/\\/g, '/').toLowerCase().includes('gw1naf-data'), identity.datadir);
    console.log(`MySQL desechable verificado: version=${identity.v} puerto=${identity.port} bd=${identity.db} datadir=${identity.datadir} host=${identity.hostName}`);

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
        const entry = { phase, server: req.serverTag || 'good', method: req.method, path: req.path, status: null };
        httpLog.push(entry);
        res.on('finish', () => { entry.status = res.statusCode; });
        next();
    });
    app.use((req, res, next) => {
        if (req.serverTag === 'good' && req.method === 'POST' && req.path === `/api/gateway/sms/${UUID_E}/resultado` && !transient500Used) {
            transient500Used = true;
            return res.status(500).json({ error: 'transient controlado 1NAF', code: 'GW1NAF_TRANSIENT_500' });
        }
        return next();
    });
    registerSmsGatewayRoutes(app, {
        smsGatewayService: svc,
        requireFunctionality: () => (req, res, next) => next(),
        requirePermission: () => (req, res, next) => next()
    });

    servers.good = await startHttpsServer('good', 'server.key', 'server.crt', app);
    servers.badca = await startHttpsServer('badca', 'badca-server.key', 'badca-server.crt', app);
    servers.badhost = await startHttpsServer('badhost', 'badhost.key', 'badhost.crt', app);
    console.log(`Servidores HTTPS loopback: good=127.0.0.1:${ports.good} badca=127.0.0.1:${ports.badca} badhost=127.0.0.1:${ports.badhost}`);

    const seeds = [
        [UUID_B, LEASE_B], [UUID_E, LEASE_E], [UUID_F, LEASE_F_OK], [UUID_R, LEASE_R],
        [UUID_U, LEASE_U], [UUID_P, LEASE_P], [UUID_NA, LEASE_NA], [UUID_NB, LEASE_NB]
    ];
    for (const [uuid, lease] of seeds) await seedMessage(uuid, lease);
    for (const [uuid] of seeds) await prepareAndCommit(uuid);
    console.log('Preparacion sintetica lista: 8 mensajes con autorizacion COMMITTED (HTTPS real authorize/commit).');

    const emuState = (await adb(['get-state'])).trim();
    assert.strictEqual(emuState, 'device', `emulador no disponible: ${emuState}`);
    const variantPath = await adb(['shell', 'pm', 'path', 'mx.com.idealandia.app.gwoutboxtest']);
    assert.ok(variantPath.includes('mx.com.idealandia.app.gwoutboxtest'), 'la variante gwoutboxtest no esta instalada');
    const reverseList = await adb(['reverse', '--list']);
    for (const tag of ['good', 'badca', 'badhost']) {
        const conflict = reverseList.split(/\r?\n/).some((line) => line.trim().startsWith(`tcp:${ports[tag]} `) || line.trim().startsWith(`tcp:${ports[tag]}\t`));
        assert.ok(!conflict, `ya existe un mapeo adb reverse para el puerto ${ports[tag]}; detenerse`);
    }
    for (const tag of ['good', 'badca', 'badhost']) {
        await adb(['reverse', `tcp:${ports[tag]}`, `tcp:${ports[tag]}`]);
        reversesCreated.push(ports[tag]);
    }
    console.log(`adb reverse creado para los 3 puertos TLS (serial ${SERIAL}).`);

    phase = 'instrumentation';
    const instArgs = [
        'shell', 'am', 'instrument', '-w',
        '-e', 'class', TEST_CLASS,
        '-e', 'gw1nafGoodPort', String(ports.good),
        '-e', 'gw1nafBadCaPort', String(ports.badca),
        '-e', 'gw1nafBadHostPort', String(ports.badhost),
        '-e', 'gw1nafDeviceUuid', PRIMARY.uuid,
        '-e', 'gw1nafDeviceSecret', PRIMARY.secret,
        'mx.com.idealandia.app.gwoutboxtest.test/androidx.test.runner.AndroidJUnitRunner'
    ];
    console.log('Ejecutando instrumentacion E2E HTTPS en emulator-5554 (sin imprimir secretos)...');
    let instOut = '';
    try {
        instOut = await adb(instArgs, 1200000);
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

    // Verificacion backend en MySQL.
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

    const r = await colaRow(UUID_R);
    assert.strictEqual(r.estado, 'ENTREGADO', 'R: cola');
    assert.strictEqual((await authRows(UUID_R))[0].estado, 'COMPLETED', 'R: autorizacion');
    assert.strictEqual(await auditCount(UUID_R, 'COLA_ENVIADO'), 1, 'R: auditoria ENVIADO');
    assert.strictEqual(await auditCount(UUID_R, 'COLA_ENTREGADO'), 1, 'R: auditoria ENTREGADO');

    const u = await colaRow(UUID_U);
    assert.strictEqual(u.estado, 'UNCERTAIN_DISPATCH', 'U: cola');
    assert.strictEqual(u.lease_token, null, 'U: lease liberado');
    assert.strictEqual((await authRows(UUID_U))[0].estado, 'UNCERTAIN', 'U: autorizacion UNCERTAIN');
    assert.strictEqual(await auditCount(UUID_U, 'COLA_UNCERTAIN_DISPATCH'), 1, 'U: auditoria UNCERTAIN unica');

    const p = await colaRow(UUID_P);
    assert.strictEqual(p.estado, 'ERROR', 'P: cola');
    assert.strictEqual(p.lease_token, null, 'P: lease liberado');
    assert.strictEqual(p.error_codigo, 'SMS_PERMISSION_DENIED', 'P: error_codigo');
    assert.strictEqual((await authRows(UUID_P))[0].estado, 'COMPLETED', 'P: autorizacion');
    assert.strictEqual(await auditCount(UUID_P, 'COLA_ERROR'), 1, 'P: auditoria ERROR unica');

    for (const [uuid, lease] of [[UUID_NA, LEASE_NA], [UUID_NB, LEASE_NB]]) {
        const n = await colaRow(uuid);
        assert.strictEqual(n.estado, 'EN_PROCESO', `${uuid}: cola intacta tras rechazo TLS`);
        assert.strictEqual(n.lease_token, lease, `${uuid}: lease intacto`);
        assert.strictEqual((await authRows(uuid))[0].estado, 'COMMITTED', `${uuid}: autorizacion intacta`);
        assert.strictEqual(await auditCount(uuid, 'COLA_ENVIADO'), 0, `${uuid}: sin auditoria ENVIADO`);
    }
    assert.strictEqual(await colaRow('1NAF-u2-00000000-0006'), null, 'U2: sin fila backend inventada');
    assert.strictEqual(await colaRow('1NAF-p2-00000000-0008'), null, 'P2: sin fila backend inventada');
    assert.strictEqual(await colaRow('1NAF-ghost-00000099'), null, 'GHOST: sin fila backend');
    console.log('Verificacion MySQL OK: B/E/F/R/U/P/NA/NB con estados, autorizaciones y auditorias esperados.');

    // Registro HTTP.
    const forbidden = httpLog.filter((x) => /\/(pull|ack)$/.test(x.path) || x.path.includes('heartbeat')
        || x.path.includes('/enroll') || x.path.includes('harness-token') || x.path.includes('rotate-secret'));
    assert.strictEqual(forbidden.length, 0, `rutas prohibidas detectadas: ${JSON.stringify(forbidden)}`);
    const androidReqs = httpLog.filter((x) => x.phase === 'instrumentation');
    const outside = androidReqs.filter((x) => !(x.path === '/api/gateway/sms/authorized-sim'
        || /^\/api\/gateway\/sms\/[^/]+\/resultado$/.test(x.path)));
    assert.strictEqual(outside.length, 0, `requests Android fuera del allowlist: ${JSON.stringify(outside)}`);
    const badReqs = androidReqs.filter((x) => x.server !== 'good');
    assert.strictEqual(badReqs.length, 0, `requests HTTP en servidores TLS invalidos: ${JSON.stringify(badReqs)}`);
    assert.ok(tlsErrors.badca >= 1, 'negA: se esperaban errores TLS en el servidor de CA desconocida');
    console.log(`Errores TLS en servidor: badca=${tlsErrors.badca} badhost=${tlsErrors.badhost} (con hostname incorrecto el handshake termina y la verificacion falla en el cliente: sin tlsClientError esperado).`);

    const countPath = (re) => androidReqs.filter((x) => re.test(x.path)).length;
    assert.strictEqual(countPath(/^\/api\/gateway\/sms\/authorized-sim$/), 3, 'A: 3 autenticaciones (valida/invalida/valida)');
    assert.strictEqual(countPath(new RegExp(UUID_B + '/resultado')), 4, 'B/D: ENVIADO+replay y ENTREGADO+replay');
    assert.strictEqual(countPath(new RegExp(UUID_E + '/resultado')), 2, 'E: 500 + reintento real');
    assert.strictEqual(countPath(new RegExp(UUID_F + '/resultado')), 1, 'F: unico intento 409');
    assert.strictEqual(countPath(new RegExp(UUID_R + '/resultado')), 2, 'R: ENVIADO + ENTREGADO tras reinicio');
    assert.strictEqual(countPath(new RegExp(UUID_U + '/resultado')), 1, 'U: UNCERTAIN_DISPATCH unico');
    assert.strictEqual(countPath(new RegExp(UUID_P + '/resultado')), 1, 'P: ERROR unico');
    const e500 = httpLog.filter((x) => x.server === 'good' && x.path === `/api/gateway/sms/${UUID_E}/resultado` && x.status === 500);
    assert.strictEqual(e500.length, 1, 'E: exactamente un 500 transitorio');
    assert.ok(transient500Used, 'E: el 500 transitorio no se ejercito');
    console.log(`Registro HTTP OK: ${androidReqs.length} requests Android por HTTPS bueno (solo authorized-sim + resultado), cero en servidores TLS invalidos, cero Pull/ACK/heartbeat.`);

    console.log('ALL_GATEWAY_OUTBOX_E2E_1NAF_TESTS_PASSED');
}

main()
    .catch((err) => {
        console.error('FALLO E2E 1N-AF:', err && err.stack ? err.stack : err);
        process.exitCode = 1;
    })
    .finally(async () => {
        for (const p of reversesCreated) {
            try {
                await adb(['reverse', '--remove', `tcp:${p}`]);
                const after = await adb(['reverse', '--list']);
                const stillThere = after.split(/\r?\n/).some((line) => line.trim().startsWith(`tcp:${p} `) || line.trim().startsWith(`tcp:${p}\t`));
                console.log(stillThere ? `AVISO: reverse tcp:${p} aun presente` : `adb reverse tcp:${p} retirado.`);
            } catch (e) {
                console.log('AVISO: no se pudo retirar un adb reverse:', e.message);
            }
        }
        for (const tag of Object.keys(servers)) {
            try { if (servers[tag]) await new Promise((resolve) => servers[tag].close(resolve)); } catch (e) { void e; }
        }
        try { if (pool) await pool.end(); } catch (e) { void e; }
    });
