'use strict';
process.env.NODE_ENV = 'test';

/*
 * Fase 10.7 Etapa 5.1 (host): integracion RBAC + migraciones 000-008 contra
 * MySQL 8.0 EFIMERO propio (datadir nuevo 'f107rbacmysql', puerto 33410,
 * nunca 3306), BD gateway_f107_rbac_test. Guardas F9.3 + @@port/DATABASE()/
 * @@datadir antes de mutar. Verifica checksums del manifiesto, aplica
 * 000->008 dos veces (deteniendose ante el primer error real por fichero),
 * comprueba nucleo/catalogos/matrices/FK, arranca server.js contra la BD
 * construida y verifica que no recrea estructuras divergentes ni el ID 8.
 * Destruido al terminar. Cero SMS, cero dispositivos.
 */

const assert = require('assert');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');
const { resolveDisposablePort, verifyServerIdentity } = require('./isolationGuard');

process.env.GW_F107_RBAC_DB_PORT = process.env.GW_F107_RBAC_DB_PORT || '33410';
const PORT = resolveDisposablePort('GW_F107_RBAC_DB_PORT', process.env.GW_F107_RBAC_DB_PORT);
const DB_NAME = 'gateway_f107_rbac_test';
const DB_USER = 'f107rbac';
const DB_PASSWORD = 'F107_Rbac_Sintetica_2026';
const DATA_DIR = path.join(os.tmpdir(), 'opencode-f107rbacmysql-data');
const MYSQLD = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const MYSQLADMIN = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqladmin.exe';
const LOG_DIR = path.join(__dirname, 'fase10_7', 'logs');
const MIG_DIR = path.join(__dirname, '..', 'migrations');

if (PORT === 3306 || DB_NAME === 'idealandia_dev' || !DATA_DIR.includes('f107rbacmysql')) {
    console.error('ABORTADO: destino no desechable F107 RBAC.');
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

function verifyManifest() {
    const manifest = fs.readFileSync(path.join(MIG_DIR, 'manifest_sha256.txt'), 'utf8');
    const entries = manifest.split(/\r?\n/).filter((l) => /^[0-9A-F]{64}  /.test(l));
    assert.ok(entries.length >= 9, `manifiesto incompleto: ${entries.length}`);
    for (const line of entries) {
        const [hash, name] = line.split(/  +/);
        const actual = crypto.createHash('sha256')
            .update(fs.readFileSync(path.join(MIG_DIR, name))).digest('hex').toUpperCase();
        assert.strictEqual(actual, hash, `checksum no coincide: ${name}`);
    }
    log(`manifiesto OK: ${entries.length} ficheros verificados`);
}

// Mismo splitter que smsGatewayService.getMigrationStatements.
function migrationStatements(file) {
    const sql = fs.readFileSync(path.join(MIG_DIR, file), 'utf8');
    return sql.split(/;\s*\r?\n/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
}

async function applyFileStrict(file) {
    const conn = await pool.getConnection();
    let executed = 0;
    try {
        for (const stmt of migrationStatements(file)) {
            await conn.query(stmt);
            executed++;
        }
    } catch (e) {
        conn.release();
        throw new Error(`${file} fallo en sentencia ${executed + 1}: ${e.code || ''} ${e.message}`);
    }
    conn.release();
    return executed;
}

async function scalar(sql, params = []) {
    const [rows] = await pool.execute(sql, params);
    return Number(rows[0].n);
}

async function verifyCatalogs(label) {
    const nPermisos = await scalar('SELECT COUNT(*) AS n FROM permisos');
    const nFunc = await scalar('SELECT COUNT(*) AS n FROM funcionalidades');
    const nRoles = await scalar('SELECT COUNT(*) AS n FROM roles');
    assert.strictEqual(nPermisos, 60, `${label}: permisos=${nPermisos} (esperado 60)`);
    assert.strictEqual(nFunc, 14, `${label}: funcionalidades=${nFunc} (esperado 14)`);
    assert.strictEqual(nRoles, 3, `${label}: roles=${nRoles} (esperado 3)`);
    const adminLinks = await scalar(
        `SELECT COUNT(*) AS n FROM rol_permisos rp JOIN roles r ON r.id = rp.rol_id WHERE LOWER(r.nombre) = 'administrador'`);
    assert.strictEqual(adminLinks, 39, `${label}: rol_permisos administrador=${adminLinks} (esperado 39)`);
    const admFunc = await scalar(
        `SELECT COUNT(*) AS n FROM funcionalidad_permisos fp JOIN funcionalidades f ON f.id = fp.funcionalidad_id WHERE LOWER(f.codigo) = 'administracion'`);
    assert.strictEqual(admFunc, 39, `${label}: funcionalidad_permisos administracion=${admFunc} (esperado 39)`);
    const ctxLinks = await scalar(
        `SELECT COUNT(*) AS n FROM funcionalidad_permisos fp JOIN funcionalidades f ON f.id = fp.funcionalidad_id WHERE LOWER(f.codigo) = 'contexto_idealita'`);
    assert.strictEqual(ctxLinks, 4, `${label}: contexto_idealita=${ctxLinks} (esperado 4)`);
    const ideasLinks = await scalar(
        `SELECT COUNT(*) AS n FROM funcionalidad_permisos fp JOIN funcionalidades f ON f.id = fp.funcionalidad_id WHERE LOWER(f.codigo) = 'ideas'`);
    assert.strictEqual(ideasLinks, 5, `${label}: ideas=${ideasLinks} (esperado 5)`);
    const pensLinks = await scalar(
        `SELECT COUNT(*) AS n FROM funcionalidad_permisos fp JOIN funcionalidades f ON f.id = fp.funcionalidad_id WHERE LOWER(f.codigo) = 'asesoria_pensiones'`);
    assert.strictEqual(pensLinks, 5, `${label}: asesoria_pensiones=${pensLinks} (esperado 5)`);
    const dormidos = await scalar(
        `SELECT COUNT(*) AS n FROM permisos WHERE activo = 1 AND (codigo LIKE '%dormido%' OR codigo IN (
            'ideas.develop','asesoria_pensiones.create','asesoria_pensiones.delete',
            'asesorias_financieras.read','asesorias_financieras.create','asesorias_financieras.update','asesorias_financieras.delete',
            'creaciones.read','creaciones.create','creaciones.update','creaciones.delete'))`);
    const dormidosEnlazados = await scalar(
        `SELECT COUNT(*) AS n FROM rol_permisos rp JOIN permisos p ON p.id = rp.permiso_id
          WHERE p.codigo IN ('ideas.develop','asesoria_pensiones.create','asesoria_pensiones.delete',
            'asesorias_financieras.read','asesorias_financieras.create','asesorias_financieras.update','asesorias_financieras.delete',
            'creaciones.read','creaciones.create','creaciones.update','creaciones.delete')`);
    const dormidosEnlazadosF = await scalar(
        `SELECT COUNT(*) AS n FROM funcionalidad_permisos fp JOIN permisos p ON p.id = fp.permiso_id
          WHERE p.codigo IN ('ideas.develop','asesoria_pensiones.create','asesoria_pensiones.delete',
            'asesorias_financieras.read','asesorias_financieras.create','asesorias_financieras.update','asesorias_financieras.delete',
            'creaciones.read','creaciones.create','creaciones.update','creaciones.delete')`);
    assert.strictEqual(dormidos, 11, `${label}: dormidos catalogados=${dormidos} (esperado 11)`);
    assert.strictEqual(dormidosEnlazados + dormidosEnlazadosF, 0, `${label}: dormidos enlazados != 0`);
    const sinEnlace = await scalar(
        `SELECT COUNT(*) AS n FROM roles r WHERE LOWER(r.nombre) IN ('usuario','asociado')
           AND EXISTS (SELECT 1 FROM rol_permisos rp WHERE rp.rol_id = r.id)`);
    assert.strictEqual(sinEnlace, 0, `${label}: usuario/Asociado con enlaces != 0`);
    log(`${label} catalogos OK: permisos=60 funcionalidades=14 roles=3 admin=39 admFunc=39 dormidos=11 sinEnlace=0`);
}

async function main() {
    assert.ok(fs.existsSync(MYSQLD) && fs.existsSync(MYSQLADMIN), 'binarios MySQL 8.0 no encontrados');
    verifyManifest();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    await execFileP(MYSQLD, ['--initialize-insecure', `--datadir=${DATA_DIR}`, '--basedir=C:\\Program Files\\MySQL\\MySQL Server 8.0']);
    mysqldProc = spawn(MYSQLD, [
        `--datadir=${DATA_DIR}`, `--port=${PORT}`, '--bind-address=127.0.0.1',
        '--mysqlx=OFF', `--pid-file=${path.join(DATA_DIR, 'f107rbac.pid')}`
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
    assert.ok(String(dd[0].d).includes('f107rbacmysql'), `@@datadir inesperado: ${dd[0].d}`);
    log(`Guard F9.3 + @@datadir OK (datadir=${dd[0].d})`);

    const FILES = [
        '000_rbac_nucleo.sql', '001_notificaciones_multicanal.sql', '002_sms_gateway.sql',
        '003_sms_gateway_pull_concurrency.sql', '004_sms_gateway_card_id.sql',
        '005_sms_gateway_dispatch_auth.sql', '006_sms_gateway_enrolamientos_pendientes.sql',
        '007_sms_gateway_entrega_fallida.sql', '008_sms_gateway_rotacion_secretos.sql'
    ];

    log('--- Pasada 1: construccion desde BD vacia ---');
    for (const f of FILES) {
        const n = await applyFileStrict(f);
        log(`  ${f}: ${n} sentencias OK`);
    }

    // Nucleos y esquema
    const nucleo = ['usuarios', 'roles', 'permisos', 'funcionalidades', 'rol_permisos',
        'funcionalidad_permisos', 'usuario_roles', 'usuario_funcionalidades', 'acceso_permisos'];
    for (const t of nucleo) {
        const n = await scalar('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [DB_NAME, t]);
        assert.strictEqual(n, 1, `falta tabla nucleo ${t}`);
    }
    const fkNucleo = await scalar(
        `SELECT COUNT(*) AS n FROM information_schema.table_constraints
          WHERE table_schema = ? AND constraint_type = 'FOREIGN KEY'
            AND table_name IN (${nucleo.map(() => '?').join(',')})`, [DB_NAME, ...nucleo]);
    assert.ok(fkNucleo >= 10, `FK nucleo=${fkNucleo} (esperado >=10)`);
    const [collRows] = await pool.execute(
        `SELECT DISTINCT TABLE_COLLATION AS c FROM information_schema.tables
          WHERE table_schema = ? AND table_name IN (${nucleo.map(() => '?').join(',')})`, [DB_NAME, ...nucleo]);
    for (const r of collRows) assert.strictEqual(r.c, 'utf8mb4_unicode_ci', `collation inesperada: ${r.c}`);
    log(`nucleo OK: 9 tablas, FKs=${fkNucleo}, collation utf8mb4_unicode_ci`);

    await verifyCatalogs('Pasada1');

    // Prueba FK acceso_permisos (P2): permiso inexistente debe ser rechazado por FK.
    const [uIns] = await pool.execute(
        `INSERT INTO usuarios (usuario, password_hash, nombre, email) VALUES ('sintetico_rbac', 'x', 'Sintetico RBAC', 'sintetico_rbac@test.local')`);
    const [fRow] = await pool.execute(`SELECT id FROM funcionalidades WHERE codigo = 'administracion'`);
    const [ufIns] = await pool.execute(
        `INSERT INTO usuario_funcionalidades (usuario_id, funcionalidad_id, tipo_acceso, estado) VALUES (?, ?, 'permanente', 'activo')`,
        [uIns.insertId, fRow[0].id]);
    let fkRechazado = false;
    try {
        await pool.execute(`INSERT INTO acceso_permisos (acceso_id, permiso_id) VALUES (?, 999999999)`, [ufIns.insertId]);
    } catch (e) { fkRechazado = /foreign|constraint/i.test(e.message); }
    assert.ok(fkRechazado, 'FK acceso_permisos NO rechazo permiso inexistente');
    log('FK acceso_permisos (P2): permiso inexistente rechazado OK');

    log('--- Pasada 2: idempotencia completa ---');
    for (const f of FILES) {
        const n = await applyFileStrict(f);
        log(`  ${f}: ${n} sentencias OK (2a pasada)`);
    }
    await verifyCatalogs('Pasada2');

    // --- Arranque de server.js contra la BD construida ---
    log('--- Arranque server.js contra BD desechable ---');
    const serverEnv = Object.assign({}, process.env, {
        DB_HOST: '127.0.0.1', DB_PORT: String(PORT), DB_USER, DB_PASSWORD, DB_NAME,
        PORT: '33911', NODE_ENV: 'test'
    });
    const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')],
        { env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let srvOut = '';
    srv.stdout.on('data', (d) => { srvOut += d.toString(); });
    srv.stderr.on('data', (d) => { srvOut += d.toString(); });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && !srvOut.includes('Server listening')) {
        await new Promise((r) => setTimeout(r, 500));
        if (srv.exitCode !== null) break;
    }
    const escuchando = srvOut.includes('Server listening');
    log(`server.js arranco: ${escuchando}`);
    try { srv.kill(); } catch (e) { /* noop */ }
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(escuchando, 'server.js no llego a escuchar');
    assert.ok(!/funcionalidad_permisos asesoria_pensiones link:/.test(srvOut),
        'server.js emitio aviso al enlazar asesoria_pensiones (revisar log)');

    // Sin ID duro: los permisos de pensiones solo enlazan a asesoria_pensiones.
    const malEnlazados = await scalar(
        `SELECT COUNT(*) AS n FROM funcionalidad_permisos fp
           JOIN permisos p ON p.id = fp.permiso_id
           JOIN funcionalidades f ON f.id = fp.funcionalidad_id
          WHERE p.codigo IN ('asesoria_pensiones.read','asesoria_pensiones.update')
            AND LOWER(f.codigo) <> 'asesoria_pensiones'`);
    assert.strictEqual(malEnlazados, 0, `enlaces de pensiones mal dirigidos: ${malEnlazados}`);
    const pensLinksFinal = await scalar(
        `SELECT COUNT(*) AS n FROM funcionalidad_permisos fp JOIN funcionalidades f ON f.id = fp.funcionalidad_id WHERE LOWER(f.codigo) = 'asesoria_pensiones'`);
    assert.strictEqual(pensLinksFinal, 5, `asesoria_pensiones enlaces=${pensLinksFinal} (esperado 5)`);
    // acceso_permisos conserva el diseno P2 tras el arranque (sin recreacion divergente).
    const [apCols] = await pool.execute(
        `SELECT COLUMN_TYPE FROM information_schema.columns WHERE table_schema = ? AND table_name = 'acceso_permisos' AND column_name IN ('acceso_id','permiso_id') ORDER BY column_name`,
        [DB_NAME]);
    assert.strictEqual(apCols.length, 2, 'acceso_permisos columnas inesperadas');
    for (const r of apCols) assert.strictEqual(r.COLUMN_TYPE, 'bigint unsigned', `acceso_permisos tipo divergente: ${r.COLUMN_TYPE}`);
    log('server.js OK: sin recreacion divergente; asesoria_pensiones por clave natural (5 enlaces, 0 mal dirigidos)');

    fs.writeFileSync(path.join(LOG_DIR, 'f107_rbac_integracion.txt'),
        ['F107 RBAC+001-008 integracion', ...evidence, 'RESULTADO: PASS'].join('\n') + '\n', 'utf8');
    console.log('\n=== F107 RBAC INTEGRACION: PASS ===');
}

(async () => {
    let failed = null;
    try { await main(); } catch (e) { failed = e; console.error('F107 RBAC FALLO:', e.message); }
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
    console.log('=== F107 RBAC INTEGRACION APROBADO ===');
})();
