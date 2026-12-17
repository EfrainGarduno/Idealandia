'use strict';
process.env.NODE_ENV = 'test';

/*
 * Fase 10.8 (host): migracion 009_solicitudes_asociado + flujo HTTP real de
 * Asociados contra server.js, en MySQL 8.0 efimero propio (datadir nuevo
 * 'f108asocmysql', puerto 33412, nunca 3306), BD
 * gateway_f108_asociado_test. Guardas F9.3 + @@port/DATABASE()/@@datadir.
 * Aplica 000->009 dos veces desde BD vacia (idempotencia), verifica las 5
 * tablas/FK/semilla 999, y ejerce el flujo completo en sintesis: catalogo,
 * registro (servicio de catalogo y 999), verificacion de correo por token,
 * admin lista/detalle, mas-informacion + portal del candidato, autorizar y
 * rechazar. Usuarios 100% sinteticos. Cero SMS, cero dispositivos reales,
 * cero envio de correo real (los fallos SMTP se toleran por diseno).
 */

const assert = require('assert');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');
const { resolveDisposablePort, verifyServerIdentity } = require('./isolationGuard');

process.env.GW_F108_DB_PORT = process.env.GW_F108_DB_PORT || '33412';
const PORT = resolveDisposablePort('GW_F108_DB_PORT', process.env.GW_F108_DB_PORT);
const DB_NAME = 'gateway_f108_asociado_test';
const DB_USER = 'f108asoc';
const DB_PASSWORD = 'F108_Asoc_Sintetica_2026';
const DATA_DIR = path.join(os.tmpdir(), 'opencode-f108asocmysql-data');
const MYSQLD = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const MYSQLADMIN = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqladmin.exe';
const LOG_DIR = path.join(__dirname, 'fase10_8', 'logs');
const MIG_DIR = path.join(__dirname, '..', 'migrations');
const HTTP_PORT = 33914;
const AUTH_SECRET = 'secreto-sintetico-f108-asoc-no-real';
const MIGRATIONS = ['000_rbac_nucleo.sql', '001_notificaciones_multicanal.sql', '002_sms_gateway.sql',
    '003_sms_gateway_pull_concurrency.sql', '004_sms_gateway_card_id.sql', '005_sms_gateway_dispatch_auth.sql',
    '006_sms_gateway_enrolamientos_pendientes.sql', '007_sms_gateway_entrega_fallida.sql',
    '008_sms_gateway_rotacion_secretos.sql', '009_solicitudes_asociado.sql'];

if (PORT === 3306 || DB_NAME === 'idealandia_dev' || !DATA_DIR.includes('f108asocmysql')) {
    console.error('ABORTADO: destino no desechable F108.');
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
    assert.strictEqual(entries.length, 10, `manifiesto: ${entries.length} entradas (esperado 10)`);
    for (const line of entries) {
        const [hash, name] = line.split(/  +/);
        const actual = crypto.createHash('sha256')
            .update(fs.readFileSync(path.join(MIG_DIR, name))).digest('hex').toUpperCase();
        assert.strictEqual(actual, hash, `checksum no coincide: ${name}`);
    }
    log('manifiesto OK: 10 ficheros verificados');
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
        for (const stmt of migrationStatements(file)) { await conn.query(stmt); executed++; }
    } catch (e) {
        conn.release();
        throw new Error(`${file} fallo en sentencia ${executed + 1}: ${e.code || ''} ${e.message}`);
    }
    conn.release();
    return executed;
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

async function scalar(sql, params = []) {
    const [rows] = await pool.execute(sql, params);
    return Number(rows[0].n);
}

async function main() {
    assert.ok(fs.existsSync(MYSQLD) && fs.existsSync(MYSQLADMIN), 'binarios MySQL 8.0 no encontrados');
    verifyManifest();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    await execFileP(MYSQLD, ['--initialize-insecure', `--datadir=${DATA_DIR}`, '--basedir=C:\\Program Files\\MySQL\\MySQL Server 8.0']);
    mysqldProc = spawn(MYSQLD, [
        `--datadir=${DATA_DIR}`, `--port=${PORT}`, '--bind-address=127.0.0.1',
        '--mysqlx=OFF', `--pid-file=${path.join(DATA_DIR, 'f108.pid')}`
    ], { stdio: 'ignore' });
    await waitForMysql();
    const [ver] = await rootConn.query('SELECT VERSION() AS v');
    log(`MySQL desechable ${ver[0].v} puerto=${PORT}`);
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
    assert.ok(String(dd[0].d).includes('f108asocmysql'), `@@datadir inesperado: ${dd[0].d}`);

    // --- 000->009 dos veces desde vacia (idempotencia) ---
    for (let pass = 1; pass <= 2; pass++) {
        let total = 0;
        for (const f of MIGRATIONS) total += await applyFileStrict(f);
        log(`pasada ${pass}: 000-009 sin errores (${total} sentencias)`);
    }
    const n999 = await scalar(`SELECT COUNT(*) AS n FROM servicios WHERE id = 999 AND nombre = 'Otros' AND activo = 1`);
    check(`semilla contractual 999 'Otros' exactamente 1 tras x2 (${n999})`, n999 === 1);
    const fkN = await scalar(
        `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS
          WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME IN
            ('solicitudes_asociado','historial_solicitudes_asociado','verificaciones_correo','tokens_solicitud_asociado')`);
    check(`FKs del subsistema = 7 (${fkN})`, fkN === 7);
    const colsSol = await scalar(
        `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'solicitudes_asociado' AND COLUMN_NAME IN
            ('id','usuario_id','servicio_id','descripcion_servicio','nombre_servicio_otro','estatus',
             'observaciones','usuario_revisor_id','fecha_solicitud','fecha_actualizacion')`);
    check(`columnas solicitudes_asociado = 10 (${colsSol})`, colsSol === 10);
    const colCreado = await scalar(
        `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'verificaciones_correo' AND COLUMN_NAME = 'creado_en'`);
    check(`verificaciones_correo.creado_en existe (${colCreado})`, colCreado === 1);

    // FK en accion: servicio inexistente rechazado antes de tocar datos
    let fkRejected = false;
    try {
        await pool.execute(
            `INSERT INTO solicitudes_asociado (usuario_id, servicio_id, descripcion_servicio)
             VALUES (999999999, 999, 'Texto sintetico de prueba suficiente')`);
    } catch (e) { fkRejected = /a foreign key constraint fails/i.test(e.message); }
    check('FK usuario inexistente rechaza INSERT en solicitudes_asociado', fkRejected);

    // Servicio de catalogo sintetico (los 8 reales son dato del propietario)
    const [insServ] = await pool.execute(
        `INSERT INTO servicios (nombre, descripcion, activo) VALUES ('Clases sinteticas', 'Servicio sintetico F108', 1)`);
    const servicioSynthId = insServ.insertId;
    log(`servicio sintetico de catalogo id=${servicioSynthId}`);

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
    check('server.js escuchando contra BD 000-009', srvOut.includes('Server listening'));

    // Admin sintetico directo (rol administrador de la 000)
    const adminPass = 'Sintetica-Admin1!';
    const adminHash = await bcrypt.hash(adminPass, 10);
    const [insAdm] = await pool.execute(
        `INSERT INTO usuarios (usuario, password_hash, nombre, telefono, email, activo)
         VALUES ('admin_sintetico', ?, 'Admin Sintetico', '+524421234567', 'admin_sintetico@test.local', 1)`,
        [adminHash]);
    const adminId = insAdm.insertId;
    await pool.execute(
        `INSERT INTO usuario_roles (usuario_id, rol_id)
         SELECT ?, id FROM roles WHERE nombre = 'administrador'`, [adminId]);

    // --- Catalogo ---
    let res = await httpReq('GET', '/api/servicios');
    check(`GET /api/servicios (fue ${res.status})`, res.status === 200 && Array.isArray(res.json));
    const lista = res.json;
    check('999 al final del catalogo (CASE WHEN id=999 THEN 1)', lista[lista.length - 1].id === 999);
    check('servicio sintetico visible en catalogo', lista.some((s) => s.id === servicioSynthId));

    const registroAsociado = async (usuario, extra) => httpReq('POST', '/api/register', {
        body: Object.assign({
            usuario, password: 'Sintetica1!', 'password-rep': 'Sintetica1!',
            nombre: `Sintetico ${usuario}`, correo: `${usuario}@test.local`,
            telefono: '+524421234567', tipo_registro: 'asociado'
        }, extra)
    });

    // --- Registro A: servicio de catalogo ---
    res = await registroAsociado('asoc_a_sintetico', {
        servicio_id: servicioSynthId,
        descripcion_servicio: 'Descripcion sintetica del servicio del asociado A con detalle suficiente.'
    });
    check(`registro asociado A -> 201 (fue ${res.status}: ${res.raw.slice(0, 160)})`, res.status === 201);
    const [aRows] = await pool.execute(`SELECT id, activo FROM usuarios WHERE usuario = 'asoc_a_sintetico'`);
    const aUserId = aRows[0].id;
    check('usuario A inactivo tras registro (activo=0)', Number(aRows[0].activo) === 0);
    const [solA] = await pool.execute(`SELECT * FROM solicitudes_asociado WHERE usuario_id = ?`, [aUserId]);
    check('solicitud A creada por_aprobar con servicio de catalogo',
        solA.length === 1 && solA[0].estatus === 'por_aprobar'
        && Number(solA[0].servicio_id) === servicioSynthId && solA[0].nombre_servicio_otro === null);
    const solAId = solA[0].id;
    const [histA1] = await pool.execute(`SELECT * FROM historial_solicitudes_asociado WHERE solicitud_id = ?`, [solAId]);
    check('historial inicial A (1 fila, anterior NULL -> por_aprobar)',
        histA1.length === 1 && histA1[0].estatus_anterior === null && histA1[0].estatus_nuevo === 'por_aprobar');
    const [verA] = await pool.execute(`SELECT * FROM verificaciones_correo WHERE usuario_id = ?`, [aUserId]);
    const diffMin = (new Date(verA[0].expira_en).getTime() - new Date(verA[0].creado_en).getTime()) / 60000;
    check(`token verificacion A: usado=0 y vigencia ~10 min (${diffMin.toFixed(1)})`,
        verA.length === 1 && Number(verA[0].usado) === 0 && diffMin >= 9 && diffMin <= 11);

    // --- Registro B: servicio 999 Otros ---
    res = await registroAsociado('asoc_b_sintetico', {
        telefono: '+524429876543',
        servicio_id: 999, servicio_otro: 'Servicio sintetico personalizado',
        descripcion_servicio: 'Descripcion sintetica del servicio del asociado B con detalle suficiente.'
    });
    check(`registro asociado B (999) -> 201 (fue ${res.status}: ${res.raw.slice(0, 160)})`, res.status === 201);
    const [bRows] = await pool.execute(`SELECT id FROM usuarios WHERE usuario = 'asoc_b_sintetico'`);
    const bUserId = bRows[0].id;
    const [solB] = await pool.execute(`SELECT * FROM solicitudes_asociado WHERE usuario_id = ?`, [bUserId]);
    check('solicitud B guarda nombre_servicio_otro',
        solB.length === 1 && solB[0].nombre_servicio_otro === 'Servicio sintetico personalizado');
    const solBId = solB[0].id;

    // --- Registro con servicio inexistente -> 400 (validacion previa a FK) ---
    res = await registroAsociado('asoc_malo_sintetico', {
        servicio_id: 999999,
        descripcion_servicio: 'Descripcion sintetica que no debe prosperar nunca jamas.'
    });
    check(`registro con servicio_id inexistente -> 400 (fue ${res.status})`, res.status === 400);

    // --- Verificacion de correo A con token sintetico conocido ---
    const knownToken = crypto.randomBytes(32).toString('hex');
    const knownHash = crypto.createHash('sha256').update(knownToken).digest('hex');
    await pool.execute(
        `INSERT INTO verificaciones_correo (usuario_id, token_hash, expira_en)
         VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE))`, [aUserId, knownHash]);
    res = await httpReq('GET', `/api/asociados/verificar-correo/${knownToken}`);
    check(`verificar-correo A -> 200 (fue ${res.status})`, res.status === 200 && res.json.validado === true);
    res = await httpReq('GET', `/api/asociados/verificar-correo/${knownToken}`);
    check(`reuso de token de verificacion -> 400 (fue ${res.status})`, res.status === 400);

    // --- Admin: login y listados (el handler que motivaba la fase) ---
    res = await httpReq('POST', '/api/login', { body: { usuario: 'admin_sintetico', password: adminPass } });
    check(`login admin -> 200 (fue ${res.status})`, res.status === 200 && Boolean(res.json.token));
    const adminToken = res.json.token;

    res = await httpReq('GET', '/api/admin/usuarios', { token: adminToken });
    const filaA = res.status === 200 ? res.json.find((u) => Number(u.id) === Number(aUserId)) : null;
    check(`GET /api/admin/usuarios 200 con estatus de solicitud A (fue ${res.status})`,
        res.status === 200 && filaA && filaA.solicitud_asociado_estatus === 'por_aprobar');

    res = await httpReq('GET', '/api/admin/asociados', { token: adminToken });
    const listA = res.status === 200 ? res.json.find((s) => Number(s.id) === Number(solAId)) : null;
    const listB = res.status === 200 ? res.json.find((s) => Number(s.id) === Number(solBId)) : null;
    check(`GET /api/admin/asociados 200 (fue ${res.status})`, res.status === 200);
    check('correo_validado A=1 (tras verificar) y B=0',
        listA && Number(listA.correo_validado) === 1 && listB && Number(listB.correo_validado) === 0);

    // --- Mas informacion + portal del candidato ---
    res = await httpReq('POST', `/api/admin/asociados/${solAId}/mas-informacion`, {
        token: adminToken, body: { observaciones: 'Aclara tu experiencia sintetica con detalle adicional.' }
    });
    check(`mas-informacion A -> 200 (fue ${res.status}, emailSent=${res.json && res.json.emailSent})`, res.status === 200);
    const [tokRows] = await pool.execute(
        `SELECT token_hash FROM tokens_solicitud_asociado WHERE solicitud_id = ? AND usado = 0 ORDER BY id DESC LIMIT 1`,
        [solAId]);
    check('token de portal creado en BD', tokRows.length === 1);
    const portalToken = tokRows[0].token_hash;

    res = await httpReq('GET', `/api/asociados/solicitud/${portalToken}`);
    check(`portal candidato GET -> 200 mas_informacion (fue ${res.status})`,
        res.status === 200 && res.json.solicitud.estatus === 'mas_informacion');

    res = await httpReq('POST', '/api/asociados/solicitud/actualizar', {
        body: {
            token: portalToken, servicio_id: servicioSynthId,
            descripcion_servicio: 'Descripcion actualizada en portal con detalle adicional suficiente.'
        }
    });
    check(`portal actualizar -> 200 (fue ${res.status})`, res.status === 200);
    res = await httpReq('POST', '/api/asociados/solicitud/actualizar', {
        body: {
            token: portalToken, servicio_id: servicioSynthId,
            descripcion_servicio: 'Intento de reuso del token de portal ya consumido aqui.'
        }
    });
    check(`reuso token portal -> 400 (fue ${res.status})`, res.status === 400);
    const [solAtras] = await pool.execute(`SELECT estatus FROM solicitudes_asociado WHERE id = ?`, [solAId]);
    check('solicitud A vuelve a por_aprobar tras portal', solAtras[0].estatus === 'por_aprobar');

    // --- Autorizar A ---
    res = await httpReq('POST', `/api/admin/asociados/${solAId}/autorizar`, { token: adminToken, body: {} });
    check(`autorizar A -> 200 (fue ${res.status}, emailSent=${res.json && res.json.emailSent})`, res.status === 200);
    const [aTras] = await pool.execute(`SELECT activo FROM usuarios WHERE id = ?`, [aUserId]);
    const [solAaut] = await pool.execute(`SELECT estatus FROM solicitudes_asociado WHERE id = ?`, [solAId]);
    check('tras autorizar: usuario activo=1 y solicitud autorizado',
        Number(aTras[0].activo) === 1 && solAaut[0].estatus === 'autorizado');

    // --- Rechazar B ---
    res = await httpReq('POST', `/api/admin/asociados/${solBId}/rechazar`, {
        token: adminToken, body: { observaciones: 'Motivo sintetico de rechazo F108.' }
    });
    check(`rechazar B -> 200 (fue ${res.status})`, res.status === 200);
    const [solBRech] = await pool.execute(`SELECT estatus FROM solicitudes_asociado WHERE id = ?`, [solBId]);
    const [verB] = await pool.execute(`SELECT usado FROM verificaciones_correo WHERE usuario_id = ?`, [bUserId]);
    check('tras rechazar: solicitud rechazado y tokens de verificacion invalidados',
        solBRech[0].estatus === 'rechazado' && verB.every((v) => Number(v.usado) === 1));

    // --- Detalle admin A con historial completo ---
    res = await httpReq('GET', `/api/admin/asociados/${solAId}`, { token: adminToken });
    const histN = res.status === 200 ? res.json.historial.length : 0;
    check(`detalle A 200 con historial completo (filas=${histN}, esperado >=5)`,
        res.status === 200 && histN >= 5 && res.json.solicitud.usuario_revisor_id != null);

    // RESTRICT: no se puede borrar un servicio con solicitudes
    let restrictOk = false;
    try { await pool.execute(`DELETE FROM servicios WHERE id = ?`, [servicioSynthId]); }
    catch (e) { restrictOk = /a foreign key constraint fails/i.test(e.message); }
    check('FK RESTRICT impide borrar servicio con solicitudes', restrictOk);

    fs.writeFileSync(path.join(LOG_DIR, 'f108_asociados.txt'),
        ['F108 solicitudes_asociado', ...evidence, 'RESULTADO: PASS'].join('\n') + '\n', 'utf8');
    console.log('\n=== F108 ASOCIADOS: PASS ===');
}

(async () => {
    let failed = null;
    try { await main(); } catch (e) { failed = e; console.error('F108 FALLO:', e.message); }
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
    console.log('=== F108 APROBADO ===');
})();
