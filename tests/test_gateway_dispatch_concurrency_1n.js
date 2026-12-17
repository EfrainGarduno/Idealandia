'use strict';

// Etapa 1N: concurrencia real InnoDB contra MySQL 8.0 DESECHABLE local.
// Guardas duras: solo host 127.0.0.1, puerto 33306 y BD gateway_concurrency_test.
// Nunca ejecutar contra otra instancia (verificado con SELECT @@port/DATABASE()).

const assert = require('assert');
const mysql = require('mysql2/promise');
const { createSmsGatewayService } = require('../smsGatewayService');

const EXPECTED = {
    host: process.env.GW1N_MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.GW1N_MYSQL_PORT || 33306),
    database: process.env.GW1N_MYSQL_DB || 'gateway_concurrency_test',
    user: process.env.GW1N_MYSQL_USER || 'gwtest',
};
const PASSWORD = process.env.GW1N_MYSQL_PASSWORD || 'solo-pruebas-locales-1n';

if (EXPECTED.host !== '127.0.0.1' || EXPECTED.port !== 33306 || EXPECTED.database !== 'gateway_concurrency_test') {
    console.error('ABORTADO: destino no es la instancia desechable 1N (127.0.0.1:33306/gateway_concurrency_test).');
    process.exit(2);
}

let passed = 0;
function ok(name) {
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
}

async function main() {
    const pool = mysql.createPool({
        host: EXPECTED.host,
        port: EXPECTED.port,
        user: EXPECTED.user,
        password: PASSWORD,
        database: EXPECTED.database,
        connectionLimit: 6,
        waitForConnections: true,
        enableKeepAlive: false,
    });

    let devId = null;
    const svc = createSmsGatewayService({ pool });
    const deviceAuth = () => ({ id: devId, device_uuid: 'conc-1n-device-uuid' });
    const seenCodes = new Set();

    async function authRows(uuid) {
        const [rows] = await pool.execute(
            'SELECT id, estado FROM sms_gateway_dispatch_authorizations WHERE mensaje_uuid = ? ORDER BY id ASC',
            [uuid]
        );
        return rows;
    }

    async function colaRow(uuid) {
        const [rows] = await pool.execute(
            'SELECT estado, lease_token FROM sms_gateway_cola WHERE mensaje_uuid = ? LIMIT 1',
            [uuid]
        );
        return rows[0] || null;
    }

    async function seedCola(uuid) {
        await pool.execute(
            `INSERT INTO sms_gateway_cola
             (mensaje_uuid, idempotency_key, dispositivo_asignado_id, destinatario_e164, cuerpo_sms, estado, prioridad, es_prueba, lease_token, lease_expires_at, expires_at)
             VALUES (?, ?, ?, '+525500000000', 'concurrencia 1n', 'EN_PROCESO', 1, 0, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR), DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR))`,
            [uuid, `idem-${uuid}`, devId, `lease-${uuid}`]
        );
    }

    function track(promise) {
        return promise.then(
            (value) => ({ status: 'fulfilled', value }),
            (err) => {
                seenCodes.add(err && err.code ? err.code : 'SIN_CODIGO');
                return { status: 'rejected', reason: err };
            }
        );
    }

    try {
        const [[identity]] = await pool.execute('SELECT @@port AS port, DATABASE() AS db');
        assert.strictEqual(Number(identity.port), 33306);
        assert.strictEqual(identity.db, 'gateway_concurrency_test');
        const [[ver]] = await pool.execute('SELECT VERSION() AS v');
        console.log(`MySQL aislado verificado: ${ver.v} puerto=${identity.port} bd=${identity.db}`);

        await pool.execute('DELETE FROM sms_gateway_dispatch_authorizations');
        await pool.execute('DELETE FROM sms_gateway_cola');
        await pool.execute('DELETE FROM sms_gateway_auditoria');
        await pool.execute('DELETE FROM sms_gateway_dispositivos');
        const [ins] = await pool.execute(
            `INSERT INTO sms_gateway_dispositivos
             (device_uuid, nombre, estado, secret_hash, secret_prefix, secret_version, sim_identity_mode, sim_card_id,
              sim_is_embedded, sim_validada, requires_revalidation, sim_identity_epoch, auth_generation, send_sms_concedido)
             VALUES ('conc-1n-device-uuid', 'Concurrencia 1N', 'ACTIVO', SHA2('secreto-ficticio-1n', 256), 'gwtestprefix', 1,
                     'CARD_ID', 10, 0, 1, 0, 7, 1, 1)`
        );
        devId = ins.insertId;
        await seedCola('conc-1n-a01');
        await seedCola('conc-1n-d01');
        await seedCola('conc-1n-e01');
        await seedCola('conc-1n-f01');

        // A. Dos preparar concurrentes mismo UUID: un solo ganador ISSUED.
        const prepA = await Promise.all([
            track(svc.prepararAutorizacionDespacho(deviceAuth(), 'conc-1n-a01')),
            track(svc.prepararAutorizacionDespacho(deviceAuth(), 'conc-1n-a01')),
        ]);
        const prepAWinners = prepA.filter((r) => r.status === 'fulfilled');
        assert.strictEqual(prepAWinners.length, 1, `ganadores preparar A: ${prepAWinners.length}`);
        const prepALoser = prepA.find((r) => r.status === 'rejected');
        assert.strictEqual(prepALoser.reason.code, 'DISPATCH_AUTH_ALREADY_ISSUED');
        const rowsA1 = await authRows('conc-1n-a01');
        assert.strictEqual(rowsA1.length, 1);
        assert.strictEqual(rowsA1[0].estado, 'ISSUED');
        ok('A: preparar concurrente x2 deja exactamente 1 ISSUED (perdedor ALREADY_ISSUED)');

        // B. Dos comprometer concurrentes mismo token: un solo COMMITTED.
        const tokenA = prepAWinners[0].value.dispatch_auth_token;
        const commitB = await Promise.all([
            track(svc.comprometerDespacho(deviceAuth(), 'conc-1n-a01', tokenA)),
            track(svc.comprometerDespacho(deviceAuth(), 'conc-1n-a01', tokenA)),
        ]);
        assert.strictEqual(commitB.filter((r) => r.status === 'fulfilled').length, 1);
        const commitLoser = commitB.find((r) => r.status === 'rejected');
        assert.ok(['DISPATCH_AUTH_ALREADY_USED', 'DISPATCH_AUTH_ALREADY_COMMITTED', 'DISPATCH_AUTH_RESOLUTION_CONFLICT'].includes(commitLoser.reason.code), commitLoser.reason.code);
        const rowsB = await authRows('conc-1n-a01');
        assert.strictEqual(rowsB.length, 1);
        assert.strictEqual(rowsB[0].estado, 'COMMITTED');
        ok(`B: comprometer concurrente x2 deja 1 COMMITTED (perdedor ${commitLoser.reason.code})`);

        // C. Preparar x2 sobre UUID ya COMMITTED: ambos rechazados sin filas nuevas.
        const prepC = await Promise.all([
            track(svc.prepararAutorizacionDespacho(deviceAuth(), 'conc-1n-a01')),
            track(svc.prepararAutorizacionDespacho(deviceAuth(), 'conc-1n-a01')),
        ]);
        assert.strictEqual(prepC.filter((r) => r.status === 'fulfilled').length, 0);
        assert.ok(prepC.every((r) => r.reason.code === 'DISPATCH_AUTH_ALREADY_COMMITTED'));
        assert.strictEqual((await authRows('conc-1n-a01')).length, 1);
        ok('C: preparar x2 sobre COMMITTED rechazado sin autorizaciones nuevas');

        // D. Carrera preparar vs comprometer sobre el mismo UUID.
        const prepD0 = await svc.prepararAutorizacionDespacho(deviceAuth(), 'conc-1n-d01');
        const raceD = await Promise.all([
            track(svc.comprometerDespacho(deviceAuth(), 'conc-1n-d01', prepD0.dispatch_auth_token)),
            track(svc.prepararAutorizacionDespacho(deviceAuth(), 'conc-1n-d01')),
        ]);
        const rowsD = await authRows('conc-1n-d01');
        assert.strictEqual(rowsD.length, 1, `filas D: ${JSON.stringify(rowsD)}`);
        assert.strictEqual(rowsD[0].estado, 'COMMITTED');
        const prepD = raceD[1];
        assert.strictEqual(prepD.status, 'rejected');
        assert.ok(['DISPATCH_AUTH_ALREADY_ISSUED', 'DISPATCH_AUTH_ALREADY_COMMITTED'].includes(prepD.reason.code), prepD.reason.code);
        ok(`D: carrera preparar/comprometer serializada (${prepD.reason.code}), 1 COMMITTED`);

        // E. Dos reportes ENVIADO concurrentes tras COMMITTED.
        const prepE = await svc.prepararAutorizacionDespacho(deviceAuth(), 'conc-1n-e01');
        await svc.comprometerDespacho(deviceAuth(), 'conc-1n-e01', prepE.dispatch_auth_token);
        const repE = await Promise.all([
            track(svc.reportarResultado(deviceAuth(), 'conc-1n-e01', { leaseToken: 'lease-conc-1n-e01', estadoResultado: 'ENVIADO' })),
            track(svc.reportarResultado(deviceAuth(), 'conc-1n-e01', { leaseToken: 'lease-conc-1n-e01', estadoResultado: 'ENVIADO' })),
        ]);
        assert.ok(repE.some((r) => r.status === 'fulfilled'), `reportes E: ${repE.map((r) => r.status + ':' + (r.reason ? r.reason.code : ''))}`);
        assert.strictEqual((await colaRow('conc-1n-e01')).estado, 'ENVIADO');
        const rowsE = await authRows('conc-1n-e01');
        assert.strictEqual(rowsE.length, 1);
        assert.strictEqual(rowsE[0].estado, 'COMPLETED');
        ok('E: reportes ENVIADO concurrentes convergen a cola ENVIADO + 1 COMPLETED');

        // F. ENVIADO concurrente con preparar (sin COMMITTED): rechazado, sin mutar cola.
        const raceF = await Promise.all([
            track(svc.reportarResultado(deviceAuth(), 'conc-1n-f01', { leaseToken: 'lease-conc-1n-f01', estadoResultado: 'ENVIADO' })),
            track(svc.prepararAutorizacionDespacho(deviceAuth(), 'conc-1n-f01')),
        ]);
        assert.strictEqual(raceF[0].status, 'rejected');
        assert.strictEqual(raceF[0].reason.code, 'DISPATCH_AUTH_NOT_COMMITTED');
        assert.strictEqual(raceF[1].status, 'fulfilled');
        assert.strictEqual((await colaRow('conc-1n-f01')).estado, 'EN_PROCESO');
        const rowsF1 = await authRows('conc-1n-f01');
        assert.strictEqual(rowsF1.length, 1);
        assert.strictEqual(rowsF1[0].estado, 'ISSUED');
        await svc.comprometerDespacho(deviceAuth(), 'conc-1n-f01', raceF[1].value.dispatch_auth_token);
        const repF = await svc.reportarResultado(deviceAuth(), 'conc-1n-f01', { leaseToken: 'lease-conc-1n-f01', estadoResultado: 'ENVIADO' });
        assert.strictEqual(repF.estado, 'ENVIADO');
        assert.strictEqual((await authRows('conc-1n-f01'))[0].estado, 'COMPLETED');
        ok('F: ENVIADO sin COMMITTED rechazado en carrera; tras commit, ENVIADO válido');

        // G. Estrés corto: 8 rondas preparar x2 + comprometer x2 con UUIDs nuevos.
        for (let i = 1; i <= 8; i++) {
            const uuid = `conc-1n-g0${i}`;
            await seedCola(uuid);
            const prepG = await Promise.all([
                track(svc.prepararAutorizacionDespacho(deviceAuth(), uuid)),
                track(svc.prepararAutorizacionDespacho(deviceAuth(), uuid)),
            ]);
            const winnersG = prepG.filter((r) => r.status === 'fulfilled');
            assert.strictEqual(winnersG.length, 1, `ronda ${i} ganadores preparar`);
            const commitG = await Promise.all([
                track(svc.comprometerDespacho(deviceAuth(), uuid, winnersG[0].value.dispatch_auth_token)),
                track(svc.comprometerDespacho(deviceAuth(), uuid, winnersG[0].value.dispatch_auth_token)),
            ]);
            assert.strictEqual(commitG.filter((r) => r.status === 'fulfilled').length, 1, `ronda ${i} ganadores commit`);
            const rowsG = await authRows(uuid);
            assert.strictEqual(rowsG.length, 1);
            assert.strictEqual(rowsG[0].estado, 'COMMITTED');
        }
        ok('G: 8 rondas preparar/commit concurrentes con 1 ganador por fase');

        assert.ok(!seenCodes.has('ER_LOCK_WAIT_TIMEOUT'), `timeout de lock observado: ${[...seenCodes]}`);
        assert.ok(!seenCodes.has('ER_LOCK_DEADLOCK'), `deadlock observado: ${[...seenCodes]}`);
        void seenCodes;
        ok(`Sin deadlocks (1213) ni esperas por lock (1205); códigos vistos: ${[...seenCodes].join(', ') || 'ninguno'}`);

        console.log(`ALL_GATEWAY_DISPATCH_CONCURRENCY_1N_TESTS_PASSED (${passed}/${passed})`);
    } finally {
        try {
            await pool.execute('DELETE FROM sms_gateway_dispatch_authorizations');
            await pool.execute('DELETE FROM sms_gateway_cola');
            await pool.execute('DELETE FROM sms_gateway_auditoria');
            await pool.execute('DELETE FROM sms_gateway_dispositivos');
        } catch (ignored) { /* la BD desechable se destruye fuera del script */ }
        await pool.end();
    }
}

main().catch((err) => {
    console.error('FALLO CONCURRENCIA 1N:', err && err.stack ? err.stack : err);
    process.exit(1);
});
