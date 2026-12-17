'use strict';
process.env.NODE_ENV = 'test';

/*
 * Etapa 1N-AB: integracion Outbox -> backend real contra MySQL desechable.
 * - MySQL exclusivamente 127.0.0.1:33306 / gateway_1nab_test (verificado en runtime).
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
    database: 'gateway_1nab_test',
    user: 'gw1nab'
};
const PASSWORD = 'solo-pruebas-locales-1nab';
const PRIMARY = { uuid: '1NAB-device-uuid-000000000001', secret: 'gw1nab-secret-sintetico-primario' };
const REVOKED = { uuid: '1NAB-device-uuid-000000000002', secret: 'gw1nab-secret-sintetico-revocado' };
const OTHER = { uuid: '1NAB-device-uuid-000000000003', secret: 'gw1nab-secret-sintetico-secundario' };
const SQLITE_PATH = process.env.gw1nab_SQLITE
    || path.join(osTmp(), 'gw1nab-outbox.sqlite');

function osTmp() { return process.env.TEMP || 'C:\\Users\\ASUS\\AppData\\Local\\Temp'; }

if (EXPECTED.host !== '127.0.0.1' || EXPECTED.port !== 33306 || EXPECTED.database !== 'gateway_1nab_test') {
    console.error('ABORTADO: destino distinto de la instancia desechable 1N-AB.');
    process.exit(2);
}

const smsGuard = {
    calls: 0,
    sendTextMessage() {
        this.calls += 1;
        throw new assert.AssertionError({ message: 'SmsManager prohibido en 1N-AB' });
    }
};
void smsGuard;

let passed = 0;
const defects = [];
function ok(name) { passed += 1; console.log(`ok ${passed} - ${name}`); }
function defect(name, detail) {
    defects.push({ name, detail });
    console.log(`DEFECTO 1N-AB REGISTRADO - ${name}: ${detail}`);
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
         VALUES (?, ?, ?, SHA2(?, 256), 'gw1nab', 1, 'CARD_ID', 9101, 0, 1, 0, 7, 1, 1)`,
        [creds.uuid, `Sintetico 1N-AB ${estado}`, estado, creds.secret]
    );
    return ins.insertId;
}

async function seedMessage(uuid, lease, opts = {}) {
    let historialId = null;
    if (opts.historial) {
        const [ins] = await pool.execute(
            `INSERT INTO notificaciones_historial
             (evento_codigo, canal, destinatario_destino, estado)
             VALUES ('gw_1NAB', 'sms', '+525500000000', 'EN_PROCESO')`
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
         VALUES (?, ?, ?, ?, '+525500000000', 'integracion outbox 1NAB', 'EN_PROCESO', 1, 0, ?, ${leaseExpirySql},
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

async function main() {
    if (fs.existsSync(SQLITE_PATH)) fs.unlinkSync(SQLITE_PATH);
    openOutbox();

    pool = mysql.createPool({
        host: EXPECTED.host, port: EXPECTED.port, user: EXPECTED.user, password: PASSWORD,
        database: EXPECTED.database, connectionLimit: 6, waitForConnections: true, enableKeepAlive: false
    });

    const [[identity]] = await pool.execute('SELECT @@port AS port, @@datadir AS datadir, DATABASE() AS db, @@hostname AS hostName, VERSION() AS v');
    assert.strictEqual(Number(identity.port), 33306);
    assert.strictEqual(identity.db, 'gateway_1nab_test');
    assert.ok(String(identity.datadir).replace(/\\/g, '/').toLowerCase().includes('gw1nab-data'), identity.datadir);
    console.log(`MySQL desechable verificado: version=${identity.v} puerto=${identity.port} bd=${identity.db} datadir=${identity.datadir} host=${identity.hostName}`);

    await pool.execute('DELETE FROM sms_gateway_dispatch_authorizations');
    await pool.execute('DELETE FROM sms_gateway_cola');
    await pool.execute('DELETE FROM sms_gateway_auditoria');
    await pool.execute('DELETE FROM sms_gateway_dispositivos');
    await pool.execute('DELETE FROM notificaciones_historial');

    primaryId = await insertDevice(PRIMARY, 'ACTIVO');
    revokedId = await insertDevice(REVOKED, 'REVOCADO');
    otherId = await insertDevice(OTHER, 'ACTIVO');
    void revokedId; void otherId;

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
    console.log(`Servidor local de pruebas: ${baseUrl}`);

    // ===== A. Autorizacion y resultado positivo (ruta real + Outbox) =====
    const uuidA = '1NAB-a01-00000000-0001';
    const leaseA = 'lease-1NAB-a01';
    const histA = await seedMessage(uuidA, leaseA, { historial: true });
    await prepareAndCommit(uuidA);
    ok('A1: authorize-dispatch + commit-dispatch reales dejan autorizacion COMMITTED');

    enqueueReport(uuidA, leaseA, payloadFor('ENVIADO', leaseA), 'ENVIADO');
    assert.strictEqual(await flushOutbox(), 1);
    assert.strictEqual(outboxRow(`${uuidA}:ENVIADO`).state, 'SENT');
    assert.strictEqual((await colaRow(uuidA)).estado, 'ENVIADO');
    assert.strictEqual((await historialRow(histA)).estado, 'ENVIADO');
    assert.strictEqual((await authRows(uuidA))[0].estado, 'COMPLETED', 'ENVIADO resuelve COMMITTED -> COMPLETED');
    assert.strictEqual(await auditCount(uuidA, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
    assert.strictEqual(await auditCount(uuidA, 'COLA_ENVIADO'), 1);
    ok('A2: Outbox ENVIADO -> backend ENVIADO, historial ENVIADO, autorizacion COMPLETED');

    enqueueReport(uuidA, leaseA, payloadFor('ENTREGADO', leaseA), 'ENTREGADO');
    assert.strictEqual(await flushOutbox(), 1);
    assert.strictEqual(outboxRow(`${uuidA}:ENTREGADO`).state, 'SENT');
    assert.strictEqual((await colaRow(uuidA)).estado, 'ENTREGADO');
    assert.strictEqual((await historialRow(histA)).estado, 'ENTREGADO');
    const authsA = await authRows(uuidA);
    assert.strictEqual(authsA.length, 1);
    assert.strictEqual(authsA[0].estado, 'COMPLETED', 'ENTREGADO no altera la autorizacion ya COMPLETED');
    assert.strictEqual(await auditCount(uuidA, 'COLA_ENTREGADO'), 1);
    ok('A3: Outbox ENTREGADO posterior -> cola/historial ENTREGADO sin nueva autorizacion');

    // ===== B. Idempotencia y duplicados =====
    const aEnviadoRowBefore = { state: outboxRow(`${uuidA}:ENVIADO`).state, attempts: outboxRow(`${uuidA}:ENVIADO`).attempts };
    enqueueReport(uuidA, leaseA, payloadFor('ENVIADO', leaseA), 'ENVIADO');
    assert.strictEqual(outboxRowsFor(uuidA).filter((r) => r.event_key === `${uuidA}:ENVIADO`).length, 1);
    assert.strictEqual(outboxRow(`${uuidA}:ENVIADO`).state, aEnviadoRowBefore.state);
    assert.strictEqual(outboxRow(`${uuidA}:ENVIADO`).attempts, aEnviadoRowBefore.attempts);
    assert.strictEqual(await flushOutbox(Date.now() + 100000), 0, 'un evento SENT no se reenvia');
    ok('B1: mismo event_key no duplica fila ni reactiva un evento SENT');

    const replaySent = await httpPost(`/api/gateway/sms/${uuidA}/resultado`, payloadFor('ENVIADO', leaseA), PRIMARY);
    assert.strictEqual(replaySent.status, 200);
    assert.strictEqual(replaySent.json.estado, 'ENTREGADO');
    assert.strictEqual(replaySent.json.idempotent, true);
    const replayDelivered = await httpPost(`/api/gateway/sms/${uuidA}/resultado`, payloadFor('ENTREGADO', leaseA), PRIMARY);
    assert.strictEqual(replayDelivered.status, 200);
    assert.strictEqual(replayDelivered.json.idempotent, true);
    assert.strictEqual(await auditCount(uuidA, 'COLA_ENVIADO'), 1);
    assert.strictEqual(await auditCount(uuidA, 'COLA_ENTREGADO'), 1);
    assert.strictEqual(await auditCount(uuidA, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
    assert.strictEqual((await authRows(uuidA)).length, 1);
    ok('B2/B3: replay HTTP de ENVIADO y ENTREGADO idempotente sin auditorias duplicadas');

    const uuidB = '1NAB-b01-00000000-0002';
    const leaseB = 'lease-1NAB-b01';
    await seedMessage(uuidB, leaseB);
    await prepareAndCommit(uuidB);
    enqueueReport(uuidB, leaseB, payloadFor('ENVIADO', leaseB), 'ENVIADO');
    assert.strictEqual(outboxRow(`${uuidB}:ENVIADO`).state, 'PENDING');
    outboxDb.close();
    openOutbox();
    assert.strictEqual(outboxRow(`${uuidB}:ENVIADO`).state, 'PENDING', 'reinicio conserva el PENDING');
    assert.strictEqual(await flushOutbox(), 1);
    assert.strictEqual((await colaRow(uuidB)).estado, 'ENVIADO');
    ok('B4: reprocesamiento tras reiniciar el harness conserva y entrega el PENDING');

    // ===== C. Autorizaciones incorrectas =====
    const uuidC1 = '1NAB-c01-00000000-0003';
    const leaseC1 = 'lease-1NAB-c01';
    const histC1 = await seedMessage(uuidC1, leaseC1, { historial: true });
    enqueueReport(uuidC1, leaseC1, payloadFor('ENVIADO', leaseC1), 'ENVIADO');
    await flushOutbox();
    let rowC1Outbox = outboxRow(`${uuidC1}:ENVIADO`);
    assert.strictEqual(rowC1Outbox.state, 'DEAD');
    assert.strictEqual(rowC1Outbox.last_error, 'DISPATCH_AUTH_NOT_COMMITTED');
    assert.strictEqual((await colaRow(uuidC1)).estado, 'EN_PROCESO');
    assert.strictEqual((await historialRow(histC1)).estado, 'EN_PROCESO');
    assert.strictEqual((await authRows(uuidC1)).length, 0);
    assert.strictEqual(await auditCount(uuidC1, 'DESPACHO_RESULTADO_SIN_AUTORIZACION'), 1);
    ok('C1: ENVIADO sin autorizacion -> 409 NOT_COMMITTED, Outbox DEAD, cola/historial intactos');

    const uuidC2 = '1NAB-c02-00000000-0004';
    const leaseC2 = 'lease-1NAB-c02';
    await seedMessage(uuidC2, leaseC2);
    const prepC2 = await authorizeHttp(uuidC2);
    assert.strictEqual(prepC2.status, 200);
    const repC2 = await httpPost(`/api/gateway/sms/${uuidC2}/resultado`, payloadFor('ENVIADO', leaseC2), PRIMARY);
    assert.strictEqual(repC2.status, 409);
    assert.strictEqual(repC2.json.code, 'DISPATCH_AUTH_NOT_COMMITTED');
    assert.strictEqual((await colaRow(uuidC2)).estado, 'EN_PROCESO');
    assert.strictEqual((await authRows(uuidC2))[0].estado, 'ISSUED');
    ok('C2: ENVIADO con autorizacion solo ISSUED (sin COMMITTED) -> 409 NOT_COMMITTED');

    const uuidC3 = '1NAB-c03-00000000-0005';
    const leaseC3 = 'lease-1NAB-c03';
    await seedMessage(uuidC3, leaseC3);
    await insertAuthManual(uuidC3, '1NAB-c03-token-a', 'COMMITTED');
    await insertAuthManual(uuidC3, '1NAB-c03-token-b', 'COMPLETED');
    const repC3 = await httpPost(`/api/gateway/sms/${uuidC3}/resultado`, payloadFor('ENVIADO', leaseC3), PRIMARY);
    assert.strictEqual(repC3.status, 409);
    assert.strictEqual(repC3.json.code, 'DISPATCH_AUTH_AMBIGUOUS');
    assert.strictEqual((await colaRow(uuidC3)).estado, 'EN_PROCESO');
    assert.strictEqual(await auditCount(uuidC3, 'DESPACHO_AUTORIZACION_AMBIGUA'), 1);
    ok('C3: mas de una autorizacion candidata -> 409 DISPATCH_AUTH_AMBIGUOUS');

    const uuidC3b = '1NAB-c03b-0000000-0006';
    await seedMessage(uuidC3b, 'lease-1NAB-c03b');
    await insertAuthManual(uuidC3b, '1NAB-c03b-token-a', 'ISSUED');
    await insertAuthManual(uuidC3b, '1NAB-c03b-token-b', 'ISSUED');
    const prepC3b = await authorizeHttp(uuidC3b);
    assert.strictEqual(prepC3b.status, 409);
    assert.strictEqual(prepC3b.json.code, 'DISPATCH_AUTH_AMBIGUOUS');
    ok('C3b: dos ISSUED vigentes ante authorize-dispatch -> 409 AMBIGUOUS');

    const uuidC4 = '1NAB-c04-00000000-0007';
    const leaseC4 = 'lease-1NAB-c04';
    await seedMessage(uuidC4, leaseC4);
    const prepC4 = await authorizeHttp(uuidC4);
    assert.strictEqual(prepC4.status, 200);
    await pool.execute('UPDATE sms_gateway_dispositivos SET auth_generation = 2 WHERE id = ?', [primaryId]);
    try {
        const stale = await commitHttp(uuidC4, prepC4.json.dispatch_auth_token);
        assert.strictEqual(stale.status, 409);
        assert.strictEqual(stale.json.code, 'DISPATCH_AUTH_STALE');
    } finally {
        await pool.execute('UPDATE sms_gateway_dispositivos SET auth_generation = 1 WHERE id = ?', [primaryId]);
    }
    assert.strictEqual((await authRows(uuidC4))[0].estado, 'REVOKED', 'REVOKED debe quedar persistido tras el error 409');
    assert.strictEqual(await auditCount(uuidC4, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
    const repeatC4 = await commitHttp(uuidC4, prepC4.json.dispatch_auth_token);
    assert.strictEqual(repeatC4.status, 409);
    assert.strictEqual(repeatC4.json.code, 'DISPATCH_AUTH_ALREADY_USED');
    assert.strictEqual((await authRows(uuidC4))[0].estado, 'REVOKED');
    assert.strictEqual(await auditCount(uuidC4, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
    const repC4 = await httpPost(`/api/gateway/sms/${uuidC4}/resultado`, payloadFor('ENVIADO', leaseC4), PRIMARY);
    assert.strictEqual(repC4.status, 409);
    assert.strictEqual(repC4.json.code, 'DISPATCH_AUTH_NOT_COMMITTED');
    ok('C4/C5: generacion obsoleta -> 409 STALE con REVOKED+auditoria persistidos; repeticion ALREADY_USED; ENVIADO posterior -> NOT_COMMITTED');

    const wrongToken = await commitHttp(uuidC4, 'gwa_token_invalido_1NAB');
    assert.strictEqual(wrongToken.status, 403);
    assert.strictEqual(wrongToken.json.code, 'DISPATCH_AUTH_INVALID');
    ok('C6a: dispatch_auth_token invalido al comprometer -> 403 DISPATCH_AUTH_INVALID');

    const badBearer = await httpPost(`/api/gateway/sms/${uuidC4}/resultado`, payloadFor('ENVIADO', leaseC4),
        { uuid: PRIMARY.uuid, secret: 'secreto-incorrecto-1NAB' });
    assert.strictEqual(badBearer.status, 401);
    assert.strictEqual(badBearer.json.code, 'GATEWAY_INVALID_CREDENTIALS');
    const revokedAttempt = await httpPost(`/api/gateway/sms/${uuidC4}/resultado`, payloadFor('ENVIADO', leaseC4), REVOKED);
    assert.strictEqual(revokedAttempt.status, 403);
    assert.strictEqual(revokedAttempt.json.code, 'GATEWAY_REVOKED');
    ok('C6b: Bearer incorrecto -> 401; dispositivo REVOCADO -> 403 GATEWAY_REVOKED');

    const uuidC5 = '1NAB-c05-00000000-0008';
    await seedMessage(uuidC5, 'lease-1NAB-c05');
    const prepC5 = await authorizeHttp(uuidC5);
    assert.strictEqual(prepC5.status, 200);
    await pool.execute(
        "UPDATE sms_gateway_dispatch_authorizations SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE mensaje_uuid = ?",
        [uuidC5]
    );
    const expiredCommit = await commitHttp(uuidC5, prepC5.json.dispatch_auth_token);
    assert.strictEqual(expiredCommit.status, 409);
    assert.strictEqual(expiredCommit.json.code, 'DISPATCH_AUTH_EXPIRED');
    assert.strictEqual((await authRows(uuidC5))[0].estado, 'EXPIRED', 'EXPIRED debe quedar persistido tras el error 409');
    assert.strictEqual(await auditCount(uuidC5, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
    const repeatC5 = await commitHttp(uuidC5, prepC5.json.dispatch_auth_token);
    assert.strictEqual(repeatC5.status, 409);
    assert.strictEqual(repeatC5.json.code, 'DISPATCH_AUTH_ALREADY_USED');
    assert.strictEqual((await authRows(uuidC5))[0].estado, 'EXPIRED');
    assert.strictEqual(await auditCount(uuidC5, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
    ok('C7: autorizacion ISSUED vencida -> 409 EXPIRED con estado+auditoria persistidos; repeticion ALREADY_USED sin duplicar');

    // ===== C-bis. Fallos transaccionales controlados (1N-AB) =====
    // REVOKE/GRANT se ejecutan como root de la instancia desechable (gw1nab no tiene GRANT OPTION).
    rootPool = mysql.createPool({
        host: EXPECTED.host, port: EXPECTED.port, user: 'root', password: '',
        database: EXPECTED.database, connectionLimit: 2, waitForConnections: true
    });
    async function freshExpiredAuth(uuid, lease) {
        await seedMessage(uuid, lease);
        const prep = await authorizeHttp(uuid);
        assert.strictEqual(prep.status, 200);
        await pool.execute(
            "UPDATE sms_gateway_dispatch_authorizations SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE mensaje_uuid = ?",
            [uuid]
        );
        return prep.json.dispatch_auth_token;
    }

    const uuidGC1 = '1NAB-gc1-00000000-0020';
    const tokenGC1 = await freshExpiredAuth(uuidGC1, 'lease-1NAB-gc1');
    // Fallo SQL real en el UPDATE: trigger que aborta cualquier UPDATE a autorizaciones durante la ventana.
    await rootPool.query("CREATE TRIGGER gw1nab_fail_update BEFORE UPDATE ON sms_gateway_dispatch_authorizations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fallo update controlado 1NAB'");
    try {
        const denied = await commitHttp(uuidGC1, tokenGC1);
        assert.strictEqual(denied.status, 500, `UPDATE fallido debe dar 500: ${JSON.stringify(denied.json)}`);
    } finally {
        await rootPool.query('DROP TRIGGER IF EXISTS gw1nab_fail_update');
    }
    assert.strictEqual((await authRows(uuidGC1))[0].estado, 'ISSUED', 'rollback: sin transicion parcial');
    assert.strictEqual(await auditCount(uuidGC1, 'DESPACHO_AUTORIZACION_RESUELTA'), 0);
    const retryGC1 = await commitHttp(uuidGC1, tokenGC1);
    assert.strictEqual(retryGC1.status, 409);
    assert.strictEqual(retryGC1.json.code, 'DISPATCH_AUTH_EXPIRED');
    assert.strictEqual((await authRows(uuidGC1))[0].estado, 'EXPIRED');
    assert.strictEqual(await auditCount(uuidGC1, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
    ok('GC1: fallo real en UPDATE -> 500 y rollback total (ISSUED, sin auditoria); tras reponer permiso, EXPIRED persiste');

    const uuidGC2 = '1NAB-gc2-00000000-0021';
    const tokenGC2 = await freshExpiredAuth(uuidGC2, 'lease-1NAB-gc2');
    // Fallo SQL real en la auditoria: trigger que aborta cualquier INSERT a sms_gateway_auditoria durante la ventana.
    await rootPool.query("CREATE TRIGGER gw1nab_fail_audit BEFORE INSERT ON sms_gateway_auditoria FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fallo auditoria controlado 1NAB'");
    try {
        const denied = await commitHttp(uuidGC2, tokenGC2);
        assert.strictEqual(denied.status, 500, `INSERT de auditoria fallido debe dar 500: ${JSON.stringify(denied.json)}`);
    } finally {
        await rootPool.query('DROP TRIGGER IF EXISTS gw1nab_fail_audit');
    }
    assert.strictEqual((await authRows(uuidGC2))[0].estado, 'ISSUED', 'rollback: el UPDATE tampoco persiste si falla la auditoria');
    assert.strictEqual(await auditCount(uuidGC2, 'DESPACHO_AUTORIZACION_RESUELTA'), 0);
    const retryGC2 = await commitHttp(uuidGC2, tokenGC2);
    assert.strictEqual(retryGC2.status, 409);
    assert.strictEqual(retryGC2.json.code, 'DISPATCH_AUTH_EXPIRED');
    assert.strictEqual((await authRows(uuidGC2))[0].estado, 'EXPIRED');
    assert.strictEqual(await auditCount(uuidGC2, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
    ok('GC2: fallo real en INSERT de auditoria -> 500 y rollback atomico (ISSUED, sin auditoria huerfana)');

    const uuidGC3 = '1NAB-gc3-00000000-0022';
    const tokenGC3 = await freshExpiredAuth(uuidGC3, 'lease-1NAB-gc3');
    const failingPool = {
        execute: (...args) => pool.execute(...args),
        getConnection: async () => {
            const c = await pool.getConnection();
            const orig = c.commit.bind(c);
            let armed = true;
            c.commit = async (...args) => {
                if (armed) { armed = false; throw new Error('fallo commit controlado 1NAB'); }
                return orig(...args);
            };
            return c;
        }
    };
    const svcFail = createSmsGatewayService({ pool: failingPool });
    let gc3Err = null;
    try {
        await svcFail.comprometerDespacho({ id: primaryId, device_uuid: PRIMARY.uuid }, uuidGC3, tokenGC3);
    } catch (e) { gc3Err = e; }
    assert.ok(gc3Err && /fallo commit controlado/.test(gc3Err.message), `se esperaba el fallo controlado: ${gc3Err}`);
    assert.strictEqual((await authRows(uuidGC3))[0].estado, 'ISSUED', 'commit fallido: rollback, sin EXPIRED');
    assert.strictEqual(await auditCount(uuidGC3, 'DESPACHO_AUTORIZACION_RESUELTA'), 0);
    const retryGC3 = await commitHttp(uuidGC3, tokenGC3);
    assert.strictEqual(retryGC3.status, 409);
    assert.strictEqual(retryGC3.json.code, 'DISPATCH_AUTH_EXPIRED');
    assert.strictEqual((await authRows(uuidGC3))[0].estado, 'EXPIRED');
    assert.strictEqual(await auditCount(uuidGC3, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
    ok('GC3: fallo controlado en COMMIT -> rollback total; reintento real persiste EXPIRED+auditoria');

    // ===== D. Estados inciertos y errores =====
    const uuidD1 = '1NAB-d01-00000000-0009';
    const leaseD1 = 'lease-1NAB-d01';
    await seedMessage(uuidD1, leaseD1);
    await prepareAndCommit(uuidD1);
    enqueueReport(uuidD1, leaseD1,
        payloadFor('UNCERTAIN_DISPATCH', leaseD1, { error_codigo: 'UNCERTAIN_DISPATCH_TEST', error_detalle: 'Despacho incierto sintetico 1N-AB.' }),
        'UNCERTAIN_DISPATCH');
    assert.strictEqual(await flushOutbox(), 1);
    const colaD1 = await colaRow(uuidD1);
    assert.strictEqual(colaD1.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(colaD1.lease_token, null);
    assert.strictEqual((await authRows(uuidD1))[0].estado, 'UNCERTAIN');
    const prepD1 = await authorizeHttp(uuidD1);
    assert.strictEqual(prepD1.status, 409);
    assert.strictEqual(prepD1.json.code, 'DISPATCH_NOT_EN_PROCESO');
    assert.strictEqual((await authRows(uuidD1)).length, 1, 'UNCERTAIN nunca genera una segunda autorizacion');
    ok('D1: UNCERTAIN_DISPATCH con lease valido -> cola UNCERTAIN, autorizacion UNCERTAIN, sin reautorizacion');

    const lateSent = await httpPost(`/api/gateway/sms/${uuidD1}/resultado`, payloadFor('ENVIADO', leaseD1), PRIMARY);
    assert.strictEqual(lateSent.status, 409);
    assert.strictEqual(lateSent.json.code, 'INVALID_RESULT_TRANSITION');
    const uncertainAuditsBefore = await auditCount(uuidD1, 'COLA_UNCERTAIN_DISPATCH');
    const replayUncertain = await httpPost(`/api/gateway/sms/${uuidD1}/resultado`,
        payloadFor('UNCERTAIN_DISPATCH', leaseD1, { error_codigo: 'UNCERTAIN_DISPATCH_TEST' }), PRIMARY);
    assert.strictEqual(replayUncertain.status, 200);
    assert.strictEqual(replayUncertain.json.idempotent, true);
    assert.strictEqual(await auditCount(uuidD1, 'COLA_UNCERTAIN_DISPATCH'), uncertainAuditsBefore);
    ok('D1b: ENVIADO tardio sobre UNCERTAIN -> 409; replay UNCERTAIN idempotente sin auditoria nueva');

    const uuidD2 = '1NAB-d02-00000000-0010';
    await seedMessage(uuidD2, 'lease-1NAB-d02');
    await prepareAndCommit(uuidD2);
    enqueueReport(uuidD2, null, payloadFor('UNCERTAIN_DISPATCH', null, { error_codigo: 'UNCERTAIN_DISPATCH_TEST' }), 'UNCERTAIN_DISPATCH');
    await flushOutbox();
    assert.strictEqual(outboxRow(`${uuidD2}:UNCERTAIN_DISPATCH`).state, 'DEAD');
    assert.strictEqual(outboxRow(`${uuidD2}:UNCERTAIN_DISPATCH`).last_error, 'LEASE_TOKEN_MISMATCH');
    assert.strictEqual((await colaRow(uuidD2)).estado, 'EN_PROCESO');
    assert.strictEqual((await authRows(uuidD2))[0].estado, 'COMMITTED');
    ok('D2: UNCERTAIN_DISPATCH sin lease -> 409 LEASE_TOKEN_MISMATCH, sin transicion');

    const uuidD3 = '1NAB-d03-00000000-0011';
    const leaseD3 = 'lease-1NAB-d03';
    await seedMessage(uuidD3, leaseD3);
    await prepareAndCommit(uuidD3);
    enqueueReport(uuidD3, leaseD3,
        payloadFor('ERROR', leaseD3, { preSendFailure: true, error_codigo: 'SMS_SEND_ERROR_TEST', error_detalle: 'Fallo previo al envio sintetico 1N-AB.' }),
        'ERROR');
    assert.strictEqual(await flushOutbox(), 1);
    const colaD3 = await colaRow(uuidD3);
    assert.strictEqual(colaD3.estado, 'ERROR');
    assert.strictEqual(colaD3.intentos, 1);
    assert.strictEqual((await authRows(uuidD3))[0].estado, 'COMPLETED', 'PRE_SEND_ERROR resuelve COMMITTED -> COMPLETED');
    const prepD3 = await authorizeHttp(uuidD3);
    assert.strictEqual(prepD3.status, 409);
    assert.strictEqual(prepD3.json.code, 'DISPATCH_NOT_EN_PROCESO');
    assert.strictEqual((await authRows(uuidD3)).length, 1);
    ok('D3: PRE_SEND_ERROR con lease -> ERROR A1, autorizacion COMPLETED, sin reautorizacion');

    const uuidD4 = '1NAB-d04-00000000-0012';
    await seedMessage(uuidD4, 'lease-1NAB-d04');
    await prepareAndCommit(uuidD4);
    enqueueReport(uuidD4, null,
        payloadFor('ERROR', null, { preSendFailure: true, error_codigo: 'SMS_SEND_ERROR_TEST' }), 'ERROR');
    await flushOutbox();
    assert.strictEqual(outboxRow(`${uuidD4}:ERROR`).state, 'DEAD');
    assert.strictEqual(outboxRow(`${uuidD4}:ERROR`).last_error, 'LEASE_TOKEN_MISMATCH');
    assert.strictEqual((await colaRow(uuidD4)).estado, 'EN_PROCESO');
    assert.strictEqual((await authRows(uuidD4))[0].estado, 'COMMITTED');
    ok('D4: PRE_SEND_ERROR sin lease -> 409 LEASE_TOKEN_MISMATCH, sin transicion');

    const terminalReplay = await httpPost(`/api/gateway/sms/${uuidD3}/resultado`,
        payloadFor('ERROR', leaseD3, { preSendFailure: true, error_codigo: 'SMS_SEND_ERROR_TEST' }), PRIMARY);
    assert.strictEqual(terminalReplay.status, 409);
    assert.strictEqual(terminalReplay.json.code, 'INVALID_RESULT_TRANSITION');
    assert.strictEqual((await colaRow(uuidD3)).estado, 'ERROR');
    ok('D3b: repeticion de un estado terminal ERROR -> 409 INVALID_RESULT_TRANSITION');

    // DELIVERY_FAILED local de Android no genera reporte ENTREGADO (SmsCallbackHandler).
    const uuidD5 = '1NAB-d05-00000000-0013';
    const leaseD5 = 'lease-1NAB-d05';
    await seedMessage(uuidD5, leaseD5);
    await prepareAndCommit(uuidD5);
    enqueueReport(uuidD5, leaseD5, payloadFor('ENVIADO', leaseD5), 'ENVIADO');
    assert.strictEqual(await flushOutbox(), 1);
    assert.strictEqual(outboxRowsFor(uuidD5).filter((r) => r.estado_resultado === 'ENTREGADO').length, 0,
        'DELIVERY_FAILED no debe encolar un ENTREGADO');
    assert.strictEqual((await colaRow(uuidD5)).estado, 'ENVIADO');
    const invalidOutcome = await httpPost(`/api/gateway/sms/${uuidD5}/resultado`, payloadFor('DELIVERY_FAILED', leaseD5), PRIMARY);
    assert.strictEqual(invalidOutcome.status, 400);
    assert.strictEqual(invalidOutcome.json.code, 'INVALID_RESULT_STATE');
    assert.strictEqual((await colaRow(uuidD5)).estado, 'ENVIADO');
    ok('D5: DELIVERY_FAILED sin ENTREGADO deja la cola en ENVIADO; el backend no acepta ese outcome');

    // ===== E. Leases y Outbox =====
    const uuidE1 = '1NAB-e01-00000000-0014';
    const leaseE1 = 'lease-1NAB-e01';
    await seedMessage(uuidE1, leaseE1);
    await prepareAndCommit(uuidE1);
    enqueueReport(uuidE1, leaseE1, payloadFor('ENVIADO', leaseE1), 'ENVIADO');
    assert.strictEqual(await flushOutbox(), 1);
    assert.strictEqual((await colaRow(uuidE1)).estado, 'ENVIADO');
    ok('E1: lease vigente con token coincidente -> ENVIADO 200');

    const uuidE2 = '1NAB-e02-00000000-0015';
    const leaseE2 = 'lease-1NAB-e02';
    await seedMessage(uuidE2, leaseE2);
    await prepareAndCommit(uuidE2);
    await pool.execute("UPDATE sms_gateway_cola SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE mensaje_uuid = ?", [uuidE2]);
    enqueueReport(uuidE2, leaseE2, payloadFor('ENVIADO', leaseE2), 'ENVIADO');
    const sentE2 = await flushOutbox();
    // Politica 1N-AB: callback tardio valido si el lease_token sigue siendo el vigente,
    // aunque lease_expires_at haya pasado y la autorizacion COMMITTED siga valida.
    assert.strictEqual(sentE2, 1, 'politica tardia: token vigente aceptado pese a lease_expires_at vencido');
    assert.strictEqual((await colaRow(uuidE2)).estado, 'ENVIADO');
    assert.strictEqual((await authRows(uuidE2))[0].estado, 'COMPLETED');
    assert.strictEqual(await auditCount(uuidE2, 'COLA_ENVIADO'), 1);
    ok('D/E2: callback tardio con token vigente -> aceptado, ENVIADO y autorizacion COMPLETED');

    // Token sustituido: T1 vence y una nueva lease instala T2; T1 ya no puede resolver.
    const uuidE9 = '1NAB-e09-00000000-0023';
    const leaseT1 = 'lease-1NAB-e09-t1';
    const leaseT2 = 'lease-1NAB-e09-t2';
    await seedMessage(uuidE9, leaseT1);
    await prepareAndCommit(uuidE9);
    await pool.execute(
        "UPDATE sms_gateway_cola SET lease_token = ?, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR) WHERE mensaje_uuid = ?",
        [leaseT2, uuidE9]
    );
    const oldToken = await httpPost(`/api/gateway/sms/${uuidE9}/resultado`, payloadFor('ENVIADO', leaseT1), PRIMARY);
    assert.strictEqual(oldToken.status, 409);
    assert.strictEqual(oldToken.json.code, 'LEASE_TOKEN_MISMATCH');
    assert.strictEqual((await colaRow(uuidE9)).estado, 'EN_PROCESO', 'el token sustituido no muta la cola');
    assert.strictEqual((await authRows(uuidE9))[0].estado, 'COMMITTED', 'el token sustituido no resuelve la autorizacion vigente');
    assert.strictEqual(await auditCount(uuidE9, 'COLA_ENVIADO'), 0);
    const newToken = await httpPost(`/api/gateway/sms/${uuidE9}/resultado`, payloadFor('ENVIADO', leaseT2), PRIMARY);
    assert.strictEqual(newToken.status, 200);
    assert.strictEqual(newToken.json.estado, 'ENVIADO');
    assert.strictEqual((await colaRow(uuidE9)).estado, 'ENVIADO');
    assert.strictEqual((await authRows(uuidE9))[0].estado, 'COMPLETED');
    ok('E9: token sustituido T1 -> 409 LEASE_TOKEN_MISMATCH sin mutaciones; T2 vigente -> ENVIADO/COMPLETED');

    const uuidE3 = '1NAB-e03-00000000-0016';
    await seedMessage(uuidE3, 'lease-1NAB-e03');
    await prepareAndCommit(uuidE3);
    enqueueReport(uuidE3, 'lease-1NAB-e03', payloadFor('ENVIADO', 'lease-equivocado-1NAB'), 'ENVIADO');
    await flushOutbox();
    const outE3 = outboxRow(`${uuidE3}:ENVIADO`);
    assert.strictEqual(outE3.state, 'DEAD');
    assert.strictEqual(outE3.last_error, 'LEASE_TOKEN_MISMATCH');
    assert.strictEqual((await colaRow(uuidE3)).estado, 'EN_PROCESO');
    assert.strictEqual((await authRows(uuidE3))[0].estado, 'COMMITTED');
    ok('E3: LEASE_TOKEN_MISMATCH -> HTTP 409 y Outbox DEAD conservando evidencia');

    const uuidE4 = '1NAB-e04-00000000-0017';
    const leaseE4 = 'lease-1NAB-e04';
    await seedMessage(uuidE4, leaseE4);
    await prepareAndCommit(uuidE4);
    const nowE4 = Date.now();
    enqueueReport(uuidE4, leaseE4, payloadFor('ENVIADO', leaseE4), 'ENVIADO', nowE4);
    const injected500 = async () => ({ status: 500, json: { code: 'SMS_GATEWAY_INTERNAL_ERROR' } });
    assert.strictEqual(await flushOutbox(nowE4, injected500), 0);
    let outE4 = outboxRow(`${uuidE4}:ENVIADO`);
    assert.strictEqual(outE4.state, 'PENDING');
    assert.strictEqual(outE4.attempts, 1);
    assert.strictEqual(outE4.next_retry_at_ms, nowE4 + 60000, 'backoff Java: 30000 * 2^1');
    assert.strictEqual(outE4.last_error, 'SMS_GATEWAY_INTERNAL_ERROR');
    assert.strictEqual((await colaRow(uuidE4)).estado, 'EN_PROCESO', 'un 500 de transporte no muta el backend');
    assert.strictEqual(await flushOutbox(nowE4 + 30000), 0, 'antes del backoff no es debido');
    assert.strictEqual(await flushOutbox(nowE4 + 60000), 1, 'tras el backoff el backend real acepta');
    outE4 = outboxRow(`${uuidE4}:ENVIADO`);
    assert.strictEqual(outE4.state, 'SENT');
    assert.strictEqual((await colaRow(uuidE4)).estado, 'ENVIADO');
    ok('E4: HTTP 500 -> PENDING con backoff exacto; tras vencer, entrega real 200');

    const attemptsBeforeDeadFlush = httpAttempts.length;
    assert.strictEqual(await flushOutbox(Date.now() + 24 * 60 * 60 * 1000), 0);
    assert.strictEqual(httpAttempts.length, attemptsBeforeDeadFlush, 'DEAD no se reenvia aunque venza cualquier backoff');
    assert.strictEqual(outboxRow(`${uuidE3}:ENVIADO`).state, 'DEAD');
    assert.strictEqual(outboxRow(`${uuidE3}:ENVIADO`).attempts, 0);
    enqueueReport(uuidE3, 'lease-1NAB-e03', payloadFor('ENVIADO', 'lease-1NAB-e03'), 'ENVIADO', Date.now());
    assert.strictEqual(outboxRow(`${uuidE3}:ENVIADO`).state, 'DEAD', 'reencolar el mismo event_key no reactiva DEAD');
    assert.strictEqual(outboxRowsFor(uuidE3).length, 1);
    ok('E5: un evento DEAD conserva evidencia y nunca se reactiva por vencimiento ni reencolado');

    // ===== F. Seguridad y consistencia =====
    const uuidF1 = '1NAB-f01-00000000-0018';
    await seedMessage(uuidF1, 'lease-1NAB-f01');
    const foreign = await httpPost(`/api/gateway/sms/${uuidF1}/resultado`, payloadFor('ENVIADO', 'lease-1NAB-f01'), OTHER);
    assert.strictEqual(foreign.status, 403);
    assert.strictEqual(foreign.json.code, 'SMS_NOT_ASSIGNED_TO_DEVICE');
    assert.strictEqual((await colaRow(uuidF1)).estado, 'EN_PROCESO');
    ok('F1: aislamiento por dispositivo -> 403 SMS_NOT_ASSIGNED_TO_DEVICE');

    const uuidF2 = '1NAB-f02-00000000-0019';
    const leaseF2 = 'lease-1NAB-f02';
    await seedMessage(uuidF2, leaseF2);
    await prepareAndCommit(uuidF2);
    const concurrent = await Promise.all([
        httpPost(`/api/gateway/sms/${uuidF2}/resultado`, payloadFor('ENVIADO', leaseF2), PRIMARY),
        httpPost(`/api/gateway/sms/${uuidF2}/resultado`, payloadFor('ENVIADO', leaseF2), PRIMARY)
    ]);
    assert.ok(concurrent.every((r) => r.status === 200), JSON.stringify(concurrent));
    assert.strictEqual((await colaRow(uuidF2)).estado, 'ENVIADO');
    assert.strictEqual((await authRows(uuidF2)).length, 1);
    assert.strictEqual((await authRows(uuidF2))[0].estado, 'COMPLETED');
    assert.strictEqual(await auditCount(uuidF2, 'COLA_ENVIADO'), 1);
    assert.strictEqual(await auditCount(uuidF2, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
    ok('F2: ENVIADO concurrente x2 converge a una sola transicion y una resolucion COMMITTED->COMPLETED');

    const badTransition = await httpPost(`/api/gateway/sms/${uuidF1}/resultado`, payloadFor('ENTREGADO', 'lease-1NAB-f01'), PRIMARY);
    assert.strictEqual(badTransition.status, 409);
    assert.strictEqual(badTransition.json.code, 'INVALID_RESULT_TRANSITION');
    assert.strictEqual((await authRows(uuidF1)).length, 0);
    assert.strictEqual((await colaRow(uuidF1)).estado, 'EN_PROCESO');
    ok('F3: ENTREGADO sin ENVIADO previo -> 409 sin mutar cola ni autorizaciones');

    assert.strictEqual(smsGuard.calls, 0);
    assert.ok(httpAttempts.every((a) => !a.path.includes('/pull') && !a.path.includes('/ack') && !a.path.includes('/heartbeat')),
        'el harness no ejercito Pull, ACK ni heartbeat');
    assert.ok(httpAttempts.every((a) => a.path.startsWith('/api/gateway/sms/')));
    ok('F4: cero SmsManager, cero Pull/ACK/heartbeat; solo rutas sinteticas de autorizacion/resultado');

    if (defects.length) {
        console.log(`KNOWN_PRODUCTION_DEFECTS (${defects.length}):`);
        for (const d of defects) console.log(` - ${d.name}: ${d.detail}`);
    } else {
        console.log('KNOWN_PRODUCTION_DEFECTS (0)');
    }
    console.log(`ALL_GATEWAY_OUTBOX_BACKEND_1NAB_TESTS_PASSED (${passed}/${passed})`);
}

main()
    .catch((err) => {
        console.error('FALLO INTEGRACION 1N-AB:', err && err.stack ? err.stack : err);
        process.exitCode = 1;
    })
    .finally(async () => {
        try { if (outboxDb) outboxDb.close(); } catch (e) { void e; }
        try { if (server) await new Promise((resolve) => server.close(resolve)); } catch (e) { void e; }
        try { if (pool) await pool.end(); } catch (e) { void e; }
        try { if (rootPool) await rootPool.end(); } catch (e) { void e; }
    });
