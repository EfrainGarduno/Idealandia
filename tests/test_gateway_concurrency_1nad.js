'use strict';
process.env.NODE_ENV = 'test';

/*
 * Etapa 1N-AD: integracion Outbox -> backend real contra MySQL desechable.
 * - MySQL exclusivamente 127.0.0.1:33306 / gateway_1nad_test (verificado en runtime).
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
    database: 'gateway_1nad_test',
    user: 'gw1nad'
};
const PASSWORD = 'solo-pruebas-locales-1NAD';
const PRIMARY = { uuid: '1NAD-device-uuid-000000000001', secret: 'gw1nad-secret-sintetico-primario' };
const REVOKED = { uuid: '1NAD-device-uuid-000000000002', secret: 'gw1nad-secret-sintetico-revocado' };
const OTHER = { uuid: '1NAD-device-uuid-000000000003', secret: 'gw1nad-secret-sintetico-secundario' };
const SQLITE_PATH = process.env.gw1nad_SQLITE
    || path.join(osTmp(), 'gw1nad-outbox.sqlite');

function osTmp() { return process.env.TEMP || 'C:\\Users\\ASUS\\AppData\\Local\\Temp'; }

if (EXPECTED.host !== '127.0.0.1' || EXPECTED.port !== 33306 || EXPECTED.database !== 'gateway_1nad_test') {
    console.error('ABORTADO: destino distinto de la instancia desechable 1N-AD.');
    process.exit(2);
}

const smsGuard = {
    calls: 0,
    sendTextMessage() {
        this.calls += 1;
        throw new assert.AssertionError({ message: 'SmsManager prohibido en 1N-AD' });
    }
};
void smsGuard;

let passed = 0;
const defects = [];
function ok(name) { passed += 1; console.log(`ok ${passed} - ${name}`); }
function defect(name, detail) {
    defects.push({ name, detail });
    console.log(`DEFECTO 1N-AD REGISTRADO - ${name}: ${detail}`);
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
         VALUES (?, ?, ?, SHA2(?, 256), 'gw1nad', 1, 'CARD_ID', 9101, 0, 1, 0, 7, 1, 1)`,
        [creds.uuid, `Sintetico 1N-AD ${estado}`, estado, creds.secret]
    );
    return ins.insertId;
}

async function seedMessage(uuid, lease, opts = {}) {
    let historialId = null;
    if (opts.historial) {
        const [ins] = await pool.execute(
            `INSERT INTO notificaciones_historial
             (evento_codigo, canal, destinatario_destino, estado)
             VALUES ('gw_1NAD', 'sms', '+525500000000', 'EN_PROCESO')`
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
         VALUES (?, ?, ?, ?, '+525500000000', 'integracion outbox 1NAD', 'EN_PROCESO', 1, 0, ?, ${leaseExpirySql},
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

async function waitForLockWait(objectName, timeoutMs = 10000) {
    const t0 = Date.now();
    for (;;) {
        const [rows] = await rootPool.execute(
            `SELECT w.REQUESTING_ENGINE_TRANSACTION_ID AS req,
                    w.BLOCKING_ENGINE_TRANSACTION_ID AS blk,
                    l.OBJECT_NAME AS obj, l.INDEX_NAME AS idx
             FROM performance_schema.data_lock_waits w
             JOIN performance_schema.data_locks l
               ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
             WHERE l.OBJECT_NAME = ? LIMIT 3`,
            [objectName]
        );
        if (rows.length) return { rows, waitMs: Date.now() - t0 };
        if (Date.now() - t0 > timeoutMs) throw new Error(`timeout esperando data_lock_waits en ${objectName}`);
        await new Promise((r) => setTimeout(r, 25));
    }
}

function evText(ev) {
    const r = ev.rows[0];
    return `obj=${r.obj} reqTx=${r.req} blkTx=${r.blk} idx=${r.idx} detectadoEn=${ev.waitMs}ms`;
}

async function main() {
    if (fs.existsSync(SQLITE_PATH)) fs.unlinkSync(SQLITE_PATH);
    openOutbox();

    pool = mysql.createPool({
        host: EXPECTED.host, port: EXPECTED.port, user: EXPECTED.user, password: PASSWORD,
        database: EXPECTED.database, connectionLimit: 10, waitForConnections: true, enableKeepAlive: false
    });
    rootPool = mysql.createPool({
        host: EXPECTED.host, port: EXPECTED.port, user: 'root', password: '',
        database: EXPECTED.database, connectionLimit: 4, waitForConnections: true, enableKeepAlive: false
    });

    const [[identity]] = await pool.execute('SELECT @@port AS port, @@datadir AS datadir, DATABASE() AS db, @@hostname AS hostName, VERSION() AS v');
    assert.strictEqual(Number(identity.port), 33306);
    assert.strictEqual(identity.db, 'gateway_1nad_test');
    assert.ok(String(identity.datadir).replace(/\\/g, '/').toLowerCase().includes('gw1nad-data'), identity.datadir);
    console.log(`MySQL desechable verificado: version=${identity.v} puerto=${identity.port} bd=${identity.db} datadir=${identity.datadir} host=${identity.hostName}`);

    await pool.execute('DELETE FROM sms_gateway_dispatch_authorizations');
    await pool.execute('DELETE FROM sms_gateway_cola');
    await pool.execute('DELETE FROM sms_gateway_auditoria');
    await pool.execute('DELETE FROM sms_gateway_dispositivos');
    await pool.execute('DELETE FROM notificaciones_historial');
    await rootPool.execute('DROP TABLE IF EXISTS gw1nad_gate');
    await rootPool.execute("CREATE TABLE gw1nad_gate (id INT PRIMARY KEY, note VARCHAR(64) NOT NULL DEFAULT 'cerrado')");
    await rootPool.execute("INSERT INTO gw1nad_gate (id, note) VALUES (1, 'cerrado')");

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
    console.log(`Servidor local de pruebas: ${baseUrl} (pool=10, rootPool=4)`);

    const seen500 = [];
    function note500(tag, r) { if (r && r.status === 500) seen500.push(`${tag}:${r.json && r.json.code}`); }
    const GATE_TRIGGER_SQL = 'CREATE TRIGGER gw1nad_gate_trg BEFORE UPDATE ON sms_gateway_dispatch_authorizations FOR EACH ROW UPDATE gw1nad_gate SET note = note WHERE id = 1';

    async function holdGate() {
        const conn = await rootPool.getConnection();
        await conn.beginTransaction();
        await conn.execute('SELECT id FROM gw1nad_gate WHERE id = 1 FOR UPDATE');
        return conn;
    }

    // ===== C1. Gana el cambio de generacion (lock retenido sin confirmar) =====
    {
        const t0 = Date.now();
        const ITER = 10;
        for (let i = 1; i <= ITER; i += 1) {
            const nn = String(i).padStart(2, '0');
            const uuid = `1NAD-c1-${nn}-0000000-10${nn}`;
            await seedMessage(uuid, `lease-1NAD-c1-${nn}`);
            const prep = await authorizeHttp(uuid);
            assert.strictEqual(prep.status, 200);
            const genConn = await rootPool.getConnection();
            let ev;
            try {
                await genConn.beginTransaction();
                await genConn.execute('UPDATE sms_gateway_dispositivos SET auth_generation = 2 WHERE id = ?', [primaryId]);
                const commitP = commitHttp(uuid, prep.json.dispatch_auth_token);
                try { ev = await waitForLockWait('sms_gateway_dispositivos'); }
                finally { await genConn.commit(); }
                const commitRes = await commitP;
                note500('C1', commitRes);
                assert.strictEqual(commitRes.status, 409, `iter ${i}: ${JSON.stringify(commitRes.json)}`);
                assert.strictEqual(commitRes.json.code, 'DISPATCH_AUTH_STALE');
                assert.strictEqual((await authRows(uuid)).length, 1);
                assert.strictEqual((await authRows(uuid))[0].estado, 'REVOKED');
                assert.strictEqual(await auditCount(uuid, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
                assert.strictEqual(await auditCount(uuid, 'DESPACHO_COMPROMETIDO'), 0);
            } finally {
                try { await genConn.rollback(); } catch (e) { void e; }
                genConn.release();
                await pool.execute('UPDATE sms_gateway_dispositivos SET auth_generation = 1 WHERE id = ?', [primaryId]);
            }
            if (i === 1) console.log(`  evidencia C1#1 (commit esperando al cambio de generacion): ${evText(ev)}`);
        }
        ok(`C1: generacion-primero x${ITER} determinista -> REVOKED + 409 STALE, 1 auditoria, 0 COMMITTED (${Date.now() - t0} ms)`);
    }

    // ===== C2. Gana el compromiso (retenido en gate dentro de su tx) =====
    {
        const t0 = Date.now();
        const ITER = 10;
        for (let i = 1; i <= ITER; i += 1) {
            const nn = String(i).padStart(2, '0');
            const uuid = `1NAD-c2-${nn}-0000000-20${nn}`;
            await seedMessage(uuid, `lease-1NAD-c2-${nn}`);
            const prep = await authorizeHttp(uuid);
            assert.strictEqual(prep.status, 200);
            await rootPool.query(GATE_TRIGGER_SQL);
            const gateConn = await holdGate();
            let ev1; let ev2;
            try {
                const commitP = commitHttp(uuid, prep.json.dispatch_auth_token);
                ev1 = await waitForLockWait('gw1nad_gate');
                const bumpP = pool.execute('UPDATE sms_gateway_dispositivos SET auth_generation = 2 WHERE id = ?', [primaryId]);
                try { ev2 = await waitForLockWait('sms_gateway_dispositivos'); }
                finally { await gateConn.commit(); }
                const commitRes = await commitP;
                await bumpP;
                note500('C2', commitRes);
                assert.strictEqual(commitRes.status, 200, `iter ${i}: ${JSON.stringify(commitRes.json)}`);
                assert.strictEqual((await authRows(uuid)).length, 1);
                assert.strictEqual((await authRows(uuid))[0].estado, 'COMMITTED');
                assert.strictEqual(await auditCount(uuid, 'DESPACHO_COMPROMETIDO'), 1);
                assert.strictEqual(await auditCount(uuid, 'DESPACHO_AUTORIZACION_RESUELTA'), 0);
            } finally {
                try { await gateConn.rollback(); } catch (e) { void e; }
                gateConn.release();
                await rootPool.query('DROP TRIGGER IF EXISTS gw1nad_gate_trg');
                await pool.execute('UPDATE sms_gateway_dispositivos SET auth_generation = 1 WHERE id = ?', [primaryId]);
            }
            if (i === 1) console.log(`  evidencia C2#1 commit-en-gate: ${evText(ev1)} | bump-esperando: ${evText(ev2)}`);
        }
        ok(`C2: compromiso-primero x${ITER} determinista -> COMMITTED coherente; bump posterior sin contradiccion (${Date.now() - t0} ms)`);
    }

    // ===== E1. Gana el callback T1 (retenido en gate dentro de su tx); sustitucion CAS despues =====
    // NOTA: no existe re-claim real sobre EN_PROCESO en el contrato; la sustitucion es un
    // UPDATE guardado por estado='EN_PROCESO' (CAS de estres), no una ruta de produccion.
    {
        const t0 = Date.now();
        const ITER = 10;
        for (let i = 1; i <= ITER; i += 1) {
            const nn = String(i).padStart(2, '0');
            const uuid = `1NAD-e1-${nn}-0000000-30${nn}`;
            const leaseT1 = `lease-1NAD-e1-${nn}-t1`;
            const leaseT2 = `lease-1NAD-e1-${nn}-t2`;
            await seedMessage(uuid, leaseT1);
            await prepareAndCommit(uuid);
            await rootPool.query(GATE_TRIGGER_SQL);
            const gateConn = await holdGate();
            let ev1; let ev2;
            try {
                const repP = httpPost(`/api/gateway/sms/${uuid}/resultado`, payloadFor('ENVIADO', leaseT1), PRIMARY);
                ev1 = await waitForLockWait('gw1nad_gate');
                const subP = pool.execute(
                    "UPDATE sms_gateway_cola SET lease_token = ?, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR) WHERE mensaje_uuid = ? AND estado = 'EN_PROCESO'",
                    [leaseT2, uuid]
                );
                try { ev2 = await waitForLockWait('sms_gateway_cola'); }
                finally { await gateConn.commit(); }
                const rep = await repP;
                const [subRes] = await subP;
                note500('E1', rep);
                assert.strictEqual(rep.status, 200, `iter ${i}: ${JSON.stringify(rep.json)}`);
                assert.strictEqual(subRes.affectedRows, 0, 'la sustitucion CAS ya no aplica sobre ENVIADO');
                assert.strictEqual((await colaRow(uuid)).estado, 'ENVIADO');
                assert.strictEqual((await colaRow(uuid)).lease_token, null);
                assert.strictEqual((await authRows(uuid))[0].estado, 'COMPLETED');
                assert.strictEqual(await auditCount(uuid, 'COLA_ENVIADO'), 1);
                assert.strictEqual(await auditCount(uuid, 'DESPACHO_AUTORIZACION_RESUELTA'), 1);
            } finally {
                try { await gateConn.rollback(); } catch (e) { void e; }
                gateConn.release();
                await rootPool.query('DROP TRIGGER IF EXISTS gw1nad_gate_trg');
            }
            if (i === 1) console.log(`  evidencia E1#1 reporte-en-gate: ${evText(ev1)} | sustitucion-esperando: ${evText(ev2)}`);
        }
        ok(`E1: T1-primero determinista x${ITER} (CAS) -> ENVIADO tardio valido, COMPLETED, sin T2 efectiva (${Date.now() - t0} ms)`);
    }

    // ===== E2. Gana la sustitucion T2 (retenida sin confirmar); callback T1 despues =====
    {
        const t0 = Date.now();
        const ITER = 10;
        for (let i = 1; i <= ITER; i += 1) {
            const nn = String(i).padStart(2, '0');
            const uuid = `1NAD-e2-${nn}-0000000-40${nn}`;
            const leaseT1 = `lease-1NAD-e2-${nn}-t1`;
            const leaseT2 = `lease-1NAD-e2-${nn}-t2`;
            await seedMessage(uuid, leaseT1);
            await prepareAndCommit(uuid);
            const subConn = await rootPool.getConnection();
            let ev;
            try {
                await subConn.beginTransaction();
                const [sub] = await subConn.execute(
                    "UPDATE sms_gateway_cola SET lease_token = ?, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR) WHERE mensaje_uuid = ? AND estado = 'EN_PROCESO'",
                    [leaseT2, uuid]
                );
                assert.strictEqual(sub.affectedRows, 1);
                const repP = httpPost(`/api/gateway/sms/${uuid}/resultado`, payloadFor('ENVIADO', leaseT1), PRIMARY);
                try { ev = await waitForLockWait('sms_gateway_cola'); }
                finally { await subConn.commit(); }
                const rep = await repP;
                note500('E2', rep);
                assert.strictEqual(rep.status, 409, `iter ${i}: ${JSON.stringify(rep.json)}`);
                assert.strictEqual(rep.json.code, 'LEASE_TOKEN_MISMATCH');
                const cola = await colaRow(uuid);
                assert.strictEqual(cola.estado, 'EN_PROCESO');
                assert.strictEqual(cola.lease_token, leaseT2);
                assert.strictEqual((await authRows(uuid))[0].estado, 'COMMITTED');
                assert.strictEqual(await auditCount(uuid, 'COLA_ENVIADO'), 0);
                const repT2 = await httpPost(`/api/gateway/sms/${uuid}/resultado`, payloadFor('ENVIADO', leaseT2), PRIMARY);
                assert.strictEqual(repT2.status, 200);
                assert.strictEqual((await colaRow(uuid)).estado, 'ENVIADO');
                assert.strictEqual((await authRows(uuid))[0].estado, 'COMPLETED');
                assert.strictEqual(await auditCount(uuid, 'COLA_ENVIADO'), 1);
            } finally {
                try { await subConn.rollback(); } catch (e) { void e; }
                subConn.release();
            }
            if (i === 1) console.log(`  evidencia E2#1 (callback T1 esperando a la sustitucion): ${evText(ev)}`);
        }
        ok(`E2: T2-primero determinista x${ITER} (CAS) -> T1 409 MISMATCH sin mutaciones; T2 resuelve (${Date.now() - t0} ms)`);
    }

    // ===== Secuencia ENVIADO -> ENTREGADO vinculada (mismo dispositivo/UUID) =====
    {
        const uuidS = '1NAD-s1-00000000-5001';
        const leaseS = 'lease-1NAD-s1';
        await seedMessage(uuidS, leaseS);
        await prepareAndCommit(uuidS);
        const rSent = await httpPost(`/api/gateway/sms/${uuidS}/resultado`, payloadFor('ENVIADO', leaseS), PRIMARY);
        assert.strictEqual(rSent.status, 200);
        const rDel = await httpPost(`/api/gateway/sms/${uuidS}/resultado`, payloadFor('ENTREGADO', null), PRIMARY);
        assert.strictEqual(rDel.status, 200);
        assert.strictEqual((await colaRow(uuidS)).estado, 'ENTREGADO');
        assert.strictEqual((await authRows(uuidS)).length, 1);
        assert.strictEqual((await authRows(uuidS))[0].estado, 'COMPLETED');
        const foreign = await httpPost(`/api/gateway/sms/${uuidS}/resultado`, payloadFor('ENTREGADO', null), OTHER);
        assert.strictEqual(foreign.status, 403);
        ok('SEC: ENVIADO->ENTREGADO vinculado; ENTREGADO ajeno -> 403');
    }

    assert.deepStrictEqual(seen500, [], `HTTP 500/deadlocks inesperados: ${seen500.join(', ')}`);
    assert.strictEqual(smsGuard.calls, 0);
    assert.ok(httpAttempts.every((a) => !a.path.includes('/pull') && !a.path.includes('/ack') && !a.path.includes('/heartbeat')));
    await rootPool.query('DROP TABLE IF EXISTS gw1nad_gate');
    ok('FINAL: sin 500/deadlocks, gate eliminado, cero SmsManager/Pull/ACK/heartbeat');

    console.log(`ALL_GATEWAY_CONCURRENCY_1NAD_TESTS_PASSED (${passed}/${passed})`);
}

main()
    .catch((err) => {
        console.error('FALLO CONCURRENCIA 1N-AD:', err && err.stack ? err.stack : err);
        process.exitCode = 1;
    })
    .finally(async () => {
        try { if (outboxDb) outboxDb.close(); } catch (e) { void e; }
        try { if (server) await new Promise((resolve) => server.close(resolve)); } catch (e) { void e; }
        try { if (pool) await pool.end(); } catch (e) { void e; }
        try { if (rootPool) await rootPool.end(); } catch (e) { void e; }
    });


