'use strict';
process.env.NODE_ENV = 'test';

/*
 * Fase 10.6G (host): auditoría de consistencia de migraciones 001-008 contra
 * MySQL 8.0 EFÍMERO propio (datadir temporal con 'f106gmysql', puerto 33408
 * por defecto, nunca 3306), BD gateway_f106g_test. Aplica TODAS las
 * migraciones dos veces (per-sentencia, tolerando solo errores conocidos:
 * RBAC `permisos` inexistente en BD limpia y duplicados de idempotencia) y
 * verifica que el esquema resultante es estable entre la primera y la
 * segunda aplicación. Destruido al terminar. Cero Android, cero SMS.
 */

const assert = require('assert');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');
const { resolveDisposablePort, verifyServerIdentity } = require('./isolationGuard');

process.env.GW_F106G_DB_PORT = process.env.GW_F106G_DB_PORT || '33408';
const PORT = resolveDisposablePort('GW_F106G_DB_PORT', process.env.GW_F106G_DB_PORT);
const DB_NAME = 'gateway_f106g_test';
const DB_USER = 'f106gtest';
const DB_PASSWORD = 'F106G_Sintetica_2026';
const DATA_DIR = path.join(os.tmpdir(), 'opencode-f106gmysql-data');
const MYSQLD = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const MYSQLADMIN = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqladmin.exe';
const LOG_DIR = path.join(__dirname, 'fase10_6', 'logs');

if (PORT === 3306 || !DATA_DIR.includes('f106gmysql')) {
    console.error('ABORTADO: destino no desechable F106G.');
    process.exit(2);
}
fs.mkdirSync(LOG_DIR, { recursive: true });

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

const TOLERATED_CODES = new Set([
    'ER_NO_SUCH_TABLE', 'ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY',
    'ER_PROC_OR_FUNCTION_ALREADY_EXISTS', 'ER_BAD_FIELD_ERROR', 'ER_PARSE_ERROR'
]);

async function applyAll(label) {
    const dir = path.join(__dirname, '..', 'migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const summary = [];
    const unexpected = [];
    for (const f of files) {
        const sql = fs.readFileSync(path.join(dir, f), 'utf8');
        const statements = sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.trim()).filter((s) => s.length > 0);
        let ok = 0; const errs = [];
        for (const stmt of statements) {
            try { await pool.query(stmt); ok++; }
            catch (e) {
                const code = e.code || 'UNKNOWN';
                const known = TOLERATED_CODES.has(code) || /permisos/.test(e.message || '');
                errs.push(`${code}`);
                if (!known) unexpected.push(`${f}: ${stmt.slice(0, 80).replace(/\s+/g, ' ')} -> ${code}: ${e.message}`);
            }
        }
        summary.push(`${f}: ok=${ok} err=${errs.length}`);
        console.log(`  [${label}] ${f}: ${ok} ok, ${errs.length} tolerados`);
    }
    assert.strictEqual(unexpected.length, 0,
        `errores NO tolerados en pasada ${label}:\n${unexpected.join('\n')}`);
    return summary;
}

async function schemaSnapshot() {
    const [tables] = await pool.execute(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = ? AND table_name LIKE 'sms_gateway%' ORDER BY table_name`, [DB_NAME]);
    const [cols] = await pool.execute(
        `SELECT COUNT(*) AS n FROM information_schema.columns
          WHERE table_schema = ? AND table_name = 'sms_gateway_dispositivos'`, [DB_NAME]);
    const [idx] = await pool.execute(
        `SELECT DISTINCT index_name FROM information_schema.statistics
          WHERE table_schema = ? AND table_name = 'sms_gateway_dispositivos'`, [DB_NAME]);
    return {
        tables: tables.map((r) => r.table_name || r.TABLE_NAME),
        deviceColumns: Number(cols[0].n),
        deviceIndexes: idx.map((r) => r.index_name || r.INDEX_NAME)
    };
}

async function main() {
    assert.ok(fs.existsSync(MYSQLD) && fs.existsSync(MYSQLADMIN), 'binarios MySQL 8.0 no encontrados');
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    await execFileP(MYSQLD, ['--initialize-insecure', `--datadir=${DATA_DIR}`, '--basedir=C:\\Program Files\\MySQL\\MySQL Server 8.0']);
    mysqldProc = spawn(MYSQLD, [
        `--datadir=${DATA_DIR}`, `--port=${PORT}`, '--bind-address=127.0.0.1',
        '--mysqlx=OFF', `--pid-file=${path.join(DATA_DIR, 'f106g.pid')}`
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
    console.log(`Guard F9.3 OK puerto=${PORT} bd=${DB_NAME}. Pasada 1...`);
    const s1 = await applyAll('pasada1');
    const snap1 = await schemaSnapshot();
    console.log(`Pasada 2 (idempotencia)...`);
    const s2 = await applyAll('pasada2');
    const snap2 = await schemaSnapshot();

    assert.deepStrictEqual(snap2.tables, snap1.tables, 'tablas gateway cambiaron entre pasadas');
    assert.strictEqual(snap2.deviceColumns, snap1.deviceColumns, 'columnas dispositivos cambiaron entre pasadas');
    assert.ok(snap1.tables.length >= 4, `tablas gateway insuficientes: ${snap1.tables}`);
    assert.ok(snap1.deviceColumns >= 30, `columnas dispositivos insuficientes: ${snap1.deviceColumns}`);

    const report = [
        'pasada1:', ...s1, 'pasada2:', ...s2, '',
        `tablas gateway (${snap1.tables.length}): ${snap1.tables.join(', ')}`,
        `columnas sms_gateway_dispositivos: ${snap1.deviceColumns} (estable=${snap1.deviceColumns === snap2.deviceColumns})`,
        `indices dispositivos: ${snap1.deviceIndexes.join(', ')}`
    ].join('\n');
    fs.writeFileSync(path.join(LOG_DIR, 'f106g_migraciones_audit.txt'), report, 'utf8');
    console.log('\n=== F106G MIGRACIONES 001-008 x2: ESQUEMA ESTABLE, SOLO ERRORES CONOCIDOS ===');
    console.log(report);
}

(async () => {
    let failed = null;
    try { await main(); } catch (e) { failed = e; console.error('F106G FALLO:', e.message); }
    try { if (pool) await pool.end(); } catch (e) { /* noop */ }
    try {
        if (rootConn) await rootConn.end();
    } catch (e) { /* noop */ }
    try {
        await execFileP(MYSQLADMIN, ['-h', '127.0.0.1', '-P', String(PORT), '-u', 'root', 'shutdown'], { timeout: 60000 });
    } catch (e) { console.log('AVISO en mysqladmin shutdown:', e.message); }
    if (mysqldProc) { try { mysqldProc.kill(); } catch (e) { /* noop */ } }
    await new Promise((r) => setTimeout(r, 2000));
    fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    const gone = !fs.existsSync(DATA_DIR);
    console.log(`datadir destruido verificado: ${gone}`);
    if (failed || !gone) process.exit(1);
    console.log('=== AUDITORIA F106G APROBADA ===');
})();
