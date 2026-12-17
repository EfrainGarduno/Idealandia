'use strict';
process.env.NODE_ENV = 'test';

/*
 * Prueba controlada de integracion Notificaciones <-> Gateway SMS
 * (SOLO LECTURA sobre el codigo existente: este harness no modifica ningun
 * modulo funcional, migracion ni configuracion del proyecto; crea un
 * servidor efimero y una BD desechable propios, los destruye al terminar).
 *
 * Entorno: MySQL 8.0 efimero (datadir temporal 'notifgwmysql', puerto 33415,
 * nunca 3306), BD gateway_notifgw_test, migraciones 000-008 (la 009 de
 * Asociados NO interviene en esta prueba). server.js real en HTTP loopback
 * puerto 33915 con SMS_ENABLED=true/SMS_PROVIDER=android_gateway, y una
 * segunda instancia con SMS_ENABLED=false para la prueba negativa de
 * entorno. El "dispositivo" es un cliente HTTP sintetico (enroll -> SIM ->
 * permiso -> pull -> ack -> authorize -> commit -> resultado ENVIADO ->
 * callback ENTREGADO). Cero SMS reales, cero telefono fisico, cero BD
 * existentes. Usuarios/telefonos 100% sinteticos.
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

process.env.GW_NOTIFGW_DB_PORT = process.env.GW_NOTIFGW_DB_PORT || '33415';
const PORT = resolveDisposablePort('GW_NOTIFGW_DB_PORT', process.env.GW_NOTIFGW_DB_PORT);
const DB_NAME = 'gateway_notifgw_test';
const DB_USER = 'notifgw';
const DB_PASSWORD = 'NotifGw_Sintetica_2026';
const DATA_DIR = path.join(os.tmpdir(), 'opencode-notifgwmysql-data');
const MYSQLD = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const MYSQLADMIN = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqladmin.exe';
const LOG_DIR = path.join(__dirname, 'notif_gw_integracion', 'logs');
const MIG_DIR = path.join(__dirname, '..', 'migrations');
const HTTP_PORT = 33915;
const AUTH_SECRET = 'secreto-sintetico-notifgw-no-real';
const MIGRATIONS = ['000_rbac_nucleo.sql', '001_notificaciones_multicanal.sql', '002_sms_gateway.sql',
    '003_sms_gateway_pull_concurrency.sql', '004_sms_gateway_card_id.sql', '005_sms_gateway_dispatch_auth.sql',
    '006_sms_gateway_enrolamientos_pendientes.sql', '007_sms_gateway_entrega_fallida.sql',
    '008_sms_gateway_rotacion_secretos.sql'];
const DESTINO_SMS = '+525512345678';
const ICCID_HASH = crypto.createHash('sha256').update('8901260000000000013NFWSINTETICO').digest('hex');

if (PORT === 3306 || DB_NAME === 'idealandia_dev' || !DATA_DIR.includes('notifgwmysql')) {
    console.error('ABORTADO: destino no desechable NotifGW.');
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

function httpReq(method, p, { token = null, device = null, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const headers = {};
        if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
        if (token) headers.Authorization = `Bearer ${token}`;
        if (device) { headers['X-Gateway-Device-Id'] = device.uuid; headers.Authorization = `Bearer ${device.secret}`; }
        const req = http.request({ host: '127.0.0.1', port: HTTP_PORT, path: p, method, headers }, (res) => {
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

async function waitFor(label, fn, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        last = await fn();
        if (last) return last;
        await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`timeout esperando: ${label}`);
}

function simOk() {
    return {
        simState: 'LOADED', loaded: true, isEmbedded: false, cardId: 12345,
        slotIndex: 0, carrierId: 7, carrier: 'BAIT', displayName: 'BAIT',
        mcc: '334', mnc: '050', mccMnc: '334050', subId: 42,
        iccidHash: ICCID_HASH, iccidAccesible: true
    };
}

async function spawnServer(extraEnv) {
    const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: Object.assign({}, process.env, {
            DB_HOST: '127.0.0.1', DB_PORT: String(PORT), DB_USER, DB_PASSWORD, DB_NAME,
            PORT: String(HTTP_PORT), AUTH_SECRET, NODE_ENV: 'test'
        }, extraEnv),
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.stderr.on('data', (d) => { out += d.toString(); });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && !out.includes('Server listening')) {
        await new Promise((r) => setTimeout(r, 500));
        if (proc.exitCode !== null) break;
    }
    assert.ok(out.includes('Server listening'), `server.js no escucho. Salida: ${out.slice(-800)}`);
    return proc;
}

async function stopServer(proc) {
    if (!proc) return;
    try { proc.kill(); } catch (e) { /* noop */ }
    await new Promise((r) => setTimeout(r, 1200));
}

async function registrarUsuario(usuario) {
    const res = await httpReq('POST', '/api/register', {
        body: {
            usuario, password: 'Sintetica1!', 'password-rep': 'Sintetica1!',
            nombre: `Sintetico ${usuario}`, correo: `${usuario}@test.local`,
            telefono: '+524421234567', tipo_registro: 'usuario'
        }
    });
    assert.strictEqual(res.status, 201, `registro ${usuario}: ${res.status} ${res.raw.slice(0, 200)}`);
    const [rows] = await pool.execute(`SELECT id FROM usuarios WHERE usuario = ?`, [usuario]);
    assert.ok(rows.length === 1, `usuario ${usuario} no persistido`);
    return rows[0].id;
}

async function main() {
    assert.ok(fs.existsSync(MYSQLD) && fs.existsSync(MYSQLADMIN), 'binarios MySQL 8.0 no encontrados');
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    await execFileP(MYSQLD, ['--initialize-insecure', `--datadir=${DATA_DIR}`, '--basedir=C:\\Program Files\\MySQL\\MySQL Server 8.0']);
    mysqldProc = spawn(MYSQLD, [
        `--datadir=${DATA_DIR}`, `--port=${PORT}`, '--bind-address=127.0.0.1',
        '--mysqlx=OFF', `--pid-file=${path.join(DATA_DIR, 'notifgw.pid')}`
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
    assert.ok(String(dd[0].d).includes('notifgwmysql'), `@@datadir inesperado: ${dd[0].d}`);

    let total = 0;
    for (const f of MIGRATIONS) total += await applyFileStrict(f);
    log(`esquema 000-008 aplicado (${total} sentencias, sin 009: Asociados fuera de alcance)`);

    // Admin sintetico (fixture de datos en la BD desechable; sin tocar codigo)
    const adminPass = 'Sintetica-Admin1!';
    const adminHash = await bcrypt.hash(adminPass, 10);
    const [insAdm] = await pool.execute(
        `INSERT INTO usuarios (usuario, password_hash, nombre, telefono, email, activo)
         VALUES ('admin_sintetico', ?, 'Admin Sintetico', '+524421234567', 'admin_sintetico@test.local', 1)`,
        [adminHash]);
    const adminId = insAdm.insertId;
    await pool.execute(
        `INSERT INTO usuario_roles (usuario_id, rol_id) SELECT ?, id FROM roles WHERE nombre = 'administrador'`,
        [adminId]);

    // ===== Instancia 1: SMS habilitado via Gateway Android =====
    serverProc = await spawnServer({ SMS_ENABLED: 'true', SMS_PROVIDER: 'android_gateway' });
    log('server.js escuchando (SMS_ENABLED=true, SMS_PROVIDER=android_gateway)');

    let res = await httpReq('POST', '/api/login', { body: { usuario: 'admin_sintetico', password: adminPass } });
    check(`login admin -> 200 (fue ${res.status})`, res.status === 200 && Boolean(res.json.token));
    const adminToken = res.json.token;

    // --- 2/3. Configuracion en Administracion: canales + plantilla ---
    res = await httpReq('GET', '/api/admin/notificaciones/estado-proveedores', { token: adminToken });
    const smsSt = res.json && res.json.proveedores && res.json.proveedores.sms;
    check(`estado-proveedores sms enabled+configured (providerKey=${smsSt && smsSt.providerKey})`,
        res.status === 200 && smsSt.enabled === true && smsSt.configured === true && smsSt.providerKey === 'android_gateway');

    res = await httpReq('GET', '/api/admin/notificaciones/eventos', { token: adminToken });
    const evList = (res.json && res.json.eventos) || [];
    const ev = evList.find((e) => e.codigo === 'usuario_registrado');
    check(`evento usuario_registrado en catalogo admin (id=${ev && ev.id}, activo=${ev && ev.activo})`,
        res.status === 200 && Boolean(ev) && Number(ev.activo) === 1);
    check(`canal sms inicia inactivo por semilla (canales.sms=${ev.canales.sms})`, Number(ev.canales.sms) === 0);
    const eventoId = ev.id;

    res = await httpReq('PATCH', `/api/admin/notificaciones/eventos/${eventoId}/canales/sms`, {
        token: adminToken, body: { activo: true }
    });
    check(`PATCH canal sms activo=true -> 200 (fue ${res.status})`, res.status === 200);

    res = await httpReq('PUT', `/api/admin/notificaciones/plantillas/${eventoId}/sms`, {
        token: adminToken,
        body: { cuerpo: 'Idealandia (prueba controlada): nuevo usuario {{usuario}} registrado el {{fecha}}.', activo: true }
    });
    check(`PUT plantilla SMS activa -> 200 (fue ${res.status})`, res.status === 200);

    // --- 4. Destinatario SMS en Administracion ---
    res = await httpReq('POST', '/api/admin/notificaciones/destinatarios', {
        token: adminToken,
        body: { canal: 'sms', nombre_etiqueta: 'Admin sintetico', destino: DESTINO_SMS, recibe_todos_eventos: 1, activo: 1 }
    });
    check(`POST destinatario SMS -> 201 (fue ${res.status}: ${res.raw.slice(0, 160)})`, res.status === 201);
    const destId = res.json.destinatario.id;

    res = await httpReq('GET', '/api/admin/notificaciones/eventos', { token: adminToken });
    const ev2 = res.json.eventos.find((e) => e.codigo === 'usuario_registrado');
    check(`matriz tras configurar: sms=1 y destinatarios_activos.sms>=1 (sms=${ev2.canales.sms}, dest=${ev2.destinatarios_activos.sms})`,
        Number(ev2.canales.sms) === 1 && Number(ev2.destinatarios_activos.sms) >= 1);
    res = await httpReq('GET', `/api/admin/notificaciones/plantillas?evento_id=${eventoId}&canal=sms`, { token: adminToken });
    const tpl = (res.json.plantillas || []).find((p) => p.canal === 'sms');
    check(`plantilla SMS activa en BD (activo=${tpl && tpl.activo})`, tpl && Number(tpl.activo) === 1);

    // --- Dispositivo Gateway sintetico: enrolamiento + SIM + permiso ---
    res = await httpReq('POST', '/api/admin/notificaciones/gateway/dispositivos', {
        token: adminToken, body: { nombre: 'Sintetico Integracion NotifGW' }
    });
    check(`admin crea dispositivo -> 201 (fue ${res.status})`, res.status === 201);
    const disp = res.json.dispositivo;
    const deviceDbId = disp.id;
    const enrollmentToken = disp.enrollment_token;
    assert.ok(enrollmentToken, 'sin enrollment_token en respuesta de creacion');

    res = await httpReq('POST', '/api/gateway/sms/enroll', {
        body: { enrollment_token: enrollmentToken, modelo: 'Synthetic NotifGW', sim: simOk() }
    });
    check(`enroll dispositivo -> 200 (fue ${res.status}: ${res.raw.slice(0, 160)})`, res.status === 200);
    const device = { uuid: res.json.device_uuid || res.json.deviceUuid, secret: res.json.device_secret || res.json.deviceSecret };
    check('enroll devuelve device_uuid + device_secret (una vez)', Boolean(device.uuid && device.secret));

    res = await httpReq('POST', `/api/admin/notificaciones/gateway/dispositivos/${deviceDbId}/validar-sim`, {
        token: adminToken,
        body: { identity_mode: 'ICCID', motivo: 'Validacion sintetica prueba controlada NotifGW', sim: simOk() }
    });
    check(`validar-sim admin -> 200 (fue ${res.status}: ${res.raw.slice(0, 160)})`, res.status === 200);

    res = await httpReq('POST', `/api/admin/sms-gateway/dispositivos/${deviceDbId}/permiso-envio`, {
        token: adminToken,
        body: { send_sms_concedido: true, motivo: 'Permiso sintetico prueba controlada NotifGW' }
    });
    check(`permiso-envio admin -> 200 (fue ${res.status})`, res.status === 200);

    res = await httpReq('POST', '/api/gateway/sms/heartbeat', {
        device, body: { sim: simOk(), send_sms_concedido: true, read_phone_state_concedido: true }
    });
    check(`heartbeat dispositivo sintetico -> 200 (fue ${res.status})`, res.status === 200);

    // --- 1+5. Disparo real del evento y encolado ---
    const histBefore = await scalar(`SELECT COUNT(*) AS n FROM notificaciones_historial`);
    const colaBefore = await scalar(`SELECT COUNT(*) AS n FROM sms_gateway_cola`);
    const posUserId = await registrarUsuario('intgw_usuario_pos');
    log(`usuario positivo registrado id=${posUserId} (el evento se emite tras commit, asincrono)`);

    const histRow = await waitFor('historial sms PENDIENTE del registro positivo', async () => {
        const [rows] = await pool.execute(
            `SELECT * FROM notificaciones_historial
              WHERE evento_codigo = 'usuario_registrado' AND canal = 'sms' AND usuario_disparador_id = ?
              ORDER BY id DESC LIMIT 1`, [posUserId]);
        return rows.length && rows[0].estado === 'PENDIENTE' ? rows[0] : null;
    });
    check(`historial creado PENDIENTE proveedor=${histRow.proveedor}`,
        histRow.proveedor === 'sms_android_gateway' && histRow.destinatario_destino === DESTINO_SMS);

    const colaRow = await waitFor('fila de cola vinculada al historial', async () => {
        const [rows] = await pool.execute(`SELECT * FROM sms_gateway_cola WHERE historial_id = ? LIMIT 1`, [histRow.id]);
        return rows.length ? rows[0] : null;
    });
    const uuid = colaRow.mensaje_uuid;
    check(`encolado Gateway: estado=${colaRow.estado} destino=${colaRow.destinatario_e164}`,
        colaRow.estado === 'PENDIENTE' && colaRow.destinatario_e164 === DESTINO_SMS);
    check('historial.provider_message_id == cola.mensaje_uuid', String(histRow.provider_message_id) === String(uuid));
    check(`cuerpo SMS renderizado con el usuario (contiene intgw_usuario_pos)`,
        String(colaRow.cuerpo_sms).includes('intgw_usuario_pos'));
    check(`historial.mensaje_resumen renderizado`, String(histRow.mensaje_resumen).includes('intgw_usuario_pos'));
    log(`conteos tras positivo: historial ${histBefore}->${histBefore + 1}, cola ${colaBefore}->${colaBefore + 1} (uuid=${uuid})`);

    // --- 6. Transporte simulado: pull/ack/authorize/commit/resultado ---
    res = await httpReq('POST', '/api/gateway/sms/pull', { device, body: { limit: 5, sim: simOk() } });
    const pulled = res.json && (res.json.mensajes || []);
    const m = pulled.find((x) => x.mensaje_uuid === uuid);
    check(`pull del dispositivo reclama el mensaje (fue ${res.status}, lease=${m ? 'si' : 'no'})`,
        res.status === 200 && Boolean(m && m.lease_token));
    const leaseToken = m.lease_token;

    res = await httpReq('POST', `/api/gateway/sms/${uuid}/ack`, { device, body: { lease_token: leaseToken, sim: simOk() } });
    check(`ack -> EN_PROCESO (fue ${res.status}: ${res.raw.slice(0, 140)})`,
        res.status === 200 && res.json.estado === 'EN_PROCESO');

    res = await httpReq('POST', `/api/gateway/sms/${uuid}/authorize-dispatch`, { device, body: {} });
    check(`authorize-dispatch -> 200 (fue ${res.status})`, res.status === 200 && Boolean(res.json.dispatch_auth_token));
    const dispatchAuthToken = res.json.dispatch_auth_token;

    res = await httpReq('POST', `/api/gateway/sms/${uuid}/commit-dispatch`, {
        device, body: { dispatch_auth_token: dispatchAuthToken }
    });
    check(`commit-dispatch -> 200 (fue ${res.status})`, res.status === 200);

    res = await httpReq('POST', `/api/gateway/sms/${uuid}/resultado`, {
        device, body: { lease_token: leaseToken, estado: 'ENVIADO', sub_id_usado: 42, carrier_result_code: 0 }
    });
    check(`resultado ENVIADO (transporte simulado) -> 200 (fue ${res.status}: ${res.raw.slice(0, 160)})`,
        res.status === 200 && res.json.estado === 'ENVIADO');

    // --- 7. Callback sintetico de entrega ---
    res = await httpReq('POST', `/api/gateway/sms/${uuid}/resultado`, {
        device, body: { lease_token: leaseToken, estado: 'ENTREGADO', carrier_result_code: 0 }
    });
    check(`callback ENTREGADO -> 200 (fue ${res.status}: ${res.raw.slice(0, 160)})`,
        res.status === 200 && res.json.estado === 'ENTREGADO');

    const [colaFin] = await pool.execute(`SELECT estado, entregado_at, sub_id_usado FROM sms_gateway_cola WHERE mensaje_uuid = ?`, [uuid]);
    check(`cola final ENTREGADO con entregado_at (sub_id=${colaFin[0].sub_id_usado})`,
        colaFin[0].estado === 'ENTREGADO' && colaFin[0].entregado_at != null && Number(colaFin[0].sub_id_usado) === 42);
    const [histFin] = await pool.execute(`SELECT estado, entregado_at, detalle_respuesta FROM notificaciones_historial WHERE id = ?`, [histRow.id]);
    check(`historial final ENTREGADO con entregado_at (detalle: ${String(histFin[0].detalle_respuesta).slice(0, 90)})`,
        histFin[0].estado === 'ENTREGADO' && histFin[0].entregado_at != null);
    const [aud] = await pool.execute(
        `SELECT evento_tipo FROM sms_gateway_auditoria WHERE mensaje_uuid = ? ORDER BY id ASC`, [uuid]);
    const audTipos = aud.map((a) => a.evento_tipo);
    check(`auditoria Gateway contiene COLA_ENVIADO y COLA_ENTREGADO (${audTipos.join(',')})`,
        audTipos.includes('COLA_ENVIADO') && audTipos.includes('COLA_ENTREGADO'));

    // ===== NEGATIVA 1: canal inactivo =====
    res = await httpReq('PATCH', `/api/admin/notificaciones/eventos/${eventoId}/canales/sms`, {
        token: adminToken, body: { activo: false }
    });
    assert.strictEqual(res.status, 200, `desactivar canal sms: ${res.status}`);
    const hN1 = await scalar(`SELECT COUNT(*) AS n FROM notificaciones_historial`);
    const cN1 = await scalar(`SELECT COUNT(*) AS n FROM sms_gateway_cola`);
    await registrarUsuario('intgw_usuario_sincanal');
    await new Promise((r) => setTimeout(r, 4000));
    check('canal inactivo: sin historial nuevo y sin encolado',
        (await scalar(`SELECT COUNT(*) AS n FROM notificaciones_historial`)) === hN1
        && (await scalar(`SELECT COUNT(*) AS n FROM sms_gateway_cola`)) === cN1);
    res = await httpReq('PATCH', `/api/admin/notificaciones/eventos/${eventoId}/canales/sms`, {
        token: adminToken, body: { activo: true }
    });
    check(`canal sms reactivado -> 200 (fue ${res.status})`, res.status === 200);

    // ===== NEGATIVA 2: plantilla ausente =====
    await pool.execute(`DELETE FROM notificaciones_plantillas WHERE evento_id = ? AND canal = 'sms'`, [eventoId]);
    const cN2 = await scalar(`SELECT COUNT(*) AS n FROM sms_gateway_cola`);
    const neg2UserId = await registrarUsuario('intgw_usuario_sinplantilla');
    const omitRow = await waitFor('historial OMITIDO por plantilla ausente', async () => {
        const [rows] = await pool.execute(
            `SELECT * FROM notificaciones_historial
              WHERE evento_codigo = 'usuario_registrado' AND canal = 'sms' AND usuario_disparador_id = ?
              ORDER BY id DESC LIMIT 1`, [neg2UserId]);
        return rows.length ? rows[0] : null;
    });
    check(`plantilla ausente -> historial OMITIDO/${omitRow.error_codigo} destino=${omitRow.destinatario_destino}`,
        omitRow.estado === 'OMITIDO' && omitRow.error_codigo === 'TEMPLATE_INACTIVE_OR_MISSING'
        && omitRow.destinatario_destino === 'SIN_PLANTILLA');
    check('plantilla ausente: sin encolado en Gateway',
        (await scalar(`SELECT COUNT(*) AS n FROM sms_gateway_cola`)) === cN2);
    res = await httpReq('PUT', `/api/admin/notificaciones/plantillas/${eventoId}/sms`, {
        token: adminToken,
        body: { cuerpo: 'Idealandia (prueba controlada): nuevo usuario {{usuario}} registrado el {{fecha}}.', activo: true }
    });
    check(`plantilla restaurada via admin -> 200 (fue ${res.status})`, res.status === 200);

    await stopServer(serverProc);
    serverProc = null;

    // ===== NEGATIVA 3: SMS_ENABLED=false (misma BD desechable, instancia nueva) =====
    serverProc = await spawnServer({ SMS_ENABLED: 'false', SMS_PROVIDER: 'android_gateway' });
    log('server.js reiniciado con SMS_ENABLED=false sobre la misma BD desechable');
    res = await httpReq('POST', '/api/login', { body: { usuario: 'admin_sintetico', password: adminPass } });
    assert.strictEqual(res.status, 200, `re-login fase B: ${res.status}`);
    const tokenB = res.json.token;
    res = await httpReq('GET', '/api/admin/notificaciones/estado-proveedores', { token: tokenB });
    const smsOff = res.json.proveedores.sms;
    check(`SMS_ENABLED=false: estado enabled=${smsOff.enabled} configured=${smsOff.configured}`,
        smsOff.enabled === false && smsOff.configured === false);

    const cN3 = await scalar(`SELECT COUNT(*) AS n FROM sms_gateway_cola`);
    const neg3UserId = await registrarUsuario('intgw_usuario_smsoff');
    const offRow = await waitFor('historial OMITIDO por SMS_ENABLED=false', async () => {
        const [rows] = await pool.execute(
            `SELECT * FROM notificaciones_historial
              WHERE evento_codigo = 'usuario_registrado' AND canal = 'sms' AND usuario_disparador_id = ?
              ORDER BY id DESC LIMIT 1`, [neg3UserId]);
        return rows.length ? rows[0] : null;
    });
    check(`SMS_ENABLED=false -> historial OMITIDO/${offRow.error_codigo} proveedor=${offRow.proveedor}`,
        offRow.estado === 'OMITIDO' && offRow.error_codigo === 'PROVIDER_DISABLED');
    check('SMS_ENABLED=false: sin encolado en Gateway',
        (await scalar(`SELECT COUNT(*) AS n FROM sms_gateway_cola`)) === cN3);

    await stopServer(serverProc);
    serverProc = null;

    fs.writeFileSync(path.join(LOG_DIR, 'integracion_notif_gw.txt'),
        ['Prueba controlada Notificaciones <-> Gateway SMS', ...evidence, 'RESULTADO: PASS'].join('\n') + '\n', 'utf8');
    console.log('\n=== INTEGRACION NOTIF<->GW SMS: PASS ===');
}

(async () => {
    let failed = null;
    try { await main(); } catch (e) { failed = e; console.error('FALLO:', e.message); }
    try { await stopServer(serverProc); } catch (e) { /* noop */ }
    serverProc = null;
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
    console.log('=== APROBADO ===');
})();
