-- Migración 006: Persistencia durable del secreto pendiente de enrolamiento (Fase 9.2, R3)
-- Idealandia — Aditiva e idempotente, compatible con MySQL 8.0 InnoDB utf8mb4
--
-- REQUISITOS DE EJECUCIÓN:
--  1. Ejecutar sobre UNA ÚNICA conexión/sesión MySQL dedicada (convención del proyecto
--     para migraciones con variables/PREPARE, p. ej. ejecutarMigracion006EnConexion).
--  2. NO EJECUTAR SIN AUTORIZACIÓN EXPRESA.
--  3. No modifica dispositivos existentes, secret_hash, permisos RBAC ni autorizaciones.
--
-- CONTRATO UTC: expires_at es DATETIME literal en UTC, escrito con
-- DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND) y comparado contra UTC_TIMESTAMP()
-- en SQL (mismo contrato que enrollment_expires_at en 002). Solo se persiste el
-- HASH SHA-256 del secreto pendiente; jamás el secreto original.

CREATE TABLE IF NOT EXISTS sms_gateway_enrolamientos_pendientes (
    dispositivo_id INT UNSIGNED NOT NULL,
    secret_hash CHAR(64) NOT NULL,
    secret_prefix VARCHAR(16) NOT NULL,
    secret_version INT UNSIGNED NOT NULL,
    expires_at DATETIME NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (dispositivo_id),
    CONSTRAINT fk_sms_gw_enrol_pend_dispositivo FOREIGN KEY (dispositivo_id)
        REFERENCES sms_gateway_dispositivos(id) ON DELETE CASCADE,
    INDEX idx_sms_gw_enrol_pend_expires (expires_at, dispositivo_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
