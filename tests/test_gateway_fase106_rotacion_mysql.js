'use strict';
process.env.NODE_ENV = 'test';

/*
 * Fase 10.6B (host): migración 008 + rotación en dos fases contra MySQL 8.0
 * EFÍMERO propio (datadir temporal con 'f106mysql', 127.0.0.1:33406 por
 * defecto, nunca 3306), BD gateway_f106_test. Identidad verificada con el
 * guard F9.3 antes de mutar. Destruido al terminar (shutdown + datadir
 * borrado). Ejercita smsGatewayService.preparar/confirmarRotacion*:
 * idempotencia de prepare y re-confirm, conflicto de operación, secreto
 * pendiente rechazado fuera de confirm, expiración/reemplazo y limpieza del
 * pendiente por re-enrolamiento admin. Cero SMS, cero Android.
 */

const assert = require('assert');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');
const {
    createSmsGatewayService,
    generateOpaqueToken,
    hashToken
} = require('../smsGatewayService');
const { resolveDisposablePort, verifyServerIdentity } = require('./isolationGuard');

process.env.GW_F106_DB_PORT = process.env.GW_F106_DB_PORT || '33406';
const PORT = resolveDisposablePort('GW_F106_DB_PORT', process.env.GW_F106_DB_PORT);
const DB_NAME = 'gateway_f106_test';
const DB_USER = 'f106test';
const DB_PASSWORD = 'F106_Sintetica_2026';
const DATA_DIR = path.join(os.tmpdir(), 'opencode-f106mysql-data');
const MYSQLD = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const MYSQLADMIN = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqladmin.exe';
const LOG_DIR = path.join(__dirname, 'fase10_6', 'logs');
const DEVICE_UUID = 'F106-rotacion-device-00000001';

if (PORT === 3306 || !DATA_DIR.includes('f106mysql')) {
    console.error('ABORTADO: destino no desechable F106.');
    process.exit(2);
}

fs.mkdirSync(LOG_DIR, { recursive: true });
function log(name, text) {
    fs.writeFileSync(path.join(LOG_DIR, name), String(text), 'utf8');
    console.log(`[log] tests/fase10_6/logs/${name} (${String(text).length} bytes)`);
}

let mysqldProc = null;
let rootConn = null;
let pool = null;

function execFileP(file, args, opts = {}) {
    return new Promise((resolve, reject) => {
        execFile(file, args, Object.assign({ timeout: 600000, maxBuffer: 64 * 1024 * 1024 }, opts),
            (err, stdout, stderr) => {
                const out = `${stdout || ''}${stderr || ''}`;
                if (err) { err.stdout = out; reject(err); } else resolve(out);
            });
    });
}

async function waitForMysql() {
    const deadline = Date.now() + 120000;
    let lastErr = null;
    while (Date.now() < deadline) {
        try {
            rootConn = await mysql.createConnection({
                host: '127.0.0.1', port: PORT, user: 'root', password: '',
                connectTimeout: 3000, multipleStatements: true
            });
            return;
        } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 1000)); }
    }
    throw new Error('mysqld desechable no levanto: ' + (lastErr && lastErr.message));
}

async function applyMigrations() {
    const dir = path.join(__dirname, '..', 'migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const summary = [];
    for (const f of files) {
        const sql = fs.readFileSync(path.join(dir, f), 'utf8');
        const statements = sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.trim()).filter((s) => s.length > 0);
        let ok = 0; const errs = [];
        for (const stmt of statements) {
            try { await pool.query(stmt); ok++; }
            catch (e) { errs.push(`${stmt.slice(0, 60).replace(/\s+/g, ' ')}... -> ${e.code || e.message}`); }
        }
        summary.push(`${f}: ok=${ok} err=${errs.length}`);
        console.log(`  migracion ${f}: ${ok} sentencias ok, ${errs.length} errores tolerados`);
        for (const e of errs.slice(0, 6)) console.log(`    tolerado: ${e}`);
    }
    log('f106_rotacion_migraciones.txt', summary.join('\n'));

    const [cols] = await pool.execute(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = ? AND table_name = 'sms_gateway_dispositivos'
            AND column_name IN ('secret_hash_pendiente','secret_prefix_pendiente','secret_version_pendiente',
              'secret_pendiente_expira_at','rotacion_operacion_id','rotacion_version_confirmada','rotacion_confirmada_at')
          ORDER BY column_name`, [DB_NAME]);
    assert.strictEqual(cols.length, 7, `migracion 008 no aplicada: columnas ${JSON.stringify(cols)}`);
    console.log('Esquema verificado: 7 columnas de migracion 008 presentes.');
}

async function expectServiceError(promise, expectedCode, expectedStatus) {
    try {
        await promise;
    } catch (err) {
        assert.strictEqual(err.code, expectedCode, `code esperado ${expectedCode}, vino ${err.code}`);
        if (expectedStatus) assert.strictEqual(err.statusCode, expectedStatus);
        return err;
    }
    assert.fail(`se esperaba error ${expectedCode} y no ocurrió`);
}

async function devRow(id) {
    const [[row]] = await pool.execute('SELECT * FROM sms_gateway_dispositivos WHERE id = ?', [id]);
    return row;
}

async function auditCount(eventoTipo, dispositivoId) {
    const [[row]] = await pool.execute(
        'SELECT COUNT(*) AS n FROM sms_gateway_auditoria WHERE evento_tipo = ? AND dispositivo_id = ?',
        [eventoTipo, dispositivoId]);
    return Number(row.n);
}

async function main() {
    assert.ok(fs.existsSync(MYSQLD) && fs.existsSync(MYSQLADMIN), 'binarios MySQL 8.0 no encontrados');
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    console.log(`Inicializando mysqld desechable en datadir temporal (puerto ${PORT})...`);
    await execFileP(MYSQLD, ['--initialize-insecure', `--datadir=${DATA_DIR}`, '--basedir=C:\\Program Files\\MySQL\\MySQL Server 8.0']);
    mysqldProc = spawn(MYSQLD, [
        `--datadir=${DATA_DIR}`, `--port=${PORT}`, '--bind-address=127.0.0.1',
        '--mysqlx=OFF', `--pid-file=${path.join(DATA_DIR, 'f106.pid')}`
    ], { stdio: 'ignore' });
    await waitForMysql();
    await rootConn.query(`CREATE DATABASE ${DB_NAME}`);
    await rootConn.query(`CREATE USER '${DB_USER}'@'127.0.0.1' IDENTIFIED WITH mysql_native_password BY '${DB_PASSWORD}'`);
    await rootConn.query(`GRANT ALL PRIVILEGES ON ${DB_NAME}.* TO '${DB_USER}'@'127.0.0.1'`);
    await rootConn.end(); rootConn = null;

    pool = mysql.createPool({
        host: '127.0.0.1', port: PORT, user: DB_USER, password: DB_PASSWORD,
        database: DB_NAME, connectionLimit: 6, waitForConnections: true
    });
    await verifyServerIdentity(
        async (sql) => { const [r] = await pool.execute(sql); return r; },
        { expectedPort: PORT, expectedDatabase: DB_NAME });
    console.log(`Guard F9.3 OK: puerto real=${PORT}, DATABASE()=${DB_NAME}. Aplicando migraciones...`);
    await applyMigrations();

    const oldSecret = generateOpaqueToken('gw1_', 32);
    const [insDev] = await pool.execute(
        `INSERT INTO sms_gateway_dispositivos
         (device_uuid, nombre, estado, secret_hash, secret_prefix, secret_version, sim_identity_mode, sim_card_id,
          sim_is_embedded, sim_validada, requires_revalidation, sim_identity_epoch, auth_generation, send_sms_concedido)
         VALUES (?, ?, 'ACTIVO', SHA2(?, 256), ?, 1, 'CARD_ID', 9101, 0, 1, 0, 7, 1, 1)`,
        [DEVICE_UUID, 'Sintetico F106', oldSecret, oldSecret.slice(0, 12)]);
    const deviceId = insDev.insertId;

    const svc = createSmsGatewayService({ pool });
    const proposed1 = generateOpaqueToken('gw1_', 32);
    const op1 = require('crypto').randomUUID();

    // 1) Prepare: guarda solo el hash pendiente; el activo no cambia.
    const prep1 = await svc.prepararRotacionSecretoDispositivo({
        dispositivoId: deviceId,
        operacionId: op1,
        secretHashPendiente: hashToken(proposed1),
        secretPrefixPendiente: proposed1.slice(0, 12),
        secretVersionPendiente: 2,
        actorId: DEVICE_UUID
    });
    assert.strictEqual(prep1.secret_version_pendiente, 2);
    let row = await devRow(deviceId);
    assert.strictEqual(String(row.secret_hash_pendiente).toLowerCase(), hashToken(proposed1));
    assert.strictEqual(Number(row.secret_version_pendiente), 2);
    assert.strictEqual(String(row.rotacion_operacion_id).toLowerCase(), op1);
    assert.strictEqual(Number(row.secret_version), 1);
    assert.ok(row.secret_pendiente_expira_at, 'expiración pendiente presente');
    console.log('✓ prepare guarda hash pendiente sin tocar el secreto activo');

    // 2) El pendiente NO autentica fuera de confirm; el activo sí.
    await svc.autenticarDispositivo({ deviceUuid: DEVICE_UUID, bearerToken: oldSecret });
    await expectServiceError(
        svc.autenticarDispositivo({ deviceUuid: DEVICE_UUID, bearerToken: proposed1, auditFailedAttempts: false }),
        'GATEWAY_INVALID_CREDENTIALS', 401);
    console.log('✓ secreto pendiente rechazado en autenticación general (401); activo aceptado');

    // 3) Prepare idempotente con la misma operación/hash.
    const prepAgain = await svc.prepararRotacionSecretoDispositivo({
        dispositivoId: deviceId, operacionId: op1,
        secretHashPendiente: hashToken(proposed1),
        secretPrefixPendiente: proposed1.slice(0, 12),
        secretVersionPendiente: 2, actorId: DEVICE_UUID
    });
    assert.strictEqual(prepAgain.ya_preparada, true);
    assert.strictEqual(await auditCount('SECRETO_ROTACION_PREPARADA', deviceId), 1);
    console.log('✓ re-prepare misma operación idempotente (sin auditoría duplicada)');

    // 4) Prepare con otra operación mientras hay pendiente vigente: conflicto.
    const opOther = require('crypto').randomUUID();
    const proposedOther = generateOpaqueToken('gw1_', 32);
    await expectServiceError(svc.prepararRotacionSecretoDispositivo({
        dispositivoId: deviceId, operacionId: opOther,
        secretHashPendiente: hashToken(proposedOther),
        secretPrefixPendiente: proposedOther.slice(0, 12),
        secretVersionPendiente: 2, actorId: DEVICE_UUID
    }), 'ROTATION_IN_PROGRESS', 409);
    console.log('✓ prepare concurrente con otra operación: 409 ROTATION_IN_PROGRESS');

    // 5) Confirm con secreto incorrecto: 401. Con operación incorrecta: 409.
    await expectServiceError(svc.confirmarRotacionSecretoDispositivo({
        deviceUuid: DEVICE_UUID, bearerToken: proposedOther, operacionId: op1
    }), 'GATEWAY_INVALID_CREDENTIALS', 401);
    await expectServiceError(svc.confirmarRotacionSecretoDispositivo({
        deviceUuid: DEVICE_UUID, bearerToken: proposed1, operacionId: opOther
    }), 'ROTATION_OPERATION_MISMATCH', 409);
    console.log('✓ confirm rechazos: secreto ajeno 401, operación ajena 409');

    // 6) Confirm correcto: promueve, limpia pendiente, audita una vez.
    const conf1 = await svc.confirmarRotacionSecretoDispositivo({
        deviceUuid: DEVICE_UUID, bearerToken: proposed1, operacionId: op1
    });
    assert.strictEqual(conf1.secret_version, 2);
    assert.strictEqual(conf1.ya_confirmada, false);
    row = await devRow(deviceId);
    assert.strictEqual(String(row.secret_hash).toLowerCase(), hashToken(proposed1));
    assert.strictEqual(row.secret_hash_pendiente, null);
    assert.strictEqual(Number(row.rotacion_version_confirmada), 2);
    assert.ok(row.rotacion_confirmada_at, 'rotacion_confirmada_at presente');
    await svc.autenticarDispositivo({ deviceUuid: DEVICE_UUID, bearerToken: proposed1 });
    await expectServiceError(
        svc.autenticarDispositivo({ deviceUuid: DEVICE_UUID, bearerToken: oldSecret, auditFailedAttempts: false }),
        'GATEWAY_INVALID_CREDENTIALS', 401);
    assert.strictEqual(await auditCount('SECRETO_ROTADO', deviceId), 1);
    console.log('✓ confirm promueve a versión 2; antiguo rechazado; auditoría única');

    // 7) Re-confirm idempotente (pérdida de respuesta): ya_confirmada, sin nueva auditoría.
    const confAgain = await svc.confirmarRotacionSecretoDispositivo({
        deviceUuid: DEVICE_UUID, bearerToken: proposed1, operacionId: op1
    });
    assert.strictEqual(confAgain.ya_confirmada, true);
    assert.strictEqual(confAgain.secret_version, 2);
    assert.strictEqual(await auditCount('SECRETO_ROTADO', deviceId), 1);
    console.log('✓ re-confirm idempotente: ya_confirmada=true, sin doble auditoría ni versión');

    // 8) Pendiente expirado: confirm 409; nuevo prepare lo reemplaza y confirma (versión 3).
    const proposed2 = generateOpaqueToken('gw1_', 32);
    const op2 = require('crypto').randomUUID();
    await svc.prepararRotacionSecretoDispositivo({
        dispositivoId: deviceId, operacionId: op2,
        secretHashPendiente: hashToken(proposed2),
        secretPrefixPendiente: proposed2.slice(0, 12),
        secretVersionPendiente: 3, actorId: DEVICE_UUID
    });
    await pool.execute(
        "UPDATE sms_gateway_dispositivos SET secret_pendiente_expira_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?",
        [deviceId]);
    await expectServiceError(svc.confirmarRotacionSecretoDispositivo({
        deviceUuid: DEVICE_UUID, bearerToken: proposed2, operacionId: op2
    }), 'ROTATION_PENDING_EXPIRED', 409);
    const proposed3 = generateOpaqueToken('gw1_', 32);
    const op3 = require('crypto').randomUUID();
    await svc.prepararRotacionSecretoDispositivo({
        dispositivoId: deviceId, operacionId: op3,
        secretHashPendiente: hashToken(proposed3),
        secretPrefixPendiente: proposed3.slice(0, 12),
        secretVersionPendiente: 3, actorId: DEVICE_UUID
    });
    const conf3 = await svc.confirmarRotacionSecretoDispositivo({
        deviceUuid: DEVICE_UUID, bearerToken: proposed3, operacionId: op3
    });
    assert.strictEqual(conf3.secret_version, 3);
    assert.strictEqual(await auditCount('SECRETO_ROTADO', deviceId), 2);
    console.log('✓ expirado: 409 ROTATION_PENDING_EXPIRED y reemplazo posterior confirma versión 3');

    // 9) Re-enrolamiento admin limpia el pendiente: su confirm ya no sirve.
    const proposed4 = generateOpaqueToken('gw1_', 32);
    const op4 = require('crypto').randomUUID();
    await svc.prepararRotacionSecretoDispositivo({
        dispositivoId: deviceId, operacionId: op4,
        secretHashPendiente: hashToken(proposed4),
        secretPrefixPendiente: proposed4.slice(0, 12),
        secretVersionPendiente: 4, actorId: DEVICE_UUID
    });
    await svc.solicitarReenrolamientoAdmin(deviceId, 42, '127.0.0.1');
    row = await devRow(deviceId);
    assert.strictEqual(row.secret_hash_pendiente, null);
    assert.strictEqual(row.secret_prefix_pendiente, null);
    assert.strictEqual(row.secret_version_pendiente, null);
    assert.strictEqual(row.secret_pendiente_expira_at, null);
    assert.strictEqual(row.estado, 'PENDIENTE_ENROLAMIENTO');
    await expectServiceError(svc.confirmarRotacionSecretoDispositivo({
        deviceUuid: DEVICE_UUID, bearerToken: proposed4, operacionId: op4
    }), 'GATEWAY_INVALID_CREDENTIALS', 401);
    console.log('✓ re-enrolamiento admin limpia el pendiente; confirm posterior rechazado');

    const [[identity]] = await pool.execute('SELECT @@port AS port, @@datadir AS datadir, DATABASE() AS db');
    assert.strictEqual(Number(identity.port), PORT);
    assert.strictEqual(identity.db, DB_NAME);
    assert.ok(String(identity.datadir).replace(/\\/g, '/').includes('f106mysql'));
    console.log(`Identidad MySQL desechable verificada: puerto=${identity.port} bd=${identity.db}`);
    console.log('ALL_GATEWAY_FASE106_ROTACION_MYSQL_TESTS_PASSED');
}

main()
    .catch((err) => {
        console.error('FALLO FASE 10.6 ROTACIÓN MYSQL:', err && err.stack ? err.stack : err);
        try { log('f106_rotacion_mysql_error.txt', String(err && err.stack ? err.stack : err)); } catch (e) { void e; }
        process.exitCode = 1;
    })
    .finally(async () => {
        try { if (pool) await pool.end(); } catch (e) { void e; }
        try { if (rootConn) await rootConn.end(); } catch (e) { void e; }
        try {
            if (fs.existsSync(DATA_DIR)) {
                await execFileP(MYSQLADMIN, ['-h', '127.0.0.1', '-P', String(PORT), '-u', 'root', 'shutdown'], { timeout: 60000 });
                for (let i = 0; i < 30; i++) {
                    try {
                        const c = await mysql.createConnection({ host: '127.0.0.1', port: PORT, user: 'root', password: '', connectTimeout: 1000 });
                        await c.end();
                    } catch (e) { break; }
                    await new Promise((r) => setTimeout(r, 500));
                }
            }
        } catch (e) { console.log('AVISO en mysqladmin shutdown:', e.message); }
        try { if (mysqldProc && !mysqldProc.killed) mysqldProc.kill(); } catch (e) { void e; }
        if (mysqldProc) {
            await Promise.race([
                new Promise((r) => mysqldProc.once('exit', r)),
                new Promise((r) => setTimeout(r, 15000))
            ]);
        }
        try {
            let removed = false;
            for (let i = 0; i < 6 && !removed; i++) {
                try {
                    fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
                    removed = !fs.existsSync(DATA_DIR);
                } catch (e) { await new Promise((r) => setTimeout(r, 1000)); }
            }
            console.log(`Datadir desechable destruido: existe=${fs.existsSync(DATA_DIR)}`);
            assert.ok(!fs.existsSync(DATA_DIR), 'el datadir desechable debe quedar destruido');
        } catch (e) { console.log('AVISO: no se pudo borrar datadir:', e.message); }
    });
