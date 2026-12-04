-- =============================================================================
-- Migración 001: Sistema de Notificaciones Multicanal (Fase 1 - Base de Datos)
-- Idealandia — NO destructiva, idempotente y compatible con MySQL InnoDB utf8mb4
--
-- NOTA: No modifica ni elimina tablas existentes de usuarios, roles,
-- asociados, contacto, pensiones, finanzas o ideas.
-- =============================================================================

-- 1. Catálogo extensible de eventos de negocio notificables
CREATE TABLE IF NOT EXISTS notificaciones_eventos (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    codigo VARCHAR(80) NOT NULL,
    nombre VARCHAR(150) NOT NULL,
    descripcion VARCHAR(255) NULL,
    variables_disponibles JSON NOT NULL,
    activo TINYINT(1) NOT NULL DEFAULT 1,
    es_sistema TINYINT(1) NOT NULL DEFAULT 1,
    orden INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_notif_evento_codigo (codigo),
    INDEX idx_notif_eventos_activo (activo, orden)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Configuración por Evento x Canal (matriz Evento | WhatsApp | SMS | Correo)
CREATE TABLE IF NOT EXISTS notificaciones_evento_canales (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    evento_id INT UNSIGNED NOT NULL,
    canal ENUM('whatsapp', 'sms', 'email') NOT NULL,
    activo TINYINT(1) NOT NULL DEFAULT 0,
    updated_by BIGINT UNSIGNED NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_notif_ec_evento FOREIGN KEY (evento_id)
        REFERENCES notificaciones_eventos(id) ON DELETE CASCADE,
    UNIQUE KEY uq_notif_evento_canal (evento_id, canal),
    INDEX idx_notif_ec_activo (canal, activo)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Catálogo de destinatarios administrativos por canal
--    Si recibe_todos_eventos = 1, aplica a todos los eventos (incluyendo futuros)
--    salvo exclusión explícita (activo = 0) en notificaciones_evento_destinatarios.
--    Si recibe_todos_eventos = 0, solo recibe eventos vinculados con activo = 1.
CREATE TABLE IF NOT EXISTS notificaciones_destinatarios (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    canal ENUM('whatsapp', 'sms', 'email') NOT NULL,
    nombre_etiqueta VARCHAR(120) NOT NULL,
    destino VARCHAR(191) NOT NULL,
    recibe_todos_eventos TINYINT(1) NOT NULL DEFAULT 0,
    activo TINYINT(1) NOT NULL DEFAULT 1,
    notas VARCHAR(255) NULL,
    created_by BIGINT UNSIGNED NULL,
    updated_by BIGINT UNSIGNED NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_notif_dest_canal_destino (canal, destino),
    INDEX idx_notif_dest_canal_activo (canal, activo)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Relación N:M Evento <-> Destinatario (suscripción granular por evento)
CREATE TABLE IF NOT EXISTS notificaciones_evento_destinatarios (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    evento_id INT UNSIGNED NOT NULL,
    destinatario_id INT UNSIGNED NOT NULL,
    activo TINYINT(1) NOT NULL DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_notif_ed_evento FOREIGN KEY (evento_id)
        REFERENCES notificaciones_eventos(id) ON DELETE CASCADE,
    CONSTRAINT fk_notif_ed_destinatario FOREIGN KEY (destinatario_id)
        REFERENCES notificaciones_destinatarios(id) ON DELETE CASCADE,
    UNIQUE KEY uq_notif_evento_destinatario (evento_id, destinatario_id),
    INDEX idx_notif_ed_destinatario (destinatario_id, activo)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Plantillas de mensajes desacopladas por Evento x Canal
CREATE TABLE IF NOT EXISTS notificaciones_plantillas (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    evento_id INT UNSIGNED NOT NULL,
    canal ENUM('whatsapp', 'sms', 'email') NOT NULL,
    asunto VARCHAR(200) NULL,
    cuerpo TEXT NOT NULL,
    cuerpo_html TEXT NULL,
    whatsapp_template_name VARCHAR(120) NULL,
    whatsapp_template_lang VARCHAR(20) NOT NULL DEFAULT 'es_MX',
    whatsapp_template_vars JSON NULL,
    activo TINYINT(1) NOT NULL DEFAULT 1,
    version INT UNSIGNED NOT NULL DEFAULT 1,
    updated_by BIGINT UNSIGNED NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_notif_tpl_evento FOREIGN KEY (evento_id)
        REFERENCES notificaciones_eventos(id) ON DELETE CASCADE,
    UNIQUE KEY uq_notif_tpl_evento_canal (evento_id, canal)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. Bitácora / Auditoría de envíos (conserva snapshot aunque cambie configuración)
CREATE TABLE IF NOT EXISTS notificaciones_historial (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    evento_id INT UNSIGNED NULL,
    evento_codigo VARCHAR(80) NOT NULL,
    canal ENUM('whatsapp', 'sms', 'email') NOT NULL,
    destinatario_id INT UNSIGNED NULL,
    destinatario_nombre VARCHAR(120) NULL,
    destinatario_destino VARCHAR(191) NOT NULL,
    es_prueba TINYINT(1) NOT NULL DEFAULT 0,
    estado ENUM('PENDIENTE', 'ENVIADO', 'ERROR', 'OMITIDO') NOT NULL,
    proveedor VARCHAR(60) NULL,
    provider_message_id VARCHAR(191) NULL,
    asunto_renderizado VARCHAR(200) NULL,
    mensaje_resumen VARCHAR(500) NULL,
    error_codigo VARCHAR(80) NULL,
    detalle_respuesta TEXT NULL,
    payload_contexto JSON NULL,
    usuario_disparador_id BIGINT UNSIGNED NULL,
    duracion_ms INT UNSIGNED NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_notif_hist_fecha (created_at DESC),
    INDEX idx_notif_hist_evento_canal (evento_codigo, canal, created_at DESC),
    INDEX idx_notif_hist_estado (estado, created_at DESC),
    INDEX idx_notif_hist_dest (destinatario_id, created_at DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- =============================================================================
-- Seeds iniciales (idempotentes: INSERT IGNORE conserva cambios administrativos)
-- =============================================================================

-- A. Catálogo inicial de 6 eventos
INSERT IGNORE INTO notificaciones_eventos (codigo, nombre, descripcion, variables_disponibles, activo, es_sistema, orden) VALUES
('usuario_registrado', 'Nuevo usuario registrado', 'Se dispara cuando un usuario estándar concluye su registro en Idealandia.', '["usuario","nombre","email","telefono","fecha"]', 1, 1, 1),
('contacto_recibido', 'Contacto recibido', 'Se dispara cuando un visitante envía el formulario de contacto.', '["nombre","email","telefono","mensaje","fecha"]', 1, 1, 2),
('asociado_solicitud_nueva', 'Nueva solicitud de Asociado', 'Se dispara cuando se registra una nueva solicitud de Asociado.', '["solicitud_id","usuario","nombre","email","telefono","servicio","descripcion","fecha"]', 1, 1, 3),
('asociado_autorizado', 'Asociado autorizado', 'Se dispara cuando un administrador autoriza una solicitud de Asociado.', '["solicitud_id","nombre","email","revisor","fecha"]', 1, 1, 4),
('asociado_rechazado', 'Asociado rechazado', 'Se dispara cuando un administrador rechaza una solicitud de Asociado.', '["solicitud_id","nombre","email","observaciones","revisor","fecha"]', 1, 1, 5),
('asociado_mas_informacion', 'Solicitud de más información de Asociado', 'Se dispara cuando un administrador solicita más información a un candidato.', '["solicitud_id","nombre","email","observaciones","revisor","fecha"]', 1, 1, 6);

-- B. Matriz inicial Evento x Canal (inicia en activo = 0 para activación controlada desde consola)
INSERT IGNORE INTO notificaciones_evento_canales (evento_id, canal, activo)
SELECT e.id, c.canal, 0
FROM notificaciones_eventos e
CROSS JOIN (
    SELECT 'whatsapp' AS canal
    UNION ALL SELECT 'sms'
    UNION ALL SELECT 'email'
) c
WHERE e.codigo IN (
    'usuario_registrado',
    'contacto_recibido',
    'asociado_solicitud_nueva',
    'asociado_autorizado',
    'asociado_rechazado',
    'asociado_mas_informacion'
);

-- C. Plantillas iniciales desacopladas por Evento x Canal
-- C.1 usuario_registrado
INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'email', 'Nuevo usuario registrado: {{usuario}} — Idealandia',
'Nuevo usuario registrado en Idealandia\n\nUsuario: {{usuario}}\nNombre: {{nombre}}\nCorreo: {{email}}\nTeléfono: {{telefono}}\nFecha: {{fecha}}',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'usuario_registrado';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_name, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'whatsapp', NULL,
'🆕 Nuevo usuario registrado en Idealandia\nUsuario: {{usuario}}\nNombre: {{nombre}}\nCorreo: {{email}}\nTeléfono: {{telefono}}\nFecha: {{fecha}}',
'idealandia_usuario_registrado', 'es_MX', '["usuario","nombre","email","telefono","fecha"]'
FROM notificaciones_eventos WHERE codigo = 'usuario_registrado';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'sms', NULL,
'Idealandia: Nuevo usuario {{usuario}} ({{nombre}}). Correo: {{email}}.',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'usuario_registrado';

-- C.2 contacto_recibido
INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'email', 'Nuevo contacto recibido de {{nombre}} — Idealandia',
'Se ha recibido un nuevo mensaje de contacto en Idealandia\n\nNombre: {{nombre}}\nCorreo: {{email}}\nTeléfono: {{telefono}}\nFecha: {{fecha}}\n\nMensaje:\n{{mensaje}}',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'contacto_recibido';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_name, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'whatsapp', NULL,
'📩 Nuevo contacto recibido en Idealandia\nNombre: {{nombre}}\nCorreo: {{email}}\nTeléfono: {{telefono}}\nMensaje: {{mensaje}}\nFecha: {{fecha}}',
'idealandia_contacto_recibido', 'es_MX', '["nombre","email","telefono","mensaje","fecha"]'
FROM notificaciones_eventos WHERE codigo = 'contacto_recibido';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'sms', NULL,
'Idealandia Contacto: {{nombre}} ({{email}} / {{telefono}}).',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'contacto_recibido';

-- C.3 asociado_solicitud_nueva
INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'email', 'Nueva solicitud de Asociado #{{solicitud_id}}: {{nombre}} — Idealandia',
'Nueva solicitud de Asociado recibida\n\nSolicitud ID: {{solicitud_id}}\nUsuario: {{usuario}}\nNombre: {{nombre}}\nCorreo: {{email}}\nTeléfono: {{telefono}}\nServicio: {{servicio}}\nDescripción: {{descripcion}}\nFecha: {{fecha}}',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'asociado_solicitud_nueva';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_name, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'whatsapp', NULL,
'🤝 Nueva solicitud de Asociado (#{{solicitud_id}})\nNombre: {{nombre}}\nUsuario: {{usuario}}\nServicio: {{servicio}}\nDescripción: {{descripcion}}\nCorreo: {{email}}\nTeléfono: {{telefono}}\nFecha: {{fecha}}',
'idealandia_asociado_nueva', 'es_MX', '["solicitud_id","nombre","usuario","servicio","descripcion","email","telefono","fecha"]'
FROM notificaciones_eventos WHERE codigo = 'asociado_solicitud_nueva';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'sms', NULL,
'Idealandia: Nueva solicitud de Asociado #{{solicitud_id}} de {{nombre}} ({{servicio}}).',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'asociado_solicitud_nueva';

-- C.4 asociado_autorizado
INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'email', 'Asociado autorizado #{{solicitud_id}}: {{nombre}} — Idealandia',
'Una solicitud de Asociado fue autorizada\n\nSolicitud ID: {{solicitud_id}}\nNombre: {{nombre}}\nCorreo: {{email}}\nAutorizó: {{revisor}}\nFecha: {{fecha}}',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'asociado_autorizado';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_name, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'whatsapp', NULL,
'✅ Asociado autorizado (#{{solicitud_id}})\nNombre: {{nombre}}\nCorreo: {{email}}\nAutorizó: {{revisor}}\nFecha: {{fecha}}',
'idealandia_asociado_autorizado', 'es_MX', '["solicitud_id","nombre","email","revisor","fecha"]'
FROM notificaciones_eventos WHERE codigo = 'asociado_autorizado';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'sms', NULL,
'Idealandia: Asociado #{{solicitud_id}} ({{nombre}}) autorizado por {{revisor}}.',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'asociado_autorizado';

-- C.5 asociado_rechazado
INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'email', 'Asociado rechazado #{{solicitud_id}}: {{nombre}} — Idealandia',
'Una solicitud de Asociado fue rechazada\n\nSolicitud ID: {{solicitud_id}}\nNombre: {{nombre}}\nCorreo: {{email}}\nRevisor: {{revisor}}\nObservaciones: {{observaciones}}\nFecha: {{fecha}}',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'asociado_rechazado';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_name, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'whatsapp', NULL,
'❌ Asociado rechazado (#{{solicitud_id}})\nNombre: {{nombre}}\nCorreo: {{email}}\nMotivo: {{observaciones}}\nRevisor: {{revisor}}\nFecha: {{fecha}}',
'idealandia_asociado_rechazado', 'es_MX', '["solicitud_id","nombre","email","observaciones","revisor","fecha"]'
FROM notificaciones_eventos WHERE codigo = 'asociado_rechazado';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'sms', NULL,
'Idealandia: Asociado #{{solicitud_id}} ({{nombre}}) rechazado.',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'asociado_rechazado';

-- C.6 asociado_mas_informacion
INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'email', 'Más información solicitada a Asociado #{{solicitud_id}}: {{nombre}} — Idealandia',
'Se solicitó información adicional a una solicitud de Asociado\n\nSolicitud ID: {{solicitud_id}}\nNombre: {{nombre}}\nCorreo: {{email}}\nRevisor: {{revisor}}\nObservaciones: {{observaciones}}\nFecha: {{fecha}}',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'asociado_mas_informacion';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_name, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'whatsapp', NULL,
'ℹ️ Solicitud de más información a Asociado (#{{solicitud_id}})\nNombre: {{nombre}}\nCorreo: {{email}}\nDetalle: {{observaciones}}\nRevisor: {{revisor}}\nFecha: {{fecha}}',
'idealandia_asociado_mas_info', 'es_MX', '["solicitud_id","nombre","email","observaciones","revisor","fecha"]'
FROM notificaciones_eventos WHERE codigo = 'asociado_mas_informacion';

INSERT IGNORE INTO notificaciones_plantillas (evento_id, canal, asunto, cuerpo, whatsapp_template_lang, whatsapp_template_vars)
SELECT id, 'sms', NULL,
'Idealandia: Se pidió más información al Asociado #{{solicitud_id}} ({{nombre}}).',
'es_MX', NULL
FROM notificaciones_eventos WHERE codigo = 'asociado_mas_informacion';

-- D. Permisos RBAC iniciales para módulo de Notificaciones en Administración
INSERT IGNORE INTO permisos (codigo, nombre, descripcion, activo) VALUES
('notificaciones.read', 'Consultar Notificaciones', 'Permite visualizar eventos, canales, destinatarios, plantillas e historial de notificaciones.', 1),
('notificaciones.update', 'Configurar Notificaciones', 'Permite editar canales por evento, destinatarios, suscripciones y plantillas.', 1),
('notificaciones.test', 'Probar Notificaciones', 'Permite enviar mensajes de prueba desde Administración.', 1),
('notificaciones.logs', 'Consultar Historial de Notificaciones', 'Permite consultar la auditoría detallada de envíos y errores.', 1);

INSERT IGNORE INTO funcionalidad_permisos (funcionalidad_id, permiso_id)
SELECT f.id, p.id
FROM funcionalidades f
JOIN permisos p ON p.codigo IN (
    'notificaciones.read',
    'notificaciones.update',
    'notificaciones.test',
    'notificaciones.logs'
)
WHERE LOWER(f.codigo) = 'administracion';

INSERT IGNORE INTO rol_permisos (rol_id, permiso_id)
SELECT r.id, p.id
FROM roles r
JOIN permisos p ON p.codigo IN (
    'notificaciones.read',
    'notificaciones.update',
    'notificaciones.test',
    'notificaciones.logs'
)
WHERE LOWER(r.nombre) = 'administrador';
