const assert = require('assert');
const { createSmsGatewayService, hashToken } = require('../smsGatewayService');

// Etapa 1L: endurecimiento de autorizaciones, unicidad por dispositivo+UUID,
// rechazo de éxitos sin COMMITTED y ambigüedad explícita.
// Mock en memoria con mutex transaccional que serializa transacciones como el
// bloqueo FOR UPDATE del dispositivo en MySQL. Sin MySQL, sin SMS, sin dispositivo.
async function runTests() {
  let passed = 0;
  const ok = (name) => { passed++; console.log(`ok ${passed} - ${name}`); };

  const state = {
    dev: {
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
    },
    auths: [],
    cola: [],
    audits: [],
    nextAuthId: 1,
    nextColaId: 100,
  };
  let failAuthCas = false;

  const authByUuid = (uuid) => state.auths.filter((a) => a.mensaje_uuid === uuid);
  const colaByUuid = (uuid) => state.cola.find((c) => c.mensaje_uuid === uuid);
  const auditsFor = (uuid, evento) => state.audits.filter((a) => a.mensajeUuid === uuid && (!evento || a.evento === evento));

  let lockTail = Promise.resolve();
  function acquireTxLock() {
    let releaseLock;
    const wait = new Promise((resolve) => { releaseLock = resolve; });
    const prev = lockTail;
    lockTail = prev.then(() => wait);
    return prev.then(() => releaseLock);
  }

  function snapshotState() {
    return JSON.parse(JSON.stringify(state));
  }
  function restoreState(snap) {
    state.dev = snap.dev;
    state.auths = snap.auths;
    state.cola = snap.cola;
    state.audits = snap.audits;
    state.nextAuthId = snap.nextAuthId;
    state.nextColaId = snap.nextColaId;
  }

  async function executeOnState(rawSql, params = []) {
    const sql = String(rawSql).replace(/\s+/g, ' ');
    if (sql.includes('SELECT id FROM sms_gateway_dispositivos WHERE id = ?')) {
      return [[{ id: state.dev.id }]];
    }
    if (sql.includes('SELECT * FROM sms_gateway_dispositivos WHERE id = ?')) {
      return [[{ ...state.dev }]];
    }
    if (sql.includes('INSERT INTO sms_gateway_dispatch_authorizations')) {
      const rec = {
        id: state.nextAuthId++,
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
      state.auths.push(rec);
      return [{ insertId: rec.id }];
    }
    if (sql.includes('FROM sms_gateway_dispatch_authorizations') && sql.includes('WHERE dispositivo_id = ? AND mensaje_uuid = ?')) {
      const rows = state.auths
        .filter((a) => a.dispositivo_id === params[0] && a.mensaje_uuid === params[1])
        .sort((x, y) => x.id - y.id)
        .map((a) => ({ id: a.id, estado: a.estado, vigente: a.vigente }));
      return [rows];
    }
    if (sql.includes('FROM sms_gateway_dispatch_authorizations') && sql.includes('WHERE auth_token_hash = ?')) {
      const found = state.auths.find((a) => a.auth_token_hash === params[0]);
      return [found ? [{ ...found }] : []];
    }
    if (sql.includes("UPDATE sms_gateway_dispatch_authorizations SET estado = ?, resolved_at = UTC_TIMESTAMP()")) {
      if (failAuthCas) return [{ affectedRows: 0 }];
      const a = state.auths.find((x) => x.id === params[1] && x.estado === 'COMMITTED');
      if (a) a.estado = params[0];
      return [{ affectedRows: a ? 1 : 0 }];
    }
    if (sql.includes("UPDATE sms_gateway_dispatch_authorizations SET estado = 'COMMITTED'")) {
      const a = state.auths.find((x) => x.id === params[0] && x.estado === 'ISSUED');
      if (a) a.estado = 'COMMITTED';
      return [{ affectedRows: a ? 1 : 0 }];
    }
    if (sql.includes("UPDATE sms_gateway_dispatch_authorizations SET estado = 'EXPIRED'")) {
      const a = state.auths.find((x) => x.id === params[0] && (params.length < 2 || x.estado === 'ISSUED'));
      if (a) a.estado = 'EXPIRED';
      return [{ affectedRows: a ? 1 : 0 }];
    }
    if (sql.includes("UPDATE sms_gateway_dispatch_authorizations SET estado = 'REVOKED'")) {
      const a = state.auths.find((x) => x.id === params[0]);
      if (a) a.estado = 'REVOKED';
      return [{ affectedRows: a ? 1 : 0 }];
    }
    if (sql.includes('FROM sms_gateway_cola') && sql.includes('WHERE mensaje_uuid = ?')) {
      const row = colaByUuid(params[0]);
      if (row) return [[{ ...row, lease_vigente: row.lease_vigente ?? 1, message_vigente: 1 }]];
      // F10.1/H-02: solo las consultas de validación de prepare/commit (alias
      // lease_vigente + claimed_sim_epoch) reciben una fila sintética válida
      // cuando el escenario no sembró cola; el resto conserva el [] histórico.
      if (sql.includes('lease_vigente') && sql.includes('claimed_sim_epoch')) {
        return [[{ id: 900, mensaje_uuid: params[0], estado: 'EN_PROCESO', dispositivo_asignado_id: state.dev.id, claimed_sim_epoch: state.dev.sim_identity_epoch, lease_vigente: 1, message_vigente: 1 }]];
      }
      return [[]];
    }
    if (sql.includes('UPDATE sms_gateway_cola')) {
      const m = sql.match(/SET estado = '([A-Z_]+)'/);
      const row = state.cola.find((c) => c.id === params[params.length - 1]);
      if (row && m) row.estado = m[1];
      if (row && sql.includes('lease_token = NULL')) row.lease_token = null;
      return [{ affectedRows: row ? 1 : 0 }];
    }
    if (sql.includes('UPDATE notificaciones_historial')) {
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('INSERT INTO sms_gateway_auditoria')) {
      state.audits.push({
        evento: params[3],
        mensajeUuid: params[2],
        detalle: params[6] ? JSON.parse(params[6]) : null,
      });
      return [{ insertId: state.audits.length }];
    }
    return [{ affectedRows: 1 }];
  }

  function createConn() {
    let release = null;
    let snap = null;
    return {
      execute: executeOnState,
      async beginTransaction() {
        release = await acquireTxLock();
        snap = snapshotState();
      },
      async commit() {
        snap = null;
        if (release) { release(); release = null; }
      },
      async rollback() {
        if (snap) restoreState(snap);
        snap = null;
        if (release) { release(); release = null; }
      },
      release() {},
    };
  }

  const svc = createSmsGatewayService({
    pool: {
      async getConnection() { return createConn(); },
      async execute(s, p) { return executeOnState(s, p); },
    },
  });
  const deviceAuth = { id: 35, device_uuid: state.dev.device_uuid };

  function seedCola(uuid, estado = 'EN_PROCESO', createdAt = '2026-12-08 10:00:00') {
    const row = {
      id: state.nextColaId++,
      mensaje_uuid: uuid,
      dispositivo_asignado_id: state.dev.id,
      historial_id: null,
      estado,
      lease_token: `lease-${uuid}`,
      intentos: 0,
      max_intentos: 3,
      created_at: createdAt,
    };
    state.cola.push(row);
    return row;
  }

  function seedAuthManual(uuid, estado) {
    const rec = {
      id: state.nextAuthId++,
      auth_token_hash: hashToken(`manual-${uuid}-${state.nextAuthId}`),
      dispositivo_id: state.dev.id,
      device_uuid: state.dev.device_uuid,
      mensaje_uuid: uuid,
      secret_version: state.dev.secret_version,
      sim_identity_epoch: state.dev.sim_identity_epoch,
      auth_generation: state.dev.auth_generation,
      estado,
      vigente: 1,
    };
    state.auths.push(rec);
    return rec;
  }

  async function seedCommitted(uuid) {
    const auth = await svc.prepararAutorizacionDespacho(state.dev, uuid);
    await svc.comprometerDespacho(state.dev, uuid, auth.dispatch_auth_token);
    return seedCola(uuid);
  }

  // 1. ENVIADO sin autorización COMMITTED: rechazado, cola intacta, auditoría persistida.
  {
    seedCola('msg-1l-01');
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-1l-01', { leaseToken: 'lease-msg-1l-01', estadoResultado: 'ENVIADO' }),
      (e) => e.code === 'DISPATCH_AUTH_NOT_COMMITTED'
    );
    assert.strictEqual(colaByUuid('msg-1l-01').estado, 'EN_PROCESO');
    assert.strictEqual(colaByUuid('msg-1l-01').lease_token, 'lease-msg-1l-01');
    assert.ok(auditsFor('msg-1l-01', 'DESPACHO_RESULTADO_SIN_AUTORIZACION').length >= 1);
    ok('ENVIADO sin autorización rechazado con DISPATCH_AUTH_NOT_COMMITTED y auditoría');
  }

  // 2. ENTREGADO sin autorización: rechazado aunque la cola esté ENVIADO.
  {
    seedCola('msg-1l-02', 'ENVIADO');
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-1l-02', { estadoResultado: 'ENTREGADO' }),
      (e) => e.code === 'DISPATCH_AUTH_NOT_COMMITTED'
    );
    assert.strictEqual(colaByUuid('msg-1l-02').estado, 'ENVIADO');
    ok('ENTREGADO sin autorización rechazado sin modificar la cola');
  }

  // 3. Una COMMITTED: ENVIADO resuelve a COMPLETED y ENTREGADO posterior es compatible.
  {
    await seedCommitted('msg-1l-03');
    const res = await svc.reportarResultado(deviceAuth, 'msg-1l-03', { leaseToken: 'lease-msg-1l-03', estadoResultado: 'ENVIADO' });
    assert.strictEqual(res.dispatch_authorization, 'COMPLETED');
    assert.strictEqual(authByUuid('msg-1l-03')[0].estado, 'COMPLETED');
    const res2 = await svc.reportarResultado(deviceAuth, 'msg-1l-03', { estadoResultado: 'ENTREGADO' });
    assert.strictEqual(res2.dispatch_authorization, 'COMPLETED');
    assert.strictEqual(colaByUuid('msg-1l-03').estado, 'ENTREGADO');
    ok('COMMITTED única resuelta por ENVIADO y ENTREGADO compatible');
  }

  // 4. COMPLETED compatible: duplicados idempotentes de ENVIADO y ENTREGADO.
  {
    const dupSent = await svc.reportarResultado(deviceAuth, 'msg-1l-03', { estadoResultado: 'ENVIADO' });
    assert.strictEqual(dupSent.idempotent, true);
    const dupDelivered = await svc.reportarResultado(deviceAuth, 'msg-1l-03', { estadoResultado: 'ENTREGADO' });
    assert.strictEqual(dupDelivered.idempotent, true);
    ok('duplicados con autorización COMPLETED son idempotentes');
  }

  // 5. Autorización UNCERTAIN: un ENVIADO tardío no puede convertirla en éxito.
  {
    seedCola('msg-1l-05');
    seedAuthManual('msg-1l-05', 'UNCERTAIN');
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-1l-05', { leaseToken: 'lease-msg-1l-05', estadoResultado: 'ENVIADO' }),
      (e) => e.code === 'DISPATCH_AUTH_UNCERTAIN'
    );
    assert.strictEqual(colaByUuid('msg-1l-05').estado, 'EN_PROCESO');
    assert.strictEqual(authByUuid('msg-1l-05')[0].estado, 'UNCERTAIN');
    ok('autorización UNCERTAIN bloquea el éxito tardío');
  }

  // 6. Dos candidatas: error ambiguo, ninguna se resuelve, incidencia auditada.
  {
    seedCola('msg-1l-06');
    seedAuthManual('msg-1l-06', 'COMMITTED');
    seedAuthManual('msg-1l-06', 'COMMITTED');
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-1l-06', { leaseToken: 'lease-msg-1l-06', estadoResultado: 'ENVIADO' }),
      (e) => e.code === 'DISPATCH_AUTH_AMBIGUOUS'
    );
    assert.deepStrictEqual(authByUuid('msg-1l-06').map((a) => a.estado), ['COMMITTED', 'COMMITTED']);
    assert.strictEqual(colaByUuid('msg-1l-06').estado, 'EN_PROCESO');
    assert.ok(auditsFor('msg-1l-06', 'DESPACHO_AUTORIZACION_AMBIGUA').length >= 1);
    ok('dos autorizaciones candidatas producen DISPATCH_AUTH_AMBIGUOUS sin resolver ninguna');
  }

  // 7. ISSUED vigente duplicada: la segunda preparación es rechazada.
  {
    const first = await svc.prepararAutorizacionDespacho(state.dev, 'msg-1l-07');
    assert.ok(first.dispatch_auth_token.startsWith('gwa_'));
    await assert.rejects(
      () => svc.prepararAutorizacionDespacho(state.dev, 'msg-1l-07'),
      (e) => e.code === 'DISPATCH_AUTH_ALREADY_ISSUED'
    );
    assert.strictEqual(authByUuid('msg-1l-07').length, 1);
    ok('segunda preparación con ISSUED vigente rechazada');
  }

  // 8. ISSUED vencida: se cierra como EXPIRED y se permite una nueva autorización.
  {
    const first = await svc.prepararAutorizacionDespacho(state.dev, 'msg-1l-08');
    const stale = authByUuid('msg-1l-08')[0];
    stale.vigente = 0;
    const second = await svc.prepararAutorizacionDespacho(state.dev, 'msg-1l-08');
    assert.ok(second.dispatch_auth_token && second.dispatch_auth_token !== first.dispatch_auth_token);
    assert.strictEqual(authByUuid('msg-1l-08').find((a) => a.id === stale.id).estado, 'EXPIRED');
    assert.strictEqual(authByUuid('msg-1l-08').filter((a) => a.estado === 'ISSUED').length, 1);
    ok('ISSUED vencida cerrada como EXPIRED y nueva autorización emitida');
  }

  // 9. UUID ya completado: no puede prepararse otro despacho.
  {
    // F10.1/H-02: la validación de cola (EN_PROCESO) precede a la de
    // autorización terminal; el mensaje completado está ENTREGADO y se
    // rechaza como DISPATCH_NOT_EN_PROCESO sin emitir un token nuevo.
    const authsAntes = authByUuid('msg-1l-03').length;
    await assert.rejects(
      () => svc.prepararAutorizacionDespacho(state.dev, 'msg-1l-03'),
      (e) => e.code === 'DISPATCH_NOT_EN_PROCESO'
    );
    assert.strictEqual(authByUuid('msg-1l-03').length, authsAntes);
    ok('UUID completado no admite nueva autorización');
  }

  // 10. Preparaciones concurrentes: un solo ganador.
  {
    const results = await Promise.allSettled([
      svc.prepararAutorizacionDespacho(state.dev, 'msg-1l-10'),
      svc.prepararAutorizacionDespacho(state.dev, 'msg-1l-10'),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.strictEqual(fulfilled.length, 1);
    assert.strictEqual(rejected.length, 1);
    assert.strictEqual(rejected[0].reason.code, 'DISPATCH_AUTH_ALREADY_ISSUED');
    assert.strictEqual(authByUuid('msg-1l-10').filter((a) => a.estado === 'ISSUED').length, 1);
    ok('dos preparaciones concurrentes: un solo ganador');
  }

  // 11. Compromisos concurrentes con el mismo token: un solo ganador.
  {
    const auth = await svc.prepararAutorizacionDespacho(state.dev, 'msg-1l-11');
    const results = await Promise.allSettled([
      svc.comprometerDespacho(state.dev, 'msg-1l-11', auth.dispatch_auth_token),
      svc.comprometerDespacho(state.dev, 'msg-1l-11', auth.dispatch_auth_token),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.strictEqual(fulfilled.length, 1);
    assert.strictEqual(rejected.length, 1);
    assert.strictEqual(rejected[0].reason.code, 'DISPATCH_AUTH_ALREADY_USED');
    assert.strictEqual(authByUuid('msg-1l-11')[0].estado, 'COMMITTED');
    ok('dos compromisos concurrentes: un solo ganador COMMITTED');
  }

  // 12. Conflicto CAS al resolver: rollback completo, autorización y cola intactas.
  {
    await seedCommitted('msg-1l-12');
    failAuthCas = true;
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-1l-12', { leaseToken: 'lease-msg-1l-12', estadoResultado: 'ENVIADO' }),
      (e) => e.code === 'DISPATCH_AUTH_RESOLUTION_CONFLICT'
    );
    failAuthCas = false;
    assert.strictEqual(authByUuid('msg-1l-12')[0].estado, 'COMMITTED');
    assert.strictEqual(colaByUuid('msg-1l-12').estado, 'EN_PROCESO');
    ok('conflicto CAS revierte autorización y cola');
  }

  // 13. Lease incorrecta: rechazado antes de resolver la autorización.
  {
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-1l-12', { leaseToken: 'lease-equivocado', estadoResultado: 'ENVIADO' }),
      (e) => e.code === 'LEASE_TOKEN_MISMATCH'
    );
    assert.strictEqual(authByUuid('msg-1l-12')[0].estado, 'COMMITTED');
    ok('lease_token incorrecto no resuelve la autorización');
  }

  // 14. Mensaje con aspecto legacy (anterior, sin filas de autorización): sin excepción silenciosa.
  {
    seedCola('msg-1l-14', 'EN_PROCESO', '2026-01-15 08:00:00');
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-1l-14', { leaseToken: 'lease-msg-1l-14', estadoResultado: 'ENVIADO' }),
      (e) => e.code === 'DISPATCH_AUTH_NOT_COMMITTED'
    );
    assert.ok(auditsFor('msg-1l-14', 'DESPACHO_RESULTADO_SIN_AUTORIZACION').length >= 1);
    ok('mensaje legacy no identificable rechazado sin excepción automática');
  }

  // 15. Mensaje nuevo sin autorización: mismo rechazo explícito.
  {
    seedCola('msg-1l-15', 'EN_PROCESO', '2026-12-08 19:59:00');
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-1l-15', { leaseToken: 'lease-msg-1l-15', estadoResultado: 'ENVIADO' }),
      (e) => e.code === 'DISPATCH_AUTH_NOT_COMMITTED'
    );
    ok('mensaje nuevo sin autorización rechazado');
  }

  // 16. Preparar con COMMITTED o UNCERTAIN existente: bloqueado con código específico.
  {
    await assert.rejects(
      () => svc.prepararAutorizacionDespacho(state.dev, 'msg-1l-12'),
      (e) => e.code === 'DISPATCH_AUTH_ALREADY_COMMITTED'
    );
    await assert.rejects(
      () => svc.prepararAutorizacionDespacho(state.dev, 'msg-1l-05'),
      (e) => e.code === 'DISPATCH_AUTH_UNCERTAIN'
    );
    ok('preparación bloqueada por COMMITTED y por UNCERTAIN existentes');
  }

  // 17. Comprometer un token cuando otra autorización ya está COMMITTED: rechazado.
  {
    seedAuthManual('msg-1l-17', 'COMMITTED');
    const issued = seedAuthManual('msg-1l-17', 'ISSUED');
    const tokenB = `gwa_manual_${issued.id}`;
    issued.auth_token_hash = hashToken(tokenB);
    await assert.rejects(
      () => svc.comprometerDespacho(state.dev, 'msg-1l-17', tokenB),
      (e) => e.code === 'DISPATCH_AUTH_ALREADY_USED'
    );
    assert.strictEqual(authByUuid('msg-1l-17').find((a) => a.id === issued.id).estado, 'ISSUED');
    ok('segundo compromiso rechazado cuando ya existe un COMMITTED');
  }

  // 18. UNCERTAIN con autorización ya COMPLETED: transición incompatible rechazada.
  {
    seedCola('msg-1l-18');
    seedAuthManual('msg-1l-18', 'COMPLETED');
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-1l-18', { leaseToken: 'lease-msg-1l-18', estadoResultado: 'UNCERTAIN_DISPATCH' }),
      (e) => e.code === 'DISPATCH_AUTH_ALREADY_COMPLETED'
    );
    assert.strictEqual(colaByUuid('msg-1l-18').estado, 'EN_PROCESO');
    ok('UNCERTAIN sobre autorización COMPLETED rechazado');
  }

  // 19. ERROR pre-envío con dos candidatas: ambiguo, sin tocar cola ni autorizaciones.
  {
    seedCola('msg-1l-19');
    seedAuthManual('msg-1l-19', 'COMMITTED');
    seedAuthManual('msg-1l-19', 'COMPLETED');
    await assert.rejects(
      () => svc.reportarResultado(deviceAuth, 'msg-1l-19', {
        leaseToken: 'lease-msg-1l-19', estadoResultado: 'ERROR', preSendFailure: true, retryable: false, errorCodigo: 'RADIO_OFF',
      }),
      (e) => e.code === 'DISPATCH_AUTH_AMBIGUOUS'
    );
    assert.strictEqual(colaByUuid('msg-1l-19').estado, 'EN_PROCESO');
    ok('ERROR pre-envío con autorizaciones múltiples rechazado por ambiguo');
  }

  // 20. Etapa 1N política A1: ERROR pre-envío reintentable ya no promete reintento del mismo UUID.
  {
    await seedCommitted('msg-1l-20');
    const res = await svc.reportarResultado(deviceAuth, 'msg-1l-20', {
      leaseToken: 'lease-msg-1l-20', estadoResultado: 'ERROR', preSendFailure: true, retryable: true, errorCodigo: 'SIM_NOT_LOADED',
    });
    assert.strictEqual(res.estado, 'ERROR');
    assert.strictEqual(res.retryable, false);
    assert.ok(!res.retryScheduled);
    assert.strictEqual(colaByUuid('msg-1l-20').estado, 'ERROR');
    assert.strictEqual(authByUuid('msg-1l-20')[0].estado, 'COMPLETED');
    ok('política A1: fallo pre-envío cierra en ERROR sin retryScheduled');
  }

  console.log(`ALL_GATEWAY_DISPATCH_HARDENING_1L_TESTS_PASSED (${passed}/${passed})`);
}

runTests().then(() => assert.ok(hashToken('x').length === 64)).catch((err) => {
  console.error(err);
  process.exit(1);
});
