/**
 * tests/test_sms_gateway_cardid_c1_c4.js
 *
 * Pruebas preparadas C1–C4 (Revisión 6) contra MySQL real `idealandia_dev`.
 * IMPORTANTE: NO ejecutar hasta que `migrations/004_sms_gateway_card_id.sql`
 * haya sido aplicada bajo autorización expresa.
 */
require('dotenv').config();
const assert = require('assert');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const {
    createSmsGatewayService,
    ejecutarMigracion004EnConexion
} = require('../smsGatewayService');
const { resolveDisposablePort } = require('./isolationGuard');

async function main() {
    // F9.3 fail-closed: DB_PORT explicito obligatorio; prohibido 3306 (MySQL80).
    // Sin esta variable la suite aborta (exit 2) ANTES de abrir ninguna conexion.
    const expectedPort = resolveDisposablePort('DB_PORT', process.env.DB_PORT);
    const pool = mysql.createPool({
        host: process.env.DB_HOST || '127.0.0.1',
        port: expectedPort,
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        database: process.env.DB_NAME || 'idealandia_dev',
        dateStrings: true,
        timezone: process.env.DB_TIMEZONE || '-06:00',
        connectionLimit: 10
    });

    try {
        const [[ident]] = await pool.query(
            'SELECT VERSION() AS v, @@hostname AS h, @@port AS p, DATABASE() AS db, CURRENT_USER() AS u'
        );
        assert.strictEqual(ident.db, 'idealandia_dev');
        assert.strictEqual(ident.v, '8.0.41');
        // F9.3: identidad de puerto verificada antes de cualquier mutacion.
        assert.strictEqual(Number(ident.p), expectedPort, 'puerto no aislado (F9.3)');
        assert.notStrictEqual(Number(ident.p), 3306, 'MySQL80 prohibido en suites (F9.3)');

        const svc = createSmsGatewayService({ pool });
        const prefix = `TEST_C1_C4_${Date.now()}`;
        const baitSim = {
            slotIndex: 0,
            carrierId: 2476,
            carrier: 'BAIT',
            displayName: 'Mi Bait',
            mcc: '334',
            mnc: '140',
            mccMnc: '334140',
            subId: 13,
            cardId: 10,
            isEmbedded: false,
            loaded: true,
            simState: 'READY',
            iccidAccesible: false,
            iccidHash: null
        };

        // Preparar dispositivo en modo CARD_ID
        const created = await svc.crearDispositivo({ nombre: `${prefix}_DEV` }, 1, '127.0.0.1');
        const enrolled = await svc.enrolarDispositivo({
            enrollmentToken: created.enrollment_token,
            modelo: 'SM-S938B',
            sendSmsConcedido: true,
            readPhoneStateConcedido: true,
            sim: baitSim
        }, '127.0.0.1');
        await svc.validarSimDispositivo(created.id, {
            identity_mode: 'CARD_ID',
            sim: baitSim
        }, 1, '127.0.0.1');
        // F10.1/H-09: el enrolamiento ya no concede send_sms_concedido; lo
        // otorga configuracion admin (adaptacion F10.4 de esta suite).
        await svc.configurarPermisoEnvioDispositivo(created.id, {
            sendSmsConcedido: true, motivo: 'Permiso sintetico cardId C1-C4', adminUserId: 1, ipOrigen: '127.0.0.1'
        });
        const devAuth = await svc.autenticarDispositivo({
            deviceUuid: enrolled.device_uuid,
            bearerToken: enrolled.device_secret,
            ipOrigen: '127.0.0.1'
        });

        // C1: Dos /ack concurrentes para el mismo dispositivo
        const m1 = await svc.encolarMensajeSms({ destino: '+525511111111', cuerpo: `${prefix}_M1`, idempotencyKey: `${prefix}_M1` });
        const m2 = await svc.encolarMensajeSms({ destino: '+525522222222', cuerpo: `${prefix}_M2`, idempotencyKey: `${prefix}_M2` });
        const pull1 = await svc.pullMensajes(devAuth, { limit: 2, sim: baitSim, ipOrigen: '127.0.0.1' });
        assert.strictEqual(pull1.mensajes.length, 2);

        const acksC1 = await Promise.allSettled([
            svc.ackMensaje(devAuth, pull1.mensajes[0].mensaje_uuid, { leaseToken: pull1.mensajes[0].lease_token, sim: baitSim }),
            svc.ackMensaje(devAuth, pull1.mensajes[1].mensaje_uuid, { leaseToken: pull1.mensajes[1].lease_token, sim: baitSim })
        ]);
        const okCount = acksC1.filter(r => r.status === 'fulfilled' && r.value.estado === 'EN_PROCESO').length;
        const busyCount = acksC1.filter(r => r.status === 'rejected' && r.reason && r.reason.code === 'DEVICE_DISPATCH_BUSY').length;
        assert.strictEqual(okCount, 1, 'C1: exactamente 1 /ack debe pasar a EN_PROCESO');
        assert.strictEqual(busyCount, 1, 'C1: el segundo /ack debe rechazarse con DEVICE_DISPATCH_BUSY');
        console.log('✓ C1 aprobado (2 /ack concurrentes -> 1 EN_PROCESO + 1 DEVICE_DISPATCH_BUSY)');

        // C2: Dos workers intentando despachar simultáneamente (el primero sigue EN_PROCESO)
        const recItem = pull1.mensajes.find((m, idx) => acksC1[idx].status === 'rejected');
        await assert.rejects(
            () => svc.ackMensaje(devAuth, recItem.mensaje_uuid, { leaseToken: recItem.lease_token, sim: baitSim }),
            (err) => err && err.code === 'DEVICE_DISPATCH_BUSY'
        );
        console.log('✓ C2 aprobado (segundo worker bloqueado mientras existe 1 EN_PROCESO)');

        // C3: Reinscripción concurrente con m1 EN_PROCESO, m2 RECIBIDO y m3 PENDIENTE asignado directo
        const m3 = await svc.encolarMensajeSms({
            destino: '+525533333333',
            cuerpo: `${prefix}_M3`,
            idempotencyKey: `${prefix}_M3`,
            dispositivoAsignadoId: created.id
        });
        const bait2 = { ...baitSim, cardId: 11, subId: 14 };
        // Refuerzo anti-suplantación: el admin solo puede validar la SIM que el
        // dispositivo ya reportó en su telemetría reciente. Primero el dispositivo
        // anuncia la nueva tarjeta vía heartbeat (queda requires_revalidation=1
        // y obs_sim_card_id=11); recién entonces validarSimDispositivo la acepta
        // y reconcilia la cola (reinscripción).
        const hb2 = await svc.registrarHeartbeat(devAuth, { sim: bait2 }, '127.0.0.1');
        assert.strictEqual(hb2.sim_error && hb2.sim_error.code, 'SIM_CARD_ID_MISMATCH');
        assert.strictEqual(hb2.requires_revalidation, 1);
        await svc.validarSimDispositivo(created.id, {
            identity_mode: 'CARD_ID',
            sim: bait2,
            motivo: 'Reinscripción controlada prueba C3'
        }, 1, '127.0.0.1');

        // El ganador del /ack concurrente de C1 es indistinto (carrera real):
        // quien ganó queda EN_PROCESO -> UNCERTAIN_DISPATCH; quien perdió (RECIBIDO)
        // se libera a PENDIENTE sin dispositivo. No asumir m1/m2 fijos.
        const winnerMsg = pull1.mensajes.find((m, idx) => acksC1[idx].status === 'fulfilled');
        const [[rowWin]] = await pool.query('SELECT estado, error_codigo FROM sms_gateway_cola WHERE mensaje_uuid = ?', [winnerMsg.mensaje_uuid]);
        assert.strictEqual(rowWin.estado, 'UNCERTAIN_DISPATCH');
        assert.strictEqual(rowWin.error_codigo, 'UNCERTAIN_DISPATCH_SIM_REVALIDATED');

        const [[rowM2]] = await pool.query('SELECT estado, dispositivo_asignado_id, lease_token, claimed_sim_epoch FROM sms_gateway_cola WHERE mensaje_uuid = ?', [recItem.mensaje_uuid]);
        assert.strictEqual(rowM2.estado, 'PENDIENTE');
        assert.strictEqual(rowM2.dispositivo_asignado_id, null);
        assert.strictEqual(rowM2.lease_token, null);
        assert.strictEqual(rowM2.claimed_sim_epoch, null);

        await assert.rejects(
            () => svc.ackMensaje(devAuth, recItem.mensaje_uuid, { leaseToken: recItem.lease_token, sim: bait2 }),
            (err) => err && err.code === 'SMS_NOT_ASSIGNED_TO_DEVICE'
        );

        const [[rowM3]] = await pool.query('SELECT estado, error_codigo FROM sms_gateway_cola WHERE id = ?', [m3.id]);
        assert.strictEqual(rowM3.estado, 'CANCELADO');
        assert.strictEqual(rowM3.error_codigo, 'SMS_CANCELLED_SIM_REENROLLMENT');
        await assert.rejects(
            () => svc.reencolarManual(m3.id, 1, '127.0.0.1'),
            (err) => err && err.code === 'INVALID_REQUEUE_STATE'
        );
        console.log('✓ C3 aprobado (ganador EN_PROCESO -> UNCERTAIN_DISPATCH, perdedor RECIBIDO -> PENDIENTE libre + 403 SMS_NOT_ASSIGNED_TO_DEVICE, m3 PENDIENTE directo -> CANCELADO sin reencolarManual)');

        // C4: Idempotencia de migración 004 sin degradar CARD_ID ni reiniciar epoch ni alterar históricos ICCID
        const [[beforeC4]] = await pool.query(
            'SELECT sim_identity_mode, sim_identity_epoch, sim_card_id FROM sms_gateway_dispositivos WHERE id = ?',
            [created.id]
        );
        const [[histIccidBefore]] = await pool.query(
            "SELECT COUNT(*) AS c FROM sms_gateway_dispositivos WHERE sim_identity_mode = 'ICCID' AND sim_is_embedded IS NULL AND sim_identity_epoch = 1"
        );
        await ejecutarMigracion004EnConexion(pool);
        const [[afterC4]] = await pool.query(
            'SELECT sim_identity_mode, sim_identity_epoch, sim_card_id FROM sms_gateway_dispositivos WHERE id = ?',
            [created.id]
        );
        const [[histIccidAfter]] = await pool.query(
            "SELECT COUNT(*) AS c FROM sms_gateway_dispositivos WHERE sim_identity_mode = 'ICCID' AND sim_is_embedded IS NULL AND sim_identity_epoch = 1"
        );
        assert.strictEqual(afterC4.sim_identity_mode, beforeC4.sim_identity_mode);
        assert.strictEqual(afterC4.sim_identity_epoch, beforeC4.sim_identity_epoch);
        assert.strictEqual(afterC4.sim_card_id, beforeC4.sim_card_id);
        assert.strictEqual(Number(histIccidAfter.c), Number(histIccidBefore.c));
        // F10.4: el conteo historico exacto (12) era fixture de la instancia
        // desechable original; en una instancia fresca lo verificable es la
        // preservacion antes/despues de la reejecucion idempotente.
        console.log('✓ C4 aprobado (reejecución idempotente de 004 preserva CARD_ID, epoch e históricos ICCID)');
    } finally {
        await pool.end();
    }
}

main().catch((err) => {
    console.error('Error en C1-C4:', err);
    process.exit(1);
});
