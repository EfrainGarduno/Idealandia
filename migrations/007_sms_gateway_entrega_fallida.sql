-- =============================================================================
-- Migración 007: Diagnóstico de entrega fallida en cola Gateway (Fase 10.4, C1)
-- Idealandia — Aditiva, idempotente y compatible con MySQL 8.0 InnoDB utf8mb4
--
-- REQUISITOS DE EJECUCIÓN:
--  1. Ejecutar sobre UNA ÚNICA conexión/sesión MySQL dedicada (variables @* y PREPARE/EXECUTE),
--     p. ej. ejecutarMigracion007EnConexion.
--  2. NO EJECUTAR SIN AUTORIZACIÓN EXPRESA.
--  3. Debe aplicarse ANTES de desplegar el código Fase 10.4 que reporta
--     ENTREGA_FALLIDA (ese código escribe estas columnas).
--  4. No crea ningún estado nuevo de cola: la cola conserva ENVIADO y solo
--     registra el diagnóstico de entrega fallida (entrega_fallida_at /
--     entrega_fallida_error_codigo). No toca dispositivos, permisos,
--     autorizaciones ni datos históricos.
--
-- CONTRATO UTC: entrega_fallida_at es DATETIME literal en UTC, escrito con
-- UTC_TIMESTAMP() (mismo contrato que entregado_at en 002).
-- =============================================================================

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_cola' AND COLUMN_NAME = 'entrega_fallida_at');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_cola ADD COLUMN entrega_fallida_at DATETIME NULL AFTER entregado_at', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;

SET @col_exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_cola' AND COLUMN_NAME = 'entrega_fallida_error_codigo');
SET @sql_stmt := IF(@col_exists = 0, 'ALTER TABLE sms_gateway_cola ADD COLUMN entrega_fallida_error_codigo VARCHAR(80) NULL AFTER entrega_fallida_at', 'SELECT 1');
PREPARE s FROM @sql_stmt;
EXECUTE s;
DEALLOCATE PREPARE s;
