const assert = require('assert');
const { createSmsGatewayService, hashToken, DEFAULT_DISPATCH_TTL_MS } = require('../smsGatewayService');

async function runTests() {
  let dev = {
    id: 35,
    device_uuid: '85e67b77-0889-48f6-8574-fade91135274',
    estado: 'ACTIVO',
    sim_validada: 1,
    requires_revalidation: 0,
    sim_identity_mode: 'CARD_ID',
    sim_card_id: 10,
    sim_is_embedded: 0,
    sim_identity_epoch: 7,
    secret_version: 5,
    send_sms_concedido: 1,
    auth_generation: 1,
  };
  let auths = [];
  let nextAuthId = 1;

  const mockConn = {
    async execute(sql, params) {
      if (sql.includes('SELECT * FROM sms_gateway_dispositivos WHERE id = ?')) {
        return [[{ ...dev }]];
      }
      if (sql.includes('UPDATE sms_gateway_dispositivos SET send_sms_concedido = ?, auth_generation =')) {
        dev.send_sms_concedido = params[0];
        dev.auth_generation += params[1];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT INTO sms_gateway_dispatch_authorizations')) {
        const rec = {
          id: nextAuthId++,
          auth_token_hash: params[0],
          dispositivo_id: params[1],
          device_uuid: params[2],
          mensaje_uuid: params[3],
          secret_version: params[4],
          sim_identity_epoch: params[5],
          auth_generation: params[6],
          ttl_sec: params[7],
          estado: 'ISSUED',
          vigente: 1,
        };
        auths.push(rec);
        return [{ insertId: rec.id }];
      }
      if (sql.includes('FROM sms_gateway_dispatch_authorizations') && sql.includes('WHERE auth_token_hash = ?')) {
        const found = auths.find(a => a.auth_token_hash === params[0]);
        return [found ? [{ ...found }] : []];
      }
      if (sql.includes("UPDATE sms_gateway_dispatch_authorizations SET estado = 'REVOKED'") && sql.includes("estado = 'ISSUED'")) {
        for (const a of auths) {
          if (a.dispositivo_id === params[0] && a.estado === 'ISSUED') a.estado = 'REVOKED';
        }
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("SELECT COUNT(*) AS total FROM sms_gateway_dispatch_authorizations WHERE dispositivo_id = ? AND estado = 'COMMITTED'")) {
        const total = auths.filter(a => a.dispositivo_id === params[0] && a.estado === 'COMMITTED').length;
        return [[{ total }]];
      }
      if (sql.includes("UPDATE sms_gateway_dispatch_authorizations SET estado = 'COMMITTED'")) {
        const a = auths.find(x => x.id === params[0] && x.estado === 'ISSUED');
        if (a) a.estado = 'COMMITTED';
        return [{ affectedRows: a ? 1 : 0 }];
      }
      if (sql.includes("UPDATE sms_gateway_dispatch_authorizations SET estado = 'EXPIRED'")) {
        const a = auths.find(x => x.id === params[0]);
        if (a) a.estado = 'EXPIRED';
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("UPDATE sms_gateway_dispatch_authorizations SET estado = 'REVOKED'")) {
        const a = auths.find(x => x.id === params[0]);
        if (a) a.estado = 'REVOKED';
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM sms_gateway_cola') && sql.includes('WHERE mensaje_uuid = ?')) {
        // F10.1/H-02: fixture de cola válida (asignada a este dispositivo,
        // EN_PROCESO, lease y mensaje vigentes, época SIM coincidente). Sin
        // esta fila, prepare/commit rechazan con SMS_MESSAGE_NOT_FOUND.
        return [[{
          id: 900,
          estado: 'EN_PROCESO',
          dispositivo_asignado_id: dev.id,
          claimed_sim_epoch: dev.sim_identity_epoch,
          lease_vigente: 1,
          message_vigente: 1,
        }]];
      }
      return [{ affectedRows: 1 }];
    },
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
  };

  const svc = createSmsGatewayService({
    pool: { async getConnection() { return mockConn; }, async execute(s, p) { return mockConn.execute(s, p); } },
  });

  // 1. Autorización válida -> compromiso válido -> replay rechazado
  {
    const auth = await svc.prepararAutorizacionDespacho(dev, 'msg-uuid-1');
    assert.ok(auth.dispatch_auth_token.startsWith('gwa_'));
    // F10.3/E (H-08.1): el TTL emitido coincide con la expiración INSERTada
    // (INTERVAL ttl_sec) y con la ventana dispatch_ttl_ms por defecto.
    assert.strictEqual(auth.dispatch_ttl_ms, DEFAULT_DISPATCH_TTL_MS);
    const recTtl = auths.find(a => a.auth_token_hash === hashToken(auth.dispatch_auth_token));
    assert.strictEqual(recTtl.ttl_sec * 1000, auth.dispatch_ttl_ms);
    const authTtl = await svc.prepararAutorizacionDespacho(dev, 'msg-uuid-ttl', { ttlMs: 45000 });
    assert.strictEqual(authTtl.dispatch_ttl_ms, 45000);
    assert.strictEqual(auths.find(a => a.auth_token_hash === hashToken(authTtl.dispatch_auth_token)).ttl_sec, 45);
    const committed = await svc.comprometerDespacho(dev, 'msg-uuid-1', auth.dispatch_auth_token);
    assert.strictEqual(committed.committed, true);

    await assert.rejects(
      () => svc.comprometerDespacho(dev, 'msg-uuid-1', auth.dispatch_auth_token),
      (e) => e.code === 'DISPATCH_AUTH_ALREADY_USED'
    );

    // Revocación mientras existe despacho COMMITTED -> PENDIENTE_DESPACHOS_ACTIVOS
    const revPending = await svc.configurarPermisoEnvioDispositivo(35, { sendSmsConcedido: false, motivo: 'Revocar con despacho activo' });
    assert.strictEqual(revPending.revocacion_efectiva, false);
    assert.strictEqual(revPending.estado_revocacion, 'PENDIENTE_DESPACHOS_ACTIVOS');
    assert.strictEqual(revPending.despachos_comprometidos_activos, 1);

    // Resolver despacho activo -> nueva revocación es EFECTIVA
    auths[0].estado = 'COMPLETED';
    const revEffective = await svc.configurarPermisoEnvioDispositivo(35, { sendSmsConcedido: false, motivo: 'Confirmar revocacion efectiva' });
    assert.strictEqual(revEffective.revocacion_efectiva, true);
    assert.strictEqual(revEffective.estado_revocacion, 'EFECTIVA');
  }

  // 2. Permiso en 0 -> preparar autorización rechazado
  {
    dev.send_sms_concedido = 0;
    await assert.rejects(
      () => svc.prepararAutorizacionDespacho(dev, 'msg-uuid-2'),
      (e) => e.code === 'DISPATCH_NOT_AUTHORIZED'
    );
  }

  // 3. Revocación después de preparar y antes de comprometer -> compromiso rechazado
  {
    dev.send_sms_concedido = 1;
    const auth = await svc.prepararAutorizacionDespacho(dev, 'msg-uuid-3');
    await svc.configurarPermisoEnvioDispositivo(35, { sendSmsConcedido: false, motivo: 'Revocar antes de commit' });
    await assert.rejects(
      () => svc.comprometerDespacho(dev, 'msg-uuid-3', auth.dispatch_auth_token),
      (e) => e.code === 'DISPATCH_PERMISSION_REVOKED'
    );
  }

  // 4. Autorización de otro mensaje, expirada, época SIM incorrecta, secret_version incorrecta
  {
    dev.send_sms_concedido = 1;
    const auth = await svc.prepararAutorizacionDespacho(dev, 'msg-uuid-4');

    await assert.rejects(
      () => svc.comprometerDespacho(dev, 'msg-otro-uuid', auth.dispatch_auth_token),
      (e) => e.code === 'DISPATCH_AUTH_INVALID'
    );

    const rec = auths.find(a => a.auth_token_hash === hashToken(auth.dispatch_auth_token));
    rec.vigente = 0;
    await assert.rejects(
      () => svc.comprometerDespacho(dev, 'msg-uuid-4', auth.dispatch_auth_token),
      (e) => e.code === 'DISPATCH_AUTH_EXPIRED'
    );

    const auth2 = await svc.prepararAutorizacionDespacho(dev, 'msg-uuid-5');
    dev.sim_identity_epoch = 8;
    await assert.rejects(
      () => svc.comprometerDespacho(dev, 'msg-uuid-5', auth2.dispatch_auth_token),
      (e) => e.code === 'DISPATCH_AUTH_STALE'
    );
    dev.sim_identity_epoch = 7;

    const auth3 = await svc.prepararAutorizacionDespacho(dev, 'msg-uuid-6');
    dev.secret_version = 6;
    await assert.rejects(
      () => svc.comprometerDespacho(dev, 'msg-uuid-6', auth3.dispatch_auth_token),
      (e) => e.code === 'DISPATCH_AUTH_STALE'
    );
  }

  console.log('ALL_GATEWAY_DISPATCH_AUTH_TESTS_PASSED (10/10)');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
