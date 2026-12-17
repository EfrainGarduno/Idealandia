-- =============================================================================
-- Migración 008: Rotación de secretos del dispositivo en dos fases (Fase 10.6, B)
-- Idealandia — Aditiva, idempotente y compatible con MySQL 8.0 InnoDB utf8mb4
--
-- REQUISITOS DE EJECUCIÓN:
--  1. Ejecutar sobre UNA ÚNICA conexión/sesión MySQL dedicada (variables @* y PREPARE/EXECUTE),
--     p. ej. ejecutarMigracion008EnConexion.
--  2. NO EJECUTAR SIN AUTORIZACIÓN EXPRESA.
--  3. Debe aplicarse ANTES de desplegar el código Fase 10.6B que prepara/
--     confirma rotaciones (ese código escribe estas columnas).
--  4. Las columnas secret_*_pendientes guardan SOLO el hash SHA-256 del
--     secreto propuesto (nunca el secreto en claro), su prefijo no sensible,
--     la versión propuesta y su expiración (TTL 10 minutos). rotacion_*
--     registra la última operación confirmada para hacer idempotente la
--     re-confirmación tras una pérdida de respuesta. No toca la cola,
--     permisos, autorizaciones ni datos históricos.
--
-- CONTRATO UTC: secret_pendiente_expira_at y rotacion_confirmada_at son
-- DATETIME literales en UTC, escritos con UTC_TIMESTAMP() (mismo contrato
-- que entregado_at en 002).
-- =============================================================================

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'secret_hash_pendiente');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN secret_hash_pendiente CHAR(64) NULL AFTER secret_version', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'secret_prefix_pendiente');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN secret_prefix_pendiente VARCHAR(16) NULL AFTER secret_hash_pendiente', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'secret_version_pendiente');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN secret_version_pendiente INT UNSIGNED NULL AFTER secret_prefix_pendiente', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'secret_pendiente_expira_at');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN secret_pendiente_expira_at DATETIME NULL AFTER secret_version_pendiente', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'rotacion_operacion_id');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN rotacion_operacion_id CHAR(36) NULL AFTER secret_pendiente_expira_at', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'rotacion_version_confirmada');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN rotacion_version_confirmada INT UNSIGNED NULL AFTER rotacion_operacion_id', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'rotacion_confirmada_at');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN rotacion_confirmada_at DATETIME NULL AFTER rotacion_version_confirmada', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;
