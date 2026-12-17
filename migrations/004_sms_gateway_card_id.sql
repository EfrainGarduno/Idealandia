-- =============================================================================
-- Migración 004: Identidad SIM mediante Android cardId y separación Observada vs Autorizada
-- Idealandia — Aditiva, idempotente y compatible con MySQL 8.0 InnoDB utf8mb4
--
-- REQUISITOS DE EJECUCIÓN:
--  1. Ejecutar sobre UNA ÚNICA conexión/sesión MySQL dedicada (variables @* y PREPARE/EXECUTE).
--  2. Ejecutar únicamente dentro de ventana controlada (Gateway y backend antiguo detenidos).
--  3. Nunca degradar dispositivos CARD_ID ni reiniciar sim_identity_epoch en reejecuciones.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Columnas de Identidad AUTORIZADA en sms_gateway_dispositivos (Grupo A)
-- -----------------------------------------------------------------------------
SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'sim_identity_mode');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN sim_identity_mode ENUM(''UNVERIFIED'', ''ICCID'', ''CARD_ID'') NOT NULL DEFAULT ''UNVERIFIED'' AFTER sim_validada_at', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'sim_card_id');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN sim_card_id INT NULL AFTER sim_identity_mode', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'sim_is_embedded');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN sim_is_embedded TINYINT(1) NULL AFTER sim_card_id', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'sim_mcc');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN sim_mcc VARCHAR(4) NULL AFTER sim_mcc_mnc', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'sim_mnc');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN sim_mnc VARCHAR(4) NULL AFTER sim_mcc', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'sim_identity_epoch');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN sim_identity_epoch INT UNSIGNED NOT NULL DEFAULT 0 AFTER sim_is_embedded', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'requires_revalidation');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN requires_revalidation TINYINT(1) NOT NULL DEFAULT 0 AFTER sim_identity_epoch', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'last_sim_invalidation_code');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN last_sim_invalidation_code VARCHAR(80) NULL AFTER requires_revalidation', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'last_sim_invalidation_at');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN last_sim_invalidation_at DATETIME NULL AFTER last_sim_invalidation_code', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

-- -----------------------------------------------------------------------------
-- 2. Columnas de Identidad OBSERVADA en sms_gateway_dispositivos (Grupo B)
-- -----------------------------------------------------------------------------
SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_card_id');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_card_id INT NULL AFTER last_sim_invalidation_at', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_is_embedded');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_is_embedded TINYINT(1) NULL AFTER obs_sim_card_id', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_slot_index');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_slot_index TINYINT NULL AFTER obs_sim_is_embedded', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_carrier_id');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_carrier_id INT NULL AFTER obs_sim_slot_index', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_carrier');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_carrier VARCHAR(60) NULL AFTER obs_sim_carrier_id', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_display_name');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_display_name VARCHAR(60) NULL AFTER obs_sim_carrier', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_mcc');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_mcc VARCHAR(4) NULL AFTER obs_sim_display_name', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_mnc');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_mnc VARCHAR(4) NULL AFTER obs_sim_mcc', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_mcc_mnc');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_mcc_mnc VARCHAR(12) NULL AFTER obs_sim_mnc', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_sub_id');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_sub_id INT NULL AFTER obs_sim_mcc_mnc', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_iccid_hash');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_iccid_hash CHAR(64) NULL AFTER obs_sim_sub_id', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_iccid_accesible');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_iccid_accesible TINYINT(1) NOT NULL DEFAULT 0 AFTER obs_sim_iccid_hash', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_state');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_state VARCHAR(24) NULL AFTER obs_iccid_accesible', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND COLUMN_NAME = 'obs_sim_updated_at');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD COLUMN obs_sim_updated_at DATETIME NULL AFTER obs_sim_state', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

-- -----------------------------------------------------------------------------
-- 3. Época de identidad SIM en sms_gateway_cola e índice de modo
-- -----------------------------------------------------------------------------
SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_cola' AND COLUMN_NAME = 'claimed_sim_epoch');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_cola ADD COLUMN claimed_sim_epoch INT UNSIGNED NULL AFTER dispositivo_asignado_id', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @idx_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_dispositivos' AND INDEX_NAME = 'idx_sms_gw_identity_mode');
SET @sql_stmt := IF(@idx_exists = 0, 'ALTER TABLE sms_gateway_dispositivos ADD INDEX idx_sms_gw_identity_mode (sim_identity_mode, sim_validada, requires_revalidation)', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

-- -----------------------------------------------------------------------------
-- 4. Backfill idempotente protegido exclusivamente para históricos sin clasificar
--    Nunca degrada CARD_ID ni reinicia sim_identity_epoch ni inventa sim_is_embedded
-- -----------------------------------------------------------------------------
UPDATE sms_gateway_dispositivos
SET sim_identity_mode = 'ICCID',
    sim_identity_epoch = 1,
    sim_mcc = CASE WHEN sim_mcc IS NULL AND sim_mcc_mnc REGEXP '^[0-9]{5,6}$' THEN LEFT(sim_mcc_mnc, 3) ELSE sim_mcc END,
    sim_mnc = CASE WHEN sim_mnc IS NULL AND sim_mcc_mnc REGEXP '^[0-9]{5,6}$' THEN SUBSTRING(sim_mcc_mnc, 4) ELSE sim_mnc END
WHERE sim_identity_mode = 'UNVERIFIED'
  AND sim_identity_epoch = 0
  AND sim_card_id IS NULL
  AND requires_revalidation = 0
  AND iccid_accesible = 1
  AND sim_iccid_hash IS NOT NULL
  AND sim_iccid_hash REGEXP '^[a-fA-F0-9]{64}$'
  AND sim_validada = 1;

UPDATE sms_gateway_dispositivos
SET sim_validada = 0,
    requires_revalidation = 1,
    last_sim_invalidation_code = 'SIM_IDENTITY_UNVERIFIED',
    last_sim_invalidation_at = UTC_TIMESTAMP()
WHERE sim_identity_mode = 'UNVERIFIED'
  AND sim_identity_epoch = 0
  AND sim_card_id IS NULL
  AND requires_revalidation = 0
  AND sim_validada = 1
  AND (iccid_accesible <> 1 OR sim_iccid_hash IS NULL OR sim_iccid_hash NOT REGEXP '^[a-fA-F0-9]{64}$');
