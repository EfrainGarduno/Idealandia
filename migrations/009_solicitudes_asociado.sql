-- =============================================================================
-- Migracion 009: Subsistema de Asociados (servicios + solicitudes + tokens)
-- Fase 10.8 — formaliza el esquema que server.js ya usa en produccion local
-- y que hasta aqui solo existia como fixture del harness F10.7 (ver
-- tests/fase10_8/Gateway_SMS_Fase10_8_Etapa0_Diagnostico.md).
--
-- REQUISITOS DE EJECUCION:
--  1. Ejecutar sobre UNA UNICA conexion/sesion MySQL dedicada, DESPUES de
--     000-008 (requiere usuarios de 000).
--  2. NO EJECUTAR SIN AUTORIZACION EXPRESA y solo en entornos autorizados.
--  3. Idempotente: CREATE TABLE IF NOT EXISTS + INSERT IGNORE. Sobre una
--     BD real que ya tenga las tablas es no-operativa (las respeta tal
--     cual; solo garantiza la fila contractual 999 si faltara).
--  4. Columnas derivadas sentencia a sentencia de server.js:
--     servicios (2257-2258), solicitudes_asociado (2140, 2466, 4847, 4950,
--     5050), historial_solicitudes_asociado (2147, 4755),
--     verificaciones_correo (2155, 2277; creado_en acreditado por
--     test_asociados_flow.js:301),
--     tokens_solicitud_asociado (2345, 5063).
--
-- DECISIONES:
--  - estatus VARCHAR(32) DEFAULT 'por_aprobar' (no ENUM: los valores
--    por_aprobar/mas_informacion/autorizado/rechazado viven como literales
--    en server.js sin DDL fuente; un ENUM divergiria del esquema real).
--  - token_hash CHAR(64): el hash SHA-256 hex y el token crudo hex miden 64.
--  - Catálogo: solo se siembra el contractual (999,'Otros'); los 8 servicios
--    reales de catalogo son dato operativo del propietario (no estan en el
--    repo) y deben sembrarse en una instalacion limpia antes de habilitar
--    registros de Asociado.
-- =============================================================================

CREATE TABLE IF NOT EXISTS servicios (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    nombre VARCHAR(150) NOT NULL,
    descripcion TEXT NULL,
    activo TINYINT(1) NOT NULL DEFAULT 1,
    PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO servicios (id, nombre, descripcion, activo)
VALUES (999, 'Otros', 'Servicio no listado en el catálogo', 1);

CREATE TABLE IF NOT EXISTS solicitudes_asociado (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    usuario_id BIGINT UNSIGNED NOT NULL,
    servicio_id INT UNSIGNED NOT NULL,
    descripcion_servicio TEXT NOT NULL,
    nombre_servicio_otro VARCHAR(150) NULL,
    estatus VARCHAR(32) NOT NULL DEFAULT 'por_aprobar',
    observaciones TEXT NULL,
    usuario_revisor_id BIGINT UNSIGNED NULL,
    fecha_solicitud DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    fecha_actualizacion DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_solicitudes_usuario (usuario_id),
    KEY idx_solicitudes_servicio (servicio_id),
    KEY idx_solicitudes_estatus_fecha (estatus, fecha_solicitud),
    CONSTRAINT fk_solicitudes_usuario FOREIGN KEY (usuario_id) REFERENCES usuarios (id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_solicitudes_servicio FOREIGN KEY (servicio_id) REFERENCES servicios (id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_solicitudes_revisor FOREIGN KEY (usuario_revisor_id) REFERENCES usuarios (id) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS historial_solicitudes_asociado (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    solicitud_id BIGINT UNSIGNED NOT NULL,
    estatus_anterior VARCHAR(32) NULL,
    estatus_nuevo VARCHAR(32) NOT NULL,
    usuario_id BIGINT UNSIGNED NULL,
    observaciones TEXT NULL,
    fecha DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_historial_solicitud_fecha (solicitud_id, fecha),
    CONSTRAINT fk_historial_solicitud FOREIGN KEY (solicitud_id) REFERENCES solicitudes_asociado (id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_historial_usuario FOREIGN KEY (usuario_id) REFERENCES usuarios (id) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS verificaciones_correo (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    usuario_id BIGINT UNSIGNED NOT NULL,
    token_hash CHAR(64) NOT NULL,
    expira_en DATETIME NOT NULL,
    usado TINYINT(1) NOT NULL DEFAULT 0,
    creado_en DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_verificaciones_usuario (usuario_id),
    KEY idx_verificaciones_token (token_hash),
    CONSTRAINT fk_verificaciones_usuario FOREIGN KEY (usuario_id) REFERENCES usuarios (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tokens_solicitud_asociado (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    solicitud_id BIGINT UNSIGNED NOT NULL,
    token_hash CHAR(64) NOT NULL,
    expira_en DATETIME NOT NULL,
    usado TINYINT(1) NOT NULL DEFAULT 0,
    creado_en DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_tokens_solicitud (solicitud_id),
    KEY idx_tokens_token (token_hash),
    CONSTRAINT fk_tokens_solicitud FOREIGN KEY (solicitud_id) REFERENCES solicitudes_asociado (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
