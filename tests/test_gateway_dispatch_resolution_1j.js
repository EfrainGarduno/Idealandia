const assert = require('assert');
const { createSmsGatewayService, hashToken } = require('../smsGatewayService');

// Etapa 1J: resolución de autorizaciones COMMITTED dentro de reportarResultado().
// Mock en memoria: sin MySQL, sin SMS, sin dispositivo real.
async function runTests() {
  let passed = 0;
  const ok = (name) => { passed++; console.log(`ok ${passed} - ${name}`); };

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
  let cola = [];
  let audits = [];
  let nextAuthId = 1;
  let nextColaId = 100;
  let snapshot = null;
  let failColaUpdate = false;

  const authByUuid = (uuid) => auths.filter(a => a.mensaje_uuid === uuid).sort((x, y) => y.id - x.id)[0];
  const colaByUuid = (uuid) => cola.find(c => c.mensaje_uuid === uuid);
  const committedCount = () => auths.filter(a => a.dispositivo_id === dev.id && a.estado === 'COMMITTED').length;

  const mockConn = {
    async execute(rawSql, params = []) {
      const sql = String(rawSql).replace(/\s+/g, ' ');
      if (sql.includes("AS despachos_comprometidos_activos") && sql.includes('ORDER BY id DESC')) {
        return [[{ ...dev, despachos_comprometidos_activos: committedCount() }]];
      }
      if (sql.includes('SELECT id FROM sms_gateway_dispositivos WHERE id = ?')) {
        return [[{ id: dev.id }]];
      }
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
          estado: 'ISSUED',
          vigente: 1,
        };
        auths.push(rec);
        return [{ insertId: rec.id }];
      }
      if (sql.includes('FROM sms_gateway_dispatch_authorizations') && sql.includes('WHERE dispositivo_id = ? AND mensaje_uuid = ?')) {
        const found = auths
          .filter(a => a.dispositivo_id === params[0] && a.mensaje_uuid === params[1] && ['COMMITTED', 'COMPLETED', 'UNCERTAIN'].includes(a.estado))
          .sort((x, y) => y.id - x.id)[0];
        return [found ? [{ id: found.id, estado: found.estado }] : []];
      }
      if (sql.includes('FROM sms_gateway_dispatch_authorizations') && sql.includes('WHERE auth_token_hash = ?')) {
        const found = auths.find(a => a.auth_token_hash === params[0]);
        return [found ? [{ ...found }] : []];
      }
      if (sql.includes("UPDATE sms_gateway_dispatch_authorizations SET estado = ?, resolved_at = UTC_TIMESTAMP()")) {
        const a = auths.find(x => x.id === params[1] && x.estado === 'COMMITTED');
        if (a) a.estado = params[0];
        return [{ affectedRows: a ? 1 : 0 }];
      }
      if (sql.includes("UPDATE sms_gateway_dispatch_authorizations SET estado = 'REVOKED'") && sql.includes("dispositivo_id = ? AND estado = 'ISSUED'")) {
        let n = 0;
        for (const a of auths) {
          if (a.dispositivo_id === params[0] && a.estado === 'ISSUED') { a.estado = 'REVOKED'; n++; }
        }
        return [{ affectedRows: n }];
      }
      if (sql.includes("SELECT COUNT(*) AS total FROM sms_gateway_dispatch_authorizations WHERE dispositivo_id = ? AND estado = 'COMMITTED'")) {
        return [[{ total: committedCount() }]];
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
        const row = colaByUuid(params[0]);
        if (row) return [[{ ...row, lease_vigente: row.lease_vigente ?? 1, message_vigente: 1 }]];
        // F10.1/H-02: solo las consultas de validación de prepare/commit (alias
        // lease_vigente + claimed_sim_epoch) reciben una fila sintética válida
        // cuando el escenario no sembró cola; el resto conserva el [] histórico.
        if (sql.includes('lease_vigente') && sql.includes('claimed_sim_epoch')) {
          return [[{ id: 900, mensaje_uuid: params[0], estado: 'EN_PROCESO', dispositivo_asignado_id: dev.id, claimed_sim_epoch: dev.sim_identity_epoch, lease_vigente: 1, message_vigente: 1 }]];
        }
        return [[]];
      }
      if (sql.includes('UPDATE sms_gateway_cola')) {
        if (failColaUpdate) throw new Error('cola update boom');
        const m = sql.match(/SET estado = '([A-Z_]+)'/);
        const row = cola.find(c => c.id === params[params.length - 1]);
        if (row && m) row.estado = m[1];
        return [{ affectedRows: row ? 1 : 0 }];
      }
      if (sql.includes('UPDATE notificaciones_historial')) {
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT INTO sms_gateway_auditoria')) {
        audits.push({ evento: params[3], detalle: params[6] ? JSON.parse(params[6]) : null });
        return [{ insertId: audits.length }];
      }
      return [{ affectedRows: 1 }];
    },
    async beginTransaction() {
      snapshot = JSON.parse(JSON.stringify({ dev, auths, cola, audits, nextAuthId, nextColaId }));
    },
    async commit() { snapshot = null; },
    async rollback() {
      if (snapshot) {
        dev = snapshot.dev;
        auths = snapshot.auths;
        cola = snapshot.cola;
        audits = snapshot.audits;
        nextAuthId = snapshot.nextAuthId;
        nextColaId = snapshot.nextColaId;
      }
      snapshot = null;
    },
    release() {},
  };

  const svc = createSmsGatewayService({
    pool: { async getConnection() { return mockConn; }, async execute(s, p) { return mockConn.execute(s, p); } },
  });
  const deviceAuth = { id: 35, device_uuid: dev.device_uuid };

  async function seedCommitted(uuid, colaEstado = 'EN_PROCESO') {
    const lease = `lease-${uuid}`;
    const auth = await svc.prepararAutorizacionDespacho(dev, uuid);
    await svc.comprometerDespacho(dev, uuid, auth.dispatch_auth_token);
    cola.push({
      id: nextColaId++,
      mensaje_uuid: uuid,
      dispositivo_asignado_id: dev.id,
      historial_id: null,
      estado: colaEstado,
      lease_token: lease,
      intentos: 0,
      max_intentos: 3,
    });
    assert.strictEqual(authByUuid(uuid).estado, 'COMMITTED');
    return lease;
  }

  // 1. ENVIADO (SENT_OK) resuelve COMMITTED -> COMPLETED en la misma transacción.
  {
    const lease = await seedCommitted('msg-r1');
    const res = await svc.reportarResultado(deviceAuth, 'msg-r1', {
      leaseToken: lease, estadoResultado: 'ENVIADO', subIdUsado: 13, carrierResultCode: -1,
    });
    assert.strictEqual(authByUuid('msg-r1').estado, 'COMPLETED');
    assert.strictEqual(colaByUuid('msg-r1').estado, 'ENVIADO');
    assert.strictEqual(res.dispatch_authorization, 'COMPLETED');
    assert.ok(audits.some(a => a.evento === 'DESPACHO_AUTORIZACION_RESUELTA' && a.detalle.estado_nuevo === 'COMPLETED'));
    ok('ENVIADO resuelve COMMITTED->COMPLETED con auditoría');
  }

  // 2. ENVIADO duplicado es idempotente y no inventa otra resolución.
  {
    const res = await svc.reportarResultado(deviceAuth, 'msg-r1', { estadoResultado: 'ENVIADO' });
    assert.strictEqual(res.idempotent, true);
    assert.strictEqual(res.dispatch_authorization, 'COMPLETED');
    assert.strictEqual(authByUuid('msg-r1').estado, 'COMPLETED');
    ok('ENVIADO duplicado idempotente con autorización COMPLETED');
  }

  // 3. ENTREGADO posterior mantiene COMPLETED.
  {
    const res = await svc.reportarResultado(deviceAuth, 'msg-r1', { estadoResultado: 'ENTREGADO', carrierResultCode: -1 });
    assert.strictEqual(colaByUuid('msg-r1').estado, 'ENTREGADO');
    assert.strictEqual(authByUuid('msg-r1').estado, 'COMPLETED');
    assert.strictEqual(res.dispatch_authorization, 'COMPLETED');
    ok('ENTREGADO tras ENVIADO mantiene COMPLETED');
  }

  // 4. UNCERTAIN_DISPATCH resuelve COMMITTED -> UNCERTAIN.
  {
    const lease = await seedCommitted('msg-r4');
    const res = await svc.reportarResultado(deviceAuth, 'msg-r4', {
      leaseToken: lease, estadoResultado: 'UNCERTAIN_DISPATCH', errorCodigo: 'UNCERTAIN_CALLBACK_TIMEOUT',
    });
    assert.strictEqual(authByUuid('msg-r4').estado, 'UNCERTAIN');
    assert.strictEqual(colaByUuid('msg-r4').estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(res.dispatch_authorization, 'UNCERTAIN');
    ok('UNCERTAIN_DISPATCH resuelve COMMITTED->UNCERTAIN');
  }

  // 5. Resultado tardío ENVIADO sobre UNCERTAIN: 409, autorización intacta.
  {
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-r4', { estadoResultado: 'ENVIADO' }),
      (e) => e.code === 'INVALID_RESULT_TRANSITION'
    );
    assert.strictEqual(authByUuid('msg-r4').estado, 'UNCERTAIN');
    ok('resultado tardío sobre UNCERTAIN rechazado sin sobrescribir');
  }

  // 6. UNCERTAIN duplicado idempotente.
  {
    const res = await svc.reportarResultado(deviceAuth, 'msg-r4', { estadoResultado: 'UNCERTAIN_DISPATCH' });
    assert.strictEqual(res.idempotent, true);
    assert.strictEqual(authByUuid('msg-r4').estado, 'UNCERTAIN');
    ok('UNCERTAIN duplicado idempotente');
  }

  // 7. ERROR desde EN_PROCESO sin fallo pre-envío -> UNCERTAIN.
  {
    const lease = await seedCommitted('msg-r7');
    await svc.reportarResultado(deviceAuth, 'msg-r7', {
      leaseToken: lease, estadoResultado: 'ERROR', preSendFailure: false, errorCodigo: 'SMS_MANAGER_ERROR',
    });
    assert.strictEqual(colaByUuid('msg-r7').estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(authByUuid('msg-r7').estado, 'UNCERTAIN');
    ok('ERROR ambiguo (no pre-envío) resuelve UNCERTAIN');
  }

  // 8. ERROR con fallo pre-envío confirmado -> COMPLETED (cierre determinista, sin radio).
  {
    const lease = await seedCommitted('msg-r8');
    const res = await svc.reportarResultado(deviceAuth, 'msg-r8', {
      leaseToken: lease, estadoResultado: 'ERROR', preSendFailure: true, retryable: false, errorCodigo: 'RADIO_OFF',
    });
    assert.strictEqual(colaByUuid('msg-r8').estado, 'ERROR');
    assert.strictEqual(authByUuid('msg-r8').estado, 'COMPLETED');
    assert.strictEqual(res.dispatch_authorization, 'COMPLETED');
    ok('ERROR pre-envío confirmado resuelve COMPLETED');
  }

  // 9. Rollback: si falla la actualización de cola, la autorización vuelve a COMMITTED.
  {
    const lease = await seedCommitted('msg-r9');
    failColaUpdate = true;
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-r9', { leaseToken: lease, estadoResultado: 'ENVIADO' }),
      (e) => e.message === 'cola update boom'
    );
    failColaUpdate = false;
    assert.strictEqual(authByUuid('msg-r9').estado, 'COMMITTED');
    assert.strictEqual(colaByUuid('msg-r9').estado, 'EN_PROCESO');
    ok('rollback transaccional restaura COMMITTED y cola EN_PROCESO');
  }

  // 10. Lease incorrecto: no se resuelve nada.
  {
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-r9', { leaseToken: 'lease-equivocado', estadoResultado: 'ENVIADO' }),
      (e) => e.code === 'LEASE_TOKEN_MISMATCH'
    );
    assert.strictEqual(authByUuid('msg-r9').estado, 'COMMITTED');
    ok('lease_token incorrecto no resuelve la autorización');
  }

  // 11. Resolver msg-r9 y revocar: revocación EFECTIVA (0 COMMITTED).
  {
    await svc.reportarResultado(deviceAuth, 'msg-r9', { leaseToken: 'lease-msg-r9', estadoResultado: 'ENVIADO' });
    assert.strictEqual(committedCount(), 0);
    const rev = await svc.configurarPermisoEnvioDispositivo(35, { sendSmsConcedido: false, motivo: 'Revocar tras resolver despachos' });
    assert.strictEqual(rev.estado_revocacion, 'EFECTIVA');
    assert.strictEqual(rev.revocacion_efectiva, true);
    assert.strictEqual(rev.despachos_comprometidos_activos, 0);
    ok('revocación EFECTIVA cuando no quedan COMMITTED');
  }

  // 12. Revocar con COMMITTED pendiente -> PENDIENTE_DESPACHOS_ACTIVOS.
  {
    dev.send_sms_concedido = 1;
    await seedCommitted('msg-r12');
    const rev = await svc.configurarPermisoEnvioDispositivo(35, { sendSmsConcedido: false, motivo: 'Revocar con despacho comprometido' });
    assert.strictEqual(rev.estado_revocacion, 'PENDIENTE_DESPACHOS_ACTIVOS');
    assert.strictEqual(rev.revocacion_efectiva, false);
    assert.strictEqual(rev.despachos_comprometidos_activos, 1);
    ok('revocación PENDIENTE_DESPACHOS_ACTIVOS con COMMITTED activo');
  }

  // 13. listarDispositivos expone contador y estado de revocación; al resolver cambia a EFECTIVA.
  {
    let list = await svc.listarDispositivos();
    assert.strictEqual(list[0].despachos_comprometidos_activos, 1);
    assert.strictEqual(list[0].estado_revocacion, 'PENDIENTE_DESPACHOS_ACTIVOS');
    assert.strictEqual(list[0].revocacion_efectiva, false);

    await svc.reportarResultado(deviceAuth, 'msg-r12', { leaseToken: 'lease-msg-r12', estadoResultado: 'ENVIADO' });
    list = await svc.listarDispositivos();
    assert.strictEqual(list[0].despachos_comprometidos_activos, 0);
    assert.strictEqual(list[0].estado_revocacion, 'EFECTIVA');
    assert.strictEqual(list[0].revocacion_efectiva, true);
    ok('listarDispositivos refleja COMMITTED activos y estado de revocación');
  }

  console.log(`ALL_GATEWAY_DISPATCH_RESOLUTION_1J_TESTS_PASSED (${passed}/${passed})`);
}

runTests().then(() => assert.ok(hashToken('x').length === 64)).catch((err) => {
  console.error(err);
  process.exit(1);
});
