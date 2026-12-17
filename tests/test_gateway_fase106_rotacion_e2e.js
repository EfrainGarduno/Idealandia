'use strict';
process.env.NODE_ENV = 'test';

/*
 * Fase 10.6B (host): rotación en dos fases Android instrumentado <-> backend
 * real aislado, con pérdida simulada de la primera respuesta de confirm
 * (el backend promueve; el cliente no se entera y debe recuperarse por
 * re-confirmación idempotente promoviendo localmente una sola vez).
 *
 * - MySQL 8.0 EFÍMERO propio: datadir temporal con 'f106mysql', puerto
 *   desechable (defecto 33407, nunca 3306), BD gateway_f106e2e_test.
 *   Identidad verificada con guard F9.3 antes de mutar. Destruido al
 *   terminar (shutdown + datadir borrado, verificado).
 * - Backend REAL (smsGatewayRoutes + smsGatewayService) tras HTTPS loopback
 *   con PKI de pruebas 1NAF existente (validación completa).
 * - Emulador: exactamente UN dispositivo QEMU API 37 o aborta sin tocar nada.
 * - Cero SMS: la suite instrumentada no usa transporte SMS.
 */

const assert = require('assert');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const express = require('express');
const mysql = require('mysql2/promise');
const { createSmsGatewayService } = require('../smsGatewayService');
const { registerSmsGatewayRoutes } = require('../smsGatewayRoutes');
const { resolveDisposablePort, verifyServerIdentity } = require('./isolationGuard');

process.env.GW_F106E2E_DB_PORT = process.env.GW_F106E2E_DB_PORT || '33407';
const PORT = resolveDisposablePort('GW_F106E2E_DB_PORT', process.env.GW_F106E2E_DB_PORT);
const DB_NAME = 'gateway_f106e2e_test';
const DB_USER = 'f106e2e';
const DB_PASSWORD = 'F106E2E_Sintetica_2026';
const DATA_DIR = path.join(os.tmpdir(), 'opencode-f106mysql-e2e-data');
const MYSQLD = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const MYSQLADMIN = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqladmin.exe';
const ADB = path.join(process.env.LOCALAPPDATA || 'C:\\Users\\ASUS\\AppData\\Local', 'Android', 'Sdk', 'platform-tools', 'adb.exe');
const TLS_DIR = path.join(process.env.LOCALAPPDATA || 'C:\\Users\\ASUS\\AppData\\Local', 'Idealandia', 'gateway-1naf-tls');
const PKG = 'mx.com.idealandia.app.gwoutboxtest';
const LOG_DIR = path.join(__dirname, 'fase10_6', 'logs');
const DEVICE = { uuid: 'F106E2E-device-uuid-00000001', secret: 'gw1_f106e2esecretvalue00000000000000000000' };

if (PORT === 3306 || !DATA_DIR.includes('f106mysql')) {
    console.error('ABORTADO: destino no desechable F106E2E.');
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
let server = null;
let goodPort = 0;
let serial = null;
let reverseCreated = null;
const httpLog = [];

function execFileP(file, args, opts = {}) {
    return new Promise((resolve, reject) => {
        execFile(file, args, Object.assign({ timeout: 1800000, maxBuffer: 64 * 1024 * 1024 }, opts),
            (err, stdout, stderr) => {
                const out = `${stdout || ''}${stderr || ''}`;
                if (err) { err.stdout = out; reject(err); } else resolve(out);
            });
    });
}

async function adb(args, timeoutMs = 1200000) {
    return execFileP(ADB, ['-s', serial].concat(args), { timeout: timeoutMs });
}

async function discoverEmulator() {
    const out = await execFileP(ADB, ['devices', '-l']);
    const lines = out.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('List of devices'));
    const entries = lines.map((l) => {
        const parts = l.split(/\s+/);
        return { serial: parts[0], state: parts[1] };
    }).filter((e) => e.state === 'device');
    assert.strictEqual(entries.length, 1, `se esperaba exactamente 1 dispositivo 'device', hay ${entries.length}: ${JSON.stringify(entries)}`);
    assert.ok(/^emulator-\d+$/.test(entries[0].serial), `el dispositivo no es un emulador: ${entries[0].serial}`);
    serial = entries[0].serial;
    const sdk = (await adb(['shell', 'getprop', 'ro.build.version.sdk'])).trim();
    const qemu = (await adb(['shell', 'getprop', 'ro.kernel.qemu'])).trim();
    const avd = (await adb(['shell', 'getprop', 'ro.boot.qemu.avd_name'])).trim();
    assert.strictEqual(sdk, '37', `SDK del emulador debe ser 37, es ${sdk}`);
    assert.strictEqual(qemu, '1', 'ro.kernel.qemu debe ser 1 (emulador)');
    console.log(`Emulador identificado: ${serial} avd=${avd} sdk=${sdk} qemu=${qemu} (unico dispositivo).`);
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
    for (const f of files) {
        const sql = fs.readFileSync(path.join(dir, f), 'utf8');
        const statements = sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.trim()).filter((s) => s.length > 0);
        let ok = 0; const errs = [];
        for (const stmt of statements) {
            try { await pool.query(stmt); ok++; }
            catch (e) { errs.push(`${stmt.slice(0, 60).replace(/\s+/g, ' ')}... -> ${e.code || e.message}`); }
        }
        console.log(`  migracion ${f}: ${ok} sentencias ok, ${errs.length} errores tolerados`);
    }
    const [cols] = await pool.execute(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = ? AND table_name = 'sms_gateway_dispositivos'
            AND column_name IN ('secret_hash_pendiente','rotacion_operacion_id','rotacion_version_confirmada')
          ORDER BY column_name`, [DB_NAME]);
    assert.strictEqual(cols.length, 3, `migracion 008 no aplicada: ${JSON.stringify(cols)}`);
}

async function buildAndInstall() {
    const androidDir = path.join(__dirname, '..', 'android');
    const javaHome = 'C:\\Users\\ASUS\\.jdks\\jbr-21.0.11';
    assert.ok(fs.existsSync(path.join(javaHome, 'bin', 'java.exe')), 'JDK 21 no encontrado');
    console.log('Compilando variante gwoutboxtest (debug + androidTest) con JDK 21...');
    const gradleOut = await execFileP('cmd.exe', ['/c', 'gradlew.bat', '--no-daemon', '--console=plain',
        ':gwoutboxtest:assembleDebug', ':gwoutboxtest:assembleDebugAndroidTest'],
        { cwd: androidDir, env: Object.assign({}, process.env, { JAVA_HOME: javaHome }), timeout: 1800000 });
    log('f106_rotacion_gradle_build.txt', gradleOut.slice(-20000));
    const apk = path.join(androidDir, 'gwoutboxtest', 'build', 'outputs', 'apk', 'debug', 'gwoutboxtest-debug.apk');
    const testApk = path.join(androidDir, 'gwoutboxtest', 'build', 'outputs', 'apk', 'androidTest', 'debug', 'gwoutboxtest-debug-androidTest.apk');
    assert.ok(fs.existsSync(apk) && fs.existsSync(testApk), 'faltan APKs de la variante');
    await adb(['install', '-r', apk], 300000);
    await adb(['install', '-r', testApk], 300000);
    console.log('Variante gwoutboxtest instalada en el emulador.');
}

async function runInstrumentedRotation() {
    const args = ['shell', 'am', 'instrument', '-w', '-e', 'class',
        'mx.com.idealandia.app.gateway.GatewayFase106RotationE2ETest',
        '-e', 'gwF106GoodPort', String(goodPort),
        '-e', 'gwF106DeviceUuid', DEVICE.uuid,
        '-e', 'gwF106InitialSecret', DEVICE.secret,
        `${PKG}.test/androidx.test.runner.AndroidJUnitRunner`];
    console.log('Ejecutando GatewayFase106RotationE2ETest...');
    let out;
    try {
        out = await adb(args, 1200000);
    } catch (e) {
        log('f106_rotacion_instrument.txt', `${e.stdout || ''}\nERROR: ${e.message}`);
        throw new Error(`instrumentacion de rotacion fallo al ejecutarse: ${e.message}`);
    }
    log('f106_rotacion_instrument.txt', out);
    assert.ok(!/FAILURES|FAILURE/.test(out), `la instrumentacion reporto FAILURES:\n${out}`);
    const m = out.match(/OK \((\d+) tests?\)/);
    assert.ok(m, `la instrumentacion no reporto OK (n tests):\n${out}`);
    console.log(`GatewayFase106RotationE2ETest: OK (${m[1]} tests).`);
}

async function verifyBackend(deviceId) {
    const [[row]] = await pool.execute('SELECT * FROM sms_gateway_dispositivos WHERE id = ?', [deviceId]);
    const summary = {
        secret_version: Number(row.secret_version),
        secret_prefix: row.secret_prefix,
        secret_hash_pendiente: row.secret_hash_pendiente,
        secret_version_pendiente: row.secret_version_pendiente,
        rotacion_version_confirmada: row.rotacion_version_confirmada ? Number(row.rotacion_version_confirmada) : null,
        rotacion_confirmada_at: row.rotacion_confirmada_at,
        estado: row.estado
    };
    console.log('Dispositivo backend tras rotación:', JSON.stringify(summary));
    log('f106_rotacion_backend_dispositivo.json', JSON.stringify(summary, null, 2));
    assert.strictEqual(Number(row.secret_version), 2, 'la versión activa debe ser 2 (promovida una sola vez)');
    assert.strictEqual(row.secret_hash_pendiente, null);
    assert.strictEqual(row.secret_version_pendiente, null);
    assert.strictEqual(Number(row.rotacion_version_confirmada), 2);
    assert.ok(row.rotacion_confirmada_at);

    const audit = async (tipo) => {
        const [[r]] = await pool.execute(
            'SELECT COUNT(*) AS n FROM sms_gateway_auditoria WHERE dispositivo_id = ? AND evento_tipo = ?',
            [deviceId, tipo]);
        return Number(r.n);
    };
    assert.strictEqual(await audit('SECRETO_ROTACION_PREPARADA'), 1, 'prepare auditado exactamente una vez');
    assert.strictEqual(await audit('SECRETO_ROTADO'), 1, 'promoción auditada exactamente una vez pese a la pérdida de respuesta');
    console.log('Auditorías OK: PREPARADA=1, ROTADO=1.');

    const prepareReqs = httpLog.filter((x) => x.path === '/api/gateway/sms/rotate-secret/prepare');
    const confirmReqs = httpLog.filter((x) => x.path === '/api/gateway/sms/rotate-secret/confirm');
    console.log(`HTTP rotación: prepare=${prepareReqs.length} confirm=${confirmReqs.length}`);
    log('f106_rotacion_http_log.json', JSON.stringify(httpLog, null, 2));
    assert.strictEqual(prepareReqs.length, 1);
    assert.strictEqual(confirmReqs.length, 2, 'confirm inicial (respuesta perdida) + re-confirm idempotente');
    for (const r of [...prepareReqs, ...confirmReqs]) {
        assert.strictEqual(r.status, 200, `request de rotación ${r.path} status=${r.status}`);
    }
    const forbidden = httpLog.filter((x) => /\/(pull|ack|resultado)$/.test(x.path)
        || (x.path.includes('heartbeat') && x.status !== 401)
        || x.path.includes('/enroll') || x.path.includes('harness-token'));
    assert.strictEqual(forbidden.length, 0, `rutas prohibidas: ${JSON.stringify(forbidden)}`);
}

async function main() {
    assert.ok(fs.existsSync(MYSQLD) && fs.existsSync(MYSQLADMIN), 'binarios MySQL 8.0 no encontrados');
    assert.ok(fs.existsSync(path.join(TLS_DIR, 'server.key')) && fs.existsSync(path.join(TLS_DIR, 'server.crt'))
        && fs.existsSync(path.join(TLS_DIR, 'ca.crt')), 'falta PKI 1NAF existente');
    await discoverEmulator();

    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    console.log(`Inicializando mysqld desechable (puerto ${PORT})...`);
    await execFileP(MYSQLD, ['--initialize-insecure', `--datadir=${DATA_DIR}`, '--basedir=C:\\Program Files\\MySQL\\MySQL Server 8.0']);
    mysqldProc = spawn(MYSQLD, [
        `--datadir=${DATA_DIR}`, `--port=${PORT}`, '--bind-address=127.0.0.1',
        '--mysqlx=OFF', `--pid-file=${path.join(DATA_DIR, 'f106e2e.pid')}`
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

    const [insDev] = await pool.execute(
        `INSERT INTO sms_gateway_dispositivos
         (device_uuid, nombre, estado, secret_hash, secret_prefix, secret_version, sim_identity_mode, sim_card_id,
          sim_is_embedded, sim_validada, requires_revalidation, sim_identity_epoch, auth_generation, send_sms_concedido)
         VALUES (?, ?, 'ACTIVO', SHA2(?, 256), ?, 1, 'CARD_ID', 9101, 0, 1, 0, 7, 1, 1)`,
        [DEVICE.uuid, 'Sintetico F106E2E', DEVICE.secret, DEVICE.secret.slice(0, 12)]);
    const deviceId = insDev.insertId;

    const svc = createSmsGatewayService({ pool });
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        const entry = { method: req.method, path: req.path, status: null };
        httpLog.push(entry);
        res.on('finish', () => { entry.status = res.statusCode; });
        next();
    });
    registerSmsGatewayRoutes(app, {
        smsGatewayService: svc,
        requireFunctionality: () => (req, res, next) => next(),
        requirePermission: () => (req, res, next) => next()
    });
    server = https.createServer({
        key: fs.readFileSync(path.join(TLS_DIR, 'server.key')),
        cert: fs.readFileSync(path.join(TLS_DIR, 'server.crt'))
    }, app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    goodPort = server.address().port;
    assert.ok(goodPort > 0 && goodPort !== 3306);
    console.log(`Backend HTTPS local (CA de pruebas 1NAF): 127.0.0.1:${goodPort}`);

    await buildAndInstall();

    const reverseList = (await adb(['reverse', '--list'])).trim();
    assert.ok(!reverseList.split(/\r?\n/).some((l) => l.trim().startsWith(`tcp:${goodPort} `) || l.trim().startsWith(`tcp:${goodPort}\t`)),
        'ya existe reverse para el puerto; detenerse');
    await adb(['reverse', `tcp:${goodPort}`, `tcp:${goodPort}`]);
    reverseCreated = goodPort;
    console.log(`adb reverse tcp:${goodPort} creado en ${serial}.`);

    await runInstrumentedRotation();
    await verifyBackend(deviceId);
    console.log('ALL_GATEWAY_FASE106_ROTACION_E2E_TESTS_PASSED');
}

main()
    .catch((err) => {
        console.error('FALLO FASE 10.6 ROTACIÓN E2E:', err && err.stack ? err.stack : err);
        try { log('f106_rotacion_e2e_error.txt', String(err && err.stack ? err.stack : err)); } catch (e) { void e; }
        process.exitCode = 1;
    })
    .finally(async () => {
        try { if (reverseCreated && serial) await adb(['reverse', '--remove', `tcp:${reverseCreated}`], 60000); }
        catch (e) { console.log('AVISO: no se pudo retirar adb reverse:', e.message); }
        try { if (server) await new Promise((r) => server.close(r)); } catch (e) { void e; }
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
