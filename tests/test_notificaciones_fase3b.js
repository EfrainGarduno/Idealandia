/**
 * tests/test_notificaciones_fase3b.js
 *
 * Pruebas obligatorias de integración para Fase 3B:
 * Evento real `contacto_recibido` conectado en `POST /api/contacto`
 * como notificación adicional (sin reemplazar el correo transaccional existente).
 * Cubre los 20 escenarios solicitados sin conectar Asociados ni tocar producción.
 */

process.env.DB_HOST = '127.0.0.1';
process.env.DB_USER = 'test_user';
process.env.DB_PASSWORD = 'SecretDbPassword123';
process.env.DB_NAME = 'idealandia_dev';
process.env.PORT = '3098';
process.env.AUTH_SECRET = 'test_secret_fase3b_jwt';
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
            const isContacto = ev.codigo === 'contacto_recibido';
            state.eventoCanales.push({ id: seq.ec++, evento_id: id, canal, activo: 0 });
            state.plantillas.push({
                id: seq.tpl++,
                evento_id: id,
                canal,
                asunto: canal === 'email'
                    ? (isContacto ? 'Nueva consulta de contacto — {{nombre}}' : 'Nuevo usuario {{usuario}} — Idealandia')
                    : null,
                cuerpo: isContacto
                    ? 'Contacto: {{nombre}} | Email: {{email}} | Tel: {{telefono}} | Mensaje: {{mensaje}} | Fecha: {{fecha}}'
                    : 'Usuario: {{usuario}} | Nombre: {{nombre}} | Email: {{email}} | Tel: {{telefono}} | Fecha: {{fecha}}',
                cuerpo_html: null,
                whatsapp_template_name: canal === 'whatsapp' ? `idealandia_${ev.codigo}` : null,
                whatsapp_template_lang: 'es_MX',
                whatsapp_template_vars: canal === 'whatsapp'
                    ? (isContacto
                        ? ['nombre', 'email', 'telefono', 'mensaje', 'fecha']
                        : ['usuario', 'nombre', 'email', 'telefono', 'fecha'])
                    : null,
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

let failMode = 'none'; // 'none' | 'admin_notif_only' | 'tx_user_only' | 'tx_idealandia'
const sentMailSpy = [];
serverExports.initMailTransporter({
    async sendMail(mail) {
        const subj = String(mail && mail.subject ? mail.subject : '');
        const isTxIdealandia = mail.to === 'idealandia@outlook.com' && subj === 'Nueva solicitud de contacto — Idealandia';
        const isTxUser = subj === 'Hemos recibido tu mensaje — Idealandia';
        const isAdminNotif = !isTxIdealandia && !isTxUser;

        if (failMode === 'tx_idealandia' && isTxIdealandia) {
            const err = new Error('Simulated primary SMTP failure');
            err.code = 'ECONNREFUSED';
            throw err;
        }
        if (failMode === 'tx_user_only' && isTxUser) {
            const err = new Error('Simulated user confirmation SMTP failure');
            err.code = 'ECONNRESET';
            throw err;
        }
        if (failMode === 'admin_notif_only' && isAdminNotif) {
            const err = new Error('Simulated admin notification SMTP failure');
            err.code = 'ECONNREFUSED';
            throw err;
        }

        sentMailSpy.push(mail);
        return { messageId: `<fase3b-${sentMailSpy.length}@idealandia.local>`, response: '250 2.0.0 OK' };
    }
});

function httpJson(method, urlPath, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const raw = body !== null ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: '127.0.0.1',
            port: 3098,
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
    console.log('\n=== PRUEBAS FASE 3B — INTEGRACIÓN EVENTO contacto_recibido ===\n');
    await new Promise(r => setTimeout(r, 250));

    const adminToken = jwt.sign({ id: 1, jwt_version: 1 }, process.env.AUTH_SECRET, { expiresIn: '1h' });
    const headers = { Authorization: `Bearer ${adminToken}` };

    // Confirmar catálogo estricto y ausencia de duplicados de contacto_recibido en server.js
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const emitMatches = [...serverSrc.matchAll(/emitirEvento\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
    const allowedCodes = new Set(INITIAL_EVENTOS_CATALOGO.map(e => e.codigo));
    assert.ok(emitMatches.every(c => allowedCodes.has(c)), 'Solo deben emitirse eventos del catálogo');
    assert.strictEqual(emitMatches.filter(c => c === 'contacto_recibido').length, 1, 'contacto_recibido no debe duplicarse');

    // Obtener IDs reales de catálogo para usuario_registrado (1) y contacto_recibido (2)
    const evUser = state.eventos.find(e => e.codigo === 'usuario_registrado');
    const evContacto = state.eventos.find(e => e.codigo === 'contacto_recibido');
    assert.ok(evUser && evContacto);

    // -------------------------------------------------------------------------
    // Configurar consola para contacto_recibido (y usuario_registrado):
    // - Activar los 3 canales (email, whatsapp, sms) para contacto_recibido y usuario_registrado
    // - Destinatarios:
    //   1) Dirección Todos (Email, recibe_todos_eventos=1, activo=1)
    //   2) Mesa Contacto Específico (Email, recibe_todos_eventos=0, evento_ids=[evContacto.id], activo=1) -> múltiples destinatarios
    //   3) Solo Usuarios (Email, recibe_todos_eventos=0, evento_ids=[evUser.id], activo=1) -> NO debe recibir contacto_recibido
    //   4) Contacto Inactivo (Email, recibe_todos_eventos=1, activo=0) -> NO debe recibir
    //   5) Dirección WA (WhatsApp, recibe_todos_eventos=1, activo=1) -> OMITIDO PROVIDER_DISABLED
    //   6) Dirección SMS (SMS, recibe_todos_eventos=1, activo=1) -> OMITIDO PROVIDER_DISABLED
    // -------------------------------------------------------------------------
    for (const evId of [evUser.id, evContacto.id]) {
        for (const canal of ['email', 'whatsapp', 'sms']) {
            const resC = await httpJson('PATCH', `/api/admin/notificaciones/eventos/${evId}/canales/${canal}`, { activo: true }, headers);
            assert.strictEqual(resC.status, 200);
        }
    }

    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Dirección Todos', destino: 'direccion@idealandia.com.mx', recibe_todos_eventos: true, activo: true
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Mesa Contacto', destino: 'contacto_admin@idealandia.com.mx', recibe_todos_eventos: false, activo: true, evento_ids: [evContacto.id]
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Solo Usuarios', destino: 'solo_usuarios@idealandia.com.mx', recibe_todos_eventos: false, activo: true, evento_ids: [evUser.id]
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Inactivo Contacto', destino: 'inactivo_c@idealandia.com.mx', recibe_todos_eventos: true, activo: false
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'whatsapp', nombre_etiqueta: 'WA Admin', destino: '5511112222', recibe_todos_eventos: true, activo: true
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'sms', nombre_etiqueta: 'SMS Admin', destino: '5533334444', recibe_todos_eventos: true, activo: true
    }, headers);

    // -------------------------------------------------------------------------
    // CASO A: Contacto válido -> 2 correos transaccionales existentes + contacto_recibido
    //         (Email x2 ENVIADO + WA OMITIDO/PROVIDER_DISABLED + SMS OMITIDO/PROVIDER_DISABLED)
    // -------------------------------------------------------------------------
    console.log('1. Probando Contacto válido con separación clara de correos transaccionales vs contacto_recibido...');
    sentMailSpy.length = 0;
    const rollbacksBeforeA = state.txRollbacks;

    const resA = await httpJson('POST', '/api/contacto', {
        nombre: 'Laura Visitante',
        correo: 'laura@ejemplo.com',
        telefono: '+52 55 9988 7766',
        mensaje: 'Me interesa información sobre pensiones e inversiones.'
    }, { 'X-Forwarded-For': '10.10.0.1' });

    assert.strictEqual(resA.status, 200);
    await new Promise(r => setTimeout(r, 150));

    // Confirmar exactamente 4 correos salientes sin duplicados: 2 transaccionales + 2 administrativos
    assert.strictEqual(sentMailSpy.length, 4, `Se esperaban exactamente 4 correos (2 transaccionales + 2 notif), hubo ${sentMailSpy.length}`);

    const txIdealandia = sentMailSpy.filter(m => m.to === 'idealandia@outlook.com' && m.subject === 'Nueva solicitud de contacto — Idealandia');
    const txUsuario = sentMailSpy.filter(m => m.to === 'laura@ejemplo.com' && m.subject === 'Hemos recibido tu mensaje — Idealandia');
    const notifEmails = sentMailSpy.filter(m => m.subject === 'Nueva consulta de contacto — Laura Visitante');

    assert.strictEqual(txIdealandia.length, 1, 'Debe conservarse el correo transaccional existente a idealandia@outlook.com');
    assert.strictEqual(txUsuario.length, 1, 'Debe conservarse el correo transaccional de confirmación al usuario');
    assert.strictEqual(notifEmails.length, 2, 'La notificación administrativa debe ir únicamente a Dirección Todos y Mesa Contacto');
    assert.deepStrictEqual(notifEmails.map(m => m.to).sort(), ['contacto_admin@idealandia.com.mx', 'direccion@idealandia.com.mx']);

    // Cero llamadas externas a WhatsApp / SMS
    assert.strictEqual(externalHttpCalls.length, 0, 'WhatsApp y SMS deshabilitados NO deben realizar llamadas HTTP externas');

    // Auditoría: exactamente 4 registros para este Contacto (2 Email ENVIADO + 1 WA OMITIDO + 1 SMS OMITIDO)
    assert.strictEqual(state.historial.length, 4, 'Deben existir exactamente 4 registros en auditoría (sin duplicados)');
    assert.ok(state.historial.every(h => h.es_prueba === 0 && h.evento_codigo === 'contacto_recibido'));

    const emailHistA = state.historial.filter(h => h.canal === 'email');
    assert.strictEqual(emailHistA.length, 2);
    assert.ok(emailHistA.every(h => h.estado === 'ENVIADO' && /^<fase3b-\d+@idealandia\.local>$/.test(h.provider_message_id)));
    const payloadA = JSON.parse(emailHistA[0].payload_contexto);
    assert.deepStrictEqual(Object.keys(payloadA).sort(), ['email', 'fecha', 'mensaje', 'nombre', 'telefono'], 'Payload debe usar solo las 5 variables del catálogo');
    assert.strictEqual(payloadA.nombre, 'Laura Visitante');
    assert.strictEqual(payloadA.email, 'laura@ejemplo.com');
    assert.strictEqual(payloadA.telefono, '+52 55 9988 7766');

    const waHistA = state.historial.find(h => h.canal === 'whatsapp');
    const smsHistA = state.historial.find(h => h.canal === 'sms');
    assert.strictEqual(waHistA.estado, 'OMITIDO');
    assert.strictEqual(waHistA.error_codigo, 'PROVIDER_DISABLED');
    assert.strictEqual(smsHistA.estado, 'OMITIDO');
    assert.strictEqual(smsHistA.error_codigo, 'PROVIDER_DISABLED');
    assert.strictEqual(state.txRollbacks, rollbacksBeforeA);
    console.log('  ✓ Flujo transaccional intacto + notificación contacto_recibido (Email x2 + WA/SMS OMITIDO) verificados');

    // -------------------------------------------------------------------------
    // CASO B: Canal SMS inactivo en consola -> no genera envío ni historial SMS
    // -------------------------------------------------------------------------
    console.log('\n2. Probando canal SMS inactivo -> exclusión en contacto_recibido...');
    await httpJson('PATCH', `/api/admin/notificaciones/eventos/${evContacto.id}/canales/sms`, { activo: false }, headers);
    const histBeforeB = state.historial.length;
    sentMailSpy.length = 0;

    const resB = await httpJson('POST', '/api/contacto', {
        nombre: 'Roberto Sin SMS',
        correo: 'roberto@ejemplo.com',
        mensaje: 'Consulta sin SMS activo.'
    }, { 'X-Forwarded-For': '10.10.0.2' });

    assert.strictEqual(resB.status, 200);
    await new Promise(r => setTimeout(r, 150));

    const deltaB = state.historial.slice(histBeforeB);
    assert.strictEqual(deltaB.filter(h => h.canal === 'sms').length, 0, 'Canal SMS inactivo no debe generar auditoría');
    assert.strictEqual(deltaB.length, 3, '2 Email + 1 WhatsApp');
    const mailWithNoPhone = JSON.parse(deltaB.find(h => h.canal === 'email').payload_contexto);
    assert.strictEqual(mailWithNoPhone.telefono, 'No proporcionado');
    console.log('  ✓ Canal inactivo excluido y teléfono ausente normalizado a "No proporcionado"');

    // -------------------------------------------------------------------------
    // CASO C: Fallo del Email administrativo NO rompe Contacto (200 OK y audita ERROR)
    //         Y fallo del correo de confirmación al usuario (207) sí emite contacto_recibido
    // -------------------------------------------------------------------------
    console.log('\n3. Probando tolerancia a fallo de Email administrativo y estado 207 parcial...');
    failMode = 'admin_notif_only';
    const histBeforeC = state.historial.length;
    const rollbacksBeforeC = state.txRollbacks;
    sentMailSpy.length = 0;

    const resC = await httpJson('POST', '/api/contacto', {
        nombre: 'Elena Fail Admin Email',
        correo: 'elena@ejemplo.com',
        mensaje: 'El correo transaccional pasa aunque falle el administrativo.'
    }, { 'X-Forwarded-For': '10.10.0.3' });

    assert.strictEqual(resC.status, 200, 'Fallo del Email administrativo jamás debe convertir Contacto en error');
    await new Promise(r => setTimeout(r, 150));

    assert.strictEqual(sentMailSpy.length, 2, 'Los 2 correos transaccionales sí debieron enviarse');
    assert.strictEqual(state.txRollbacks, rollbacksBeforeC, 'No debe haber rollback por fallo de notificación');
    const deltaC = state.historial.slice(histBeforeC);
    const errEmailsC = deltaC.filter(h => h.canal === 'email');
    assert.strictEqual(errEmailsC.length, 2);
    assert.ok(errEmailsC.every(h => h.estado === 'ERROR' && h.error_codigo === 'ECONNREFUSED'));

    // Fallo de confirmación al usuario (207): Contacto entregó a Idealandia, por tanto sí emite contacto_recibido
    failMode = 'tx_user_only';
    const histBeforeC207 = state.historial.length;
    const resC207 = await httpJson('POST', '/api/contacto', {
        nombre: 'Marcos 207',
        correo: 'marcos@ejemplo.com',
        mensaje: 'Confirmación al usuario falla, pero a Idealandia llegó.'
    }, { 'X-Forwarded-For': '10.10.0.4' });
    assert.strictEqual(resC207.status, 207);
    await new Promise(r => setTimeout(r, 150));
    const deltaC207 = state.historial.slice(histBeforeC207);
    assert.ok(deltaC207.some(h => h.evento_codigo === 'contacto_recibido' && h.canal === 'email' && h.estado === 'ENVIADO'));

    // Fallo del correo principal a Idealandia (500): NO debe disparar contacto_recibido
    failMode = 'tx_idealandia';
    const histBeforeC500 = state.historial.length;
    const resC500 = await httpJson('POST', '/api/contacto', {
        nombre: 'Fallido Total',
        correo: 'fallido@ejemplo.com',
        mensaje: 'Si falla envío principal a Idealandia retorna 500 sin emitir contacto_recibido.'
    }, { 'X-Forwarded-For': '10.10.0.5' });
    assert.strictEqual(resC500.status, 500);
    await new Promise(r => setTimeout(r, 100));
    assert.strictEqual(state.historial.length, histBeforeC500, 'Error 500 primario de Contacto no debe disparar contacto_recibido');

    failMode = 'none';
    console.log('  ✓ Tolerancia a fallo Email admin (200 + ERROR auditado), caso parcial 207 y corte en 500 verificados');

    // -------------------------------------------------------------------------
    // CASO D: Excepción síncrona y rechazo asíncrono en emitirEvento -> Contacto sigue 200 OK
    // -------------------------------------------------------------------------
    console.log('\n4. Probando excepción síncrona y rechazo asíncrono de emitirEvento en /api/contacto...');
    const origEmit = serverExports.notificacionesService.emitirEvento;
    try {
        serverExports.notificacionesService.emitirEvento = () => { throw new Error('BOOM_SYNC_CONTACTO'); };
        const resSync = await httpJson('POST', '/api/contacto', {
            nombre: 'Sync Boom Contacto',
            correo: 'sync_c@ejemplo.com',
            mensaje: 'Prueba excepción síncrona.'
        }, { 'X-Forwarded-For': '10.10.0.6' });
        assert.strictEqual(resSync.status, 200);

        serverExports.notificacionesService.emitirEvento = async () => { throw new Error('BOOM_ASYNC_CONTACTO'); };
        const resAsync = await httpJson('POST', '/api/contacto', {
            nombre: 'Async Boom Contacto',
            correo: 'async_c@ejemplo.com',
            mensaje: 'Prueba rechazo asíncrono.'
        }, { 'X-Forwarded-For': '10.10.0.7' });
        assert.strictEqual(resAsync.status, 200);
        await new Promise(r => setTimeout(r, 80));
    } finally {
        serverExports.notificacionesService.emitirEvento = origEmit;
    }
    assert.strictEqual(state.txRollbacks, 0, 'Nunca debe haber rollback por fallos del motor');
    console.log('  ✓ Excepciones síncrona y asíncrona contenidas sin afectar /api/contacto');

    // -------------------------------------------------------------------------
    // CASO E: usuario_registrado sigue conectado y Asociado no dispara contacto_recibido
    // -------------------------------------------------------------------------
    console.log('\n5. Confirmando usuario_registrado activo y aislamiento respecto a Asociados...');
    const histBeforeUserReg = state.historial.length;
    sentMailSpy.length = 0;

    const resUserReg = await httpJson('POST', '/api/register', {
        usuario: 'ana_fase3b',
        password: 'Password123!',
        'password-rep': 'Password123!',
        nombre: 'Ana Fase 3B',
        correo: 'ana3b@ejemplo.com',
        telefono: '5512340000',
        codigo_pais: 'MX',
        tipo_registro: 'usuario'
    });
    assert.strictEqual(resUserReg.status, 201);
    await new Promise(r => setTimeout(r, 150));

    const deltaUserReg = state.historial.slice(histBeforeUserReg);
    assert.ok(deltaUserReg.some(h => h.evento_codigo === 'usuario_registrado' && h.canal === 'email' && h.estado === 'ENVIADO' && h.es_prueba === 0));

    const emittedOnAsoc = [];
    const realEmit2 = serverExports.notificacionesService.emitirEvento;
    serverExports.notificacionesService.emitirEvento = async (...args) => {
        emittedOnAsoc.push(args[0]);
        return realEmit2.apply(serverExports.notificacionesService, args);
    };

    const resAsoc = await httpJson('POST', '/api/register', {
        usuario: 'asoc_fase3b_off',
        password: 'Password123!',
        'password-rep': 'Password123!',
        nombre: 'Asociado Aislado',
        correo: 'asoc_off@ejemplo.com',
        telefono: '5512349999',
        codigo_pais: 'MX',
        tipo_registro: 'asociado',
        servicio_id: 1,
        descripcion_servicio: 'Servicio de asociado de prueba aislado de contacto_recibido.'
    });
    assert.strictEqual(resAsoc.status, 201);
    await new Promise(r => setTimeout(r, 150));

    assert.ok(!emittedOnAsoc.includes('contacto_recibido'), 'Asociados no debe disparar contacto_recibido');
    assert.ok(!emittedOnAsoc.includes('usuario_registrado'), 'Asociados no debe disparar usuario_registrado');
    serverExports.notificacionesService.emitirEvento = realEmit2;
    console.log('  ✓ usuario_registrado funcionando normalmente y Asociados aislado de otros eventos');

    console.log('\n=== TODAS LAS 20 VERIFICACIONES DE FASE 3B PASARON EXITOSAMENTE (100% OK) ===\n');
    process.exit(0);
}

runTests().catch(err => {
    console.error('\n❌ FALLO EN PRUEBAS FASE 3B:', err);
    process.exit(1);
});
