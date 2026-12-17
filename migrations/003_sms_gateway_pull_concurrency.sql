-- =============================================================================
-- Migración 003: Índices de concurrencia para pullMensajes y reconciliación
-- Gateway SMS Android (Fase 3A - Base de Datos OCI / MySQL 8.0 InnoDB)
--
-- NOTA: Migración estrictamente aditiva e idempotente.
--  - NO elimina ni reemplaza índices existentes de migrations/002_sms_gateway.sql.
--  - NO modifica columnas, tipos de datos, ENUMs, claves foráneas ni permisos RBAC.
--  - IMPORTANTE: Los bloques SET @idx_* / PREPARE / EXECUTE requieren ejecutarse
--    sobre UNA ÚNICA conexión/sesión MySQL (cliente mysql o conexión dedicada),
--    nunca distribuidos entre múltiples conexiones de un pool.
-- =============================================================================

-- 1. Índice de ordenamiento de candidatos: (estado, prioridad, id)
--    Consulta objetivo (Paso 1 de pullMensajes - snapshot sin bloqueo):
--      SELECT id, prioridad FROM sms_gateway_cola
--      WHERE estado = 'PENDIENTE' ... [paginación por (prioridad, id)]
--      ORDER BY prioridad ASC, id ASC LIMIT ?
--    Objetivo: permitir recorrido B-Tree ordenado por (prioridad, id) dentro de
--    estado = 'PENDIENTE' evitando `Using filesort` y soportando paginación por cursor.
SET @idx_pull_order_exists := (
    SELECT COUNT(*)
    FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'sms_gateway_cola'
      AND INDEX_NAME = 'idx_sms_cola_pull_order'
);
SET @sql_add_idx_pull_order := IF(
    @idx_pull_order_exists = 0,
    'ALTER TABLE sms_gateway_cola ADD INDEX idx_sms_cola_pull_order (estado, prioridad, id)',
    'SELECT 1'
);
PREPARE stmt_add_idx_pull_order FROM @sql_add_idx_pull_order;
EXECUTE stmt_add_idx_pull_order;
DEALLOCATE PREPARE stmt_add_idx_pull_order;

-- 2. Índice de expiración de mensajes pendientes: (estado, expires_at, id)
--    Consulta objetivo (reconciliarLeasesYExpirados - pendientes caducados):
--      SELECT id, mensaje_uuid, historial_id FROM sms_gateway_cola
--      WHERE estado = 'PENDIENTE' AND expires_at <= UTC_TIMESTAMP()
--      ORDER BY id ASC FOR UPDATE SKIP LOCKED
--    Objetivo: habilitar `range` scan sobre (estado, expires_at) sin escanear
--    ni bloquear filas PENDIENTE aún vigentes (en 002 `next_retry_at` impedía usar `expires_at`).
SET @idx_pending_exp_exists := (
    SELECT COUNT(*)
    FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'sms_gateway_cola'
      AND INDEX_NAME = 'idx_sms_cola_pending_exp'
);
SET @sql_add_idx_pending_exp := IF(
    @idx_pending_exp_exists = 0,
    'ALTER TABLE sms_gateway_cola ADD INDEX idx_sms_cola_pending_exp (estado, expires_at, id)',
    'SELECT 1'
);
PREPARE stmt_add_idx_pending_exp FROM @sql_add_idx_pending_exp;
EXECUTE stmt_add_idx_pending_exp;
DEALLOCATE PREPARE stmt_add_idx_pending_exp;

-- 3. Índice de expiración de leases: (estado, lease_expires_at, id)
--    Consultas objetivo (reconciliarLeasesYExpirados - RECIBIDO y EN_PROCESO vencidos):
--      SELECT ... FROM sms_gateway_cola
--      WHERE estado = 'RECIBIDO' AND lease_expires_at <= UTC_TIMESTAMP()
--      ORDER BY id ASC FOR UPDATE SKIP LOCKED
--      y equivalente para estado = 'EN_PROCESO'
--    Objetivo: habilitar `range` scan estricto sobre (estado, lease_expires_at) e incluir `id`
--    sin eliminar idx_sms_cola_lease existente.
SET @idx_lease_exp_exists := (
    SELECT COUNT(*)
    FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'sms_gateway_cola'
      AND INDEX_NAME = 'idx_sms_cola_lease_exp'
);
SET @sql_add_idx_lease_exp := IF(
    @idx_lease_exp_exists = 0,
    'ALTER TABLE sms_gateway_cola ADD INDEX idx_sms_cola_lease_exp (estado, lease_expires_at, id)',
    'SELECT 1'
);
PREPARE stmt_add_idx_lease_exp FROM @sql_add_idx_lease_exp;
EXECUTE stmt_add_idx_lease_exp;
DEALLOCATE PREPARE stmt_add_idx_lease_exp;
