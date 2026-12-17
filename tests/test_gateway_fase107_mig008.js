'use strict';
process.env.NODE_ENV = 'test';

/*
 * Fase 10.7 Etapa 4.1 (host): harness DESECHABLE de la migración 008.
 * MySQL 8.0 efímero propio: datadir temporal NUEVO con marcador
 * 'f107mig008mysql', puerto 33409 por defecto (nunca 3306), BD
 * gateway_f107_mig008_test. Guard F9.3 (tests/isolationGuard.js) +
 * verificaciones @@port / DATABASE() / @@datadir ANTES de mutar.
 * Escenarios A-G del encargo de Etapa 4 sobre datos 100% sintéticos.
 * La tabla base es mínima (equivalente a 002 solo en las columnas previas
 * que 008 necesita: la tabla y secret_version) + tabla de auditoría mínima
 * para el escenario G. Al terminar: servidor detenido y datadir destruido.
 */

const assert = require('assert');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');
const { resolveDisposablePort, verifyServerIdentity } = require('./isolationGuard');

process.env.GW_F107_MIG008_DB_PORT = process.env.GW_F107_MIG008_DB_PORT || '33409';
const PORT = resolveDisposablePort('GW_F107_MIG008_DB_PORT', process.env.GW_F107_MIG008_DB_PORT);
const DB_NAME = 'gateway_f107_mig008_test';
const DB_USER = 'f107mig008';
const DB_PASSWORD = 'F107_Mig008_Sintetica_2026';
const DATA_DIR = path.join(os.tmpdir(), 'opencode-f107mig008mysql-data');
const MYSQLD = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const MYSQLADMIN = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqladmin.exe';
const LOG_DIR = path.join(__dirname, 'fase10_7', 'logs');
const BACKUP_FILE = path.join(LOG_DIR, 'f107_mig008_backup_sintetico.json');

const COLS_008 = [
    'secret_hash_pendiente', 'secret_prefix_pendiente', 'secret_version_pendiente',
    'secret_pendiente_expira_at', 'rotacion_operacion_id',
    'rotacion_version_confirmada', 'rotacion_confirmada_at'
];

// Guardas fail-closed adicionales (además de resolveDisposablePort).
if (PORT === 3306 || DB_NAME === 'idealandia_dev' || !DATA_DIR.includes('f107mig008mysql')) {
    console.error('ABORTADO: destino no desechable F107 mig008.');
    process.exit(2);
}
fs.mkdirSync(LOG_DIR, { recursive: true });

let mysqldProc = null;
let rootConn = null;
let pool = null;
const evidence = [];

function log(line) { evidence.push(line); console.log(line); }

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

// Mismo splitter que smsGatewayService.getMigrationStatements.
function migrationStatements(file) {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', file), 'utf8');
    return sql.split(/;\s*\r?\n/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
}

async function apply008OnSingleConnection(statements) {
    const conn = await pool.getConnection();
    try {
        for (const stmt of statements) { await conn.query(stmt); }
    } finally { conn.release(); }
}

async function cols008Present() {
    const [rows] = await pool.execute(
        `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, ORDINAL_POSITION
           FROM information_schema.columns
          WHERE table_schema = ? AND table_name = 'sms_gateway_dispositivos'
            AND column_name IN (${COLS_008.map(() => '?').join(',')})
          ORDER BY ORDINAL_POSITION`, [DB_NAME, ...COLS_008]);
    return rows;
}

async function dropCols008(cols) {
    for (const c of cols) {
        await pool.query(`ALTER TABLE sms_gateway_dispositivos DROP COLUMN ${c}`);
    }
}

async function snapshotNon008() {
    const [rows] = await pool.execute(
        `SELECT id, device_uuid, estado, secret_version FROM sms_gateway_dispositivos ORDER BY id`);
    const [aud] = await pool.execute(`SELECT COUNT(*) AS n FROM sms_gateway_auditoria`);
    return { dispositivos: rows, auditoria: Number(aud[0].n) };
}

async function main() {
    assert.ok(fs.existsSync(MYSQLD) && fs.existsSync(MYSQLADMIN), 'binarios MySQL 8.0 no encontrados');
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    await execFileP(MYSQLD, ['--initialize-insecure', `--datadir=${DATA_DIR}`, '--basedir=C:\\Program Files\\MySQL\\MySQL Server 8.0']);
    mysqldProc = spawn(MYSQLD, [
        `--datadir=${DATA_DIR}`, `--port=${PORT}`, '--bind-address=127.0.0.1',
        '--mysqlx=OFF', `--pid-file=${path.join(DATA_DIR, 'f107mig008.pid')}`
    ], { stdio: 'ignore' });
    await waitForMysql();
    const [ver] = await rootConn.query('SELECT VERSION() AS v');
    log(`MySQL desechable ${ver[0].v} puerto=${PORT} datadir=${DATA_DIR}`);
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
    const [dd] = await pool.execute('SELECT @@datadir AS d');
    assert.ok(String(dd[0].d).includes('f107mig008mysql'), `@@datadir inesperado: ${dd[0].d}`);
    log(`Guard F9.3 + @@datadir OK (datadir=${dd[0].d})`);

    // Base mínima pre-008 (columnas que 008 necesita) + auditoría mínima.
    await pool.query(`CREATE TABLE sms_gateway_dispositivos (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        device_uuid CHAR(36) NOT NULL,
        estado VARCHAR(32) NOT NULL DEFAULT 'ACTIVO',
        secret_hash CHAR(64) NULL,
        secret_prefix VARCHAR(16) NULL,
        secret_version INT UNSIGNED NOT NULL DEFAULT 1,
        PRIMARY KEY (id), UNIQUE KEY uq_dev_uuid (device_uuid)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await pool.query(`CREATE TABLE sms_gateway_auditoria (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        dispositivo_id INT UNSIGNED NULL,
        evento_tipo VARCHAR(64) NOT NULL DEFAULT '',
        detalle JSON NULL,
        PRIMARY KEY (id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    const stmts008 = migrationStatements('008_sms_gateway_rotacion_secretos.sql');
    log(`008: ${stmts008.length} sentencias (esperado 35)`);

    // --- A: estado previo ---
    assert.strictEqual((await cols008Present()).length, 0, 'A: columnas 008 presentes antes de aplicar');
    log('A previo-a-008: 0 columnas 008 OK');

    // --- B: aplicación + idempotencia + propiedades ---
    await apply008OnSingleConnection(stmts008);
    let cols = await cols008Present();
    assert.strictEqual(cols.length, 7, `B: se esperaban 7 columnas, hay ${cols.length}`);
    const byName = Object.fromEntries(cols.map((r) => [r.COLUMN_NAME, r]));
    assert.strictEqual(byName.secret_hash_pendiente.COLUMN_TYPE, 'char(64)');
    assert.strictEqual(byName.secret_prefix_pendiente.COLUMN_TYPE, 'varchar(16)');
    assert.strictEqual(byName.secret_version_pendiente.COLUMN_TYPE, 'int unsigned');
    assert.strictEqual(byName.secret_pendiente_expira_at.COLUMN_TYPE, 'datetime');
    assert.strictEqual(byName.rotacion_operacion_id.COLUMN_TYPE, 'char(36)');
    assert.strictEqual(byName.rotacion_version_confirmada.COLUMN_TYPE, 'int unsigned');
    assert.strictEqual(byName.rotacion_confirmada_at.COLUMN_TYPE, 'datetime');
    for (const c of COLS_008) assert.strictEqual(byName[c].IS_NULLABLE, 'YES', `B: ${c} debe ser NULL`);
    await apply008OnSingleConnection(stmts008); // idempotencia
    cols = await cols008Present();
    assert.strictEqual(cols.length, 7, 'B: segunda aplicacion cambio el inventario');
    log('B aplicacion-008 x2: 7 columnas, tipos/nulabilidad verificados, idempotente OK');

    // Filas sintéticas: C pendiente vigente, D confirmada, E expirada.
    const HASH_SINT = 'a'.repeat(64);
    const ins = async (uuid, nombre) => {
        const [r] = await pool.execute(
            `INSERT INTO sms_gateway_dispositivos (device_uuid, estado, secret_hash, secret_prefix, secret_version)
             VALUES (?, 'ACTIVO', ?, 'gw1_sintetico0', 1)`, [uuid, HASH_SINT]);
        return r.insertId;
    };
    const idC = await ins('11111111-1111-4111-8111-111111111111');
    const idD = await ins('22222222-2222-4222-8222-222222222222');
    const idD2 = await ins('44444444-4444-4444-8444-444444444444');
    const idE = await ins('33333333-3333-4333-8333-333333333333');
    const opC = 'c1111111-1111-4111-8111-111111111111';
    const opD = 'd2222222-2222-4222-8222-222222222222';
    const opE = 'e3333333-3333-4333-8333-333333333333';
    await pool.execute(`UPDATE sms_gateway_dispositivos SET
        secret_hash_pendiente = ?, secret_prefix_pendiente = 'gw1_propuesto',
        secret_version_pendiente = 2,
        secret_pendiente_expira_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 10 MINUTE),
        rotacion_operacion_id = ? WHERE id = ?`, [HASH_SINT, opC, idC]);
    await pool.execute(`UPDATE sms_gateway_dispositivos SET
        secret_version = 2,
        rotacion_operacion_id = ?, rotacion_version_confirmada = 2,
        rotacion_confirmada_at = UTC_TIMESTAMP() WHERE id = ?`, [opD, idD]);
    await pool.execute(`UPDATE sms_gateway_dispositivos SET
        secret_version = 2,
        rotacion_operacion_id = ?, rotacion_version_confirmada = 2,
        rotacion_confirmada_at = UTC_TIMESTAMP() WHERE id = ?`, [opD, idD2]);
    await pool.execute(`UPDATE sms_gateway_dispositivos SET
        secret_hash_pendiente = ?, secret_prefix_pendiente = 'gw1_expirad',
        secret_version_pendiente = 2,
        secret_pendiente_expira_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE),
        rotacion_operacion_id = ? WHERE id = ?`, [HASH_SINT, opE, idE]);
    await pool.execute(`INSERT INTO sms_gateway_auditoria (dispositivo_id, evento_tipo, detalle)
        VALUES (?, 'SECRETO_ROTACION_PREPARADA', '{"operacion_id":"sintetica-c"}'),
               (?, 'SECRETO_ROTADO', '{"operacion_id":"sintetica-d"}')`, [idC, idD]);
    const snapPre = await snapshotNon008();
    log('C/D/E filas sinteticas creadas (pendiente vigente, confirmada x2, expirada)');

    // --- C/D/E: preservación lógica + reversión + restauración ---
    await pool.query(`CREATE TABLE gw008_archivo_rotacion (
        dispositivo_id INT UNSIGNED NOT NULL PRIMARY KEY,
        secret_hash_pendiente CHAR(64) NULL, secret_prefix_pendiente VARCHAR(16) NULL,
        secret_version_pendiente INT UNSIGNED NULL, secret_pendiente_expira_at DATETIME NULL,
        rotacion_operacion_id CHAR(36) NULL, rotacion_version_confirmada INT UNSIGNED NULL,
        rotacion_confirmada_at DATETIME NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    // Respaldo de TODOS salvo idD2 (a propósito: demuestra pérdida sin respaldo).
    await pool.execute(`INSERT INTO gw008_archivo_rotacion
        SELECT id, secret_hash_pendiente, secret_prefix_pendiente, secret_version_pendiente,
               secret_pendiente_expira_at, rotacion_operacion_id, rotacion_version_confirmada,
               rotacion_confirmada_at FROM sms_gateway_dispositivos WHERE id <> ?`, [idD2]);
    const [bkRows] = await pool.execute(
        `SELECT * FROM gw008_archivo_rotacion ORDER BY dispositivo_id`);
    const backupJson = JSON.stringify(bkRows, null, 2);
    fs.writeFileSync(BACKUP_FILE, backupJson, 'utf8');
    const backupHash = crypto.createHash('sha256').update(backupJson).digest('hex').toUpperCase();
    log(`C respaldo prevío: ${bkRows.length} filas archivadas, SHA256=${backupHash}`);

    // E: el expirado persiste antes de revertir.
    const [eRow] = await pool.execute(
        `SELECT secret_pendiente_expira_at < UTC_TIMESTAMP() AS expirado FROM sms_gateway_dispositivos WHERE id = ?`, [idE]);
    assert.strictEqual(Number(eRow[0].expirado), 1, 'E: pendiente no figura expirado');
    log('E pendiente expirado: persiste en la fila (sin borrado proactivo) OK');

    await dropCols008(COLS_008);
    assert.strictEqual((await cols008Present()).length, 0, 'DROP: aun quedan columnas 008');
    log('Reversion de prueba: 7 columnas eliminadas en entorno desechable');

    // Restaurar esquema (008) y datos SOLO desde el archivo (idD2 queda NULL: pérdida documentada).
    await apply008OnSingleConnection(stmts008);
    const [arch] = await pool.execute(`SELECT * FROM gw008_archivo_rotacion`);
    for (const r of arch) {
        await pool.execute(`UPDATE sms_gateway_dispositivos SET
            secret_hash_pendiente = ?, secret_prefix_pendiente = ?, secret_version_pendiente = ?,
            secret_pendiente_expira_at = ?, rotacion_operacion_id = ?,
            rotacion_version_confirmada = ?, rotacion_confirmada_at = ?
            WHERE id = ?`,
            [r.secret_hash_pendiente, r.secret_prefix_pendiente, r.secret_version_pendiente,
             r.secret_pendiente_expira_at, r.rotacion_operacion_id,
             r.rotacion_version_confirmada, r.rotacion_confirmada_at, r.dispositivo_id]);
    }
    const [cRow] = await pool.execute(`SELECT rotacion_operacion_id, secret_version_pendiente FROM sms_gateway_dispositivos WHERE id = ?`, [idC]);
    assert.strictEqual(cRow[0].rotacion_operacion_id, opC, 'C: operacion no restaurada');
    const [dRow] = await pool.execute(`SELECT rotacion_operacion_id, rotacion_version_confirmada FROM sms_gateway_dispositivos WHERE id = ?`, [idD]);
    assert.strictEqual(dRow[0].rotacion_operacion_id, opD, 'D: confirmada no restaurada');
    const [d2Row] = await pool.execute(`SELECT rotacion_operacion_id FROM sms_gateway_dispositivos WHERE id = ?`, [idD2]);
    assert.strictEqual(d2Row[0].rotacion_operacion_id, null, 'D2: sin respaldo debio perderse');
    log('C/D restauracion desde archivo OK; D2 (sin respaldo previo) perdio sus datos: CONFIRMADO');

    // --- F: fallo parcial (aplicación interrumpida y reparación hacia adelante) ---
    await dropCols008(COLS_008);
    await apply008OnSingleConnection(stmts008.slice(0, 15)); // 3 primeros bloques
    cols = await cols008Present();
    const names = cols.map((r) => r.COLUMN_NAME).sort();
    assert.deepStrictEqual(names, COLS_008.slice(0, 3).sort(), `F: parcial inesperado ${names}`);
    log(`F parcial detectado: ${cols.length}/7 columnas (${names.join(', ')})`);
    await apply008OnSingleConnection(stmts008); // reparación hacia adelante
    assert.strictEqual((await cols008Present()).length, 7, 'F: la reparacion no convergio');
    log('F reparacion hacia adelante re-ejecutando 008: converge a 7/7 OK');

    // --- G: integridad ---
    const snapPost = await snapshotNon008();
    assert.deepStrictEqual(
        snapPost.dispositivos.map((r) => [r.device_uuid, r.estado, Number(r.secret_version)]),
        snapPre.dispositivos.map((r) => [r.device_uuid, r.estado, Number(r.secret_version)]),
        'G: columnas previas a 008 cambiaron');
    assert.strictEqual(snapPost.auditoria, snapPre.auditoria, 'G: auditoria cambio');
    log(`G integridad: dispositivos=${snapPost.dispositivos.length} auditoria=${snapPost.auditoria} filas, columnas ajenas intactas OK`);

    fs.writeFileSync(path.join(LOG_DIR, 'f107_mig008_harness.txt'),
        ['F107 mig008 harness — escenarios A-G', ...evidence, `backup_sha256=${backupHash}`,
         'RESULTADO: TODOS LOS ESCENARIOS PASS'].join('\n') + '\n', 'utf8');
    console.log('\n=== F107 MIG008 HARNESS: ESCENARIOS A-G PASS ===');
}

(async () => {
    let failed = null;
    try { await main(); } catch (e) { failed = e; console.error('F107 MIG008 FALLO:', e.message); }
    try { if (pool) await pool.end(); } catch (e) { /* noop */ }
    try { if (rootConn) await rootConn.end(); } catch (e) { /* noop */ }
    try {
        await execFileP(MYSQLADMIN, ['-h', '127.0.0.1', '-P', String(PORT), '-u', 'root', 'shutdown'], { timeout: 60000 });
    } catch (e) { console.log('AVISO en mysqladmin shutdown:', e.message); }
    if (mysqldProc) { try { mysqldProc.kill(); } catch (e) { /* noop */ } }
    await new Promise((r) => setTimeout(r, 2000));
    fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    const gone = !fs.existsSync(DATA_DIR);
    console.log(`datadir destruido verificado: ${gone}`);
    if (failed || !gone) process.exit(1);
    console.log('=== F107 MIG008 HARNESS APROBADO ===');
})();
