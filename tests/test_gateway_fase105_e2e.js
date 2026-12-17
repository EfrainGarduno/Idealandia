'use strict';
process.env.NODE_ENV = 'test';

/*
 * Fase 10.5 (host): E2E Android instrumentado <-> backend real aislado.
 *
 * - MySQL 8.0 EFIMERO propio: datadir temporal, 127.0.0.1:33405 (explicito,
 *   nunca 3306), BD gateway_f105_test, usuario f105test. Identidad verificada
 *   por SQL (@@port + DATABASE() + @@datadir con 'f105mysql') ANTES de mutar,
 *   con el guard F9.3. Migraciones 001-007 aplicadas; el esquema se verifica
 *   fail-closed despues. Destruido al terminar (shutdown + datadir borrado).
 * - Backend REAL (smsGatewayRoutes + smsGatewayService) tras HTTPS loopback
 *   con la PKI de pruebas 1NAF existente (CA ya anclada SOLO en src/debug de
 *   la variante gwoutboxtest; validacion TLS completa, sin excepciones).
 * - Emulador: se exige exactamente UN dispositivo y que sea emulador QEMU
 *   API 37 (emulator-*, ro.kernel.qemu=1, sdk=37). Si aparece un fisico o un
 *   no identificado, aborta sin tocar nada.
 * - Instrumentacion real en la variante gwoutboxtest: clases A, C, E, B1,
 *   force-stop del proceso (sin borrar datos), clase B2 (proceso nuevo).
 * - Log completo en tests/fase10_5/logs/. Nunca imprime secretos.
 * - Sin Pull/ACK/heartbeat/enroll/rotate desde Android; SMS: cero (el
 *   transporte del motor en Android esta prohibido con AssertionError).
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

process.env.GW_F105_DB_PORT = process.env.GW_F105_DB_PORT || '33405';
const PORT = resolveDisposablePort('GW_F105_DB_PORT', process.env.GW_F105_DB_PORT);
const DB_NAME = 'gateway_f105_test';
const DB_USER = 'f105test';
const DB_PASSWORD = 'F105_Sintetica_2026';
const DATA_DIR = path.join(os.tmpdir(), 'opencode-f105mysql-data');
const MYSQLD = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const MYSQLADMIN = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqladmin.exe';
const ADB = path.join(process.env.LOCALAPPDATA || 'C:\\Users\\ASUS\\AppData\\Local', 'Android', 'Sdk', 'platform-tools', 'adb.exe');
const TLS_DIR = path.join(process.env.LOCALAPPDATA || 'C:\\Users\\ASUS\\AppData\\Local', 'Idealandia', 'gateway-1naf-tls');
const PKG = 'mx.com.idealandia.app.gwoutboxtest';
const LOG_DIR = path.join(__dirname, 'fase10_5', 'logs');
const DEVICE = { uuid: 'F105-device-uuid-000000000001', secret: 'f105-secret-sintetico-fase105' };
const UUID_B = 'F105-B-00000000-0001';
const LEASE_B = 'lease-F105-B-0001';

if (PORT === 3306 || !DATA_DIR.includes('f105mysql')) {
    console.error('ABORTADO: destino no desechable F105.');
    process.exit(2);
}

fs.mkdirSync(LOG_DIR, { recursive: true });
function log(name, text) {
    fs.writeFileSync(path.join(LOG_DIR, name), String(text), 'utf8');
    console.log(`[log] tests/fase10_5/logs/${name} (${String(text).length} bytes)`);
}

let mysqldProc = null;
let rootConn = null;
let pool = null;
let server = null;
let goodPort = 0;
let goodCa = null;
let serial = null;
let reverseCreated = null;
let phase = 'setup';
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
    const out = await execFileP(ADB, ['-s', serial].concat(args), { timeout: timeoutMs });
    return out;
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
    log('f105_migraciones.txt', summary.join('\n'));

    // Verificacion fail-closed del esquema resultante.
    const [tables] = await pool.execute(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = ? AND table_name IN
            ('sms_gateway_cola','sms_gateway_dispositivos','sms_gateway_dispatch_authorizations','sms_gateway_auditoria')
          ORDER BY table_name`, [DB_NAME]);
    assert.strictEqual(tables.length, 4, `tablas gateway incompletas: ${JSON.stringify(tables)}`);
    const [cols] = await pool.execute(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = ? AND table_name = 'sms_gateway_cola'
            AND column_name IN ('entrega_fallida_at','entrega_fallida_error_codigo','carrier_result_code')
          ORDER BY column_name`, [DB_NAME]);
    assert.strictEqual(cols.length, 3, `migracion 007 no aplicada: columnas ${JSON.stringify(cols)}`);
    console.log('Esquema verificado: tablas gateway completas + columnas migracion 007 presentes.');
}

function httpsPost(p, body, creds = DEVICE) {
    const data = JSON.stringify(body || {});
    return new Promise((resolve, reject) => {
        const req = https.request({
            hostname: '127.0.0.1', port: goodPort, path: p, method: 'POST',
            ca: goodCa, rejectUnauthorized: true,
            headers: {
                'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data),
                'X-Gateway-Device-Id': creds.uuid, Authorization: `Bearer ${creds.secret}`
            }
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { json = { raw: true }; }
                resolve({ status: res.statusCode, json });
            });
        });
        req.on('error', reject);
        req.end(data);
    });
}

async function prepareBackendMessage() {
    const [[identity]] = await pool.execute('SELECT @@port AS port, @@datadir AS datadir, DATABASE() AS db, VERSION() AS v');
    assert.strictEqual(Number(identity.port), PORT);
    assert.strictEqual(identity.db, DB_NAME);
    assert.ok(String(identity.datadir).replace(/\\/g, '/').includes('f105mysql'), `datadir no desechable: ${identity.datadir}`);
    console.log(`Identidad MySQL desechable verificada: v=${identity.v} puerto=${identity.port} bd=${identity.db}`);

    await pool.execute('DELETE FROM sms_gateway_dispatch_authorizations');
    await pool.execute('DELETE FROM sms_gateway_cola');
    await pool.execute('DELETE FROM sms_gateway_auditoria');
    await pool.execute('DELETE FROM sms_gateway_dispositivos');
    await pool.execute('DELETE FROM notificaciones_historial');

    const [insDev] = await pool.execute(
        `INSERT INTO sms_gateway_dispositivos
         (device_uuid, nombre, estado, secret_hash, secret_prefix, secret_version, sim_identity_mode, sim_card_id,
          sim_is_embedded, sim_validada, requires_revalidation, sim_identity_epoch, auth_generation, send_sms_concedido)
         VALUES (?, ?, 'ACTIVO', SHA2(?, 256), 'f105synth', 1, 'CARD_ID', 9101, 0, 1, 0, 7, 1, 1)`,
        [DEVICE.uuid, 'Sintetico F105', DEVICE.secret]);
    const deviceId = insDev.insertId;

    const [insH] = await pool.execute(
        `INSERT INTO notificaciones_historial
         (evento_codigo, canal, destinatario_destino, es_prueba, estado, proveedor, mensaje_resumen)
         VALUES ('F105_E2E_SINTETICO', 'sms', '+525500000000', 0, 'PENDIENTE', 'android_gateway', 'F105 E2E sintetico')`);
    await pool.execute(
        `INSERT INTO sms_gateway_cola
         (mensaje_uuid, idempotency_key, historial_id, dispositivo_asignado_id, destinatario_e164, cuerpo_sms,
          estado, prioridad, es_prueba, lease_token, lease_expires_at, expires_at)
         VALUES (?, ?, ?, ?, '+525500000000', 'integracion entrega fallida F105', 'EN_PROCESO', 1, 0, ?,
                 DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR), DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR))`,
        [UUID_B, `idem-${UUID_B}`, insH.insertId, deviceId, LEASE_B]);
    return { deviceId, historialId: insH.insertId };
}

async function prepareAndCommit(uuid) {
    const prep = await httpsPost(`/api/gateway/sms/${uuid}/authorize-dispatch`, {});
    assert.strictEqual(prep.status, 200, `authorize-dispatch ${uuid}: ${JSON.stringify(prep.json)}`);
    assert.ok(prep.json.dispatch_auth_token, 'sin dispatch_auth_token');
    const commit = await httpsPost(`/api/gateway/sms/${uuid}/commit-dispatch`, { dispatch_auth_token: prep.json.dispatch_auth_token });
    assert.strictEqual(commit.status, 200, `commit-dispatch ${uuid}: ${JSON.stringify(commit.json)}`);
    const [rows] = await pool.execute('SELECT estado FROM sms_gateway_dispatch_authorizations WHERE mensaje_uuid = ?', [uuid]);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].estado, 'COMMITTED');
}

async function runInstrumented(label, className, extraArgs) {
    const args = ['shell', 'am', 'instrument', '-w', '-e', 'class', className]
        .concat(extraArgs || [])
        .concat([`${PKG}.test/androidx.test.runner.AndroidJUnitRunner`]);
    phase = `instrumentation:${label}`;
    console.log(`Ejecutando ${label} (${className})...`);
    let out;
    try {
        out = await adb(args, 1200000);
    } catch (e) {
        log(`f105_instrument_${label}.txt`, `${e.stdout || ''}\nERROR: ${e.message}`);
        throw new Error(`instrumentacion ${label} fallo al ejecutarse: ${e.message}`);
    }
    log(`f105_instrument_${label}.txt`, out);
    assert.ok(!/FAILURES|FAILURE/.test(out), `${label} reporto FAILURES:\n${out}`);
    const m = out.match(/OK \((\d+) tests?\)/);
    assert.ok(m, `${label} no reporto OK (n tests):\n${out}`);
    console.log(`${label}: OK (${m[1]} tests).`);
    return Number(m[1]);
}

async function buildAndInstall() {
    const androidDir = path.join(__dirname, '..', 'android');
    const javaHome = 'C:\\Users\\ASUS\\.jdks\\jbr-21.0.11';
    assert.ok(fs.existsSync(path.join(javaHome, 'bin', 'java.exe')), 'JDK 21 no encontrado');
    console.log('Compilando variante gwoutboxtest (debug + androidTest) con JDK 21...');
    const gradleOut = await execFileP('cmd.exe', ['/c', 'gradlew.bat', '--no-daemon', '--console=plain',
        ':gwoutboxtest:assembleDebug', ':gwoutboxtest:assembleDebugAndroidTest'],
        { cwd: androidDir, env: Object.assign({}, process.env, { JAVA_HOME: javaHome }), timeout: 1800000 });
    log('f105_gradle_build.txt', gradleOut.slice(-20000));
    const apk = path.join(androidDir, 'gwoutboxtest', 'build', 'outputs', 'apk', 'debug', 'gwoutboxtest-debug.apk');
    const testApk = path.join(androidDir, 'gwoutboxtest', 'build', 'outputs', 'apk', 'androidTest', 'debug', 'gwoutboxtest-debug-androidTest.apk');
    assert.ok(fs.existsSync(apk) && fs.existsSync(testApk), 'faltan APKs de la variante');
    await adb(['install', '-r', apk], 300000);
    await adb(['install', '-r', testApk], 300000);
    const pathOut = (await adb(['shell', 'pm', 'path', PKG])).trim();
    assert.ok(pathOut.includes(PKG), 'la variante no quedo instalada');
    console.log('Variante gwoutboxtest instalada en el emulador.');
}

async function verifyBackend(historialId) {
    const [colaRows] = await pool.execute(
        `SELECT estado, lease_token, entrega_fallida_at, entrega_fallida_error_codigo, carrier_result_code
           FROM sms_gateway_cola WHERE mensaje_uuid = ?`, [UUID_B]);
    assert.strictEqual(colaRows.length, 1);
    const c = colaRows[0];
    const summary = { cola_estado: c.estado, entrega_fallida_at: c.entrega_fallida_at, entrega_fallida_error_codigo: c.entrega_fallida_error_codigo, carrier_result_code: c.carrier_result_code, lease_token: c.lease_token };
    console.log('Cola backend:', JSON.stringify(summary));
    assert.strictEqual(c.estado, 'ENVIADO', 'la cola debe conservar ENVIADO (diagnostico, no nuevo estado)');
    assert.ok(c.entrega_fallida_at, 'entrega_fallida_at debe estar presente');
    assert.strictEqual(c.entrega_fallida_error_codigo, 'DELIVERED_CALLBACK_FAILED');
    assert.strictEqual(c.lease_token, null, 'lease liberado tras ENVIADO');

    const [hist] = await pool.execute('SELECT estado, error_codigo FROM notificaciones_historial WHERE id = ?', [historialId]);
    assert.strictEqual(hist.length, 1);
    console.log('Historial backend:', JSON.stringify(hist[0]));
    assert.strictEqual(hist[0].estado, 'ENVIADO', 'el historial conserva ENVIADO');
    assert.strictEqual(hist[0].error_codigo, 'DELIVERED_CALLBACK_FAILED', 'el historial refleja el diagnostico');

    const audit = async (tipo) => {
        const [r] = await pool.execute('SELECT COUNT(*) AS n FROM sms_gateway_auditoria WHERE mensaje_uuid = ? AND evento_tipo = ?', [UUID_B, tipo]);
        return Number(r[0].n);
    };
    assert.strictEqual(await audit('COLA_ENVIADO'), 1, 'auditoria COLA_ENVIADO unica');
    assert.strictEqual(await audit('COLA_ENTREGA_FALLIDA'), 1, 'auditoria COLA_ENTREGA_FALLIDA unica pese al duplicado');
    console.log('Auditorias OK: COLA_ENVIADO=1, COLA_ENTREGA_FALLIDA=1.');

    const forbidden = httpLog.filter((x) => /\/(pull|ack)$/.test(x.path) || x.path.includes('heartbeat')
        || x.path.includes('/enroll') || x.path.includes('rotate-secret') || x.path.includes('harness'));
    assert.strictEqual(forbidden.length, 0, `rutas prohibidas: ${JSON.stringify(forbidden)}`);
    const androidReqs = httpLog.filter((x) => x.phase === 'instrumentation:campana_b');
    const resReqs = androidReqs.filter((x) => x.path === `/api/gateway/sms/${UUID_B}/resultado`);
    assert.strictEqual(resReqs.length, 3, `se esperaban 3 POST /resultado (ENVIADO, ENTREGA_FALLIDA, duplicado), hubo ${resReqs.length}`);
    assert.strictEqual(androidReqs.length, 3, `Android solo debe postear resultados, hubo ${androidReqs.length} requests`);
    for (const r of resReqs) assert.strictEqual(r.status, 200, `POST /resultado status=${r.status}`);
    console.log(`Registro HTTP OK: ${androidReqs.length} requests Android (solo /resultado), cero Pull/ACK/heartbeat.`);
    log('f105_http_log.json', JSON.stringify(httpLog, null, 2));
}

async function main() {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    assert.ok(fs.existsSync(MYSQLD) && fs.existsSync(MYSQLADMIN), 'binarios MySQL 8.0 no encontrados');
    assert.ok(fs.existsSync(path.join(TLS_DIR, 'server.key')) && fs.existsSync(path.join(TLS_DIR, 'server.crt'))
        && fs.existsSync(path.join(TLS_DIR, 'ca.crt')), 'falta PKI 1NAF existente');

    await discoverEmulator();

    // --- MySQL desechable propio ---
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    console.log(`Inicializando mysqld desechable en datadir temporal (puerto ${PORT})...`);
    await execFileP(MYSQLD, ['--initialize-insecure', `--datadir=${DATA_DIR}`, '--basedir=C:\\Program Files\\MySQL\\MySQL Server 8.0']);
    mysqldProc = spawn(MYSQLD, [
        `--datadir=${DATA_DIR}`, `--port=${PORT}`, '--bind-address=127.0.0.1',
        '--mysqlx=OFF', `--pid-file=${path.join(DATA_DIR, 'f105.pid')}`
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
    console.log(`Guard F9.3 OK: puerto real=${PORT}, DATABASE()=${DB_NAME}. Aplicando migraciones 001-007...`);
    await applyMigrations();

    const { historialId } = await prepareBackendMessage();

    // --- Backend HTTPS real (solo servidor bueno) ---
    goodCa = fs.readFileSync(path.join(TLS_DIR, 'ca.crt'));
    const svc = createSmsGatewayService({ pool });
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        const entry = { phase, method: req.method, path: req.path, status: null };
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

    phase = 'prep';
    await prepareAndCommit(UUID_B);
    console.log('Preparacion backend lista: mensaje EN_PROCESO con autorizacion COMMITTED.');

    await buildAndInstall();

    const reverseList = (await adb(['reverse', '--list'])).trim();
    assert.ok(!reverseList.split(/\r?\n/).some((l) => l.trim().startsWith(`tcp:${goodPort} `) || l.trim().startsWith(`tcp:${goodPort}\t`)),
        'ya existe reverse para el puerto; detenerse');
    await adb(['reverse', `tcp:${goodPort}`, `tcp:${goodPort}`]);
    reverseCreated = goodPort;
    console.log(`adb reverse tcp:${goodPort} creado en ${serial}.`);

    // --- Campana instrumentada ---
    const base = 'mx.com.idealandia.app.gateway.';
    const counts = {};
    counts.A = await runInstrumented('bloque_a', `${base}GatewayFase105CallbackPersistenceTest`);
    counts.C = await runInstrumented('bloque_c', `${base}GatewayFase105Obs2Test`);
    counts.E = await runInstrumented('bloque_e', `${base}GatewayFase105OrderingVolumeTest`);
    counts.B1 = await runInstrumented('bloque_b_fase1', `${base}GatewayFase105RestartPhase1Test`,
        ['-e', 'gwF105Uuid', UUID_B]);

    console.log('Deteniendo el proceso de la app (force-stop, sin borrar datos)...');
    await adb(['shell', 'am', 'force-stop', PKG]);
    let pidAfter = '';
    try {
        pidAfter = (await adb(['shell', 'pidof', PKG])).trim();
    } catch (e) {
        pidAfter = ''; // pidof sale con codigo 1 si no hay proceso: es lo esperado.
    }
    assert.strictEqual(pidAfter, '', `el proceso sigue vivo tras force-stop: pid=${pidAfter}`);
    console.log('Proceso detenido y confirmado sin PID. Ejecutando fase 2 (proceso nuevo)...');

    counts.B2 = await runInstrumented('campana_b', `${base}GatewayFase105RestartPhase2Test`, [
        '-e', 'gwF105GoodPort', String(goodPort),
        '-e', 'gwF105DeviceUuid', DEVICE.uuid,
        '-e', 'gwF105DeviceSecret', DEVICE.secret,
        '-e', 'gwF105Uuid', UUID_B
    ]);

    phase = 'verification';
    await verifyBackend(historialId);
    log('f105_conteos.txt', JSON.stringify(counts, null, 2));
    console.log('CONTEOS:', JSON.stringify(counts));
    console.log('ALL_GATEWAY_FASE105_E2E_TESTS_PASSED');
}

main()
    .catch((err) => {
        console.error('FALLO FASE 10.5 E2E:', err && err.stack ? err.stack : err);
        try { log('f105_error.txt', String(err && err.stack ? err.stack : err)); } catch (e) { void e; }
        process.exitCode = 1;
    })
    .finally(async () => {
        phase = 'cleanup';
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
