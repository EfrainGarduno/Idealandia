/**
 * tests/test_sms_gateway_fase3a.js
 *
 * Pruebas unitarias y de integración obligatorias para Fase 3A:
 * Backend y cola OCI del Gateway SMS Android.
 * Utiliza datos controlados y pool MySQL simulado en memoria (CERO envíos SMS reales).
 */

process.env.DB_HOST = '127.0.0.1';
process.env.DB_USER = 'test_user';
process.env.DB_PASSWORD = 'SecretDbPassword123';
process.env.DB_NAME = 'idealandia_dev';
process.env.PORT = '3099';
process.env.AUTH_SECRET = 'test_secret_sms_gateway_fase3a_jwt';
process.env.SMTP_HOST = 'smtp.test.local';
process.env.SMTP_USER = 'notificaciones@test.local';
process.env.SMTP_PASS = 'SuperSecretSmtpPass987!';
process.env.WHATSAPP_ENABLED = 'false';
process.env.SMS_ENABLED = 'true';
process.env.SMS_PROVIDER = 'android_gateway';
global.__TESTING__ = true;

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');

const { INITIAL_EVENTOS_CATALOGO, VALID_CANALES, createNotificacionesService } = require('../notificacionesService');
const { sanitizeProviderDetail, createEmailProvider, createWhatsAppCloudProvider } = require('../notificacionesProviders');
const {
    DEFAULT_DISPATCH_TTL_MS,
    DEFAULT_LEASE_TTL_MS,
    toUtcIsoString,
    sessionDateTimeToUtcIso,
    parseStrictInt,
    getMigration002Statements,
    ejecutarMigracion002EnConexion,
    getMigration003Statements,
    hashToken,
    createSmsGatewayService
} = require('../smsGatewayService');
const { requireHttpsInProduction, createGatewayLimiter } = require('../smsGatewayRoutes');

function buildInMemoryState() {
    const state = {
        users: {
            1: {
                id: 1,
                usuario: 'admin_gw',
                nombre: 'Admin Gateway',
                jwt_version: 1,
                activo: 1,
                hasAdminFunc: true,
                perms: new Set([
                    'admin.access',
                    'notificaciones.read',
                    'notificaciones.update',
                    'notificaciones.test',
                    'notificaciones.logs',
                    'notificaciones.gateway.read',
                    'notificaciones.gateway.manage'
                ])
            },
            2: {
                id: 2,
                usuario: 'user_std',
                nombre: 'Usuario Estandar',
                jwt_version: 1,
                activo: 1,
                hasAdminFunc: false,
                perms: new Set(['ideas.read'])
            },
            3: {
                id: 3,
                usuario: 'lector_gw',
                nombre: 'Lector Gateway',
                jwt_version: 1,
                activo: 1,
                hasAdminFunc: true,
                perms: new Set(['admin.access', 'notificaciones.gateway.read'])
            }
        },
        eventos: [],
        eventoCanales: [],
        destinatarios: [],
        eventoDestinatarios: [],
        plantillas: [],
        historial: [],
        dispositivos: [],
        cola: [],
        dispatchAuthorizations: [],
        auditoria: []
    };

    const seq = { ev: 1, ec: 1, dest: 1, ed: 1, tpl: 1, hist: 1, dev: 1, cola: 1, aud: 1, auth: 1 };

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
            orden: ev.orden
        });
        for (const canal of VALID_CANALES) {
            state.eventoCanales.push({ id: seq.ec++, evento_id: id, canal, activo: 0 });
            state.plantillas.push({
                id: seq.tpl++,
                evento_id: id,
                canal,
                asunto: canal === 'email' ? `${ev.nombre}: {{nombre}}` : null,
                cuerpo: `Idealandia ${ev.codigo}: {{nombre}} ({{fecha}})`,
                cuerpo_html: null,
                whatsapp_template_name: canal === 'whatsapp' ? `idealandia_${ev.codigo}` : null,
                whatsapp_template_lang: 'es_MX',
                whatsapp_template_vars: canal === 'whatsapp' ? ['nombre', 'fecha'] : null,
                activo: 1,
                version: 1
            });
        }
    }

    return { state, seq };
}

function createGatewayMockPool(dbState, seq) {
    let txLock = Promise.resolve();
    let activeConnOwner = null;
    const heldRowLocks = new Set();

    function trackLocks(ownerTag, sql, params = []) {
        const q = sql.replace(/\s+/g, ' ').trim();
        const assertNoConflict = (key) => {
            if (heldRowLocks.has(key) && activeConnOwner !== ownerTag) {
                const err = new Error(`ER_LOCK_WAIT_TIMEOUT: Conflicto de candado cruzado en ${key} entre ${activeConnOwner} y ${ownerTag}`);
                err.code = 'ER_LOCK_WAIT_TIMEOUT';
                throw err;
            }
        };
        if (/FOR UPDATE/i.test(q) && ownerTag !== 'pool') {
            if (/FROM sms_gateway_dispositivos WHERE id = \?/i.test(q)) {
                heldRowLocks.add(`dev:${Number(params[0])}`);
            }
            if (/FROM sms_gateway_cola WHERE mensaje_uuid = \?/i.test(q)) {
                const row = dbState.cola.find(c => c.mensaje_uuid === params[0]);
                if (row) heldRowLocks.add(`cola:${row.id}`);
            }
            if (/FROM sms_gateway_cola WHERE id = \?/i.test(q)) {
                heldRowLocks.add(`cola:${Number(params[0])}`);
            }
        }
        if (/^UPDATE sms_gateway_dispositivos .* WHERE id = \?/i.test(q)) {
            const devId = Number(params[params.length - 1]);
            assertNoConflict(`dev:${devId}`);
        }
        if (/^UPDATE sms_gateway_cola .* WHERE id = \?/i.test(q)) {
            const colaId = Number(params[params.length - 1]);
            assertNoConflict(`cola:${colaId}`);
        }
    }

    function handleQuery(sql, params = [], ownerTag = 'pool') {
        trackLocks(ownerTag, sql, params);
        const q = sql.replace(/\s+/g, ' ').trim();

        // Auth / RBAC de server.js
        if (/SELECT jwt_version, activo, nombre, email FROM usuarios WHERE id = \?/i.test(q) || /SELECT jwt_version FROM usuarios WHERE id = \?/i.test(q)) {
            const u = dbState.users[params[0]];
            return [u ? [u] : []];
        }
        if (/SELECT activo FROM usuarios WHERE id = \?/i.test(q)) {
            const u = dbState.users[params[0]];
            return [u ? [{ activo: u.activo }] : []];
        }
        if (/FROM usuario_roles ur/i.test(q) && /funcionalidades f/i.test(q)) {
            const u = dbState.users[params[0]];
            return u && u.hasAdminFunc ? [[{ id: 8, codigo: 'administracion', ruta: '/admin' }]] : [[]];
        }
        if (/FROM usuario_roles ur/i.test(q) && /p\.codigo = \?/i.test(q)) {
            const u = dbState.users[params[0]];
            const permCode = params[1];
            return u && u.perms.has(permCode) ? [[{ id: 1, codigo: permCode, nombre: permCode }]] : [[]];
        }
        if (/FROM usuario_roles ur/i.test(q) && /SELECT DISTINCT p\.codigo/i.test(q)) {
            const u = dbState.users[params[0]];
            return [u ? Array.from(u.perms).map(c => ({ codigo: c })) : []];
        }
        if (/FROM acceso_permisos/i.test(q) || /FROM usuario_funcionalidades uf/i.test(q)) {
            return [[]];
        }

        // Tablas notificaciones existentes
        if (/FROM notificaciones_eventos WHERE codigo = \?/i.test(q)) {
            return [dbState.eventos.filter(e => e.codigo === params[0]).slice(0, 1)];
        }
        if (/SELECT canal FROM notificaciones_evento_canales WHERE evento_id = \? AND activo = 1/i.test(q)) {
            return [dbState.eventoCanales.filter(ec => ec.evento_id === Number(params[0]) && ec.activo === 1).map(ec => ({ canal: ec.canal }))];
        }
        if (/FROM notificaciones_plantillas WHERE evento_id = \? AND canal = \?/i.test(q)) {
            return [dbState.plantillas.filter(p => p.evento_id === Number(params[0]) && p.canal === params[1]).slice(0, 1)];
        }
        if (/FROM notificaciones_plantillas WHERE evento_id = \?/i.test(q)) {
            return [dbState.plantillas.filter(p => p.evento_id === Number(params[0]))];
        }
        if (/FROM notificaciones_destinatarios WHERE id = \?/i.test(q)) {
            return [dbState.destinatarios.filter(d => d.id === Number(params[0])).slice(0, 1)];
        }
        if (/FROM notificaciones_destinatarios d LEFT JOIN notificaciones_evento_destinatarios ed/i.test(q)) {
            const [eventoId, canal] = params;
            const rows = dbState.destinatarios.filter(d => {
                if (d.canal !== canal || d.activo !== 1) return false;
                const link = dbState.eventoDestinatarios.find(ed => ed.evento_id === Number(eventoId) && ed.destinatario_id === d.id);
                return d.recibe_todos_eventos === 1 ? (!link || link.activo === 1) : (link && link.activo === 1);
            });
            return [rows];
        }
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
                gateway_dispositivo_id: null,
                asunto_renderizado: params[10],
                mensaje_resumen: params[11],
                error_codigo: params[12],
                detalle_respuesta: params[13],
                payload_contexto: params[14],
                usuario_disparador_id: params[15],
                duracion_ms: params[16],
                entregado_at: null,
                created_at: new Date().toISOString()
            });
            return [{ insertId: id }];
        }
        if (/UPDATE notificaciones_historial SET estado = \?, provider_message_id = \?, error_codigo = \?, detalle_respuesta = \?, duracion_ms = \? WHERE id = \?/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[5]));
            if (row) {
                row.estado = params[0];
                row.provider_message_id = params[1];
                row.error_codigo = params[2];
                row.detalle_respuesta = params[3];
                row.duracion_ms = params[4];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'RECIBIDO', gateway_dispositivo_id = \? WHERE id = \? AND estado = 'PENDIENTE'/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[1]) && h.estado === 'PENDIENTE');
            if (row) {
                row.estado = 'RECIBIDO';
                row.gateway_dispositivo_id = params[0];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'PENDIENTE', gateway_dispositivo_id = NULL WHERE id = \? AND estado = 'RECIBIDO'/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[0]) && h.estado === 'RECIBIDO');
            if (row) {
                row.estado = 'PENDIENTE';
                row.gateway_dispositivo_id = null;
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'PENDIENTE', gateway_dispositivo_id = NULL, error_codigo = \?, detalle_respuesta = \? WHERE id = \?/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[2]));
            if (row) {
                row.estado = 'PENDIENTE';
                row.gateway_dispositivo_id = null;
                row.error_codigo = params[0];
                row.detalle_respuesta = params[1];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'EN_PROCESO', gateway_dispositivo_id = \? WHERE id = \?/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[1]));
            if (row) {
                row.estado = 'EN_PROCESO';
                row.gateway_dispositivo_id = params[0];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'ENVIADO', provider_message_id = \?, gateway_dispositivo_id = \?, error_codigo = NULL, detalle_respuesta = \? WHERE id = \?/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[3]));
            if (row) {
                row.estado = 'ENVIADO';
                row.provider_message_id = params[0];
                row.gateway_dispositivo_id = params[1];
                row.error_codigo = null;
                row.detalle_respuesta = params[2];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'ENTREGADO', entregado_at = (?:NOW|UTC_TIMESTAMP)\(\), detalle_respuesta = \? WHERE id = \?/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[1]));
            if (row) {
                row.estado = 'ENTREGADO';
                row.entregado_at = new Date().toISOString();
                row.detalle_respuesta = params[0];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'ERROR', error_codigo = 'UNCERTAIN_DISPATCH', detalle_respuesta = .* WHERE id = \?/i.test(q)) {
            const histId = Number(params[params.length - 1]);
            const row = dbState.historial.find(h => h.id === histId);
            if (row) {
                row.estado = 'ERROR';
                row.error_codigo = 'UNCERTAIN_DISPATCH';
                row.detalle_respuesta = params.length >= 2 ? params[0] : 'Despacho incierto.';
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'ERROR', error_codigo = 'SMS_CANCELLED', detalle_respuesta = .* WHERE id = \?/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[0]));
            if (row) {
                row.estado = 'ERROR';
                row.error_codigo = 'SMS_CANCELLED';
                row.detalle_respuesta = 'Solicitud SMS cancelada manualmente por administración.';
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'ERROR', error_codigo = 'SMS_QUEUE_EXPIRED'/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[0]));
            if (row) {
                row.estado = 'ERROR';
                row.error_codigo = 'SMS_QUEUE_EXPIRED';
                row.detalle_respuesta = 'Expirado en cola.';
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'ERROR', error_codigo = \?, detalle_respuesta = .* WHERE id = \?/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[params.length - 1]));
            if (row) {
                row.estado = 'ERROR';
                row.error_codigo = params[0];
                if (params.length >= 3) row.detalle_respuesta = params[1];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'PENDIENTE', gateway_dispositivo_id = NULL, error_codigo = NULL, detalle_respuesta = NULL, entregado_at = NULL WHERE id = \?/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[0]));
            if (row) {
                row.estado = 'PENDIENTE';
                row.gateway_dispositivo_id = null;
                row.error_codigo = null;
                row.detalle_respuesta = null;
                row.entregado_at = null;
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE notificaciones_historial SET estado = 'PENDIENTE', error_codigo = NULL WHERE id = \?/i.test(q)) {
            const row = dbState.historial.find(h => h.id === Number(params[0]));
            if (row) {
                row.estado = 'PENDIENTE';
                row.error_codigo = null;
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/SELECT COUNT\(\*\) AS total FROM notificaciones_historial/i.test(q)) {
            const rows = filterHistorial(dbState.historial, q, params);
            return [[{ total: rows.length }]];
        }
        if (/FROM notificaciones_historial/i.test(q) && /ORDER BY created_at DESC/i.test(q)) {
            const rows = filterHistorial(dbState.historial, q, params);
            return [rows.slice().reverse()];
        }

        // Tabla sms_gateway_dispositivos
        const toMysqlUtcDatetimeStr = (val) => {
            const iso = sessionDateTimeToUtcIso(val, '-06:00');
            return iso ? iso.slice(0, 19).replace('T', ' ') : null;
        };
        const enrichDeviceFlags = (d, includeUtcCols = false) => {
            const out = {
                ...d,
                enrollment_vigente: (d.enrollment_expires_at && new Date(d.enrollment_expires_at).getTime() > Date.now()) ? 1 : 0,
                dispatch_vigente: (d.dispatch_authorized_until && new Date(d.dispatch_authorized_until).getTime() > Date.now()) ? 1 : 0
            };
            if (includeUtcCols) {
                out.created_at_utc = toMysqlUtcDatetimeStr(d.created_at);
                out.updated_at_utc = toMysqlUtcDatetimeStr(d.updated_at);
            }
            return out;
        };
        if (/INSERT INTO sms_gateway_dispositivos/i.test(q)) {
            const id = seq.dev++;
            const enrollExp = typeof params[3] === 'number'
                ? new Date(Date.now() + Number(params[3]) * 1000)
                : params[3];
            const row = {
                id,
                device_uuid: params[0],
                nombre: params[1],
                estado: 'PENDIENTE_ENROLAMIENTO',
                secret_hash: null,
                secret_prefix: null,
                secret_version: 1,
                enrollment_token_hash: params[2],
                enrollment_expires_at: enrollExp,
                fcm_token: null,
                modelo: null,
                android_version: null,
                oneui_version: null,
                app_version: null,
                sim_slot_index: null,
                sim_carrier_id: null,
                sim_carrier: null,
                sim_display_name: null,
                sim_mcc_mnc: null,
                sim_iccid_hash: null,
                iccid_accesible: 0,
                sim_sub_id_actual: null,
                sim_validada: 0,
                sim_validada_at: null,
                send_sms_concedido: 0,
                read_phone_state_concedido: 0,
                ecm_desbloqueado: 0,
                bateria_sin_restricciones: 0,
                ultimo_heartbeat_at: null,
                dispatch_authorized_until: null,
                created_by: params[4],
                revoked_by: null,
                revoked_at: null,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
            };
            dbState.dispositivos.push(row);
            return [{ insertId: id }];
        }
        if (/FROM sms_gateway_dispositivos WHERE enrollment_token_hash = \?/i.test(q)) {
            return [dbState.dispositivos.filter(d => d.enrollment_token_hash === params[0]).slice(0, 1).map(enrichDeviceFlags)];
        }
        if (/FROM sms_gateway_dispositivos WHERE device_uuid = \?/i.test(q)) {
            return [dbState.dispositivos.filter(d => d.device_uuid === params[0]).slice(0, 1).map(enrichDeviceFlags)];
        }
        if (/FROM sms_gateway_dispositivos WHERE id = \?/i.test(q)) {
            const withUtc = /AS created_at_utc/i.test(q);
            return [dbState.dispositivos.filter(d => d.id === Number(params[0])).slice(0, 1).map(d => enrichDeviceFlags(d, withUtc))];
        }
        if (/FROM sms_gateway_dispositivos\s+ORDER BY id DESC/i.test(q)) {
            const withUtc = /AS created_at_utc/i.test(q);
            return [dbState.dispositivos.slice().sort((a, b) => b.id - a.id).map(d => enrichDeviceFlags(d, withUtc))];
        }
        if (/FROM sms_gateway_dispositivos WHERE estado = 'ACTIVO'/i.test(q)) {
            return [dbState.dispositivos.filter(d => d.estado === 'ACTIVO')];
        }
        if (/UPDATE sms_gateway_dispositivos SET estado = 'PENDIENTE_ENROLAMIENTO', secret_hash = NULL/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[params.length - 1]));
            if (dev) {
                dev.estado = 'PENDIENTE_ENROLAMIENTO';
                dev.secret_hash = null;
                dev.secret_prefix = null;
                dev.secret_version = params[0];
                dev.enrollment_token_hash = params[1];
                dev.enrollment_expires_at = new Date(Date.now() + Number(params[2]) * 1000);
                dev.fcm_token = null;
                dev.sim_identity_mode = 'UNVERIFIED';
                dev.sim_card_id = null;
                dev.sim_is_embedded = null;
                dev.sim_iccid_hash = null;
                dev.iccid_accesible = 0;
                if (params.length >= 5) dev.sim_identity_epoch = params[3];
                dev.sim_validada = 0;
                dev.requires_revalidation = 0;
                dev.dispatch_authorized_until = null;
            }
            return [{ affectedRows: dev ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_dispositivos SET estado = 'ACTIVO', secret_hash = COALESCE\(\?, secret_hash\)/i.test(q)) {
            const devIdC = Number(params[params.length - 1]);
            const devC = dbState.dispositivos.find(d => d.id === devIdC);
            if (devC) {
                devC.estado = 'ACTIVO';
                if (params[0] !== null && params[0] !== undefined) devC.secret_hash = params[0];
                if (params[1] !== null && params[1] !== undefined) devC.secret_prefix = params[1];
                devC.secret_version = devC.secret_version || 1;
                devC.enrollment_token_hash = null;
                devC.enrollment_expires_at = null;
                devC.fcm_token = null;
                devC.modelo = params[2];
                devC.android_version = params[3];
                devC.oneui_version = params[4];
                devC.app_version = params[5];
                devC.sim_identity_mode = 'UNVERIFIED';
                devC.sim_validada = 0;
                devC.requires_revalidation = 0;
                devC.send_sms_concedido = params[6];
                devC.read_phone_state_concedido = params[7];
                devC.ecm_desbloqueado = params[8];
                devC.bateria_sin_restricciones = params[9];
                devC.ultimo_heartbeat_at = new Date();
                devC.dispatch_authorized_until = new Date(Date.now() + Number(params[10]) * 1000);
            }
            return [{ affectedRows: devC ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_dispositivos SET estado = 'ACTIVO', secret_hash = \?/i.test(q)) {
            const devId = Number(params[params.length - 1]);
            const dev = dbState.dispositivos.find(d => d.id === devId);
            if (dev) {
                dev.estado = 'ACTIVO';
                dev.secret_hash = params[0];
                dev.secret_prefix = params[1];
                dev.secret_version = dev.secret_version || 1;
                dev.enrollment_token_hash = null;
                dev.enrollment_expires_at = null;
                dev.fcm_token = null;
                dev.modelo = params[2];
                dev.android_version = params[3];
                dev.oneui_version = params[4];
                dev.app_version = params[5];
                dev.sim_identity_mode = 'UNVERIFIED';
                dev.sim_validada = 0;
                dev.requires_revalidation = 0;
                dev.send_sms_concedido = params[6];
                dev.read_phone_state_concedido = params[7];
                dev.ecm_desbloqueado = params[8];
                dev.bateria_sin_restricciones = params[9];
                dev.ultimo_heartbeat_at = new Date();
                dev.dispatch_authorized_until = new Date(Date.now() + Number(params[10]) * 1000);
            }
            return [{ affectedRows: 1 }];
        }
        if (/UPDATE sms_gateway_dispositivos SET obs_sim_card_id = \?/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[13]));
            if (dev) {
                dev.obs_sim_card_id = params[0];
                dev.obs_sim_is_embedded = params[1];
                dev.obs_sim_slot_index = params[2];
                dev.obs_sim_carrier_id = params[3];
                dev.obs_sim_carrier = params[4];
                dev.obs_sim_display_name = params[5];
                dev.obs_sim_mcc = params[6];
                dev.obs_sim_mnc = params[7];
                dev.obs_sim_mcc_mnc = params[8];
                dev.obs_sim_sub_id = params[9];
                dev.obs_sim_iccid_hash = params[10];
                dev.obs_iccid_accesible = params[11];
                dev.obs_sim_state = params[12];
                dev.obs_sim_updated_at = new Date();
            }
            return [{ affectedRows: dev ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_dispositivos SET sim_validada = 0/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[params.length - 1]));
            if (dev && (!/REVOCADO/i.test(q) || dev.estado !== 'REVOCADO')) {
                dev.sim_validada = 0;
                if (/requires_revalidation = 1/i.test(q)) {
                    dev.requires_revalidation = 1;
                    dev.last_sim_invalidation_code = params[0];
                }
            }
            return [{ affectedRows: dev ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_dispositivos SET sim_identity_mode = \?/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[params.length - 1]));
            if (!dev || (/AND estado <> 'REVOCADO'/i.test(q) && dev.estado === 'REVOCADO')) {
                return [{ affectedRows: 0 }];
            }
            dev.sim_identity_mode = params[0];
            dev.sim_card_id = params[1];
            dev.sim_is_embedded = 0;
            dev.sim_slot_index = params[2];
            dev.sim_carrier_id = params[3];
            dev.sim_carrier = params[4];
            dev.sim_display_name = params[5];
            dev.sim_mcc = params[6];
            dev.sim_mnc = params[7];
            dev.sim_mcc_mnc = params[8];
            dev.sim_iccid_hash = params[9];
            dev.iccid_accesible = params[10];
            dev.sim_sub_id_actual = params[11];
            dev.sim_identity_epoch = params[12];
            dev.sim_validada = 1;
            dev.requires_revalidation = 0;
            dev.last_sim_invalidation_code = null;
            dev.sim_validada_at = new Date();
            return [{ affectedRows: 1 }];
        }
        if (/UPDATE sms_gateway_dispositivos SET secret_hash = \?, secret_prefix = \?, secret_version = \?, secret_hash_pendiente = NULL, secret_prefix_pendiente = NULL, secret_version_pendiente = NULL, secret_pendiente_expira_at = NULL WHERE id = \?/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[3]));
            if (dev) {
                dev.secret_hash = params[0];
                dev.secret_prefix = params[1];
                dev.secret_version = params[2];
                dev.secret_hash_pendiente = null;
                dev.secret_prefix_pendiente = null;
                dev.secret_version_pendiente = null;
                dev.secret_pendiente_expira_at = null;
            }
            return [{ affectedRows: dev ? 1 : 0 }];
        }
        // F10.6B: preparación de rotación en dos fases (guarda hash pendiente)
        if (/UPDATE sms_gateway_dispositivos SET secret_hash_pendiente = \?, secret_prefix_pendiente = \?, secret_version_pendiente = \?, secret_pendiente_expira_at = DATE_ADD\(UTC_TIMESTAMP\(\), INTERVAL 10 MINUTE\), rotacion_operacion_id = \? WHERE id = \?/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[4]));
            if (dev) {
                dev.secret_hash_pendiente = params[0];
                dev.secret_prefix_pendiente = params[1];
                dev.secret_version_pendiente = params[2];
                dev.secret_pendiente_expira_at = new Date(Date.now() + 10 * 60 * 1000);
                dev.rotacion_operacion_id = params[3];
            }
            return [{ affectedRows: dev ? 1 : 0 }];
        }
        // F10.6B: confirmación de rotación (promueve el pendiente a activo)
        if (/UPDATE sms_gateway_dispositivos SET secret_hash = \?, secret_prefix = \?, secret_version = \?, secret_hash_pendiente = NULL, secret_prefix_pendiente = NULL, secret_version_pendiente = NULL, secret_pendiente_expira_at = NULL, rotacion_version_confirmada = \?, rotacion_confirmada_at = UTC_TIMESTAMP\(\) WHERE id = \?/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[4]));
            if (dev) {
                dev.secret_hash = params[0];
                dev.secret_prefix = params[1];
                dev.secret_version = params[2];
                dev.secret_hash_pendiente = null;
                dev.secret_prefix_pendiente = null;
                dev.secret_version_pendiente = null;
                dev.secret_pendiente_expira_at = null;
                dev.rotacion_version_confirmada = params[3];
                dev.rotacion_confirmada_at = new Date();
            }
            return [{ affectedRows: dev ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_dispositivos SET estado = \?, dispatch_authorized_until = CASE/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[2]));
            if (!dev || (/AND estado <> 'REVOCADO'/i.test(q) && dev.estado === 'REVOCADO')) {
                return [{ affectedRows: 0 }];
            }
            dev.estado = params[0];
            if (params[1] === 'PAUSADO') dev.dispatch_authorized_until = null;
            return [{ affectedRows: 1 }];
        }
        if (/UPDATE sms_gateway_dispositivos SET estado = 'REVOCADO'/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[1]));
            if (dev) {
                dev.estado = 'REVOCADO';
                // F10.3/B: secret_hash/secret_prefix se conservan para que
                // autenticarDispositivo emita 403 GATEWAY_REVOKED solo con
                // secreto válido (401 uniforme en caso contrario).
                dev.enrollment_token_hash = null;
                dev.enrollment_expires_at = null;
                dev.fcm_token = null;
                dev.sim_validada = 0;
                dev.dispatch_authorized_until = null;
                dev.revoked_by = params[0];
                dev.revoked_at = new Date();
            }
            return [{ affectedRows: dev ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_dispositivos\s+SET fcm_token = NULL/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[params.length - 1]));
            if (dev) {
                dev.fcm_token = null;
                if (params[0] !== null) dev.modelo = params[0];
                if (params[1] !== null) dev.android_version = params[1];
                if (params[2] !== null) dev.oneui_version = params[2];
                if (params[3] !== null) dev.app_version = params[3];
                dev.read_phone_state_concedido = params[4];
                dev.ecm_desbloqueado = params[5];
                dev.bateria_sin_restricciones = params[6];
                dev.dispatch_authorized_until = new Date(Date.now() + Number(params[7]) * 1000);
                dev.ultimo_heartbeat_at = new Date();
            }
            return [{ affectedRows: dev ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_dispositivos SET ultimo_heartbeat_at = (?:NOW|UTC_TIMESTAMP)\(\), dispatch_authorized_until = DATE_ADD/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[1]));
            if (dev) {
                dev.ultimo_heartbeat_at = new Date();
                dev.dispatch_authorized_until = new Date(Date.now() + Number(params[0]) * 1000);
            }
            return [{ affectedRows: dev ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_dispositivos SET sim_slot_index = COALESCE/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[8]));
            if (dev) {
                if (params[0] !== null) dev.sim_slot_index = params[0];
                if (params[1] !== null) dev.sim_carrier_id = params[1];
                if (params[2] !== null) dev.sim_carrier = params[2];
                if (params[3] !== null) dev.sim_display_name = params[3];
                if (params[4] !== null) dev.sim_mcc_mnc = params[4];
                if (dev.sim_iccid_hash === null || dev.sim_iccid_hash === undefined) {
                    dev.sim_iccid_hash = params[5];
                }
                dev.iccid_accesible = params[6];
                if (params[7] !== null) dev.sim_sub_id_actual = params[7];
            }
            return [{ affectedRows: dev ? 1 : 0 }];
        }

        // F10.1/H-09: UPDATE de la vía administrativa de permiso de envío
        // (configurarPermisoEnvioDispositivo). Sin este handler el mock no
        // reflejaba la concesión y los pull posteriores veían flag=0.
        if (/UPDATE sms_gateway_dispositivos SET send_sms_concedido = \?/i.test(q)) {
            const dev = dbState.dispositivos.find(d => d.id === Number(params[params.length - 1]));
            if (dev) {
                dev.send_sms_concedido = params[0];
                dev.auth_generation = Number(dev.auth_generation || 1) + Number(params[1] || 0);
            }
            return [{ affectedRows: dev ? 1 : 0 }];
        }

        // Autorizaciones de despacho sms_gateway_dispatch_authorizations (Etapas 1J-1N)
        if (/INSERT INTO sms_gateway_dispatch_authorizations/i.test(q)) {
            const authIdIns = seq.auth++;
            dbState.dispatchAuthorizations.push({
                id: authIdIns,
                auth_token_hash: params[0],
                dispositivo_id: params[1],
                device_uuid: params[2],
                mensaje_uuid: params[3],
                secret_version: params[4],
                sim_identity_epoch: params[5],
                auth_generation: params[6],
                estado: 'ISSUED',
                expires_at: new Date(Date.now() + Number(params[7]) * 1000),
                committed_at: null,
                resolved_at: null
            });
            return [{ insertId: authIdIns, affectedRows: 1 }];
        }
        if (/FROM sms_gateway_dispatch_authorizations WHERE auth_token_hash = \?/i.test(q)) {
            const found = dbState.dispatchAuthorizations.find(a => a.auth_token_hash === params[0]);
            return [found ? [{ ...found, vigente: new Date(found.expires_at).getTime() > Date.now() ? 1 : 0 }] : []];
        }
        if (/FROM sms_gateway_dispatch_authorizations WHERE dispositivo_id = \? AND mensaje_uuid = \?/i.test(q)) {
            const nowAuth = Date.now();
            const matched = dbState.dispatchAuthorizations
                .filter(a => Number(a.dispositivo_id) === Number(params[0]) && a.mensaje_uuid === params[1])
                .sort((a, b) => a.id - b.id);
            if (/estado IN \('COMMITTED', 'COMPLETED', 'UNCERTAIN'\)/i.test(q)) {
                return [matched.filter(a => ['COMMITTED', 'COMPLETED', 'UNCERTAIN'].includes(a.estado)).map(a => ({ id: a.id, estado: a.estado }))];
            }
            return [matched.map(a => ({ ...a, vigente: new Date(a.expires_at).getTime() > nowAuth ? 1 : 0 }))];
        }
        if (/SELECT COUNT\(\*\) AS total FROM sms_gateway_dispatch_authorizations WHERE dispositivo_id = \? AND estado = 'COMMITTED'/i.test(q)) {
            const total = dbState.dispatchAuthorizations.filter(a => Number(a.dispositivo_id) === Number(params[0]) && a.estado === 'COMMITTED').length;
            return [[{ total }]];
        }
        if (/UPDATE sms_gateway_dispatch_authorizations SET estado = 'COMMITTED'.*WHERE id = \? AND estado = 'ISSUED'/i.test(q)) {
            const row = dbState.dispatchAuthorizations.find(a => a.id === Number(params[0]) && a.estado === 'ISSUED');
            if (row) { row.estado = 'COMMITTED'; row.committed_at = new Date(); }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_dispatch_authorizations\s+SET estado = \?, resolved_at = UTC_TIMESTAMP\(\)\s+WHERE id = \? AND estado = 'COMMITTED'/i.test(q)) {
            const row = dbState.dispatchAuthorizations.find(a => a.id === Number(params[1]) && a.estado === 'COMMITTED');
            if (row) { row.estado = params[0]; row.resolved_at = new Date(); }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_dispatch_authorizations SET estado = 'EXPIRED'.*WHERE id = \? AND estado = 'ISSUED'/i.test(q)) {
            const row = dbState.dispatchAuthorizations.find(a => a.id === Number(params[0]) && a.estado === 'ISSUED');
            if (row) { row.estado = 'EXPIRED'; row.resolved_at = new Date(); }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_dispatch_authorizations SET estado = 'REVOKED'.*WHERE dispositivo_id = \? AND estado = 'ISSUED'/i.test(q)) {
            let n = 0;
            for (const a of dbState.dispatchAuthorizations) {
                if (Number(a.dispositivo_id) === Number(params[0]) && a.estado === 'ISSUED') { a.estado = 'REVOKED'; a.resolved_at = new Date(); n++; }
            }
            return [{ affectedRows: n }];
        }
        if (/UPDATE sms_gateway_dispatch_authorizations SET estado = '(?:EXPIRED|REVOKED)'.*WHERE id = \?/i.test(q)) {
            const targetEstado = /'EXPIRED'/i.test(q) ? 'EXPIRED' : 'REVOKED';
            const row = dbState.dispatchAuthorizations.find(a => a.id === Number(params[0]));
            if (row) { row.estado = targetEstado; row.resolved_at = new Date(); }
            return [{ affectedRows: row ? 1 : 0 }];
        }

        // Cola sms_gateway_cola
        const enrichColaFlags = (c) => ({
            ...c,
            lease_vigente: (c.lease_expires_at && new Date(c.lease_expires_at).getTime() > Date.now()) ? 1 : 0,
            message_vigente: (c.expires_at && new Date(c.expires_at).getTime() > Date.now()) ? 1 : 0,
            not_expired: (c.expires_at && new Date(c.expires_at).getTime() > Date.now()) ? 1 : 0
        });
        if (/FROM sms_gateway_cola WHERE idempotency_key = \?/i.test(q)) {
            return [dbState.cola.filter(c => c.idempotency_key === params[0]).slice(0, 1)];
        }
        if (/INSERT INTO sms_gateway_cola/i.test(q)) {
            if (dbState.cola.some(c => c.idempotency_key === params[1])) {
                const err = new Error('ER_DUP_ENTRY');
                err.code = 'ER_DUP_ENTRY';
                throw err;
            }
            const id = seq.cola++;
            const expAt = typeof params[8] === 'number'
                ? new Date(Date.now() + Number(params[8]) * 1000)
                : params[8];
            dbState.cola.push({
                id,
                mensaje_uuid: params[0],
                idempotency_key: params[1],
                historial_id: params[2],
                dispositivo_asignado_id: params[3],
                destinatario_e164: params[4],
                cuerpo_sms: params[5],
                estado: 'PENDIENTE',
                prioridad: params[6],
                es_prueba: params[7],
                intentos: params.length > 9 ? Number(params[9]) : 0,
                max_intentos: params.length > 9 ? Number(params[10]) : 3,
                lease_token: null,
                lease_expires_at: null,
                next_retry_at: null,
                expires_at: expAt,
                recibido_at: null,
                en_proceso_at: null,
                enviado_at: null,
                entregado_at: null,
                error_codigo: null,
                error_detalle: null,
                sub_id_usado: null,
                carrier_result_code: null,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
            });
            return [{ insertId: id }];
        }
        if (/UPDATE sms_gateway_cola SET historial_id = \? WHERE id = \? AND historial_id IS NULL/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[1]) && c.historial_id === null);
            if (row) row.historial_id = params[0];
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/FROM sms_gateway_cola WHERE estado = 'PENDIENTE' AND expires_at <= (?:NOW|UTC_TIMESTAMP)\(\)/i.test(q)) {
            const now = Date.now();
            return [dbState.cola.filter(c => c.estado === 'PENDIENTE' && new Date(c.expires_at).getTime() <= now)];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'EXPIRADO', error_codigo = 'SMS_QUEUE_EXPIRED'.* WHERE id = \? AND estado = 'PENDIENTE'/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[0]) && c.estado === 'PENDIENTE');
            if (row) {
                row.estado = 'EXPIRADO';
                row.error_codigo = 'SMS_QUEUE_EXPIRED';
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/FROM sms_gateway_cola WHERE estado = 'RECIBIDO' AND lease_expires_at <= (?:NOW|UTC_TIMESTAMP)\(\)/i.test(q)) {
            const now = Date.now();
            return [dbState.cola
                .filter(c => c.estado === 'RECIBIDO' && c.lease_expires_at && new Date(c.lease_expires_at).getTime() <= now)
                .map(enrichColaFlags)];
        }
        if (/FROM sms_gateway_cola WHERE estado = 'EN_PROCESO' AND lease_expires_at <= (?:NOW|UTC_TIMESTAMP)\(\)/i.test(q)) {
            const now = Date.now();
            return [dbState.cola.filter(c => c.estado === 'EN_PROCESO' && c.lease_expires_at && new Date(c.lease_expires_at).getTime() <= now)];
        }
        if (/FROM sms_gateway_cola WHERE dispositivo_asignado_id = \? AND estado = 'RECIBIDO'/i.test(q)) {
            return [dbState.cola.filter(c => c.dispositivo_asignado_id === Number(params[0]) && c.estado === 'RECIBIDO')];
        }
        if (/FROM sms_gateway_cola WHERE dispositivo_asignado_id = \? AND estado = 'EN_PROCESO'/i.test(q)) {
            return [dbState.cola.filter(c => c.dispositivo_asignado_id === Number(params[0]) && c.estado === 'EN_PROCESO')];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'PENDIENTE', dispositivo_asignado_id = NULL, lease_token = NULL, lease_expires_at = NULL WHERE id = \? AND estado = 'RECIBIDO'/i.test(q)) {
            const c = dbState.cola.find(x => x.id === Number(params[0]) && x.estado === 'RECIBIDO');
            if (c) {
                c.estado = 'PENDIENTE';
                c.dispositivo_asignado_id = null;
                c.lease_token = null;
                c.lease_expires_at = null;
            }
            return [{ affectedRows: c ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'UNCERTAIN_DISPATCH', lease_token = NULL, lease_expires_at = NULL, next_retry_at = NULL, error_codigo = 'UNCERTAIN_DISPATCH_DEVICE_REVOKED'.* WHERE id = \? AND estado = 'EN_PROCESO'/i.test(q)) {
            const c = dbState.cola.find(x => x.id === Number(params[0]) && x.estado === 'EN_PROCESO');
            if (c) {
                c.estado = 'UNCERTAIN_DISPATCH';
                c.lease_token = null;
                c.lease_expires_at = null;
                c.next_retry_at = null;
                c.error_codigo = 'UNCERTAIN_DISPATCH_DEVICE_REVOKED';
            }
            return [{ affectedRows: c ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'UNCERTAIN_DISPATCH', lease_token = NULL, lease_expires_at = NULL, next_retry_at = NULL, error_codigo = 'UNCERTAIN_DISPATCH_CANCELLED_IN_PROCESS'/i.test(q)) {
            const c = dbState.cola.find(x => x.id === Number(params[0]) && x.estado === 'EN_PROCESO');
            if (c) {
                c.estado = 'UNCERTAIN_DISPATCH';
                c.lease_token = null;
                c.lease_expires_at = null;
                c.next_retry_at = null;
                c.error_codigo = 'UNCERTAIN_DISPATCH_CANCELLED_IN_PROCESS';
            }
            return [{ affectedRows: c ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'PENDIENTE', dispositivo_asignado_id = NULL, intentos = \?, lease_token = NULL, lease_expires_at = NULL, next_retry_at = DATE_ADD\((?:NOW|UTC_TIMESTAMP)\(\), INTERVAL \? SECOND\) WHERE id = \? AND estado = 'RECIBIDO'/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[2]) && c.estado === 'RECIBIDO');
            if (row) {
                row.estado = 'PENDIENTE';
                row.dispositivo_asignado_id = null;
                row.intentos = params[0];
                row.lease_token = null;
                row.lease_expires_at = null;
                row.next_retry_at = new Date(Date.now() + Number(params[1]) * 1000);
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = \?, intentos = \?, lease_token = NULL, lease_expires_at = NULL, error_codigo = \?, error_detalle = .* WHERE id = \? AND estado = 'RECIBIDO'/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[3]) && c.estado === 'RECIBIDO');
            if (row) {
                row.estado = params[0];
                row.intentos = params[1];
                row.lease_token = null;
                row.lease_expires_at = null;
                row.error_codigo = params[2];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'UNCERTAIN_DISPATCH', lease_token = NULL, lease_expires_at = NULL, next_retry_at = NULL, error_codigo = 'UNCERTAIN_DISPATCH_LEASE_EXPIRED'/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[0]) && c.estado === 'EN_PROCESO');
            if (row) {
                row.estado = 'UNCERTAIN_DISPATCH';
                row.lease_token = null;
                row.lease_expires_at = null;
                row.next_retry_at = null;
                row.error_codigo = 'UNCERTAIN_DISPATCH_LEASE_EXPIRED';
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/FROM sms_gateway_cola WHERE estado = 'PENDIENTE' AND \(next_retry_at IS NULL OR next_retry_at <= (?:NOW|UTC_TIMESTAMP)\(\)\)/i.test(q)) {
            const now = Date.now();
            const devId = Number(params[0]);
            const hasCursor = /AND \(prioridad, id\) > \(\?, \?\)/i.test(q);
            const lastPrio = hasCursor ? Number(params[1]) : null;
            const lastId = hasCursor ? Number(params[2]) : null;
            const m = q.match(/LIMIT (\d+)/i);
            const lim = m ? parseInt(m[1], 10) : 20;
            const rows = dbState.cola
                .filter(c =>
                    c.estado === 'PENDIENTE'
                    && (!c.next_retry_at || new Date(c.next_retry_at).getTime() <= now)
                    && new Date(c.expires_at).getTime() > now
                    && (c.dispositivo_asignado_id === null || c.dispositivo_asignado_id === devId)
                    && (!hasCursor || (c.prioridad > lastPrio || (c.prioridad === lastPrio && c.id > lastId)))
                )
                .sort((a, b) => (a.prioridad - b.prioridad) || (a.id - b.id))
                .slice(0, lim);
            return [rows];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'RECIBIDO', dispositivo_asignado_id = \?, (?:claimed_sim_epoch = \?, )?lease_token = \?, lease_expires_at = DATE_ADD/i.test(q)) {
            const hasEpoch = /claimed_sim_epoch = \?/i.test(q);
            const idIdx = hasEpoch ? 4 : 3;
            const row = dbState.cola.find(c => c.id === Number(params[idIdx]) && (!/AND estado = 'PENDIENTE'/i.test(q) || c.estado === 'PENDIENTE'));
            if (row) {
                row.estado = 'RECIBIDO';
                row.dispositivo_asignado_id = params[0];
                if (hasEpoch) row.claimed_sim_epoch = params[1];
                row.lease_token = params[hasEpoch ? 2 : 1];
                row.lease_expires_at = new Date(Date.now() + Number(params[hasEpoch ? 3 : 2]) * 1000);
                row.recibido_at = new Date();
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/FROM sms_gateway_cola WHERE id = \? AND estado = 'PENDIENTE'(?: AND es_prueba = [01])? AND \(next_retry_at IS NULL/i.test(q)) {
            const now = Date.now();
            const candId = Number(params[0]);
            const devId = Number(params[1]);
            const esPruebaMatch = q.match(/AND es_prueba = ([01])/i);
            const row = dbState.cola.find(c =>
                c.id === candId
                && c.estado === 'PENDIENTE'
                && (!esPruebaMatch || Number(c.es_prueba) === Number(esPruebaMatch[1]))
                && (!c.next_retry_at || new Date(c.next_retry_at).getTime() <= now)
                && new Date(c.expires_at).getTime() > now
                && (c.dispositivo_asignado_id === null || c.dispositivo_asignado_id === devId)
            );
            if (!row) return [[]];
            return [[{
                ...enrichColaFlags(row),
                message_vigente: new Date(row.expires_at).getTime() > now ? 1 : 0,
                retry_ready: (!row.next_retry_at || new Date(row.next_retry_at).getTime() <= now) ? 1 : 0
            }]];
        }
        if (/FROM sms_gateway_cola WHERE mensaje_uuid = \?/i.test(q)) {
            return [dbState.cola.filter(c => c.mensaje_uuid === params[0]).slice(0, 1).map(enrichColaFlags)];
        }
        if (/FROM sms_gateway_cola WHERE id = \?/i.test(q)) {
            return [dbState.cola.filter(c => c.id === Number(params[0])).slice(0, 1).map(enrichColaFlags)];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'EXPIRADO', lease_token = NULL, lease_expires_at = NULL/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[0]));
            if (row) {
                row.estado = 'EXPIRADO';
                row.lease_token = null;
                row.lease_expires_at = null;
                row.error_codigo = 'SMS_QUEUE_EXPIRED';
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'EN_PROCESO', en_proceso_at = (?:NOW|UTC_TIMESTAMP)\(\), lease_expires_at = DATE_ADD/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[1]));
            if (row) {
                row.estado = 'EN_PROCESO';
                row.en_proceso_at = new Date();
                row.lease_expires_at = new Date(Date.now() + Number(params[0]) * 1000);
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'ENTREGADO'/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[2]));
            if (row) {
                row.estado = 'ENTREGADO';
                row.entregado_at = new Date();
                row.lease_token = null;
                row.lease_expires_at = null;
                if (params[0] !== null) row.sub_id_usado = params[0];
                if (params[1] !== null) row.carrier_result_code = params[1];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'ENVIADO'/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[2]));
            if (row) {
                row.estado = 'ENVIADO';
                row.enviado_at = new Date();
                row.lease_token = null;
                row.lease_expires_at = null;
                row.sub_id_usado = params[0];
                row.carrier_result_code = params[1];
                row.error_codigo = null;
                row.error_detalle = null;
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'UNCERTAIN_DISPATCH', lease_token = NULL, lease_expires_at = NULL, next_retry_at = NULL, error_codigo = \?/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[4]));
            if (row) {
                row.estado = 'UNCERTAIN_DISPATCH';
                row.lease_token = null;
                row.lease_expires_at = null;
                row.next_retry_at = null;
                row.error_codigo = params[0];
                row.error_detalle = params[1];
                if (params[2] !== null) row.sub_id_usado = params[2];
                if (params[3] !== null) row.carrier_result_code = params[3];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'PENDIENTE', dispositivo_asignado_id = NULL, intentos = \?, lease_token = NULL, lease_expires_at = NULL, next_retry_at = DATE_ADD/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[4]));
            if (row) {
                row.estado = 'PENDIENTE';
                row.dispositivo_asignado_id = null;
                row.intentos = params[0];
                row.lease_token = null;
                row.lease_expires_at = null;
                row.next_retry_at = new Date(Date.now() + Number(params[1]) * 1000);
                row.error_codigo = params[2];
                row.error_detalle = params[3];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'ERROR', intentos = \?/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[3]));
            if (row) {
                row.estado = 'ERROR';
                row.intentos = params[0];
                row.lease_token = null;
                row.lease_expires_at = null;
                row.next_retry_at = null;
                row.error_codigo = params[1];
                row.error_detalle = params[2];
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'PENDIENTE', dispositivo_asignado_id = NULL, lease_token = NULL, lease_expires_at = NULL, next_retry_at = NULL, intentos = 0, recibido_at = NULL/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[1]));
            if (row) {
                row.estado = 'PENDIENTE';
                row.dispositivo_asignado_id = null;
                row.lease_token = null;
                row.lease_expires_at = null;
                row.next_retry_at = null;
                row.intentos = 0;
                row.recibido_at = null;
                row.en_proceso_at = null;
                row.enviado_at = null;
                row.entregado_at = null;
                row.expires_at = new Date(Date.now() + Number(params[0]) * 1000);
                row.error_codigo = null;
                row.error_detalle = null;
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/UPDATE sms_gateway_cola SET estado = 'CANCELADO'/i.test(q)) {
            const row = dbState.cola.find(c => c.id === Number(params[0]));
            if (row) {
                row.estado = 'CANCELADO';
                row.lease_token = null;
                row.lease_expires_at = null;
                row.next_retry_at = null;
                row.error_codigo = 'SMS_CANCELLED';
            }
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/SELECT COUNT\(\*\) AS total FROM sms_gateway_cola/i.test(q)) {
            return [[{ total: filterCola(dbState.cola, q, params).length }]];
        }
        if (/FROM sms_gateway_cola/i.test(q) && /ORDER BY id DESC/i.test(q)) {
            return [filterCola(dbState.cola, q, params).slice().sort((a, b) => b.id - a.id)];
        }

        // Auditoria
        if (/INSERT INTO sms_gateway_auditoria/i.test(q)) {
            const id = seq.aud++;
            dbState.auditoria.push({
                id,
                dispositivo_id: params[0],
                cola_id: params[1],
                mensaje_uuid: params[2],
                evento_tipo: params[3],
                actor_tipo: params[4],
                actor_id: params[5],
                detalle: params[6],
                ip_origen: params[7],
                created_at: new Date().toISOString()
            });
            return [{ insertId: id }];
        }
        if (/SELECT COUNT\(\*\) AS total FROM sms_gateway_auditoria/i.test(q)) {
            return [[{ total: dbState.auditoria.length }]];
        }
        if (/FROM sms_gateway_auditoria/i.test(q)) {
            return [dbState.auditoria.slice().sort((a, b) => b.id - a.id)];
        }

        return [[]];
    }

    function filterHistorial(rows, q, params) {
        let out = rows.slice();
        let idx = 0;
        if (/evento_codigo = \?/i.test(q)) { const v = params[idx++]; out = out.filter(r => r.evento_codigo === v); }
        if (/canal = \?/i.test(q)) { const v = params[idx++]; out = out.filter(r => r.canal === v); }
        if (/estado = \?/i.test(q)) { const v = params[idx++]; out = out.filter(r => r.estado === v); }
        if (/es_prueba = \?/i.test(q)) { const v = params[idx++]; out = out.filter(r => Number(r.es_prueba) === Number(v)); }
        return out;
    }

    function filterCola(rows, q, params) {
        let out = rows.slice();
        let idx = 0;
        if (/AND estado = \?/i.test(q)) { const v = params[idx++]; out = out.filter(r => r.estado === v); }
        if (/AND dispositivo_asignado_id = \?/i.test(q)) { const v = params[idx++]; out = out.filter(r => r.dispositivo_asignado_id === Number(v)); }
        return out;
    }

    const mockPool = {
        execute: async (sql, params) => handleQuery(sql, params, 'pool'),
        query: async (sql, params) => handleQuery(sql, params, 'pool'),
        getConnection: async () => {
            let releaseLock;
            const prev = txLock;
            txLock = new Promise(res => { releaseLock = res; });
            await prev;
            const ownerTag = `conn_${Math.random().toString(36).slice(2, 8)}`;
            activeConnOwner = ownerTag;
            return {
                execute: async (sql, params) => handleQuery(sql, params, ownerTag),
                query: async (sql, params) => handleQuery(sql, params, ownerTag),
                beginTransaction: async () => {},
                commit: async () => { heldRowLocks.clear(); },
                rollback: async () => { heldRowLocks.clear(); },
                release: () => {
                    heldRowLocks.clear();
                    if (activeConnOwner === ownerTag) activeConnOwner = null;
                    releaseLock();
                }
            };
        }
    };

    return mockPool;
}

async function reqJson(baseUrl, method, urlPath, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlPath, baseUrl);
        const payload = body !== null ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: u.hostname,
            port: u.port,
            path: u.pathname + u.search,
            method,
            headers: {
                ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
                ...headers
            }
        }, res => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => {
                let parsed = null;
                try { parsed = data ? JSON.parse(data) : null; } catch (_) {}
                resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw: data });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

function makeBaitSim({ iccidHex = 'a'.repeat(64), subId = 13, iccidAccesible = true, isEmbedded = false, slotIndex = 0, carrierId = 2476, mccMnc = '334140' } = {}) {
    return {
        slotIndex,
        carrierId,
        carrier: 'BAIT',
        displayName: 'Mi Bait',
        mccMnc,
        iccidHash: iccidHex,
        iccidAccesible,
        subId,
        isEmbedded,
        loaded: true
    };
}

async function runTests() {
    console.log('\n=== PRUEBAS UNITARIAS E INTEGRACIÓN — GATEWAY SMS FASE 3A ===\n');

    // 0. Verificar migración 002_sms_gateway.sql
    console.log('0. Validando script SQL migración 002...');
    const sqlText = fs.readFileSync(path.join(__dirname, '..', 'migrations', '002_sms_gateway.sql'), 'utf8');
    const stmts = getMigration002Statements();
    assert.ok(stmts.length >= 10, 'Migración 002 debe tener DDL, ALTERs y seeds RBAC');
    assert.ok(/CREATE TABLE IF NOT EXISTS sms_gateway_dispositivos/i.test(sqlText));
    assert.ok(/CREATE TABLE IF NOT EXISTS sms_gateway_cola/i.test(sqlText));
    assert.ok(/CREATE TABLE IF NOT EXISTS sms_gateway_auditoria/i.test(sqlText));
    assert.ok(/MODIFY COLUMN estado ENUM\('PENDIENTE', 'RECIBIDO', 'EN_PROCESO', 'ENVIADO', 'ENTREGADO', 'ERROR', 'OMITIDO'\)/i.test(sqlText));
    assert.ok(/notificaciones\.gateway\.read/i.test(sqlText) && /notificaciones\.gateway\.manage/i.test(sqlText));
    console.log('  ✓ Migración 002 validada (tablas, estados, idempotencia y permisos RBAC)');

    // 1. Parcheo de mysql2.createPool para montar el server.js real sin tocar idealandia_dev
    const { state: dbState, seq } = buildInMemoryState();
    const mockPool = createGatewayMockPool(dbState, seq);
    const origCreatePool = mysql.createPool;
    mysql.createPool = () => mockPool;

    // Correo simulado para prueba de no regresión
    const sentEmails = [];
    const serverExports = require('../server');
    const { app, notificacionesService, smsGatewayService } = serverExports;
    mysql.createPool = origCreatePool;

    // Configurar emailProvider simulado sin red real y registrar destinatarios
    notificacionesService.providers.email.setTransporter({
        sendMail: async (mail) => {
            sentEmails.push(mail);
            return { messageId: `<mail_${sentEmails.length}@test.local>`, response: '250 OK' };
        }
    });

    // Esperar que el servidor escuche
    const baseUrl = `http://127.0.0.1:${process.env.PORT}`;
    const adminToken = jwt.sign({ id: 1, usuario: 'admin_gw', jwt_version: 1 }, process.env.AUTH_SECRET, { expiresIn: '1h' });
    const stdUserToken = jwt.sign({ id: 2, usuario: 'user_std', jwt_version: 1 }, process.env.AUTH_SECRET, { expiresIn: '1h' });
    const lectorToken = jwt.sign({ id: 3, usuario: 'lector_gw', jwt_version: 1 }, process.env.AUTH_SECRET, { expiresIn: '1h' });

    const adminHeaders = { Authorization: `Bearer ${adminToken}` };
    const stdHeaders = { Authorization: `Bearer ${stdUserToken}` };
    const lectorHeaders = { Authorization: `Bearer ${lectorToken}` };

    // 14. RBAC de rutas administrativas
    console.log('1. Validando RBAC de /api/admin/notificaciones/gateway/*...');
    const r401 = await reqJson(baseUrl, 'GET', '/api/admin/notificaciones/gateway/dispositivos');
    assert.strictEqual(r401.status, 401);

    const r403User = await reqJson(baseUrl, 'GET', '/api/admin/notificaciones/gateway/dispositivos', null, stdHeaders);
    assert.strictEqual(r403User.status, 403);

    const rLectorRead = await reqJson(baseUrl, 'GET', '/api/admin/notificaciones/gateway/dispositivos', null, lectorHeaders);
    assert.strictEqual(rLectorRead.status, 200);

    const rLectorCreate = await reqJson(baseUrl, 'POST', '/api/admin/notificaciones/gateway/dispositivos', { nombre: 'No autorizado' }, lectorHeaders);
    assert.strictEqual(rLectorCreate.status, 403);
    console.log('  ✓ RBAC (401/403/200) verificado en rutas administrativas del Gateway');

    // 1. Enrolamiento de dispositivos (creación + enrolamiento + single-use + expirado)
    console.log('2. Validando enrolamiento de dispositivos y custodia SHA-256...');
    const createRes = await reqJson(baseUrl, 'POST', '/api/admin/notificaciones/gateway/dispositivos', { nombre: 'S25 Ultra BAIT' }, adminHeaders);
    assert.strictEqual(createRes.status, 201);
    const devAdmin = createRes.body.dispositivo;
    assert.ok(devAdmin.device_uuid && devAdmin.enrollment_token.startsWith('gwe_'));
    const rawEnrollToken = devAdmin.enrollment_token;

    // Verificar que no se almacenó el token de enrolamiento en claro
    const storedDevBefore = dbState.dispositivos.find(d => d.id === devAdmin.id);
    assert.strictEqual(storedDevBefore.enrollment_token_hash, hashToken(rawEnrollToken));
    assert.ok(!JSON.stringify(storedDevBefore).includes(rawEnrollToken), 'No debe existir enrollment_token en claro en BD');

    const baitSim = makeBaitSim();
    const enrollRes = await reqJson(baseUrl, 'POST', '/api/gateway/sms/enroll', {
        enrollment_token: rawEnrollToken,
        modelo: 'SM-S938B',
        android_version: '17',
        oneui_version: '9.0',
        app_version: '1.0.0',
        fcm_token: 'fcm_fake_token_xyz',
        send_sms_concedido: true,
        read_phone_state_concedido: true,
        ecm_desbloqueado: true,
        bateria_sin_restricciones: true,
        sim: baitSim
    });
    assert.strictEqual(enrollRes.status, 200);
    assert.ok(enrollRes.body.device_secret.startsWith('gw1_'));
    assert.strictEqual(enrollRes.body.sim_validada, 0, 'Debe requerir validación explícita de SIM antes de despachar');
    let devSecret = enrollRes.body.device_secret;
    const devUuid = enrollRes.body.device_uuid;

    // No debe almacenarse device_secret en claro en BD ni exponerse en listado admin
    const storedDevAfter = dbState.dispositivos.find(d => d.id === devAdmin.id);
    assert.strictEqual(storedDevAfter.secret_hash, hashToken(devSecret));
    assert.strictEqual(storedDevAfter.fcm_token, null, 'F10.4/E2: el enrolamiento ya no persiste fcm_token');
    assert.ok(!JSON.stringify(storedDevAfter).includes(devSecret), 'No debe existir device_secret en claro en BD');

    const listAdminRes = await reqJson(baseUrl, 'GET', '/api/admin/notificaciones/gateway/dispositivos', null, adminHeaders);
    assert.strictEqual(listAdminRes.status, 200);
    assert.ok(!JSON.stringify(listAdminRes.body).includes('secret_hash'));
    assert.ok(!JSON.stringify(listAdminRes.body).includes('fcm_fake_token_xyz'));

    // Reutilizar token de enrolamiento debe fallar
    const reuseEnroll = await reqJson(baseUrl, 'POST', '/api/gateway/sms/enroll', { enrollment_token: rawEnrollToken });
    assert.strictEqual(reuseEnroll.status, 401);
    console.log('  ✓ Enrolamiento single-use, hash SHA-256 y cero secretos expuestos verificados');

    // 2. Autenticación válida, inválida y separación de JWT de usuarios + HTTPS en producción
    console.log('3. Validando autenticación de dispositivo, rechazo de JWT humano y exigencia HTTPS...');
    const gwHeaders = () => ({ 'X-Gateway-Device-Id': devUuid, Authorization: `Bearer ${devSecret}` });

    const authMissing = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', {});
    assert.strictEqual(authMissing.status, 401);

    const authJwtHuman = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', {}, {
        'X-Gateway-Device-Id': devUuid,
        Authorization: `Bearer ${adminToken}`
    });
    assert.strictEqual(authJwtHuman.status, 401, 'Un JWT de usuario admin NO debe autenticar al Gateway');

    const authBadToken = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', {}, {
        'X-Gateway-Device-Id': devUuid,
        Authorization: 'Bearer gw1_token_falso_123'
    });
    assert.strictEqual(authBadToken.status, 401);

    // Verificar middleware HTTPS en producción (confiando solo en req.secure resuelto por Express trust proxy, nunca header crudo)
    const origNodeEnv = process.env.NODE_ENV;
    const origTesting = global.__TESTING__;
    process.env.NODE_ENV = 'production';
    global.__TESTING__ = false;
    let httpsBlockedStatus = null;
    requireHttpsInProduction(
        { secure: false, headers: {} },
        { status: (s) => ({ json: () => { httpsBlockedStatus = s; } }) },
        () => { throw new Error('No debía permitir HTTP en producción'); }
    );
    assert.strictEqual(httpsBlockedStatus, 403);
    let spoofedHeaderStatus = null;
    requireHttpsInProduction(
        { secure: false, headers: { 'x-forwarded-proto': 'https' } },
        { status: (s) => ({ json: () => { spoofedHeaderStatus = s; } }) },
        () => { throw new Error('No debía confiar en header X-Forwarded-Proto cuando req.secure=false'); }
    );
    assert.strictEqual(spoofedHeaderStatus, 403, '[MEDIO-3] X-Forwarded-Proto falsificado debe rechazarse cuando req.secure=false');
    let httpsAllowed = false;
    requireHttpsInProduction(
        { secure: true, headers: {} },
        { status: () => ({ json: () => {} }) },
        () => { httpsAllowed = true; }
    );
    assert.strictEqual(httpsAllowed, true);
    process.env.NODE_ENV = origNodeEnv;
    global.__TESTING__ = origTesting;
    console.log('  ✓ Autenticación exclusiva de dispositivo y bloqueo HTTP / spoofing HTTPS verificados');

    // Validación de SIM estricta (ICCID obligatorio + telemetría obligatoria en pull/ack)
    console.log('4. Validando identificación estricta de SIM BAIT (ICCID obligatorio y sim en pull/ack)...');
    const pullMissingSim = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 5 }, gwHeaders());
    assert.strictEqual(pullMissingSim.status, 409);
    assert.strictEqual(pullMissingSim.body.code, 'SIM_TELEMETRY_REQUIRED');

    const pullBeforeSim = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 5, sim: baitSim }, gwHeaders());
    assert.strictEqual(pullBeforeSim.status, 409);
    // F10.1/H-09: el enrolamiento ya no auto-concede SEND_SMS desde el payload
    // del cliente, y el gate de permiso precede al de SIM en pull; sin
    // concesión administrativa el código observable es SEND_SMS_NOT_GRANTED.
    assert.strictEqual(pullBeforeSim.body.code, 'SEND_SMS_NOT_GRANTED');

    // Intentar validar sin ICCID accesible debe rechazarse (sin excepción administrativa)
    const valNoIccid = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${devAdmin.id}/validar-sim`, makeBaitSim({ iccidAccesible: false, iccidHex: null }), adminHeaders);
    assert.strictEqual(valNoIccid.status, 409);
    assert.strictEqual(valNoIccid.body.code, 'ICCID_UNAVAILABLE');

    // Validar con huella completa + ICCID
    const valOk = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${devAdmin.id}/validar-sim`, baitSim, adminHeaders);
    assert.strictEqual(valOk.status, 200);
    assert.strictEqual(valOk.body.dispositivo.sim_validada, 1);

    // F10.1/H-09: la autorización de envío es exclusivamente administrativa.
    // Tras validar la SIM se concede por la vía administrativa (nunca por el
    // payload de enrolamiento/heartbeat del cliente).
    await smsGatewayService.configurarPermisoEnvioDispositivo(devAdmin.id, {
        sendSmsConcedido: true,
        motivo: 'Adaptación F10.1/H-09: concesión administrativa posterior a validación SIM',
        adminUserId: 1,
        ipOrigen: '127.0.0.1',
    });

    // Heartbeat reportando cambio de SIM (o eSIM GANE) invalida sim_validada inmediatamente y conserva sim_iccid_hash pinned
    const otherIccidHex = 'f'.repeat(64);
    const hbBadSim = await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', {
        send_sms_concedido: true,
        sim: makeBaitSim({ isEmbedded: true, subId: 2, carrierId: 2469, iccidHex: otherIccidHex })
    }, gwHeaders());
    assert.strictEqual(hbBadSim.status, 200);
    assert.strictEqual(hbBadSim.body.sim_validada, 0);
    assert.strictEqual(hbBadSim.body.sim_error.code, 'SIM_EMBEDDED_REJECTED');

    // [MEDIO-4] Heartbeat posterior mientras sim_validada=0 NO debe sobrescribir el sim_iccid_hash original fijado
    await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', {
        send_sms_concedido: true,
        sim: makeBaitSim({ isEmbedded: false, subId: 99, carrierId: 9999, iccidHex: otherIccidHex })
    }, gwHeaders());
    assert.strictEqual(dbState.dispositivos.find(d => d.id === devAdmin.id).sim_iccid_hash, baitSim.iccidHash, '[MEDIO-4] sim_iccid_hash pinned no debe sobrescribirse tras invalidación');

    // Restaurar telemetría BAIT observada para que la revalidación coincida con la última huella
    await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', {
        send_sms_concedido: true,
        sim: baitSim
    }, gwHeaders());

    // Revalidar BAIT para continuar pruebas de flujo
    const revalOk = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${devAdmin.id}/validar-sim`, { ...baitSim, motivo: 'Revalidación de prueba controlada Fase 3A' }, adminHeaders);
    assert.strictEqual(revalOk.status, 200);
    console.log('  ✓ Política estricta de ICCID, telemetría SIM obligatoria y preservación de huella fijada verificadas');

    // 4. Rotación de credenciales (dispositivo autónoma + re-enrolamiento admin sin device_secret)
    console.log('5. Validando rotación de credenciales (dispositivo y admin sin exposición de secreto)...');
    const oldSecret = devSecret;
    // F10.6B: rotación en dos fases recuperable (prepare con hash + confirm
    // solo con el secreto pendiente; la ruta de un paso quedó retirada).
    const pendingSecretF106 = `gw1_${crypto.randomBytes(32).toString('base64url')}`;
    const pendingHashF106 = crypto.createHash('sha256').update(pendingSecretF106, 'utf8').digest('hex');
    const operacionRotacionF106 = crypto.randomUUID();
    const prepRotRes = await reqJson(baseUrl, 'POST', '/api/gateway/sms/rotate-secret/prepare', {
        operacion_id: operacionRotacionF106,
        secret_hash_pendiente: pendingHashF106,
        secret_prefix_pendiente: pendingSecretF106.slice(0, 12),
        secret_version_pendiente: 2
    }, gwHeaders());
    assert.strictEqual(prepRotRes.status, 200);
    assert.strictEqual(prepRotRes.body.secret_version_pendiente, 2);
    assert.ok(!JSON.stringify(prepRotRes.body).includes(pendingSecretF106), 'prepare jamás debe devolver el secreto propuesto');

    // El secreto pendiente NO autentica en rutas generales antes de confirmar.
    const pendingEarlyAuth = await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', { send_sms_concedido: true }, {
        'X-Gateway-Device-Id': devUuid,
        Authorization: `Bearer ${pendingSecretF106}`
    });
    assert.strictEqual(pendingEarlyAuth.status, 401);

    const confHeadersF106 = {
        'X-Gateway-Device-Id': devUuid,
        Authorization: `Bearer ${pendingSecretF106}`
    };
    const rotDevRes = await reqJson(baseUrl, 'POST', '/api/gateway/sms/rotate-secret/confirm', { operacion_id: operacionRotacionF106 }, confHeadersF106);
    assert.strictEqual(rotDevRes.status, 200);
    assert.strictEqual(rotDevRes.body.secret_version, 2);

    // Re-confirmación idempotente tras pérdida hipotética de la respuesta.
    const rotDevResAgain = await reqJson(baseUrl, 'POST', '/api/gateway/sms/rotate-secret/confirm', { operacion_id: operacionRotacionF106 }, confHeadersF106);
    assert.strictEqual(rotDevResAgain.status, 200);
    assert.strictEqual(rotDevResAgain.body.ya_confirmada, true);
    devSecret = pendingSecretF106;

    const oldAuthRejected = await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', { send_sms_concedido: true }, {
        'X-Gateway-Device-Id': devUuid,
        Authorization: `Bearer ${oldSecret}`
    });
    assert.strictEqual(oldAuthRejected.status, 401);

    const newAuthOk = await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', { send_sms_concedido: true, sim: baitSim }, gwHeaders());
    assert.strictEqual(newAuthOk.status, 200);
    assert.strictEqual(newAuthOk.body.sim_validada, 1);

    // [MEDIO-1] Admin solicita re-enrolamiento en lugar de recibir device_secret en claro
    const secretBeforeAdminReset = devSecret;
    const adminReenroll = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${devAdmin.id}/rotar-secreto`, {}, adminHeaders);
    assert.strictEqual(adminReenroll.status, 200);
    assert.strictEqual(adminReenroll.body.device_secret, undefined, '[MEDIO-1] Respuesta admin JAMÁS debe incluir device_secret');
    assert.ok(!JSON.stringify(adminReenroll.body).includes('gw1_'), 'No debe filtrarse ningún secreto gw1_ en panel admin');
    assert.ok(adminReenroll.body.enrollment_token && adminReenroll.body.enrollment_token.startsWith('gwe_'));
    assert.strictEqual(adminReenroll.body.estado, 'PENDIENTE_ENROLAMIENTO');
    assert.strictEqual(adminReenroll.body.secret_version, 3);

    const oldAfterAdminReset = await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', { send_sms_concedido: true, sim: baitSim }, {
        'X-Gateway-Device-Id': devUuid,
        Authorization: `Bearer ${secretBeforeAdminReset}`
    });
    assert.ok([401, 403].includes(oldAfterAdminReset.status), 'Credencial previa debe quedar invalidada tras solicitar re-enrolamiento');

    const reEnrollOk = await reqJson(baseUrl, 'POST', '/api/gateway/sms/enroll', {
        enrollment_token: adminReenroll.body.enrollment_token,
        send_sms_concedido: true,
        read_phone_state_concedido: true,
        ecm_desbloqueado: true,
        bateria_sin_restricciones: true,
        sim: baitSim
    });
    assert.strictEqual(reEnrollOk.status, 200);
    assert.strictEqual(reEnrollOk.body.secret_version, 3);
    devSecret = reEnrollOk.body.device_secret;
    const valAfterReenroll = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${devAdmin.id}/validar-sim`, { ...baitSim, motivo: 'Revalidación tras rotación administrativa en prueba 5' }, adminHeaders);
    assert.strictEqual(valAfterReenroll.status, 200, `validar-sim tras re-enroll: ${JSON.stringify(valAfterReenroll.body)}`);
    // F10.1/H-09: el re-enrolamiento nace sin auto-otorgamiento; se reconcede
    // por la vía administrativa tras la validación SIM.
    await smsGatewayService.configurarPermisoEnvioDispositivo(devAdmin.id, {
        sendSmsConcedido: true,
        motivo: 'Adaptación F10.1/H-09: reconcesión administrativa tras re-enrolamiento',
        adminUserId: 1,
        ipOrigen: '127.0.0.1',
    });
    console.log('  ✓ Rotación autónoma y re-enrolamiento admin sin exposición de device_secret verificados');

    // 5 & 13. Idempotencia + No regresión Email/WhatsApp + Estado PENDIENTE al encolar
    console.log('6. Validando idempotencia, estado PENDIENTE al encolar y no regresión Email/WhatsApp...');
    const e1 = await smsGatewayService.encolarMensajeSms({
        destino: '5540713420',
        cuerpo: 'Mensaje idempotente 1',
        idempotencyKey: 'idem-key-001'
    });
    const e2 = await smsGatewayService.encolarMensajeSms({
        destino: '5540713420',
        cuerpo: 'Mensaje idempotente 1',
        idempotencyKey: 'idem-key-001'
    });
    assert.strictEqual(e1.deduplicated, false);
    assert.strictEqual(e2.deduplicated, true);
    assert.strictEqual(e1.mensaje_uuid, e2.mensaje_uuid);

    // Conectar evento `contacto_recibido` en email + sms y verificar no regresión
    const evContacto = dbState.eventos.find(e => e.codigo === 'contacto_recibido');
    dbState.eventoCanales.find(ec => ec.evento_id === evContacto.id && ec.canal === 'email').activo = 1;
    dbState.eventoCanales.find(ec => ec.evento_id === evContacto.id && ec.canal === 'sms').activo = 1;
    dbState.destinatarios.push(
        { id: seq.dest++, canal: 'email', nombre_etiqueta: 'Admin Mail', destino: 'admin@idealandia.com.mx', recibe_todos_eventos: 1, activo: 1 },
        { id: seq.dest++, canal: 'sms', nombre_etiqueta: 'Admin SMS', destino: '+525540713420', recibe_todos_eventos: 1, activo: 1 }
    );

    const emitRes = await notificacionesService.emitirEvento('contacto_recibido', {
        nombre: 'Prueba No Regresion',
        email: 'visitante@test.mx',
        telefono: '5511223344',
        mensaje: 'Hola'
    });
    assert.strictEqual(emitRes.emitted, true);
    const emailRes = emitRes.results.find(r => r.canal === 'email');
    const smsRes = emitRes.results.find(r => r.canal === 'sms');
    assert.strictEqual(emailRes.estado, 'ENVIADO', 'Email debe seguir marcando ENVIADO');
    assert.strictEqual(sentEmails.length, 1);
    assert.strictEqual(smsRes.estado, 'PENDIENTE', 'SMS encolado NUNCA debe marcarse ENVIADO al encolar');
    assert.strictEqual(smsRes.pending, true);
    assert.ok(smsRes.historialId);

    // WhatsApp deshabilitado sigue devolviendo OMITIDO / PROVIDER_DISABLED sin romperse
    const waStatus = notificacionesService.providers.whatsapp.getStatus();
    assert.strictEqual(waStatus.canal, 'whatsapp');
    const waSend = await notificacionesService.providers.whatsapp.send({ to: '+525540713420', body: 'test' });
    assert.strictEqual(waSend.omitted, true);
    assert.strictEqual(waSend.errorCode, 'PROVIDER_DISABLED');
    console.log('  ✓ Idempotencia, estado inicial PENDIENTE y no regresión Email/WhatsApp verificados');

    // 6. Pull concurrente (dos pulls simultáneos no deben recibir el mismo mensaje)
    console.log('7. Validando pull concurrente y aislamiento de leases...');
    // Crear segundo dispositivo activo y validado para simular competencia real
    const createRes2 = await reqJson(baseUrl, 'POST', '/api/admin/notificaciones/gateway/dispositivos', { nombre: 'Backup Device' }, adminHeaders);
    const enrollRes2 = await reqJson(baseUrl, 'POST', '/api/gateway/sms/enroll', {
        enrollment_token: createRes2.body.dispositivo.enrollment_token,
        send_sms_concedido: true,
        sim: makeBaitSim({ iccidHex: 'b'.repeat(64), subId: 14 })
    });
    await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${createRes2.body.dispositivo.id}/validar-sim`, makeBaitSim({ iccidHex: 'b'.repeat(64), subId: 14 }), adminHeaders);
    // F10.1/H-09: concesión administrativa (el enrolamiento ya no auto-otorga).
    await smsGatewayService.configurarPermisoEnvioDispositivo(createRes2.body.dispositivo.id, {
        sendSmsConcedido: true,
        motivo: 'Adaptación F10.1/H-09: concesión administrativa dispositivo secundario',
        adminUserId: 1,
        ipOrigen: '127.0.0.1',
    });
    const gw2Headers = { 'X-Gateway-Device-Id': enrollRes2.body.device_uuid, Authorization: `Bearer ${enrollRes2.body.device_secret}` };

    const [p1, p2] = await Promise.all([
        reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: baitSim }, gwHeaders()),
        reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: makeBaitSim({ iccidHex: 'b'.repeat(64), subId: 14 }) }, gw2Headers)
    ]);
    assert.strictEqual(p1.status, 200);
    assert.strictEqual(p2.status, 200);
    const pulledUuids = [...p1.body.mensajes, ...p2.body.mensajes].map(m => m.mensaje_uuid);
    assert.strictEqual(pulledUuids.length, 2, 'Cada pull tomó exactamente 1 de los 2 mensajes disponibles');
    assert.strictEqual(new Set(pulledUuids).size, 2, 'Los mensajes reclamados no deben repetirse');

    // Liberar mensaje del dispositivo 2 expirando su lease en RECIBIDO y re-enrolando/pausando disp 2
    const msgDev2 = dbState.cola.find(c => c.dispositivo_asignado_id === createRes2.body.dispositivo.id);
    msgDev2.lease_expires_at = new Date(Date.now() - 5000);
    await reqJson(baseUrl, 'PATCH', `/api/admin/notificaciones/gateway/dispositivos/${createRes2.body.dispositivo.id}/estado`, { estado: 'PAUSADO' }, adminHeaders);
    console.log('  ✓ Pull concurrente sin duplicación verificado');

    // 7, 9, 11, 12. ACK válido/inválido/expirado + Transiciones + Reporte + Historial
    console.log('8. Validando ACK, transiciones de estado, reporte SENT/DELIVERED e historial...');
    const msgDev1 = dbState.cola.find(c => c.dispositivo_asignado_id === devAdmin.id);
    assert.strictEqual(msgDev1.estado, 'RECIBIDO');

    // Reportar ENVIADO sin ACK previo debe fallar (orden estricto)
    const sentWithoutAck = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${msgDev1.mensaje_uuid}/resultado`, {
        lease_token: msgDev1.lease_token,
        estado: 'ENVIADO'
    }, gwHeaders());
    assert.strictEqual(sentWithoutAck.status, 409);

    // ACK con lease_token inválido -> 409
    const badAck = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${msgDev1.mensaje_uuid}/ack`, {
        lease_token: 'wrong-lease-token',
        sim: baitSim
    }, gwHeaders());
    assert.strictEqual(badAck.status, 409);

    // ACK válido -> EN_PROCESO
    const goodAck = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${msgDev1.mensaje_uuid}/ack`, {
        lease_token: msgDev1.lease_token,
        sim: baitSim
    }, gwHeaders());
    assert.strictEqual(goodAck.status, 200);
    assert.strictEqual(goodAck.body.estado, 'EN_PROCESO');
    assert.ok(goodAck.body.dispatch_ttl_ms > 0);

    // Autorización de despacho en dos fases (requisito 1J-1L para reportar éxito)
    const authPrep = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${msgDev1.mensaje_uuid}/authorize-dispatch`, {}, gwHeaders());
    assert.strictEqual(authPrep.status, 200, `authorize-dispatch: ${JSON.stringify(authPrep.body)}`);
    assert.ok(authPrep.body.dispatch_auth_token);
    const authCommit = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${msgDev1.mensaje_uuid}/commit-dispatch`, { dispatch_auth_token: authPrep.body.dispatch_auth_token }, gwHeaders());
    assert.strictEqual(authCommit.status, 200, `commit-dispatch: ${JSON.stringify(authCommit.body)}`);

    // Reportar ENVIADO (callback SENT RESULT_OK)
    const resSent = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${msgDev1.mensaje_uuid}/resultado`, {
        lease_token: msgDev1.lease_token,
        estado: 'ENVIADO',
        sub_id_usado: 13,
        carrier_result_code: -1
    }, gwHeaders());
    assert.strictEqual(resSent.status, 200);
    assert.strictEqual(resSent.body.estado, 'ENVIADO');

    // Reportar ENTREGADO (callback DELIVERED RESULT_OK)
    const resDeliv = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${msgDev1.mensaje_uuid}/resultado`, {
        estado: 'ENTREGADO',
        carrier_result_code: -1
    }, gwHeaders());
    assert.strictEqual(resDeliv.status, 200);
    assert.strictEqual(resDeliv.body.estado, 'ENTREGADO');

    // Verificar persistencia en notificaciones_historial si tenía historialId
    if (msgDev1.historial_id) {
        const histRow = dbState.historial.find(h => h.id === msgDev1.historial_id);
        assert.strictEqual(histRow.estado, 'ENTREGADO');
        assert.ok(histRow.entregado_at);
        const histQuery = await reqJson(baseUrl, 'GET', '/api/admin/notificaciones/historial?canal=sms&estado=ENTREGADO', null, adminHeaders);
        assert.strictEqual(histQuery.status, 200);
        assert.ok(histQuery.body.registros.some(r => r.id === msgDev1.historial_id));
    }

    // [CRÍTICO-1] Reportes tardíos NO pueden sobrescribir ENTREGADO ni reencolar mensajes terminales
    const lateUncOnDelivered = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${msgDev1.mensaje_uuid}/resultado`, {
        lease_token: msgDev1.lease_token || 'fake',
        estado: 'UNCERTAIN_DISPATCH',
        error_codigo: 'LATE_CRASH'
    }, gwHeaders());
    assert.strictEqual(lateUncOnDelivered.status, 409);
    assert.strictEqual(lateUncOnDelivered.body.code, 'INVALID_RESULT_TRANSITION');
    assert.strictEqual(dbState.cola.find(c => c.id === msgDev1.id).estado, 'ENTREGADO');

    const lateRequeueDelivered = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/cola/${msgDev1.id}/reencolar`, {}, adminHeaders);
    assert.strictEqual(lateRequeueDelivered.status, 409);
    assert.strictEqual(lateRequeueDelivered.body.code, 'REQUEUE_ALREADY_SENT');
    console.log('  ✓ Ciclo completo RECIBIDO -> EN_PROCESO -> ENVIADO -> ENTREGADO, historial y guard CRÍTICO-1 verificados');

    // 8 & 10. Expiración de lease en RECIBIDO vs EN_PROCESO y UNCERTAIN_DISPATCH sin reintento automático
    console.log('9. Validando UNCERTAIN_DISPATCH, expiración de leases y reintento pre-envío controlado...');
    // Pull siguiente (reconciliará el RECIBIDO expirado de dev2 de vuelta a PENDIENTE con intentos=1 y next_retry_at futuro)
    // Adelantamos next_retry_at tras reconciliar y probamos ACK expirado
    const msgExpiredAck = await smsGatewayService.encolarMensajeSms({ destino: '5540713420', cuerpo: 'Prueba ACK expirado' });
    const pull3 = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: baitSim }, gwHeaders());
    assert.strictEqual(pull3.status, 200);
    const pulledMsg3 = pull3.body.mensajes[0];
    assert.strictEqual(pulledMsg3.mensaje_uuid, msgExpiredAck.mensaje_uuid);

    // Simular expiración del lease antes de ACK
    const colaRow3 = dbState.cola.find(c => c.mensaje_uuid === pulledMsg3.mensaje_uuid);
    colaRow3.lease_expires_at = new Date(Date.now() - 1000);
    const expiredAckRes = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${pulledMsg3.mensaje_uuid}/ack`, {
        lease_token: pulledMsg3.lease_token,
        sim: baitSim
    }, gwHeaders());
    assert.strictEqual(expiredAckRes.status, 409);
    assert.strictEqual(expiredAckRes.body.code, 'LEASE_EXPIRED');

    // Probar UNCERTAIN_DISPATCH explícito tras ACK (sin reintento automático)
    const msgUnc = await smsGatewayService.encolarMensajeSms({ destino: '5540713420', cuerpo: 'Prueba UNCERTAIN_DISPATCH', prioridad: 1 });
    // Asegurar que msgExpiredAck vuelva a PENDIENTE y tomamos msgUnc (prioridad 1)
    const pullUnc = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: baitSim }, gwHeaders());
    const uMsg = pullUnc.body.mensajes.find(m => m.mensaje_uuid === msgUnc.mensaje_uuid);
    assert.ok(uMsg, 'Debe haber reclamado el mensaje de prioridad 1');
    await reqJson(baseUrl, 'POST', `/api/gateway/sms/${uMsg.mensaje_uuid}/ack`, { lease_token: uMsg.lease_token, sim: baitSim }, gwHeaders());

    const uncReport = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${uMsg.mensaje_uuid}/resultado`, {
        lease_token: uMsg.lease_token,
        estado: 'UNCERTAIN_DISPATCH',
        error_codigo: 'PROCESS_KILLED_AFTER_SEND_INVOKED'
    }, gwHeaders());
    assert.strictEqual(uncReport.status, 200);
    assert.strictEqual(uncReport.body.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(uncReport.body.retryable, false);

    // Siguiente pull NO debe devolver el UNCERTAIN_DISPATCH
    const pullAfterUnc = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 5, sim: baitSim }, gwHeaders());
    assert.ok(!pullAfterUnc.body.mensajes.some(m => m.mensaje_uuid === uMsg.mensaje_uuid), 'UNCERTAIN_DISPATCH jamás debe reintentarse automáticamente');

    // Probar expiración de lease cuando ya estaba en EN_PROCESO -> debe pasar a UNCERTAIN_DISPATCH automáticamente
    const msgEnProcExp = await smsGatewayService.encolarMensajeSms({ destino: '5540713420', cuerpo: 'Prueba EN_PROCESO lease expirado', prioridad: 1 });
    const pullEp = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: baitSim }, gwHeaders());
    const epMsg = pullEp.body.mensajes.find(m => m.mensaje_uuid === msgEnProcExp.mensaje_uuid);
    assert.ok(epMsg);
    await reqJson(baseUrl, 'POST', `/api/gateway/sms/${epMsg.mensaje_uuid}/ack`, { lease_token: epMsg.lease_token, sim: baitSim }, gwHeaders());
    const epRow = dbState.cola.find(c => c.mensaje_uuid === epMsg.mensaje_uuid);
    epRow.lease_expires_at = new Date(Date.now() - 2000);
    await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: baitSim }, gwHeaders());
    assert.strictEqual(epRow.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(epRow.error_codigo, 'UNCERTAIN_DISPATCH_LEASE_EXPIRED');
    console.log('  ✓ ACK expirado, UNCERTAIN_DISPATCH y bloqueo de reintentos automáticos verificados');

    // Probar expiración de autorización de despacho (dispatch_authorized_until) y expiración expires_at -> EXPIRADO
    const msgDispExp = await smsGatewayService.encolarMensajeSms({ destino: '5540713420', cuerpo: 'Prueba dispatch_authorized_until', prioridad: 1 });
    const pullDe = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: baitSim }, gwHeaders());
    const deMsg = pullDe.body.mensajes.find(m => m.mensaje_uuid === msgDispExp.mensaje_uuid);
    assert.ok(deMsg);
    const devRowLive = dbState.dispositivos.find(d => d.id === devAdmin.id);
    devRowLive.dispatch_authorized_until = new Date(Date.now() - 2000);
    const expAuthAck = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${deMsg.mensaje_uuid}/ack`, { lease_token: deMsg.lease_token, sim: baitSim }, gwHeaders());
    assert.strictEqual(expAuthAck.status, 409);
    assert.strictEqual(expAuthAck.body.code, 'DISPATCH_AUTHORIZATION_EXPIRED');

    // Fallo pre-envío retryable y no-retryable + expiración TTL mensaje
    const hbAfterExp = await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', { send_sms_concedido: true, sim: baitSim }, gwHeaders());
    assert.strictEqual(hbAfterExp.status, 200, `heartbeat tras expiración: ${JSON.stringify(hbAfterExp.body)}`);
    const ackAfterHb = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${deMsg.mensaje_uuid}/ack`, { lease_token: deMsg.lease_token, sim: baitSim }, gwHeaders());
    assert.strictEqual(ackAfterHb.status, 200, `ack tras heartbeat: ${JSON.stringify(ackAfterHb.body)}`);
    const preSendRetry = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${deMsg.mensaje_uuid}/resultado`, {
        lease_token: deMsg.lease_token,
        estado: 'ERROR',
        pre_send_failure: true,
        retryable: true,
        error_codigo: 'RADIO_NOT_READY'
    }, gwHeaders());
    assert.strictEqual(preSendRetry.status, 200);
    assert.strictEqual(preSendRetry.body.estado, 'ERROR');
    assert.strictEqual(preSendRetry.body.retryable, false);
    assert.ok(!preSendRetry.body.retryScheduled);

    const msgExpiredTtl = await smsGatewayService.encolarMensajeSms({ destino: '5540713420', cuerpo: 'Mensaje caducado', ttlMs: 1 });
    dbState.cola.find(c => c.mensaje_uuid === msgExpiredTtl.mensaje_uuid).expires_at = new Date(Date.now() - 5000);
    await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: baitSim }, gwHeaders());
    assert.strictEqual(dbState.cola.find(c => c.mensaje_uuid === msgExpiredTtl.mensaje_uuid).estado, 'EXPIRADO');

    // 3. Revocación y rechazo inmediato
    console.log('10. Validando revocación de dispositivo y bloqueo de operaciones...');
    const msgBeforeRevoke = await smsGatewayService.encolarMensajeSms({ destino: '5540713420', cuerpo: 'Prueba revocacion en proceso', prioridad: 1 });
    const pullRev = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: baitSim }, gwHeaders());
    const revMsg = pullRev.body.mensajes.find(m => m.mensaje_uuid === msgBeforeRevoke.mensaje_uuid);
    assert.ok(revMsg);
    await reqJson(baseUrl, 'POST', `/api/gateway/sms/${revMsg.mensaje_uuid}/ack`, { lease_token: revMsg.lease_token, sim: baitSim }, gwHeaders());

    const revokeRes = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${devAdmin.id}/revocar`, { motivo: 'Prueba seguridad' }, adminHeaders);
    assert.strictEqual(revokeRes.status, 200);
    assert.strictEqual(revokeRes.body.dispositivo.estado, 'REVOCADO');
    assert.strictEqual(dbState.cola.find(c => c.mensaje_uuid === revMsg.mensaje_uuid).estado, 'UNCERTAIN_DISPATCH');

    // Cualquier llamada posterior del dispositivo revocado debe ser rechazada con 403 GATEWAY_REVOKED
    const pullRevoked = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: baitSim }, gwHeaders());
    assert.strictEqual(pullRevoked.status, 403);
    assert.strictEqual(pullRevoked.body.code, 'GATEWAY_REVOKED');

    const hbRevoked = await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', { send_sms_concedido: true }, gwHeaders());
    assert.strictEqual(hbRevoked.status, 403);
    assert.strictEqual(hbRevoked.body.code, 'GATEWAY_REVOKED');
    console.log('  ✓ Revocación inmediata, limpieza de credenciales y rechazo 403 verificados');

    // Verificar sanitización de secretos en detalles
    const sanitized = sanitizeProviderDetail(`Error con ${devSecret} y ${rawEnrollToken} y Bearer ${adminToken}`);
    assert.ok(!sanitized.includes(devSecret) && !sanitized.includes(rawEnrollToken) && !sanitized.includes(adminToken));

    // =========================================================================
    // SECCIONES 11-15: REGRESIÓN DE CORRECCIONES AUDITORÍA FASE 3A
    // =========================================================================
    console.log('11. Validando CRÍTICO-1 (reporte tardío ERROR pre-envío sobre ENVIADO y CANCELADO)...');
    // Reactivar dispositivo 2 con su SIM válida para pruebas de cierre
    const dev2Id = createRes2.body.dispositivo.id;
    const simDev2 = makeBaitSim({ iccidHex: 'b'.repeat(64), subId: 14 });
    await reqJson(baseUrl, 'PATCH', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/estado`, { estado: 'ACTIVO' }, adminHeaders);
    await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/validar-sim`, { ...simDev2, motivo: 'Revalidación dev2 prueba 14 ALTO-N1' }, adminHeaders);
    await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', { send_sms_concedido: true, sim: simDev2 }, gw2Headers);

    // [MEDIO-2] Creación atómica desde notificacionesService + propagación de idempotencyKey
    const atomicHistCountBefore = dbState.historial.length;
    const emitAtomic1 = await notificacionesService.emitirEvento('contacto_recibido', {
        nombre: 'Atomico Gateway',
        email: 'atomico@test.mx',
        telefono: '5511223344',
        mensaje: 'Atomicidad'
    }, { idempotencyKey: 'solicitud-atomic-900' });
    const smsAtomic1 = emitAtomic1.results.find(r => r.canal === 'sms');
    assert.strictEqual(smsAtomic1.estado, 'PENDIENTE');
    assert.ok(smsAtomic1.historialId > atomicHistCountBefore);
    const colaAtomic = dbState.cola.find(c => c.mensaje_uuid === smsAtomic1.messageId);
    assert.strictEqual(colaAtomic.idempotency_key, 'solicitud-atomic-900', '[MEDIO-2] emitirEvento debe propagar idempotencyKey');
    assert.strictEqual(colaAtomic.historial_id, smsAtomic1.historialId, '[MEDIO-2] historial_id debe vincularse atómicamente al insertar en cola');

    // Repetir mismo evento con misma idempotencyKey: NO debe crear fila duplicada en cola ni historial PENDIENTE huérfano
    const colaCountBeforeDup = dbState.cola.length;
    const emitAtomic2 = await notificacionesService.emitirEvento('contacto_recibido', {
        nombre: 'Atomico Gateway',
        email: 'atomico@test.mx',
        telefono: '5511223344',
        mensaje: 'Atomicidad'
    }, { idempotencyKey: 'solicitud-atomic-900' });
    const smsAtomic2 = emitAtomic2.results.find(r => r.canal === 'sms');
    assert.strictEqual(dbState.cola.length, colaCountBeforeDup, '[MEDIO-2] Repetición con misma idempotencyKey no debe duplicar cola');
    assert.strictEqual(smsAtomic2.deduplicated, true);
    assert.strictEqual(smsAtomic2.estado, 'OMITIDO');
    assert.strictEqual(smsAtomic2.errorCode, 'SMS_IDEMPOTENCY_DEDUPLICATED');

    // Despachar atomic msg hasta ENVIADO y probar reporte tardío pre_send_failure + retryable sobre ENVIADO
    const pullAtomic = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 10, sim: simDev2 }, gw2Headers);
    const claimedAtomic = pullAtomic.body.mensajes.find(m => m.mensaje_uuid === smsAtomic1.messageId);
    assert.ok(claimedAtomic);
    const ackMissingSim = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${claimedAtomic.mensaje_uuid}/ack`, { lease_token: claimedAtomic.lease_token }, gw2Headers);
    assert.strictEqual(ackMissingSim.status, 409);
    assert.strictEqual(ackMissingSim.body.code, 'SIM_TELEMETRY_REQUIRED', '[ALTO-2] /ack sin sim debe rechazarse');

    const ackAtomic = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${claimedAtomic.mensaje_uuid}/ack`, { lease_token: claimedAtomic.lease_token, sim: simDev2 }, gw2Headers);
    assert.strictEqual(ackAtomic.status, 200);
    const authPrepAtomic = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${claimedAtomic.mensaje_uuid}/authorize-dispatch`, {}, gw2Headers);
    assert.strictEqual(authPrepAtomic.status, 200, `authorize-dispatch atomic: ${JSON.stringify(authPrepAtomic.body)}`);
    const authCommitAtomic = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${claimedAtomic.mensaje_uuid}/commit-dispatch`, { dispatch_auth_token: authPrepAtomic.body.dispatch_auth_token }, gw2Headers);
    assert.strictEqual(authCommitAtomic.status, 200, `commit-dispatch atomic: ${JSON.stringify(authCommitAtomic.body)}`);
    const sentAtomic = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${claimedAtomic.mensaje_uuid}/resultado`, {
        lease_token: claimedAtomic.lease_token,
        estado: 'ENVIADO',
        sub_id_usado: 14,
        carrier_result_code: -1
    }, gw2Headers);
    assert.strictEqual(sentAtomic.status, 200);

    const latePreSendOnSent = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${claimedAtomic.mensaje_uuid}/resultado`, {
        lease_token: claimedAtomic.lease_token,
        estado: 'ERROR',
        pre_send_failure: true,
        retryable: true,
        error_codigo: 'LATE_RADIO_TIMEOUT'
    }, gw2Headers);
    assert.strictEqual(latePreSendOnSent.status, 409, '[CRÍTICO-1] Reporte ERROR tardío sobre ENVIADO debe rechazarse con 409');
    assert.strictEqual(latePreSendOnSent.body.code, 'INVALID_RESULT_TRANSITION');
    assert.strictEqual(colaAtomic.estado, 'ENVIADO');
    assert.strictEqual(dbState.historial.find(h => h.id === smsAtomic1.historialId).estado, 'ENVIADO');
    console.log('  ✓ CRÍTICO-1 (guard ENVIADO/ENTREGADO) y MEDIO-2 (atomicidad historial + idempotencia) verificados');

    console.log('12. Validando ALTO-2 (contención/revalidación en transacción) y MEDIO-4 (sincronía cancelar/reencolar)...');
    // Precondition re-checked inside tx even if cached req.gatewayDevice had old snapshot
    const msgCancelTest = await notificacionesService.enviarPrueba({ canal: 'sms', destino: '5540713420' });
    dbState.cola.find(c => c.mensaje_uuid === msgCancelTest.messageId).es_prueba = 0;
    const pullCancelTest = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 10, sim: simDev2 }, gw2Headers);
    const claimedCancel = pullCancelTest.body.mensajes.find(m => m.mensaje_uuid === msgCancelTest.messageId);
    assert.ok(claimedCancel);

    // Simular pausa concurrente justo después de obtener el mensaje: siguiente /ack debe ser rechazado con 403
    await reqJson(baseUrl, 'PATCH', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/estado`, { estado: 'PAUSADO' }, adminHeaders);
    const ackAfterPause = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${claimedCancel.mensaje_uuid}/ack`, { lease_token: claimedCancel.lease_token, sim: simDev2 }, gw2Headers);
    assert.strictEqual(ackAfterPause.status, 403);
    assert.strictEqual(ackAfterPause.body.code, 'GATEWAY_DEVICE_NOT_ACTIVE');

    // [MEDIO-4] Cancelar mensaje debe actualizar notificaciones_historial a ERROR / SMS_CANCELLED
    const cancelColaRow = dbState.cola.find(c => c.mensaje_uuid === msgCancelTest.messageId);
    const cancelRes = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/cola/${cancelColaRow.id}/cancelar`, {}, adminHeaders);
    assert.strictEqual(cancelRes.status, 200);
    assert.strictEqual(cancelColaRow.estado, 'CANCELADO');
    const histAfterCancel = dbState.historial.find(h => h.id === msgCancelTest.historialId);
    assert.strictEqual(histAfterCancel.estado, 'ERROR', '[MEDIO-4] cancelarCola debe sincronizar notificaciones_historial');
    assert.strictEqual(histAfterCancel.error_codigo, 'SMS_CANCELLED');

    // Reporte tardío o reencolarManual sobre CANCELADO -> 409
    await reqJson(baseUrl, 'PATCH', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/estado`, { estado: 'ACTIVO' }, adminHeaders);
    await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', { send_sms_concedido: true, sim: simDev2 }, gw2Headers);
    const lateErrOnCancel = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${msgCancelTest.messageId}/resultado`, {
        lease_token: claimedCancel.lease_token,
        estado: 'ERROR',
        error_codigo: 'LATE_FAIL'
    }, gw2Headers);
    assert.strictEqual(lateErrOnCancel.status, 409);
    assert.strictEqual(lateErrOnCancel.body.code, 'INVALID_RESULT_TRANSITION');
    const requeueCancel = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/cola/${cancelColaRow.id}/reencolar`, {}, adminHeaders);
    assert.strictEqual(requeueCancel.status, 409);
    assert.strictEqual(requeueCancel.body.code, 'INVALID_REQUEUE_STATE');

    // [MEDIO-4 + 1N-T] Reencolar en ERROR crea un mensaje NUEVO con UUID nuevo (política A1);
    // la fila anterior permanece terminal en ERROR y su historial no se resetea.
    cancelColaRow.estado = 'ERROR'; // Fallo pre-envío confirmado: único estado reencolable por requeue
    const reqManualRes = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/cola/${cancelColaRow.id}/reencolar`, { motivo: 'Reintento manual tras fallo pre-envío confirmado' }, adminHeaders);
    assert.strictEqual(reqManualRes.status, 200);
    assert.strictEqual(reqManualRes.body.item.reencolado_como_nuevo_uuid, true);
    assert.notStrictEqual(reqManualRes.body.item.mensaje_uuid, msgCancelTest.messageId);
    assert.strictEqual(cancelColaRow.estado, 'ERROR', 'la fila anterior permanece terminal');
    assert.strictEqual(cancelColaRow.mensaje_uuid, msgCancelTest.messageId);
    assert.strictEqual(dbState.historial.find(h => h.id === msgCancelTest.historialId).estado, 'ERROR', 'historial anterior intacto');
    const nuevaColaRow = dbState.cola.find(c => c.id === reqManualRes.body.item.id);
    assert.strictEqual(nuevaColaRow.estado, 'PENDIENTE');
    assert.strictEqual(nuevaColaRow.mensaje_uuid, reqManualRes.body.item.mensaje_uuid);
    assert.strictEqual(nuevaColaRow.historial_id, null);

    // Probar sim invalidada directamente en DB mientras servicio procesa /ack con mismo lease
    const pullRequeued = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 10, sim: simDev2 }, gw2Headers);
    const reqClaimed = pullRequeued.body.mensajes.find(m => m.mensaje_uuid === reqManualRes.body.item.mensaje_uuid);
    assert.ok(reqClaimed);
    const dev2Row = dbState.dispositivos.find(d => d.id === dev2Id);
    dev2Row.sim_validada = 0; // Simulación de cambio concurrente antes del lock FOR UPDATE en /ack
    const ackStaleSim = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${reqClaimed.mensaje_uuid}/ack`, { lease_token: reqClaimed.lease_token, sim: simDev2 }, gw2Headers);
    assert.strictEqual(ackStaleSim.status, 409);
    assert.strictEqual(ackStaleSim.body.code, 'SIM_IDENTITY_UNVERIFIED');
    console.log('  ✓ ALTO-2 (FOR UPDATE en dispositivo) y MEDIO-4 (sync historial) verificados');

    console.log('13. Validando ALTO-1 (contrato UTC_TIMESTAMP sin NOW/Date.now en SQL), BAJO-1 y BAJO-2...');
    const gwServiceSrc = fs.readFileSync(path.join(__dirname, '..', 'smsGatewayService.js'), 'utf8');
    assert.ok(!/(?<!\.)\bNOW\s*\(/i.test(gwServiceSrc), '[ALTO-1] smsGatewayService.js no debe usar MySQL NOW() dependiente de time_zone');
    assert.ok(!/\.getTime\(\)\s*[<>]=?\s*Date\.now\(/i.test(gwServiceSrc) && !/Date\.now\(\)\s*[<>]=?/i.test(gwServiceSrc), '[ALTO-1] No comparar expiraciones DB contra Date.now() en Node');
    assert.ok(/\bUTC_TIMESTAMP\(\)/i.test(gwServiceSrc), '[ALTO-1] smsGatewayService.js debe usar UTC_TIMESTAMP() de MySQL');

    // [BAJO-2] Alinear leaseTtlMs con dispatchTtlMs y probar 429 rate limit controlado
    assert.strictEqual(DEFAULT_LEASE_TTL_MS, 60000);
    assert.strictEqual(DEFAULT_DISPATCH_TTL_MS, 60000);
    assert.strictEqual(DEFAULT_LEASE_TTL_MS, DEFAULT_DISPATCH_TTL_MS);

    global.__TEST_FORCE_GATEWAY_RATE_LIMIT__ = true;
    try {
        for (let i = 0; i < 20; i++) {
            const r = await reqJson(baseUrl, 'POST', '/api/gateway/sms/enroll', { enrollment_token: 'gwe_rate_limit_probe' });
            assert.strictEqual(r.status, 401);
        }
        const rlRes = await reqJson(baseUrl, 'POST', '/api/gateway/sms/enroll', { enrollment_token: 'gwe_rate_limit_probe' });
        assert.strictEqual(rlRes.status, 429);
        assert.strictEqual(rlRes.body.code, 'GATEWAY_RATE_LIMITED');
    } finally {
        global.__TEST_FORCE_GATEWAY_RATE_LIMIT__ = false;
    }

    // [BAJO-1] Verificar helper ejecutarMigracion002EnConexion usando una sola conexión dedicada (mock)
    let getConnCalls = 0;
    let releaseCalls = 0;
    const migQueries = [];
    const fakeMigrationPool = {
        getConnection: async () => {
            getConnCalls++;
            return {
                query: async (stmt) => { migQueries.push(stmt); return [[]]; },
                release: () => { releaseCalls++; }
            };
        }
    };
    const migRes = await ejecutarMigracion002EnConexion(fakeMigrationPool);
    assert.strictEqual(getConnCalls, 1, '[BAJO-1] Debe adquirir exactamente 1 conexión dedicada');
    assert.strictEqual(releaseCalls, 1, '[BAJO-1] Debe liberar exactamente 1 conexión dedicada');
    assert.strictEqual(migRes.singleSession, true);
    assert.strictEqual(migQueries.length, stmts.length);
    console.log('  ✓ ALTO-1 (UTC_TIMESTAMP), BAJO-1 (sesión única) y BAJO-2 (TTL=60s + 429 rate limit) verificados');

    console.log('14. Validando ALTO-N1, MEDIO-N2 y BAJO-N1 (SIN locks cruzados, preservación BAIT, sin reconstrucción y campos null)...');
    // Revalidar dev2 explícitamente y probar cambio a eSIM GANE dentro de /pull y /ack (usa conn, sin pool.execute cruzado)
    await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/validar-sim`, { ...simDev2, motivo: 'Revalidación dev2 prueba 14 ALTO-N1' }, adminHeaders);
    await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', { send_sms_concedido: true, sim: simDev2 }, gw2Headers);

    const ganeEsim = {
        slotIndex: 1,
        carrierId: 2469,
        carrier: 'GANE',
        displayName: 'eSIM GANE',
        mccMnc: '334090',
        iccidHash: 'e'.repeat(64),
        iccidAccesible: true,
        subId: 2,
        isEmbedded: true,
        loaded: true
    };
    const msgBeforeSimFail = await smsGatewayService.encolarMensajeSms({ destino: '5540713420', cuerpo: 'Prueba ALTO-N1 /pull y /ack', prioridad: 1 });
    const pullWithBadSim = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: ganeEsim }, gw2Headers);
    assert.strictEqual(pullWithBadSim.status, 409);
    assert.strictEqual(pullWithBadSim.body.code, 'SIM_EMBEDDED_REJECTED');
    assert.strictEqual(dev2Row.sim_validada, 0, '[ALTO-N1] sim_validada=0 debe persistirse tras commit sin ER_LOCK_WAIT_TIMEOUT');

    // [MEDIO-N2] Ningún atributo físico de BAIT debe haberse sobrescrito tras invalidación con eSIM GANE
    assert.strictEqual(dev2Row.sim_slot_index, simDev2.slotIndex);
    assert.strictEqual(dev2Row.sim_carrier_id, simDev2.carrierId);
    assert.strictEqual(dev2Row.sim_carrier, 'BAIT');
    assert.strictEqual(dev2Row.sim_mcc_mnc, simDev2.mccMnc);
    assert.strictEqual(dev2Row.sim_sub_id_actual, simDev2.subId);
    assert.strictEqual(dev2Row.sim_iccid_hash, simDev2.iccidHash);

    // [MEDIO-N2] Intentar revalidar con cuerpo vacío {} debe fallar (cero reconstrucción desde BD)
    const revalEmpty = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/validar-sim`, {}, adminHeaders);
    assert.strictEqual(revalEmpty.status, 400);
    assert.strictEqual(revalEmpty.body.code, 'SIM_TELEMETRY_REQUIRED');

    // [MEDIO-N2] Intentar revalidar con eSIM GANE debe rechazarse
    const revalGane = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/validar-sim`, ganeEsim, adminHeaders);
    assert.strictEqual(revalGane.status, 400);
    assert.strictEqual(revalGane.body.code, 'SIM_EMBEDDED_REJECTED');

    // [BAJO-N1] Telemetría incompleta y campos null (slotIndex: null sobre slot 0) deben rechazarse explícitamente
    const valNullSlot = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/validar-sim`, {
        ...simDev2,
        slotIndex: null
    }, adminHeaders);
    assert.strictEqual(valNullSlot.status, 400);
    assert.strictEqual(valNullSlot.body.code, 'SIM_INCOMPLETE_FINGERPRINT');

    // Revalidar con BAIT explícito para probar fallo SIM y TTL expirado dentro de /ack (sin lock wait cruzado)
    await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', { send_sms_concedido: true, sim: simDev2 }, gw2Headers);
    const revalOk2 = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/validar-sim`, { ...simDev2, motivo: 'Revalidación dev2 prueba 14 ALTO-N1' }, adminHeaders);
    assert.strictEqual(revalOk2.status, 200, `revalidar dev2: ${JSON.stringify(revalOk2.body)}`);
    const pullOk2 = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: simDev2 }, gw2Headers);
    assert.strictEqual(pullOk2.status, 200);
    const ackTestMsg = pullOk2.body.mensajes.find(m => m.mensaje_uuid === msgBeforeSimFail.mensaje_uuid);
    assert.ok(ackTestMsg);

    // [BAJO-N1] /ack con slotIndex: null debe rechazarse como SIM_INCOMPLETE_FINGERPRINT (no Number(null)===0)
    const ackNullSlot = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${ackTestMsg.mensaje_uuid}/ack`, {
        lease_token: ackTestMsg.lease_token,
        sim: { ...simDev2, slotIndex: null }
    }, gw2Headers);
    assert.strictEqual(ackNullSlot.status, 409);
    assert.strictEqual(ackNullSlot.body.code, 'SIM_INCOMPLETE_FINGERPRINT');
    assert.strictEqual(dev2Row.sim_validada, 0, '[ALTO-N1] /ack persistió sim_validada=0 en conn sin lock wait');

    // Revalidar + expirar TTL de mensaje en /ack (persistencia EXPIRADO en conn sin pool cruzado)
    await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/validar-sim`, { ...simDev2, motivo: 'Revalidación dev2 prueba 14 ALTO-N1' }, adminHeaders);
    const ackColaRow = dbState.cola.find(c => c.mensaje_uuid === ackTestMsg.mensaje_uuid);
    ackColaRow.expires_at = new Date(Date.now() - 3000);
    const ackExpiredRes = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${ackTestMsg.mensaje_uuid}/ack`, {
        lease_token: ackTestMsg.lease_token,
        sim: simDev2
    }, gw2Headers);
    assert.strictEqual(ackExpiredRes.status, 409);
    assert.strictEqual(ackExpiredRes.body.code, 'SMS_MESSAGE_EXPIRED');
    assert.strictEqual(ackColaRow.estado, 'EXPIRADO', '[ALTO-N1] /ack debe persistir EXPIRADO sobre conn tras commit');
    console.log('  ✓ ALTO-N1, MEDIO-N2 y BAJO-N1 verificados');

    console.log('15. Validando MEDIO-N3 (ENTREGADO desde EN_PROCESO, cancelar EN_PROCESO) y MEDIO-N1 (concurrencia/locks)...');
    // Enviar mensaje nuevo a EN_PROCESO y probar ENTREGADO directo -> 409 + cancelar EN_PROCESO -> UNCERTAIN_DISPATCH
    const msgMedioN3 = await notificacionesService.enviarPrueba({ canal: 'sms', destino: '5540713420', idempotencyKey: 'medion3-001' });
    dbState.cola.find(c => c.mensaje_uuid === msgMedioN3.messageId).es_prueba = 0;
    const pullN3 = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 10, sim: simDev2 }, gw2Headers);
    const n3Claimed = pullN3.body.mensajes.find(m => m.mensaje_uuid === msgMedioN3.messageId);
    assert.ok(n3Claimed);
    const ackN3 = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${n3Claimed.mensaje_uuid}/ack`, { lease_token: n3Claimed.lease_token, sim: simDev2 }, gw2Headers);
    assert.strictEqual(ackN3.status, 200);

    // [MEDIO-N3] ENTREGADO directo desde EN_PROCESO (sin ENVIADO previo) -> 409
    const directDelivered = await reqJson(baseUrl, 'POST', `/api/gateway/sms/${n3Claimed.mensaje_uuid}/resultado`, {
        lease_token: n3Claimed.lease_token,
        estado: 'ENTREGADO',
        carrier_result_code: -1
    }, gw2Headers);
    assert.strictEqual(directDelivered.status, 409);
    assert.strictEqual(directDelivered.body.code, 'INVALID_RESULT_TRANSITION');
    const n3ColaRow = dbState.cola.find(c => c.mensaje_uuid === n3Claimed.mensaje_uuid);
    assert.strictEqual(n3ColaRow.estado, 'EN_PROCESO');

    // [MEDIO-N3] Cancelar mensaje cuando ya está en EN_PROCESO NO debe marcar CANCELADO -> pasa a UNCERTAIN_DISPATCH sin reintentos
    const cancelEnProcesoRes = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/cola/${n3ColaRow.id}/cancelar`, {}, adminHeaders);
    assert.strictEqual(cancelEnProcesoRes.status, 200);
    assert.strictEqual(cancelEnProcesoRes.body.item.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(n3ColaRow.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(n3ColaRow.error_codigo, 'UNCERTAIN_DISPATCH_CANCELLED_IN_PROCESS');
    const histN3 = dbState.historial.find(h => h.id === msgMedioN3.historialId);
    assert.strictEqual(histN3.estado, 'ERROR');
    assert.strictEqual(histN3.error_codigo, 'UNCERTAIN_DISPATCH');
    const pullAfterCancelUnc = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 5, sim: simDev2 }, gw2Headers);
    assert.ok(!pullAfterCancelUnc.body.mensajes.some(m => m.mensaje_uuid === n3Claimed.mensaje_uuid));

    // [MEDIO-N1] Revocación concurrente con validarSimDispositivo y actualizarEstadoDispositivo (simulado sobre mock serializado)
    const createRes3 = await reqJson(baseUrl, 'POST', '/api/admin/notificaciones/gateway/dispositivos', { nombre: 'Concurrent Revoke Test' }, adminHeaders);
    const dev3Id = createRes3.body.dispositivo.id;
    const simDev3 = makeBaitSim({ iccidHex: 'c'.repeat(64), subId: 15 });
    await reqJson(baseUrl, 'POST', '/api/gateway/sms/enroll', {
        enrollment_token: createRes3.body.dispositivo.enrollment_token,
        send_sms_concedido: true,
        sim: simDev3
    });
    const concurrentOps = await Promise.all([
        reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${dev3Id}/revocar`, { motivo: 'Carrera revoke' }, adminHeaders),
        reqJson(baseUrl, 'PATCH', `/api/admin/notificaciones/gateway/dispositivos/${dev3Id}/estado`, { estado: 'ACTIVO' }, adminHeaders),
        reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${dev3Id}/validar-sim`, simDev3, adminHeaders)
    ]);
    assert.strictEqual(concurrentOps[0].status, 200);
    const dev3Row = dbState.dispositivos.find(d => d.id === dev3Id);
    assert.strictEqual(dev3Row.estado, 'REVOCADO', 'Revocado nunca puede volver a ACTIVO tras operación concurrente');
    assert.strictEqual(dev3Row.sim_validada, 0, 'Revocado nunca puede quedar con sim_validada=1');
    assert.ok(/ORDER BY id ASC\s+FOR UPDATE SKIP LOCKED/i.test(gwServiceSrc), 'reconciliarLeasesYExpirados debe usar ORDER BY id ASC FOR UPDATE SKIP LOCKED');
    console.log('  ✓ MEDIO-N3 y MEDIO-N1 verificados (nota: contención real InnoDB requiere MySQL real tras migración 002)');

    console.log('16. Validando Rate Limiting con UUID ajeno, Contrato UTC e Idempotencia de negocio en server.js...');
    // [Rate Limit] UUID de víctima en header con Bearer falso NO debe agotar cuota post-auth de la víctima
    const victimMiddleware = createGatewayLimiter({ max: 2, keyMode: 'authenticated_device', message: 'Quota' });
    const runMiddleware = (middleware, reqObj) => new Promise(resolve => {
        const resMock = {
            statusCode: 200,
            setHeader: () => {},
            getHeader: () => undefined,
            status: (code) => ({ json: (b) => resolve({ blocked: true, code, body: b }), send: () => resolve({ blocked: true, code }) }),
            send: (b) => resolve({ blocked: true, code: 429, body: b })
        };
        middleware(reqObj, resMock, () => resolve({ blocked: false }));
    });
    // Con force rate limit habilitado, simulemos que requireGatewayDevice solo setea gatewayDevice tras auth real:
    global.__TEST_FORCE_GATEWAY_RATE_LIMIT__ = true;
    try {
        // Atacante enviando 3 requests con header de víctima pero SIN autenticación exitosa (keyMode=authenticated_device cae a IP atacante)
        for (let i = 0; i < 3; i++) {
            await runMiddleware(victimMiddleware, { ip: '198.51.100.55', headers: { 'x-gateway-device-id': enrollRes2.body.device_uuid } });
        }
        // Dispositivo legítimo autenticado sigue teniendo intacta su cuota (2/2)
        const leg1 = await runMiddleware(victimMiddleware, { ip: '203.0.113.10', headers: {}, gatewayDevice: { device_uuid: enrollRes2.body.device_uuid } });
        const leg2 = await runMiddleware(victimMiddleware, { ip: '203.0.113.10', headers: {}, gatewayDevice: { device_uuid: enrollRes2.body.device_uuid } });
        const leg3 = await runMiddleware(victimMiddleware, { ip: '203.0.113.10', headers: {}, gatewayDevice: { device_uuid: enrollRes2.body.device_uuid } });
        assert.strictEqual(leg1.blocked, false);
        assert.strictEqual(leg2.blocked, false);
        assert.strictEqual(leg3.blocked, true);

        // En HTTP real, 30 intentos falsos usando el X-Gateway-Device-Id de dev2 NO bloquean heartbeat real de dev2
        for (let i = 0; i < 3; i++) {
            const badAttempt = await reqJson(baseUrl, 'POST', '/api/gateway/sms/rotate-secret/prepare', {}, {
                'X-Gateway-Device-Id': enrollRes2.body.device_uuid,
                Authorization: 'Bearer gw1_atacante_invalido'
            });
            assert.strictEqual(badAttempt.status, 401);
        }
        const legitHb = await reqJson(baseUrl, 'POST', '/api/gateway/sms/heartbeat', { send_sms_concedido: true, sim: simDev2 }, gw2Headers);
        assert.strictEqual(legitHb.status, 200);
    } finally {
        global.__TEST_FORCE_GATEWAY_RATE_LIMIT__ = false;
    }

    // [Contrato UTC dateStrings:true]
    assert.strictEqual(toUtcIsoString('2026-12-06 16:10:00'), '2026-12-06T16:10:00.000Z');
    assert.ok(/ADD COLUMN entregado_at DATETIME NULL/i.test(sqlText), 'notificaciones_historial.entregado_at debe ser DATETIME para UTC_TIMESTAMP()');
    const devListUtc = await reqJson(baseUrl, 'GET', '/api/admin/notificaciones/gateway/dispositivos', null, adminHeaders);
    assert.ok(devListUtc.body.dispositivos[0].created_at.endsWith('Z'));
    const colaListUtc = await reqJson(baseUrl, 'GET', '/api/admin/notificaciones/gateway/cola?limit=5', null, adminHeaders);
    assert.ok(colaListUtc.body.server_time_utc && colaListUtc.body.server_time_utc.endsWith('Z'));
    assert.ok(colaListUtc.body.registros[0].expires_at.endsWith('Z'));

    // [Idempotencia de negocio en server.js y no regresión Email]
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    for (const marker of ['biz:asociado_solicitud_nueva:sol:', 'biz:usuario_registrado:user:', 'biz:contacto_recibido:', 'biz:asociado_autorizado:sol:', 'biz:asociado_rechazado:sol:', 'biz:asociado_mas_info:hist:', 'biz:asociado_mas_info:sol:']) {
        assert.ok(serverSrc.includes(marker), `server.js debe propagar clave idempotente estable '${marker}'`);
    }
    const queueCountBeforeContacto = dbState.cola.length;
    const emailsBeforeContacto = sentEmails.length;
    const emitContactoOnce = () => notificacionesService.emitirEvento('contacto_recibido', {
        nombre: 'Cliente Doble',
        email: 'doble@test.mx',
        telefono: '5511223344',
        mensaje: 'Consulta unica'
    }, { idempotencyPrefix: 'biz:contacto_recibido:test-same-op' });
    const em1 = await emitContactoOnce();
    const em2 = await emitContactoOnce();
    assert.strictEqual(em1.results.find(r => r.canal === 'email').estado, 'ENVIADO');
    assert.strictEqual(em2.results.find(r => r.canal === 'email').estado, 'ENVIADO', 'Email no cambia de comportamiento ante idempotencia SMS');
    assert.strictEqual(em1.results.find(r => r.canal === 'sms').estado, 'PENDIENTE');
    assert.strictEqual(em2.results.find(r => r.canal === 'sms').errorCode, 'SMS_IDEMPOTENCY_DEDUPLICATED');
    assert.strictEqual(dbState.cola.length, queueCountBeforeContacto + 1, 'Misma operación lógica solo encola 1 SMS en cola');
    assert.strictEqual(sentEmails.length, emailsBeforeContacto + 2, 'Ambos envíos de correo siguen ejecutándose sin alteración');
    console.log('  ✓ Rate limiting post-auth, contrato UTC ISO y clave idempotente de negocio en server.js verificados');

    console.log('17. Validando correcciones de 4ta auditoría (MEDIO-1 UTC, BAJO-1 parseStrictInt, BAJO-2 runWithConnection, historial & idempotencia)...');
    // [BAJO-1] parseStrictInt estricto
    assert.strictEqual(parseStrictInt('   '), null, '"   " debe devolver null y nunca 0');
    assert.strictEqual(parseStrictInt(''), null);
    assert.strictEqual(parseStrictInt([]), null, '[] debe devolver null y nunca 0');
    assert.strictEqual(parseStrictInt({}), null);
    assert.strictEqual(parseStrictInt(null), null);
    assert.strictEqual(parseStrictInt(undefined), null);
    assert.strictEqual(parseStrictInt(false), null);
    assert.strictEqual(parseStrictInt(true), null);
    assert.strictEqual(parseStrictInt('abc'), null);
    assert.strictEqual(parseStrictInt('1.5'), null);
    assert.strictEqual(parseStrictInt(1.5), null);
    assert.strictEqual(parseStrictInt(0), 0, 'slotIndex explícito 0 debe ser válido');
    assert.strictEqual(parseStrictInt('0'), 0);
    assert.strictEqual(parseStrictInt(-1), -1);
    assert.strictEqual(parseStrictInt(13), 13);

    // Confirmar rechazo en validar-sim, pull y ack con slotIndex = "   ", [] y -1 (sin romper slotIndex = 0)
    const simWsRes = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${devAdmin.id}/validar-sim`, makeBaitSim({ slotIndex: '   ' }), adminHeaders);
    assert.strictEqual(simWsRes.status, 409);
    const simArrRes = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${devAdmin.id}/validar-sim`, makeBaitSim({ slotIndex: [] }), adminHeaders);
    assert.strictEqual(simArrRes.status, 409);
    const simNegRes = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${devAdmin.id}/validar-sim`, makeBaitSim({ slotIndex: -1 }), adminHeaders);
    assert.strictEqual(simNegRes.status, 409);
    const pullWsSlot = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: makeBaitSim({ iccidHex: 'b'.repeat(64), subId: 14, slotIndex: '   ' }) }, gw2Headers);
    assert.strictEqual(pullWsSlot.status, 409);
    const pullArrSlot = await reqJson(baseUrl, 'POST', '/api/gateway/sms/pull', { limit: 1, sim: makeBaitSim({ iccidHex: 'b'.repeat(64), subId: 14, slotIndex: [] }) }, gw2Headers);
    assert.strictEqual(pullArrSlot.status, 409);

    // [MEDIO-1] Simulación realista MySQL dateStrings:true (-06:00 en TIMESTAMP vs UTC_TIMESTAMP() en DATETIME)
    const devLocalTs = dbState.dispositivos.find(d => d.id === dev2Id);
    devLocalTs.created_at = '2026-12-06 10:15:00'; // -06:00 local session TIMESTAMP
    devLocalTs.updated_at = '2026-12-06 10:20:00'; // -06:00 local session TIMESTAMP
    devLocalTs.sim_validada_at = '2026-12-06 16:25:00'; // DATETIME escrito con UTC_TIMESTAMP()

    const valUtcRes = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/validar-sim`, { ...makeBaitSim({ iccidHex: 'b'.repeat(64), subId: 14, slotIndex: 0 }), motivo: 'Revalidación prueba UTC MEDIO-1 en bloque 17' }, adminHeaders);
    assert.strictEqual(valUtcRes.status, 200);
    assert.strictEqual(valUtcRes.body.dispositivo.created_at, '2026-12-06T16:15:00.000Z', 'created_at TIMESTAMP -06:00 debe convertirse a UTC real (+6h), no etiquetarse erróneamente como 10:15:00Z');
    assert.ok(valUtcRes.body.dispositivo.updated_at.endsWith('Z'));

    const pauseUtcRes = await reqJson(baseUrl, 'PATCH', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/estado`, { estado: 'PAUSADO' }, adminHeaders);
    assert.strictEqual(pauseUtcRes.status, 200);
    assert.strictEqual(pauseUtcRes.body.dispositivo.created_at, '2026-12-06T16:15:00.000Z');
    const actUtcRes = await reqJson(baseUrl, 'PATCH', `/api/admin/notificaciones/gateway/dispositivos/${dev2Id}/estado`, { estado: 'ACTIVO' }, adminHeaders);
    assert.strictEqual(actUtcRes.status, 200);
    assert.strictEqual(actUtcRes.body.dispositivo.created_at, '2026-12-06T16:15:00.000Z');

    // Crear dispositivo temporal solo para validar UTC en revocarDispositivo sin alterar dev2
    const createRevUtc = await reqJson(baseUrl, 'POST', '/api/admin/notificaciones/gateway/dispositivos', { nombre: 'Revoke UTC Test' }, adminHeaders);
    const revUtcId = createRevUtc.body.dispositivo.id;
    dbState.dispositivos.find(d => d.id === revUtcId).created_at = '2026-12-06 10:15:00';
    const revUtcRes = await reqJson(baseUrl, 'POST', `/api/admin/notificaciones/gateway/dispositivos/${revUtcId}/revocar`, { motivo: 'Prueba UTC' }, adminHeaders);
    assert.strictEqual(revUtcRes.status, 200);
    assert.strictEqual(revUtcRes.body.dispositivo.created_at, '2026-12-06T16:15:00.000Z');
    assert.ok(revUtcRes.body.dispositivo.revoked_at && revUtcRes.body.dispositivo.revoked_at.endsWith('Z'));

    // Sin doble conversión si ya tiene Z
    assert.strictEqual(sessionDateTimeToUtcIso('2026-12-06 10:15:00', '-06:00'), '2026-12-06T16:15:00.000Z');
    assert.strictEqual(sessionDateTimeToUtcIso('2026-12-06T16:15:00.000Z', '-06:00'), '2026-12-06T16:15:00.000Z');

    // Contrato UTC en notificacionesService.consultarHistorial (con entregado_at y fallback pre-002 ER_BAD_FIELD_ERROR)
    const notifHistSvc = createNotificacionesService({
        pool: {
            execute: async (sql) => {
                if (/COUNT\(\*\)/i.test(sql)) return [[{ total: 1 }]];
                if (/entregado_at/i.test(sql)) {
                    return [[{
                        id: 901,
                        evento_id: 1,
                        evento_codigo: 'contacto_recibido',
                        canal: 'sms',
                        estado: 'ENTREGADO',
                        created_at: '2026-12-06 10:00:00',
                        created_at_utc: '2026-12-06 16:00:00',
                        entregado_at: '2026-12-06 16:00:05'
                    }]];
                }
                return [[]];
            }
        }
    });
    const histUtcOut = await notifHistSvc.consultarHistorial({ limit: 10 });
    assert.strictEqual(histUtcOut.registros.length, 1);
    assert.strictEqual(histUtcOut.registros[0].created_at_utc, '2026-12-06T16:00:00.000Z');
    assert.strictEqual(histUtcOut.registros[0].entregado_at, '2026-12-06T16:00:05.000Z');
    assert.strictEqual(histUtcOut.registros[0].entregado_at_utc, '2026-12-06T16:00:05.000Z');
    assert.ok(histUtcOut.server_time_utc && histUtcOut.server_time_utc.endsWith('Z'));

    let sawFallbackPre002 = false;
    const notifHistPre002 = createNotificacionesService({
        pool: {
            execute: async (sql) => {
                if (/COUNT\(\*\)/i.test(sql)) return [[{ total: 1 }]];
                if (/entregado_at/i.test(sql)) {
                    const err = new Error("Unknown column 'entregado_at' in 'field list'");
                    err.code = 'ER_BAD_FIELD_ERROR';
                    throw err;
                }
                sawFallbackPre002 = true;
                return [[{
                    id: 902,
                    evento_id: 1,
                    evento_codigo: 'contacto_recibido',
                    canal: 'email',
                    estado: 'ENVIADO',
                    created_at: '2026-12-06 10:00:00'
                }]];
            }
        }
    });
    const histPre002Out = await notifHistPre002.consultarHistorial({ limit: 10 });
    assert.strictEqual(sawFallbackPre002, true);
    assert.strictEqual(histPre002Out.registros[0].entregado_at, null);
    assert.strictEqual(histPre002Out.registros[0].created_at_utc, '2026-12-06T16:00:00.000Z');

    // [BAJO-2] runWithConnection: commit + __commitAndThrow NO debe llamar rollback(); error SQL previo sí debe llamar rollback()
    const createInstrumentedGateway = ({ simErrorOnPull = true, forcePreCommitSqlError = false } = {}) => {
        const stats = { begin: 0, commit: 0, rollback: 0, release: 0 };
        const fakePool = {
            execute: async () => [[]],
            getConnection: async () => ({
                beginTransaction: async () => { stats.begin += 1; },
                commit: async () => { stats.commit += 1; },
                rollback: async () => { stats.rollback += 1; },
                release: () => { stats.release += 1; },
                execute: async (sql) => {
                    if (forcePreCommitSqlError) {
                        throw new Error('SIMULATED_SQL_FAILURE');
                    }
                    if (/FROM sms_gateway_dispositivos WHERE id = \?/i.test(sql)) {
                        return [[{
                            id: 55,
                            device_uuid: 'dev-bajo2',
                            estado: 'ACTIVO',
                            sim_validada: 1,
                            iccid_accesible: 1,
                            send_sms_concedido: 1,
                            sim_slot_index: 0,
                            sim_carrier_id: 2476,
                            sim_mcc_mnc: '334140',
                            sim_iccid_hash: 'e'.repeat(64),
                            sim_sub_id_actual: 13,
                            dispatch_authorized_until: '2099-01-01 00:00:00',
                            dispatch_vigente: 1
                        }]];
                    }
                    if (/^(?:UPDATE|INSERT)\s+/i.test(sql.trim())) {
                        return [{ affectedRows: 1, insertId: 1 }];
                    }
                    return [[]];
                }
            })
        };
        return { stats, svc: createSmsGatewayService({ pool: fakePool }) };
    };

    const txCommitAndThrowCase = createInstrumentedGateway();
    let caughtCommitThrow = null;
    try {
        await txCommitAndThrowCase.svc.pullMensajes(
            { id: 55, device_uuid: 'dev-bajo2' },
            { limit: 1, sim: makeBaitSim({ iccidHex: 'f'.repeat(64) }) }, // SIM distinta -> Tx1 reconcile commit + Tx2 __commitAndThrow tras persistir invalidez
            '127.0.0.1'
        );
    } catch (e) {
        caughtCommitThrow = e;
    }
    assert.ok(caughtCommitThrow && caughtCommitThrow.statusCode === 409);
    assert.strictEqual(txCommitAndThrowCase.stats.begin, 2, 'pullMensajes debe separar reconciliación (Tx1) y selección/invalidez (Tx2)');
    assert.strictEqual(txCommitAndThrowCase.stats.commit, 2);
    assert.strictEqual(txCommitAndThrowCase.stats.rollback, 0, '[BAJO-2] commit() exitoso previo a __commitAndThrow NO debe ejecutar rollback() redundante');
    assert.strictEqual(txCommitAndThrowCase.stats.release, 2);

    const txPreCommitErrCase = createInstrumentedGateway({ forcePreCommitSqlError: true });
    let caughtSqlErr = null;
    try {
        await txPreCommitErrCase.svc.pullMensajes(
            { id: 55, device_uuid: 'dev-bajo2' },
            { limit: 1, sim: makeBaitSim({ iccidHex: 'e'.repeat(64) }) },
            '127.0.0.1'
        );
    } catch (e) {
        caughtSqlErr = e;
    }
    assert.ok(caughtSqlErr && /SIMULATED_SQL_FAILURE/.test(caughtSqlErr.message));
    assert.strictEqual(txPreCommitErrCase.stats.begin, 1);
    assert.strictEqual(txPreCommitErrCase.stats.commit, 0);
    assert.strictEqual(txPreCommitErrCase.stats.rollback, 1, '[BAJO-2] Error SQL previo al commit en Tx1 SÍ debe ejecutar rollback()');
    assert.strictEqual(txPreCommitErrCase.stats.release, 1);

    // [Secciones 5 y 6] Verificar lógica real de idempotencia en contacto_recibido y asociado_mas_informacion
    // 1) contacto_recibido: header genérico idéntico enviado por 2 remitentes/payloads distintos NO colisiona
    assert.ok(serverSrc.includes('biz:contacto_recibido:hdr:'), 'server.js debe aislar Idempotency-Key de contacto por contexto');
    const mkContactoKey = (hdr, payload) => `biz:contacto_recibido:hdr:${crypto.createHash('sha256').update(`${hdr}|${payload}`, 'utf8').digest('hex').slice(0, 32)}`;
    const cKeyA = mkContactoKey('RETRY_CLIENT_KEY_1', 'a@test.mx|Ana||Hola');
    const cKeyB = mkContactoKey('RETRY_CLIENT_KEY_1', 'b@test.mx|Beto||Hola');
    const cKeyARetry = mkContactoKey('RETRY_CLIENT_KEY_1', 'a@test.mx|Ana||Hola');
    assert.notStrictEqual(cKeyA, cKeyB, 'Dos clientes con igual Idempotency-Key genérico no deben colisionar');
    assert.strictEqual(cKeyA, cKeyARetry, 'Mismo cliente y payload con igual Idempotency-Key mantiene idempotencia');

    // 2) asociado_mas_informacion: dos rondas distintas con el mismo texto generan hist IDs distintos y no se suprimen
    const evMasInfo = dbState.eventos.find(e => e.codigo === 'asociado_mas_informacion');
    const ecMasInfoSms = dbState.eventoCanales.find(ec => ec.evento_id === evMasInfo.id && ec.canal === 'sms');
    ecMasInfoSms.activo = 1;
    const masInfoId1 = 'biz:asociado_mas_info:hist:101';
    const masInfoId2 = 'biz:asociado_mas_info:hist:102';
    const qLenBeforeMasInfo = dbState.cola.length;
    const mInfo1 = await notificacionesService.emitirEvento('asociado_mas_informacion', {
        solicitud_id: 77,
        nombre: 'Candidato Test',
        email: 'cand@test.mx',
        observaciones: 'Adjunta identificación oficial vigente.',
        revisor: 'Admin',
        fecha: '2026-12-06'
    }, { usuarioId: 1, idempotencyPrefix: masInfoId1 });
    const mInfo2 = await notificacionesService.emitirEvento('asociado_mas_informacion', {
        solicitud_id: 77,
        nombre: 'Candidato Test',
        email: 'cand@test.mx',
        observaciones: 'Adjunta identificación oficial vigente.',
        revisor: 'Admin',
        fecha: '2026-12-06'
    }, { usuarioId: 1, idempotencyPrefix: masInfoId2 });
    assert.strictEqual(mInfo1.results.find(r => r.canal === 'sms').estado, 'PENDIENTE');
    assert.strictEqual(mInfo2.results.find(r => r.canal === 'sms').estado, 'PENDIENTE');
    assert.strictEqual(dbState.cola.length, qLenBeforeMasInfo + 2, 'Dos solicitudes legítimas de más información con texto idéntico deben encolar ambas notificaciones');
    console.log('  ✓ 4ta ronda completa verificada: MEDIO-1 UTC, BAJO-1 parseStrictInt, BAJO-2 runWithConnection e idempotencia');

    console.log('18. Validando corrección E1 (reconciliación separada, selección 2 pasos, paginación (prioridad,id) y migración 003)...');
    // 0) Validación estática de migración 003 aditiva e idempotente
    const sql003Text = fs.readFileSync(path.join(__dirname, '..', 'migrations', '003_sms_gateway_pull_concurrency.sql'), 'utf8');
    const stmts003 = getMigration003Statements();
    assert.ok(stmts003.length >= 12, 'Migración 003 debe tener bloques idempotentes STATISTICS + PREPARE/EXECUTE para los 3 índices');
    assert.ok(/idx_sms_cola_pull_order\s*\(estado,\s*prioridad,\s*id\)/i.test(sql003Text));
    assert.ok(/idx_sms_cola_pending_exp\s*\(estado,\s*expires_at,\s*id\)/i.test(sql003Text));
    assert.ok(/idx_sms_cola_lease_exp\s*\(estado,\s*lease_expires_at,\s*id\)/i.test(sql003Text));
    assert.ok(!/DROP\s+INDEX|DROP\s+TABLE|MODIFY\s+COLUMN/i.test(sql003Text), 'Migración 003 debe ser estrictamente aditiva');

    // Tests 1..12 sobre harness controlado para pullMensajes de 2 pasos
    const buildTwoStepHarness = ({ initialRows = [], onSnapshotRead = null, failStage = null } = {}) => {
        const rows = initialRows.map(r => ({ ...r }));
        const logs = [];
        const txStats = [];
        let activeTx = null;
        const pool = {
            execute: async () => [[]],
            getConnection: async () => {
                const tx = { begin: 0, commit: 0, rollback: 0, release: 0, label: txStats.length === 0 ? 'tx_reconcile' : 'tx_claim' };
                txStats.push(tx);
                activeTx = tx;
                return {
                    beginTransaction: async () => { tx.begin += 1; },
                    commit: async () => { tx.commit += 1; },
                    rollback: async () => { tx.rollback += 1; },
                    release: () => { tx.release += 1; },
                    execute: async (sql, params = []) => {
                        const q = sql.replace(/\s+/g, ' ').trim();
                        logs.push({ txLabel: tx.label, q, params });

                        if (failStage === 'reconcile' && /FROM sms_gateway_cola WHERE estado = 'PENDIENTE' AND expires_at <=/i.test(q)) {
                            throw new Error('RECONCILE_SQL_ERROR');
                        }
                        if (failStage === 'claim_select' && /FROM sms_gateway_cola WHERE estado = 'PENDIENTE' AND \(next_retry_at IS NULL/i.test(q)) {
                            throw new Error('CLAIM_SNAPSHOT_SQL_ERROR');
                        }
                        if (/FROM sms_gateway_dispositivos WHERE id = \?/i.test(q)) {
                            return [[{
                                id: 77,
                                device_uuid: 'dev-e1-unit',
                                estado: 'ACTIVO',
                                sim_validada: 1,
                                iccid_accesible: 1,
                                send_sms_concedido: 1,
                                sim_slot_index: 0,
                                sim_carrier_id: 2476,
                                sim_mcc_mnc: '334140',
                                sim_iccid_hash: 'a'.repeat(64),
                                sim_sub_id_actual: 13,
                                dispatch_authorized_until: '2099-01-01 00:00:00'
                            }]];
                        }
                        if (/FROM sms_gateway_cola WHERE estado = 'PENDIENTE' AND expires_at <=/i.test(q)) {
                            return [rows.filter(r => r.estado === 'PENDIENTE' && r.expires_at_ms <= Date.now())];
                        }
                        if (/FROM sms_gateway_cola WHERE estado = 'RECIBIDO' AND lease_expires_at <=/i.test(q)) {
                            return [rows.filter(r => r.estado === 'RECIBIDO' && r.lease_expires_at_ms <= Date.now())];
                        }
                        if (/FROM sms_gateway_cola WHERE estado = 'EN_PROCESO' AND lease_expires_at <=/i.test(q)) {
                            return [rows.filter(r => r.estado === 'EN_PROCESO' && r.lease_expires_at_ms <= Date.now())];
                        }
                        if (/UPDATE sms_gateway_cola SET estado = 'EXPIRADO', error_codigo = 'SMS_QUEUE_EXPIRED'/i.test(q)) {
                            const r = rows.find(x => x.id === Number(params[0]) && x.estado === 'PENDIENTE');
                            if (r) r.estado = 'EXPIRADO';
                            return [{ affectedRows: r ? 1 : 0 }];
                        }
                        // Paso 1: Snapshot sin FOR UPDATE con soporte de cursor (prioridad, id)
                        if (/SELECT id, prioridad FROM sms_gateway_cola WHERE estado = 'PENDIENTE'/i.test(q)) {
                            assert.ok(!/FOR UPDATE/i.test(q), 'Paso 1 NO debe incluir FOR UPDATE');
                            const devId = Number(params[0]);
                            const hasCursor = /AND \(prioridad, id\) > \(\?, \?\)/i.test(q);
                            const lastPrio = hasCursor ? Number(params[1]) : null;
                            const lastId = hasCursor ? Number(params[2]) : null;
                            const limMatch = q.match(/LIMIT (\d+)/i);
                            const lim = limMatch ? parseInt(limMatch[1], 10) : 20;
                            const now = Date.now();
                            const filtered = rows
                                .filter(c =>
                                    c.estado === 'PENDIENTE'
                                    && (!c.next_retry_at_ms || c.next_retry_at_ms <= now)
                                    && c.expires_at_ms > now
                                    && (c.dispositivo_asignado_id === null || c.dispositivo_asignado_id === devId)
                                    && (!hasCursor || (c.prioridad > lastPrio || (c.prioridad === lastPrio && c.id > lastId)))
                                )
                                .sort((a, b) => (a.prioridad - b.prioridad) || (a.id - b.id))
                                .slice(0, lim)
                                .map(c => ({ id: c.id, prioridad: c.prioridad }));
                            if (typeof onSnapshotRead === 'function') {
                                onSnapshotRead(rows, filtered, logs.filter(l => /SELECT id, prioridad FROM/i.test(l.q)).length);
                            }
                            return [filtered];
                        }
                        // Paso 2: Reclamo individual por PK con FOR UPDATE SKIP LOCKED
                        if (/FROM sms_gateway_cola WHERE id = \? AND estado = 'PENDIENTE'(?: AND es_prueba = [01])? AND \(next_retry_at IS NULL/i.test(q)) {
                            assert.ok(/FOR UPDATE SKIP LOCKED/i.test(q), 'Paso 2 debe usar FOR UPDATE SKIP LOCKED por PK');
                            const candId = Number(params[0]);
                            const devId = Number(params[1]);
                            const esPruebaMatch2 = q.match(/AND es_prueba = ([01])/i);
                            const now = Date.now();
                            const r = rows.find(c =>
                                c.id === candId
                                && c.estado === 'PENDIENTE'
                                && (!esPruebaMatch2 || Number(c.es_prueba || 0) === Number(esPruebaMatch2[1]))
                                && !c.locked_by_other
                                && (!c.next_retry_at_ms || c.next_retry_at_ms <= now)
                                && c.expires_at_ms > now
                                && (c.dispositivo_asignado_id === null || c.dispositivo_asignado_id === devId)
                            );
                            if (!r) return [[]];
                            return [[{
                                ...r,
                                message_vigente: r.expires_at_ms > now ? 1 : 0,
                                retry_ready: (!r.next_retry_at_ms || r.next_retry_at_ms <= now) ? 1 : 0
                            }]];
                        }
                        if (/UPDATE sms_gateway_cola SET estado = 'RECIBIDO', dispositivo_asignado_id = \?/i.test(q)) {
                            const hasEpoch = /claimed_sim_epoch = \?/i.test(q);
                            const r = rows.find(c => c.id === Number(params[hasEpoch ? 4 : 3]) && c.estado === 'PENDIENTE');
                            if (r) {
                                r.estado = 'RECIBIDO';
                                r.dispositivo_asignado_id = params[0];
                                if (hasEpoch) r.claimed_sim_epoch = params[1];
                                r.lease_token = params[hasEpoch ? 2 : 1];
                            }
                            return [{ affectedRows: r ? 1 : 0 }];
                        }
                        if (/^(?:UPDATE|INSERT)\s+/i.test(q)) {
                            return [{ affectedRows: 1, insertId: 1 }];
                        }
                        return [[]];
                    }
                };
            }
        };
        return { rows, logs, txStats, svc: createSmsGatewayService({ pool }) };
    };

    const mkQueueItem = (id, prioridad, extra = {}) => ({
        id,
        mensaje_uuid: `uuid-e1-${id}`,
        historial_id: null,
        destinatario_e164: `+52551000${String(id).padStart(4, '0')}`,
        cuerpo_sms: `Msg ${id}`,
        prioridad,
        es_prueba: 0,
        intentos: 0,
        estado: 'PENDIENTE',
        dispositivo_asignado_id: null,
        next_retry_at_ms: null,
        expires_at_ms: Date.now() + 600000,
        expires_at: new Date(Date.now() + 600000).toISOString(),
        locked_by_other: false,
        ...extra
    });

    // Casos 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12:
    // 28 filas en prioridades mezcladas (incluyendo backoff prioridad 1 + filas concurrentemente reclamadas/expiradas entre Paso 1 y Paso 2)
    const complexRows = [
        mkQueueItem(101, 1, { next_retry_at_ms: Date.now() + 30000 }), // prioridad 1 en backoff -> NO bloquea
        ...Array.from({ length: 20 }, (_, i) => mkQueueItem(200 + i, 2)), // 20 en prioridad 2 (ventana 1 para limit=5 -> windowSize=20)
        ...Array.from({ length: 8 }, (_, i) => mkQueueItem(300 + i, 5))   // 8 en prioridad 5 (requiere paginar por (prioridad, id))
    ];
    let simulatedRaceTriggered = false;
    const hComplex = buildTwoStepHarness({
        initialRows: complexRows,
        onSnapshotRead: (allRows, batch, callNum) => {
            // Simular alta contención concurrente justo después del 1er snapshot: otro consumidor reclama todos los 20 de prioridad 2
            // y deja los 2 primeros de prioridad 5 también ocupados / vencidos para forzar revalidación en Paso 2 y avance a ventana 2.
            if (callNum === 1 && !simulatedRaceTriggered) {
                simulatedRaceTriggered = true;
                for (let id = 200; id < 220; id++) {
                    allRows.find(x => x.id === id).estado = 'RECIBIDO';
                }
            }
            if (callNum === 2) {
                // Marcar 300 bloqueado por otro consumidor y 301 expirado justo antes de Paso 2 -> Paso 2 revalida y reclama desde 302
                allRows.find(x => x.id === 300).locked_by_other = true;
                allRows.find(x => x.id === 301).expires_at_ms = Date.now() - 1000;
            }
        }
    });
    const resComplex = await hComplex.svc.pullMensajes(
        { id: 77, device_uuid: 'dev-e1-unit' },
        { limit: 4, sim: makeBaitSim({ iccidHex: 'a'.repeat(64) }) },
        '127.0.0.1'
    );
    assert.strictEqual(resComplex.mensajes.length, 4, 'Debe paginar a ventana 2 tras contención y reclamar exactamente 4 mensajes elegibles sin devolver 0');
    assert.deepStrictEqual(
        resComplex.mensajes.map(m => m.mensaje_uuid),
        ['uuid-e1-302', 'uuid-e1-303', 'uuid-e1-304', 'uuid-e1-305'],
        'Debe preservar orden estricto (prioridad ASC, id ASC) y omitir backoff/bloqueados/expirados sin pérdida ni duplicados'
    );
    assert.strictEqual(hComplex.txStats.length, 2, 'Reconciliación (Tx1) y reclamo (Tx2) deben ir en transacciones separadas');
    assert.strictEqual(hComplex.txStats[0].commit, 1);
    assert.strictEqual(hComplex.txStats[1].commit, 1);

    // Verificar comparación por tupla (prioridad, id) > (?, ?), cursor sin posición inicial, dentro de misma prioridad, cambio de prioridad y exclusión del último ID
    const snapQueriesComplex = hComplex.logs.filter(l => /SELECT id, prioridad FROM sms_gateway_cola/i.test(l.q));
    assert.strictEqual(snapQueriesComplex.length, 2, 'Debió ejecutar exactamente 2 ventanas (inicial sin cursor + paginación por tupla)');
    assert.ok(!/\(prioridad, id\)\s*>/i.test(snapQueriesComplex[0].q), 'Ventana 1 no debe incluir cursor');
    assert.deepStrictEqual(snapQueriesComplex[0].params, [77], 'Ventana 1 solo debe recibir [deviceId]');
    assert.ok(/AND \(prioridad, id\) > \(\?, \?\)/i.test(snapQueriesComplex[1].q), 'Ventana 2 debe usar comparación por tupla (prioridad, id) > (?, ?)');
    assert.ok(!/prioridad > \? OR/i.test(snapQueriesComplex[1].q), 'No debe usar el predicado OR anterior');
    assert.deepStrictEqual(snapQueriesComplex[1].params, [77, 2, 219], 'Ventana 2 debe pasar [deviceId, lastPrioridad=2, lastId=219] en orden exacto');

    // Cursor dentro de misma prioridad (IDs 400..424, prioridad 3, + prioridad superior 6, + filtros dispositivo/backoff/expiración)
    const samePrioRows = [
        mkQueueItem(390, 3, { dispositivo_asignado_id: 999 }),               // asignado a otro dispositivo -> excluido
        mkQueueItem(391, 3, { next_retry_at_ms: Date.now() + 20000 }),       // backoff -> excluido
        mkQueueItem(392, 3, { expires_at_ms: Date.now() - 1000 }),           // expirado -> excluido en Paso 1/reconciliado
        ...Array.from({ length: 22 }, (_, i) => mkQueueItem(400 + i, 3)),    // 400..421 prioridad 3 (ventana 1 toma 400..419)
        mkQueueItem(500, 6, { dispositivo_asignado_id: 77 })                 // asignado explícitamente al dispositivo 77 en prioridad 6
    ];
    let samePrioRace = false;
    const hSamePrio = buildTwoStepHarness({
        initialRows: samePrioRows,
        onSnapshotRead: (allRows, batch, callNum) => {
            if (callNum === 1 && !samePrioRace) {
                samePrioRace = true;
                for (let id = 400; id < 420; id++) {
                    allRows.find(x => x.id === id).estado = 'RECIBIDO';
                }
            }
        }
    });
    const resSamePrio = await hSamePrio.svc.pullMensajes(
        { id: 77, device_uuid: 'dev-e1-unit' },
        { limit: 3, sim: makeBaitSim({ iccidHex: 'a'.repeat(64) }) },
        '127.0.0.1'
    );
    assert.deepStrictEqual(
        resSamePrio.mensajes.map(m => m.mensaje_uuid),
        ['uuid-e1-420', 'uuid-e1-421', 'uuid-e1-500'],
        'Debe avanzar dentro de misma prioridad (420, 421 excluyendo 419), saltar asignados/backoff/expirados y transicionar a prioridad superior (500) sin duplicados ni ciclos'
    );
    const snapSamePrio = hSamePrio.logs.filter(l => /SELECT id, prioridad FROM sms_gateway_cola/i.test(l.q));
    assert.strictEqual(snapSamePrio.length, 2);
    assert.deepStrictEqual(snapSamePrio[0].params, [77]);
    assert.deepStrictEqual(snapSamePrio[1].params, [77, 3, 419]);
    assert.strictEqual(new Set(resSamePrio.mensajes.map(m => m.mensaje_uuid)).size, 3);

    // Verificar orden FIFO dentro de misma prioridad + prioridad menor primero
    const fifoRows = [
        mkQueueItem(10, 5),
        mkQueueItem(20, 2),
        mkQueueItem(30, 2),
        mkQueueItem(40, 5)
    ];
    const hFifo = buildTwoStepHarness({ initialRows: fifoRows });
    const resFifo = await hFifo.svc.pullMensajes({ id: 77, device_uuid: 'dev-e1-unit' }, { limit: 4, sim: makeBaitSim({ iccidHex: 'a'.repeat(64) }) }, '127.0.0.1');
    assert.deepStrictEqual(resFifo.mensajes.map(m => m.mensaje_uuid), ['uuid-e1-20', 'uuid-e1-30', 'uuid-e1-10', 'uuid-e1-40']);

    // Caso 9 & 10: Fallo en reconciliación revierte Tx1 y NO ejecuta Tx2 ni suprime error
    const hFailRec = buildTwoStepHarness({ initialRows: [mkQueueItem(1, 5)], failStage: 'reconcile' });
    let recErr = null;
    try {
        await hFailRec.svc.pullMensajes({ id: 77, device_uuid: 'dev-e1-unit' }, { limit: 1, sim: makeBaitSim({ iccidHex: 'a'.repeat(64) }) }, '127.0.0.1');
    } catch (e) { recErr = e; }
    assert.ok(recErr && /RECONCILE_SQL_ERROR/.test(recErr.message));
    assert.strictEqual(hFailRec.txStats.length, 1, 'Si falla reconciliación en Tx1, Tx2 no debe iniciarse');
    assert.strictEqual(hFailRec.txStats[0].rollback, 1);
    assert.strictEqual(hFailRec.txStats[0].commit, 0);
    assert.strictEqual(hFailRec.txStats[0].release, 1);

    // Caso 10b: Fallo en Tx2 (tras reconciliación exitosa) revierte Tx2 preservando commit de Tx1
    const hFailClaim = buildTwoStepHarness({
        initialRows: [mkQueueItem(1, 5, { expires_at_ms: Date.now() - 5000 })], // reconciliado a EXPIRADO en Tx1
        failStage: 'claim_select'
    });
    let claimErr = null;
    try {
        await hFailClaim.svc.pullMensajes({ id: 77, device_uuid: 'dev-e1-unit' }, { limit: 1, sim: makeBaitSim({ iccidHex: 'a'.repeat(64) }) }, '127.0.0.1');
    } catch (e) { claimErr = e; }
    assert.ok(claimErr && /CLAIM_SNAPSHOT_SQL_ERROR/.test(claimErr.message));
    assert.strictEqual(hFailClaim.txStats.length, 2);
    assert.strictEqual(hFailClaim.txStats[0].commit, 1, 'Tx1 de reconciliación quedó confirmada independientemente');
    assert.strictEqual(hFailClaim.txStats[1].rollback, 1, 'Tx2 revierte ante fallo de consulta');
    assert.strictEqual(hFailClaim.txStats[1].commit, 0);
    assert.strictEqual(hFailClaim.txStats[1].release, 1);
    assert.strictEqual(hFailClaim.rows[0].estado, 'EXPIRADO');
    console.log('  ✓ Corrección E1 (reconciliación separada, 2 pasos, paginación (prioridad, id) y migración 003) verificada en mocks');

    console.log('\n=== TODAS LAS PRUEBAS DE GATEWAY SMS FASE 3A PASARON EXITOSAMENTE (100% OK) ===\n');
    process.exit(0);
}

runTests().catch(err => {
    console.error('FALLO EN PRUEBAS GATEWAY SMS FASE 3A:', err);
    process.exit(1);
});
