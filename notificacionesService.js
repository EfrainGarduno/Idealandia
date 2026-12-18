/**
 * notificacionesService.js
 *
 * Motor de Notificaciones Multicanal de Idealandia (Fase 1 - Núcleo desacoplado).
 *
 * Capacidades:
 *  - Catálogo extensible de eventos en BD (`notificaciones_eventos`).
 *  - Configuración independiente Evento x Canal (`notificaciones_evento_canales`).
 *  - Destinatarios múltiples por canal y relación N:M Evento <-> Destinatario
 *    (`notificaciones_destinatarios` + `notificaciones_evento_destinatarios`).
 *  - Plantillas desacopladas del código con renderizado seguro (sin eval, escape HTML en correo,
 *    protección contra CRLF injection y mapeo posicional para Meta WhatsApp Templates).
 *  - Auditoría completa de cada intento en `notificaciones_historial`.
 */

const fs = require('fs');
const path = require('path');
const { isValidPhoneNumber, parsePhoneNumber } = require('libphonenumber-js');
const {
    sanitizeProviderDetail,
    createEmailProvider,
    createWhatsAppCloudProvider,
    createSmsProvider
} = require('./notificacionesProviders');

const VALID_CANALES = Object.freeze(['whatsapp', 'sms', 'email']);

function toUtcIsoStringLocal(val) {
    if (val === null || val === undefined || val === '') return null;
    if (val instanceof Date) {
        return Number.isNaN(val.getTime()) ? null : val.toISOString();
    }
    const raw = String(val).trim();
    if (!raw) return null;
    if (/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
        const parsed = new Date(`${raw.replace(' ', 'T')}Z`);
        return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
    }
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function sessionTsToUtcIsoLocal(val, dbTimezone = (process.env.DB_TIMEZONE || '-06:00')) {
    if (val === null || val === undefined || val === '') return null;
    if (val instanceof Date) {
        return Number.isNaN(val.getTime()) ? null : val.toISOString();
    }
    const raw = String(val).trim();
    if (!raw) return null;
    if (/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
        const tzRaw = String(dbTimezone || '-06:00').trim();
        let suffix = '-06:00';
        if (/^(Z|UTC|\+00:00|-00:00)$/i.test(tzRaw)) {
            suffix = 'Z';
        } else if (/^[+-]\d{2}:\d{2}$/.test(tzRaw)) {
            suffix = tzRaw;
        }
        const parsed = new Date(`${raw.replace(' ', 'T')}${suffix}`);
        return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
    }
    return toUtcIsoStringLocal(raw);
}

const INITIAL_EVENTOS_CATALOGO = Object.freeze([
    {
        codigo: 'usuario_registrado',
        nombre: 'Nuevo usuario registrado',
        descripcion: 'Se dispara cuando un usuario estándar concluye su registro en Idealandia.',
        variables_disponibles: ['usuario', 'nombre', 'email', 'telefono', 'fecha'],
        orden: 1
    },
    {
        codigo: 'contacto_recibido',
        nombre: 'Contacto recibido',
        descripcion: 'Se dispara cuando un visitante envía el formulario de contacto.',
        variables_disponibles: ['nombre', 'email', 'telefono', 'mensaje', 'fecha'],
        orden: 2
    },
    {
        codigo: 'asociado_solicitud_nueva',
        nombre: 'Nueva solicitud de Asociado',
        descripcion: 'Se dispara cuando se registra una nueva solicitud de Asociado.',
        variables_disponibles: ['solicitud_id', 'usuario', 'nombre', 'email', 'telefono', 'servicio', 'descripcion', 'fecha'],
        orden: 3
    },
    {
        codigo: 'asociado_autorizado',
        nombre: 'Asociado autorizado',
        descripcion: 'Se dispara cuando un administrador autoriza una solicitud de Asociado.',
        variables_disponibles: ['solicitud_id', 'nombre', 'email', 'revisor', 'fecha'],
        orden: 4
    },
    {
        codigo: 'asociado_rechazado',
        nombre: 'Asociado rechazado',
        descripcion: 'Se dispara cuando un administrador rechaza una solicitud de Asociado.',
        variables_disponibles: ['solicitud_id', 'nombre', 'email', 'observaciones', 'revisor', 'fecha'],
        orden: 5
    },
    {
        codigo: 'asociado_mas_informacion',
        nombre: 'Solicitud de más información de Asociado',
        descripcion: 'Se dispara cuando un administrador solicita más información a un candidato.',
        variables_disponibles: ['solicitud_id', 'nombre', 'email', 'observaciones', 'revisor', 'fecha'],
        orden: 6
    }
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function escapeHTML(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function stripControlChars(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/[\r\n\x00-\x1F\x7F]+/g, ' ').trim();
}

function resolveContextValue(context, rawPath) {
    if (!context || typeof context !== 'object') return '';
    const pathStr = String(rawPath || '').trim();
    if (!pathStr || FORBIDDEN_KEYS.has(pathStr)) return '';

    if (Object.prototype.hasOwnProperty.call(context, pathStr)) {
        const val = context[pathStr];
        return val === null || val === undefined ? '' : String(val);
    }

    const parts = pathStr.split('.');
    let current = context;
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part || FORBIDDEN_KEYS.has(part)) return '';
        if (!current || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, part)) {
            return '';
        }
        current = current[part];
    }
    return current === null || current === undefined ? '' : String(current);
}

/**
 * Renderizado seguro de plantillas con placeholders `{{variable}}`.
 * Nunca evalúa expresiones arbitrarias y bloquea propiedades de prototipo.
 */
function renderTemplate(templateStr, context = {}, { escapeHtmlValues = false, stripNewlines = false } = {}) {
    if (templateStr === null || templateStr === undefined) return '';
    const base = String(templateStr);
    const rendered = base.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_, key) => {
        const rawVal = resolveContextValue(context, key);
        return escapeHtmlValues ? escapeHTML(rawVal) : rawVal;
    });
    return stripNewlines ? stripControlChars(rendered) : rendered;
}

/**
 * Genera el contenido completo (subject, text, html) para correo electrónico
 * garantizando escape HTML de variables dinámicas y saneamiento de asunto.
 */
function renderEmailFromTemplate(plantilla, context = {}) {
    const subject = renderTemplate(
        (plantilla && plantilla.asunto) || 'Notificación de Idealandia',
        context,
        { escapeHtmlValues: false, stripNewlines: true }
    );

    const text = renderTemplate((plantilla && plantilla.cuerpo) || '', context, {
        escapeHtmlValues: false,
        stripNewlines: false
    });

    let html;
    if (plantilla && plantilla.cuerpo_html) {
        html = renderTemplate(plantilla.cuerpo_html, context, {
            escapeHtmlValues: true,
            stripNewlines: false
        });
    } else {
        const escapedBody = escapeHTML(text).replace(/\r?\n/g, '<br>');
        html = `
            <div style="font-family: Arial, sans-serif; max-width: 620px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff;">
                <h2 style="margin: 0 0 14px 0; color: #121B6F; font-size: 18px;">Idealandia — Notificación Administrativa</h2>
                <div style="color: #334155; font-size: 14px; line-height: 1.55;">${escapedBody}</div>
                <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 20px 0;">
                <p style="margin: 0; color: #94a3b8; font-size: 12px;">Mensaje automático generado por el Sistema de Notificaciones de Idealandia.</p>
            </div>
        `.trim();
    }

    return { subject, text, html };
}

/**
 * Extrae el arreglo ordenado de parámetros para plantillas de Meta Cloud API.
 */
function extractWhatsAppTemplateParams(plantilla, context = {}) {
    if (!plantilla || !plantilla.whatsapp_template_vars) return [];
    let keys = plantilla.whatsapp_template_vars;
    if (typeof keys === 'string') {
        try { keys = JSON.parse(keys); } catch (_) { keys = []; }
    }
    if (!Array.isArray(keys)) return [];
    return keys.map(key => resolveContextValue(context, key));
}

/**
 * Valida y normaliza un destino según su canal (`whatsapp`, `sms`, `email`).
 */
function normalizeRecipientDestination(canal, destino, defaultCountry = 'MX') {
    const cleanCanal = String(canal || '').trim().toLowerCase();
    if (!VALID_CANALES.includes(cleanCanal)) {
        throw new Error(`Canal inválido: ${canal}. Debe ser whatsapp, sms o email.`);
    }

    if (!destino || typeof destino !== 'string' || destino.trim().length === 0) {
        throw new Error('El destino (teléfono o correo) es obligatorio.');
    }

    const raw = destino.trim();
    if (cleanCanal === 'email') {
        const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
        const normalized = raw.toLowerCase();
        if (!emailRegex.test(normalized) || normalized.length > 191) {
            throw new Error('Formato de correo electrónico inválido.');
        }
        return normalized;
    }

    const country = String(defaultCountry || 'MX').toUpperCase();
    let valid = false;
    let e164 = null;
    try {
        if (raw.startsWith('+')) {
            valid = isValidPhoneNumber(raw);
            if (valid) e164 = parsePhoneNumber(raw).number;
        } else {
            valid = isValidPhoneNumber(raw, country);
            if (valid) e164 = parsePhoneNumber(raw, country).number;
        }
    } catch (_) {
        valid = false;
    }

    if (!valid || !e164) {
        throw new Error('El número telefónico no es válido (ejemplo: +525512345678 o 5512345678).');
    }
    return e164;
}

function buildSafeContextSummary(context) {
    if (!context || typeof context !== 'object') return null;
    const redactedKeys = new Set(['password', 'password_hash', 'token', 'jwt', 'secret', 'api_key']);
    const safe = {};
    for (const [k, v] of Object.entries(context)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        if (redactedKeys.has(k.toLowerCase())) {
            safe[k] = '[REDACTED]';
        } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            safe[k] = typeof v === 'string' && v.length > 300 ? v.slice(0, 300) + '...' : v;
        }
    }
    return safe;
}

/**
 * Carga las sentencias individuales del archivo SQL de migración 001.
 * No ejecuta la migración automáticamente si no se llama explícitamente.
 */
function getMigrationSqlStatements() {
    const sqlPath = path.join(__dirname, 'migrations', '001_notificaciones_multicanal.sql');
    const rawSql = fs.readFileSync(sqlPath, 'utf8');
    return rawSql
        .split(/;\s*\r?\n/)
        .map(s => s.replace(/^\s*--.*$/gm, '').trim())
        .filter(Boolean);
}

/**
 * Ejecuta DDL idempotente de las 6 tablas de notificaciones.
 */
async function ensureNotificacionesTables(connOrPool) {
    if (!connOrPool || typeof connOrPool.query !== 'function') {
        throw new Error('Se requiere una conexión o pool MySQL válido para ensureNotificacionesTables.');
    }
    const statements = getMigrationSqlStatements().filter(stmt => /^CREATE TABLE IF NOT EXISTS/i.test(stmt));
    for (const stmt of statements) {
        await connOrPool.query(stmt);
    }
    return statements.length;
}

/**
 * Ejecuta los seeds idempotentes del catálogo inicial, matriz, plantillas y permisos RBAC.
 */
async function seedNotificacionesCatalogo(connOrPool) {
    if (!connOrPool || typeof connOrPool.query !== 'function') {
        throw new Error('Se requiere una conexión o pool MySQL válido para seedNotificacionesCatalogo.');
    }
    const statements = getMigrationSqlStatements().filter(stmt => /^INSERT IGNORE INTO/i.test(stmt));
    for (const stmt of statements) {
        await connOrPool.query(stmt);
    }
    return statements.length;
}

function extractPlaceholders(templateStr) {
    if (!templateStr) return [];
    const found = [];
    const regex = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g;
    let m;
    while ((m = regex.exec(String(templateStr))) !== null) {
        if (!found.includes(m[1])) {
            found.push(m[1]);
        }
    }
    return found;
}

function parseJsonArray(val) {
    if (Array.isArray(val)) return val;
    if (typeof val === 'string' && val.trim()) {
        try {
            const parsed = JSON.parse(val);
            return Array.isArray(parsed) ? parsed : [];
        } catch (_) {
            return [];
        }
    }
    return [];
}

function createServiceError(statusCode, code, message) {
    const err = new Error(message);
    err.statusCode = statusCode;
    err.code = code;
    return err;
}

/**
 * Instancia el motor de notificaciones con inyección opcional de pool y proveedores.
 */
function createNotificacionesService({
    pool,
    emailProvider = null,
    whatsappProvider = null,
    smsProvider = null,
    mailTransporter = null,
    getMailTransporter = null,
    fetchImpl = globalThis.fetch,
    env = process.env
} = {}) {
    const providers = {
        email: emailProvider || createEmailProvider({ transporter: mailTransporter, getTransporter: getMailTransporter, env }),
        whatsapp: whatsappProvider || createWhatsAppCloudProvider({ fetchImpl, env }),
        sms: smsProvider || createSmsProvider({ env })
    };

    async function runWithConnection(workFn) {
        let conn = null;
        let hasDedicatedConn = false;
        let hasTx = false;
        try {
            if (pool && typeof pool.getConnection === 'function') {
                conn = await pool.getConnection();
                hasDedicatedConn = true;
                if (conn && typeof conn.beginTransaction === 'function') {
                    await conn.beginTransaction();
                    hasTx = true;
                }
            } else {
                conn = pool;
            }
            const res = await workFn(conn);
            if (hasTx) await conn.commit();
            return res;
        } catch (err) {
            if (hasTx && conn && typeof conn.rollback === 'function') {
                try { await conn.rollback(); } catch (_) {}
            }
            throw err;
        } finally {
            if (hasDedicatedConn && conn && typeof conn.release === 'function') {
                try { conn.release(); } catch (_) {}
            }
        }
    }

    function getEstadoProveedores() {
        return {
            email: providers.email.getStatus(),
            whatsapp: providers.whatsapp.getStatus(),
            sms: providers.sms.getStatus()
        };
    }

    async function registrarHistorial(entry) {
        const runner = entry.conn || pool;
        if (!runner || typeof runner.execute !== 'function') return null;
        try {
            const payloadJson = entry.payloadContexto ? JSON.stringify(buildSafeContextSummary(entry.payloadContexto)) : null;
            const [result] = await runner.execute(
                `INSERT INTO notificaciones_historial (
                    evento_id, evento_codigo, canal, destinatario_id, destinatario_nombre,
                    destinatario_destino, es_prueba, estado, proveedor, provider_message_id,
                    asunto_renderizado, mensaje_resumen, error_codigo, detalle_respuesta,
                    payload_contexto, usuario_disparador_id, duracion_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    entry.eventoId || null,
                    entry.eventoCodigo,
                    entry.canal,
                    entry.destinatarioId || null,
                    entry.destinatarioNombre || null,
                    entry.destinatarioDestino,
                    entry.esPrueba ? 1 : 0,
                    entry.estado,
                    entry.proveedor || null,
                    entry.providerMessageId || null,
                    entry.asuntoRenderizado ? String(entry.asuntoRenderizado).slice(0, 200) : null,
                    entry.mensajeResumen ? String(entry.mensajeResumen).slice(0, 500) : null,
                    entry.errorCode || null,
                    sanitizeProviderDetail(entry.detalleRespuesta, env),
                    payloadJson,
                    entry.usuarioDisparadorId || null,
                    Number.isFinite(entry.duracionMs) ? entry.duracionMs : null
                ]
            );
            return result && result.insertId ? result.insertId : null;
        } catch (err) {
            if (entry.throwOnError) {
                throw err;
            }
            console.error('[Notificaciones] Error registrando historial:', err.message);
            return null;
        }
    }

    /**
     * Resuelve destinatarios activos para un (evento_id, canal), respetando
     * tanto `recibe_todos_eventos = 1` como suscripciones explícitas en `notificaciones_evento_destinatarios`.
     */
    async function resolverDestinatariosPorEventoYCanal(eventoId, canal) {
        const [rows] = await pool.execute(
            `SELECT DISTINCT d.id, d.canal, d.nombre_etiqueta, d.destino, d.recibe_todos_eventos
             FROM notificaciones_destinatarios d
             LEFT JOIN notificaciones_evento_destinatarios ed
               ON ed.destinatario_id = d.id AND ed.evento_id = ?
             WHERE d.canal = ?
               AND d.activo = 1
               AND (
                   (d.recibe_todos_eventos = 1 AND (ed.id IS NULL OR ed.activo = 1))
                   OR
                   (d.recibe_todos_eventos = 0 AND ed.id IS NOT NULL AND ed.activo = 1)
               )
             ORDER BY d.id ASC`,
            [eventoId, canal]
        );
        return rows;
    }

    async function enviarPorCanal({ canal, destino, destinatarioId = null, destinatarioNombre = null, plantilla, context, eventoId = null, eventoCodigo = 'manual', esPrueba = false, usuarioDisparadorId = null, idempotencyKey = null }) {
        let sendResult;
        let asuntoRenderizado = null;
        let mensajeTexto = '';

        if (canal === 'sms') {
            mensajeTexto = renderTemplate((plantilla && plantilla.cuerpo) || '', context, {
                escapeHtmlValues: false,
                stripNewlines: true
            });
            const smsStatus = providers && providers.sms && typeof providers.sms.getStatus === 'function'
                ? providers.sms.getStatus()
                : null;
            const useAtomicGateway = Boolean(
                smsStatus && smsStatus.enabled && smsStatus.configured && smsStatus.providerKey === 'android_gateway'
            );

            if (useAtomicGateway) {
                return runWithConnection(async (conn) => {
                    const preHistorialId = await registrarHistorial({
                        conn,
                        throwOnError: true,
                        eventoId,
                        eventoCodigo,
                        canal,
                        destinatarioId,
                        destinatarioNombre,
                        destinatarioDestino: destino,
                        esPrueba,
                        estado: 'PENDIENTE',
                        proveedor: smsStatus.provider,
                        providerMessageId: null,
                        asuntoRenderizado: null,
                        mensajeResumen: mensajeTexto,
                        errorCode: null,
                        detalleRespuesta: 'Encolando solicitud en Gateway SMS Android (PENDIENTE).',
                        payloadContexto: context,
                        usuarioDisparadorId,
                        duracionMs: null
                    });

                    const res = await providers.sms.send({
                        to: destino,
                        body: mensajeTexto,
                        metadata: {
                            eventoCodigo,
                            esPrueba,
                            historialId: preHistorialId,
                            idempotencyKey: idempotencyKey || null,
                            conn
                        }
                    });

                    let finalEstado = res.pending
                        ? 'PENDIENTE'
                        : (res.ok ? 'ENVIADO' : (res.omitted ? 'OMITIDO' : 'ERROR'));
                    let finalErrorCode = res.errorCode || null;
                    if (res.deduplicated) {
                        finalEstado = 'OMITIDO';
                        finalErrorCode = 'SMS_IDEMPOTENCY_DEDUPLICATED';
                    }

                    if (preHistorialId) {
                        await conn.execute(
                            `UPDATE notificaciones_historial
                             SET estado = ?,
                                 provider_message_id = ?,
                                 error_codigo = ?,
                                 detalle_respuesta = ?,
                                 duracion_ms = ?
                             WHERE id = ?`,
                            [
                                finalEstado,
                                res.messageId || null,
                                finalErrorCode,
                                sanitizeProviderDetail(res.detail, env),
                                Number.isFinite(res.duracionMs) ? res.duracionMs : null,
                                preHistorialId
                            ]
                        );
                    }

                    return {
                        canal,
                        destinatarioId,
                        destinatarioNombre,
                        destino,
                        estado: finalEstado,
                        ok: Boolean(res.ok),
                        pending: res.deduplicated ? false : Boolean(res.pending),
                        omitted: res.deduplicated ? true : Boolean(res.omitted),
                        deduplicated: Boolean(res.deduplicated),
                        proveedor: res.provider,
                        messageId: res.messageId || null,
                        errorCode: finalErrorCode,
                        detail: res.detail || null,
                        historialId: preHistorialId
                    };
                });
            }

            sendResult = await providers.sms.send({
                to: destino,
                body: mensajeTexto,
                metadata: { eventoCodigo, esPrueba, idempotencyKey: idempotencyKey || null }
            });
        } else if (canal === 'email') {
            const rendered = renderEmailFromTemplate(plantilla, context);
            asuntoRenderizado = rendered.subject;
            mensajeTexto = rendered.text;
            sendResult = await providers.email.send({
                to: destino,
                subject: rendered.subject,
                text: rendered.text,
                html: rendered.html
            });
        } else if (canal === 'whatsapp') {
            mensajeTexto = renderTemplate((plantilla && plantilla.cuerpo) || '', context, { escapeHtmlValues: false });
            const templateParams = extractWhatsAppTemplateParams(plantilla, context);
            sendResult = await providers.whatsapp.send({
                to: destino,
                body: mensajeTexto,
                templateName: plantilla && plantilla.whatsapp_template_name ? plantilla.whatsapp_template_name : null,
                templateLang: (plantilla && plantilla.whatsapp_template_lang) || 'es_MX',
                templateParams
            });
        } else {
            throw new Error(`Canal no soportado: ${canal}`);
        }

        const estado = sendResult.pending
            ? 'PENDIENTE'
            : (sendResult.ok ? 'ENVIADO' : (sendResult.omitted ? 'OMITIDO' : 'ERROR'));
        const historialId = await registrarHistorial({
            eventoId,
            eventoCodigo,
            canal,
            destinatarioId,
            destinatarioNombre,
            destinatarioDestino: destino,
            esPrueba,
            estado,
            proveedor: sendResult.provider,
            providerMessageId: sendResult.messageId,
            asuntoRenderizado,
            mensajeResumen: mensajeTexto,
            errorCode: sendResult.errorCode,
            detalleRespuesta: sendResult.detail,
            payloadContexto: context,
            usuarioDisparadorId,
            duracionMs: sendResult.duracionMs
        });

        if (sendResult.pending && historialId && typeof sendResult.onHistorialRecorded === 'function') {
            try {
                await sendResult.onHistorialRecorded(historialId);
            } catch (linkErr) {
                console.error('[Notificaciones] Error vinculando historial con cola Gateway:', linkErr.message);
            }
        }

        return {
            canal,
            destinatarioId,
            destinatarioNombre,
            destino,
            estado,
            ok: Boolean(sendResult.ok),
            pending: Boolean(sendResult.pending),
            omitted: Boolean(sendResult.omitted),
            proveedor: sendResult.provider,
            messageId: sendResult.messageId || null,
            errorCode: sendResult.errorCode || null,
            detail: sendResult.detail || null,
            historialId
        };
    }

    /**
     * Emite un evento de negocio al motor multicanal.
     * Nunca arroja excepción al flujo origen si falla red o proveedor.
     */
    async function emitirEvento(codigoEvento, payloadContext = {}, meta = {}) {
        const contextWithDefaults = {
            fecha: payloadContext && payloadContext.fecha ? payloadContext.fecha : new Date().toLocaleString('es-MX'),
            ...payloadContext
        };

        try {
            const [eventos] = await pool.execute(
                'SELECT id, codigo, nombre, activo FROM notificaciones_eventos WHERE codigo = ? LIMIT 1',
                [codigoEvento]
            );

            if (!eventos || eventos.length === 0) {
                return { emitted: false, reason: 'EVENT_NOT_FOUND', eventoCodigo: codigoEvento, results: [] };
            }

            const evento = eventos[0];
            if (!evento.activo) {
                return { emitted: false, reason: 'EVENT_INACTIVE', eventoCodigo: codigoEvento, results: [] };
            }

            const [canalesRows] = await pool.execute(
                'SELECT canal FROM notificaciones_evento_canales WHERE evento_id = ? AND activo = 1',
                [evento.id]
            );
            const canalesActivos = (canalesRows || []).map(r => r.canal).filter(c => VALID_CANALES.includes(c));

            if (canalesActivos.length === 0) {
                return { emitted: true, reason: 'NO_ACTIVE_CHANNELS', eventoCodigo: codigoEvento, results: [] };
            }

            const [plantillaRows] = await pool.execute(
                'SELECT canal, asunto, cuerpo, cuerpo_html, whatsapp_template_name, whatsapp_template_lang, whatsapp_template_vars, activo FROM notificaciones_plantillas WHERE evento_id = ?',
                [evento.id]
            );
            const plantillasPorCanal = new Map();
            for (const p of plantillaRows || []) {
                plantillasPorCanal.set(p.canal, p);
            }

            const deliveryPromises = [];

            for (const canal of canalesActivos) {
                const plantilla = plantillasPorCanal.get(canal);
                if (!plantilla || !plantilla.activo) {
                    deliveryPromises.push(
                        registrarHistorial({
                            eventoId: evento.id,
                            eventoCodigo: evento.codigo,
                            canal,
                            destinatarioDestino: 'SIN_PLANTILLA',
                            esPrueba: false,
                            estado: 'OMITIDO',
                            errorCode: 'TEMPLATE_INACTIVE_OR_MISSING',
                            detalleRespuesta: `No existe plantilla activa para ${evento.codigo} en canal ${canal}.`,
                            payloadContexto: contextWithDefaults,
                            usuarioDisparadorId: meta.usuarioId || null
                        }).then(historialId => ({
                            canal,
                            estado: 'OMITIDO',
                            ok: false,
                            omitted: true,
                            errorCode: 'TEMPLATE_INACTIVE_OR_MISSING',
                            historialId
                        }))
                    );
                    continue;
                }

                const destinatarios = await resolverDestinatariosPorEventoYCanal(evento.id, canal);
                if (!destinatarios || destinatarios.length === 0) {
                    deliveryPromises.push(
                        registrarHistorial({
                            eventoId: evento.id,
                            eventoCodigo: evento.codigo,
                            canal,
                            destinatarioDestino: 'SIN_DESTINATARIOS',
                            esPrueba: false,
                            estado: 'OMITIDO',
                            errorCode: 'NO_RECIPIENTS_ASSIGNED',
                            detalleRespuesta: `Canal ${canal} activo sin destinatarios activos vinculados a ${evento.codigo}.`,
                            payloadContexto: contextWithDefaults,
                            usuarioDisparadorId: meta.usuarioId || null
                        }).then(historialId => ({
                            canal,
                            estado: 'OMITIDO',
                            ok: false,
                            omitted: true,
                            errorCode: 'NO_RECIPIENTS_ASSIGNED',
                            historialId
                        }))
                    );
                    continue;
                }

                for (const dest of destinatarios) {
                    let itemIdempotencyKey = null;
                    if (meta.idempotencyPrefix) {
                        itemIdempotencyKey = `${meta.idempotencyPrefix}:${canal}:${dest.id || dest.destino}`;
                    } else if (meta.idempotencyKey) {
                        itemIdempotencyKey = destinatarios.length > 1
                            ? `${meta.idempotencyKey}:${dest.id || dest.destino}`
                            : String(meta.idempotencyKey);
                    }
                    deliveryPromises.push(
                        enviarPorCanal({
                            canal,
                            destino: dest.destino,
                            destinatarioId: dest.id,
                            destinatarioNombre: dest.nombre_etiqueta,
                            plantilla,
                            context: contextWithDefaults,
                            eventoId: evento.id,
                            eventoCodigo: evento.codigo,
                            esPrueba: false,
                            usuarioDisparadorId: meta.usuarioId || null,
                            idempotencyKey: itemIdempotencyKey
                        })
                    );
                }
            }

            const settled = await Promise.allSettled(deliveryPromises);
            const results = settled.map(item => (
                item.status === 'fulfilled'
                    ? item.value
                    : { ok: false, estado: 'ERROR', errorCode: 'UNHANDLED_DISPATCH_ERROR', detail: item.reason ? String(item.reason) : 'Error inesperado' }
            ));

            return {
                emitted: true,
                eventoId: evento.id,
                eventoCodigo: evento.codigo,
                results
            };
        } catch (err) {
            console.error(`[Notificaciones] Error crítico emitiendo '${codigoEvento}':`, err.message);
            return {
                emitted: false,
                reason: 'ENGINE_EXCEPTION',
                error: sanitizeProviderDetail(err.message, env),
                eventoCodigo: codigoEvento,
                results: []
            };
        }
    }

    /**
     * Envía una notificación de prueba controlada por canal y registra `es_prueba = 1` en auditoría.
     */
    async function enviarPrueba({ canal, destinatarioId = null, destino = null, nombreEtiqueta = 'Prueba manual', eventoCodigo = null, payloadDemo = {}, usuarioId = null, idempotencyKey = null }) {
        const cleanCanal = String(canal || '').trim().toLowerCase();
        if (!VALID_CANALES.includes(cleanCanal)) {
            throw new Error(`Canal inválido: ${canal}`);
        }

        let targetDestino = null;
        let targetId = destinatarioId || null;
        let targetNombre = nombreEtiqueta;

        if (destinatarioId) {
            const [destRows] = await pool.execute(
                'SELECT id, canal, nombre_etiqueta, destino FROM notificaciones_destinatarios WHERE id = ? LIMIT 1',
                [destinatarioId]
            );
            if (!destRows || destRows.length === 0) {
                throw new Error('Destinatario no encontrado.');
            }
            if (destRows[0].canal !== cleanCanal) {
                throw new Error(`El destinatario seleccionado pertenece al canal '${destRows[0].canal}', no a '${cleanCanal}'.`);
            }
            targetDestino = destRows[0].destino;
            targetNombre = destRows[0].nombre_etiqueta;
        } else {
            targetDestino = normalizeRecipientDestination(cleanCanal, destino);
        }

        const context = {
            usuario: 'usuario_prueba',
            nombre: 'Prueba de Sistema Idealandia',
            email: 'prueba@idealandia.com.mx',
            telefono: '+525500000000',
            solicitud_id: '0',
            servicio: 'Servicio de Prueba',
            descripcion: 'Mensaje generado desde Pruebas de Notificaciones.',
            observaciones: 'Verificación de conectividad del canal.',
            revisor: 'Administrador',
            mensaje: 'Prueba de conectividad de canal desde Administración.',
            fecha: new Date().toLocaleString('es-MX'),
            ...payloadDemo
        };

        let eventoId = null;
        let resolvedEventoCodigo = eventoCodigo || 'prueba_manual';
        let plantilla = {
            asunto: `[PRUEBA] Notificación Idealandia (${cleanCanal.toUpperCase()})`,
            cuerpo: `Mensaje de prueba del Sistema de Notificaciones Multicanal de Idealandia.\nCanal: ${cleanCanal}\nDestinatario: ${targetNombre}\nFecha: {{fecha}}`,
            whatsapp_template_name: null,
            whatsapp_template_lang: 'es_MX',
            whatsapp_template_vars: []
        };

        if (eventoCodigo) {
            const [evRows] = await pool.execute(
                'SELECT id, codigo FROM notificaciones_eventos WHERE codigo = ? LIMIT 1',
                [eventoCodigo]
            );
            if (evRows && evRows.length > 0) {
                eventoId = evRows[0].id;
                resolvedEventoCodigo = evRows[0].codigo;
                const [tplRows] = await pool.execute(
                    'SELECT asunto, cuerpo, cuerpo_html, whatsapp_template_name, whatsapp_template_lang, whatsapp_template_vars FROM notificaciones_plantillas WHERE evento_id = ? AND canal = ? LIMIT 1',
                    [eventoId, cleanCanal]
                );
                if (tplRows && tplRows.length > 0) {
                    plantilla = {
                        ...tplRows[0],
                        asunto: tplRows[0].asunto ? `[PRUEBA] ${tplRows[0].asunto}` : plantilla.asunto
                    };
                }
            }
        }

        return enviarPorCanal({
            canal: cleanCanal,
            destino: targetDestino,
            destinatarioId: targetId,
            destinatarioNombre: targetNombre,
            plantilla,
            context,
            eventoId,
            eventoCodigo: resolvedEventoCodigo,
            esPrueba: true,
            usuarioDisparadorId: usuarioId,
            idempotencyKey: idempotencyKey || null
        });
    }

    /**
     * Lista catálogo de eventos con matriz de canales y conteo efectivo de destinatarios activos.
     */
    async function listarEventosMatriz() {
        const [eventos] = await pool.execute(
            `SELECT id, codigo, nombre, descripcion, variables_disponibles, activo, es_sistema, orden, updated_at
             FROM notificaciones_eventos
             ORDER BY orden ASC, id ASC`
        );
        const [canalesRows] = await pool.execute(
            'SELECT evento_id, canal, activo, updated_at FROM notificaciones_evento_canales'
        );
        const [destRows] = await pool.execute(
            'SELECT id, canal, recibe_todos_eventos, activo FROM notificaciones_destinatarios WHERE activo = 1'
        );
        const [linksRows] = await pool.execute(
            'SELECT evento_id, destinatario_id, activo FROM notificaciones_evento_destinatarios'
        );

        const linkMap = new Map();
        for (const link of linksRows || []) {
            linkMap.set(`${link.evento_id}:${link.destinatario_id}`, Number(link.activo) === 1 ? 1 : 0);
        }

        const canalesByEvento = new Map();
        for (const row of canalesRows || []) {
            if (!canalesByEvento.has(row.evento_id)) {
                canalesByEvento.set(row.evento_id, { whatsapp: 0, sms: 0, email: 0 });
            }
            canalesByEvento.get(row.evento_id)[row.canal] = Number(row.activo) === 1 ? 1 : 0;
        }

        return (eventos || []).map(ev => {
            const canales = canalesByEvento.get(ev.id) || { whatsapp: 0, sms: 0, email: 0 };
            const destinatariosPorCanal = { whatsapp: 0, sms: 0, email: 0 };

            for (const dest of destRows || []) {
                const key = `${ev.id}:${dest.id}`;
                const hasExplicit = linkMap.has(key);
                const explicitActive = hasExplicit ? linkMap.get(key) === 1 : null;
                const applies = Number(dest.recibe_todos_eventos) === 1
                    ? (!hasExplicit || explicitActive)
                    : (hasExplicit && explicitActive);
                if (applies && Object.prototype.hasOwnProperty.call(destinatariosPorCanal, dest.canal)) {
                    destinatariosPorCanal[dest.canal] += 1;
                }
            }

            return {
                id: ev.id,
                codigo: ev.codigo,
                nombre: ev.nombre,
                descripcion: ev.descripcion,
                variables_disponibles: parseJsonArray(ev.variables_disponibles),
                activo: Number(ev.activo) === 1 ? 1 : 0,
                es_sistema: Number(ev.es_sistema) === 1 ? 1 : 0,
                orden: ev.orden,
                canales,
                destinatarios_activos: destinatariosPorCanal,
                updated_at: ev.updated_at
            };
        });
    }

    async function actualizarEstadoEvento(eventoId, activo) {
        const id = parseInt(eventoId, 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_EVENT_ID', 'ID de evento inválido.');
        }
        const [rows] = await pool.execute('SELECT id, codigo, nombre FROM notificaciones_eventos WHERE id = ? LIMIT 1', [id]);
        if (!rows || rows.length === 0) {
            throw createServiceError(404, 'EVENT_NOT_FOUND', 'Evento no encontrado.');
        }
        const cleanActivo = activo ? 1 : 0;
        await pool.execute('UPDATE notificaciones_eventos SET activo = ? WHERE id = ?', [cleanActivo, id]);
        return { id, codigo: rows[0].codigo, activo: cleanActivo };
    }

    async function actualizarCanalEvento(eventoId, canal, activo, usuarioId = null) {
        const id = parseInt(eventoId, 10);
        const cleanCanal = String(canal || '').trim().toLowerCase();
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_EVENT_ID', 'ID de evento inválido.');
        }
        if (!VALID_CANALES.includes(cleanCanal)) {
            throw createServiceError(400, 'INVALID_CHANNEL', 'Canal inválido. Usa whatsapp, sms o email.');
        }
        const [evRows] = await pool.execute('SELECT id, codigo FROM notificaciones_eventos WHERE id = ? LIMIT 1', [id]);
        if (!evRows || evRows.length === 0) {
            throw createServiceError(404, 'EVENT_NOT_FOUND', 'Evento no encontrado.');
        }
        const cleanActivo = activo ? 1 : 0;
        await pool.execute(
            `INSERT INTO notificaciones_evento_canales (evento_id, canal, activo, updated_by)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE activo = VALUES(activo), updated_by = VALUES(updated_by)`,
            [id, cleanCanal, cleanActivo, usuarioId || null]
        );
        return { evento_id: id, evento_codigo: evRows[0].codigo, canal: cleanCanal, activo: cleanActivo };
    }

    async function syncEventoDestinatarios(conn, destinatarioId, recibeTodos, eventoIds) {
        if (!Array.isArray(eventoIds)) return;
        const cleanIds = Array.from(new Set(eventoIds.map(x => parseInt(x, 10)).filter(x => Number.isFinite(x) && x > 0)));
        if (cleanIds.length > 0) {
            const placeholders = cleanIds.map(() => '?').join(',');
            const [validEvents] = await conn.execute(
                `SELECT id FROM notificaciones_eventos WHERE id IN (${placeholders})`,
                cleanIds
            );
            if (!validEvents || validEvents.length !== cleanIds.length) {
                throw createServiceError(400, 'INVALID_EVENT_IDS', 'Uno o más IDs de eventos seleccionados no existen.');
            }
        }

        await conn.execute('DELETE FROM notificaciones_evento_destinatarios WHERE destinatario_id = ?', [destinatarioId]);

        if (!recibeTodos) {
            for (const evId of cleanIds) {
                await conn.execute(
                    'INSERT INTO notificaciones_evento_destinatarios (evento_id, destinatario_id, activo) VALUES (?, ?, 1)',
                    [evId, destinatarioId]
                );
            }
        }
    }

    async function listarDestinatarios({ canal = null, activo = null } = {}) {
        let sql = `SELECT id, canal, nombre_etiqueta, destino, recibe_todos_eventos, activo, notas, created_at, updated_at
                   FROM notificaciones_destinatarios WHERE 1=1`;
        const params = [];
        if (canal && VALID_CANALES.includes(String(canal).toLowerCase())) {
            sql += ' AND canal = ?';
            params.push(String(canal).toLowerCase());
        }
        if (activo !== null && activo !== undefined && activo !== '' && activo !== 'todos') {
            sql += ' AND activo = ?';
            params.push(activo === '1' || activo === 1 || activo === true || activo === 'true' ? 1 : 0);
        }
        sql += ' ORDER BY canal ASC, nombre_etiqueta ASC, id ASC';

        const [rows] = await pool.execute(sql, params);
        const [links] = await pool.execute(
            `SELECT ed.destinatario_id, ed.evento_id, e.codigo AS evento_codigo, e.nombre AS evento_nombre, ed.activo
             FROM notificaciones_evento_destinatarios ed
             JOIN notificaciones_eventos e ON e.id = ed.evento_id
             WHERE ed.activo = 1
             ORDER BY e.orden ASC`
        );

        const byDest = new Map();
        for (const l of links || []) {
            if (!byDest.has(l.destinatario_id)) byDest.set(l.destinatario_id, []);
            byDest.get(l.destinatario_id).push({
                evento_id: l.evento_id,
                evento_codigo: l.evento_codigo,
                evento_nombre: l.evento_nombre
            });
        }

        return (rows || []).map(r => {
            const evs = byDest.get(r.id) || [];
            return {
                id: r.id,
                canal: r.canal,
                nombre_etiqueta: r.nombre_etiqueta,
                destino: r.destino,
                recibe_todos_eventos: Number(r.recibe_todos_eventos) === 1 ? 1 : 0,
                activo: Number(r.activo) === 1 ? 1 : 0,
                notas: r.notas || '',
                evento_ids: evs.map(x => x.evento_id),
                eventos: evs,
                created_at: r.created_at,
                updated_at: r.updated_at
            };
        });
    }

    async function crearDestinatario({ canal, nombre_etiqueta, destino, recibe_todos_eventos = 0, activo = 1, notas = null, evento_ids = [] }, usuarioId = null) {
        const cleanCanal = String(canal || '').trim().toLowerCase();
        if (!VALID_CANALES.includes(cleanCanal)) {
            throw createServiceError(400, 'INVALID_CHANNEL', 'Canal inválido. Usa whatsapp, sms o email.');
        }
        const cleanNombre = typeof nombre_etiqueta === 'string' ? nombre_etiqueta.trim() : '';
        if (!cleanNombre || cleanNombre.length > 120) {
            throw createServiceError(400, 'INVALID_RECIPIENT_NAME', 'El nombre o etiqueta es obligatorio (máximo 120 caracteres).');
        }

        let normalizedDestino;
        try {
            normalizedDestino = normalizeRecipientDestination(cleanCanal, destino);
        } catch (valErr) {
            throw createServiceError(400, 'INVALID_DESTINATION', valErr.message);
        }

        const cleanRecibeTodos = recibe_todos_eventos ? 1 : 0;
        const cleanActivo = (activo === undefined || activo === null) ? 1 : (activo ? 1 : 0);
        const cleanNotas = (typeof notas === 'string' && notas.trim()) ? notas.trim().slice(0, 255) : null;

        try {
            return await runWithConnection(async (conn) => {
                const [ins] = await conn.execute(
                    `INSERT INTO notificaciones_destinatarios
                     (canal, nombre_etiqueta, destino, recibe_todos_eventos, activo, notas, created_by, updated_by)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [cleanCanal, cleanNombre, normalizedDestino, cleanRecibeTodos, cleanActivo, cleanNotas, usuarioId || null, usuarioId || null]
                );
                const newId = ins.insertId;
                await syncEventoDestinatarios(conn, newId, cleanRecibeTodos === 1, evento_ids);
                return {
                    id: newId,
                    canal: cleanCanal,
                    nombre_etiqueta: cleanNombre,
                    destino: normalizedDestino,
                    recibe_todos_eventos: cleanRecibeTodos,
                    activo: cleanActivo,
                    notas: cleanNotas || ''
                };
            });
        } catch (err) {
            if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
                throw createServiceError(409, 'DUPLICATE_RECIPIENT', 'Ya existe un destinatario registrado con ese destino en el canal seleccionado.');
            }
            throw err;
        }
    }

    async function actualizarDestinatario(id, payload, usuarioId = null) {
        const destId = parseInt(id, 10);
        if (!Number.isFinite(destId) || destId <= 0) {
            throw createServiceError(400, 'INVALID_RECIPIENT_ID', 'ID de destinatario inválido.');
        }

        const [existing] = await pool.execute(
            'SELECT id, canal, nombre_etiqueta, destino, recibe_todos_eventos, activo, notas FROM notificaciones_destinatarios WHERE id = ? LIMIT 1',
            [destId]
        );
        if (!existing || existing.length === 0) {
            throw createServiceError(404, 'RECIPIENT_NOT_FOUND', 'Destinatario no encontrado.');
        }

        const curr = existing[0];
        const nextCanal = payload.canal !== undefined ? String(payload.canal).trim().toLowerCase() : curr.canal;
        if (!VALID_CANALES.includes(nextCanal)) {
            throw createServiceError(400, 'INVALID_CHANNEL', 'Canal inválido.');
        }

        const nextNombre = payload.nombre_etiqueta !== undefined ? String(payload.nombre_etiqueta || '').trim() : curr.nombre_etiqueta;
        if (!nextNombre || nextNombre.length > 120) {
            throw createServiceError(400, 'INVALID_RECIPIENT_NAME', 'El nombre o etiqueta es obligatorio (máximo 120 caracteres).');
        }

        let nextDestino = curr.destino;
        if (payload.destino !== undefined) {
            try {
                nextDestino = normalizeRecipientDestination(nextCanal, payload.destino);
            } catch (valErr) {
                throw createServiceError(400, 'INVALID_DESTINATION', valErr.message);
            }
        } else {
            try {
                nextDestino = normalizeRecipientDestination(nextCanal, curr.destino);
            } catch (valErr) {
                throw createServiceError(400, 'INVALID_DESTINATION', valErr.message);
            }
        }

        const nextRecibeTodos = payload.recibe_todos_eventos !== undefined ? (payload.recibe_todos_eventos ? 1 : 0) : Number(curr.recibe_todos_eventos);
        const nextActivo = payload.activo !== undefined ? (payload.activo ? 1 : 0) : Number(curr.activo);
        const nextNotas = payload.notas !== undefined
            ? ((typeof payload.notas === 'string' && payload.notas.trim()) ? payload.notas.trim().slice(0, 255) : null)
            : curr.notas;

        try {
            return await runWithConnection(async (conn) => {
                await conn.execute(
                    `UPDATE notificaciones_destinatarios
                     SET canal = ?, nombre_etiqueta = ?, destino = ?, recibe_todos_eventos = ?, activo = ?, notas = ?, updated_by = ?
                     WHERE id = ?`,
                    [nextCanal, nextNombre, nextDestino, nextRecibeTodos, nextActivo, nextNotas, usuarioId || null, destId]
                );
                if (Array.isArray(payload.evento_ids) || nextRecibeTodos === 1) {
                    await syncEventoDestinatarios(conn, destId, nextRecibeTodos === 1, payload.evento_ids || []);
                }
                return {
                    id: destId,
                    canal: nextCanal,
                    nombre_etiqueta: nextNombre,
                    destino: nextDestino,
                    recibe_todos_eventos: nextRecibeTodos,
                    activo: nextActivo,
                    notas: nextNotas || ''
                };
            });
        } catch (err) {
            if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
                throw createServiceError(409, 'DUPLICATE_RECIPIENT', 'Ya existe un destinatario con ese destino en el canal seleccionado.');
            }
            throw err;
        }
    }

    async function actualizarEstadoDestinatario(id, activo, usuarioId = null) {
        const destId = parseInt(id, 10);
        if (!Number.isFinite(destId) || destId <= 0) {
            throw createServiceError(400, 'INVALID_RECIPIENT_ID', 'ID de destinatario inválido.');
        }
        const [rows] = await pool.execute('SELECT id FROM notificaciones_destinatarios WHERE id = ? LIMIT 1', [destId]);
        if (!rows || rows.length === 0) {
            throw createServiceError(404, 'RECIPIENT_NOT_FOUND', 'Destinatario no encontrado.');
        }
        const cleanActivo = activo ? 1 : 0;
        await pool.execute('UPDATE notificaciones_destinatarios SET activo = ?, updated_by = ? WHERE id = ?', [cleanActivo, usuarioId || null, destId]);
        return { id: destId, activo: cleanActivo };
    }

    async function guardarEventosDestinatario(id, { recibe_todos_eventos = false, evento_ids = [] } = {}, usuarioId = null) {
        const destId = parseInt(id, 10);
        if (!Number.isFinite(destId) || destId <= 0) {
            throw createServiceError(400, 'INVALID_RECIPIENT_ID', 'ID de destinatario inválido.');
        }
        const [rows] = await pool.execute('SELECT id FROM notificaciones_destinatarios WHERE id = ? LIMIT 1', [destId]);
        if (!rows || rows.length === 0) {
            throw createServiceError(404, 'RECIPIENT_NOT_FOUND', 'Destinatario no encontrado.');
        }
        const cleanTodos = recibe_todos_eventos ? 1 : 0;
        await runWithConnection(async (conn) => {
            await conn.execute(
                'UPDATE notificaciones_destinatarios SET recibe_todos_eventos = ?, updated_by = ? WHERE id = ?',
                [cleanTodos, usuarioId || null, destId]
            );
            await syncEventoDestinatarios(conn, destId, cleanTodos === 1, Array.isArray(evento_ids) ? evento_ids : []);
        });
        return { id: destId, recibe_todos_eventos: cleanTodos, evento_ids: cleanTodos ? [] : evento_ids };
    }

    async function eliminarDestinatario(id) {
        const destId = parseInt(id, 10);
        if (!Number.isFinite(destId) || destId <= 0) {
            throw createServiceError(400, 'INVALID_RECIPIENT_ID', 'ID de destinatario inválido.');
        }
        const [rows] = await pool.execute('SELECT id FROM notificaciones_destinatarios WHERE id = ? LIMIT 1', [destId]);
        if (!rows || rows.length === 0) {
            throw createServiceError(404, 'RECIPIENT_NOT_FOUND', 'Destinatario no encontrado.');
        }
        await pool.execute('DELETE FROM notificaciones_destinatarios WHERE id = ?', [destId]);
        return { id: destId, deleted: true };
    }

    async function listarPlantillas({ eventoId = null, canal = null } = {}) {
        let sql = `SELECT p.id, p.evento_id, e.codigo AS evento_codigo, e.nombre AS evento_nombre,
                          e.variables_disponibles, p.canal, p.asunto, p.cuerpo, p.cuerpo_html,
                          p.whatsapp_template_name, p.whatsapp_template_lang, p.whatsapp_template_vars,
                          p.activo, p.version, p.updated_at
                   FROM notificaciones_plantillas p
                   JOIN notificaciones_eventos e ON e.id = p.evento_id
                   WHERE 1=1`;
        const params = [];
        if (eventoId) {
            sql += ' AND p.evento_id = ?';
            params.push(parseInt(eventoId, 10));
        }
        if (canal && VALID_CANALES.includes(String(canal).toLowerCase())) {
            sql += ' AND p.canal = ?';
            params.push(String(canal).toLowerCase());
        }
        sql += ' ORDER BY e.orden ASC, FIELD(p.canal, "whatsapp", "sms", "email")';

        const [rows] = await pool.execute(sql, params);
        return (rows || []).map(r => ({
            id: r.id,
            evento_id: r.evento_id,
            evento_codigo: r.evento_codigo,
            evento_nombre: r.evento_nombre,
            variables_disponibles: parseJsonArray(r.variables_disponibles),
            canal: r.canal,
            asunto: r.asunto,
            cuerpo: r.cuerpo,
            cuerpo_html: r.cuerpo_html,
            whatsapp_template_name: r.whatsapp_template_name,
            whatsapp_template_lang: r.whatsapp_template_lang || 'es_MX',
            whatsapp_template_vars: r.canal === 'whatsapp' ? parseJsonArray(r.whatsapp_template_vars) : null,
            activo: Number(r.activo) === 1 ? 1 : 0,
            version: r.version,
            updated_at: r.updated_at
        }));
    }

    async function guardarPlantilla(eventoId, canal, payload, usuarioId = null) {
        const id = parseInt(eventoId, 10);
        const cleanCanal = String(canal || '').trim().toLowerCase();
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_EVENT_ID', 'ID de evento inválido.');
        }
        if (!VALID_CANALES.includes(cleanCanal)) {
            throw createServiceError(400, 'INVALID_CHANNEL', 'Canal inválido.');
        }

        const [evRows] = await pool.execute(
            'SELECT id, codigo, nombre, variables_disponibles FROM notificaciones_eventos WHERE id = ? LIMIT 1',
            [id]
        );
        if (!evRows || evRows.length === 0) {
            throw createServiceError(404, 'EVENT_NOT_FOUND', 'Evento no encontrado.');
        }

        const evento = evRows[0];
        const allowedVars = new Set([...parseJsonArray(evento.variables_disponibles), 'fecha']);

        const cuerpo = typeof payload.cuerpo === 'string' ? payload.cuerpo.trim() : '';
        if (!cuerpo) {
            throw createServiceError(400, 'TEMPLATE_BODY_REQUIRED', 'El cuerpo del mensaje es obligatorio.');
        }
        const asunto = cleanCanal === 'email'
            ? (typeof payload.asunto === 'string' && payload.asunto.trim() ? stripControlChars(payload.asunto.trim()).slice(0, 200) : `Notificación: ${evento.nombre}`)
            : null;
        const cuerpoHtml = (cleanCanal === 'email' && typeof payload.cuerpo_html === 'string' && payload.cuerpo_html.trim())
            ? payload.cuerpo_html.trim()
            : null;

        // Validar que todas las variables {{...}} usadas pertenezcan a variables_disponibles del evento
        const usedPlaceholders = Array.from(new Set([
            ...extractPlaceholders(asunto),
            ...extractPlaceholders(cuerpo),
            ...extractPlaceholders(cuerpoHtml)
        ]));
        const invalidPlaceholders = usedPlaceholders.filter(v => !allowedVars.has(v));
        if (invalidPlaceholders.length > 0) {
            throw createServiceError(
                400,
                'INVALID_TEMPLATE_VARIABLES',
                `Variables no permitidas para el evento '${evento.codigo}': ${invalidPlaceholders.join(', ')}. Permitidas: ${Array.from(allowedVars).join(', ')}.`
            );
        }

        let waTemplateName = null;
        let waTemplateLang = 'es_MX';
        let waTemplateVarsJson = null;

        if (cleanCanal === 'whatsapp') {
            waTemplateName = (typeof payload.whatsapp_template_name === 'string' && payload.whatsapp_template_name.trim())
                ? payload.whatsapp_template_name.trim().slice(0, 120)
                : null;
            waTemplateLang = (typeof payload.whatsapp_template_lang === 'string' && payload.whatsapp_template_lang.trim())
                ? payload.whatsapp_template_lang.trim().slice(0, 20)
                : 'es_MX';

            let waVars = [];
            if (payload.whatsapp_template_vars !== undefined && payload.whatsapp_template_vars !== null) {
                if (Array.isArray(payload.whatsapp_template_vars)) {
                    waVars = payload.whatsapp_template_vars.map(v => String(v || '').trim()).filter(Boolean);
                } else if (typeof payload.whatsapp_template_vars === 'string') {
                    const rawStr = payload.whatsapp_template_vars.trim();
                    if (rawStr.startsWith('[')) {
                        try {
                            const parsed = JSON.parse(rawStr);
                            if (!Array.isArray(parsed)) throw new Error('Debe ser un arreglo JSON');
                            waVars = parsed.map(v => String(v || '').trim()).filter(Boolean);
                        } catch (_) {
                            throw createServiceError(400, 'INVALID_WHATSAPP_VARS', 'whatsapp_template_vars debe ser un arreglo válido.');
                        }
                    } else if (rawStr) {
                        waVars = rawStr.split(',').map(v => v.trim()).filter(Boolean);
                    }
                } else {
                    throw createServiceError(400, 'INVALID_WHATSAPP_VARS', 'Formato inválido para whatsapp_template_vars.');
                }
            }

            const invalidWaVars = waVars.filter(v => !allowedVars.has(v));
            if (invalidWaVars.length > 0) {
                throw createServiceError(
                    400,
                    'INVALID_WHATSAPP_VARS',
                    `Parámetros Meta no permitidos en whatsapp_template_vars: ${invalidWaVars.join(', ')}. Permitidas: ${Array.from(allowedVars).join(', ')}.`
                );
            }
            waTemplateVarsJson = JSON.stringify(waVars);
        }

        const cleanActivo = payload.activo === undefined ? 1 : (payload.activo ? 1 : 0);

        await pool.execute(
            `INSERT INTO notificaciones_plantillas
             (evento_id, canal, asunto, cuerpo, cuerpo_html, whatsapp_template_name, whatsapp_template_lang, whatsapp_template_vars, activo, version, updated_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
             ON DUPLICATE KEY UPDATE
               asunto = VALUES(asunto),
               cuerpo = VALUES(cuerpo),
               cuerpo_html = VALUES(cuerpo_html),
               whatsapp_template_name = VALUES(whatsapp_template_name),
               whatsapp_template_lang = VALUES(whatsapp_template_lang),
               whatsapp_template_vars = VALUES(whatsapp_template_vars),
               activo = VALUES(activo),
               version = version + 1,
               updated_by = VALUES(updated_by)`,
            [id, cleanCanal, asunto, cuerpo, cuerpoHtml, waTemplateName, waTemplateLang, waTemplateVarsJson, cleanActivo, usuarioId || null]
        );

        const [updatedRows] = await listarPlantillas({ eventoId: id, canal: cleanCanal });
        return updatedRows || null;
    }

    async function consultarHistorial({ evento_codigo = null, canal = null, estado = null, es_prueba = null, fecha_desde = null, fecha_hasta = null, limit = 50, offset = 0 } = {}) {
        let whereSql = ' WHERE 1=1';
        const params = [];

        if (evento_codigo && evento_codigo !== 'todos') {
            whereSql += ' AND evento_codigo = ?';
            params.push(String(evento_codigo).trim());
        }
        if (canal && VALID_CANALES.includes(String(canal).toLowerCase())) {
            whereSql += ' AND canal = ?';
            params.push(String(canal).toLowerCase());
        }
        if (estado && ['PENDIENTE', 'RECIBIDO', 'EN_PROCESO', 'ENVIADO', 'ENTREGADO', 'ERROR', 'OMITIDO'].includes(String(estado).toUpperCase())) {
            whereSql += ' AND estado = ?';
            params.push(String(estado).toUpperCase());
        }
        if (es_prueba !== null && es_prueba !== undefined && es_prueba !== '' && es_prueba !== 'todos') {
            whereSql += ' AND es_prueba = ?';
            params.push(es_prueba === '1' || es_prueba === 1 || es_prueba === true || es_prueba === 'true' ? 1 : 0);
        }
        if (fecha_desde && /^\d{4}-\d{2}-\d{2}/.test(String(fecha_desde))) {
            whereSql += ' AND created_at >= ?';
            params.push(`${String(fecha_desde).slice(0, 10)} 00:00:00`);
        }
        if (fecha_hasta && /^\d{4}-\d{2}-\d{2}/.test(String(fecha_hasta))) {
            whereSql += ' AND created_at <= ?';
            params.push(`${String(fecha_hasta).slice(0, 10)} 23:59:59`);
        }

        const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
        const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);

        const [[countRow]] = await pool.execute(
            `SELECT COUNT(*) AS total FROM notificaciones_historial${whereSql}`,
            params
        );
        let rows;
        try {
            const [resRows] = await pool.execute(
                `SELECT id, evento_id, evento_codigo, canal, destinatario_id, destinatario_nombre,
                        destinatario_destino, es_prueba, estado, proveedor, provider_message_id,
                        asunto_renderizado, mensaje_resumen, error_codigo, detalle_respuesta,
                        usuario_disparador_id, duracion_ms, entregado_at, created_at,
                        CONVERT_TZ(created_at, @@session.time_zone, '+00:00') AS created_at_utc
                 FROM notificaciones_historial${whereSql}
                 ORDER BY created_at DESC, id DESC
                 LIMIT ${safeLimit} OFFSET ${safeOffset}`,
                params
            );
            rows = resRows;
        } catch (err) {
            if (err && (err.code === 'ER_BAD_FIELD_ERROR' || /Unknown column/i.test(err.message || ''))) {
                const [fallbackRows] = await pool.execute(
                    `SELECT id, evento_id, evento_codigo, canal, destinatario_id, destinatario_nombre,
                            destinatario_destino, es_prueba, estado, proveedor, provider_message_id,
                            asunto_renderizado, mensaje_resumen, error_codigo, detalle_respuesta,
                            usuario_disparador_id, duracion_ms, created_at,
                            CONVERT_TZ(created_at, @@session.time_zone, '+00:00') AS created_at_utc
                     FROM notificaciones_historial${whereSql}
                     ORDER BY created_at DESC, id DESC
                     LIMIT ${safeLimit} OFFSET ${safeOffset}`,
                    params
                );
                rows = fallbackRows;
            } else {
                throw err;
            }
        }

        const registros = (rows || []).map((r) => {
            const createdAtUtc = r.created_at_utc
                ? toUtcIsoStringLocal(r.created_at_utc)
                : sessionTsToUtcIsoLocal(r.created_at);
            const entregadoAtUtc = toUtcIsoStringLocal(r.entregado_at);
            return {
                ...r,
                entregado_at: entregadoAtUtc,
                entregado_at_utc: entregadoAtUtc,
                created_at_utc: createdAtUtc
            };
        });

        return {
            total: countRow ? Number(countRow.total) : 0,
            limit: safeLimit,
            offset: safeOffset,
            server_time_utc: new Date().toISOString(),
            registros
        };
    }

    function normalizeIdsList(rawIds) {
        if (!Array.isArray(rawIds)) return [];
        const seen = new Set();
        const out = [];
        for (const item of rawIds) {
            const n = Number(item);
            if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
                seen.add(n);
                out.push(n);
            }
        }
        return out;
    }

    async function eliminarPlantillas(rawIds, actorUserId = null) {
        const ids = normalizeIdsList(rawIds);
        if (!ids.length) {
            const err = new Error('Debe proporcionar al menos un ID válido de plantilla.');
            err.statusCode = 400;
            throw err;
        }
        const conn = await pool.getConnection();
        const eliminados = [];
        const bloqueados = [];
        const no_encontrados = [];
        try {
            await conn.beginTransaction();
            for (const id of ids) {
                const [rows] = await conn.query(
                    'SELECT id, evento_id, canal, nombre FROM notificaciones_plantillas WHERE id = ? FOR UPDATE',
                    [id]
                );
                if (!rows.length) {
                    no_encontrados.push(id);
                    continue;
                }
                const row = rows[0];
                await conn.query('DELETE FROM notificaciones_plantillas WHERE id = ?', [id]);
                eliminados.push({ id, evento_id: row.evento_id, canal: row.canal, nombre: row.nombre });
            }
            await conn.commit();
            return {
                eliminados,
                bloqueados,
                no_encontrados,
                resumen: {
                    total_solicitados: ids.length,
                    total_eliminados: eliminados.length,
                    total_bloqueados: bloqueados.length,
                    total_no_encontrados: no_encontrados.length
                },
                actor_usuario_id: actorUserId || null,
                ejecutado_en: new Date().toISOString()
            };
        } catch (err) {
            try { await conn.rollback(); } catch (_) {}
            throw err;
        } finally {
            conn.release();
        }
    }

    async function eliminarHistorialPruebas(rawIds, actorUserId = null) {
        const ids = normalizeIdsList(rawIds);
        if (!ids.length) {
            const err = new Error('Debe proporcionar al menos un ID válido de historial.');
            err.statusCode = 400;
            throw err;
        }
        const conn = await pool.getConnection();
        const eliminados = [];
        const bloqueados = [];
        const no_encontrados = [];
        try {
            await conn.beginTransaction();
            for (const id of ids) {
                const [rows] = await conn.query(
                    'SELECT id, canal, estado, es_prueba FROM notificaciones_historial WHERE id = ? FOR UPDATE',
                    [id]
                );
                if (!rows.length) {
                    no_encontrados.push(id);
                    continue;
                }
                const row = rows[0];
                if (Number(row.es_prueba) !== 1) {
                    bloqueados.push({
                        id,
                        motivo: 'Registro histórico operativo protegido para trazabilidad y auditoría; solo se pueden eliminar registros de prueba.'
                    });
                    continue;
                }
                await conn.query('DELETE FROM notificaciones_historial WHERE id = ?', [id]);
                eliminados.push({ id, canal: row.canal, estado: row.estado });
            }
            await conn.commit();
            return {
                eliminados,
                bloqueados,
                no_encontrados,
                resumen: {
                    total_solicitados: ids.length,
                    total_eliminados: eliminados.length,
                    total_bloqueados: bloqueados.length,
                    total_no_encontrados: no_encontrados.length
                },
                actor_usuario_id: actorUserId || null,
                ejecutado_en: new Date().toISOString()
            };
        } catch (err) {
            try { await conn.rollback(); } catch (_) {}
            throw err;
        } finally {
            conn.release();
        }
    }

    return {
        providers,
        getEstadoProveedores,
        resolverDestinatariosPorEventoYCanal,
        emitirEvento,
        enviarPrueba,
        listarEventosMatriz,
        actualizarEstadoEvento,
        actualizarCanalEvento,
        listarDestinatarios,
        crearDestinatario,
        actualizarDestinatario,
        actualizarEstadoDestinatario,
        guardarEventosDestinatario,
        eliminarDestinatario,
        listarPlantillas,
        guardarPlantilla,
        eliminarPlantillas,
        consultarHistorial,
        eliminarHistorialPruebas
    };
}

module.exports = {
    VALID_CANALES,
    INITIAL_EVENTOS_CATALOGO,
    escapeHTML,
    stripControlChars,
    extractPlaceholders,
    parseJsonArray,
    createServiceError,
    renderTemplate,
    renderEmailFromTemplate,
    extractWhatsAppTemplateParams,
    normalizeRecipientDestination,
    buildSafeContextSummary,
    getMigrationSqlStatements,
    ensureNotificacionesTables,
    seedNotificacionesCatalogo,
    createNotificacionesService
};
