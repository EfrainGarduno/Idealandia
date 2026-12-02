/**
 * tests/test_notificaciones_fase1.js
 *
 * Pruebas unitarias e integración aislada de la Fase 1 del Sistema de Notificaciones Multicanal.
 * No modifica ni requiere conexión destructiva a la base de datos en producción.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
    VALID_CANALES,
    INITIAL_EVENTOS_CATALOGO,
    renderTemplate,
    renderEmailFromTemplate,
    extractWhatsAppTemplateParams,
    normalizeRecipientDestination,
    buildSafeContextSummary,
    getMigrationSqlStatements,
    ensureNotificacionesTables,
    seedNotificacionesCatalogo,
    createNotificacionesService
} = require('../notificacionesService');

const {
    sanitizeProviderDetail,
    normalizeWhatsAppPhoneDigits,
    createEmailProvider,
    createWhatsAppCloudProvider,
    createSmsProvider
} = require('../notificacionesProviders');

/**
 * Pool MySQL simulado en memoria que replica el esquema y consultas de Fase 1
 * para validar lógicamente el motor y los seeds sin tocar MySQL real aún.
 */
function createInMemoryNotificationPool() {
    const state = {
        eventos: [],
        eventoCanales: [],
        destinatarios: [],
        eventoDestinatarios: [],
        plantillas: [],
        historial: []
    };

    let seq = { eventos: 1, ec: 1, dest: 1, ed: 1, tpl: 1, hist: 1 };

    // Cargar catálogo inicial desde INITIAL_EVENTOS_CATALOGO + reglas equivalentes a 001_notificaciones_multicanal.sql
    for (const ev of INITIAL_EVENTOS_CATALOGO) {
        const eventoId = seq.eventos++;
        state.eventos.push({
            id: eventoId,
            codigo: ev.codigo,
            nombre: ev.nombre,
            descripcion: ev.descripcion,
            variables_disponibles: ev.variables_disponibles,
            activo: 1,
            es_sistema: 1,
            orden: ev.orden
        });

        for (const canal of VALID_CANALES) {
            state.eventoCanales.push({
                id: seq.ec++,
                evento_id: eventoId,
                canal,
                activo: 0
            });
            state.plantillas.push({
                id: seq.tpl++,
                evento_id: eventoId,
                canal,
                asunto: canal === 'email' ? `Evento ${ev.nombre}: {{nombre}}` : null,
                cuerpo: `Evento ${ev.codigo} | {{nombre}} | {{usuario}} | {{email}} | {{observaciones}} | {{fecha}}`,
                cuerpo_html: null,
                whatsapp_template_name: canal === 'whatsapp' ? `idealandia_${ev.codigo}` : null,
                whatsapp_template_lang: 'es_MX',
                whatsapp_template_vars: canal === 'whatsapp' ? ev.variables_disponibles.slice(0, 4) : null,
                activo: 1
            });
        }
    }

    function addDestinatario({ canal, nombre_etiqueta, destino, recibe_todos_eventos = 0, activo = 1 }) {
        const id = seq.dest++;
        state.destinatarios.push({
            id,
            canal,
            nombre_etiqueta,
            destino: normalizeRecipientDestination(canal, destino),
            recibe_todos_eventos,
            activo
        });
        return id;
    }

    function linkEventoDestinatario(eventoCodigo, destinatarioId, activo = 1) {
        const ev = state.eventos.find(e => e.codigo === eventoCodigo);
        assert.ok(ev, `Evento '${eventoCodigo}' debe existir`);
        const existing = state.eventoDestinatarios.find(ed => ed.evento_id === ev.id && ed.destinatario_id === destinatarioId);
        if (existing) {
            existing.activo = activo;
            return existing.id;
        }
        const id = seq.ed++;
        state.eventoDestinatarios.push({ id, evento_id: ev.id, destinatario_id: destinatarioId, activo });
        return id;
    }

    function setCanalActivo(eventoCodigo, canal, activo) {
        const ev = state.eventos.find(e => e.codigo === eventoCodigo);
        const ec = state.eventoCanales.find(x => x.evento_id === ev.id && x.canal === canal);
        ec.activo = activo ? 1 : 0;
    }

    function setEventoActivo(eventoCodigo, activo) {
        const ev = state.eventos.find(e => e.codigo === eventoCodigo);
        ev.activo = activo ? 1 : 0;
    }

    function addCustomEvent({ codigo, nombre, variables = ['nombre', 'fecha'], plantillaCuerpo = 'Evento {{nombre}} - {{fecha}}' }) {
        const id = seq.eventos++;
        state.eventos.push({ id, codigo, nombre, descripcion: nombre, variables_disponibles: variables, activo: 1, es_sistema: 0, orden: id });
        for (const canal of VALID_CANALES) {
            state.eventoCanales.push({ id: seq.ec++, evento_id: id, canal, activo: 0 });
            state.plantillas.push({
                id: seq.tpl++,
                evento_id: id,
                canal,
                asunto: canal === 'email' ? `${nombre}: {{nombre}}` : null,
                cuerpo: plantillaCuerpo,
                cuerpo_html: null,
                whatsapp_template_name: null,
                whatsapp_template_lang: 'es_MX',
                whatsapp_template_vars: null,
                activo: 1
            });
        }
        return id;
    }

    const pool = {
        async execute(sql, params = []) {
            if (sql.includes('FROM notificaciones_eventos WHERE codigo = ?')) {
                return [state.eventos.filter(e => e.codigo === params[0]).slice(0, 1)];
            }
            if (sql.includes('FROM notificaciones_evento_canales WHERE evento_id = ? AND activo = 1')) {
                return [state.eventoCanales.filter(ec => ec.evento_id === params[0] && ec.activo === 1).map(ec => ({ canal: ec.canal }))];
            }
            if (sql.includes('FROM notificaciones_plantillas WHERE evento_id = ? AND canal = ?')) {
                return [state.plantillas.filter(p => p.evento_id === params[0] && p.canal === params[1]).slice(0, 1)];
            }
            if (sql.includes('FROM notificaciones_plantillas WHERE evento_id = ?')) {
                return [state.plantillas.filter(p => p.evento_id === params[0])];
            }
            if (sql.includes('FROM notificaciones_destinatarios d') && sql.includes('LEFT JOIN notificaciones_evento_destinatarios ed')) {
                const [eventoId, canal] = params;
                const rows = state.destinatarios.filter(d => {
                    if (d.canal !== canal || d.activo !== 1) return false;
                    const link = state.eventoDestinatarios.find(ed => ed.destinatario_id === d.id && ed.evento_id === eventoId);
                    if (d.recibe_todos_eventos === 1) {
                        return !link || link.activo === 1;
                    }
                    return Boolean(link && link.activo === 1);
                });
                return [rows];
            }
            if (sql.includes('FROM notificaciones_destinatarios WHERE id = ?')) {
                return [state.destinatarios.filter(d => d.id === params[0]).slice(0, 1)];
            }
            if (sql.startsWith('INSERT INTO notificaciones_historial')) {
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
            throw new Error(`Consulta no simulada en mock pool: ${sql}`);
        }
    };

    return {
        pool,
        state,
        addDestinatario,
        linkEventoDestinatario,
        setCanalActivo,
        setEventoActivo,
        addCustomEvent
    };
}

async function runTests() {
    console.log('\n=== PRUEBAS UNITARIAS E INTEGRACIÓN — NOTIFICACIONES MULTICANAL (FASE 1) ===\n');

    // -------------------------------------------------------------------------
    // 1. Validación estática del SQL de migración 001 (sin ejecutar contra MySQL real)
    // -------------------------------------------------------------------------
    console.log('1. Validando script SQL de migración 001...');
    const sqlFilePath = path.join(__dirname, '..', 'migrations', '001_notificaciones_multicanal.sql');
    assert.ok(fs.existsSync(sqlFilePath), 'Debe existir migrations/001_notificaciones_multicanal.sql');
    const rawSql = fs.readFileSync(sqlFilePath, 'utf8');

    assert.ok(!/\bDROP\s+TABLE\b/i.test(rawSql), 'La migración NO debe ser destructiva (prohibido DROP TABLE)');
    assert.ok(!/\bTRUNCATE\b/i.test(rawSql), 'La migración NO debe truncar tablas');

    const expectedTables = [
        'notificaciones_eventos',
        'notificaciones_evento_canales',
        'notificaciones_destinatarios',
        'notificaciones_evento_destinatarios',
        'notificaciones_plantillas',
        'notificaciones_historial'
    ];
    for (const tbl of expectedTables) {
        assert.ok(rawSql.includes(`CREATE TABLE IF NOT EXISTS ${tbl}`), `Falta DDL para tabla ${tbl}`);
    }

    const statements = getMigrationSqlStatements();
    const createStatements = statements.filter(s => /^CREATE TABLE IF NOT EXISTS/i.test(s));
    assert.strictEqual(createStatements.length, 6, 'Debe haber exactamente 6 CREATE TABLE IF NOT EXISTS');
    for (const ddl of createStatements) {
        assert.ok(ddl.includes('CHARSET=utf8mb4') && ddl.includes('utf8mb4_unicode_ci'), 'Todas las tablas deben usar utf8mb4 / utf8mb4_unicode_ci');
    }

    for (const ev of INITIAL_EVENTOS_CATALOGO) {
        assert.ok(rawSql.includes(`'${ev.codigo}'`), `Falta seed del evento '${ev.codigo}'`);
    }
    for (const perm of ['notificaciones.read', 'notificaciones.update', 'notificaciones.test', 'notificaciones.logs']) {
        assert.ok(rawSql.includes(`'${perm}'`), `Falta permiso RBAC '${perm}' en seeds`);
    }
    assert.ok(rawSql.includes("WHERE LOWER(f.codigo) = 'administracion'"), 'Permisos deben vincularse a la funcionalidad administracion verificada en BD');
    assert.ok(rawSql.includes("INSERT IGNORE INTO rol_permisos"), 'Permisos iniciales deben asignarse también al rol administrador');

    // Validar consistencia 1:1 exacta entre placeholders {{var}} de cada plantilla WhatsApp y whatsapp_template_vars
    const waTemplateRegex = /INSERT IGNORE INTO notificaciones_plantillas[\s\S]*?SELECT id, 'whatsapp', NULL,\s*'((?:\\'|[^'])*)',\s*'([^']+)',\s*'es_MX',\s*'(\[[^\]]*\])'[\s\S]*?WHERE codigo = '([^']+)';/g;
    let waMatches = 0;
    let m;
    while ((m = waTemplateRegex.exec(rawSql)) !== null) {
        waMatches++;
        const [, cuerpoStr, tplName, varsJson, eventoCodigo] = m;
        const bodyVars = Array.from(cuerpoStr.matchAll(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g)).map(x => x[1]);
        const metaVars = JSON.parse(varsJson);
        assert.deepStrictEqual(
            metaVars,
            bodyVars,
            `En '${eventoCodigo}' (${tplName}), whatsapp_template_vars (${JSON.stringify(metaVars)}) debe coincidir 1:1 y en orden exacto con cuerpo (${JSON.stringify(bodyVars)})`
        );
    }
    assert.strictEqual(waMatches, 6, 'Deben validarse exactamente las 6 plantillas WhatsApp del SQL');

    // Probar helpers ensureNotificacionesTables / seedNotificacionesCatalogo con mock runner
    const executedSql = [];
    const dryRunner = { async query(sql) { executedSql.push(sql); return [[]]; } };
    const createdCount = await ensureNotificacionesTables(dryRunner);
    const seedCount = await seedNotificacionesCatalogo(dryRunner);
    assert.strictEqual(createdCount, 6, 'ensureNotificacionesTables debe emitir 6 DDL');
    assert.ok(seedCount >= 20, 'seedNotificacionesCatalogo debe emitir seeds de catálogo, matriz, 18 plantillas y RBAC');
    console.log(`  ✓ SQL verificado: ${createdCount} tablas nuevas + ${seedCount} sentencias INSERT IGNORE sin DDL destructivo`);

    // -------------------------------------------------------------------------
    // 2. Normalización de destinos, sanitización y renderizado seguro
    // -------------------------------------------------------------------------
    console.log('\n2. Validando normalización, sanitización de secretos y renderizado seguro...');
    assert.strictEqual(normalizeRecipientDestination('whatsapp', '5512345678', 'MX'), '+525512345678');
    assert.strictEqual(normalizeRecipientDestination('sms', '+52 55 8765 4321'), '+525587654321');
    assert.strictEqual(normalizeRecipientDestination('email', ' Administracion@Idealandia.com.mx '), 'administracion@idealandia.com.mx');
    assert.throws(() => normalizeRecipientDestination('whatsapp', '123'), /no es válido/i);
    assert.throws(() => normalizeRecipientDestination('email', 'correo_invalido'), /inválido/i);
    assert.strictEqual(normalizeWhatsAppPhoneDigits('+52-55-1234-5678'), '525512345678');

    // Sanitización de credenciales y bloqueo de inyección HTML/CRLF
    const envWithSecrets = {
        SMTP_PASS: 'SuperSmtpPass123!',
        WHATSAPP_ACCESS_TOKEN: 'EAAGm0PX4ZCpsSecretTokenXYZ',
        SMS_AUTH_TOKEN: 'SmsSecret999'
    };
    const sanitized = sanitizeProviderDetail('Error auth Bearer EAAGm0PX4ZCpsSecretTokenXYZ y pass SuperSmtpPass123! access_token=abc123', envWithSecrets);
    assert.ok(!sanitized.includes('EAAGm0PX4ZCpsSecretTokenXYZ'), 'No debe filtrar WHATSAPP_ACCESS_TOKEN');
    assert.ok(!sanitized.includes('SuperSmtpPass123!'), 'No debe filtrar SMTP_PASS');
    assert.ok(!sanitized.includes('access_token=abc123'), 'No debe filtrar access_token en querystring');

    const safeCtx = buildSafeContextSummary({ usuario: 'efrain', password: 'miPasswordSecreto', token: 'jwt123' });
    assert.strictEqual(safeCtx.password, '[REDACTED]');
    assert.strictEqual(safeCtx.token, '[REDACTED]');

    // Bloqueo de prototype lookup y XSS/CRLF en renderEmailFromTemplate
    assert.strictEqual(renderTemplate('Hola {{__proto__}} {{constructor}} {{inexistente}} {{nombre}}', { nombre: 'Ana' }), 'Hola    Ana');
    const renderedEmail = renderEmailFromTemplate(
        {
            asunto: 'Contacto de {{nombre}}\r\nBcc: atacante@evil.com',
            cuerpo: 'Nombre: {{nombre}}\nMensaje: {{mensaje}}'
        },
        {
            nombre: 'Luis\nInjected',
            mensaje: '<script>alert("xss")</script>'
        }
    );
    assert.ok(!renderedEmail.subject.includes('\n') && !renderedEmail.subject.includes('\r'), 'Asunto debe bloquear CRLF header injection');
    assert.ok(renderedEmail.html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), 'Cuerpo HTML debe escapar etiquetas peligrosas');

    const waParams = extractWhatsAppTemplateParams(
        { whatsapp_template_vars: ['usuario', 'nombre', 'email'] },
        { usuario: 'jperez', nombre: 'Juan Pérez', email: 'juan@ejemplo.mx' }
    );
    assert.deepStrictEqual(waParams, ['jperez', 'Juan Pérez', 'juan@ejemplo.mx']);
    console.log('  ✓ Normalización E.164/email, sanitización de tokens y protección XSS/CRLF verificadas');

    // -------------------------------------------------------------------------
    // 3. Adaptadores de proveedores (Email SMTP, Meta WhatsApp Cloud API, SMS desacoplado)
    // -------------------------------------------------------------------------
    console.log('\n3. Validando adaptadores Email, WhatsApp Cloud API (Meta) y SMS desacoplado...');
    const sentEmails = [];
    const mockTransporter = {
        async sendMail(mail) {
            sentEmails.push(mail);
            return { messageId: '<smtp-msg-001@idealandia.com.mx>', response: '250 2.0.0 OK' };
        }
    };
    const emailProv = createEmailProvider({ transporter: mockTransporter, env: { SMTP_FROM: '"Idealandia" <no-reply@idealandia.com.mx>' } });
    assert.strictEqual(emailProv.getStatus().configured, true);
    const emailRes = await emailProv.send({ to: 'admin@idealandia.com.mx', subject: 'Hola', text: 'Cuerpo', html: '<p>Cuerpo</p>' });
    assert.strictEqual(emailRes.ok, true);
    assert.strictEqual(emailRes.messageId, '<smtp-msg-001@idealandia.com.mx>');

    // WhatsApp deshabilitado
    const waDisabled = createWhatsAppCloudProvider({ env: { WHATSAPP_ENABLED: 'false' } });
    assert.strictEqual(waDisabled.getStatus().configured, false);
    const waOmitted = await waDisabled.send({ to: '+525512345678', body: 'Test' });
    assert.strictEqual(waOmitted.ok, false);
    assert.strictEqual(waOmitted.omitted, true);
    assert.strictEqual(waOmitted.errorCode, 'PROVIDER_DISABLED');

    // WhatsApp Cloud API Meta habilitado con plantilla oficial y con fallback texto
    const metaRequests = [];
    const mockMetaFetch = async (url, init) => {
        metaRequests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return {
            ok: true,
            status: 200,
            async text() {
                return JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.HBgNNTI1NTEyMzQ1Njc4FQIAERgSMDE=' }] });
            }
        };
    };
    const waMeta = createWhatsAppCloudProvider({
        fetchImpl: mockMetaFetch,
        env: {
            WHATSAPP_ENABLED: 'true',
            WHATSAPP_API_VERSION: 'v21.0',
            WHATSAPP_PHONE_NUMBER_ID: '123456789012345',
            WHATSAPP_ACCESS_TOKEN: 'EAAG_TEST_TOKEN',
            WHATSAPP_ALLOW_TEXT_FALLBACK: 'false'
        }
    });
    assert.strictEqual(waMeta.getStatus().configured, true);
    assert.strictEqual(waMeta.getStatus().accessToken, undefined, 'Status NO debe exponer el token');

    const waTemplateRes = await waMeta.send({
        to: '+525512345678',
        body: 'Fallback text',
        templateName: 'idealandia_usuario_registrado',
        templateLang: 'es_MX',
        templateParams: ['efrain', 'Efrain Garduno', '']
    });
    assert.strictEqual(waTemplateRes.ok, true);
    assert.strictEqual(waTemplateRes.messageId, 'wamid.HBgNNTI1NTEyMzQ1Njc4FQIAERgSMDE=');
    assert.strictEqual(metaRequests[0].url, 'https://graph.facebook.com/v21.0/123456789012345/messages');
    assert.strictEqual(metaRequests[0].body.type, 'template');
    assert.strictEqual(metaRequests[0].body.to, '525512345678');
    assert.strictEqual(metaRequests[0].body.template.components[0].parameters[1].text, 'Efrain Garduno');
    assert.strictEqual(metaRequests[0].body.template.components[0].parameters[2].text, '-', 'Parámetro vacío en plantilla Meta debe convertirse en "-" para evitar error #131009');

    // SMS desacoplado sin proveedor comercial y luego con adaptador enchufable
    const smsProv = createSmsProvider({ env: { SMS_ENABLED: 'false', SMS_PROVIDER: 'none' } });
    assert.strictEqual(smsProv.getStatus().configured, false);
    assert.strictEqual(smsProv.getStatus().readyForAdapter, true);
    const smsResDisabled = await smsProv.send({ to: '+525512345678', body: 'Hola' });
    assert.strictEqual(smsResDisabled.omitted, true);
    assert.strictEqual(smsResDisabled.errorCode, 'PROVIDER_DISABLED');

    const smsCustom = createSmsProvider({ env: { SMS_ENABLED: 'true', SMS_PROVIDER: 'proveedor_futuro' } });
    const smsUnreg = await smsCustom.send({ to: '+525512345678', body: 'Hola' });
    assert.strictEqual(smsUnreg.errorCode, 'SMS_PROVIDER_NOT_CONFIGURED');
    smsCustom.registerAdapter('proveedor_futuro', async ({ to, body }) => ({
        ok: true,
        messageId: `sms_${to}_${body.length}`,
        detail: 'OK simulado'
    }));
    assert.strictEqual(smsCustom.getStatus().configured, true);
    const smsOk = await smsCustom.send({ to: '+525512345678', body: 'Prueba' });
    assert.strictEqual(smsOk.ok, true);
    assert.strictEqual(smsOk.messageId, 'sms_+525512345678_6');
    console.log('  ✓ Adaptadores Email, Meta WhatsApp Cloud API y SMS desacoplado validados');

    // -------------------------------------------------------------------------
    // 4. Integración completa del Motor: Evento x Canal x Destinatario + Auditoría + Extensibilidad
    // -------------------------------------------------------------------------
    console.log('\n4. Validando motor completo: Matriz Evento x Canal, Evento <-> Destinatario y Auditoría...');
    const mem = createInMemoryNotificationPool();

    // Configurar destinatarios según ejemplo del usuario:
    // Efraín (WhatsApp y Email) -> Todos los eventos (recibe_todos_eventos = 1)
    const efrainWaId = mem.addDestinatario({ canal: 'whatsapp', nombre_etiqueta: 'Efraín WA', destino: '5511111111', recibe_todos_eventos: 1 });
    const efrainMailId = mem.addDestinatario({ canal: 'email', nombre_etiqueta: 'Efraín Correo', destino: 'efrain@idealandia.com.mx', recibe_todos_eventos: 1 });
    const efrainSmsId = mem.addDestinatario({ canal: 'sms', nombre_etiqueta: 'Efraín SMS', destino: '5511111111', recibe_todos_eventos: 1 });

    // Mayra (WhatsApp) -> Asociados + Contacto solamente
    const mayraWaId = mem.addDestinatario({ canal: 'whatsapp', nombre_etiqueta: 'Mayra WA', destino: '5522222222', recibe_todos_eventos: 0 });
    mem.linkEventoDestinatario('asociado_solicitud_nueva', mayraWaId);
    mem.linkEventoDestinatario('asociado_autorizado', mayraWaId);
    mem.linkEventoDestinatario('asociado_rechazado', mayraWaId);
    mem.linkEventoDestinatario('asociado_mas_informacion', mayraWaId);
    mem.linkEventoDestinatario('contacto_recibido', mayraWaId);

    // Administración (Email) -> Usuarios + Contacto solamente
    const adminMailId = mem.addDestinatario({ canal: 'email', nombre_etiqueta: 'Administración', destino: 'administracion@idealandia.com.mx', recibe_todos_eventos: 0 });
    mem.linkEventoDestinatario('usuario_registrado', adminMailId);
    mem.linkEventoDestinatario('contacto_recibido', adminMailId);

    // Destinatario inactivo (NO debe recibir nada)
    mem.addDestinatario({ canal: 'email', nombre_etiqueta: 'Inactivo', destino: 'inactivo@idealandia.com.mx', recibe_todos_eventos: 1, activo: 0 });

    // Activar matriz de canales para 'usuario_registrado': WhatsApp = 1, SMS = 0, Email = 1
    mem.setCanalActivo('usuario_registrado', 'whatsapp', true);
    mem.setCanalActivo('usuario_registrado', 'sms', false);
    mem.setCanalActivo('usuario_registrado', 'email', true);

    const waSent = [];
    const mailSent = [];
    const service = createNotificacionesService({
        pool: mem.pool,
        emailProvider: createEmailProvider({
            transporter: {
                async sendMail(m) {
                    mailSent.push(m);
                    return { messageId: `mail-${mailSent.length}`, response: 'OK' };
                }
            }
        }),
        whatsappProvider: createWhatsAppCloudProvider({
            fetchImpl: async (url, init) => {
                const payload = JSON.parse(init.body);
                waSent.push(payload);
                // Simular error controlado para un número o responder OK
                if (payload.to === '525599999999') {
                    return {
                        ok: false,
                        status: 401,
                        async text() {
                            return JSON.stringify({ error: { code: 190, message: 'Invalid OAuth Bearer EAAG_SECRET_SHOULD_NOT_LEAK' } });
                        }
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    async text() {
                        return JSON.stringify({ messages: [{ id: `wamid-${waSent.length}` }] });
                    }
                };
            },
            env: {
                WHATSAPP_ENABLED: 'true',
                WHATSAPP_PHONE_NUMBER_ID: '999',
                WHATSAPP_ACCESS_TOKEN: 'EAAG_SECRET_SHOULD_NOT_LEAK'
            }
        }),
        smsProvider: createSmsProvider({ env: { SMS_ENABLED: 'false', SMS_PROVIDER: 'none' } }),
        env: { WHATSAPP_ACCESS_TOKEN: 'EAAG_SECRET_SHOULD_NOT_LEAK' }
    });

    // Caso A: Emitir 'usuario_registrado'
    // Esperado: WhatsApp -> solo Efraín (Mayra NO está suscrita a usuario_registrado);
    //           Email -> Efraín + Administración;
    //           SMS -> desactivado para el evento.
    const resUserReg = await service.emitirEvento('usuario_registrado', {
        usuario: 'nuevo_carlos',
        nombre: 'Carlos Mendoza',
        email: 'carlos@ejemplo.com',
        telefono: '+525533334444'
    });
    assert.strictEqual(resUserReg.emitted, true);
    assert.strictEqual(waSent.length, 1, 'Solo Efraín debe recibir WhatsApp para usuario_registrado');
    assert.strictEqual(waSent[0].to, '525511111111');
    assert.strictEqual(mailSent.length, 2, 'Efraín y Administración deben recibir correo para usuario_registrado');
    assert.deepStrictEqual(mailSent.map(m => m.to).sort(), ['administracion@idealandia.com.mx', 'efrain@idealandia.com.mx']);
    assert.strictEqual(mem.state.historial.filter(h => h.canal === 'sms').length, 0, 'SMS inactivo en el evento no debe generar envío');

    // Caso B: Emitir 'asociado_autorizado' (WhatsApp = 1, Email = 1)
    // Esperado: WhatsApp -> Efraín + Mayra; Email -> solo Efraín (Administración no suscrita)
    mem.setCanalActivo('asociado_autorizado', 'whatsapp', true);
    mem.setCanalActivo('asociado_autorizado', 'email', true);
    waSent.length = 0;
    mailSent.length = 0;

    await service.emitirEvento('asociado_autorizado', {
        solicitud_id: 42,
        nombre: 'Sofía Ramírez',
        email: 'sofia@asociada.mx',
        revisor: 'Efraín'
    });
    assert.deepStrictEqual(waSent.map(w => w.to).sort(), ['525511111111', '525522222222'], 'WhatsApp debe llegar a Efraín y Mayra');
    assert.deepStrictEqual(mailSent.map(m => m.to), ['efrain@idealandia.com.mx'], 'Email solo debe llegar a Efraín (Administración excluida)');

    // Caso C: Desactivar un evento completo -> 0 envíos aunque canales estén activos
    mem.setEventoActivo('asociado_autorizado', false);
    const resInactiveEv = await service.emitirEvento('asociado_autorizado', { nombre: 'Ignorado' });
    assert.strictEqual(resInactiveEv.emitted, false);
    assert.strictEqual(resInactiveEv.reason, 'EVENT_INACTIVE');

    // Caso D: Extensibilidad futura -> Nuevo evento 'finanzas_nueva_tasa' + destinatario Finanzas
    const finanzasMailId = mem.addDestinatario({ canal: 'email', nombre_etiqueta: 'Equipo Finanzas', destino: 'finanzas@idealandia.com.mx', recibe_todos_eventos: 0 });
    mem.addCustomEvent({ codigo: 'finanzas_nueva_tasa', nombre: 'Actualización tasa financiera' });
    mem.setCanalActivo('finanzas_nueva_tasa', 'email', true);
    mem.linkEventoDestinatario('finanzas_nueva_tasa', finanzasMailId);
    mailSent.length = 0;

    await service.emitirEvento('finanzas_nueva_tasa', { nombre: 'CETES 28d 10.2%' });
    assert.deepStrictEqual(mailSent.map(m => m.to).sort(), ['efrain@idealandia.com.mx', 'finanzas@idealandia.com.mx'], 'Evento futuro debe notificar a Efraín (todos) + Finanzas (suscrito), excluyendo Administración y Mayra');

    // Caso E: Aislamiento de error + enmascaramiento + botón de prueba (es_prueba = 1)
    const testFailWa = await service.enviarPrueba({
        canal: 'whatsapp',
        destino: '+525599999999',
        nombreEtiqueta: 'Número fallo Meta',
        usuarioId: 1
    });
    assert.strictEqual(testFailWa.estado, 'ERROR');
    assert.strictEqual(testFailWa.errorCode, 'META_190');
    assert.ok(!testFailWa.detail.includes('EAAG_SECRET_SHOULD_NOT_LEAK'), 'Detalle de error auditado debe redactar el token');

    const testOkEmail = await service.enviarPrueba({
        canal: 'email',
        destinatarioId: adminMailId,
        eventoCodigo: 'contacto_recibido',
        usuarioId: 1
    });
    assert.strictEqual(testOkEmail.estado, 'ENVIADO');

    const proofRows = mem.state.historial.filter(h => h.es_prueba === 1);
    assert.strictEqual(proofRows.length, 2, 'Deben quedar registradas las 2 pruebas en notificaciones_historial con es_prueba = 1');

    // Verificar ids de referencias creadas para asegurar no advertencias lint
    assert.ok(efrainWaId > 0 && efrainMailId > 0 && efrainSmsId > 0);

    // Verificar estado de proveedores libre de secretos
    const estadoProv = service.getEstadoProveedores();
    assert.strictEqual(estadoProv.email.configured, true);
    assert.strictEqual(estadoProv.whatsapp.configured, true);
    assert.strictEqual(estadoProv.sms.configured, false);
    assert.strictEqual(JSON.stringify(estadoProv).includes('EAAG_SECRET_SHOULD_NOT_LEAK'), false);

    console.log(`  ✓ Enrutamiento Evento x Canal x Destinatario, extensibilidad, pruebas y auditoría verificados (${mem.state.historial.length} registros en historial)`);
    console.log('\n=== TODAS LAS PRUEBAS DE FASE 1 PASARON EXITOSAMENTE (100% OK) ===\n');
}

runTests().catch(err => {
    console.error('\n❌ FALLO EN PRUEBAS FASE 1:', err);
    process.exit(1);
});
