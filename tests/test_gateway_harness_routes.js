const assert = require('assert');
const { createGatewayTestHarness } = require('../gatewayTestHarness');
const { registerSmsGatewayRoutes } = require('../smsGatewayRoutes');
const { createSmsGatewayService } = require('../smsGatewayService');

function createMockApp() {
  const routes = {};
  const app = {
    locals: { harnessListenAddress: '127.0.0.1' },
    get(path, ...handlers) { routes[`GET ${path}`] = handlers[handlers.length - 1]; },
    post(path, ...handlers) { routes[`POST ${path}`] = handlers[handlers.length - 1]; },
    put(path, ...handlers) { routes[`PUT ${path}`] = handlers[handlers.length - 1]; },
    patch(path, ...handlers) { routes[`PATCH ${path}`] = handlers[handlers.length - 1]; },
    delete(path, ...handlers) { routes[`DELETE ${path}`] = handlers[handlers.length - 1]; },
    _routes: routes,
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

function createMockReq({ deviceId = 35, simEpoch = 3, body = {}, params = {}, host = '127.0.0.1', listenAddress = '127.0.0.1' } = {}) {
  return {
    hostname: host,
    headers: { host },
    params,
    body,
    ip: '127.0.0.1',
    socket: {
      remoteAddress: '127.0.0.1',
      server: {
        address: () => ({ address: listenAddress, family: 'IPv4', port: 3000 }),
      },
    },
    gatewayDevice: {
      id: deviceId,
      device_uuid: `dev-${deviceId}`,
      sim_identity_epoch: simEpoch,
      estado: 'ACTIVO',
      sim_validada: 1,
    },
  };
}

async function runTests() {
  const prevEnv = { ...process.env };
  const setDevEnv = () => {
    process.env.NODE_ENV = 'development';
    process.env.DB_NAME = 'idealandia_dev';
    process.env.GATEWAY_TEST_HARNESS_ENABLED = '1';
  };

  try {
    setDevEnv();
    let failSql = false;
    let lastPullTargetUuid = null;
    let lastReportIsSimulated = null;

    const mockService = {
      async pullMensajes(_dev, opts) {
        if (failSql) throw new Error('SQL_CONNECTION_LOST');
        lastPullTargetUuid = opts.targetMensajeUuid;
        return { mensajes: [{ mensaje_uuid: opts.targetMensajeUuid, lease_token: 'lease-1', es_prueba: 1 }] };
      },
      async ackMensaje(_dev, uuid) {
        if (failSql) throw new Error('SQL_CONNECTION_LOST');
        return { ok: true, mensaje_uuid: uuid, estado: 'EN_PROCESO' };
      },
      async reportarResultado(_dev, uuid, opts) {
        if (failSql) throw new Error('SQL_CONNECTION_LOST');
        lastReportIsSimulated = opts.isSimulatedHarness;
        return { ok: true, mensaje_uuid: uuid, estado: 'ENVIADO' };
      },
    };

    const app = createMockApp();
    registerSmsGatewayRoutes(app, {
      smsGatewayService: mockService,
      requireFunctionality: () => (_req, _res, next) => next(),
      requirePermission: () => (_req, _res, next) => next(),
    });
    const harness = app.locals.gatewayTestHarness;

    const pullHandler = app._routes['POST /api/gateway/sms/pull'];
    const ackHandler = app._routes['POST /api/gateway/sms/:mensajeUuid/ack'];
    const resultHandler = app._routes['POST /api/gateway/sms/:mensajeUuid/resultado'];

    // 1. Token de dispositivo incorrecto (dispositivo != 35)
    {
      const t1 = harness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-dev-35', simIdentityEpoch: 3 });
      const res = createMockRes();
      await pullHandler(createMockReq({ deviceId: 99, simEpoch: 3, body: { test_auth_token: t1.token } }), res);
      assert.strictEqual(res.statusCode, 403);
      assert.strictEqual(res.body.code, 'TEST_TOKEN_DEVICE_MISMATCH');
    }

    // 2. Época SIM incorrecta
    {
      const t2 = harness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-epoch', simIdentityEpoch: 3 });
      const res = createMockRes();
      await pullHandler(createMockReq({ deviceId: 35, simEpoch: 4, body: { test_auth_token: t2.token } }), res);
      assert.strictEqual(res.statusCode, 409);
      assert.strictEqual(res.body.code, 'TEST_TOKEN_EPOCH_MISMATCH');
    }

    // 3. Token vencido (ttlMs=1000, simulando expiración)
    {
      const t3 = harness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-exp', simIdentityEpoch: 3, ttlMs: 1000 });
      await new Promise(r => setTimeout(r, 1050));
      const res = createMockRes();
      await pullHandler(createMockReq({ deviceId: 35, simEpoch: 3, body: { test_auth_token: t3.token } }), res);
      assert.strictEqual(res.statusCode, 409);
      assert.strictEqual(res.body.code, 'TEST_TOKEN_EXPIRED');
    }

    // 4. UUID distinto del autorizado en ACK y reportResult + flujo completo + duplicados
    {
      const t4 = harness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-ok-35', simIdentityEpoch: 3 });

      const resPull = createMockRes();
      await pullHandler(createMockReq({ body: { test_auth_token: t4.token } }), resPull);
      assert.strictEqual(resPull.statusCode, 200);
      assert.strictEqual(lastPullTargetUuid, 'uuid-ok-35');

      // Pull duplicado (en token separado para no revocar t4)
      const t4Dup = harness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-ok-dup', simIdentityEpoch: 3 });
      await pullHandler(createMockReq({ body: { test_auth_token: t4Dup.token } }), createMockRes());
      const resPullDup = createMockRes();
      await pullHandler(createMockReq({ body: { test_auth_token: t4Dup.token } }), resPullDup);
      assert.strictEqual(resPullDup.statusCode, 409);
      assert.strictEqual(resPullDup.body.code, 'TEST_TOKEN_ALREADY_CLAIMED');

      // ACK con UUID distinto (en token separado)
      const t4BadAck = harness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-ok-badack', simIdentityEpoch: 3 });
      await pullHandler(createMockReq({ body: { test_auth_token: t4BadAck.token } }), createMockRes());
      const resAckBadUuid = createMockRes();
      await ackHandler(createMockReq({ params: { mensajeUuid: 'uuid-otro' }, body: { test_auth_token: t4BadAck.token, lease_token: 'lease-1' } }), resAckBadUuid);
      assert.strictEqual(resAckBadUuid.statusCode, 403);
      assert.strictEqual(resAckBadUuid.body.code, 'TEST_TOKEN_UUID_MISMATCH');

      // ACK válido
      const resAck = createMockRes();
      await ackHandler(createMockReq({ params: { mensajeUuid: 'uuid-ok-35' }, body: { test_auth_token: t4.token, lease_token: 'lease-1' } }), resAck);
      assert.strictEqual(resAck.statusCode, 200);

      // ACK duplicado (en token separado)
      const t4AckDup = harness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-ok-ackdup', simIdentityEpoch: 3 });
      await pullHandler(createMockReq({ body: { test_auth_token: t4AckDup.token } }), createMockRes());
      await ackHandler(createMockReq({ params: { mensajeUuid: 'uuid-ok-ackdup' }, body: { test_auth_token: t4AckDup.token, lease_token: 'lease-1' } }), createMockRes());
      const resAckDup = createMockRes();
      await ackHandler(createMockReq({ params: { mensajeUuid: 'uuid-ok-ackdup' }, body: { test_auth_token: t4AckDup.token, lease_token: 'lease-1' } }), resAckDup);
      assert.strictEqual(resAckDup.statusCode, 409);
      assert.strictEqual(resAckDup.body.code, 'TEST_TOKEN_ALREADY_ACKNOWLEDGED');

      // reportResult con UUID distinto (en token separado)
      const t4BadRes = harness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-ok-badres', simIdentityEpoch: 3 });
      await pullHandler(createMockReq({ body: { test_auth_token: t4BadRes.token } }), createMockRes());
      await ackHandler(createMockReq({ params: { mensajeUuid: 'uuid-ok-badres' }, body: { test_auth_token: t4BadRes.token, lease_token: 'lease-1' } }), createMockRes());
      const resResBadUuid = createMockRes();
      await resultHandler(createMockReq({ params: { mensajeUuid: 'uuid-otro' }, body: { test_auth_token: t4BadRes.token, lease_token: 'lease-1', estado: 'ENVIADO' } }), resResBadUuid);
      assert.strictEqual(resResBadUuid.statusCode, 403);
      assert.strictEqual(resResBadUuid.body.code, 'TEST_TOKEN_UUID_MISMATCH');

      // reportResult válido
      const resRes = createMockRes();
      await resultHandler(createMockReq({ params: { mensajeUuid: 'uuid-ok-35' }, body: { test_auth_token: t4.token, lease_token: 'lease-1', estado: 'ENVIADO' } }), resRes);
      assert.strictEqual(resRes.statusCode, 200);
      assert.strictEqual(lastReportIsSimulated, true);

      // reportResult duplicado
      const resResDup = createMockRes();
      await resultHandler(createMockReq({ params: { mensajeUuid: 'uuid-ok-35' }, body: { test_auth_token: t4.token, lease_token: 'lease-1', estado: 'ENVIADO' } }), resResDup);
      assert.strictEqual(resResDup.statusCode, 409);
      assert.strictEqual(resResDup.body.code, 'TEST_TOKEN_COMPLETED');
    }

    // 5. Fallo SQL y pérdida de respuesta -> token revocado
    {
      const t5 = harness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-sql-fail', simIdentityEpoch: 3 });
      failSql = true;
      const res = createMockRes();
      await pullHandler(createMockReq({ body: { test_auth_token: t5.token } }), res);
      failSql = false;
      assert.strictEqual(res.statusCode, 500);
      assert.strictEqual(harness.getState(t5.token), 'REVOKED');
    }

    // 6. Harness deshabilitado, intento en producción e interfaz externa (0.0.0.0)
    {
      const t6 = harness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-env', simIdentityEpoch: 3 });

      process.env.GATEWAY_TEST_HARNESS_ENABLED = '0';
      const resDisabled = createMockRes();
      await pullHandler(createMockReq({ body: { test_auth_token: t6.token } }), resDisabled);
      assert.strictEqual(resDisabled.statusCode, 403);
      assert.strictEqual(resDisabled.body.code, 'TEST_HARNESS_DISABLED');

      setDevEnv();
      process.env.NODE_ENV = 'production';
      const resProd = createMockRes();
      await pullHandler(createMockReq({ body: { test_auth_token: t6.token } }), resProd);
      assert.strictEqual(resProd.statusCode, 403);
      assert.strictEqual(resProd.body.code, 'TEST_HARNESS_DISABLED');

      setDevEnv();
      const resExt = createMockRes();
      await pullHandler(createMockReq({ body: { test_auth_token: t6.token }, listenAddress: '0.0.0.0' }), resExt);
      assert.strictEqual(resExt.statusCode, 403);
      assert.strictEqual(resExt.body.code, 'TEST_HARNESS_DISABLED');
    }

    // 7. Exclusión de registros de prueba (es_prueba=1) de los indicadores físicos (listarCola)
    {
      const executedSqls = [];
      const mockPool = {
        async execute(sql, params) {
          executedSqls.push({ sql, params });
          if (sql.includes('COUNT(*) AS total')) {
            return [[{ total: 0 }]];
          }
          return [[]];
        },
      };
      const svc = createSmsGatewayService({ pool: mockPool });
      await svc.listarCola({ estado: 'PENDIENTE' });
      assert.ok(executedSqls.some(q => q.sql.includes('AND es_prueba = 0')), 'listarCola debe excluir es_prueba = 1 por defecto');
    }

    // 8. Ambigüedad de commit (COMMIT confirmado en MySQL, pérdida de respuesta en Node.js) para Pull, ACK y reportResult
    {
      let commitCount = 0;
      const ambService = {
        async pullMensajes(_dev, opts) {
          commitCount += 1; // MySQL confirma COMMIT
          const err = new Error('ERR_CONNECTION_LOST_AFTER_COMMIT');
          err.committed = true;
          err.targetUuid = opts.targetMensajeUuid;
          throw err;
        },
        async ackMensaje() {
          commitCount += 1; // MySQL confirma COMMIT
          const err = new Error('ERR_CONNECTION_LOST_AFTER_COMMIT');
          err.committed = true;
          throw err;
        },
        async reportarResultado() {
          commitCount += 1; // MySQL confirma COMMIT
          const err = new Error('ERR_CONNECTION_LOST_AFTER_COMMIT');
          err.committed = true;
          throw err;
        },
      };
      const ambApp = createMockApp();
      registerSmsGatewayRoutes(ambApp, {
        smsGatewayService: ambService,
        requireFunctionality: () => (_req, _res, next) => next(),
        requirePermission: () => (_req, _res, next) => next(),
      });
      const ambHarness = ambApp.locals.gatewayTestHarness;
      const ambPull = ambApp._routes['POST /api/gateway/sms/pull'];
      const ambAck = ambApp._routes['POST /api/gateway/sms/:mensajeUuid/ack'];
      const ambRes = ambApp._routes['POST /api/gateway/sms/:mensajeUuid/resultado'];

      // 8a. Pull: COMMIT confirmado, respuesta perdida -> REVOKED, no reintentable
      const tAmbPull = ambHarness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-amb-pull', simIdentityEpoch: 3 });
      const r1 = createMockRes();
      await ambPull(createMockReq({ body: { test_auth_token: tAmbPull.token } }), r1);
      assert.strictEqual(r1.statusCode, 500);
      assert.strictEqual(ambHarness.getState(tAmbPull.token), 'REVOKED');
      assert.strictEqual(commitCount, 1);
      const r1Retry = createMockRes();
      await ambPull(createMockReq({ body: { test_auth_token: tAmbPull.token } }), r1Retry);
      assert.strictEqual(r1Retry.statusCode, 409);
      assert.strictEqual(r1Retry.body.code, 'TEST_TOKEN_REVOKED');
      assert.strictEqual(commitCount, 1, 'No debe ejecutarse operación duplicada tras REVOKED');

      // 8b. ACK: COMMIT confirmado, respuesta perdida -> REVOKED, no reintentable
      const tAmbAck = ambHarness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-amb-ack', simIdentityEpoch: 3 });
      ambHarness.beginPull(tAmbAck.token, { dispositivoId: 35, simIdentityEpoch: 3 });
      ambHarness.commitPull(tAmbAck.token);
      const r2 = createMockRes();
      await ambAck(createMockReq({ params: { mensajeUuid: 'uuid-amb-ack' }, body: { test_auth_token: tAmbAck.token, lease_token: 'lease-1' } }), r2);
      assert.strictEqual(r2.statusCode, 500);
      assert.strictEqual(ambHarness.getState(tAmbAck.token), 'REVOKED');
      assert.strictEqual(commitCount, 2);
      const r2Retry = createMockRes();
      await ambAck(createMockReq({ params: { mensajeUuid: 'uuid-amb-ack' }, body: { test_auth_token: tAmbAck.token, lease_token: 'lease-1' } }), r2Retry);
      assert.strictEqual(r2Retry.statusCode, 409);
      assert.strictEqual(r2Retry.body.code, 'TEST_TOKEN_REVOKED');
      assert.strictEqual(commitCount, 2);

      // 8c. reportResult: COMMIT confirmado, respuesta perdida -> REVOKED, no reintentable
      const tAmbRes = ambHarness.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-amb-res', simIdentityEpoch: 3 });
      ambHarness.beginPull(tAmbRes.token, { dispositivoId: 35, simIdentityEpoch: 3 });
      ambHarness.commitPull(tAmbRes.token);
      ambHarness.beginAck(tAmbRes.token, { dispositivoId: 35, mensajeUuid: 'uuid-amb-res', simIdentityEpoch: 3 });
      ambHarness.commitAck(tAmbRes.token);
      const r3 = createMockRes();
      await ambRes(createMockReq({ params: { mensajeUuid: 'uuid-amb-res' }, body: { test_auth_token: tAmbRes.token, lease_token: 'lease-1', estado: 'ENVIADO' } }), r3);
      assert.strictEqual(r3.statusCode, 500);
      assert.strictEqual(ambHarness.getState(tAmbRes.token), 'REVOKED');
      assert.strictEqual(commitCount, 3);
      const r3Retry = createMockRes();
      await ambRes(createMockReq({ params: { mensajeUuid: 'uuid-amb-res' }, body: { test_auth_token: tAmbRes.token, lease_token: 'lease-1', estado: 'ENVIADO' } }), r3Retry);
      assert.strictEqual(r3Retry.statusCode, 409);
      assert.strictEqual(r3Retry.body.code, 'TEST_TOKEN_REVOKED');
      assert.strictEqual(commitCount, 3);
    }

    console.log('ALL_GATEWAY_HARNESS_ROUTE_TESTS_PASSED (8/8)');
  } finally {
    process.env = prevEnv;
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
