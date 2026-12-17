-- =============================================================================
-- Migración 002: Gateway SMS Android (Fase 3A - Base de Datos OCI)
-- Idealandia — Aditiva, idempotente y compatible con MySQL 8.0 InnoDB utf8mb4
--
-- NOTA: No modifica ni elimina tablas existentes de usuarios, roles,
-- notificaciones existentes ni historial previo. Preserva datos actuales.
-- IMPORTANTE: Los bloques SET @col_* / PREPARE / EXECUTE requieren ejecutarse
-- sobre UNA ÚNICA conexión/sesión MySQL (p. ej. cliente mysql o conn.query dedicado),
-- nunca distribuidos entre múltiples conexiones de un pool.
--
-- CONTRATO UTC (ALTO-1 / dateStrings: true):
--  1. Todas las columnas DATETIME de Gateway (expires_at, lease_expires_at,
--     next_retry_at, dispatch_authorized_until, enrollment_expires_at,
--     sim_validada_at, ultimo_heartbeat_at, revoked_at, recibido_at,
--     en_proceso_at, enviado_at, entregado_at) almacenan tiempo literal en UTC
--     escrito y comparado exclusivamente con UTC_TIMESTAMP().
--  2. Dado que server.js crea el pool con timezone=DB_TIMEZONE (-06:00) y
--     dateStrings:true, MySQL devuelve las DATETIME sin sufijo 'Z'; las APIs
--     del Gateway normalizan las salidas a ISO-8601 UTC (...Z). En paralelo,
--     las columnas TIMESTAMP (created_at, updated_at) guardan instante UTC
--     interno y se proyectan explícitamente a UTC cuando se serializan en el Gateway.
-- =============================================================================

-- 1. Ampliación de notificaciones_historial para ciclo asíncrono del Gateway
ALTER TABLE notificaciones_historial
    MODIFY COLUMN estado ENUM('PENDIENTE', 'RECIBIDO', 'EN_PROCESO', 'ENVIADO', 'ENTREGADO', 'ERROR', 'OMITIDO') NOT NULL;

SET @col_gw_exists := (
    SELECT COUNT(*)
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'notificaciones_historial'
      AND COLUMN_NAME = 'gateway_dispositivo_id'
);
SET @sql_add_gw := IF(
    @col_gw_exists = 0,
    'ALTER TABLE notificaciones_historial ADD COLUMN gateway_dispositivo_id INT UNSIGNED NULL AFTER provider_message_id',
    'SELECT 1'
);
PREPARE stmt_add_gw FROM @sql_add_gw;
EXECUTE stmt_add_gw;
DEALLOCATE PREPARE stmt_add_gw;

SET @col_ent_exists := (
    SELECT COUNT(*)
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'notificaciones_historial'
      AND COLUMN_NAME = 'entregado_at'
);
SET @sql_add_ent := IF(
    @col_ent_exists = 0,
    'ALTER TABLE notificaciones_historial ADD COLUMN entregado_at DATETIME NULL AFTER duracion_ms',
    'SELECT 1'
);
PREPARE stmt_add_ent FROM @sql_add_ent;
EXECUTE stmt_add_ent;
DEALLOCATE PREPARE stmt_add_ent;

-- 2. Dispositivos Gateway SMS autorizados (autenticación independiente de JWT)
CREATE TABLE IF NOT EXISTS sms_gateway_dispositivos (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    device_uuid CHAR(36) NOT NULL,
    nombre VARCHAR(100) NOT NULL,
    estado ENUM('PENDIENTE_ENROLAMIENTO', 'ACTIVO', 'PAUSADO', 'REVOCADO') NOT NULL DEFAULT 'PENDIENTE_ENROLAMIENTO',
    secret_hash CHAR(64) NULL,
    secret_prefix VARCHAR(16) NULL,
    secret_version INT UNSIGNED NOT NULL DEFAULT 1,
    enrollment_token_hash CHAR(64) NULL,
    enrollment_expires_at DATETIME NULL,
    fcm_token VARCHAR(512) NULL,
    modelo VARCHAR(80) NULL,
    android_version VARCHAR(32) NULL,
    oneui_version VARCHAR(32) NULL,
    app_version VARCHAR(40) NULL,
    sim_slot_index TINYINT NULL,
    sim_carrier_id INT NULL,
    sim_carrier VARCHAR(60) NULL,
    sim_display_name VARCHAR(60) NULL,
    sim_mcc_mnc VARCHAR(12) NULL,
    sim_iccid_hash CHAR(64) NULL,
    iccid_accesible TINYINT(1) NOT NULL DEFAULT 0,
    sim_sub_id_actual INT NULL,
    sim_validada TINYINT(1) NOT NULL DEFAULT 0,
    sim_validada_at DATETIME NULL,
    send_sms_concedido TINYINT(1) NOT NULL DEFAULT 0,
    read_phone_state_concedido TINYINT(1) NOT NULL DEFAULT 0,
    ecm_desbloqueado TINYINT(1) NOT NULL DEFAULT 0,
    bateria_sin_restricciones TINYINT(1) NOT NULL DEFAULT 0,
    ultimo_heartbeat_at DATETIME NULL,
    dispatch_authorized_until DATETIME NULL,
    created_by BIGINT UNSIGNED NULL,
    revoked_by BIGINT UNSIGNED NULL,
    revoked_at DATETIME NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_sms_gw_device_uuid (device_uuid),
    INDEX idx_sms_gw_estado_sim (estado, sim_validada),
    INDEX idx_sms_gw_heartbeat (ultimo_heartbeat_at),
    INDEX idx_sms_gw_enroll_hash (enrollment_token_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Cola persistente de solicitudes SMS con idempotencia, leases y UNCERTAIN_DISPATCH
CREATE TABLE IF NOT EXISTS sms_gateway_cola (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    mensaje_uuid CHAR(36) NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL,
    historial_id BIGINT UNSIGNED NULL,
    dispositivo_asignado_id INT UNSIGNED NULL,
    destinatario_e164 VARCHAR(32) NOT NULL,
    cuerpo_sms TEXT NOT NULL,
    estado ENUM('PENDIENTE', 'RECIBIDO', 'EN_PROCESO', 'ENVIADO', 'ENTREGADO', 'UNCERTAIN_DISPATCH', 'ERROR', 'EXPIRADO', 'CANCELADO') NOT NULL DEFAULT 'PENDIENTE',
    prioridad TINYINT NOT NULL DEFAULT 5,
    es_prueba TINYINT(1) NOT NULL DEFAULT 0,
    intentos TINYINT UNSIGNED NOT NULL DEFAULT 0,
    max_intentos TINYINT UNSIGNED NOT NULL DEFAULT 3,
    lease_token CHAR(36) NULL,
    lease_expires_at DATETIME NULL,
    next_retry_at DATETIME NULL,
    expires_at DATETIME NOT NULL,
    fcm_enviado_at DATETIME NULL,
    recibido_at DATETIME NULL,
    en_proceso_at DATETIME NULL,
    enviado_at DATETIME NULL,
    entregado_at DATETIME NULL,
    error_codigo VARCHAR(80) NULL,
    error_detalle TEXT NULL,
    sub_id_usado INT NULL,
    carrier_result_code INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_sms_cola_mensaje_uuid (mensaje_uuid),
    UNIQUE KEY uq_sms_cola_idempotency (idempotency_key),
    CONSTRAINT fk_sms_cola_dispositivo FOREIGN KEY (dispositivo_asignado_id)
        REFERENCES sms_gateway_dispositivos(id) ON DELETE SET NULL,
    INDEX idx_sms_cola_pull (estado, next_retry_at, expires_at, prioridad, id),
    INDEX idx_sms_cola_lease (estado, lease_expires_at),
    INDEX idx_sms_cola_historial (historial_id),
    INDEX idx_sms_cola_disp_estado (dispositivo_asignado_id, estado)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Auditoría inmutable de operaciones de seguridad y ciclo de vida Gateway
CREATE TABLE IF NOT EXISTS sms_gateway_auditoria (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    dispositivo_id INT UNSIGNED NULL,
    cola_id BIGINT UNSIGNED NULL,
    mensaje_uuid CHAR(36) NULL,
    evento_tipo VARCHAR(64) NOT NULL,
    actor_tipo ENUM('ADMIN', 'DISPOSITIVO', 'SISTEMA') NOT NULL,
    actor_id VARCHAR(64) NULL,
    detalle JSON NULL,
    ip_origen VARCHAR(45) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_sms_aud_fecha (created_at DESC),
    INDEX idx_sms_aud_disp (dispositivo_id, created_at DESC),
    INDEX idx_sms_aud_cola (cola_id, created_at DESC),
    INDEX idx_sms_aud_tipo (evento_tipo, created_at DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Permisos RBAC idempotentes para administración del Gateway SMS
INSERT IGNORE INTO permisos (codigo, nombre, descripcion, activo) VALUES
('notificaciones.gateway.read', 'Consultar Gateway SMS', 'Permite consultar dispositivos Gateway SMS, estado SIM, latido, cola y auditoría.', 1),
('notificaciones.gateway.manage', 'Administrar Gateway SMS', 'Permite registrar, validar SIM, pausar, rotar credenciales, revocar dispositivos y gestionar la cola SMS.', 1);

INSERT IGNORE INTO funcionalidad_permisos (funcionalidad_id, permiso_id)
SELECT f.id, p.id
FROM funcionalidades f
JOIN permisos p ON p.codigo IN (
    'notificaciones.gateway.read',
    'notificaciones.gateway.manage'
)
WHERE LOWER(f.codigo) = 'administracion';

INSERT IGNORE INTO rol_permisos (rol_id, permiso_id)
SELECT r.id, p.id
FROM roles r
JOIN permisos p ON p.codigo IN (
    'notificaciones.gateway.read',
    'notificaciones.gateway.manage'
)
WHERE LOWER(r.nombre) = 'administrador';
