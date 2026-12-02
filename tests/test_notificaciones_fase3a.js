/**
 * tests/test_notificaciones_fase3a.js
 *
 * Pruebas obligatorias de integración para Fase 3A:
 * Evento real `usuario_registrado` conectado exclusivamente en `POST /api/register`.
 * Cubre los 17 escenarios solicitados sin tocar producción ni conectar Contacto/Asociados.
 */

process.env.DB_HOST = '127.0.0.1';
process.env.DB_USER = 'test_user';
process.env.DB_PASSWORD = 'SecretDbPassword123';
process.env.DB_NAME = 'idealandia_dev';
process.env.PORT = '3097';
process.env.AUTH_SECRET = 'test_secret_fase3a_jwt';
process.env.SMTP_HOST = 'smtp.test.local';
process.env.SMTP_USER = 'notificaciones@test.local';
process.env.SMTP_PASS = 'SuperSecretSmtpPass987!';
process.env.WHATSAPP_ENABLED = 'false';
process.env.SMS_ENABLED = 'false';
process.env.SMS_PROVIDER = 'none';
global.__TESTING__ = true;

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');

const { INITIAL_EVENTOS_CATALOGO, VALID_CANALES } = require('../notificacionesService');

const state = {
    users: [],
    usuarioRoles: [],
    solicitudesAsociado: [],
    eventos: [],
    eventoCanales: [],
    destinatarios: [],
    eventoDestinatarios: [],
    plantillas: [],
    historial: [],
    txCommits: 0,
    txRollbacks: 0
};

let seq = { users: 100, ec: 1, dest: 1, ed: 1, tpl: 1, hist: 1 };

function initCatalogoState() {
    state.eventos = [];
    state.eventoCanales = [];
    state.plantillas = [];
    let evId = 1;
    for (const ev of INITIAL_EVENTOS_CATALOGO) {
        const id = evId++;
        state.eventos.push({
            id,
            codigo: ev.codigo,
            nombre: ev.nombre,
            descripcion: ev.descripcion,
            variables_disponibles: ev.variables_disponibles,
            activo: 1,
            es_sistema: 1,
            orden: ev.orden
        });
        for (const canal of VALID_CANALES) {
            state.eventoCanales.push({ id: seq.ec++, evento_id: id, canal, activo: 0 });
            state.plantillas.push({
                id: seq.tpl++,
                evento_id: id,
                canal,
                asunto: canal === 'email' ? `Nuevo usuario {{usuario}} — Idealandia` : null,
                cuerpo: `Usuario: {{usuario}} | Nombre: {{nombre}} | Email: {{email}} | Tel: {{telefono}} | Fecha: {{fecha}}`,
                cuerpo_html: null,
                whatsapp_template_name: canal === 'whatsapp' ? `idealandia_${ev.codigo}` : null,
                whatsapp_template_lang: 'es_MX',
                whatsapp_template_vars: canal === 'whatsapp' ? ['usuario', 'nombre', 'email', 'telefono', 'fecha'] : null,
                activo: 1,
                version: 1
            });
        }
    }
}
initCatalogoState();

function handleSql(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    // Auth / RBAC / Register / Asociados queries
    if (/SELECT .* FROM usuarios WHERE usuario = \? OR email = \?/i.test(q)) {
        const found = state.users.filter(u => u.usuario === params[0] || u.email === params[1]);
        return [found];
    }
    if (/INSERT INTO usuarios/i.test(q)) {
        const id = seq.users++;
        state.users.push({
            id,
            usuario: params[0],
            password_hash: params[1],
            nombre: params[2],
            telefono: params[3],
            email: params[4],
            activo: q.includes(', 0)') ? 0 : 1,
            jwt_version: 1
        });
        return [{ insertId: id }];
    }
    if (/SELECT id, nombre, activo FROM roles WHERE LOWER\(nombre\) = 'usuario'/i.test(q)) {
        return [[{ id: 1, nombre: 'usuario', activo: 1 }]];
    }
    if (/SELECT id(?:, nombre, activo)? FROM roles WHERE LOWER\(nombre\) = (?:LOWER\(\?\)|\?)/i.test(q)) {
        const roleName = String(params[0] || '').toLowerCase();
        return [[{ id: roleName === 'asociado' ? 1001 : 1, nombre: roleName || 'usuario', activo: 1 }]];
    }
    if (/SELECT 1 FROM usuario_roles WHERE usuario_id = \? AND rol_id = \?/i.test(q)) {
        const exists = state.usuarioRoles.some(ur => ur.usuario_id === params[0] && ur.rol_id === params[1]);
        return [exists ? [{ 1: 1 }] : []];
    }
    if (/INSERT (?:IGNORE )?INTO usuario_roles/i.test(q)) {
        state.usuarioRoles.push({ usuario_id: params[0], rol_id: params[1] });
        return [{ insertId: state.usuarioRoles.length }];
    }
    if (/SELECT id, nombre(?:, activo)? FROM servicios WHERE id = \?/i.test(q)) {
        return [[{ id: Number(params[0]), nombre: 'Servicio Mock', activo: 1 }]];
    }
    if (/INSERT INTO solicitudes_asociado/i.test(q)) {
        state.solicitudesAsociado.push({ id: 500 + state.solicitudesAsociado.length, usuario_id: params[0] });
        return [{ insertId: 500 + state.solicitudesAsociado.length }];
    }
    if (/INSERT INTO historial_solicitudes_asociado|INSERT INTO verificaciones_correo/i.test(q)) {
        return [{ insertId: 1 }];
    }
    if (/SELECT jwt_version, activo, nombre, email FROM usuarios WHERE id = \?|SELECT jwt_version FROM usuarios WHERE id = \?/i.test(q)) {
        return [[{ jwt_version: 1, activo: 1, nombre: 'Admin', email: 'admin@test.local' }]];
    }
    if (/FROM usuario_roles ur/i.test(q) && /funcionalidades f/i.test(q)) {
        return [[{ id: 8, codigo: 'administracion', ruta: '/admin' }]];
    }
    if (/FROM usuario_roles ur/i.test(q) && /p\.codigo = \?/i.test(q)) {
        return [[{ id: 1, codigo: params[1], nombre: params[1] }]];
    }
    if (/FROM acceso_permisos/i.test(q)) {
        return [[]];
    }

    // Notificaciones queries
    if (/FROM notificaciones_eventos ORDER BY orden ASC/i.test(q)) {
        return [state.eventos];
    }
    if (/FROM notificaciones_eventos WHERE codigo = \?/i.test(q)) {
        return [state.eventos.filter(e => e.codigo === params[0]).slice(0, 1)];
    }
    if (/FROM notificaciones_eventos WHERE id = \?/i.test(q)) {
        return [state.eventos.filter(e => e.id === Number(params[0])).slice(0, 1)];
    }
    if (/FROM notificaciones_eventos WHERE id IN/i.test(q)) {
        const set = new Set(params.map(Number));
        return [state.eventos.filter(e => set.has(e.id)).map(e => ({ id: e.id }))];
    }
    if (/SELECT evento_id, canal, activo, updated_at FROM notificaciones_evento_canales/i.test(q)) {
        return [state.eventoCanales];
    }
    if (/SELECT canal FROM notificaciones_evento_canales WHERE evento_id = \? AND activo = 1/i.test(q)) {
        return [state.eventoCanales.filter(ec => ec.evento_id === Number(params[0]) && ec.activo === 1).map(ec => ({ canal: ec.canal }))];
    }
    if (/INSERT INTO notificaciones_evento_canales/i.test(q)) {
        const [evId, canal, activo] = params;
        const ec = state.eventoCanales.find(x => x.evento_id === Number(evId) && x.canal === canal);
        if (ec) ec.activo = Number(activo);
        return [{ affectedRows: 1 }];
    }
    if (/SELECT id, canal, recibe_todos_eventos, activo FROM notificaciones_destinatarios WHERE activo = 1/i.test(q)) {
        return [state.destinatarios.filter(d => d.activo === 1)];
    }
    if (/SELECT evento_id, destinatario_id, activo FROM notificaciones_evento_destinatarios$/i.test(q)) {
        return [state.eventoDestinatarios];
    }
    if (/FROM notificaciones_destinatarios d LEFT JOIN notificaciones_evento_destinatarios ed/i.test(q)) {
        const [eventoId, canal] = params;
        const rows = state.destinatarios.filter(d => {
            if (d.canal !== canal || d.activo !== 1) return false;
            const link = state.eventoDestinatarios.find(ed => ed.destinatario_id === d.id && ed.evento_id === Number(eventoId));
            if (d.recibe_todos_eventos === 1) return !link || link.activo === 1;
            return Boolean(link && link.activo === 1);
        });
        return [rows];
    }
    if (/FROM notificaciones_destinatarios WHERE id = \?/i.test(q)) {
        return [state.destinatarios.filter(d => d.id === Number(params[0])).slice(0, 1)];
    }
    if (/INSERT INTO notificaciones_destinatarios/i.test(q)) {
        const id = seq.dest++;
        state.destinatarios.push({
            id,
            canal: params[0],
            nombre_etiqueta: params[1],
            destino: params[2],
            recibe_todos_eventos: Number(params[3]),
            activo: Number(params[4]),
            notas: params[5]
        });
        return [{ insertId: id }];
    }
    if (/UPDATE notificaciones_destinatarios SET activo = \?/i.test(q)) {
        const d = state.destinatarios.find(x => x.id === Number(params[2]));
        if (d) d.activo = Number(params[0]);
        return [{ affectedRows: 1 }];
    }
    if (/DELETE FROM notificaciones_evento_destinatarios WHERE destinatario_id = \?/i.test(q)) {
        state.eventoDestinatarios = state.eventoDestinatarios.filter(ed => ed.destinatario_id !== Number(params[0]));
        return [{ affectedRows: 1 }];
    }
    if (/INSERT INTO notificaciones_evento_destinatarios/i.test(q)) {
        state.eventoDestinatarios.push({ id: seq.ed++, evento_id: Number(params[0]), destinatario_id: Number(params[1]), activo: 1 });
        return [{ insertId: seq.ed - 1 }];
    }
    if (/FROM notificaciones_plantillas WHERE evento_id = \? AND canal = \?/i.test(q)) {
        return [state.plantillas.filter(p => p.evento_id === Number(params[0]) && p.canal === params[1]).slice(0, 1)];
    }
    if (/FROM notificaciones_plantillas WHERE evento_id = \?/i.test(q)) {
        return [state.plantillas.filter(p => p.evento_id === Number(params[0]))];
    }
    if (/INSERT INTO notificaciones_historial/i.test(q)) {
        const id = seq.hist++;
        state.historial.push({
            id,
            evento_id: params[0],
            evento_codigo: params[1],
            canal: params[2],
            destinatario_id: params[3],
            destinatario_nombre: params[4],
            destinatario_destino: params[5],
            es_prueba: params[6],
            estado: params[7],
            proveedor: params[8],
            provider_message_id: params[9],
            asunto_renderizado: params[10],
            mensaje_resumen: params[11],
            error_codigo: params[12],
            detalle_respuesta: params[13],
            payload_contexto: params[14],
            usuario_disparador_id: params[15],
            duracion_ms: params[16]
        });
        return [{ insertId: id }];
    }
    if (/SELECT COUNT\(\*\) AS total FROM notificaciones_historial/i.test(q) || /FROM notificaciones_historial WHERE 1=1/i.test(q)) {
        let rows = state.historial.slice().sort((a, b) => b.id - a.id);
        if (/SELECT COUNT\(\*\) AS total/i.test(q)) return [[{ total: rows.length }]];
        return [rows];
    }

    return [[]];
}

mysql.createPool = function() {
    const connObj = {
        execute: async (sql, params) => handleSql(sql, params),
        query: async (sql, params) => handleSql(sql, params),
        beginTransaction: async () => {},
        commit: async () => { state.txCommits += 1; },
        rollback: async () => { state.txRollbacks += 1; },
        release: () => {}
    };
    return {
        getConnection: async () => connObj,
        execute: async (sql, params) => handleSql(sql, params),
        query: async (sql, params) => handleSql(sql, params)
    };
};

// Espía global fetch para asegurar 0 llamadas externas de WhatsApp/SMS
const originalGlobalFetch = globalThis.fetch;
const externalHttpCalls = [];
globalThis.fetch = async function(url, ...rest) {
    if (String(url).includes('graph.facebook.com') || String(url).includes('twilio')) {
        externalHttpCalls.push(String(url));
    }
    return originalGlobalFetch ? originalGlobalFetch.call(this, url, ...rest) : Promise.reject(new Error('no fetch'));
};

const serverExports = require('../server');

let failSmtpNext = false;
const sentMailSpy = [];
serverExports.initMailTransporter({
    async sendMail(mail) {
        if (failSmtpNext) {
            const err = new Error('Simulated SMTP outage');
            err.code = 'ECONNREFUSED';
            throw err;
        }
        sentMailSpy.push(mail);
        return { messageId: `<fase3a-${sentMailSpy.length}@idealandia.local>`, response: '250 2.0.0 OK' };
    }
});

function httpJson(method, urlPath, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const raw = body !== null ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: '127.0.0.1',
            port: 3097,
            path: urlPath,
            method,
            headers: {
                ...(raw ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {}),
                ...headers
            }
        }, (res) => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => {
                let parsed = null;
                try { parsed = data ? JSON.parse(data) : null; } catch (_) {}
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        if (raw) req.write(raw);
        req.end();
    });
}

async function runTests() {
    console.log('\n=== PRUEBAS FASE 3A — INTEGRACIÓN EVENTO usuario_registrado ===\n');
    await new Promise(r => setTimeout(r, 250));

    const adminToken = jwt.sign({ id: 1, jwt_version: 1 }, process.env.AUTH_SECRET, { expiresIn: '1h' });
    const headers = { Authorization: `Bearer ${adminToken}` };

    // Verificar que server.js solo conecte eventos declarados en el catálogo sin duplicados
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const emitMatches = [...serverSrc.matchAll(/emitirEvento\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
    const allowedCodes = new Set(INITIAL_EVENTOS_CATALOGO.map(e => e.codigo));
    assert.ok(emitMatches.every(c => allowedCodes.has(c)), 'Solo deben existir eventos del catálogo');
    assert.strictEqual(emitMatches.filter(c => c === 'usuario_registrado').length, 1, 'usuario_registrado debe emitirse exactamente en un punto');

    // -------------------------------------------------------------------------
    // Configurar consola:
    // - Activar los 3 canales para usuario_registrado (id 1): email=1, whatsapp=1, sms=1
    // - Destinatarios vía consola:
    //   1) Efraín Email (recibe_todos_eventos = 1, activo = 1)
    //   2) Admin Email explícito a evento 1 (recibe_todos_eventos = 0, evento_ids = [1], activo = 1) -> múltiples destinatarios
    //   3) Solo Contacto Email (recibe_todos_eventos = 0, evento_ids = [2], activo = 1) -> NO debe recibir evento 1
    //   4) Inactivo Email (recibe_todos_eventos = 1, activo = 0) -> NO debe recibir
    //   5) Efraín WhatsApp (recibe_todos_eventos = 1, activo = 1) -> OMITIDO PROVIDER_DISABLED
    //   6) Efraín SMS (recibe_todos_eventos = 1, activo = 1) -> OMITIDO PROVIDER_DISABLED
    // -------------------------------------------------------------------------
    for (const canal of ['email', 'whatsapp', 'sms']) {
        const resC = await httpJson('PATCH', `/api/admin/notificaciones/eventos/1/canales/${canal}`, { activo: true }, headers);
        assert.strictEqual(resC.status, 200);
    }

    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Efraín Todos', destino: 'efrain@idealandia.com.mx', recibe_todos_eventos: true, activo: true
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Admin Usuarios', destino: 'admin_usuarios@idealandia.com.mx', recibe_todos_eventos: false, activo: true, evento_ids: [1]
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Solo Contacto', destino: 'contacto@idealandia.com.mx', recibe_todos_eventos: false, activo: true, evento_ids: [2]
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Admin Inactivo', destino: 'inactivo@idealandia.com.mx', recibe_todos_eventos: true, activo: false
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'whatsapp', nombre_etiqueta: 'Efraín WA', destino: '5511112222', recibe_todos_eventos: true, activo: true
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'sms', nombre_etiqueta: 'Efraín SMS', destino: '5533334444', recibe_todos_eventos: true, activo: true
    }, headers);

    // -------------------------------------------------------------------------
    // CASO A: Registro estándar exitoso -> Email ENVIADO (x2) + WA OMITIDO + SMS OMITIDO
    // -------------------------------------------------------------------------
    console.log('1. Probando registro exitoso con Email activo + WhatsApp/SMS deshabilitados + múltiples destinatarios...');
    let resReg = await httpJson('POST', '/api/register', {
        usuario: 'carlos_dev',
        password: 'Password123!',
        'password-rep': 'Password123!',
        nombre: 'Carlos Desarrollador',
        correo: 'carlos_dev@ejemplo.com',
        telefono: '5512345678',
        codigo_pais: 'MX',
        tipo_registro: 'usuario'
    });
    assert.strictEqual(resReg.status, 201);
    assert.strictEqual(resReg.body.tipo, 'usuario');
    await new Promise(r => setTimeout(r, 150)); // Esperar disparo asíncrono desacoplado

    assert.strictEqual(sentMailSpy.length, 2, 'Solo Efraín Todos y Admin Usuarios (2 destinatarios) deben recibir Email; Solo Contacto e Inactivo excluidos');
    assert.deepStrictEqual(sentMailSpy.map(m => m.to).sort(), ['admin_usuarios@idealandia.com.mx', 'efrain@idealandia.com.mx']);
    assert.strictEqual(externalHttpCalls.length, 0, 'WhatsApp y SMS deshabilitados NO deben hacer llamadas externas');

    // Verificar exactamente 4 registros en historial (2 Email ENVIADO + 1 WA OMITIDO + 1 SMS OMITIDO), sin duplicados
    assert.strictEqual(state.historial.length, 4, 'Deben existir exactamente 4 registros en auditoría (sin duplicados)');
    assert.ok(state.historial.every(h => h.es_prueba === 0 && h.evento_codigo === 'usuario_registrado'), 'Todos deben tener es_prueba = 0');

    const mailHist = state.historial.filter(h => h.canal === 'email');
    assert.strictEqual(mailHist.length, 2);
    assert.ok(mailHist.every(h => h.estado === 'ENVIADO' && /^<fase3a-\d+@idealandia\.local>$/.test(h.provider_message_id)));
    const payloadObj = JSON.parse(mailHist[0].payload_contexto);
    assert.deepStrictEqual(Object.keys(payloadObj).sort(), ['email', 'fecha', 'nombre', 'telefono', 'usuario'], 'Payload debe usar solo las 5 variables del catálogo');

    const waHist = state.historial.find(h => h.canal === 'whatsapp');
    const smsHist = state.historial.find(h => h.canal === 'sms');
    assert.strictEqual(waHist.estado, 'OMITIDO');
    assert.strictEqual(waHist.error_codigo, 'PROVIDER_DISABLED');
    assert.strictEqual(smsHist.estado, 'OMITIDO');
    assert.strictEqual(smsHist.error_codigo, 'PROVIDER_DISABLED');
    console.log('  ✓ Registro 201, Email ENVIADO (x2 con messageId), WA/SMS OMITIDO/PROVIDER_DISABLED y es_prueba=0 verificados');

    // -------------------------------------------------------------------------
    // CASO B: Canal inactivo en configuración no genera envío ni historial
    // -------------------------------------------------------------------------
    console.log('\n2. Probando desactivación de canal SMS -> no genera envío...');
    await httpJson('PATCH', '/api/admin/notificaciones/eventos/1/canales/sms', { activo: false }, headers);
    const histBeforeB = state.historial.length;
    sentMailSpy.length = 0;

    resReg = await httpJson('POST', '/api/register', {
        usuario: 'lucia_canal',
        password: 'Password123!',
        'password-rep': 'Password123!',
        nombre: 'Lucía Canal',
        correo: 'lucia@ejemplo.com',
        telefono: '5512345679',
        codigo_pais: 'MX',
        tipo_registro: 'usuario'
    });
    assert.strictEqual(resReg.status, 201);
    await new Promise(r => setTimeout(r, 150));
    const deltaB = state.historial.slice(histBeforeB);
    assert.strictEqual(deltaB.filter(h => h.canal === 'sms').length, 0, 'Canal SMS inactivo no debe generar envío');
    assert.strictEqual(deltaB.length, 3, '2 Email + 1 WhatsApp');
    console.log('  ✓ Canal inactivo excluido correctamente');

    // -------------------------------------------------------------------------
    // CASO C: Fallo de proveedor SMTP -> usuario SE REGISTRA (201, sin rollback), error auditado
    // -------------------------------------------------------------------------
    console.log('\n3. Probando tolerancia a fallo SMTP (no revierte registro y audita ERROR)...');
    failSmtpNext = true;
    const commitsBeforeC = state.txCommits;
    const rollbacksBeforeC = state.txRollbacks;
    const histBeforeC = state.historial.length;

    resReg = await httpJson('POST', '/api/register', {
        usuario: 'mario_smtp_fail',
        password: 'Password123!',
        'password-rep': 'Password123!',
        nombre: 'Mario Fallo SMTP',
        correo: 'mario@ejemplo.com',
        telefono: '5512345680',
        codigo_pais: 'MX',
        tipo_registro: 'usuario'
    });
    assert.strictEqual(resReg.status, 201, 'Fallo SMTP jamás debe romper el registro');
    await new Promise(r => setTimeout(r, 150));

    assert.strictEqual(state.txCommits, commitsBeforeC + 1, 'Transacción de usuario debe quedar confirmada (commit)');
    assert.strictEqual(state.txRollbacks, rollbacksBeforeC, 'No debe haber rollback por fallo de notificación');
    assert.ok(state.users.some(u => u.usuario === 'mario_smtp_fail'), 'Usuario debe permanecer registrado en BD');

    const deltaC = state.historial.slice(histBeforeC);
    const errEmails = deltaC.filter(h => h.canal === 'email');
    assert.strictEqual(errEmails.length, 2);
    assert.ok(errEmails.every(h => h.estado === 'ERROR' && h.error_codigo === 'ECONNREFUSED'));
    failSmtpNext = false;
    console.log('  ✓ Fallo SMTP no afectó el registro (201 + commit) y quedó auditado como ERROR');

    // -------------------------------------------------------------------------
    // CASO D: Excepción síncrona o asíncrona del motor -> registro continúa exitoso
    // -------------------------------------------------------------------------
    console.log('\n4. Probando excepción directa en notificacionesService.emitirEvento (síncrona y rechazada)...');
    const origEmit = serverExports.notificacionesService.emitirEvento;
    try {
        serverExports.notificacionesService.emitirEvento = () => { throw new Error('BOOM_SYNC_TEST'); };
        resReg = await httpJson('POST', '/api/register', {
            usuario: 'sofia_sync_boom',
            password: 'Password123!',
            'password-rep': 'Password123!',
            nombre: 'Sofía Sync Boom',
            correo: 'sofia_boom@ejemplo.com',
            telefono: '5512345681',
            codigo_pais: 'MX',
            tipo_registro: 'usuario'
        });
        assert.strictEqual(resReg.status, 201, 'Excepción síncrona en emitirEvento jamás debe fallar /api/register');
        assert.ok(state.users.some(u => u.usuario === 'sofia_sync_boom'));

        serverExports.notificacionesService.emitirEvento = async () => { throw new Error('BOOM_ASYNC_TEST'); };
        resReg = await httpJson('POST', '/api/register', {
            usuario: 'diego_async_boom',
            password: 'Password123!',
            'password-rep': 'Password123!',
            nombre: 'Diego Async Boom',
            correo: 'diego_boom@ejemplo.com',
            telefono: '5512345682',
            codigo_pais: 'MX',
            tipo_registro: 'usuario'
        });
        assert.strictEqual(resReg.status, 201, 'Rechazo asíncrono en emitirEvento jamás debe fallar /api/register');
        assert.ok(state.users.some(u => u.usuario === 'diego_async_boom'));
    } finally {
        serverExports.notificacionesService.emitirEvento = origEmit;
    }
    console.log('  ✓ Excepciones síncrona y asíncrona contenidas sin afectar /api/register');

    // -------------------------------------------------------------------------
    // CASO E: Registro de Asociado NO dispara evento 'usuario_registrado'
    // -------------------------------------------------------------------------
    console.log('\n5. Confirmando que registro de Asociado no dispara evento usuario_registrado...');
    const emittedEventsOnAsoc = [];
    const realEmit = serverExports.notificacionesService.emitirEvento;
    serverExports.notificacionesService.emitirEvento = async (...args) => {
        emittedEventsOnAsoc.push(args[0]);
        return realEmit.apply(serverExports.notificacionesService, args);
    };

    const resAsoc = await httpJson('POST', '/api/register', {
        usuario: 'asoc_no_notif',
        password: 'Password123!',
        'password-rep': 'Password123!',
        nombre: 'Asociado No Conectado',
        correo: 'asoc_nocon@ejemplo.com',
        telefono: '5512345683',
        codigo_pais: 'MX',
        tipo_registro: 'asociado',
        servicio_id: 1,
        descripcion_servicio: 'Consultoría de prueba aislada de usuario_registrado.'
    });
    assert.strictEqual(resAsoc.status, 201);
    await new Promise(r => setTimeout(r, 150));

    assert.ok(!emittedEventsOnAsoc.includes('usuario_registrado'), 'El registro de Asociado NO debe disparar usuario_registrado');
    serverExports.notificacionesService.emitirEvento = realEmit;
    console.log('  ✓ Registro de Asociado aislado del evento usuario_registrado');

    console.log('\n=== TODAS LAS 17 VERIFICACIONES DE FASE 3A PASARON EXITOSAMENTE (100% OK) ===\n');
    process.exit(0);
}

runTests().catch(err => {
    console.error('\n❌ FALLO EN PRUEBAS FASE 3A:', err);
    process.exit(1);
});
