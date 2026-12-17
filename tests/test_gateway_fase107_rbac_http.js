'use strict';
process.env.NODE_ENV = 'test';

/*
 * Fase 10.7 cierre RBAC (host): pruebas HTTP REALES contra server.js en
 * MySQL 8.0 efimero propio (datadir nuevo 'f107httpmysql', puerto 33411,
 * nunca 3306), BD gateway_f107_rbac_http_test. Guardas F9.3 +
 * @@port/DATABASE()/@@datadir. Incluye: bootstrap CLI concurrente (un solo
 * uso), login/JWT (sin token, malformado, expirado, secreto erronero,
 * valido), guards con/sin permiso, puerta doble Gateway, revocacion,
 * usuario inactivo y validacion C-P2-2. Usuarios 100% sinteticos.
 */

const assert = require('assert');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');
const jwt = require('jsonwebtoken');
const { resolveDisposablePort, verifyServerIdentity } = require('./isolationGuard');

process.env.GW_F107_HTTP_DB_PORT = process.env.GW_F107_HTTP_DB_PORT || '33411';
const PORT = resolveDisposablePort('GW_F107_HTTP_DB_PORT', process.env.GW_F107_HTTP_DB_PORT);
const DB_NAME = 'gateway_f107_rbac_http_test';
const DB_USER = 'f107http';
const DB_PASSWORD = 'F107_Http_Sintetica_2026';
const DATA_DIR = path.join(os.tmpdir(), 'opencode-f107httpmysql-data');
const MYSQLD = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const MYSQLADMIN = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqladmin.exe';
const LOG_DIR = path.join(__dirname, 'fase10_7', 'logs');
const MIG_DIR = path.join(__dirname, '..', 'migrations');
const HTTP_PORT = 33913;
const AUTH_SECRET = 'secreto-sintetico-f107-http-no-real';

if (PORT === 3306 || DB_NAME === 'idealandia_dev' || !DATA_DIR.includes('f107httpmysql')) {
    console.error('ABORTADO: destino no desechable F107 HTTP.');
    process.exit(2);
}
fs.mkdirSync(LOG_DIR, { recursive: true });

let mysqldProc = null;
let serverProc = null;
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

function runNode(args, env) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, args, { env: Object.assign({}, process.env, env) });
        let out = '';
        child.stdout.on('data', (d) => { out += d.toString(); });
        child.stderr.on('data', (d) => { out += d.toString(); });
        child.on('close', (code) => resolve({ code, out }));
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

function migrationStatements(file) {
    const sql = fs.readFileSync(path.join(MIG_DIR, file), 'utf8');
    return sql.split(/;\s*\r?\n/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
}

async function applyFileStrict(file) {
    const conn = await pool.getConnection();
    try {
        for (const stmt of migrationStatements(file)) await conn.query(stmt);
    } catch (e) {
        conn.release();
        throw new Error(`${file}: ${e.code || ''} ${e.message}`);
    }
    conn.release();
}

function httpReq(method, p, { token = null, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request({
            host: '127.0.0.1', port: HTTP_PORT, path: p, method,
            headers: Object.assign(
                data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
                token ? { Authorization: `Bearer ${token}` } : {})
        }, (res) => {
            let raw = '';
            res.on('data', (d) => { raw += d.toString(); });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(raw); } catch (e) { /* noop */ }
                resolve({ status: res.statusCode, json, raw });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

function check(label, cond) {
    assert.ok(cond, label);
    log(`PASS ${label}`);
}

async function main() {
    assert.ok(fs.existsSync(MYSQLD) && fs.existsSync(MYSQLADMIN), 'binarios MySQL 8.0 no encontrados');
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    await execFileP(MYSQLD, ['--initialize-insecure', `--datadir=${DATA_DIR}`, '--basedir=C:\\Program Files\\MySQL\\MySQL Server 8.0']);
    mysqldProc = spawn(MYSQLD, [
        `--datadir=${DATA_DIR}`, `--port=${PORT}`, '--bind-address=127.0.0.1',
        '--mysqlx=OFF', `--pid-file=${path.join(DATA_DIR, 'f107http.pid')}`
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
    const [dd] = await pool.execute('SELECT @@datadir AS d');
    assert.ok(String(dd[0].d).includes('f107httpmysql'), `@@datadir inesperado: ${dd[0].d}`);
    log(`Guard F9.3 + @@datadir OK puerto=${PORT} bd=${DB_NAME}`);

    for (const f of ['000_rbac_nucleo.sql', '001_notificaciones_multicanal.sql', '002_sms_gateway.sql',
        '003_sms_gateway_pull_concurrency.sql', '004_sms_gateway_card_id.sql', '005_sms_gateway_dispatch_auth.sql',
        '006_sms_gateway_enrolamientos_pendientes.sql', '007_sms_gateway_entrega_fallida.sql',
        '008_sms_gateway_rotacion_secretos.sql', '009_solicitudes_asociado.sql']) {
        await applyFileStrict(f);
    }
    log('esquema 000-009 construido');

    // Fase 10.8: `solicitudes_asociado` ya es migracion versionada (009);
    // el fixture ad-hoc que aqui vivia quedo retirado.

    // --- Bootstrap concurrente: exactamente uno gana ---
    const bootEnv = (u) => ({
        DB_HOST: '127.0.0.1', DB_PORT: String(PORT), DB_USER, DB_PASSWORD, DB_NAME,
        RBAC_BOOTSTRAP_CONFIRM: '1',
        RBAC_BOOTSTRAP_USUARIO: u, RBAC_BOOTSTRAP_NOMBRE: `Sintetico ${u}`,
        RBAC_BOOTSTRAP_EMAIL: `${u}@test.local`, RBAC_BOOTSTRAP_PASSWORD: `Sintetica-${u}-2026!`
    });
    const cli = path.join(__dirname, '..', 'scripts', 'bootstrap-primer-admin.js');
    const [r1, r2] = await Promise.all([
        runNode([cli], bootEnv('admin_sintetico_a')),
        runNode([cli], bootEnv('admin_sintetico_b'))
    ]);
    const codes = [r1.code, r2.code].sort();
    check(`bootstrap concurrente: codigos [${codes}] (uno 0, otro 3)`, codes[0] === 0 && codes[1] === 3);
    const winner = r1.code === 0 ? 'admin_sintetico_a' : 'admin_sintetico_b';
    const winnerPass = `Sintetica-${winner}-2026!`;

    const r3 = await runNode([cli], bootEnv('admin_sintetico_c'));
    check(`bootstrap secuencial posterior rechazado (codigo ${r3.code} = 3)`, r3.code === 3);

    const [admRows] = await pool.execute(
        `SELECT u.id, u.usuario, u.password_hash FROM usuarios u
          JOIN usuario_roles ur ON ur.usuario_id = u.id
          JOIN roles r ON r.id = ur.rol_id WHERE r.nombre = 'administrador'`);
    check(`exactamente 1 administrador (${admRows.length})`, admRows.length === 1);
    check('hash bcrypt (no texto plano)', /^\$2[aby]\$10\$/.test(admRows[0].password_hash)
        && !admRows[0].password_hash.includes('Sintetica'));
    const adminId = admRows[0].id;

    // --- server.js real ---
    serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: Object.assign({}, process.env, {
            DB_HOST: '127.0.0.1', DB_PORT: String(PORT), DB_USER, DB_PASSWORD, DB_NAME,
            PORT: String(HTTP_PORT), AUTH_SECRET, NODE_ENV: 'test'
        }),
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let srvOut = '';
    serverProc.stdout.on('data', (d) => { srvOut += d.toString(); });
    serverProc.stderr.on('data', (d) => { srvOut += d.toString(); });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && !srvOut.includes('Server listening')) {
        await new Promise((r) => setTimeout(r, 500));
        if (serverProc.exitCode !== null) break;
    }
    check('server.js escuchando', srvOut.includes('Server listening'));

    // Autenticacion
    let res = await httpReq('POST', '/api/login', { body: { usuario: winner, password: 'incorrecta' } });
    check(`login password erronea -> 401 (fue ${res.status})`, res.status === 401);
    res = await httpReq('POST', '/api/login', { body: { usuario: winner, password: winnerPass } });
    check(`login admin valido -> 200 (fue ${res.status})`, res.status === 200 && Boolean(res.json.token));
    const adminToken = res.json.token;

    res = await httpReq('GET', '/api/admin/usuarios');
    check(`sin token -> 401 (fue ${res.status})`, res.status === 401);
    res = await httpReq('GET', '/api/admin/usuarios', { token: 'basura-no-jwt' });
    check(`token malformado -> 401 (fue ${res.status})`, res.status === 401);
    const expired = jwt.sign({ id: adminId, usuario: winner, jwt_version: 1 }, AUTH_SECRET, { expiresIn: -10 });
    res = await httpReq('GET', '/api/admin/usuarios', { token: expired });
    check(`token expirado -> 401 (fue ${res.status})`, res.status === 401);
    const wrongSecret = jwt.sign({ id: adminId, usuario: winner, jwt_version: 1 }, 'otro-secreto', { expiresIn: '1h' });
    res = await httpReq('GET', '/api/admin/usuarios', { token: wrongSecret });
    check(`token secreto erroneo -> 401 (fue ${res.status})`, res.status === 401);
    res = await httpReq('GET', '/api/admin/usuarios', { token: adminToken });
    check(`admin valido -> GET usuarios 200 (fue ${res.status})`, res.status === 200);

    // Usuarios sinteticos
    const mkUser = async (u) => {
        const r = await httpReq('POST', '/api/admin/usuarios', {
            token: adminToken,
            body: { usuario: u, password: `Sintetica-${u}-2026!`, nombre: `Sintetico ${u}`, email: `${u}@test.local` }
        });
        assert.strictEqual(r.status, 201, `crear ${u}: ${r.status} ${r.raw}`);
        return r.json.id;
    };
    const login = async (u) => {
        const r = await httpReq('POST', '/api/login', { body: { usuario: u, password: `Sintetica-${u}-2026!` } });
        assert.strictEqual(r.status, 200, `login ${u}: ${r.status}`);
        return r.json.token;
    };
    const idUsuario = await mkUser('usuario_sintetico');
    const tokUsuario = await login('usuario_sintetico');
    res = await httpReq('GET', '/api/admin/usuarios', { token: tokUsuario });
    check(`usuario normal -> 403 (fue ${res.status}, code=${res.json && res.json.code})`, res.status === 403);

    const idAsociado = await mkUser('asociado_sintetico');
    await pool.execute(
        `UPDATE usuario_roles ur JOIN roles r ON r.nombre = 'Asociado'
            SET ur.rol_id = r.id WHERE ur.usuario_id = ?`, [idAsociado]);
    const tokAsociado = await login('asociado_sintetico');
    res = await httpReq('GET', '/api/admin/usuarios', { token: tokAsociado });
    check(`asociado -> 403 (fue ${res.status})`, res.status === 403);

    // Manipulacion de URL/IDs sin permiso: el guard responde antes que el recurso.
    res = await httpReq('GET', '/api/admin/accesos/999999/permisos', { token: tokUsuario });
    check(`usuario a URL admin inexistente -> 403 (fue ${res.status})`, res.status === 403);
    res = await httpReq('POST', '/api/admin/accesos', {
        token: tokUsuario,
        body: { usuarios: [idUsuario], funcionalidad_id: 1, tipo_acceso: 'permanente', permisos: [] }
    });
    check(`usuario intenta concederse acceso -> 403 (fue ${res.status})`, res.status === 403);

    // C-P2-2 en vivo: permiso inexistente -> 400
    const [fAdm] = await pool.execute(`SELECT id FROM funcionalidades WHERE codigo = 'administracion'`);
    const [pUsuariosRead] = await pool.execute(`SELECT id FROM permisos WHERE codigo = 'usuarios.read'`);
    const [pGatewayRead] = await pool.execute(`SELECT id FROM permisos WHERE codigo = 'notificaciones.gateway.read'`);
    res = await httpReq('POST', '/api/admin/accesos', {
        token: adminToken,
        body: { usuarios: [idUsuario], funcionalidad_id: fAdm[0].id, tipo_acceso: 'permanente', permisos: [999999999] }
    });
    check(`C-P2-2 permiso inexistente -> 400 (fue ${res.status})`, res.status === 400 && /inexistentes/i.test(res.json.error || ''));

    // Concesion directa especifica (usuario_funcionalidades + acceso_permisos)
    res = await httpReq('POST', '/api/admin/accesos', {
        token: adminToken,
        body: { usuarios: [idUsuario], funcionalidad_id: fAdm[0].id, tipo_acceso: 'permanente', permisos: [pUsuariosRead[0].id] }
    });
    check(`admin concede acceso directo -> 201 (fue ${res.status})`, res.status === 201);
    res = await httpReq('GET', '/api/admin/usuarios', { token: tokUsuario });
    check(`usuario con permiso especifico -> 200 (fue ${res.status})`, res.status === 200);

    // Puerta doble Gateway: funcionalidad OK, permiso gateway ausente -> 403
    res = await httpReq('GET', '/api/admin/notificaciones/gateway/dispositivos', { token: tokUsuario });
    check(`gateway sin permiso gateway -> 403 (fue ${res.status}, permiso=${res.json && res.json.permiso})`,
        res.status === 403 && res.json && res.json.permiso === 'notificaciones.gateway.read');
    res = await httpReq('GET', '/api/admin/notificaciones/gateway/dispositivos', { token: adminToken });
    check(`admin gateway -> 200 (fue ${res.status})`, res.status === 200);

    // Ampliar la concesion con gateway.read via PUT
    const [accRows] = await pool.execute(
        `SELECT id FROM usuario_funcionalidades WHERE usuario_id = ? AND estado = 'activo' ORDER BY id DESC LIMIT 1`, [idUsuario]);
    const accesoId = accRows[0].id;
    res = await httpReq('PUT', `/api/admin/accesos/${accesoId}`, {
        token: adminToken,
        body: { tipo_acceso: 'permanente', fecha_inicio: null, fecha_fin: null, permisos: [pUsuariosRead[0].id, pGatewayRead[0].id] }
    });
    check(`PUT accesos con gateway.read -> 200 (fue ${res.status})`, res.status === 200);
    res = await httpReq('GET', '/api/admin/notificaciones/gateway/dispositivos', { token: tokUsuario });
    check(`gateway con permiso -> 200 (fue ${res.status})`, res.status === 200);

    // Revocacion: efecto inmediato con tokens ya emitidos (guards consultan BD)
    res = await httpReq('PUT', `/api/admin/accesos/${accesoId}/revocar`, { token: adminToken, body: {} });
    check(`admin revoca acceso -> 200 (fue ${res.status})`, res.status === 200);
    res = await httpReq('GET', '/api/admin/usuarios', { token: tokUsuario });
    check(`tras revocar -> 403 (fue ${res.status})`, res.status === 403);
    res = await httpReq('GET', '/api/admin/notificaciones/gateway/dispositivos', { token: tokUsuario });
    check(`tras revocar gateway -> 403 (fue ${res.status})`, res.status === 403);

    // Usuario inactivo
    await pool.execute(`UPDATE usuarios SET activo = 0 WHERE id = ?`, [idAsociado]);
    res = await httpReq('POST', '/api/login', { body: { usuario: 'asociado_sintetico', password: 'Sintetica-asociado_sintetico-2026!' } });
    check(`login usuario inactivo -> 403 (fue ${res.status})`, res.status === 403);
    res = await httpReq('GET', '/api/admin/usuarios', { token: tokAsociado });
    check(`token de usuario desactivado -> 401 (fue ${res.status})`, res.status === 401);

    fs.writeFileSync(path.join(LOG_DIR, 'f107_rbac_http.txt'),
        ['F107 cierre RBAC HTTP', ...evidence, 'RESULTADO: PASS'].join('\n') + '\n', 'utf8');
    console.log('\n=== F107 RBAC HTTP: PASS ===');
}

(async () => {
    let failed = null;
    try { await main(); } catch (e) { failed = e; console.error('F107 HTTP FALLO:', e.message); }
    try { if (serverProc) serverProc.kill(); } catch (e) { /* noop */ }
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
    console.log('=== F107 RBAC HTTP APROBADO ===');
})();
