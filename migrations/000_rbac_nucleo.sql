-- =============================================================================
-- Migracion 000: Nucleo RBAC de Idealandia (tablas + catalogos iniciales)
-- Fase 10.7 Etapa 5.1 — implementacion del diseno consolidado RBAC-0D
-- (Gateway_SMS_RBAC_0B_diseno_definitivo.md S6/S8/S9, revisado en 0C y 0D).
--
-- REQUISITOS DE EJECUCION:
--  1. Ejecutar sobre UNA UNICA conexion/sesion MySQL dedicada, ANTES que
--     las migraciones 001-008 (001/002 insertan en permisos y enlazan
--     rol_permisos/funcionalidad_permisos por clave natural).
--  2. NO EJECUTAR SIN AUTORIZACION EXPRESA y solo en entornos autorizados.
--  3. Este bootstrap NO crea usuarios, contrasenas ni administradores:
--     el primer administrador se crea por procedimiento separado (decision
--     P4: via usuario_roles, fuera de este SQL).
--  4. Idempotente: CREATE TABLE IF NOT EXISTS + INSERT IGNORE con claves
--     unicas por clave natural (codigo/nombre). Nunca asume IDs fijos.
--
-- DECISIONES APLICADAS (RBAC-0D):
--  P1: usuarios SIN fecha_nacimiento (excluida del bootstrap).
--  P2: acceso_permisos con BIGINT UNSIGNED + FK CASCADE en ambas columnas
--      (condicionado a la alineacion de server.js, C-P2-1..4).
--  P3: catalogo de 60 permisos: 54 aqui; 001 anade notificaciones.* (4) y
--      002 anade notificaciones.gateway.* (2). Los 11 dormidos se siembran
--      SIN enlace alguno (inertes por diseno).
--  P5: 14 funcionalidades; sembrar una funcionalidad no concede nada.
--  P7: utf8mb4_unicode_ci uniforme en las 9 tablas del nucleo.
--  Roles: administrador (con los 33 permisos de administracion enlazados),
--  usuario y Asociado (sin enlaces por defecto).
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Esquema del nucleo (orden: padres antes que puentes)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS usuarios (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    usuario VARCHAR(50) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    nombre VARCHAR(100) NOT NULL,
    telefono VARCHAR(30) NULL,
    email VARCHAR(150) NOT NULL,
    fecha DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    jwt_version INT NULL DEFAULT 1,
    activo TINYINT(1) NOT NULL DEFAULT 1,
    PRIMARY KEY (id),
    UNIQUE KEY uq_usuarios_usuario (usuario),
    UNIQUE KEY uq_usuarios_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS roles (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    nombre VARCHAR(50) NOT NULL,
    descripcion VARCHAR(255) NULL,
    activo TINYINT(1) NOT NULL DEFAULT 1,
    fecha_creacion DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_roles_nombre (nombre)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS permisos (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    codigo VARCHAR(100) NOT NULL,
    nombre VARCHAR(100) NOT NULL,
    descripcion VARCHAR(255) NULL,
    activo TINYINT(1) NOT NULL DEFAULT 1,
    fecha_creacion DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_permisos_codigo (codigo)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS funcionalidades (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    codigo VARCHAR(100) NOT NULL,
    nombre VARCHAR(100) NOT NULL,
    descripcion VARCHAR(255) NULL,
    ruta VARCHAR(255) NULL,
    activo TINYINT(1) NOT NULL DEFAULT 1,
    fecha_creacion DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_funcionalidades_codigo (codigo)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS rol_permisos (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    rol_id BIGINT UNSIGNED NOT NULL,
    permiso_id BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_rol_permisos_par (rol_id, permiso_id),
    CONSTRAINT fk_rol_permisos_roles FOREIGN KEY (rol_id) REFERENCES roles (id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_rol_permisos_permisos FOREIGN KEY (permiso_id) REFERENCES permisos (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS funcionalidad_permisos (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    funcionalidad_id BIGINT UNSIGNED NOT NULL,
    permiso_id BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_funcionalidad_permisos_par (funcionalidad_id, permiso_id),
    CONSTRAINT fk_func_permisos_funcionalidades FOREIGN KEY (funcionalidad_id) REFERENCES funcionalidades (id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_func_permisos_permisos FOREIGN KEY (permiso_id) REFERENCES permisos (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS usuario_roles (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    usuario_id BIGINT UNSIGNED NOT NULL,
    rol_id BIGINT UNSIGNED NOT NULL,
    fecha_asignacion DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_usuario_roles_par (usuario_id, rol_id),
    CONSTRAINT fk_usuario_roles_usuarios FOREIGN KEY (usuario_id) REFERENCES usuarios (id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_usuario_roles_roles FOREIGN KEY (rol_id) REFERENCES roles (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS usuario_funcionalidades (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    usuario_id BIGINT UNSIGNED NOT NULL,
    funcionalidad_id BIGINT UNSIGNED NOT NULL,
    tipo_acceso ENUM('permanente', 'temporal') NOT NULL,
    fecha_inicio DATETIME NULL,
    fecha_fin DATETIME NULL,
    estado ENUM('activo', 'revocado') NOT NULL DEFAULT 'activo',
    asignado_por BIGINT UNSIGNED NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_usuario_funcionalidades_usuario (usuario_id),
    KEY idx_usuario_funcionalidades_funcionalidad (funcionalidad_id),
    CONSTRAINT fk_uf_usuarios FOREIGN KEY (usuario_id) REFERENCES usuarios (id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_uf_funcionalidades FOREIGN KEY (funcionalidad_id) REFERENCES funcionalidades (id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_uf_asignado_por FOREIGN KEY (asignado_por) REFERENCES usuarios (id) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS acceso_permisos (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    acceso_id BIGINT UNSIGNED NOT NULL,
    permiso_id BIGINT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_acceso_permisos_par (acceso_id, permiso_id),
    KEY idx_acceso_permisos_permiso (permiso_id),
    CONSTRAINT fk_acceso_permisos_acceso FOREIGN KEY (acceso_id) REFERENCES usuario_funcionalidades (id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_acceso_permisos_permiso FOREIGN KEY (permiso_id) REFERENCES permisos (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- 2. Roles (3) — P4: sin usuarios en este bootstrap
-- ---------------------------------------------------------------------------

INSERT IGNORE INTO roles (nombre, descripcion, activo) VALUES
('administrador', 'Rol administrador del sistema', 1),
('usuario', 'Rol de usuario registrado', 1),
('Asociado', 'Rol de asociado', 1);

-- ---------------------------------------------------------------------------
-- 3. Funcionalidades (14) — P5: sembrar no concede permiso alguno
-- ---------------------------------------------------------------------------

INSERT IGNORE INTO funcionalidades (codigo, nombre, descripcion, ruta, activo) VALUES
('administracion', 'Administracion', 'Modulo de administracion del sistema', '/admin', 1),
('contexto_idealita', 'Contexto Idealita', 'Contexto del asistente Idealita (ruta por fijar en fase de menu)', NULL, 1),
('ideas', 'Ideas', 'Modulo de ideas', '/ideas', 1),
('creaciones', 'Creaciones', 'Modulo de creaciones', NULL, 1),
('asesoria_pensiones', 'Asesoria de Pensiones', 'Asesoria de pensiones', NULL, 1),
('asesorias_financieras', 'Asesorias Financieras', 'Asesorias financieras', NULL, 1),
('inicio', 'Inicio', 'Pagina inicial', '/', 1),
('gratis', 'Gratis', 'Contenido gratuito', '/gratis', 1),
('recursos_gratis', 'Recursos Gratis', 'Recursos gratuitos', NULL, 1),
('contactanos', 'Contactanos', 'Pagina de contacto', NULL, 1),
('perfilamiento', 'Perfilamiento', 'Perfilamiento', NULL, 1),
('clases_ingles', 'Clases de Ingles', 'Clases de ingles', NULL, 1),
('emprendimientos', 'Emprendimientos', 'Emprendimientos', NULL, 1),
('ideas_innovadoras', 'Ideas Innovadoras', 'Ideas innovadoras', NULL, 1);

-- ---------------------------------------------------------------------------
-- 4. Permisos del bootstrap (54) — P3
--    Administracion (33) con guard literal en server.js (ADMIN_PERMISOS).
-- ---------------------------------------------------------------------------

INSERT IGNORE INTO permisos (codigo, nombre, descripcion, activo) VALUES
('admin.access', 'Acceso a administracion', 'Permite acceder al panel de administracion', 1),
('usuarios.read', 'Consultar usuarios', 'Permite consultar usuarios', 1),
('usuarios.create', 'Crear usuarios', 'Permite crear usuarios', 1),
('usuarios.update', 'Editar usuarios', 'Permite editar usuarios', 1),
('usuarios.delete', 'Eliminar usuarios', 'Permite eliminar usuarios', 1),
('roles.read', 'Consultar roles', 'Permite consultar roles', 1),
('roles.create', 'Crear roles', 'Permite crear roles', 1),
('roles.update', 'Editar roles', 'Permite editar roles', 1),
('roles.delete', 'Eliminar roles', 'Permite eliminar roles', 1),
('permisos.read', 'Consultar permisos', 'Permite consultar permisos', 1),
('permisos.create', 'Crear permisos', 'Permite crear permisos', 1),
('permisos.update', 'Editar permisos', 'Permite editar permisos', 1),
('permisos.delete', 'Eliminar permisos', 'Permite eliminar permisos', 1),
('funcionalidades.read', 'Consultar funcionalidades', 'Permite consultar funcionalidades', 1),
('funcionalidades.create', 'Crear funcionalidades', 'Permite crear funcionalidades', 1),
('funcionalidades.update', 'Editar funcionalidades', 'Permite editar funcionalidades', 1),
('funcionalidades.delete', 'Eliminar funcionalidades', 'Permite eliminar funcionalidades', 1),
('menus.read', 'Consultar menus', 'Permite consultar menus', 1),
('menus.create', 'Crear menus', 'Permite crear menus', 1),
('menus.update', 'Editar menus', 'Permite editar menus', 1),
('menus.delete', 'Eliminar menus', 'Permite eliminar menus', 1),
('asociados.read', 'Consultar asociados', 'Permite consultar asociados', 1),
('asociados.autorizar', 'Autorizar asociados', 'Permite autorizar asociados', 1),
('asociados.rechazar', 'Rechazar asociados', 'Permite rechazar asociados', 1),
('asociados.pedir_informacion', 'Pedir informacion a asociados', 'Permite pedir informacion adicional a un asociado', 1),
('finanzas.read', 'Consultar finanzas', 'Permite consultar finanzas', 1),
('finanzas.create', 'Crear registros financieros', 'Permite crear registros financieros', 1),
('finanzas.update', 'Editar finanzas', 'Permite editar finanzas', 1),
('finanzas.delete', 'Eliminar finanzas', 'Permite eliminar finanzas', 1),
('contexto.read', 'Consultar contexto', 'Permite consultar el contexto del asistente', 1),
('contexto.create', 'Crear contexto', 'Permite crear contexto del asistente', 1),
('contexto.update', 'Editar contexto', 'Permite editar el contexto del asistente', 1),
('contexto.delete', 'Eliminar contexto', 'Permite eliminar contexto del asistente', 1);

INSERT IGNORE INTO permisos (codigo, nombre, descripcion, activo) VALUES
('ideas.read', 'Consultar ideas', 'Permite consultar ideas', 1),
('ideas.create', 'Crear ideas', 'Permite crear ideas', 1),
('ideas.update', 'Editar ideas', 'Permite editar ideas', 1),
('ideas.delete', 'Eliminar ideas', 'Permite eliminar ideas', 1),
('ideas.use_ai', 'Usar IA en ideas', 'Permite usar funciones de IA sobre ideas', 1),
('asesoria_pensiones.read', 'Consultar asesoria de pensiones', 'Permite consultar la asesoria de pensiones', 1),
('asesoria_pensiones.update', 'Editar asesoria de pensiones', 'Permite editar la asesoria de pensiones', 1),
('calculadora.basica', 'Calculadora basica', 'Permite usar la calculadora basica', 1),
('calculadora.intermedia', 'Calculadora intermedia', 'Permite usar la calculadora intermedia', 1),
('calculadora.avanzada', 'Calculadora avanzada', 'Permite usar la calculadora avanzada', 1);

INSERT IGNORE INTO permisos (codigo, nombre, descripcion, activo) VALUES
('ideas.develop', 'Desarrollar ideas (dormido)', 'Permiso dormido de mapping sin guard en codigo: inactivo por diseno, sin enlaces', 1),
('asesoria_pensiones.create', 'Crear asesoria de pensiones (dormido)', 'Permiso dormido de mapping sin guard en codigo: inactivo por diseno, sin enlaces', 1),
('asesoria_pensiones.delete', 'Eliminar asesoria de pensiones (dormido)', 'Permiso dormido de mapping sin guard en codigo: inactivo por diseno, sin enlaces', 1),
('asesorias_financieras.read', 'Consultar asesorias financieras (dormido)', 'Permiso dormido de mapping sin guard en codigo: inactivo por diseno, sin enlaces', 1),
('asesorias_financieras.create', 'Crear asesorias financieras (dormido)', 'Permiso dormido de mapping sin guard en codigo: inactivo por diseno, sin enlaces', 1),
('asesorias_financieras.update', 'Editar asesorias financieras (dormido)', 'Permiso dormido de mapping sin guard en codigo: inactivo por diseno, sin enlaces', 1),
('asesorias_financieras.delete', 'Eliminar asesorias financieras (dormido)', 'Permiso dormido de mapping sin guard en codigo: inactivo por diseno, sin enlaces', 1),
('creaciones.read', 'Consultar creaciones (dormido)', 'Permiso dormido de mapping sin guard en codigo: inactivo por diseno, sin enlaces', 1),
('creaciones.create', 'Crear creaciones (dormido)', 'Permiso dormido de mapping sin guard en codigo: inactivo por diseno, sin enlaces', 1),
('creaciones.update', 'Editar creaciones (dormido)', 'Permiso dormido de mapping sin guard en codigo: inactivo por diseno, sin enlaces', 1),
('creaciones.delete', 'Eliminar creaciones (dormido)', 'Permiso dormido de mapping sin guard en codigo: inactivo por diseno, sin enlaces', 1);

-- ---------------------------------------------------------------------------
-- 5. Matrices de enlaces (por clave natural; dormidos SIN enlace)
-- ---------------------------------------------------------------------------

INSERT IGNORE INTO rol_permisos (rol_id, permiso_id)
SELECT r.id, p.id
FROM roles r
JOIN permisos p ON p.codigo IN (
    'admin.access',
    'usuarios.read', 'usuarios.create', 'usuarios.update', 'usuarios.delete',
    'roles.read', 'roles.create', 'roles.update', 'roles.delete',
    'permisos.read', 'permisos.create', 'permisos.update', 'permisos.delete',
    'funcionalidades.read', 'funcionalidades.create', 'funcionalidades.update', 'funcionalidades.delete',
    'menus.read', 'menus.create', 'menus.update', 'menus.delete',
    'asociados.read', 'asociados.autorizar', 'asociados.rechazar', 'asociados.pedir_informacion',
    'finanzas.read', 'finanzas.create', 'finanzas.update', 'finanzas.delete',
    'contexto.read', 'contexto.create', 'contexto.update', 'contexto.delete'
)
WHERE LOWER(r.nombre) = 'administrador';

INSERT IGNORE INTO funcionalidad_permisos (funcionalidad_id, permiso_id)
SELECT f.id, p.id
FROM funcionalidades f
JOIN permisos p ON p.codigo IN (
    'admin.access',
    'usuarios.read', 'usuarios.create', 'usuarios.update', 'usuarios.delete',
    'roles.read', 'roles.create', 'roles.update', 'roles.delete',
    'permisos.read', 'permisos.create', 'permisos.update', 'permisos.delete',
    'funcionalidades.read', 'funcionalidades.create', 'funcionalidades.update', 'funcionalidades.delete',
    'menus.read', 'menus.create', 'menus.update', 'menus.delete',
    'asociados.read', 'asociados.autorizar', 'asociados.rechazar', 'asociados.pedir_informacion',
    'finanzas.read', 'finanzas.create', 'finanzas.update', 'finanzas.delete',
    'contexto.read', 'contexto.create', 'contexto.update', 'contexto.delete'
)
WHERE LOWER(f.codigo) = 'administracion';

INSERT IGNORE INTO funcionalidad_permisos (funcionalidad_id, permiso_id)
SELECT f.id, p.id
FROM funcionalidades f
JOIN permisos p ON p.codigo IN (
    'contexto.read', 'contexto.create', 'contexto.update', 'contexto.delete'
)
WHERE LOWER(f.codigo) = 'contexto_idealita';

INSERT IGNORE INTO funcionalidad_permisos (funcionalidad_id, permiso_id)
SELECT f.id, p.id
FROM funcionalidades f
JOIN permisos p ON p.codigo IN (
    'ideas.read', 'ideas.create', 'ideas.update', 'ideas.delete', 'ideas.use_ai'
)
WHERE LOWER(f.codigo) = 'ideas';

INSERT IGNORE INTO funcionalidad_permisos (funcionalidad_id, permiso_id)
SELECT f.id, p.id
FROM funcionalidades f
JOIN permisos p ON p.codigo IN (
    'calculadora.basica', 'calculadora.intermedia', 'calculadora.avanzada',
    'asesoria_pensiones.read', 'asesoria_pensiones.update'
)
WHERE LOWER(f.codigo) = 'asesoria_pensiones';
