const assert = require('assert');
const { createSmsGatewayService, hashToken } = require('../smsGatewayService');
const { registerSmsGatewayRoutes } = require('../smsGatewayRoutes');

function createMockApp({ allowAdmin = true, allowPermission = true } = {}) {
  const routes = {};
  const app = {
    locals: {},
    get(path, ...handlers) { routes[`GET ${path}`] = handlers; },
    post(path, ...handlers) { routes[`POST ${path}`] = handlers; },
    put(path, ...handlers) { routes[`PUT ${path}`] = handlers; },
    patch(path, ...handlers) { routes[`PATCH ${path}`] = handlers; },
    delete(path, ...handlers) { routes[`DELETE ${path}`] = handlers; },
    _routes: routes,
    _allowAdmin: allowAdmin,
    _allowPermission: allowPermission,
  };
  return app;
}

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

async function runMiddlewareChain(handlers, req, res) {
  let idx = 0;
  async function next() {
    if (idx < handlers.length) {
      const fn = handlers[idx++];
      await fn(req, res, next);
    }
  }
  await next();
}

async function runTests() {
  // 1. Heartbeat con send_sms_concedido=true NO concede permisos y false NO revoca
  {
    const updates = [];
    const mockConn = {
      async execute(sql, params) {
        updates.push({ sql, params });
        if (sql.includes('FROM sms_gateway_dispositivos WHERE id = ?')) {
          return [[{
            id: 35, device_uuid: 'dev-35', estado: 'ACTIVO', sim_validada: 1,
            requires_revalidation: 0, sim_identity_mode: 'CARD_ID', sim_identity_epoch: 3,
            sim_card_id: 10, send_sms_concedido: 0,
          }]];
        }
        if (sql.includes('SELECT dispatch_authorized_until')) {
          return [[{ dispatch_authorized_until: new Date(Date.now() + 60000) }]];
        }
        return [{ affectedRows: 1 }];
      },
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
    };
    const mockPool = {
      async getConnection() { return mockConn; },
      async execute(sql, params) { return mockConn.execute(sql, params); },
    };
    const svc = createSmsGatewayService({ pool: mockPool });

    await svc.registrarHeartbeat({ id: 35, device_uuid: 'dev-35', estado: 'ACTIVO' }, {
      sendSmsConcedido: true,
      ipOrigen: '127.0.0.1',
    });
    const updateDevSql = updates.find(u => u.sql.includes('UPDATE sms_gateway_dispositivos'));
    assert.ok(updateDevSql, 'Debe ejecutar UPDATE sms_gateway_dispositivos');
    assert.ok(!updateDevSql.sql.includes('send_sms_concedido'), 'Heartbeat NO debe modificar send_sms_concedido');

    await svc.registrarHeartbeat({ id: 35, device_uuid: 'dev-35', estado: 'ACTIVO' }, {
      sendSmsConcedido: false,
      ipOrigen: '127.0.0.1',
    });
    const updateDevSql2 = updates.filter(u => u.sql.includes('UPDATE sms_gateway_dispositivos'))[1];
    assert.ok(!updateDevSql2.sql.includes('send_sms_concedido'), 'Heartbeat con false NO debe revocar send_sms_concedido');
  }

  // 2. Admin sin permiso RBAC recibe 403; dispositivo no puede usar ruta admin
  {
    const app = createMockApp();
    const svc = createSmsGatewayService({ pool: { async getConnection() {}, async execute() { return [[]]; } } });
    registerSmsGatewayRoutes(app, {
      smsGatewayService: svc,
      requireFunctionality: () => (_req, res, next) => next(),
      requirePermission: () => (_req, res, _next) => res.status(403).json({ error: 'FORBIDDEN' }),
    });
    const handlers = app._routes['POST /api/admin/sms-gateway/dispositivos/:id/permiso-envio'];
    const res = createMockRes();
    await runMiddlewareChain(handlers, { params: { id: '35' }, body: { send_sms_concedido: true, motivo: 'test' } }, res);
    assert.strictEqual(res.statusCode, 403);
  }

  // 3. Admin autorizado puede conceder (dispositivo válido) y revocar (incluso SIM invalidada o dispositivo revocado)
  {
    let currentPerm = 0;
    let mockDev = {
      id: 35, device_uuid: 'dev-35', estado: 'ACTIVO', sim_validada: 1,
      requires_revalidation: 0, sim_identity_epoch: 4, sim_identity_mode: 'CARD_ID',
      sim_card_id: 10, sim_is_embedded: 0, sim_iccid_hash: null, send_sms_concedido: 0,
    };
    const audits = [];
    const mockConn = {
      async execute(sql, params) {
        if (sql.includes('SELECT * FROM sms_gateway_dispositivos WHERE id = ?')) {
          return [[{ ...mockDev, send_sms_concedido: currentPerm }]];
        }
        if (sql.includes('UPDATE sms_gateway_dispositivos SET send_sms_concedido = ?')) {
          currentPerm = params[0];
          return [{ affectedRows: 1 }];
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
    const svc = createSmsGatewayService({
      pool: { async getConnection() { return mockConn; }, async execute(s, p) { return mockConn.execute(s, p); } },
    });
    const app = createMockApp();
    registerSmsGatewayRoutes(app, {
      smsGatewayService: svc,
      requireFunctionality: () => (_req, _res, next) => next(),
      requirePermission: () => (_req, _res, next) => next(),
    });
    const handlers = app._routes['POST /api/admin/sms-gateway/dispositivos/:id/permiso-envio'];

    // Concesiones rechazadas
    const rejectCases = [
      { patch: { sim_validada: 0 }, code: 'SIM_NOT_VALIDATED' },
      { patch: { requires_revalidation: 1 }, code: 'SIM_REVALIDATION_REQUIRED' },
      { patch: { estado: 'PENDIENTE' }, code: 'DEVICE_NOT_ACTIVE' },
      { patch: { estado: 'REVOCADO' }, code: 'GATEWAY_REVOKED' },
      { patch: { sim_identity_epoch: 0 }, code: 'INVALID_SIM_EPOCH' },
      { patch: { sim_identity_mode: 'UNVERIFIED' }, code: 'INVALID_IDENTITY_MODE' },
      { patch: { sim_card_id: 0, sim_is_embedded: 1 }, code: 'SIM_EMBEDDED_OR_UNKNOWN' },
      { patch: { sim_card_id: 0 }, code: 'SIM_IDENTITY_INCOMPLETE' },
      { patch: { sim_card_id: -1 }, code: 'SIM_IDENTITY_INCOMPLETE' },
      { patch: { sim_is_embedded: null }, code: 'SIM_EMBEDDED_OR_UNKNOWN' },
      { patch: { sim_identity_mode: 'ICCID', sim_iccid_hash: 'hash-invalido' }, code: 'SIM_IDENTITY_INCOMPLETE' },
      { patch: { sim_identity_mode: 'ICCID', sim_iccid_hash: 'a'.repeat(64), sim_is_embedded: null }, code: 'SIM_EMBEDDED_OR_UNKNOWN' },
      { patch: { sim_identity_mode: 'ICCID', sim_card_id: 10, sim_iccid_hash: null }, code: 'SIM_IDENTITY_INCOMPLETE' },
    ];
    for (const c of rejectCases) {
      const prev = { ...mockDev };
      Object.assign(mockDev, c.patch);
      const r = createMockRes();
      await runMiddlewareChain(handlers, {
        params: { id: '35' }, user: { id: 2 },
        body: { send_sms_concedido: true, motivo: 'Prueba rechazo' }, ip: '127.0.0.1',
      }, r);
      assert.strictEqual(r.statusCode, 409, `Esperado 409 para ${c.code}`);
      assert.strictEqual(r.body.code, c.code);
      mockDev = prev;
    }

    // Concesión aceptada
    const resGrant = createMockRes();
    await runMiddlewareChain(handlers, {
      params: { id: '35' }, user: { id: 2 },
      body: { send_sms_concedido: true, motivo: 'Autorizacion administrativa controlada' }, ip: '127.0.0.1',
    }, resGrant);
    assert.strictEqual(resGrant.statusCode, 200);
    assert.strictEqual(currentPerm, 1);
    assert.strictEqual(audits[0].evento, 'PERMISO_ENVIO_CONCEDIDO');
    assert.strictEqual(audits[0].detalle.device_uuid, 'dev-35');
    assert.strictEqual(audits[0].detalle.sim_identity_epoch, 4);
    assert.strictEqual(audits[0].detalle.resultado, 'CONCEDIDO');

    // Revocación con SIM invalidada permitida
    mockDev.sim_validada = 0;
    const resRevokeSim = createMockRes();
    await runMiddlewareChain(handlers, {
      params: { id: '35' }, user: { id: 2 },
      body: { send_sms_concedido: false, motivo: 'Revocacion con SIM invalidada' }, ip: '127.0.0.1',
    }, resRevokeSim);
    assert.strictEqual(resRevokeSim.statusCode, 200);
    assert.strictEqual(currentPerm, 0);
    assert.strictEqual(audits[1].evento, 'PERMISO_ENVIO_REVOCADO');

    // Revocación con dispositivo revocado permitida
    mockDev.estado = 'REVOCADO';
    const resRevokeDev = createMockRes();
    await runMiddlewareChain(handlers, {
      params: { id: '35' }, user: { id: 2 },
      body: { send_sms_concedido: false, motivo: 'Revocacion con dispositivo revocado' }, ip: '127.0.0.1',
    }, resRevokeDev);
    assert.strictEqual(resRevokeDev.statusCode, 200);
    assert.strictEqual(audits[2].evento, 'PERMISO_ENVIO_REVOCADO');

    // Concesión aceptada con ICCID SHA-256 válido y sim_is_embedded=0
    mockDev = {
      id: 36, device_uuid: 'dev-36', estado: 'ACTIVO', sim_validada: 1,
      requires_revalidation: 0, sim_identity_epoch: 2, sim_identity_mode: 'ICCID',
      sim_card_id: null, sim_is_embedded: 0, sim_iccid_hash: 'b'.repeat(64), send_sms_concedido: 0,
    };
    currentPerm = 0;
    const resGrantIccid = createMockRes();
    await runMiddlewareChain(handlers, {
      params: { id: '36' }, user: { id: 2 },
      body: { send_sms_concedido: true, motivo: 'Autorizacion ICCID valida' }, ip: '127.0.0.1',
    }, resGrantIccid);
    assert.strictEqual(resGrantIccid.statusCode, 200);
    assert.strictEqual(currentPerm, 1);
  }

  // 4. F10.3/H-08.5: autenticación anti-enumeración. Un dispositivo REVOCADO
  // solo revela 403 GATEWAY_REVOKED a quien demuestra posesión del secreto;
  // con secreto incorrecto (o UUID inexistente) la respuesta externa es el
  // mismo 401 uniforme que para un dispositivo activo.
  {
    const revokedRow = {
      id: 77, device_uuid: 'dev-revocado-f103', estado: 'REVOCADO',
      secret_hash: hashToken('gw1_revocado_correcto'), sim_validada: 0,
      sim_identity_mode: 'UNVERIFIED', sim_card_id: null, sim_iccid_hash: null,
      iccid_accesible: 0, sim_is_embedded: null, sim_mcc: null, sim_mnc: null,
      sim_slot_index: null, sim_carrier_id: null, sim_mcc_mnc: null,
      sim_sub_id_actual: null, sim_identity_epoch: 0, requires_revalidation: 0,
      send_sms_concedido: 0,
    };
    const mockPool = {
      async execute(sql, params = []) {
        if (sql.includes('FROM sms_gateway_dispositivos')) {
          return [params[0] === revokedRow.device_uuid ? [revokedRow] : []];
        }
        if (sql.includes('INSERT INTO sms_gateway_auditoria')) {
          return [{ insertId: 1 }];
        }
        return [[]];
      },
      async getConnection() { return this; },
    };
    const svc = createSmsGatewayService({ pool: mockPool });

    await assert.rejects(
      () => svc.autenticarDispositivo({ deviceUuid: revokedRow.device_uuid, bearerToken: 'gw1_incorrecto', ipOrigen: '127.0.0.1' }),
      (e) => e.statusCode === 401 && e.code === 'GATEWAY_INVALID_CREDENTIALS'
    );
    await assert.rejects(
      () => svc.autenticarDispositivo({ deviceUuid: revokedRow.device_uuid, bearerToken: 'gw1_revocado_correcto', ipOrigen: '127.0.0.1' }),
      (e) => e.statusCode === 403 && e.code === 'GATEWAY_REVOKED'
    );
    await assert.rejects(
      () => svc.autenticarDispositivo({ deviceUuid: 'uuid-inexistente-f103', bearerToken: 'gw1_revocado_correcto', ipOrigen: '127.0.0.1' }),
      (e) => e.statusCode === 401 && e.code === 'GATEWAY_INVALID_CREDENTIALS'
    );
  }

  // 5. F10.3/E (H-08.4b): la identidad sintética cardId=0 exige el candado
  // múltiple sobre el env inyectado de la factory + loopback. Con
  // NODE_ENV=production (aunque process.env tenga la marca), sin harness,
  // con otra BD o desde IP no-loopback debe rechazarse igual que sin marca.
  {
    let syntheticPerm = 0;
    const syntheticAudits = [];
    const syntheticDev = {
      id: 35, device_uuid: 'dev-sintetico-f103', estado: 'ACTIVO', sim_validada: 1,
      requires_revalidation: 0, sim_identity_epoch: 4, sim_identity_mode: 'CARD_ID',
      sim_card_id: 0, sim_is_embedded: 0, sim_iccid_hash: null, send_sms_concedido: 0,
    };
    const mockConn = {
      async execute(sql, params) {
        if (sql.includes('SELECT * FROM sms_gateway_dispositivos WHERE id = ?')) {
          return [[{ ...syntheticDev, send_sms_concedido: syntheticPerm }]];
        }
        if (sql.includes('UPDATE sms_gateway_dispositivos SET send_sms_concedido = ?')) {
          syntheticPerm = params[0];
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('INSERT INTO sms_gateway_auditoria')) {
          syntheticAudits.push({ evento: params[3], detalle: JSON.parse(params[6]) });
          return [{ insertId: syntheticAudits.length }];
        }
        return [[]];
      },
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
    };
    const makeSvc = (env) => createSmsGatewayService({
      pool: { async getConnection() { return mockConn; }, async execute(s, p) { return mockConn.execute(s, p); } },
      env,
    });
    const fullEnv = {
      GATEWAY_ALLOW_SYNTHETIC_SIM_IDENTITY: '1',
      NODE_ENV: 'development',
      DB_NAME: 'idealandia_dev',
      GATEWAY_TEST_HARNESS_ENABLED: '1',
    };
    const grantArgs = { sendSmsConcedido: true, motivo: 'F10.3 sintetica', adminUserId: 1, ipOrigen: '127.0.0.1' };

    const granted = await makeSvc(fullEnv).configurarPermisoEnvioDispositivo(35, grantArgs);
    assert.strictEqual(granted.send_sms_concedido, 1);
    assert.strictEqual(syntheticPerm, 1);
    assert.strictEqual(syntheticAudits[0].detalle.identidad_sintetica_emulador_test, true);

    const rejectEnvs = [
      { ...fullEnv, NODE_ENV: 'production' },
      { ...fullEnv, GATEWAY_TEST_HARNESS_ENABLED: '0' },
      { ...fullEnv, DB_NAME: 'idealandia_f10_1_e2e' },
      { ...fullEnv, GATEWAY_ALLOW_SYNTHETIC_SIM_IDENTITY: undefined },
    ];
    for (const env of rejectEnvs) {
      syntheticPerm = 0;
      await assert.rejects(
        () => makeSvc(env).configurarPermisoEnvioDispositivo(35, grantArgs),
        (e) => e.statusCode === 409 && e.code === 'SIM_IDENTITY_INCOMPLETE'
      );
      assert.strictEqual(syntheticPerm, 0);
    }

    // process.env ya no manda: marca en process.env no habilita si el env
    // inyectado de la factory es de producción.
    syntheticPerm = 0;
    process.env.GATEWAY_ALLOW_SYNTHETIC_SIM_IDENTITY = '1';
    try {
      await assert.rejects(
        () => makeSvc({ ...fullEnv, NODE_ENV: 'production' }).configurarPermisoEnvioDispositivo(35, grantArgs),
        (e) => e.statusCode === 409 && e.code === 'SIM_IDENTITY_INCOMPLETE'
      );
    } finally {
      delete process.env.GATEWAY_ALLOW_SYNTHETIC_SIM_IDENTITY;
    }

    // Sin loopback tampoco procede, aun con todas las marcas de entorno.
    syntheticPerm = 0;
    await assert.rejects(
      () => makeSvc(fullEnv).configurarPermisoEnvioDispositivo(35, { ...grantArgs, ipOrigen: '203.0.113.10' }),
      (e) => e.statusCode === 409 && e.code === 'SIM_IDENTITY_INCOMPLETE'
    );
    assert.strictEqual(syntheticPerm, 0);
  }

  console.log('ALL_GATEWAY_SEND_PERMISSION_TESTS_PASSED (21/21)');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
