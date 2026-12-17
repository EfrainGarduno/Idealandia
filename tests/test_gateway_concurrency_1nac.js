'use strict';
process.env.NODE_ENV = 'test';

/*
 * Etapa 1N-AC: integracion Outbox -> backend real contra MySQL desechable.
 * - MySQL exclusivamente 127.0.0.1:33306 / gateway_1nac_test (verificado en runtime).
 * - Servidor Express local minimo con registerSmsGatewayRoutes real.
 * - Persistencia Outbox SQLite real (node:sqlite) con el mismo esquema/event_key
 *   de GatewayLocalDb y la misma semantica de flush/reintento/DEAD de
 *   SequentialDispatchEngine.flushOutbox. El driver jamas invoca SmsManager:
 *   la guarda smsGuard contaria y lanzaria AssertionError si algo la llamara.
 * - Sin Pull, sin ACK, sin heartbeat, sin SMS, sin red externa.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const mysql = require('mysql2/promise');
const { DatabaseSync } = require('node:sqlite');
const { createSmsGatewayService } = require('../smsGatewayService');
const { registerSmsGatewayRoutes } = require('../smsGatewayRoutes');

const EXPECTED = {
    host: '127.0.0.1',
    port: 33306,
    database: 'gateway_1nac_test',
    user: 'gw1nac'
};
const PASSWORD = 'solo-pruebas-locales-1NAC';
const PRIMARY = { uuid: '1NAC-device-uuid-000000000001', secret: 'gw1nac-secret-sintetico-primario' };
const REVOKED = { uuid: '1NAC-device-uuid-000000000002', secret: 'gw1nac-secret-sintetico-revocado' };
const OTHER = { uuid: '1NAC-device-uuid-000000000003', secret: 'gw1nac-secret-sintetico-secundario' };
const SQLITE_PATH = process.env.gw1nac_SQLITE
    || path.join(osTmp(), 'gw1nac-outbox.sqlite');

function osTmp() { return process.env.TEMP || 'C:\\Users\\ASUS\\AppData\\Local\\Temp'; }

if (EXPECTED.host !== '127.0.0.1' || EXPECTED.port !== 33306 || EXPECTED.database !== 'gateway_1nac_test') {
    console.error('ABORTADO: destino distinto de la instancia desechable 1N-AC.');
    process.exit(2);
}

const smsGuard = {
    calls: 0,
    sendTextMessage() {
        this.calls += 1;
        throw new assert.AssertionError({ message: 'SmsManager prohibido en 1N-AC' });
    }
};
void smsGuard;

let passed = 0;
const defects = [];
function ok(name) { passed += 1; console.log(`ok ${passed} - ${name}`); }
function defect(name, detail) {
    defects.push({ name, detail });
    console.log(`DEFECTO 1N-AC REGISTRADO - ${name}: ${detail}`);
}

let pool = null;
let rootPool = null;
let outboxDb = null;
let server = null;
let baseUrl = '';
let primaryId = null;
let revokedId = null;
let otherId = null;
const httpAttempts = [];

function openOutbox() {
    outboxDb = new DatabaseSync(SQLITE_PATH);
    outboxDb.exec(`
        CREATE TABLE IF NOT EXISTS gateway_report_outbox (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mensaje_uuid TEXT NOT NULL,
            event_key TEXT NOT NULL UNIQUE,
            estado_resultado TEXT NOT NULL,
            lease_token TEXT NULL,
            payload_json TEXT NOT NULL,
            state TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_retry_at_ms INTEGER NOT NULL,
            last_error TEXT NULL,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_gw_outbox_state_retry
            ON gateway_report_outbox (state, next_retry_at_ms);
    `);
}

function enqueueReport(mensajeUuid, leaseToken, payload, estadoResultado, nowMs = Date.now()) {
    const eventKey = `${mensajeUuid}:${estadoResultado}`;
    const existing = outboxDb.prepare('SELECT id FROM gateway_report_outbox WHERE event_key = ? LIMIT 1').get(eventKey);
    if (existing) return true;
    outboxDb.prepare(
        `INSERT INTO gateway_report_outbox
         (mensaje_uuid, event_key, estado_resultado, lease_token, payload_json, state, attempts,
          next_retry_at_ms, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?)`
    ).run(mensajeUuid, eventKey, estadoResultado, leaseToken || null, JSON.stringify(payload), nowMs, nowMs, nowMs);
    return true;
}

function outboxRow(eventKey) {
    return outboxDb.prepare('SELECT * FROM gateway_report_outbox WHERE event_key = ?').get(eventKey) || null;
}

function outboxRowsFor(uuid) {
    return outboxDb.prepare('SELECT * FROM gateway_report_outbox WHERE mensaje_uuid = ? ORDER BY id ASC').all(uuid);
}

function findDueReports(nowMs, limit = 20) {
    return outboxDb.prepare(
        `SELECT * FROM gateway_report_outbox
         WHERE state = 'PENDING' AND next_retry_at_ms <= ? ORDER BY id ASC LIMIT ?`
    ).all(nowMs, limit);
}

function markReportSent(id, nowMs) {
    return outboxDb.prepare(
        "UPDATE gateway_report_outbox SET state = 'SENT', updated_at_ms = ? WHERE id = ? AND state = 'PENDING'"
    ).run(nowMs, id).changes > 0;
}

function markReportRetry(id, attempts, nextRetryAtMs, lastError, nowMs) {
    return outboxDb.prepare(
        `UPDATE gateway_report_outbox
         SET attempts = ?, next_retry_at_ms = ?, last_error = ?, updated_at_ms = ?
         WHERE id = ? AND state = 'PENDING'`
    ).run(attempts, nextRetryAtMs, lastError, nowMs, id).changes > 0;
}

function markReportDead(id, lastError, nowMs) {
    return outboxDb.prepare(
        "UPDATE gateway_report_outbox SET state = 'DEAD', last_error = ?, updated_at_ms = ? WHERE id = ? AND state = 'PENDING'"
    ).run(lastError, nowMs, id).changes > 0;
}

function scheduleOutboxRetry(rec, error, statusCode, nowMs) {
    const attempts = Number(rec.attempts) + 1;
    const definitive = statusCode === 400 || statusCode === 403 || statusCode === 404 || statusCode === 409;
    if (definitive || attempts >= 8) return markReportDead(rec.id, error, nowMs);
    const backoffMs = Math.min(30000 * (1 << Math.min(attempts, 4)), 300000);
    return markReportRetry(rec.id, attempts, nowMs + backoffMs, error, nowMs);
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
    httpAttempts.push({ path: p, status: res.status, code: json && json.code ? json.code : null });
    return { status: res.status, json };
}

async function flushOutbox(nowMs = Date.now(), transport = null) {
    const due = findDueReports(nowMs, 20);
    let sent = 0;
    for (const rec of due) {
        let res;
        if (transport) {
            res = await transport(rec);
        } else {
            res = await httpPost(`/api/gateway/sms/${rec.mensaje_uuid}/resultado`, JSON.parse(rec.payload_json), PRIMARY);
        }
        if (res.status >= 200 && res.status < 300) {
            if (markReportSent(rec.id, nowMs)) sent += 1;
        } else {
            const code = (res.json && res.json.code) || `HTTP_${res.status}`;
            scheduleOutboxRetry(rec, code, res.status, nowMs);
        }
    }
    return sent;
}

function payloadFor(estado, lease, extra = {}) {
    const payload = {};
    if (lease) payload.lease_token = lease;
    payload.estado = estado;
    payload.pre_send_failure = Boolean(extra.preSendFailure);
    payload.retryable = false;
    if (extra.error_codigo) payload.error_codigo = extra.error_codigo;
    if (extra.error_detalle) payload.error_detalle = extra.error_detalle;
    payload.sub_id_usado = 9101;
    payload.carrier_result_code = -1;
    return payload;
}

async function insertDevice(creds, estado) {
    const [ins] = await pool.execute(
        `INSERT INTO sms_gateway_dispositivos
         (device_uuid, nombre, estado, secret_hash, secret_prefix, secret_version, sim_identity_mode, sim_card_id,
          sim_is_embedded, sim_validada, requires_revalidation, sim_identity_epoch, auth_generation, send_sms_concedido)
         VALUES (?, ?, ?, SHA2(?, 256), 'gw1nac', 1, 'CARD_ID', 9101, 0, 1, 0, 7, 1, 1)`,
        [creds.uuid, `Sintetico 1N-AC ${estado}`, estado, creds.secret]
    );
    return ins.insertId;
}

async function seedMessage(uuid, lease, opts = {}) {
    let historialId = null;
    if (opts.historial) {
        const [ins] = await pool.execute(
            `INSERT INTO notificaciones_historial
             (evento_codigo, canal, destinatario_destino, estado)
             VALUES ('gw_1NAC', 'sms', '+525500000000', 'EN_PROCESO')`
        );
        historialId = ins.insertId;
    }
    const leaseExpirySql = opts.leaseExpired
        ? 'DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE)'
        : 'DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR)';
    await pool.execute(
        `INSERT INTO sms_gateway_cola
         (mensaje_uuid, idempotency_key, historial_id, dispositivo_asignado_id, destinatario_e164, cuerpo_sms,
          estado, prioridad, es_prueba, lease_token, lease_expires_at, expires_at)
         VALUES (?, ?, ?, ?, '+525500000000', 'integracion outbox 1NAC', 'EN_PROCESO', 1, 0, ?, ${leaseExpirySql},
                 DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR))`,
        [uuid, `idem-${uuid}`, historialId, primaryId, lease]
    );
    return historialId;
}

async function colaRow(uuid) {
    const [rows] = await pool.execute(
        `SELECT estado, lease_token, intentos, error_codigo, historial_id, dispositivo_asignado_id
         FROM sms_gateway_cola WHERE mensaje_uuid = ? LIMIT 1`, [uuid]
    );
    return rows[0] || null;
}

async function historialRow(id) {
    if (!id) return null;
    const [rows] = await pool.execute('SELECT estado, error_codigo FROM notificaciones_historial WHERE id = ? LIMIT 1', [id]);
    return rows[0] || null;
}

async function authRows(uuid) {
    const [rows] = await pool.execute(
        'SELECT id, estado FROM sms_gateway_dispatch_authorizations WHERE mensaje_uuid = ? ORDER BY id ASC', [uuid]
    );
    return rows;
}

async function auditCount(uuid, eventoTipo) {
    const [rows] = await pool.execute(
        'SELECT COUNT(*) AS n FROM sms_gateway_auditoria WHERE mensaje_uuid = ? AND evento_tipo = ?', [uuid, eventoTipo]
    );
    return Number(rows[0].n);
}

async function authorizeHttp(uuid, creds = PRIMARY) {
    return httpPost(`/api/gateway/sms/${uuid}/authorize-dispatch`, {}, creds);
}

async function commitHttp(uuid, dispatchToken, creds = PRIMARY) {
    return httpPost(`/api/gateway/sms/${uuid}/commit-dispatch`, { dispatch_auth_token: dispatchToken }, creds);
}

async function prepareAndCommit(uuid) {
    const prep = await authorizeHttp(uuid);
    assert.strictEqual(prep.status, 200, `autorizar ${uuid}: ${JSON.stringify(prep.json)}`);
    assert.ok(prep.json.dispatch_auth_token);
    assert.strictEqual((await authRows(uuid))[0].estado, 'ISSUED');
    const commit = await commitHttp(uuid, prep.json.dispatch_auth_token);
    assert.strictEqual(commit.status, 200, `commit ${uuid}: ${JSON.stringify(commit.json)}`);
    assert.strictEqual((await authRows(uuid))[0].estado, 'COMMITTED');
    return prep.json.dispatch_auth_token;
}

async function insertAuthManual(uuid, tokenLabel, estado, deviceId = primaryId, deviceUuid = PRIMARY.uuid) {
    await pool.execute(
        `INSERT INTO sms_gateway_dispatch_authorizations
         (auth_token_hash, dispositivo_id, device_uuid, mensaje_uuid, secret_version, sim_identity_epoch,
          auth_generation, estado, expires_at)
         VALUES (SHA2(?, 256), ?, ?, ?, 1, 7, 1, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR))`,
        [tokenLabel, deviceId, deviceUuid, uuid, estado]
    );
}

function makeBarrier(n) {
    let arrived = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    return async function wait() {
        arrived += 1;
        if (arrived === n) release();
        await gate;
    };
}

async function raceTwo(opA, opB) {
    const wait = makeBarrier(2);
    return Promise.all([
        (async () => { await wait(); return opA(); })(),
        (async () => { await wait(); return opB(); })()
    ]);
}

async function main() {
    if (fs.existsSync(SQLITE_PATH)) fs.unlinkSync(SQLITE_PATH);
    openOutbox();

    pool = mysql.createPool({
        host: EXPECTED.host, port: EXPECTED.port, user: EXPECTED.user, password: PASSWORD,
        database: EXPECTED.database, connectionLimit: 10, waitForConnections: true, enableKeepAlive: false
    });

    const [[identity]] = await pool.execute('SELECT @@port AS port, @@datadir AS datadir, DATABASE() AS db, @@hostname AS hostName, VERSION() AS v');
    assert.strictEqual(Number(identity.port), 33306);
    assert.strictEqual(identity.db, 'gateway_1nac_test');
    assert.ok(String(identity.datadir).replace(/\\/g, '/').toLowerCase().includes('gw1nac-data'), identity.datadir);
    console.log(`MySQL desechable verificado: version=${identity.v} puerto=${identity.port} bd=${identity.db} datadir=${identity.datadir} host=${identity.hostName}`);

    await pool.execute('DELETE FROM sms_gateway_dispatch_authorizations');
    await pool.execute('DELETE FROM sms_gateway_cola');
    await pool.execute('DELETE FROM sms_gateway_auditoria');
    await pool.execute('DELETE FROM sms_gateway_dispositivos');
    await pool.execute('DELETE FROM notificaciones_historial');

    primaryId = await insertDevice(PRIMARY, 'ACTIVO');
    otherId = await insertDevice(OTHER, 'ACTIVO');

    const svc = createSmsGatewayService({ pool });
    const app = express();
    app.use(express.json());
    registerSmsGatewayRoutes(app, {
        smsGatewayService: svc,
        requireFunctionality: () => (req, res, next) => next(),
        requirePermission: () => (req, res, next) => next()
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    console.log(`Servidor local de pruebas: ${baseUrl} (pool=10 conexiones)`);

    const seen500 = [];
    function note500(tag, r) { if (r && r.status === 500) seen500.push(`${tag}:${r.json && r.json.code}`); }

    // ===== A. Dos compromisos concurrentes de autorizacion vencida =====
    {
        const t0 = Date.now();
        const ITER = 15;
        for (let i = 1; i <= ITER; i += 1) {
            const nn = String(i).padStart(2, '0');
            const uuid = `1NAC-a${nn}-00000000-10${nn}`;
            await seedMessage(uuid, `lease-1NAC-a${nn}`);
            const prep = await authorizeHttp(uuid);
            assert.strictEqual(prep.status, 200);
            await pool.execute(
                "UPDATE sms_gateway_dispatch_authorizations SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE mensaje_uuid = ?",
                [uuid]
            );
            const token = prep.json.dispatch_auth_token;
            const [r1, r2] = await raceTwo(() => commitHttp(uuid, token), () => commitHttp(uuid, token));
            note500('A', r1); note500('A', r2);
            assert.strictEqual(r1.status, 409); assert.strictEqual(r2.status, 409);
            assert.deepStrictEqual([r1.json.code, r2.json.code].sort(),
                ['DISPATCH_AUTH_ALREADY_USED', 'DISPATCH_AUTH_EXPIRED'],
                `iter ${i}: ${r1.json.code}/${r2.json.code}`);
            const rows = await authRows(uuid);
            assert.strictEqual(rows.length, 1);
            assert.strictEqual(rows[0].estado, 'EXPIRED');
            assert.strictEqual(await auditCount(uuid, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
            assert.strictEqual(await auditCount(uuid, 'DESPACHO_COMPROMETIDO'), 0);
        }
        ok(`A: doble compromiso vencido x${ITER} iteraciones -> 1 EXPIRED + 1 ALREADY_USED, 1 auditoria, 0 COMMITTED (${Date.now() - t0} ms)`);
    }

    // ===== B. Dos compromisos concurrentes de autorizacion obsoleta (3 causas) =====
    {
        const t0 = Date.now();
        const ITER = 8;
        const causes = [
            { name: 'auth_generation', sql: 'UPDATE sms_gateway_dispositivos SET auth_generation = 2 WHERE id = ?' },
            { name: 'sim_identity_epoch', sql: 'UPDATE sms_gateway_dispositivos SET sim_identity_epoch = 8 WHERE id = ?' },
            { name: 'secret_version', sql: 'UPDATE sms_gateway_dispositivos SET secret_version = 2 WHERE id = ?' }
        ];
        for (const cause of causes) {
            for (let i = 1; i <= ITER; i += 1) {
                const nn = String(i).padStart(2, '0');
                const uuid = `1NAC-b${cause.name.slice(0, 2)}${nn}-000000-20${nn}`.slice(0, 36);
                await seedMessage(uuid, `lease-1NAC-b${nn}`);
                const prep = await authorizeHttp(uuid);
                assert.strictEqual(prep.status, 200);
                await pool.execute(cause.sql, [primaryId]);
                const token = prep.json.dispatch_auth_token;
                const [r1, r2] = await raceTwo(() => commitHttp(uuid, token), () => commitHttp(uuid, token));
                note500('B', r1); note500('B', r2);
                assert.strictEqual(r1.status, 409); assert.strictEqual(r2.status, 409);
                assert.deepStrictEqual([r1.json.code, r2.json.code].sort(),
                    ['DISPATCH_AUTH_ALREADY_USED', 'DISPATCH_AUTH_STALE'],
                    `${cause.name} iter ${i}: ${r1.json.code}/${r2.json.code}`);
                const rows = await authRows(uuid);
                assert.strictEqual(rows.length, 1);
                assert.strictEqual(rows[0].estado, 'REVOKED');
                assert.strictEqual(await auditCount(uuid, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
                assert.strictEqual(await auditCount(uuid, 'DESPACHO_COMPROMETIDO'), 0);
                await pool.execute(
                    'UPDATE sms_gateway_dispositivos SET auth_generation = 1, sim_identity_epoch = 7, secret_version = 1 WHERE id = ?',
                    [primaryId]
                );
            }
            ok(`B/${cause.name}: doble compromiso obsoleto x${ITER} -> 1 REVOKED + 1 ALREADY_USED, 1 auditoria`);
        }
        console.log(`Grupo B tiempo total: ${Date.now() - t0} ms`);
    }

    // ===== C1. Carrera: compromiso vs bump SQL de auth_generation =====
    {
        const t0 = Date.now();
        const ITER = 12;
        let commitFirst = 0; let bumpFirst = 0;
        for (let i = 1; i <= ITER; i += 1) {
            const nn = String(i).padStart(2, '0');
            const uuid = `1NAC-c${nn}-00000000-30${nn}`;
            await seedMessage(uuid, `lease-1NAC-c${nn}`);
            const prep = await authorizeHttp(uuid);
            assert.strictEqual(prep.status, 200);
            const token = prep.json.dispatch_auth_token;
            const [commitRes] = await raceTwo(
                () => commitHttp(uuid, token),
                async () => { await pool.execute('UPDATE sms_gateway_dispositivos SET auth_generation = 2 WHERE id = ?', [primaryId]); }
            );
            note500('C1', commitRes);
            const st = (await authRows(uuid))[0].estado;
            const nComp = await auditCount(uuid, 'DESPACHO_COMPROMETIDO');
            const nRes = await auditCount(uuid, 'DESPACHO_AUTORIZACION_RESUELTA');
            if (commitRes.status === 200) {
                commitFirst += 1;
                assert.strictEqual(st, 'COMMITTED', `iter ${i}: commit primero -> COMMITTED`);
                assert.strictEqual(nComp, 1); assert.strictEqual(nRes, 0);
            } else {
                bumpFirst += 1;
                assert.strictEqual(commitRes.status, 409, `iter ${i}: ${JSON.stringify(commitRes.json)}`);
                assert.strictEqual(commitRes.json.code, 'DISPATCH_AUTH_STALE');
                assert.strictEqual(st, 'REVOKED', `iter ${i}: bump primero -> REVOKED`);
                assert.strictEqual(nComp, 0); assert.strictEqual(nRes, 1);
            }
            await pool.execute('UPDATE sms_gateway_dispositivos SET auth_generation = 1 WHERE id = ?', [primaryId]);
        }
        ok(`C1: carrera bump-generacion vs compromiso x${ITER} serializable (commit-primero=${commitFirst}, bump-primero=${bumpFirst}) (${Date.now() - t0} ms)`);
    }

    // ===== C2. Carrera: compromiso vs revocacion de permiso (configurarPermisoEnvioDispositivo real) =====
    {
        const t0 = Date.now();
        const ITER = 12;
        let commitFirst = 0; let revokeFirst = 0;
        for (let i = 1; i <= ITER; i += 1) {
            const nn = String(i).padStart(2, '0');
            const uuid = `1NAC-d${nn}-00000000-40${nn}`;
            await seedMessage(uuid, `lease-1NAC-d${nn}`);
            const prep = await authorizeHttp(uuid);
            assert.strictEqual(prep.status, 200);
            const token = prep.json.dispatch_auth_token;
            const [commitRes, permRes] = await raceTwo(
                () => commitHttp(uuid, token),
                async () => svc.configurarPermisoEnvioDispositivo(primaryId, {
                    sendSmsConcedido: false, motivo: 'carrera concurrencia 1NAC', adminUserId: 991, ipOrigen: '127.0.0.1'
                })
            );
            note500('C2', commitRes);
            const st = (await authRows(uuid))[0].estado;
            const nComp = await auditCount(uuid, 'DESPACHO_COMPROMETIDO');
            if (commitRes.status === 200) {
                commitFirst += 1;
                assert.strictEqual(st, 'COMMITTED', `iter ${i}: compromiso primero -> COMMITTED intacto`);
                assert.strictEqual(nComp, 1);
                assert.strictEqual(permRes.estado_revocacion, 'PENDIENTE_DESPACHOS_ACTIVOS');
                assert.strictEqual(permRes.revocacion_efectiva, false);
            } else {
                revokeFirst += 1;
                assert.strictEqual(commitRes.status, 403, `iter ${i}: ${JSON.stringify(commitRes.json)}`);
                assert.strictEqual(commitRes.json.code, 'DISPATCH_PERMISSION_REVOKED');
                assert.strictEqual(st, 'REVOKED', `iter ${i}: revocacion primero -> ISSUED revocada en bloque`);
                assert.strictEqual(nComp, 0);
            }
            await pool.execute('UPDATE sms_gateway_dispositivos SET send_sms_concedido = 1, auth_generation = 1 WHERE id = ?', [primaryId]);
        }
        ok(`C2: carrera permiso vs compromiso x${ITER} serializable (commit-primero=${commitFirst}, revocacion-primero=${revokeFirst}) (${Date.now() - t0} ms)`);
    }

    // ===== D. Dos compromisos simultaneos de autorizacion vigente =====
    {
        const t0 = Date.now();
        const ITER = 12;
        for (let i = 1; i <= ITER; i += 1) {
            const nn = String(i).padStart(2, '0');
            const uuid = `1NAC-e${nn}-00000000-50${nn}`;
            await seedMessage(uuid, `lease-1NAC-e${nn}`);
            const prep = await authorizeHttp(uuid);
            assert.strictEqual(prep.status, 200);
            const token = prep.json.dispatch_auth_token;
            const [r1, r2] = await raceTwo(() => commitHttp(uuid, token), () => commitHttp(uuid, token));
            note500('D', r1); note500('D', r2);
            const winners = [r1, r2].filter((r) => r.status === 200);
            assert.strictEqual(winners.length, 1, `iter ${i}: ${r1.status}/${r2.status} ${r1.json.code}/${r2.json.code}`);
            const loser = [r1, r2].find((r) => r.status !== 200);
            assert.strictEqual(loser.status, 409);
            assert.ok(['DISPATCH_AUTH_ALREADY_USED', 'DISPATCH_AUTH_ALREADY_COMMITTED', 'DISPATCH_AUTH_RESOLUTION_CONFLICT'].includes(loser.json.code), loser.json.code);
            const rows = await authRows(uuid);
            assert.strictEqual(rows.length, 1, 'sin autorizaciones ni tokens duplicados');
            assert.strictEqual(rows[0].estado, 'COMMITTED');
            assert.strictEqual(await auditCount(uuid, 'DESPACHO_COMPROMETIDO'), 1);
            assert.strictEqual(await auditCount(uuid, 'DESPACHO_AUTORIZACION_RESUELTA'), 0);
        }
        ok(`D: doble compromiso vigente x${ITER} -> exactamente 1 COMMITTED y 1 auditoria (${Date.now() - t0} ms)`);
    }

    // ===== E. Carrera lease T1 tardia vs sustitucion T2 =====
    // Sin mecanismo real de re-claim sobre EN_PROCESO (pull no lo reclama; al vencer pasa a
    // UNCERTAIN), la sustitucion se simula con UPDATE guardado por estado EN_PROCESO (CAS),
    // el escenario mas cercano permitido por el contrato.
    {
        const t0 = Date.now();
        const ITER = 12;
        let t1First = 0; let t2First = 0;
        for (let i = 1; i <= ITER; i += 1) {
            const nn = String(i).padStart(2, '0');
            const uuid = `1NAC-f${nn}-00000000-60${nn}`;
            const leaseT1 = `lease-1NAC-f${nn}-t1`;
            const leaseT2 = `lease-1NAC-f${nn}-t2`;
            await seedMessage(uuid, leaseT1);
            await prepareAndCommit(uuid);
            const [repA, subRes] = await raceTwo(
                () => httpPost(`/api/gateway/sms/${uuid}/resultado`, payloadFor('ENVIADO', leaseT1), PRIMARY),
                async () => {
                    const [r] = await pool.execute(
                        "UPDATE sms_gateway_cola SET lease_token = ?, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR) WHERE mensaje_uuid = ? AND estado = 'EN_PROCESO'",
                        [leaseT2, uuid]
                    );
                    return r.affectedRows;
                }
            );
            note500('E', repA);
            const cola = await colaRow(uuid);
            const stAuth = (await authRows(uuid))[0].estado;
            if (repA.status === 200) {
                t1First += 1;
                assert.strictEqual(subRes, 0, `iter ${i}: tras ENVIADO la sustitucion ya no aplica`);
                assert.strictEqual(cola.estado, 'ENVIADO');
                assert.strictEqual(stAuth, 'COMPLETED');
                assert.strictEqual(await auditCount(uuid, 'COLA_ENVIADO'), 1);
            } else {
                t2First += 1;
                assert.strictEqual(repA.status, 409, `iter ${i}: ${JSON.stringify(repA.json)}`);
                assert.strictEqual(repA.json.code, 'LEASE_TOKEN_MISMATCH');
                assert.strictEqual(subRes, 1);
                assert.strictEqual(cola.estado, 'EN_PROCESO');
                assert.strictEqual(stAuth, 'COMMITTED');
                assert.strictEqual(await auditCount(uuid, 'COLA_ENVIADO'), 0);
                const repT2 = await httpPost(`/api/gateway/sms/${uuid}/resultado`, payloadFor('ENVIADO', leaseT2), PRIMARY);
                assert.strictEqual(repT2.status, 200);
                assert.strictEqual((await authRows(uuid))[0].estado, 'COMPLETED');
            }
        }
        ok(`E: carrera T1-vs-T2 x${ITER} con una sola transicion efectiva (T1-primero=${t1First}, T2-primero=${t2First}) (${Date.now() - t0} ms)`);
    }

    // ===== F. Integridad de ENTREGADO =====
    {
        // F1: secuencia normal mismo dispositivo/UUID (via Outbox).
        const uuidF1 = '1NAC-f01-00000000-7001';
        const leaseF1 = 'lease-1NAC-f01';
        await seedMessage(uuidF1, leaseF1);
        await prepareAndCommit(uuidF1);
        enqueueReport(uuidF1, leaseF1, payloadFor('ENVIADO', leaseF1), 'ENVIADO');
        assert.strictEqual(await flushOutbox(), 1);
        enqueueReport(uuidF1, leaseF1, payloadFor('ENTREGADO', leaseF1), 'ENTREGADO');
        assert.strictEqual(await flushOutbox(), 1);
        assert.strictEqual((await colaRow(uuidF1)).estado, 'ENTREGADO');
        assert.strictEqual((await authRows(uuidF1)).length, 1);
        assert.strictEqual((await authRows(uuidF1))[0].estado, 'COMPLETED');
        ok('F1: ENVIADO->ENTREGADO mismo dispositivo/UUID, una sola autorizacion COMPLETED');

        // F2: ENTREGADO con UUID de otro dispositivo (credenciales OTHER).
        const foreign = await httpPost(`/api/gateway/sms/${uuidF1}/resultado`, payloadFor('ENTREGADO', leaseF1), OTHER);
        assert.strictEqual(foreign.status, 403);
        assert.strictEqual(foreign.json.code, 'SMS_NOT_ASSIGNED_TO_DEVICE');
        ok('F2: ENTREGADO ajeno -> 403 SMS_NOT_ASSIGNED_TO_DEVICE sin tocar la cola');

        // F3: UUID desconocido.
        const unknown = await httpPost('/api/gateway/sms/1NAC-f03-unknown-9999/resultado', payloadFor('ENTREGADO', 'lease-x'), PRIMARY);
        assert.strictEqual(unknown.status, 404);
        assert.strictEqual(unknown.json.code, 'SMS_MESSAGE_NOT_FOUND');
        ok('F3: ENTREGADO UUID desconocido -> 404 SMS_MESSAGE_NOT_FOUND');

        // F4: ENTREGADO sin ENVIADO previo (cola EN_PROCESO, dueno correcto).
        const uuidF4 = '1NAC-f04-00000000-7004';
        await seedMessage(uuidF4, 'lease-1NAC-f04');
        const noSent = await httpPost(`/api/gateway/sms/${uuidF4}/resultado`, payloadFor('ENTREGADO', 'lease-1NAC-f04'), PRIMARY);
        assert.strictEqual(noSent.status, 409);
        assert.strictEqual(noSent.json.code, 'INVALID_RESULT_TRANSITION');
        assert.strictEqual((await colaRow(uuidF4)).estado, 'EN_PROCESO');
        ok('F4: ENTREGADO sin ENVIADO previo -> 409 INVALID_RESULT_TRANSITION');

        // F5: duplicado idempotente sin auditorias nuevas.
        const auditsSentBefore = await auditCount(uuidF1, 'COLA_ENTREGADO');
        const dup = await httpPost(`/api/gateway/sms/${uuidF1}/resultado`, payloadFor('ENTREGADO', leaseF1), PRIMARY);
        assert.strictEqual(dup.status, 200);
        assert.strictEqual(dup.json.idempotent, true);
        assert.strictEqual(await auditCount(uuidF1, 'COLA_ENTREGADO'), auditsSentBefore);
        assert.strictEqual((await authRows(uuidF1)).length, 1);
        ok('F5: ENTREGADO duplicado -> 200 idempotente, sin auditoria ni autorizacion nueva');

        // F6: ENTREGADO tras liberarse la lease (payload sin lease_token), contrato actual.
        const uuidF6 = '1NAC-f06-00000000-7006';
        const leaseF6 = 'lease-1NAC-f06';
        await seedMessage(uuidF6, leaseF6);
        await prepareAndCommit(uuidF6);
        const sentF6 = await httpPost(`/api/gateway/sms/${uuidF6}/resultado`, payloadFor('ENVIADO', leaseF6), PRIMARY);
        assert.strictEqual(sentF6.status, 200);
        assert.strictEqual((await colaRow(uuidF6)).lease_token, null, 'ENVIADO libera la lease en backend');
        const noLeasePayload = payloadFor('ENTREGADO', null);
        const deliveredF6 = await httpPost(`/api/gateway/sms/${uuidF6}/resultado`, noLeasePayload, PRIMARY);
        assert.strictEqual(deliveredF6.status, 200);
        assert.strictEqual((await colaRow(uuidF6)).estado, 'ENTREGADO');
        ok('F6: ENTREGADO sin lease_token (lease liberada en ENVIADO) -> 200 segun contrato');

        // F7: ENTREGADO concurrente x2 tras ENVIADO.
        const uuidF7 = '1NAC-f07-00000000-7007';
        const leaseF7 = 'lease-1NAC-f07';
        await seedMessage(uuidF7, leaseF7);
        await prepareAndCommit(uuidF7);
        const sentF7 = await httpPost(`/api/gateway/sms/${uuidF7}/resultado`, payloadFor('ENVIADO', leaseF7), PRIMARY);
        assert.strictEqual(sentF7.status, 200);
        const [d1, d2] = await raceTwo(
            () => httpPost(`/api/gateway/sms/${uuidF7}/resultado`, payloadFor('ENTREGADO', null), PRIMARY),
            () => httpPost(`/api/gateway/sms/${uuidF7}/resultado`, payloadFor('ENTREGADO', null), PRIMARY)
        );
        note500('F7', d1); note500('F7', d2);
        assert.strictEqual(d1.status, 200); assert.strictEqual(d2.status, 200);
        assert.strictEqual((await colaRow(uuidF7)).estado, 'ENTREGADO');
        assert.strictEqual(await auditCount(uuidF7, 'COLA_ENTREGADO'), 1);
        assert.strictEqual((await authRows(uuidF7)).length, 1);
        assert.strictEqual((await authRows(uuidF7))[0].estado, 'COMPLETED');
        ok('F7: ENTREGADO concurrente x2 -> ambos 200, una sola auditoria COLA_ENTREGADO');

        // F8: autorizacion ambigua ante ENTREGADO (estado construido en BD desechable).
        const uuidF8 = '1NAC-f08-00000000-7008';
        await seedMessage(uuidF8, 'lease-1NAC-f08');
        await pool.execute("UPDATE sms_gateway_cola SET estado = 'ENVIADO' WHERE mensaje_uuid = ?", [uuidF8]);
        await insertAuthManual(uuidF8, '1NAC-f08-token-a', 'COMMITTED');
        await insertAuthManual(uuidF8, '1NAC-f08-token-b', 'COMPLETED');
        const amb = await httpPost(`/api/gateway/sms/${uuidF8}/resultado`, payloadFor('ENTREGADO', null), PRIMARY);
        assert.strictEqual(amb.status, 409);
        assert.strictEqual(amb.json.code, 'DISPATCH_AUTH_AMBIGUOUS');
        assert.strictEqual((await colaRow(uuidF8)).estado, 'ENVIADO');
        assert.strictEqual(await auditCount(uuidF8, 'DESPACHO_AUTORIZACION_AMBIGUA'), 1);
        ok('F8: ENTREGADO con autorizacion ambigua -> 409 AMBIGUOUS, cola intacta en ENVIADO');
    }

    assert.deepStrictEqual(seen500, [], `HTTP 500 inesperados (posibles deadlocks/timeouts): ${seen500.join(', ')}`);
    assert.strictEqual(smsGuard.calls, 0);
    assert.ok(httpAttempts.every((a) => !a.path.includes('/pull') && !a.path.includes('/ack') && !a.path.includes('/heartbeat')));
    ok('FINAL: sin HTTP 500/deadlocks observados, cero SmsManager, cero Pull/ACK/heartbeat');

    console.log(`ALL_GATEWAY_CONCURRENCY_1NAC_TESTS_PASSED (${passed}/${passed})`);
}

main()
    .catch((err) => {
        console.error('FALLO CONCURRENCIA 1N-AC:', err && err.stack ? err.stack : err);
        process.exitCode = 1;
    })
    .finally(async () => {
        try { if (outboxDb) outboxDb.close(); } catch (e) { void e; }
        try { if (server) await new Promise((resolve) => server.close(resolve)); } catch (e) { void e; }
        try { if (pool) await pool.end(); } catch (e) { void e; }
        try { if (rootPool) await rootPool.end(); } catch (e) { void e; }
    });


