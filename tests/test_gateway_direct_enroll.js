'use strict';
/**
 * Fase 10.4 (A2+E2): contrato de enrolamiento DIRECTO.
 * Sustituye a la suite historica two-phase: ya no existe confirmacion ni
 * secreto pendiente; el enrolamiento persiste el secreto definitivo en la
 * misma transaccion y el dispositivo nace ACTIVO y autenticable.
 * El doble FALLA si el servicio referencia sms_gateway_enrolamientos_pendientes
 * (prueba de desacoplamiento real de la tabla 006) y verifica que FCM ya no
 * se acepta/persiste (E2). Cero MySQL real.
 */
const assert = require('assert');
const { createSmsGatewayService, hashToken, sanitizeDeviceRow } = require('../smsGatewayService');

async function runTests() {
  const tokenPlain = 'gwe_test_direct_enroll_token_12345';
  const tokenHash = hashToken(tokenPlain);

  function makeMockDb({ expired = false } = {}) {
    let dev = {
      id: 35,
      device_uuid: '85e67b77-0889-48f6-8574-fade91135274',
      estado: 'PENDIENTE_ENROLAMIENTO',
      secret_hash: null,
      secret_prefix: null,
      secret_version: 2,
      enrollment_token_hash: tokenHash,
      enrollment_expires_at: expired ? new Date(Date.now() - 60_000) : new Date(Date.now() + 600_000),
      enrollment_vigente: expired ? 0 : 1,
      fcm_token: 'fcm_legado_pendiente',
      modelo: null, android_version: null, oneui_version: null, app_version: null,
      sim_validada: 0, sim_identity_mode: 'UNVERIFIED', sim_card_id: null,
      sim_iccid_hash: null, iccid_accesible: 0, sim_is_embedded: null,
      sim_mcc: null, sim_mnc: null, sim_slot_index: null, sim_carrier_id: null,
      sim_mcc_mnc: null, sim_sub_id_actual: null, sim_identity_epoch: 0,
      requires_revalidation: 0, send_sms_concedido: 0,
      read_phone_state_concedido: 0, ecm_desbloqueado: 0, bateria_sin_restricciones: 0,
      dispatch_authorized_until: null,
    };
    const audits = [];
    const mockConn = {
      async execute(sql, params = []) {
        if (sql.includes('enrolamientos_pendientes')) {
          const e = new Error('ER_NO_SUCH_TABLE: sms_gateway_enrolamientos_pendientes referenced');
          e.code = 'ER_NO_SUCH_TABLE';
          throw e;
        }
        if (sql.includes('FROM sms_gateway_dispositivos') && sql.includes('enrollment_token_hash = ?')) {
          if (params[0] === dev.enrollment_token_hash) return [[{ ...dev }]];
          return [[]];
        }
        if (sql.includes('UPDATE sms_gateway_dispositivos') && sql.includes("estado = 'ACTIVO'")) {
          dev.estado = 'ACTIVO';
          dev.secret_hash = params[0];
          dev.secret_prefix = params[1];
          dev.modelo = params[2];
          dev.enrollment_token_hash = null;
          dev.enrollment_expires_at = null;
          dev.fcm_token = null;
          dev.send_sms_concedido = params[6];
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('SELECT') && sql.includes('secret_hash, estado') && sql.includes('device_uuid = ?')) {
          if (params[0] === dev.device_uuid) return [[{ ...dev }]];
          return [[]];
        }
        if (sql.includes('SELECT * FROM sms_gateway_dispositivos WHERE id = ?')) {
          return [[{ ...dev }]];
        }
        if (sql.includes('UPDATE sms_gateway_dispositivos') && sql.includes('fcm_token = NULL') && sql.includes('ultimo_heartbeat_at')) {
          dev.fcm_token = null;
          if (params[0] !== null && params[0] !== undefined) dev.modelo = params[0];
          dev.ultimo_heartbeat_at = new Date();
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('SELECT dispatch_authorized_until FROM sms_gateway_dispositivos')) {
          return [[{ dispatch_authorized_until: new Date(Date.now() + 60000) }]];
        }
        if (sql.includes('INSERT INTO sms_gateway_auditoria')) {
          audits.push({ evento: params[3], detalle: JSON.parse(params[6]) });
          return [{ insertId: audits.length }];
        }
        return [[]];
      },
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
    };
    const pool = {
      async getConnection() { return mockConn; },
      async execute(s, p) { return mockConn.execute(s, p); },
    };
    return { svc: createSmsGatewayService({ pool }), getDev: () => dev, audits };
  }

  // 1. Enrolamiento directo: secreto definitivo inmediato, ACTIVO autenticable,
  //    sin confirmacion posterior ni dependencia de pendientes. Incluso con
  //    twoPhase:true legado (ignorado) y fcmToken legado (ignorado, E2).
  {
    const { svc, getDev, audits } = makeMockDb();
    assert.strictEqual(typeof svc.confirmarEnrolamiento, 'undefined', 'confirmarEnrolamiento debe estar retirado');
    assert.strictEqual(typeof svc.limpiarEnrolamientosPendientesExpirados, 'undefined', 'limpieza de pendientes retirada');

    const res = await svc.enrolarDispositivo(
      { enrollmentToken: tokenPlain, twoPhase: true, fcmToken: 'fcm_no_debe_guardarse_xyz', modelo: 'SM-S938B' },
      '127.0.0.1'
    );
    assert.ok(res.device_secret && res.device_secret.startsWith('gw1_'));
    assert.strictEqual(res.estado, 'ACTIVO');
    assert.strictEqual(getDev().secret_hash, hashToken(res.device_secret), 'hash definitivo persistido en la misma transaccion');
    assert.strictEqual(getDev().estado, 'ACTIVO');
    assert.strictEqual(getDev().enrollment_token_hash, null, 'token consumido (single-use)');
    assert.strictEqual(getDev().fcm_token, null, 'E2: fcmToken del cliente no se persiste');
    assert.ok(audits.some(a => a.evento === 'DISPOSITIVO_ENROLADO'));
    assert.ok(!audits.some(a => a.evento === 'DISPOSITIVO_ENROLAMIENTO_CONFIRMADO'));

    // Autenticable de inmediato con el secreto devuelto.
    const auth = await svc.autenticarDispositivo({
      deviceUuid: res.device_uuid, bearerToken: res.device_secret, auditFailedAttempts: false
    });
    assert.strictEqual(auth.id, 35);
    assert.strictEqual(auth.estado, 'ACTIVO');

    // Token reutilizado -> rechazo (single-use).
    await assert.rejects(
      () => svc.enrolarDispositivo({ enrollmentToken: tokenPlain }, '127.0.0.1'),
      (e) => e.code === 'INVALID_ENROLLMENT_TOKEN'
    );
  }

  // 2. Token vencido -> rechazo sin hash definitivo ni enrolamiento.
  {
    const { svc, getDev, audits } = makeMockDb({ expired: true });
    await assert.rejects(
      () => svc.enrolarDispositivo({ enrollmentToken: tokenPlain }, '127.0.0.1'),
      (e) => e.code === 'ENROLLMENT_TOKEN_EXPIRED'
    );
    assert.strictEqual(getDev().secret_hash, null);
    assert.strictEqual(getDev().estado, 'PENDIENTE_ENROLAMIENTO');
    assert.ok(!audits.some(a => a.evento === 'DISPOSITIVO_ENROLADO'));
  }

  // 3. E2 heartbeat: no acepta FCM, limpia el valor legado y no expone has_fcm_token.
  {
    const { svc, getDev } = makeMockDb();
    const res = await svc.enrolarDispositivo({ enrollmentToken: tokenPlain }, '127.0.0.1');
    getDev().fcm_token = 'fcm_legado_heartbeat';
    await svc.registrarHeartbeat(
      { id: 35, device_uuid: res.device_uuid },
      { fcmToken: 'fcm_nuevo_no_debe_guardarse', modelo: 'SM-S938B' },
      '127.0.0.1'
    );
    assert.strictEqual(getDev().fcm_token, null, 'heartbeat limpia fcm_token sin aceptarlo');
    const sanitized = sanitizeDeviceRow(getDev());
    assert.ok(!Object.prototype.hasOwnProperty.call(sanitized, 'has_fcm_token'), 'has_fcm_token retirado');
  }

  console.log('ALL_GATEWAY_DIRECT_ENROLL_TESTS_PASSED (8/8)');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
