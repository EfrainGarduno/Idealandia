-- Migración 005: Autorización temporal de despacho y coordinación transaccional con revocación
-- Idempotente y compatible con MySQL 8.0.41
-- NO EJECUTAR SIN AUTORIZACIÓN EXPRESA

SET @col_exists := (
    SELECT COUNT(*)
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'sms_gateway_dispositivos'
      AND COLUMN_NAME = 'auth_generation'
);

SET @ddl_stmt := IF(
    @col_exists = 0,
    'ALTER TABLE sms_gateway_dispositivos ADD COLUMN auth_generation INT NOT NULL DEFAULT 1 AFTER send_sms_concedido',
    'SELECT 1'
);

PREPARE stmt FROM @ddl_stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS sms_gateway_dispatch_authorizations (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    auth_token_hash CHAR(64) NOT NULL,
    dispositivo_id INT UNSIGNED NOT NULL,
    device_uuid VARCHAR(64) NOT NULL,
    mensaje_uuid VARCHAR(64) NOT NULL,
    secret_version INT NOT NULL,
    sim_identity_epoch INT NOT NULL,
    auth_generation INT NOT NULL,
    estado ENUM('ISSUED', 'COMMITTED', 'COMPLETED', 'UNCERTAIN', 'REVOKED', 'EXPIRED') NOT NULL DEFAULT 'ISSUED',
    expires_at DATETIME NOT NULL,
    committed_at DATETIME NULL,
    resolved_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uk_auth_token_hash (auth_token_hash),
    KEY idx_disp_estado (dispositivo_id, estado),
    KEY idx_msg_uuid (mensaje_uuid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
