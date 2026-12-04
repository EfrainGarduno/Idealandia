/**
 * tests/test_notificaciones_fase3c.js
 *
 * Pruebas obligatorias de integración para Fase 3C:
 * Integración de los 4 eventos de Asociados:
 *   - asociado_solicitud_nueva
 *   - asociado_autorizado
 *   - asociado_rechazado
 *   - asociado_mas_informacion
 *
 * Cubre las 32 verificaciones solicitadas sin tocar producción ni conectar otros eventos.
 */

process.env.DB_HOST = '127.0.0.1';
process.env.DB_USER = 'test_user';
process.env.DB_PASSWORD = 'SecretDbPassword123';
process.env.DB_NAME = 'idealandia_dev';
process.env.PORT = '3096';
process.env.AUTH_SECRET = 'test_secret_fase3c_jwt';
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
    users: [
        { id: 1, usuario: 'admin_revisor', nombre: 'Admin Revisor Principal', email: 'revisor@idealandia.local', activo: 1, jwt_version: 1 }
    ],
    usuarioRoles: [
        { usuario_id: 1, rol_id: 2 } // administrador
    ],
    servicios: [
        { id: 1, nombre: 'Consultoría Legal', activo: 1 },
        { id: 999, nombre: 'Otros', activo: 1 }
    ],
    solicitudesAsociado: [],
    verificacionesCorreo: [],
    tokensMasInfo: [],
    historialAsociado: [],
    eventos: [],
    eventoCanales: [],
    destinatarios: [],
    eventoDestinatarios: [],
    plantillas: [],
    historial: [],
    txCommits: 0,
    txRollbacks: 0
};

let seq = { users: 100, sol: 500, vc: 1, tmi: 1, ec: 1, dest: 1, ed: 1, tpl: 1, hist: 1 };

function initCatalogoState() {
    state.eventos = [];
    state.eventoCanales = [];
    state.plantillas = [];

    const templates = {
        usuario_registrado: {
            asunto: 'Nuevo usuario {{usuario}}',
            cuerpo: 'Usuario: {{usuario}} | Nombre: {{nombre}} | Email: {{email}} | Tel: {{telefono}} | Fecha: {{fecha}}',
            vars: ['usuario', 'nombre', 'email', 'telefono', 'fecha']
        },
        contacto_recibido: {
            asunto: 'Nueva consulta de contacto — {{nombre}}',
            cuerpo: 'Contacto: {{nombre}} | Email: {{email}} | Tel: {{telefono}} | Mensaje: {{mensaje}} | Fecha: {{fecha}}',
            vars: ['nombre', 'email', 'telefono', 'mensaje', 'fecha']
        },
        asociado_solicitud_nueva: {
            asunto: '[Notif Admin] Nueva solicitud #{{solicitud_id}} — {{nombre}}',
            cuerpo: 'Solicitud #{{solicitud_id}} | Usuario: {{usuario}} | Nombre: {{nombre}} | Email: {{email}} | Tel: {{telefono}} | Servicio: {{servicio}} | Desc: {{descripcion}} | Fecha: {{fecha}}',
            vars: ['solicitud_id', 'usuario', 'nombre', 'email', 'telefono', 'servicio', 'descripcion', 'fecha']
        },
        asociado_autorizado: {
            asunto: '[Notif Admin] Asociado autorizado #{{solicitud_id}} — {{nombre}}',
            cuerpo: 'Solicitud #{{solicitud_id}} | Nombre: {{nombre}} | Email: {{email}} | Revisor: {{revisor}} | Fecha: {{fecha}}',
            vars: ['solicitud_id', 'nombre', 'email', 'revisor', 'fecha']
        },
        asociado_rechazado: {
            asunto: '[Notif Admin] Asociado rechazado #{{solicitud_id}} — {{nombre}}',
            cuerpo: 'Solicitud #{{solicitud_id}} | Nombre: {{nombre}} | Email: {{email}} | Obs: {{observaciones}} | Revisor: {{revisor}} | Fecha: {{fecha}}',
            vars: ['solicitud_id', 'nombre', 'email', 'observaciones', 'revisor', 'fecha']
        },
        asociado_mas_informacion: {
            asunto: '[Notif Admin] Más información solicitada #{{solicitud_id}} — {{nombre}}',
            cuerpo: 'Solicitud #{{solicitud_id}} | Nombre: {{nombre}} | Email: {{email}} | Obs: {{observaciones}} | Revisor: {{revisor}} | Fecha: {{fecha}}',
            vars: ['solicitud_id', 'nombre', 'email', 'observaciones', 'revisor', 'fecha']
        }
    };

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
        const tplCfg = templates[ev.codigo];
        for (const canal of VALID_CANALES) {
            state.eventoCanales.push({ id: seq.ec++, evento_id: id, canal, activo: 0 });
            state.plantillas.push({
                id: seq.tpl++,
                evento_id: id,
                canal,
                asunto: canal === 'email' ? tplCfg.asunto : null,
                cuerpo: tplCfg.cuerpo,
                cuerpo_html: null,
                whatsapp_template_name: canal === 'whatsapp' ? `idealandia_${ev.codigo}` : null,
                whatsapp_template_lang: 'es_MX',
                whatsapp_template_vars: canal === 'whatsapp' ? tplCfg.vars : null,
                activo: 1,
                version: 1
            });
        }
    }
}
initCatalogoState();

function handleSql(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    // Usuarios / Roles
    if (/SELECT .* FROM usuarios WHERE usuario = \? OR email = \?/i.test(q)) {
        return [state.users.filter(u => u.usuario === params[0] || u.email === params[1])];
    }
    if (/SELECT COALESCE\(NULLIF\(TRIM\(nombre\).*FROM usuarios WHERE id = \?/i.test(q)) {
        const u = state.users.find(x => x.id === Number(params[0]));
        return [u ? [{ revisor_nombre: u.nombre || u.usuario || u.email }] : []];
    }
    if (/SELECT jwt_version, activo, nombre, email FROM usuarios WHERE id = \?|SELECT jwt_version FROM usuarios WHERE id = \?/i.test(q)) {
        const u = state.users.find(x => x.id === Number(params[0]));
        return [u ? [u] : []];
    }
    if (/SELECT activo FROM usuarios WHERE id = \?/i.test(q)) {
        const u = state.users.find(x => x.id === Number(params[0]));
        return [u ? [{ activo: u.activo }] : []];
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
    if (/UPDATE usuarios SET activo = (\d+) WHERE id = \?/i.test(q)) {
        const m = q.match(/UPDATE usuarios SET activo = (\d+) WHERE id = \?/i);
        const u = state.users.find(x => x.id === Number(params[0]));
        if (u) u.activo = Number(m[1]);
        return [{ affectedRows: u ? 1 : 0 }];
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
    if (/FROM usuario_roles ur/i.test(q) && /funcionalidades f/i.test(q)) {
        return [[{ id: 8, codigo: 'administracion', ruta: '/admin' }]];
    }
    if (/FROM usuario_roles ur/i.test(q) && /p\.codigo = \?/i.test(q)) {
        return [[{ id: 1, codigo: params[1], nombre: params[1] }]];
    }
    if (/FROM acceso_permisos/i.test(q)) {
        return [[]];
    }

    // Servicios / Asociados
    if (/SELECT id, nombre, activo FROM servicios WHERE id = \?/i.test(q)) {
        return [state.servicios.filter(s => s.id === Number(params[0]))];
    }
    if (/INSERT INTO solicitudes_asociado/i.test(q)) {
        const id = seq.sol++;
        state.solicitudesAsociado.push({
            id,
            usuario_id: params[0],
            servicio_id: params[1],
            descripcion_servicio: params[2],
            nombre_servicio_otro: params[3],
            estatus: 'por_aprobar',
            observaciones: null,
            usuario_revisor_id: null,
            fecha_solicitud: new Date().toISOString()
        });
        return [{ insertId: id }];
    }
    if (/INSERT INTO historial_solicitudes_asociado/i.test(q)) {
        state.historialAsociado.push({ solicitud_id: params[0], params });
        return [{ insertId: state.historialAsociado.length }];
    }
    if (/INSERT INTO verificaciones_correo/i.test(q)) {
        const id = seq.vc++;
        state.verificacionesCorreo.push({
            id,
            usuario_id: params[0],
            token_hash: params[1],
            usado: 0,
            is_valid: 1,
            expira_en: new Date(Date.now() + 10 * 60 * 1000)
        });
        return [{ insertId: id }];
    }
    if (/FROM verificaciones_correo WHERE token_hash = \? OR token_hash = \?/i.test(q)) {
        return [state.verificacionesCorreo.filter(v => v.token_hash === params[0] || v.token_hash === params[1])];
    }
    if (/UPDATE verificaciones_correo SET usado = 1 WHERE usuario_id = \?/i.test(q)) {
        for (const v of state.verificacionesCorreo) {
            if (v.usuario_id === Number(params[0]) && v.usado === 0) v.usado = 1;
        }
        return [{ affectedRows: 1 }];
    }
    if (/UPDATE verificaciones_correo SET usado = 1 WHERE id = \?/i.test(q)) {
        const v = state.verificacionesCorreo.find(x => x.id === Number(params[0]));
        if (v) v.usado = 1;
        return [{ affectedRows: 1 }];
    }
    if (/SELECT id, estatus FROM solicitudes_asociado WHERE usuario_id = \?/i.test(q)) {
        return [state.solicitudesAsociado.filter(s => s.usuario_id === Number(params[0])).slice(-1)];
    }

    // Consultas admin Asociados (:id/autorizar, :id/rechazar, :id/mas-informacion)
    if (/FROM solicitudes_asociado s JOIN usuarios u ON s\.usuario_id = u\.id WHERE s\.id = \?/i.test(q)) {
        const s = state.solicitudesAsociado.find(x => x.id === Number(params[0]));
        if (!s) return [[]];
        const u = state.users.find(x => x.id === s.usuario_id);
        const correoValidado = state.verificacionesCorreo.some(v => v.usuario_id === u.id && v.usado === 1) ? 1 : 0;
        const tieneRolAsociado = state.usuarioRoles.some(ur => ur.usuario_id === u.id && ur.rol_id === 1001) ? 1 : 0;
        return [[{
            id: s.id,
            usuario_id: s.usuario_id,
            estatus: s.estatus,
            nombre: u.nombre,
            email: u.email,
            activo: u.activo,
            correo_validado: correoValidado,
            tiene_rol_asociado: tieneRolAsociado
        }]];
    }
    if (/UPDATE solicitudes_asociado SET estatus = 'autorizado'/i.test(q)) {
        const s = state.solicitudesAsociado.find(x => x.id === Number(params[1]));
        if (s) { s.estatus = 'autorizado'; s.usuario_revisor_id = params[0]; }
        return [{ affectedRows: 1 }];
    }
    if (/UPDATE solicitudes_asociado SET estatus = 'rechazado'/i.test(q)) {
        const s = state.solicitudesAsociado.find(x => x.id === Number(params[2]));
        if (s) { s.estatus = 'rechazado'; s.observaciones = params[0]; s.usuario_revisor_id = params[1]; }
        return [{ affectedRows: 1 }];
    }
    if (/UPDATE solicitudes_asociado SET estatus = 'mas_informacion'/i.test(q)) {
        const s = state.solicitudesAsociado.find(x => x.id === Number(params[2]));
        if (s) { s.estatus = 'mas_informacion'; s.observaciones = params[0]; s.usuario_revisor_id = params[1]; }
        return [{ affectedRows: 1 }];
    }
    if (/UPDATE tokens_solicitud_asociado SET usado = 1 WHERE solicitud_id = \?/i.test(q)) {
        for (const t of state.tokensMasInfo) {
            if (t.solicitud_id === Number(params[0]) && t.usado === 0) t.usado = 1;
        }
        return [{ affectedRows: 1 }];
    }
    if (/INSERT INTO tokens_solicitud_asociado/i.test(q)) {
        const id = seq.tmi++;
        const hasSevenDayInterval = /INTERVAL 7 DAY/i.test(q);
        state.tokensMasInfo.push({
            id,
            solicitud_id: Number(params[0]),
            token_hash: params[1],
            usado: 0,
            is_valid: 1,
            hasSevenDayInterval,
            expira_en: new Date(Date.now() + 7 * 24 * 3600 * 1000)
        });
        return [{ insertId: id }];
    }
    if (/FROM tokens_solicitud_asociado WHERE token_hash = \? OR token_hash = \?/i.test(q)) {
        return [state.tokensMasInfo.filter(t => t.token_hash === params[0] || t.token_hash === params[1])];
    }
    if (/FROM solicitudes_asociado s JOIN usuarios u ON s\.usuario_id = u\.id JOIN servicios sv ON s\.servicio_id = sv\.id WHERE s\.id = \?/i.test(q)) {
        const s = state.solicitudesAsociado.find(x => x.id === Number(params[0]));
        if (!s) return [[]];
        const u = state.users.find(x => x.id === s.usuario_id);
        const sv = state.servicios.find(x => x.id === s.servicio_id) || { nombre: 'Consultoría Legal' };
        return [[{
            id: s.id,
            servicio_id: s.servicio_id,
            descripcion_servicio: s.descripcion_servicio,
            nombre_servicio_otro: s.nombre_servicio_otro,
            estatus: s.estatus,
            observaciones: s.observaciones,
            fecha_solicitud: s.fecha_solicitud,
            usuario_nombre: u.nombre,
            usuario_email: u.email,
            servicio_nombre: sv.nombre
        }]];
    }

    // Notificaciones queries
    if (/FROM notificaciones_eventos ORDER BY orden ASC/i.test(q)) return [state.eventos];
    if (/FROM notificaciones_eventos WHERE codigo = \?/i.test(q)) return [state.eventos.filter(e => e.codigo === params[0]).slice(0, 1)];
    if (/FROM notificaciones_eventos WHERE id = \?/i.test(q)) return [state.eventos.filter(e => e.id === Number(params[0])).slice(0, 1)];
    if (/FROM notificaciones_eventos WHERE id IN/i.test(q)) {
        const set = new Set(params.map(Number));
        return [state.eventos.filter(e => set.has(e.id)).map(e => ({ id: e.id }))];
    }
    if (/SELECT evento_id, canal, activo, updated_at FROM notificaciones_evento_canales/i.test(q)) return [state.eventoCanales];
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
    if (/SELECT evento_id, destinatario_id, activo FROM notificaciones_evento_destinatarios$/i.test(q)) return [state.eventoDestinatarios];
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
    if (/FROM notificaciones_destinatarios WHERE id = \?/i.test(q)) return [state.destinatarios.filter(d => d.id === Number(params[0])).slice(0, 1)];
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
        const rows = state.historial.slice().sort((a, b) => b.id - a.id);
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

// Espía global fetch -> asegurar 0 llamadas externas a WhatsApp/SMS
const originalGlobalFetch = globalThis.fetch;
const externalHttpCalls = [];
globalThis.fetch = async function(url, ...rest) {
    if (String(url).includes('graph.facebook.com') || String(url).includes('twilio')) {
        externalHttpCalls.push(String(url));
    }
    return originalGlobalFetch ? originalGlobalFetch.call(this, url, ...rest) : Promise.reject(new Error('no fetch'));
};

const serverExports = require('../server');

let failAdminNotifSmtp = false;
const sentMailSpy = [];
serverExports.initMailTransporter({
    async sendMail(mail) {
        const subj = String(mail && mail.subject ? mail.subject : '');
        const isAdminNotif = subj.startsWith('[Notif Admin]') || subj.startsWith('Nuevo usuario') || subj.startsWith('Nueva consulta de contacto');
        if (failAdminNotifSmtp && isAdminNotif) {
            const err = new Error('Simulated SMTP outage for admin notifications');
            err.code = 'ECONNREFUSED';
            throw err;
        }
        sentMailSpy.push(mail);
        return { messageId: `<fase3c-${sentMailSpy.length}@idealandia.local>`, response: '250 2.0.0 OK' };
    }
});

function httpJson(method, urlPath, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const raw = body !== null ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: '127.0.0.1',
            port: 3096,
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
    console.log('\n=== PRUEBAS FASE 3C — INTEGRACIÓN EVENTOS DE ASOCIADOS ===\n');
    await new Promise(r => setTimeout(r, 250));

    const adminToken = jwt.sign({ id: 1, jwt_version: 1 }, process.env.AUTH_SECRET, { expiresIn: '1h' });
    const headers = { Authorization: `Bearer ${adminToken}` };

    // 1. Inspección estática de server.js: únicamente los 6 eventos del catálogo, 1 llamada por evento
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const emitMatches = [...serverSrc.matchAll(/emitirEvento\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
    const expectedCodes = [
        'usuario_registrado',
        'contacto_recibido',
        'asociado_solicitud_nueva',
        'asociado_autorizado',
        'asociado_rechazado',
        'asociado_mas_informacion'
    ];
    assert.strictEqual(emitMatches.length, 6, `Deben existir exactamente 6 llamadas a emitirEvento, hay ${emitMatches.length}`);
    for (const c of expectedCodes) {
        assert.strictEqual(emitMatches.filter(x => x === c).length, 1, `Debe existir exactamente 1 llamada para ${c}`);
    }

    // Obtener IDs reales de eventos
    const evByCode = Object.fromEntries(state.eventos.map(e => [e.codigo, e.id]));

    // Activar todos los canales en los 6 eventos inicialmente
    for (const evId of Object.values(evByCode)) {
        for (const canal of ['email', 'whatsapp', 'sms']) {
            const resC = await httpJson('PATCH', `/api/admin/notificaciones/eventos/${evId}/canales/${canal}`, { activo: true }, headers);
            assert.strictEqual(resC.status, 200);
        }
    }

    // Configurar destinatarios desde consola:
    // - Dirección General Email (recibe_todos_eventos = 1, activo = 1)
    // - Mesa Asociados Específico (recibe_todos_eventos = 0, evento_ids = [los 4 de Asociados], activo = 1) -> múltiples destinatarios
    // - Solo Contacto Email (recibe_todos_eventos = 0, evento_ids = [contacto_recibido], activo = 1) -> excluido en Asociados
    // - Admin Inactivo Email (recibe_todos_eventos = 1, activo = 0) -> excluido
    // - WA y SMS activos (recibe_todos_eventos = 1) -> OMITIDO / PROVIDER_DISABLED
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Dirección General', destino: 'direccion@idealandia.com.mx', recibe_todos_eventos: true, activo: true
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Comité Asociados', destino: 'comite_asociados@idealandia.com.mx', recibe_todos_eventos: false, activo: true,
        evento_ids: [evByCode.asociado_solicitud_nueva, evByCode.asociado_autorizado, evByCode.asociado_rechazado, evByCode.asociado_mas_informacion]
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Solo Contacto', destino: 'solo_contacto@idealandia.com.mx', recibe_todos_eventos: false, activo: true,
        evento_ids: [evByCode.contacto_recibido]
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email', nombre_etiqueta: 'Inactivo Asoc', destino: 'inactivo_asoc@idealandia.com.mx', recibe_todos_eventos: true, activo: false
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'whatsapp', nombre_etiqueta: 'WA Comité', destino: '5511112222', recibe_todos_eventos: true, activo: true
    }, headers);
    await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'sms', nombre_etiqueta: 'SMS Comité', destino: '5533334444', recibe_todos_eventos: true, activo: true
    }, headers);

    // -------------------------------------------------------------------------
    // FLUJO 1: Nueva solicitud de Asociado -> asociado_solicitud_nueva
    // -------------------------------------------------------------------------
    console.log('1. Probando nueva solicitud de Asociado + asociado_solicitud_nueva...');
    sentMailSpy.length = 0;
    const resNew1 = await httpJson('POST', '/api/register', {
        usuario: 'asoc_elena',
        password: 'Password123!',
        'password-rep': 'Password123!',
        nombre: 'Elena Solicitante',
        correo: 'elena_asoc@ejemplo.com',
        telefono: '5511223344',
        codigo_pais: 'MX',
        tipo_registro: 'asociado',
        servicio_id: 1,
        descripcion_servicio: 'Asesoría fiscal y patrimonial integral para clientes.'
    });
    assert.strictEqual(resNew1.status, 201);
    await new Promise(r => setTimeout(r, 150));

    // Correo transaccional de verificación al candidato intacto + 2 correos admin separados
    const txVerifMails = sentMailSpy.filter(m => m.to === 'elena_asoc@ejemplo.com' && m.subject.includes('Valida tu correo'));
    const adminNewMails = sentMailSpy.filter(m => m.subject.startsWith('[Notif Admin] Nueva solicitud'));
    assert.strictEqual(txVerifMails.length, 1, 'Debe conservarse el correo transaccional de validación al solicitante');
    assert.strictEqual(adminNewMails.length, 2, 'Deben enviarse 2 notificaciones admin (Dirección + Comité)');
    assert.deepStrictEqual(adminNewMails.map(m => m.to).sort(), ['comite_asociados@idealandia.com.mx', 'direccion@idealandia.com.mx']);

    const sol1 = state.solicitudesAsociado.find(s => s.usuario_id === state.users.find(u => u.usuario === 'asoc_elena').id);
    assert.ok(sol1);
    assert.strictEqual(state.historial.length, 4, 'Exactamente 4 filas en historial (2 Email + 1 WA + 1 SMS)');
    assert.ok(state.historial.every(h => h.evento_codigo === 'asociado_solicitud_nueva' && h.es_prueba === 0));
    const payload1 = JSON.parse(state.historial.find(h => h.canal === 'email').payload_contexto);
    assert.deepStrictEqual(Object.keys(payload1).sort(), ['descripcion', 'email', 'fecha', 'nombre', 'servicio', 'solicitud_id', 'telefono', 'usuario']);
    assert.strictEqual(payload1.servicio, 'Consultoría Legal');
    assert.strictEqual(payload1.solicitud_id, sol1.id);

    // Extraer token de verificación de correo para validarlo como candidato
    const verifTokenMatch1 = txVerifMails[0].text.match(/verificar_correo=([a-f0-9]+)/);
    assert.ok(verifTokenMatch1 && verifTokenMatch1[1]);
    const resVerify1 = await httpJson('GET', `/api/asociados/verificar-correo/${verifTokenMatch1[1]}`);
    assert.strictEqual(resVerify1.status, 200);
    console.log('  ✓ Nueva solicitud + correo verificación + asociado_solicitud_nueva (x4 auditoría, 5 vars OK)');

    // -------------------------------------------------------------------------
    // FLUJO 2: Pedir más información -> asociado_mas_informacion + vigencia 7 días intacta
    // -------------------------------------------------------------------------
    console.log('\n2. Probando Pedir más información + portal 7 días + asociado_mas_informacion...');
    const histBeforeMI = state.historial.length;
    sentMailSpy.length = 0;

    const resMI = await httpJson('POST', `/api/admin/asociados/${sol1.id}/mas-informacion`, {
        observaciones: 'Por favor adjunta tu cédula profesional vigente.'
    }, headers);
    assert.strictEqual(resMI.status, 200);
    assert.strictEqual(resMI.body.emailSent, true);
    await new Promise(r => setTimeout(r, 150));

    const txMasInfoMails = sentMailSpy.filter(m => m.to === 'elena_asoc@ejemplo.com' && m.subject.includes('información adicional'));
    const adminMIMails = sentMailSpy.filter(m => m.subject.startsWith('[Notif Admin] Más información'));
    assert.strictEqual(txMasInfoMails.length, 1, 'Debe conservarse el correo transaccional con enlace al portal');
    assert.strictEqual(adminMIMails.length, 2);

    // Verificar conservación exacta del portal y vigencia de 7 días sin filtración del token al motor
    const portalMatch = txMasInfoMails[0].text.match(/asociado_token=([a-f0-9]+)/);
    assert.ok(portalMatch && portalMatch[1], 'Correo transaccional debe contener asociado_token');
    const token7d = portalMatch[1];
    const tokenRecord = state.tokensMasInfo[state.tokensMasInfo.length - 1];
    assert.strictEqual(tokenRecord.hasSevenDayInterval, true, 'El token de Más Información debe conservar INTERVAL 7 DAY');

    const resPortal = await httpJson('GET', `/api/asociados/solicitud/${token7d}`);
    assert.strictEqual(resPortal.status, 200, 'Portal público de Más información debe responder 200 con la solicitud');
    assert.strictEqual(resPortal.body.solicitud.id, sol1.id);

    const deltaMI = state.historial.slice(histBeforeMI);
    assert.strictEqual(deltaMI.length, 4);
    assert.ok(deltaMI.every(h => h.evento_codigo === 'asociado_mas_informacion' && h.es_prueba === 0));
    const emailRowMI = deltaMI.find(h => h.canal === 'email');
    assert.ok(!emailRowMI.payload_contexto.includes(token7d), 'El token del portal NO debe enviarse ni guardarse en notificaciones');
    assert.ok(!emailRowMI.mensaje_resumen.includes(token7d));
    const payloadMI = JSON.parse(emailRowMI.payload_contexto);
    assert.deepStrictEqual(Object.keys(payloadMI).sort(), ['email', 'fecha', 'nombre', 'observaciones', 'revisor', 'solicitud_id']);
    assert.strictEqual(payloadMI.revisor, 'Admin Revisor Principal');
    console.log('  ✓ Pedir más información + portal 7 días intacto + asociado_mas_informacion sin fuga de token verificados');

    // -------------------------------------------------------------------------
    // FLUJO 3: Autorización de Asociado -> asociado_autorizado
    // -------------------------------------------------------------------------
    console.log('\n3. Probando Autorización de Asociado + asociado_autorizado...');
    const histBeforeAut = state.historial.length;
    sentMailSpy.length = 0;

    const resAut = await httpJson('POST', `/api/admin/asociados/${sol1.id}/autorizar`, {}, headers);
    assert.strictEqual(resAut.status, 200);
    assert.strictEqual(resAut.body.emailSent, true);
    await new Promise(r => setTimeout(r, 150));

    const txAutMails = sentMailSpy.filter(m => m.to === 'elena_asoc@ejemplo.com' && m.subject.includes('autorizada'));
    const adminAutMails = sentMailSpy.filter(m => m.subject.startsWith('[Notif Admin] Asociado autorizado'));
    assert.strictEqual(txAutMails.length, 1, 'Debe conservarse el correo transaccional de autorización al asociado');
    assert.strictEqual(adminAutMails.length, 2);

    const deltaAut = state.historial.slice(histBeforeAut);
    assert.strictEqual(deltaAut.length, 4);
    assert.ok(deltaAut.every(h => h.evento_codigo === 'asociado_autorizado' && h.es_prueba === 0));
    assert.ok(deltaAut.filter(h => h.canal === 'email').every(h => h.estado === 'ENVIADO' && /^<fase3c-\d+@idealandia\.local>$/.test(h.provider_message_id)));
    assert.strictEqual(deltaAut.find(h => h.canal === 'whatsapp').error_codigo, 'PROVIDER_DISABLED');
    assert.strictEqual(deltaAut.find(h => h.canal === 'sms').error_codigo, 'PROVIDER_DISABLED');
    const payloadAut = JSON.parse(deltaAut.find(h => h.canal === 'email').payload_contexto);
    assert.deepStrictEqual(Object.keys(payloadAut).sort(), ['email', 'fecha', 'nombre', 'revisor', 'solicitud_id']);
    assert.strictEqual(payloadAut.revisor, 'Admin Revisor Principal');
    console.log('  ✓ Autorización + correo transaccional + asociado_autorizado verificados');

    // -------------------------------------------------------------------------
    // FLUJO 4: Rechazo de Asociado sin validar correo -> invalidación inmediata de enlace + asociado_rechazado
    // -------------------------------------------------------------------------
    console.log('\n4. Probando Rechazo de Asociado + invalidación de enlace de validación + asociado_rechazado...');
    sentMailSpy.length = 0;
    const resNew2 = await httpJson('POST', '/api/register', {
        usuario: 'asoc_raul',
        password: 'Password123!',
        'password-rep': 'Password123!',
        nombre: 'Raúl Sin Validar',
        correo: 'raul_asoc@ejemplo.com',
        telefono: '5522334455',
        codigo_pais: 'MX',
        tipo_registro: 'asociado',
        servicio_id: 999,
        servicio_otro: 'Arquitectura Sustentable',
        descripcion_servicio: 'Proyectos residenciales de bajo impacto energético.'
    });
    assert.strictEqual(resNew2.status, 201);
    await new Promise(r => setTimeout(r, 150));

    const txVerifRaul = sentMailSpy.find(m => m.to === 'raul_asoc@ejemplo.com' && m.subject.includes('Valida tu correo'));
    const raulToken = txVerifRaul.text.match(/verificar_correo=([a-f0-9]+)/)[1];
    const userRaul = state.users.find(u => u.usuario === 'asoc_raul');
    const sol2 = state.solicitudesAsociado.find(s => s.usuario_id === userRaul.id);

    // Canal SMS deshabilitado en asociado_rechazado para validar regla de canal inactivo
    await httpJson('PATCH', `/api/admin/notificaciones/eventos/${evByCode.asociado_rechazado}/canales/sms`, { activo: false }, headers);

    const histBeforeRech = state.historial.length;
    sentMailSpy.length = 0;
    const resRech = await httpJson('POST', `/api/admin/asociados/${sol2.id}/rechazar`, {
        observaciones: 'No cumple con la cobertura geográfica mínima.'
    }, headers);
    assert.strictEqual(resRech.status, 200);
    await new Promise(r => setTimeout(r, 150));

    // Verificar invalidación inmediata del token de validación de correo
    const vcRaul = state.verificacionesCorreo.find(v => v.usuario_id === userRaul.id);
    assert.strictEqual(vcRaul.usado, 1, 'El enlace de validación debe invalidarse inmediatamente al rechazar');
    const resVerifyAfterReject = await httpJson('GET', `/api/asociados/verificar-correo/${raulToken}`);
    assert.strictEqual(resVerifyAfterReject.status, 400, 'Intentar validar correo después de rechazo debe fallar con 400');

    const txRechMails = sentMailSpy.filter(m => m.to === 'raul_asoc@ejemplo.com' && m.subject.includes('Actualización sobre tu solicitud'));
    const adminRechMails = sentMailSpy.filter(m => m.subject.startsWith('[Notif Admin] Asociado rechazado'));
    assert.strictEqual(txRechMails.length, 1);
    assert.strictEqual(adminRechMails.length, 2);

    const deltaRech = state.historial.slice(histBeforeRech);
    assert.strictEqual(deltaRech.length, 3, 'Solo 2 Email + 1 WhatsApp (SMS inactivo excluido)');
    assert.strictEqual(deltaRech.filter(h => h.canal === 'sms').length, 0);
    assert.ok(deltaRech.every(h => h.evento_codigo === 'asociado_rechazado' && h.es_prueba === 0));
    const payloadRech = JSON.parse(deltaRech.find(h => h.canal === 'email').payload_contexto);
    assert.deepStrictEqual(Object.keys(payloadRech).sort(), ['email', 'fecha', 'nombre', 'observaciones', 'revisor', 'solicitud_id']);
    console.log('  ✓ Rechazo + invalidación inmediata de verificación + canal SMS inactivo + asociado_rechazado verificados');

    // -------------------------------------------------------------------------
    // FLUJO 5: Resiliencia ante fallos (SMTP ERROR, BOOM_SYNC_ASOCIADO, BOOM_ASYNC_ASOCIADO)
    // -------------------------------------------------------------------------
    console.log('\n5. Probando tolerancia a fallos SMTP admin, BOOM_SYNC_ASOCIADO y BOOM_ASYNC_ASOCIADO...');
    const rollbacksBefore = state.txRollbacks;

    // 5a. Fallo SMTP admin durante nueva solicitud -> 201 OK + auditoría ERROR + sin rollback
    failAdminNotifSmtp = true;
    const histBeforeFailSmtp = state.historial.length;
    const resSmtpFail = await httpJson('POST', '/api/register', {
        usuario: 'asoc_smtp_fail',
        password: 'Password123!',
        'password-rep': 'Password123!',
        nombre: 'Sofía SMTP Fail',
        correo: 'sofia_fail@ejemplo.com',
        telefono: '5544556677',
        codigo_pais: 'MX',
        tipo_registro: 'asociado',
        servicio_id: 1,
        descripcion_servicio: 'Consultoría de prueba ante caída del correo admin.'
    });
    assert.strictEqual(resSmtpFail.status, 201);
    await new Promise(r => setTimeout(r, 150));
    const deltaFailSmtp = state.historial.slice(histBeforeFailSmtp);
    assert.ok(deltaFailSmtp.filter(h => h.canal === 'email').every(h => h.estado === 'ERROR' && h.error_codigo === 'ECONNREFUSED'));
    failAdminNotifSmtp = false;

    const solFail = state.solicitudesAsociado.find(s => s.usuario_id === state.users.find(u => u.usuario === 'asoc_smtp_fail').id);

    // 5b. Excepción síncrona y rechazo asíncrono directa en emitirEvento durante acciones admin
    const origEmit = serverExports.notificacionesService.emitirEvento;
    try {
        serverExports.notificacionesService.emitirEvento = () => { throw new Error('BOOM_SYNC_ASOCIADO'); };
        const resSync = await httpJson('POST', `/api/admin/asociados/${solFail.id}/mas-informacion`, {
            observaciones: 'Observación con fallo síncrono.'
        }, headers);
        assert.strictEqual(resSync.status, 200);

        serverExports.notificacionesService.emitirEvento = async () => { throw new Error('BOOM_ASYNC_ASOCIADO'); };
        const resAsync = await httpJson('POST', `/api/admin/asociados/${solFail.id}/rechazar`, {
            observaciones: 'Rechazo con rechazo asíncrono.'
        }, headers);
        assert.strictEqual(resAsync.status, 200);
        await new Promise(r => setTimeout(r, 80));
    } finally {
        serverExports.notificacionesService.emitirEvento = origEmit;
    }
    assert.strictEqual(state.txRollbacks, rollbacksBefore, 'Nunca debe producirse rollback por fallos del motor');
    console.log('  ✓ Fallo SMTP admin, BOOM_SYNC_ASOCIADO y BOOM_ASYNC_ASOCIADO contenidos sin rollback');

    // -------------------------------------------------------------------------
    // FLUJO 6: Regresión rápida de usuario_registrado y contacto_recibido + 0 llamadas WA/SMS
    // -------------------------------------------------------------------------
    console.log('\n6. Confirmando usuario_registrado, contacto_recibido y 0 llamadas externas WA/SMS...');
    const histBeforeU = state.historial.length;
    const resU = await httpJson('POST', '/api/register', {
        usuario: 'usr_convive_3c',
        password: 'Password123!',
        'password-rep': 'Password123!',
        nombre: 'Usuario Convive 3C',
        correo: 'usr3c@ejemplo.com',
        telefono: '5588990011',
        codigo_pais: 'MX',
        tipo_registro: 'usuario'
    });
    assert.strictEqual(resU.status, 201);
    const resC = await httpJson('POST', '/api/contacto', {
        nombre: 'Contacto Convive 3C',
        correo: 'c3c@ejemplo.com',
        mensaje: 'Verificación de convivencia en Fase 3C.'
    }, { 'X-Forwarded-For': '10.30.0.1' });
    assert.strictEqual(resC.status, 200);
    await new Promise(r => setTimeout(r, 150));

    const deltaUC = state.historial.slice(histBeforeU);
    assert.ok(deltaUC.some(h => h.evento_codigo === 'usuario_registrado' && h.es_prueba === 0 && h.estado === 'ENVIADO'));
    assert.ok(deltaUC.some(h => h.evento_codigo === 'contacto_recibido' && h.es_prueba === 0 && h.estado === 'ENVIADO'));
    assert.strictEqual(externalHttpCalls.length, 0, 'Cero llamadas externas para WhatsApp o SMS');
    console.log('  ✓ usuario_registrado, contacto_recibido y 0 llamadas externas WA/SMS confirmados');

    console.log('\n=== TODAS LAS 32 VERIFICACIONES DE FASE 3C PASARON EXITOSAMENTE (100% OK) ===\n');
    process.exit(0);
}

runTests().catch(err => {
    console.error('\n❌ FALLO EN PRUEBAS FASE 3C:', err);
    process.exit(1);
});
