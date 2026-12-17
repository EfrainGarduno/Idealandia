const assert = require('assert');
const { createSmsGatewayService } = require('../smsGatewayService');

function makeMockPool(initialDevice) {
  const state = {
    device: { ...initialDevice },
    audits: [],
    updates: [],
  };

  const conn = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params = []) {
      const s = String(sql).trim();
      if (s.includes('FROM sms_gateway_dispositivos WHERE id = ?')) {
        return [[{ ...state.device }]];
      }
      if (s.startsWith('SELECT id, mensaje_uuid, historial_id, estado, expires_at')) {
        return [[]];
      }
      if (s.startsWith('UPDATE sms_gateway_dispositivos')) {
        state.updates.push({ sql: s, params });
        if (s.includes('sim_validada = 1')) {
          state.device.sim_identity_mode = params[0];
          state.device.sim_card_id = params[1];
          state.device.sim_slot_index = params[2];
          state.device.sim_carrier_id = params[3];
          state.device.sim_mcc_mnc = params[8];
          state.device.sim_sub_id_actual = params[11];
          state.device.sim_identity_epoch = params[12];
          state.device.sim_validada = 1;
        }
        return [{ affectedRows: 1 }];
      }
      if (s.startsWith('INSERT INTO sms_gateway_auditoria')) {
        state.audits.push({ sql: s, params });
        return [{ insertId: state.audits.length }];
      }
      return [[]];
    },
    async query(sql, params) {
      return conn.execute(sql, params);
    },
  };

  const pool = {
    async getConnection() { return conn; },
    async execute(sql, params) { return conn.execute(sql, params); },
    async query(sql, params) { return conn.execute(sql, params); },
  };

  return { pool, state };
}

function baseDevice(overrides = {}) {
  return {
    id: 35,
    device_uuid: '85e67b77-0889-48f6-8574-fade91135274',
    estado: 'ACTIVO',
    sim_identity_mode: 'UNVERIFIED',
    sim_validada: 0,
    sim_card_id: 10,
    obs_sim_card_id: 10,
    obs_sim_is_embedded: 0,
    obs_sim_carrier_id: 2476,
    obs_sim_mcc_mnc: '334140',
    obs_sim_slot_index: 0,
    obs_sim_sub_id: 13,
    sim_identity_epoch: 1,
    send_sms_concedido: 1,
    requires_revalidation: 0,
    ultimo_heartbeat_at: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  };
}

function validPayload(overrides = {}) {
  return {
    identity_mode: 'CARD_ID',
    motivo: 'Validacion inicial controlada BAIT',
    sim: {
      loaded: true,
      isEmbedded: false,
      cardId: 10,
      carrierId: 2476,
      mccMnc: '334140',
      slotIndex: 0,
      subId: 13,
      carrier: 'BAIT',
      ...overrides,
    },
  };
}

(async () => {
  // 1. Revalidación de epoch 2 -> 3 con telemetría reciente -> aprobada, epoch 2 -> 3, send_sms_concedido intacto
  {
    const { pool, state } = makeMockPool(baseDevice({ sim_identity_epoch: 2 }));
    const svc = createSmsGatewayService({ pool });
    const res = await svc.validarSimDispositivo(35, validPayload(), 99, '127.0.0.1');
    assert.strictEqual(res.sim_validada, 1);
    assert.strictEqual(res.sim_identity_epoch, 3);
    assert.strictEqual(state.device.send_sms_concedido, 1);
    assert.ok(state.audits.length >= 1);
    const detalle = JSON.parse(state.audits[state.audits.length - 1].params[6]);
    assert.strictEqual(detalle.epoch, 3);
    assert.strictEqual(detalle.sim_identity_epoch_previous, 2);
    assert.strictEqual(detalle.sim_identity_epoch_new, 3);
  }

  // 1b. Validación inicial (epoch 0 -> 1)
  {
    const { pool, state } = makeMockPool(baseDevice({ sim_card_id: null, sim_identity_epoch: 0 }));
    const svc = createSmsGatewayService({ pool });
    const res = await svc.validarSimDispositivo(35, validPayload(), 99, '127.0.0.1');
    assert.strictEqual(res.sim_identity_epoch, 1);
    const detalle = JSON.parse(state.audits[state.audits.length - 1].params[6]);
    assert.strictEqual(detalle.epoch, 1);
    assert.strictEqual(detalle.sim_identity_epoch_previous, 0);
    assert.strictEqual(detalle.sim_identity_epoch_new, 1);
  }

  // 2. Telemetría vencida (> 15 min) -> 409 SIM_TELEMETRY_STALE + auditoría rechazo
  {
    const { pool, state } = makeMockPool(baseDevice({
      ultimo_heartbeat_at: new Date(Date.now() - 20 * 60_000).toISOString(),
    }));
    const svc = createSmsGatewayService({ pool });
    await assert.rejects(
      () => svc.validarSimDispositivo(35, validPayload(), 99, '127.0.0.1'),
      (e) => e.statusCode === 409 && e.code === 'SIM_TELEMETRY_STALE'
    );
    assert.strictEqual(state.audits.length, 1);
  }

  // 3. cardId diferente -> 409 SIM_TELEMETRY_MISMATCH
  {
    const { pool, state } = makeMockPool(baseDevice());
    const svc = createSmsGatewayService({ pool });
    await assert.rejects(
      () => svc.validarSimDispositivo(35, validPayload({ cardId: 99 }), 99, '127.0.0.1'),
      (e) => e.statusCode === 409 && e.code === 'SIM_TELEMETRY_MISMATCH'
    );
    assert.strictEqual(state.audits.length, 1);
  }

  // 4. isEmbedded=true -> 400 SIM_EMBEDDED_REJECTED
  {
    const { pool } = makeMockPool(baseDevice());
    const svc = createSmsGatewayService({ pool });
    await assert.rejects(
      () => svc.validarSimDispositivo(35, validPayload({ isEmbedded: true }), 99, '127.0.0.1'),
      (e) => e.statusCode === 400 && e.code === 'SIM_EMBEDDED_REJECTED'
    );
  }

  // 5. carrierId diferente -> 409 SIM_TELEMETRY_MISMATCH
  {
    const { pool } = makeMockPool(baseDevice());
    const svc = createSmsGatewayService({ pool });
    await assert.rejects(
      () => svc.validarSimDispositivo(35, validPayload({ carrierId: 1234 }), 99, '127.0.0.1'),
      (e) => e.statusCode === 409 && e.code === 'SIM_TELEMETRY_MISMATCH'
    );
  }

  // 6. MCC/MNC diferente -> 409 SIM_TELEMETRY_MISMATCH
  {
    const { pool } = makeMockPool(baseDevice());
    const svc = createSmsGatewayService({ pool });
    await assert.rejects(
      () => svc.validarSimDispositivo(35, validPayload({ mccMnc: '334020' }), 99, '127.0.0.1'),
      (e) => e.statusCode === 409 && e.code === 'SIM_TELEMETRY_MISMATCH'
    );
  }

  // 7. Cambio de slotIndex sin sustitución de SIM -> aprobada
  {
    const { pool } = makeMockPool(baseDevice());
    const svc = createSmsGatewayService({ pool });
    const res = await svc.validarSimDispositivo(35, validPayload({ slotIndex: 1 }), 99, '127.0.0.1');
    assert.strictEqual(res.sim_validada, 1);
  }

  // 8. Cambio de subscriptionId sin sustitución de SIM -> aprobada
  {
    const { pool } = makeMockPool(baseDevice());
    const svc = createSmsGatewayService({ pool });
    const res = await svc.validarSimDispositivo(35, validPayload({ subId: 42 }), 99, '127.0.0.1');
    assert.strictEqual(res.sim_validada, 1);
    assert.strictEqual(res.sim_sub_id_actual, 42);
  }

  console.log('ALL_VALIDAR_SIM_REFUERZO_TESTS_PASSED (8/8)');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
