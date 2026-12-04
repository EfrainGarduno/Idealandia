/**
 * tests/test_notificaciones_fase2.js
 *
 * Pruebas integrales de Fase 2 (Backend RBAC + Endpoints + Consola HTML/admin.js en Playwright + Seguridad):
 * - RBAC (401 sin token, 403 sin funcionalidad admin, 403 permisos insuficientes) en Cookie y Bearer.
 * - Prohibición de crear eventos arbitrarios (POST /eventos inexistente).
 * - Lectura de configuración y estado seguro de proveedores (sin secretos).
 * - Activación/desactivación de eventos y canales.
 * - Alta, edición, activación/desactivación y eliminación de destinatarios.
 * - Asociación y desasociación evento <-> destinatario + recibe_todos_eventos + exclusión de inactivos.
 * - Lectura/edición de plantillas y validación estricta de variables + separación variables_disponibles vs whatsapp_template_vars.
 * - Envío de prueba (respetando WhatsApp/SMS deshabilitados) y auditoría (es_prueba = 1).
 * - E2E Playwright en Administración -> Notificaciones: 4 subpestañas, cero secretos en frontend/localStorage/sessionStorage,
 *   regresión de bloques administrativos existentes.
 */

process.env.DB_HOST = '127.0.0.1';
process.env.DB_USER = 'test_user';
process.env.DB_PASSWORD = 'SecretDbPassword123';
process.env.DB_NAME = 'idealandia_dev';
process.env.PORT = '3095';
process.env.AUTH_SECRET = 'test_secret_fase2_notif_jwt';
process.env.SMTP_HOST = 'smtp.test.local';
process.env.SMTP_USER = 'notificaciones@test.local';
process.env.SMTP_PASS = 'SuperSecretSmtpPass987!';
process.env.WHATSAPP_ENABLED = 'false';
process.env.WHATSAPP_ACCESS_TOKEN = 'EAAG_TOP_SECRET_META_TOKEN_XYZ';
process.env.WHATSAPP_PHONE_NUMBER_ID = '987654321';
process.env.SMS_ENABLED = 'false';
process.env.SMS_PROVIDER = 'none';
global.__TESTING__ = true;

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const { chromium } = require('playwright');

const { INITIAL_EVENTOS_CATALOGO, VALID_CANALES, normalizeRecipientDestination } = require('../notificacionesService');

/**
 * Estado en memoria que replica fielmente RBAC y las 6 tablas de notificaciones
 * para probar el servidor Express real sin ensuciar idealandia_dev.
 */
function buildMockState() {
    const state = {
        // Usuarios de prueba para RBAC:
        // 1: Admin completo (funcionalidad administracion + todos los permisos notificaciones.* y existentes)
        // 2: Usuario estándar sin funcionalidad administracion
        // 3: Operador con funcionalidad administracion pero SOLO notificaciones.read (sin update/test/logs)
        users: {
            1: { id: 1, usuario: 'admin_notif', nombre: 'Admin Notif', jwt_version: 1, activo: 1, hasAdminFunc: true, perms: new Set(['admin.access', 'usuarios.read', 'finanzas.read', 'contexto.read', 'asesoria_pensiones.read', 'notificaciones.read', 'notificaciones.update', 'notificaciones.test', 'notificaciones.logs']) },
            2: { id: 2, usuario: 'user_normal', nombre: 'Usuario Normal', jwt_version: 1, activo: 1, hasAdminFunc: false, perms: new Set(['ideas.read']) },
            3: { id: 3, usuario: 'lector_notif', nombre: 'Solo Lectura', jwt_version: 1, activo: 1, hasAdminFunc: true, perms: new Set(['admin.access', 'notificaciones.read']) }
        },
        eventos: [],
        eventoCanales: [],
        destinatarios: [],
        eventoDestinatarios: [],
        plantillas: [],
        historial: []
    };

    let seq = { ev: 1, ec: 1, dest: 1, ed: 1, tpl: 1, hist: 1 };
    for (const ev of INITIAL_EVENTOS_CATALOGO) {
        const id = seq.ev++;
        state.eventos.push({
            id,
            codigo: ev.codigo,
            nombre: ev.nombre,
            descripcion: ev.descripcion,
            variables_disponibles: ev.variables_disponibles,
            activo: 1,
            es_sistema: 1,
            orden: ev.orden,
            updated_at: new Date().toISOString()
        });
        for (const canal of VALID_CANALES) {
            state.eventoCanales.push({ id: seq.ec++, evento_id: id, canal, activo: 0, updated_at: new Date().toISOString() });
            state.plantillas.push({
                id: seq.tpl++,
                evento_id: id,
                canal,
                asunto: canal === 'email' ? `${ev.nombre}: {{nombre}}` : null,
                cuerpo: canal === 'whatsapp'
                    ? `Evento ${ev.nombre} {{nombre}} {{fecha}}`
                    : `Evento ${ev.nombre}: {{nombre}} ({{fecha}})`,
                cuerpo_html: null,
                whatsapp_template_name: canal === 'whatsapp' ? `idealandia_${ev.codigo}` : null,
                whatsapp_template_lang: 'es_MX',
                whatsapp_template_vars: canal === 'whatsapp' ? ['nombre', 'fecha'] : null,
                activo: 1,
                version: 1,
                updated_at: new Date().toISOString()
            });
        }
    }
    return { state, seq };
}

const { state: dbState, seq } = buildMockState();

function handleMockSql(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    // Auth / verifyToken / RBAC queries de server.js
    if (/SELECT jwt_version, activo, nombre, email FROM usuarios WHERE id = \?/i.test(q) || /SELECT jwt_version FROM usuarios WHERE id = \?/i.test(q)) {
        const u = dbState.users[params[0]];
        return [u ? [u] : []];
    }
    if (/FROM usuario_roles ur/i.test(q) && /funcionalidades f/i.test(q)) {
        const u = dbState.users[params[0]];
        if (!u || !u.hasAdminFunc) return [[]];
        return [[{ id: 8, codigo: 'administracion', ruta: '/admin' }]];
    }
    if (/FROM usuario_roles ur/i.test(q) && /p\.codigo = \?/i.test(q)) {
        const u = dbState.users[params[0]];
        const permCode = params[1];
        if (u && u.perms.has(permCode)) {
            return [[{ id: 1, codigo: permCode, nombre: permCode }]];
        }
        return [[]];
    }
    if (/FROM usuario_roles ur/i.test(q) && /SELECT DISTINCT p\.codigo/i.test(q)) {
        const u = dbState.users[params[0]];
        if (!u) return [[]];
        return [Array.from(u.perms).map(c => ({ codigo: c }))];
    }
    if (/FROM acceso_permisos/i.test(q)) {
        return [[]];
    }

    // Notificaciones: Eventos y Canales
    if (/FROM notificaciones_eventos ORDER BY orden ASC/i.test(q)) {
        return [dbState.eventos.slice().sort((a, b) => a.orden - b.orden)];
    }
    if (/FROM notificaciones_eventos WHERE codigo = \?/i.test(q)) {
        return [dbState.eventos.filter(e => e.codigo === params[0]).slice(0, 1)];
    }
    if (/FROM notificaciones_eventos WHERE id = \?/i.test(q)) {
        return [dbState.eventos.filter(e => e.id === Number(params[0])).slice(0, 1)];
    }
    if (/FROM notificaciones_eventos WHERE id IN/i.test(q)) {
        const idSet = new Set(params.map(Number));
        return [dbState.eventos.filter(e => idSet.has(e.id)).map(e => ({ id: e.id }))];
    }
    if (/UPDATE notificaciones_eventos SET activo = \? WHERE id = \?/i.test(q)) {
        const ev = dbState.eventos.find(e => e.id === Number(params[1]));
        if (ev) ev.activo = Number(params[0]);
        return [{ affectedRows: ev ? 1 : 0 }];
    }
    if (/SELECT evento_id, canal, activo, updated_at FROM notificaciones_evento_canales/i.test(q)) {
        return [dbState.eventoCanales];
    }
    if (/SELECT canal FROM notificaciones_evento_canales WHERE evento_id = \? AND activo = 1/i.test(q)) {
        return [dbState.eventoCanales.filter(ec => ec.evento_id === Number(params[0]) && ec.activo === 1).map(ec => ({ canal: ec.canal }))];
    }
    if (/INSERT INTO notificaciones_evento_canales/i.test(q)) {
        const [evId, canal, activo] = params;
        const existing = dbState.eventoCanales.find(ec => ec.evento_id === Number(evId) && ec.canal === canal);
        if (existing) {
            existing.activo = Number(activo);
        } else {
            dbState.eventoCanales.push({ id: seq.ec++, evento_id: Number(evId), canal, activo: Number(activo) });
        }
        return [{ affectedRows: 1 }];
    }

    // Notificaciones: Destinatarios y M:N
    if (/SELECT id, canal, recibe_todos_eventos, activo FROM notificaciones_destinatarios WHERE activo = 1/i.test(q)) {
        return [dbState.destinatarios.filter(d => d.activo === 1)];
    }
    if (/SELECT evento_id, destinatario_id, activo FROM notificaciones_evento_destinatarios$/i.test(q)) {
        return [dbState.eventoDestinatarios];
    }
    if (/FROM notificaciones_destinatarios WHERE 1=1/i.test(q)) {
        let idx = 0;
        let list = dbState.destinatarios.slice();
        if (q.includes('AND canal = ?')) {
            const c = params[idx++];
            list = list.filter(d => d.canal === c);
        }
        if (q.includes('AND activo = ?')) {
            const a = Number(params[idx++]);
            list = list.filter(d => d.activo === a);
        }
        return [list];
    }
    if (/FROM notificaciones_evento_destinatarios ed JOIN notificaciones_eventos e/i.test(q)) {
        return [dbState.eventoDestinatarios.filter(l => l.activo === 1).map(l => {
            const ev = dbState.eventos.find(e => e.id === l.evento_id);
            return {
                destinatario_id: l.destinatario_id,
                evento_id: l.evento_id,
                evento_codigo: ev ? ev.codigo : '',
                evento_nombre: ev ? ev.nombre : '',
                activo: l.activo
            };
        })];
    }
    if (/FROM notificaciones_destinatarios d LEFT JOIN notificaciones_evento_destinatarios ed/i.test(q)) {
        const [eventoId, canal] = params;
        const list = dbState.destinatarios.filter(d => {
            if (d.canal !== canal || d.activo !== 1) return false;
            const link = dbState.eventoDestinatarios.find(ed => ed.destinatario_id === d.id && ed.evento_id === Number(eventoId));
            if (d.recibe_todos_eventos === 1) return !link || link.activo === 1;
            return Boolean(link && link.activo === 1);
        });
        return [list];
    }
    if (/FROM notificaciones_destinatarios WHERE id = \?/i.test(q)) {
        return [dbState.destinatarios.filter(d => d.id === Number(params[0])).slice(0, 1)];
    }
    if (/INSERT INTO notificaciones_destinatarios/i.test(q)) {
        const [canal, nombre_etiqueta, destino, recibe_todos_eventos, activo, notas] = params;
        if (dbState.destinatarios.some(d => d.canal === canal && d.destino === destino)) {
            const dup = new Error('Duplicate entry');
            dup.code = 'ER_DUP_ENTRY';
            throw dup;
        }
        const id = seq.dest++;
        dbState.destinatarios.push({
            id,
            canal,
            nombre_etiqueta,
            destino,
            recibe_todos_eventos: Number(recibe_todos_eventos),
            activo: Number(activo),
            notas,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        });
        return [{ insertId: id }];
    }
    if (/UPDATE notificaciones_destinatarios SET canal = \?/i.test(q)) {
        const [canal, nombre_etiqueta, destino, recibe_todos_eventos, activo, notas, , destId] = params;
        const idNum = Number(destId);
        if (dbState.destinatarios.some(d => d.id !== idNum && d.canal === canal && d.destino === destino)) {
            const dup = new Error('Duplicate entry');
            dup.code = 'ER_DUP_ENTRY';
            throw dup;
        }
        const d = dbState.destinatarios.find(x => x.id === idNum);
        if (d) {
            d.canal = canal;
            d.nombre_etiqueta = nombre_etiqueta;
            d.destino = destino;
            d.recibe_todos_eventos = Number(recibe_todos_eventos);
            d.activo = Number(activo);
            d.notas = notas;
        }
        return [{ affectedRows: d ? 1 : 0 }];
    }
    if (/UPDATE notificaciones_destinatarios SET activo = \?/i.test(q)) {
        const d = dbState.destinatarios.find(x => x.id === Number(params[2]));
        if (d) d.activo = Number(params[0]);
        return [{ affectedRows: d ? 1 : 0 }];
    }
    if (/UPDATE notificaciones_destinatarios SET recibe_todos_eventos = \?/i.test(q)) {
        const d = dbState.destinatarios.find(x => x.id === Number(params[2]));
        if (d) d.recibe_todos_eventos = Number(params[0]);
        return [{ affectedRows: d ? 1 : 0 }];
    }
    if (/DELETE FROM notificaciones_evento_destinatarios WHERE destinatario_id = \?/i.test(q)) {
        dbState.eventoDestinatarios = dbState.eventoDestinatarios.filter(ed => ed.destinatario_id !== Number(params[0]));
        return [{ affectedRows: 1 }];
    }
    if (/INSERT INTO notificaciones_evento_destinatarios/i.test(q)) {
        dbState.eventoDestinatarios.push({
            id: seq.ed++,
            evento_id: Number(params[0]),
            destinatario_id: Number(params[1]),
            activo: 1
        });
        return [{ insertId: seq.ed - 1 }];
    }
    if (/DELETE FROM notificaciones_destinatarios WHERE id = \?/i.test(q)) {
        const idNum = Number(params[0]);
        dbState.destinatarios = dbState.destinatarios.filter(d => d.id !== idNum);
        dbState.eventoDestinatarios = dbState.eventoDestinatarios.filter(ed => ed.destinatario_id !== idNum);
        return [{ affectedRows: 1 }];
    }

    // Plantillas
    if (/FROM notificaciones_plantillas p JOIN notificaciones_eventos e/i.test(q)) {
        let idx = 0;
        let list = dbState.plantillas.slice();
        if (q.includes('AND p.evento_id = ?')) {
            const evId = Number(params[idx++]);
            list = list.filter(p => p.evento_id === evId);
        }
        if (q.includes('AND p.canal = ?')) {
            const c = params[idx++];
            list = list.filter(p => p.canal === c);
        }
        return [list.map(p => {
            const ev = dbState.eventos.find(e => e.id === p.evento_id);
            return {
                ...p,
                evento_codigo: ev ? ev.codigo : '',
                evento_nombre: ev ? ev.nombre : '',
                variables_disponibles: ev ? ev.variables_disponibles : []
            };
        })];
    }
    if (/FROM notificaciones_plantillas WHERE evento_id = \? AND canal = \?/i.test(q)) {
        return [dbState.plantillas.filter(p => p.evento_id === Number(params[0]) && p.canal === params[1]).slice(0, 1)];
    }
    if (/FROM notificaciones_plantillas WHERE evento_id = \?/i.test(q)) {
        return [dbState.plantillas.filter(p => p.evento_id === Number(params[0]))];
    }
    if (/INSERT INTO notificaciones_plantillas/i.test(q)) {
        const [evId, canal, asunto, cuerpo, cuerpo_html, waName, waLang, waVars, activo] = params;
        const existing = dbState.plantillas.find(p => p.evento_id === Number(evId) && p.canal === canal);
        if (existing) {
            existing.asunto = asunto;
            existing.cuerpo = cuerpo;
            existing.cuerpo_html = cuerpo_html;
            existing.whatsapp_template_name = waName;
            existing.whatsapp_template_lang = waLang;
            existing.whatsapp_template_vars = waVars ? JSON.parse(waVars) : null;
            existing.activo = Number(activo);
            existing.version += 1;
            existing.updated_at = new Date().toISOString();
        } else {
            dbState.plantillas.push({
                id: seq.tpl++,
                evento_id: Number(evId),
                canal,
                asunto,
                cuerpo,
                cuerpo_html,
                whatsapp_template_name: waName,
                whatsapp_template_lang: waLang,
                whatsapp_template_vars: waVars ? JSON.parse(waVars) : null,
                activo: Number(activo),
                version: 1,
                updated_at: new Date().toISOString()
            });
        }
        return [{ affectedRows: 1 }];
    }

    // Historial
    if (/INSERT INTO notificaciones_historial/i.test(q)) {
        const id = seq.hist++;
        dbState.historial.push({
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
            duracion_ms: params[16],
            created_at: new Date().toISOString()
        });
        return [{ insertId: id }];
    }
    if (/SELECT COUNT\(\*\) AS total FROM notificaciones_historial/i.test(q) || /FROM notificaciones_historial WHERE 1=1/i.test(q)) {
        let idx = 0;
        let list = dbState.historial.slice();
        if (q.includes('AND evento_codigo = ?')) {
            const v = params[idx++];
            list = list.filter(h => h.evento_codigo === v);
        }
        if (q.includes('AND canal = ?')) {
            const v = params[idx++];
            list = list.filter(h => h.canal === v);
        }
        if (q.includes('AND estado = ?')) {
            const v = params[idx++];
            list = list.filter(h => h.estado === v);
        }
        if (q.includes('AND es_prueba = ?')) {
            const v = Number(params[idx++]);
            list = list.filter(h => Number(h.es_prueba) === v);
        }
        if (/SELECT COUNT\(\*\) AS total/i.test(q)) {
            return [[{ total: list.length }]];
        }
        list.sort((a, b) => b.id - a.id);
        return [list];
    }

    // Otros módulos admin (para verificar regresión en Playwright si hace syncAdminTabsAndPermissions)
    if (/FROM ai_contexto|FROM instituciones_financieras|FROM pensiones_indicadores|FROM usuarios|FROM roles/i.test(q)) {
        return [[]];
    }
    return [[]];
}

mysql.createPool = function() {
    const connObj = {
        execute: async (sql, params) => handleMockSql(sql, params),
        query: async (sql, params) => handleMockSql(sql, params),
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {}
    };
    return {
        getConnection: async () => connObj,
        execute: async (sql, params) => handleMockSql(sql, params),
        query: async (sql, params) => handleMockSql(sql, params)
    };
};

const serverExports = require('../server');

const sentEmailsMock = [];
serverExports.initMailTransporter({
    async sendMail(mail) {
        sentEmailsMock.push(mail);
        return { messageId: `<test-msg-${sentEmailsMock.length}@idealandia.local>`, response: '250 2.0.0 OK' };
    }
});

function makeToken(userId) {
    return jwt.sign({ id: userId, jwt_version: 1 }, process.env.AUTH_SECRET, { expiresIn: '1h' });
}

function httpJson(method, urlPath, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const raw = body !== null ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: '127.0.0.1',
            port: 3095,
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
                resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw: data });
            });
        });
        req.on('error', reject);
        if (raw) req.write(raw);
        req.end();
    });
}

async function runTests() {
    console.log('\n=== PRUEBAS FASE 2 — ENDPOINTS, RBAC, SEGURIDAD Y CONSOLA NOTIFICACIONES ===\n');
    await new Promise(r => setTimeout(r, 250));

    const adminToken = makeToken(1);
    const normalToken = makeToken(2);
    const readerToken = makeToken(3);

    // -------------------------------------------------------------------------
    // 1. RBAC y seguridad de API
    // -------------------------------------------------------------------------
    console.log('1. Validando RBAC en /api/admin/notificaciones/* (Cookie y Bearer)...');
    let r = await httpJson('GET', '/api/admin/notificaciones/eventos');
    assert.strictEqual(r.status, 401, 'Sin token debe devolver 401');

    r = await httpJson('GET', '/api/admin/notificaciones/eventos', null, { Authorization: `Bearer ${normalToken}` });
    assert.strictEqual(r.status, 403, 'Usuario sin funcionalidad administracion debe devolver 403');

    // Usuario con notificaciones.read puede leer, pero NO editar/probar/ver historial
    r = await httpJson('GET', '/api/admin/notificaciones/eventos', null, { Cookie: `auth_token=${readerToken}` });
    assert.strictEqual(r.status, 200, 'Reader con notificaciones.read debe poder leer vía Cookie');
    assert.strictEqual(r.body.eventos.length, 6);

    r = await httpJson('PATCH', '/api/admin/notificaciones/eventos/1/canales/email', { activo: true }, { Authorization: `Bearer ${readerToken}` });
    assert.strictEqual(r.status, 403, 'Sin notificaciones.update debe devolver 403');

    r = await httpJson('POST', '/api/admin/notificaciones/prueba', { canal: 'email', destino: 'x@y.com' }, { Authorization: `Bearer ${readerToken}` });
    assert.strictEqual(r.status, 403, 'Sin notificaciones.test debe devolver 403');

    r = await httpJson('GET', '/api/admin/notificaciones/historial', null, { Authorization: `Bearer ${readerToken}` });
    assert.strictEqual(r.status, 403, 'Sin notificaciones.logs debe devolver 403');

    // Verificar NO creación arbitraria de eventos
    r = await httpJson('POST', '/api/admin/notificaciones/eventos', { codigo: 'inventado' }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 404, 'POST /api/admin/notificaciones/eventos NO debe existir');

    // Estado de proveedores NO debe exponer credenciales
    r = await httpJson('GET', '/api/admin/notificaciones/estado-proveedores', null, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 200);
    const rawStateStr = JSON.stringify(r.body);
    assert.ok(!rawStateStr.includes(process.env.WHATSAPP_ACCESS_TOKEN), 'Nunca exponer WHATSAPP_ACCESS_TOKEN');
    assert.ok(!rawStateStr.includes(process.env.SMTP_PASS), 'Nunca exponer SMTP_PASS');
    assert.strictEqual(r.body.proveedores.whatsapp.configured, false);
    assert.strictEqual(r.body.proveedores.sms.configured, false);
    assert.strictEqual(r.body.proveedores.email.configured, true);
    console.log('  ✓ RBAC (401/403/200), Cookie + Bearer, sin creación de eventos y cero secretos filtrados');

    // -------------------------------------------------------------------------
    // 2. Activación/desactivación de canales, CRUD destinatarios y M:N Eventos
    // -------------------------------------------------------------------------
    console.log('\n2. Validando canales por evento, CRUD de destinatarios y asociación Evento <-> Destinatario...');
    r = await httpJson('PATCH', '/api/admin/notificaciones/eventos/1/canales/email', { activo: true }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.configuracion.activo, 1);

    r = await httpJson('PATCH', '/api/admin/notificaciones/eventos/1/canales/telegram', { activo: true }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 400, 'Canal no soportado debe devolver 400');

    // Alta de destinatarios: Efraín (todos los eventos), Mayra (solo asociado_autorizado), Inactivo
    r = await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email',
        nombre_etiqueta: 'Efraín',
        destino: 'efrain@idealandia.com.mx',
        recibe_todos_eventos: true,
        activo: true,
        notas: 'Recibe todo'
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 201);
    const efrainId = r.body.destinatario.id;

    // Mayra solo para contacto_recibido (id 2)
    r = await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email',
        nombre_etiqueta: 'Mayra',
        destino: 'mayra@idealandia.com.mx',
        recibe_todos_eventos: false,
        activo: true,
        evento_ids: [2]
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 201);
    const mayraId = r.body.destinatario.id;

    // WhatsApp validación E.164 y error por teléfono inválido
    r = await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'whatsapp',
        nombre_etiqueta: 'Tel Inválido',
        destino: '123'
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 400);

    r = await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'whatsapp',
        nombre_etiqueta: 'Efraín WA',
        destino: '5512345678',
        recibe_todos_eventos: true
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.destinatario.destino, '+525512345678', 'Debe normalizar a E.164');
    const waDestId = r.body.destinatario.id;

    // Duplicado -> 409
    r = await httpJson('POST', '/api/admin/notificaciones/destinatarios', {
        canal: 'email',
        nombre_etiqueta: 'Duplicado',
        destino: 'EFRAIN@idealandia.com.mx'
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 409);

    // Probar motor con recibe_todos_eventos, eventos específicos y desactivación
    // Evento 1 = usuario_registrado (email activo = 1): Efraín sí, Mayra no (solo tiene evento 2)
    let emitRes = await serverExports.notificacionesService.emitirEvento('usuario_registrado', {
        usuario: 'ana_prueba',
        nombre: 'Ana Prueba',
        email: 'ana@test.com',
        telefono: '+525500001111'
    });
    assert.strictEqual(emitRes.results.length, 1);
    assert.strictEqual(emitRes.results[0].destino, 'efrain@idealandia.com.mx');

    // Asociar Mayra ahora al evento 1 vía PUT /destinatarios/:id/eventos
    r = await httpJson('PUT', `/api/admin/notificaciones/destinatarios/${mayraId}/eventos`, {
        recibe_todos_eventos: false,
        evento_ids: [1, 2]
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 200);

    // Desactivar a Efraín (activo = false) -> debe quedar excluido del envío
    r = await httpJson('PATCH', `/api/admin/notificaciones/destinatarios/${efrainId}/estado`, { activo: false }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 200);

    emitRes = await serverExports.notificacionesService.emitirEvento('usuario_registrado', {
        usuario: 'pedro_prueba',
        nombre: 'Pedro Prueba',
        email: 'pedro@test.com',
        telefono: '+525500002222'
    });
    assert.strictEqual(emitRes.results.length, 1);
    assert.strictEqual(emitRes.results[0].destino, 'mayra@idealandia.com.mx', 'Efraín inactivo debe ser excluido; Mayra recién asociada debe recibirlo');

    // Reactivar Efraín para pruebas siguientes y probar edición/eliminación
    await httpJson('PATCH', `/api/admin/notificaciones/destinatarios/${efrainId}/estado`, { activo: true }, { Authorization: `Bearer ${adminToken}` });
    r = await httpJson('PUT', `/api/admin/notificaciones/destinatarios/${mayraId}`, {
        nombre_etiqueta: 'Mayra Editada',
        notas: 'Actualizada desde test'
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.destinatario.nombre_etiqueta, 'Mayra Editada');
    console.log('  ✓ Canales, CRUD destinatarios, M:N evento-destinatario, recibe_todos_eventos y exclusión de inactivos validados');

    // -------------------------------------------------------------------------
    // 3. Plantillas y validación estricta de variables
    // -------------------------------------------------------------------------
    console.log('\n3. Validando lectura/edición de plantillas y validación de variables...');
    r = await httpJson('GET', '/api/admin/notificaciones/plantillas?evento_id=1', null, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.plantillas.length, 3);

    // Intentar usar variable no permitida en evento 1 -> debe rechazar 400
    r = await httpJson('PUT', '/api/admin/notificaciones/plantillas/1/email', {
        asunto: 'Alta {{variable_inexistente}}',
        cuerpo: 'Hola {{nombre}}'
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.code, 'INVALID_TEMPLATE_VARIABLES');

    // WhatsApp: validar que whatsapp_template_vars rechace variables fuera de variables_disponibles
    r = await httpJson('PUT', '/api/admin/notificaciones/plantillas/1/whatsapp', {
        cuerpo: 'Nuevo {{usuario}} ({{nombre}})',
        whatsapp_template_name: 'idealandia_usuario_custom',
        whatsapp_template_vars: ['usuario', 'campo_inventado']
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.code, 'INVALID_WHATSAPP_VARS');

    // Actualización válida en WhatsApp conservando separación variables_disponibles vs whatsapp_template_vars
    r = await httpJson('PUT', '/api/admin/notificaciones/plantillas/1/whatsapp', {
        cuerpo: 'Nuevo usuario {{usuario}} - {{nombre}} ({{fecha}})',
        whatsapp_template_name: 'idealandia_usuario_v2',
        whatsapp_template_lang: 'es_MX',
        whatsapp_template_vars: ['usuario', 'nombre', 'fecha']
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.plantilla.whatsapp_template_vars, ['usuario', 'nombre', 'fecha']);
    assert.ok(r.body.plantilla.variables_disponibles.includes('telefono'), 'variables_disponibles del evento debe permanecer intacto');
    assert.strictEqual(r.body.plantilla.version, 2);
    console.log('  ✓ Plantillas, validación de variables y separación variables_disponibles vs whatsapp_template_vars validadas');

    // -------------------------------------------------------------------------
    // 4. Envío de prueba e historial/auditoría
    // -------------------------------------------------------------------------
    console.log('\n4. Validando envío de prueba (es_prueba = 1) e historial...');
    r = await httpJson('POST', '/api/admin/notificaciones/prueba', {
        canal: 'whatsapp',
        destinatario_id: waDestId,
        evento_codigo: 'usuario_registrado'
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.resultado.estado, 'OMITIDO', 'WhatsApp deshabilitado no debe llamar API externa y debe quedar OMITIDO');
    assert.strictEqual(r.body.resultado.errorCode, 'PROVIDER_DISABLED');

    r = await httpJson('POST', '/api/admin/notificaciones/prueba', {
        canal: 'email',
        destinatario_id: efrainId,
        evento_codigo: 'usuario_registrado'
    }, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.resultado.estado, 'ENVIADO');

    r = await httpJson('GET', '/api/admin/notificaciones/historial?es_prueba=1', null, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.registros.length >= 2, 'Historial debe contener las pruebas con es_prueba = 1');
    assert.ok(r.body.registros.every(item => Number(item.es_prueba) === 1));

    // Eliminar destinatario y confirmar que el historial conserva registro
    const histCountBeforeDel = dbState.historial.length;
    r = await httpJson('DELETE', `/api/admin/notificaciones/destinatarios/${waDestId}`, null, { Authorization: `Bearer ${adminToken}` });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(dbState.historial.length, histCountBeforeDel, 'Eliminar destinatario NO debe borrar su auditoría histórica');
    console.log('  ✓ Pruebas (es_prueba = 1), respeto a proveedores deshabilitados y auditoría validados');

    // -------------------------------------------------------------------------
    // 5. E2E Consola Administración -> Notificaciones en Playwright + Regresión + Seguridad frontend
    // -------------------------------------------------------------------------
    console.log('\n5. Validando Consola Administración -> Notificaciones en Playwright (UI, Seguridad y Regresión)...');
    const browser = await chromium.launch({ headless: true });
    try {
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 850 } });
        await ctx.addCookies([{
            name: 'auth_token',
            value: adminToken,
            domain: '127.0.0.1',
            path: '/',
            httpOnly: true
        }]);
        const page = await ctx.newPage();
        const pageErrors = [];
        page.on('pageerror', err => pageErrors.push(err.message));

        // Verificar intento de acceder a secretos desde respuestas HTTP / almacenamiento / HTML
        const capturedResponses = [];
        page.on('response', async (resp) => {
            if (resp.url().includes('/api/admin/notificaciones')) {
                try { capturedResponses.push(await resp.text()); } catch (_) {}
            }
        });

        await page.route('https://**', route => route.abort());
        await page.route('**/api/me', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ user: { id: 1, usuario: 'admin_notif', nombre: 'Admin Notif', rol: 'administrador' } })
        }));
        await page.route('**/api/menu', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ menu: [{ id: 'inicio', nombre: 'Inicio', seccion: 'inicio', permitido: true }, { id: 'admin', nombre: 'Administración', seccion: 'admin', permitido: true }] })
        }));
        await page.route('**/api/visitas', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version: '1.0', visitas: 1 }) }));

        await page.goto('http://127.0.0.1:3095/', { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(400);

        // Abrir Administración y hacer clic en bloque Notificaciones
        await page.evaluate(() => {
            document.querySelectorAll('.content-section').forEach(s => s.style.display = (s.id === 'admin' ? 'flex' : 'none'));
        });
        await page.waitForSelector('.admin-nav-block-btn[data-block="admin-block-notificaciones"]', { state: 'visible', timeout: 5000 });
        await page.click('.admin-nav-block-btn[data-block="admin-block-notificaciones"]');
        await page.waitForSelector('#admin-notif-eventos-tbody tr', { timeout: 5000 });

        const evRows = await page.$$eval('#admin-notif-eventos-tbody tr', trs => trs.length);
        assert.strictEqual(evRows, 6, 'Consola debe listar exactamente los 6 eventos en Eventos y Canales');

        // Sub-tab Destinatarios
        await page.click('.admin-notif-subtab-btn[data-notiftab="admin-notif-destinatarios"]');
        await page.waitForSelector('#admin-notif-destinatarios-tbody tr', { timeout: 5000 });
        await page.click('#admin-notif-btn-nuevo-dest');
        await page.fill('#notif-dest-nombre', 'Destinatario UI E2E');
        await page.selectOption('#notif-dest-canal', 'sms');
        await page.fill('#notif-dest-destino', '5544445555');
        await page.click('#form-notif-destinatario button[type="submit"]');
        await page.waitForFunction(() => document.getElementById('admin-notif-destinatarios-tbody').innerText.includes('Destinatario UI E2E'), null, { timeout: 4000 });

        // Sub-tab Plantillas y Mensajes
        await page.click('.admin-notif-subtab-btn[data-notiftab="admin-notif-plantillas"]');
        await page.waitForSelector('#admin-notif-plantillas-tbody tr', { timeout: 5000 });

        // Sub-tab Pruebas y Auditoría -> Enviar prueba
        await page.click('.admin-notif-subtab-btn[data-notiftab="admin-notif-auditoria"]');
        await page.waitForSelector('#admin-notif-btn-enviar-prueba', { state: 'visible', timeout: 5000 });
        await page.selectOption('#admin-notif-prueba-canal', 'sms');
        await page.fill('#admin-notif-prueba-destino', '+525544445555');
        await page.click('#admin-notif-btn-enviar-prueba');
        await page.waitForFunction(() => document.getElementById('admin-notif-prueba-resultado').style.display === 'block', null, { timeout: 4000 });

        // Verificar ausencia absoluta de secretos en frontend, localStorage y sessionStorage
        const secAudit = await page.evaluate(() => ({
            html: document.documentElement.innerHTML,
            ls: JSON.stringify(localStorage),
            ss: JSON.stringify(sessionStorage),
            globalDump: Object.keys(window).filter(k => /whatsapp|twilio|smtp_pass/i.test(k))
        }));
        assert.ok(!secAudit.html.includes('EAAG_TOP_SECRET_META_TOKEN_XYZ'), 'HTML no debe contener token WhatsApp');
        assert.ok(!secAudit.html.includes('SuperSecretSmtpPass987!'), 'HTML no debe contener SMTP_PASS');
        assert.ok(!secAudit.ls.includes('EAAG_TOP_SECRET_META_TOKEN_XYZ') && !secAudit.ss.includes('EAAG_TOP_SECRET_META_TOKEN_XYZ'), 'Storage no debe contener secretos');
        assert.strictEqual(secAudit.globalDump.length, 0);
        for (const payload of capturedResponses) {
            assert.ok(!payload.includes('EAAG_TOP_SECRET_META_TOKEN_XYZ'), 'Ninguna respuesta JSON a frontend debe contener credenciales');
            assert.ok(!payload.includes('SuperSecretSmtpPass987!'));
        }

        // Regresión: verificar que bloques administrativos existentes (Consola, Planes, Finanzas, Contexto, Pensiones) siguen operando
        for (const blockId of ['admin-block-consola', 'admin-block-planes', 'admin-block-finanzas', 'admin-block-contexto', 'admin-block-pensiones']) {
            await page.click(`.admin-nav-block-btn[data-block="${blockId}"]`);
            await page.waitForTimeout(100);
            const vis = await page.$eval(`#${blockId}`, el => el.style.display);
            assert.strictEqual(vis, 'block', `Bloque existente ${blockId} debe seguir abriendo correctamente`);
        }

        assert.strictEqual(pageErrors.length, 0, `No debe haber errores JS en consola Admin: ${pageErrors.join('; ')}`);
        await ctx.close();

        // Verificar usuario con permisos insuficientes NO ve ni puede operar Administración -> Notificaciones
        const ctxReader = await browser.newContext();
        await ctxReader.addCookies([{ name: 'auth_token', value: readerToken, domain: '127.0.0.1', path: '/', httpOnly: true }]);
        const readerPage = await ctxReader.newPage();
        await readerPage.route('https://**', route => route.abort());
        await readerPage.route('**/api/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 3, usuario: 'lector_notif', nombre: 'Lector', rol: 'Especial' } }) }));
        await readerPage.route('**/api/menu', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ menu: [{ id: 'admin', nombre: 'Admin', seccion: 'admin', permitido: true }] }) }));
        await readerPage.route('**/api/visitas', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
        await readerPage.goto('http://127.0.0.1:3095/', { waitUntil: 'domcontentloaded' });
        await readerPage.waitForTimeout(300);
        await readerPage.evaluate(() => {
            document.querySelectorAll('.content-section').forEach(s => s.style.display = (s.id === 'admin' ? 'flex' : 'none'));
        });
        await readerPage.waitForTimeout(300);
        await readerPage.click('.admin-nav-block-btn[data-block="admin-block-notificaciones"]');
        await readerPage.waitForTimeout(200);
        const canClickAdd = await readerPage.$eval('#admin-notif-btn-nuevo-dest', el => el.disabled);
        const canClickTest = await readerPage.$eval('#admin-notif-btn-enviar-prueba', el => el.disabled);
        assert.strictEqual(canClickAdd, true, 'Usuario sin notificaciones.update debe ver botón Agregar deshabilitado');
        assert.strictEqual(canClickTest, true, 'Usuario sin notificaciones.test debe ver botón Prueba deshabilitado');
        // Al tener notificaciones.read sin notificaciones.update, el usuario no debe recibir éxito al intentar crear
        const readerTryCreate = await readerPage.evaluate(async () => {
            const resp = await fetch('/api/admin/notificaciones/destinatarios', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ canal: 'email', nombre_etiqueta: 'Hack', destino: 'hack@test.com' })
            });
            return resp.status;
        });
        assert.strictEqual(readerTryCreate, 403, 'Intento de creación desde frontend sin notificaciones.update debe ser rechazado con 403');

        await ctxReader.close();
        console.log('  ✓ Consola UI, 4 subpestañas, cero secretos expuestos, permisos insuficientes y regresión de bloques validados');
    } finally {
        await browser.close();
    }

    // -------------------------------------------------------------------------
    // 6. Verificar que únicamente existan eventos válidos del catálogo en server.js
    // -------------------------------------------------------------------------
    console.log('\n6. Verificando catálogo estricto de eventos conectados en server.js...');
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const emitMatches = [...serverSrc.matchAll(/emitirEvento\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
    const allowedCatalogCodes = new Set(INITIAL_EVENTOS_CATALOGO.map(e => e.codigo));
    assert.ok(emitMatches.every(code => allowedCatalogCodes.has(code)), 'Solo deben emitirse eventos declarados en el catálogo');
    console.log('  ✓ Únicamente eventos autorizados del catálogo conectados en server.js');

    console.log('\n=== TODAS LAS PRUEBAS DE FASE 2 PASARON EXITOSAMENTE (100% OK) ===\n');
    process.exit(0);
}

runTests().catch(err => {
    console.error('\n❌ FALLO EN PRUEBAS FASE 2:', err);
    process.exit(1);
});
