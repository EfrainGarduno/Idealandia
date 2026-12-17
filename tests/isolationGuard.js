'use strict';
/**
 * Fase 9.3: guard de aislamiento para suites Gateway que usan MySQL.
 *
 * Contrato fail-closed (antes de abrir ninguna conexion de datos):
 *  - El puerto de la instancia desechable debe venir EXPLICITAMENTE por la
 *    variable de entorno indicada; una variable ausente/vacia ABORTA (exit 2),
 *    jamas se asume un puerto por defecto ni se cae a MySQL80 (3306).
 *  - El puerto 3306 esta prohibido en suites de integracion.
 *  - verifyServerIdentity() comprueba @@port y DATABASE() reales de la conexion
 *    ANTES de cualquier mutacion; si no coinciden, aborta con exit 2.
 * Las suites MOCK no importan este modulo ni abren conexiones.
 */

const ABORT_EXIT_CODE = 2;

function abort(msg) {
    console.error(`ABORTADO AISLAMIENTO (Fase 9.3): ${msg}`);
    process.exit(ABORT_EXIT_CODE);
}

function resolveDisposablePort(envName, envValue) {
    if (envValue === undefined || envValue === null || String(envValue).trim() === '') {
        abort(`${envName} no configurado: las suites de integracion no asumen ningun puerto por defecto (fail-closed).`);
    }
    const port = Number(envValue);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        abort(`${envName} invalido (${envValue}): debe ser un puerto numerico.`);
    }
    if (port === 3306) {
        abort('puerto 3306 (MySQL80 local) prohibido en suites de integracion Gateway; use una instancia desechable aislada.');
    }
    return port;
}

function assertDatabaseName(actualDatabase, expectedDatabase, label = 'DATABASE()') {
    if (actualDatabase !== expectedDatabase) {
        abort(`${label} = ${actualDatabase}, se esperaba ${expectedDatabase}.`);
    }
}

async function verifyServerIdentity(queryRowsFn, { expectedPort, expectedDatabase }) {
    const rows = await queryRowsFn('SELECT @@port AS p, DATABASE() AS db, @@hostname AS h');
    const row = Array.isArray(rows) ? rows[0] : rows;
    if (!row || Number(row.p) !== Number(expectedPort)) {
        abort(`identidad de servidor no coincide: puerto obtenido ${row && row.p}, esperado ${expectedPort}.`);
    }
    assertDatabaseName(row.db, expectedDatabase, 'DATABASE()');
    return row;
}

module.exports = {
    ABORT_EXIT_CODE,
    abort,
    resolveDisposablePort,
    assertDatabaseName,
    verifyServerIdentity
};
