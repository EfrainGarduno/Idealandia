'use strict';
/*
 * Bootstrap del PRIMER administrador de Idealandia (Fase 10.7, cierre RBAC).
 *
 * Canal EXCLUSIVAMENTE local de operador (CLI interactivo); nunca un endpoint.
 * Decision P4 (RBAC-0D): sin usuarios/credenciales en el bootstrap SQL; el
 * primer administrador se crea aqui, por el rol `administrador`, una sola vez.
 *
 * Garantias:
 *  - Fail-closed si ya existe cualquier usuario con rol administrador
 *    (verificado DENTRO de la transaccion, con bloqueo de fila sobre el rol:
 *    dos ejecuciones concurrentes no pueden crear dos primeros administradores).
 *  - Falla de forma segura si el nucleo RBAC no esta inicializado
 *    (rol administrador inexistente/inactivo o tablas ausentes).
 *  - Hash bcrypt (10 rondas, misma convencion que server.js). Nunca texto plano,
 *    nunca credenciales predeterminadas, nada secreto a stdout/log/versionado.
 *  - Auditoria disponibles: linea estructurada BOOTSTRAP_ADMIN_AUDIT en stdout
 *    (sin secretos) + la propia fila usuario_roles como evidencia persistente.
 *
 * Uso interactivo (operador local, contra la BD destino via entorno):
 *   DB_HOST=... DB_PORT=... DB_USER=... DB_PASSWORD=... DB_NAME=... node scripts/bootstrap-primer-admin.js
 * Para entornos desechables de prueba se aceptan RBAC_BOOTSTRAP_USUARIO,
 * RBAC_BOOTSTRAP_NOMBRE, RBAC_BOOTSTRAP_EMAIL, RBAC_BOOTSTRAP_PASSWORD y
 * RBAC_BOOTSTRAP_CONFIRM=1 (la confirmacion solo se omite si el nombre de BD
 * contiene 'test'); en uso real se pide confirmacion escribiendo SI.
 *
 * Codigos de salida: 0 creado | 2 error de uso/configuracion | 3 ya consumido
 * (existe administrador) | 4 nucleo RBAC no inicializado | 1 error inesperado.
 */
const readline = require('readline');
const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');

function fail(code, msg) {
    console.error(`ERROR: ${msg}`);
    process.exit(code);
}

function promptLine(rl, question) {
    return new Promise((resolve) => rl.question(question, resolve));
}

function promptHidden(question) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.stdout.write(question);
        let value = '';
        const onData = (buf) => {
            const s = buf.toString();
            if (s.includes('\n') || s.includes('\r')) {
                cleanup();
                rl.stdout.write('\n');
                resolve(value.trim());
            } else if (s === '\x03') { // Ctrl+C
                cleanup();
                process.exit(130);
            } else {
                value += s;
            }
        };
        const cleanup = () => {
            process.stdin.removeListener('data', onData);
            try { process.stdin.setRawMode(false); } catch (e) { /* noop */ }
            rl.close();
        };
        if (process.stdin.isTTY) {
            try { process.stdin.setRawMode(true); } catch (e) { /* noop */ }
            process.stdin.on('data', onData);
        } else {
            rl.question('', (ans) => { cleanup(); resolve(ans.trim()); });
        }
    });
}

async function main() {
    const cfg = {
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME
    };
    if (!cfg.user || !cfg.database || !Number.isInteger(cfg.port) || cfg.port <= 0) {
        fail(2, 'Configuracion DB incompleta: defina DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME.');
    }

    const fromEnv = Boolean(process.env.RBAC_BOOTSTRAP_USUARIO || process.env.RBAC_BOOTSTRAP_PASSWORD);
    let usuario = process.env.RBAC_BOOTSTRAP_USUARIO || '';
    let nombre = process.env.RBAC_BOOTSTRAP_NOMBRE || '';
    let email = process.env.RBAC_BOOTSTRAP_EMAIL || '';
    let password = process.env.RBAC_BOOTSTRAP_PASSWORD || '';

    if (!fromEnv) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        usuario = (await promptLine(rl, 'Usuario del primer administrador: ')).trim();
        nombre = (await promptLine(rl, 'Nombre completo: ')).trim();
        email = (await promptLine(rl, 'Correo electronico: ')).trim();
        rl.close();
        password = await promptHidden('Password (no se muestra): ');
        const confirm = await promptHidden('Repita la password: ');
        if (password !== confirm) fail(2, 'Las passwords no coinciden.');
    }
    if (!usuario || !nombre || !email || !password) {
        fail(2, 'Faltan datos obligatorios (usuario, nombre, email, password).');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(2, 'Email con formato invalido.');
    if (password.length < 10) fail(2, 'Password demasiado corta (minimo 10 caracteres, convencion de esta herramienta).');

    const isTestDb = String(cfg.database).toLowerCase().includes('test');
    if (!(process.env.RBAC_BOOTSTRAP_CONFIRM === '1' && isTestDb)) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const ans = (await promptLine(rl,
            `Destino: ${cfg.host}:${cfg.port}/${cfg.database}. Creara el PRIMER administrador (un solo uso). Escriba SI para confirmar: `)).trim();
        rl.close();
        if (ans !== 'SI') fail(2, 'Confirmacion no recibida; abortado sin cambios.');
    }

    let conn;
    try {
        conn = await mysql.createConnection({
            host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password,
            database: cfg.database, connectTimeout: 10000
        });
    } catch (e) {
        fail(1, `No se pudo conectar a la BD destino (${cfg.host}:${cfg.port}/${cfg.database}): ${e.message}`);
    }

    try {
        await conn.beginTransaction();

        // Serializa bootstraps concurrentes: bloquea la fila del rol.
        const [roleRows] = await conn.execute(
            `SELECT id, activo FROM roles WHERE nombre = 'administrador' FOR UPDATE`);
        if (roleRows.length === 0 || roleRows[0].activo !== 1) {
            await conn.rollback();
            fail(4, 'Nucleo RBAC no inicializado: rol administrador inexistente o inactivo. Ejecute migrations/000 primero.');
        }
        const adminRoleId = roleRows[0].id;

        const [existingAdmins] = await conn.execute(
            `SELECT COUNT(*) AS n FROM usuario_roles WHERE rol_id = ?`, [adminRoleId]);
        if (Number(existingAdmins[0].n) > 0) {
            await conn.rollback();
            fail(3, 'El bootstrap ya fue consumido: ya existe un usuario con rol administrador.');
        }

        const [dupUsers] = await conn.execute(
            `SELECT id FROM usuarios WHERE usuario = ? OR email = ? LIMIT 1`, [usuario, email]);
        if (dupUsers.length > 0) {
            await conn.rollback();
            fail(2, 'Ya existe un usuario con ese nombre o correo electronico.');
        }

        const passwordHash = await bcrypt.hash(password, 10);
        const [ins] = await conn.execute(
            `INSERT INTO usuarios (usuario, password_hash, nombre, telefono, email, activo)
             VALUES (?, ?, ?, NULL, ?, 1)`, [usuario, passwordHash, nombre, email]);
        await conn.execute(
            `INSERT INTO usuario_roles (usuario_id, rol_id) VALUES (?, ?)`,
            [ins.insertId, adminRoleId]);

        await conn.commit();

        console.log(JSON.stringify({
            evento: 'BOOTSTRAP_ADMIN_AUDIT',
            accion: 'PRIMER_ADMINISTRADOR_CREADO',
            usuario_id: ins.insertId,
            usuario,
            rol: 'administrador',
            destino: `${cfg.host}:${cfg.port}/${cfg.database}`,
            fecha_utc: new Date().toISOString()
        }));
        console.log('OK: primer administrador creado. Guarde este canal y no repita el procedimiento.');
    } catch (e) {
        try { await conn.rollback(); } catch (err) { /* noop */ }
        if (e && e.code && String(e.code).startsWith('ER_')) {
            fail(4, `Fallo seguro (nucleo incompleto o restriccion): ${e.code} ${e.message}`);
        }
        throw e;
    } finally {
        try { await conn.end(); } catch (e) { /* noop */ }
    }
}

main().catch((e) => {
    console.error('ERROR inesperado:', e.message);
    process.exit(1);
});
