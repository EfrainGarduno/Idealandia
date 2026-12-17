/**
 * notificacionesProviders.js
 *
 * Adaptadores de proveedores para el Sistema de Notificaciones Multicanal:
 *  - Email: Reutiliza nodemailer / mailTransporter y variables SMTP existentes.
 *  - WhatsApp: API oficial WhatsApp Business / Cloud API de Meta (Graph API).
 *  - SMS: Adaptador desacoplado listo para integrar un proveedor autorizado después.
 *
 * SEGURIDAD:
 *  - Todas las credenciales provienen únicamente de variables de entorno (backend).
 *  - Ningún getter de estado devuelve tokens, API keys ni contraseñas.
 *  - Los detalles de error se sanitizan para no filtrar credenciales a bitácoras o UI.
 */

const nodemailer = require('nodemailer');

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_WHATSAPP_API_VERSION = 'v21.0';

function parseTimeoutMs(env) {
    const raw = env && env.NOTIFICACIONES_PROVIDER_TIMEOUT_MS;
    const parsed = parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

/**
 * Enmascara tokens, contraseñas y cabeceras sensibles antes de persistir o devolver detalles.
 */
function sanitizeProviderDetail(detail, env = process.env) {
    if (!detail) return null;
    let out = String(detail);

    const sensitiveValues = [
        env && env.SMTP_PASS,
        env && env.WHATSAPP_ACCESS_TOKEN,
        env && env.SMS_AUTH_TOKEN,
        env && env.SMS_API_KEY,
        env && env.AUTH_SECRET
    ].filter(v => typeof v === 'string' && v.trim().length >= 4);

    for (const secret of sensitiveValues) {
        out = out.split(secret).join('[REDACTED]');
    }

    out = out
        .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
        .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REDACTED]')
        .replace(/gw[1e]_[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
        .replace(/(access_token|token|password|secret|api_key)=([^&\s]+)/gi, '$1=[REDACTED]');

    return out.length > 1500 ? out.slice(0, 1500) + '...' : out;
}

function normalizeWhatsAppPhoneDigits(phone) {
    if (!phone) return '';
    return String(phone).replace(/[^0-9]/g, '');
}

/**
 * Ejecuta fetch con timeout mediante AbortController para evitar bloqueos de red.
 */
async function fetchWithTimeout(fetchImpl, url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
        const reqOpts = controller ? { ...options, signal: controller.signal } : options;
        return await fetchImpl(url, reqOpts);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Adaptador de Correo Electrónico (SMTP / Nodemailer).
 * Si recibe una instancia existente (mailTransporter de server.js), la reutiliza directamente.
 */
function createEmailProvider({ transporter = null, getTransporter = null, nodemailerModule = nodemailer, env = process.env } = {}) {
    let localTransporter = transporter;

    function resolveTransporter() {
        if (typeof getTransporter === 'function') {
            const dynamicTransporter = getTransporter();
            if (dynamicTransporter && typeof dynamicTransporter.sendMail === 'function') {
                return dynamicTransporter;
            }
        }
        if (localTransporter && typeof localTransporter.sendMail === 'function') {
            return localTransporter;
        }
        if (env && env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && nodemailerModule && typeof nodemailerModule.createTransport === 'function') {
            localTransporter = nodemailerModule.createTransport({
                host: env.SMTP_HOST,
                port: parseInt(env.SMTP_PORT || '587', 10) || 587,
                secure: String(env.SMTP_SECURE) === 'true',
                auth: {
                    user: env.SMTP_USER,
                    pass: env.SMTP_PASS
                }
            });
            return localTransporter;
        }
        return null;
    }

    function getStatus() {
        const activeTransporter = resolveTransporter();
        const missingEnv = [];
        if (!activeTransporter) {
            if (!env || !env.SMTP_HOST) missingEnv.push('SMTP_HOST');
            if (!env || !env.SMTP_USER) missingEnv.push('SMTP_USER');
            if (!env || !env.SMTP_PASS) missingEnv.push('SMTP_PASS');
        }
        return {
            canal: 'email',
            enabled: Boolean(activeTransporter),
            configured: Boolean(activeTransporter),
            provider: 'smtp_nodemailer',
            missingEnv
        };
    }

    async function send({ to, subject, text, html }) {
        const start = Date.now();
        const activeTransporter = resolveTransporter();
        if (!activeTransporter) {
            return {
                ok: false,
                omitted: true,
                provider: 'smtp_nodemailer',
                messageId: null,
                errorCode: 'SMTP_NOT_CONFIGURED',
                detail: 'Servicio SMTP no configurado en el servidor (revisar SMTP_HOST, SMTP_USER y SMTP_PASS).',
                duracionMs: Date.now() - start
            };
        }

        const fromAddr = (env && env.SMTP_FROM) || (env && env.SMTP_USER ? `"Idealandia Notificaciones" <${env.SMTP_USER}>` : '"Idealandia" <no-reply@idealandia.com.mx>');

        try {
            const info = await activeTransporter.sendMail({
                from: fromAddr,
                to,
                subject,
                text,
                html
            });

            return {
                ok: true,
                omitted: false,
                provider: 'smtp_nodemailer',
                messageId: (info && info.messageId) ? String(info.messageId) : null,
                errorCode: null,
                detail: (info && info.response) ? sanitizeProviderDetail(info.response, env) : 'Correo enviado correctamente.',
                duracionMs: Date.now() - start
            };
        } catch (err) {
            return {
                ok: false,
                omitted: false,
                provider: 'smtp_nodemailer',
                messageId: null,
                errorCode: (err && err.code) ? String(err.code).slice(0, 80) : 'SMTP_SEND_ERROR',
                detail: sanitizeProviderDetail(err && err.message ? err.message : 'Error al enviar correo SMTP.', env),
                duracionMs: Date.now() - start
            };
        }
    }

    return {
        getStatus,
        send,
        setTransporter(nextTransporter) {
            localTransporter = nextTransporter;
        }
    };
}

/**
 * Adaptador oficial para WhatsApp Business / Cloud API de Meta.
 * Endpoint oficial: https://graph.facebook.com/{version}/{phone_number_id}/messages
 */
function createWhatsAppCloudProvider({ fetchImpl = globalThis.fetch, env = process.env, timeoutMs = null } = {}) {
    const effectiveTimeout = timeoutMs || parseTimeoutMs(env);

    function getStatus() {
        const enabled = String(env && env.WHATSAPP_ENABLED).toLowerCase() === 'true';
        const apiVersion = (env && env.WHATSAPP_API_VERSION) || DEFAULT_WHATSAPP_API_VERSION;
        const hasPhoneNumberId = Boolean(env && env.WHATSAPP_PHONE_NUMBER_ID && String(env.WHATSAPP_PHONE_NUMBER_ID).trim());
        const hasAccessToken = Boolean(env && env.WHATSAPP_ACCESS_TOKEN && String(env.WHATSAPP_ACCESS_TOKEN).trim());
        const missingEnv = [];
        if (!hasPhoneNumberId) missingEnv.push('WHATSAPP_PHONE_NUMBER_ID');
        if (!hasAccessToken) missingEnv.push('WHATSAPP_ACCESS_TOKEN');

        return {
            canal: 'whatsapp',
            enabled,
            configured: enabled && hasPhoneNumberId && hasAccessToken,
            provider: 'meta_whatsapp_cloud',
            apiVersion,
            allowTextFallback: String(env && env.WHATSAPP_ALLOW_TEXT_FALLBACK).toLowerCase() === 'true',
            hasPhoneNumberId,
            hasAccessToken,
            missingEnv
        };
    }

    async function send({ to, body, templateName = null, templateLang = 'es_MX', templateParams = [] }) {
        const start = Date.now();
        const status = getStatus();

        if (!status.enabled) {
            return {
                ok: false,
                omitted: true,
                provider: 'meta_whatsapp_cloud',
                messageId: null,
                errorCode: 'PROVIDER_DISABLED',
                detail: 'WhatsApp Cloud API está deshabilitado (WHATSAPP_ENABLED != true).',
                duracionMs: Date.now() - start
            };
        }

        if (!status.hasPhoneNumberId || !status.hasAccessToken) {
            return {
                ok: false,
                omitted: true,
                provider: 'meta_whatsapp_cloud',
                messageId: null,
                errorCode: 'WHATSAPP_NOT_CONFIGURED',
                detail: `Faltan variables de entorno requeridas: ${status.missingEnv.join(', ')}.`,
                duracionMs: Date.now() - start
            };
        }

        if (typeof fetchImpl !== 'function') {
            return {
                ok: false,
                omitted: false,
                provider: 'meta_whatsapp_cloud',
                messageId: null,
                errorCode: 'FETCH_UNAVAILABLE',
                detail: 'Cliente HTTP fetch no disponible en el entorno Node.',
                duracionMs: Date.now() - start
            };
        }

        const recipientDigits = normalizeWhatsAppPhoneDigits(to);
        if (!recipientDigits || recipientDigits.length < 8) {
            return {
                ok: false,
                omitted: false,
                provider: 'meta_whatsapp_cloud',
                messageId: null,
                errorCode: 'INVALID_RECIPIENT_PHONE',
                detail: 'Número de WhatsApp destino inválido.',
                duracionMs: Date.now() - start
            };
        }

        const useTemplate = Boolean(templateName && String(templateName).trim()) && !status.allowTextFallback;
        const payload = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: recipientDigits
        };

        if (useTemplate) {
            const safeParams = Array.isArray(templateParams)
                ? templateParams.map(val => {
                    const str = (val === undefined || val === null) ? '' : String(val).trim();
                    // Meta Cloud API rechaza parámetros de plantilla vacíos (#131009)
                    return {
                        type: 'text',
                        text: (str.length > 0 ? str : '-').slice(0, 1024)
                    };
                })
                : [];
            payload.type = 'template';
            payload.template = {
                name: String(templateName).trim(),
                language: { code: templateLang || 'es_MX' },
                components: safeParams.length > 0 ? [{ type: 'body', parameters: safeParams }] : []
            };
        } else {
            payload.type = 'text';
            payload.text = {
                preview_url: false,
                body: String(body || '').slice(0, 4096)
            };
        }

        const phoneNumberId = String(env.WHATSAPP_PHONE_NUMBER_ID).trim();
        const accessToken = String(env.WHATSAPP_ACCESS_TOKEN).trim();
        const url = `https://graph.facebook.com/${encodeURIComponent(status.apiVersion)}/${encodeURIComponent(phoneNumberId)}/messages`;

        try {
            const response = await fetchWithTimeout(
                fetchImpl,
                url,
                {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${accessToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify(payload)
                },
                effectiveTimeout
            );

            const rawText = await response.text();
            let parsed = null;
            try { parsed = rawText ? JSON.parse(rawText) : null; } catch (_) {}

            if (!response.ok) {
                const errObj = parsed && parsed.error ? parsed.error : null;
                const errCode = errObj && errObj.code ? `META_${errObj.code}` : `HTTP_${response.status}`;
                const errMsg = (errObj && errObj.message) || rawText || `Error HTTP ${response.status} en Meta Graph API`;
                return {
                    ok: false,
                    omitted: false,
                    provider: 'meta_whatsapp_cloud',
                    messageId: null,
                    errorCode: errCode,
                    detail: sanitizeProviderDetail(errMsg, env),
                    duracionMs: Date.now() - start
                };
            }

            const wamid = parsed && Array.isArray(parsed.messages) && parsed.messages[0] && parsed.messages[0].id
                ? String(parsed.messages[0].id)
                : null;

            return {
                ok: true,
                omitted: false,
                provider: 'meta_whatsapp_cloud',
                messageId: wamid,
                errorCode: null,
                detail: useTemplate ? `Plantilla Meta '${payload.template.name}' aceptada.` : 'Mensaje WhatsApp enviado.',
                duracionMs: Date.now() - start
            };
        } catch (err) {
            const isTimeout = err && err.name === 'AbortError';
            return {
                ok: false,
                omitted: false,
                provider: 'meta_whatsapp_cloud',
                messageId: null,
                errorCode: isTimeout ? 'PROVIDER_TIMEOUT' : 'NETWORK_ERROR',
                detail: sanitizeProviderDetail(isTimeout ? `Timeout (${effectiveTimeout}ms) al contactar Meta Graph API.` : (err && err.message) || 'Error de red en WhatsApp Cloud API.', env),
                duracionMs: Date.now() - start
            };
        }
    }

    return {
        getStatus,
        send
    };
}

/**
 * Adaptador desacoplado de SMS.
 * NO implementa ni asume ningún proveedor comercial concreto por ahora;
 * permite registrar un adaptador autorizado vía `registerAdapter(nombre, fn)` cuando se defina.
 */
function createSmsProvider({ env = process.env } = {}) {
    const customAdapters = new Map();

    function getProviderKey() {
        const raw = env && env.SMS_PROVIDER ? String(env.SMS_PROVIDER).trim().toLowerCase() : 'none';
        return raw || 'none';
    }

    function getStatus() {
        const enabled = String(env && env.SMS_ENABLED).toLowerCase() === 'true';
        const providerKey = getProviderKey();
        const hasRegisteredAdapter = providerKey !== 'none' && customAdapters.has(providerKey);

        return {
            canal: 'sms',
            enabled,
            configured: enabled && hasRegisteredAdapter,
            provider: providerKey === 'none' ? 'sms_none' : `sms_${providerKey}`,
            providerKey,
            adapterRegistered: hasRegisteredAdapter,
            readyForAdapter: true
        };
    }

    function registerAdapter(name, handlerFn) {
        if (!name || typeof handlerFn !== 'function') {
            throw new Error('Se requiere nombre válido y función manejadora para el adaptador SMS.');
        }
        customAdapters.set(String(name).trim().toLowerCase(), handlerFn);
    }

    async function send({ to, body, metadata = {} }) {
        const start = Date.now();
        const status = getStatus();

        if (!status.enabled) {
            return {
                ok: false,
                omitted: true,
                provider: status.provider,
                messageId: null,
                errorCode: 'PROVIDER_DISABLED',
                detail: 'Canal SMS deshabilitado (SMS_ENABLED != true). Adaptador desacoplado listo para configuración futura.',
                duracionMs: Date.now() - start
            };
        }

        const adapter = customAdapters.get(status.providerKey);
        if (!adapter) {
            return {
                ok: false,
                omitted: true,
                provider: status.provider,
                messageId: null,
                errorCode: 'SMS_PROVIDER_NOT_CONFIGURED',
                detail: `No hay adaptador SMS registrado/autorizado para SMS_PROVIDER='${status.providerKey}'.`,
                duracionMs: Date.now() - start
            };
        }

        try {
            const res = await adapter({ to, body: String(body || ''), metadata, env });
            const isPending = Boolean(res && res.pending);
            return {
                ok: isPending ? false : Boolean(res && res.ok),
                pending: isPending,
                omitted: Boolean(res && res.omitted),
                deduplicated: Boolean(res && res.deduplicated),
                provider: status.provider,
                messageId: res && res.messageId ? String(res.messageId) : null,
                queueId: res && res.queueId ? res.queueId : null,
                onHistorialRecorded: res && typeof res.onHistorialRecorded === 'function' ? res.onHistorialRecorded : null,
                errorCode: (isPending || (res && res.ok)) ? null : (res && res.errorCode ? String(res.errorCode) : 'SMS_SEND_ERROR'),
                detail: sanitizeProviderDetail((res && res.detail) || (isPending ? 'Solicitud encolada en Gateway SMS (PENDIENTE).' : (res && res.ok ? 'SMS enviado.' : 'Error enviando SMS.')), env),
                duracionMs: Date.now() - start
            };
        } catch (err) {
            return {
                ok: false,
                omitted: false,
                provider: status.provider,
                messageId: null,
                errorCode: 'SMS_ADAPTER_EXCEPTION',
                detail: sanitizeProviderDetail(err && err.message ? err.message : 'Excepción en adaptador SMS.', env),
                duracionMs: Date.now() - start
            };
        }
    }

    return {
        getStatus,
        registerAdapter,
        send
    };
}

/**
 * Adaptador `android_gateway` para encolar solicitudes SMS hacia OCI sin marcarlas como ENVIADO.
 */
function createAndroidGatewaySmsAdapter(smsGatewayService) {
    if (!smsGatewayService || typeof smsGatewayService.encolarMensajeSms !== 'function') {
        throw new Error('Se requiere una instancia válida de smsGatewayService para createAndroidGatewaySmsAdapter.');
    }

    return async function androidGatewayAdapter({ to, body, metadata = {} }) {
        const enqueued = await smsGatewayService.encolarMensajeSms({
            destino: to,
            cuerpo: body,
            historialId: metadata.historialId || null,
            idempotencyKey: metadata.idempotencyKey || null,
            esPrueba: Boolean(metadata.esPrueba),
            prioridad: metadata.esPrueba ? 2 : 5,
            conn: metadata.conn || null
        });

        return {
            ok: false,
            pending: true,
            omitted: false,
            deduplicated: Boolean(enqueued.deduplicated),
            queueId: enqueued.id,
            messageId: enqueued.mensaje_uuid,
            onHistorialRecorded: typeof smsGatewayService.vincularHistorialACola === 'function'
                ? (historialId) => smsGatewayService.vincularHistorialACola(enqueued.id, historialId)
                : null,
            detail: enqueued.deduplicated
                ? 'Solicitud SMS ya existente en cola del Gateway (idempotencia).'
                : 'Solicitud encolada en Gateway SMS Android (PENDIENTE).'
        };
    };
}

module.exports = {
    DEFAULT_TIMEOUT_MS,
    DEFAULT_WHATSAPP_API_VERSION,
    sanitizeProviderDetail,
    normalizeWhatsAppPhoneDigits,
    createEmailProvider,
    createWhatsAppCloudProvider,
    createSmsProvider,
    createAndroidGatewaySmsAdapter
};
