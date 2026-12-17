const assert = require('assert');
const { createSmsGatewayService } = require('../smsGatewayService');
const { registerSmsGatewayRoutes } = require('../smsGatewayRoutes');

const AUTH_KEYS = [
  'sim_validada',
  'sim_identity_mode',
  'sim_card_id',
  'sim_is_embedded',
  'sim_carrier_id',
  'sim_mcc',
  'sim_mnc',
  'sim_mcc_mnc',
  'sim_slot_index',
  'sim_identity_epoch',
  'requires_revalidation',
  'estado_dispositivo',
  'auth_generation',
  'send_sms_concedido',
];

function assertNoSecrets(obj) {
  const keys = Object.keys(obj);
  for (const k of keys) {
    assert.ok(!/secret|token|hash|password/i.test(k), `la respuesta no debe exponer "${k}"`);
  }
}

function assertOnlySelect(sql) {
  const clean = String(sql).trim();
  assert.ok(/^SELECT\b/i.test(clean), `se esperaba SELECT y llegó: ${clean.slice(0, 80)}`);
  assert.ok(!/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|REPLACE)\b/i.test(clean), 'la consulta no debe escribir');
}

// ---------------------------------------------------------------- servicio
async function testService() {
  const calls = [];
  let row = {
    sim_validada: 1,
    sim_identity_mode: 'CARD_ID',
    sim_card_id: 10,
    sim_is_embedded: 0,
    sim_carrier_id: 2476,
    sim_mcc: '334',
    sim_mnc: '140',
    sim_mcc_mnc: '334140',
    sim_slot_index: 0,
    sim_identity_epoch: 7,
    requires_revalidation: 0,
    estado: 'ACTIVO',
    auth_generation: 1,
    send_sms_concedido: 0,
  };
  const pool = {
    async execute(sql, params) {
      calls.push({ sql, params });
      if (row === null) return [[]];
      return [[{ ...row }]];
    },
  };
  const svc = createSmsGatewayService({ pool });

  // 10/14/15/16. Consulta correcta, campos del registro, solo SELECT, sin secretos.
  const estado = await svc.obtenerEstadoDispositivoSoloLectura(35);
  assert.deepStrictEqual(Object.keys(estado).sort(), [...AUTH_KEYS].sort());
  assert.strictEqual(estado.sim_validada, true);
  assert.strictEqual(estado.sim_identity_mode, 'CARD_ID');
  assert.strictEqual(estado.sim_card_id, 10);
  assert.strictEqual(estado.sim_is_embedded, false);
  assert.strictEqual(estado.sim_carrier_id, 2476);
  assert.strictEqual(estado.sim_mcc, '334');
  assert.strictEqual(estado.sim_mnc, '140');
  assert.strictEqual(estado.sim_mcc_mnc, '334140');
  assert.strictEqual(estado.sim_slot_index, 0);
  assert.strictEqual(estado.sim_identity_epoch, 7);
  assert.strictEqual(estado.requires_revalidation, false);
  assert.strictEqual(estado.estado_dispositivo, 'ACTIVO');
  assert.strictEqual(estado.auth_generation, 1);
  assert.strictEqual(estado.send_sms_concedido, false);
  assertNoSecrets(estado);
  assert.strictEqual(calls.length, 1);
  assertOnlySelect(calls[0].sql);
  assert.ok(calls[0].sql.includes('WHERE id = ?'), 'debe filtrar por el ID interno autenticado');
  assert.deepStrictEqual(calls[0].params, [35]);

  // Nulls preservados cuando el registro no tiene el dato (no se inventa identidad).
  row = {
    sim_validada: 0,
    sim_identity_mode: null,
    sim_card_id: null,
    sim_is_embedded: null,
    sim_carrier_id: null,
    sim_mcc: null,
    sim_mnc: null,
    sim_mcc_mnc: null,
    sim_slot_index: null,
    sim_identity_epoch: null,
    requires_revalidation: 1,
    estado: 'ACTIVO',
    auth_generation: null,
    send_sms_concedido: 0,
  };
  const estadoNulo = await svc.obtenerEstadoDispositivoSoloLectura(35);
  assert.strictEqual(estadoNulo.sim_validada, false);
  assert.strictEqual(estadoNulo.sim_identity_mode, null);
  assert.strictEqual(estadoNulo.sim_card_id, null);
  assert.strictEqual(estadoNulo.sim_is_embedded, null);
  assert.strictEqual(estadoNulo.sim_carrier_id, null);
  assert.strictEqual(estadoNulo.sim_mcc, null);
  assert.strictEqual(estadoNulo.sim_mnc, null);
  assert.strictEqual(estadoNulo.sim_mcc_mnc, null);
  assert.strictEqual(estadoNulo.sim_slot_index, null);
  assert.strictEqual(estadoNulo.sim_identity_epoch, null);
  assert.strictEqual(estadoNulo.auth_generation, null);
  assert.strictEqual(estadoNulo.requires_revalidation, true);

  // 11. Dispositivo inexistente -> null (la ruta responde 404).
  row = null;
  assert.strictEqual(await svc.obtenerEstadoDispositivoSoloLectura(999), null);

  // Identificador inválido -> error sin tocar la base de datos.
  const callsBefore = calls.length;
  await assert.rejects(
    () => svc.obtenerEstadoDispositivoSoloLectura(0),
    (e) => e.code === 'INVALID_DEVICE_ID'
  );
  await assert.rejects(
    () => svc.obtenerEstadoDispositivoSoloLectura('no-numero'),
    (e) => e.code === 'INVALID_DEVICE_ID'
  );
  assert.strictEqual(calls.length, callsBefore, 'con ID inválido no debe ejecutarse SQL');
  assert.ok(calls.every((c) => assertOnlySelect(c.sql) || true));
  for (const c of calls) assertOnlySelect(c.sql);
}

// ------------------------------------------------------------------- rutas
function createMockApp() {
  const routes = {};
  const app = {
    locals: {},
    get(path, ...handlers) { routes[`GET ${path}`] = handlers; },
    post(path, ...handlers) { routes[`POST ${path}`] = handlers; },
    put(path, ...handlers) { routes[`PUT ${path}`] = handlers; },
    patch(path, ...handlers) { routes[`PATCH ${path}`] = handlers; },
    delete(path, ...handlers) { routes[`DELETE ${path}`] = handlers; },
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

async function runChain(handlers, req, res) {
  let idx = 0;
  const next = async () => {
    const h = handlers[idx++];
    if (h) await h(req, res, next);
  };
  await next();
}

function createMockReq(overrides = {}) {
  return {
    hostname: '127.0.0.1',
    headers: {
      host: '127.0.0.1:8443',
      'x-gateway-device-id': '85e67b77-0889-48f6-8574-fade91135274',
      authorization: 'Bearer gw1_test_token',
    },
    params: {},
    query: {},
    body: {},
    ip: '127.0.0.1',
    secure: true,
    socket: { remoteAddress: '127.0.0.1', server: { address: () => ({ address: '127.0.0.1', family: 'IPv4', port: 8443 }) } },
    get(name) { return this.headers[String(name).toLowerCase()]; },
    ...overrides,
  };
}

async function testRoutes() {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  try {
    let authBehavior = 'ok';
    let lastRequestedId = null;
    let obtenerCalls = 0;
    const svcResult = {
      sim_validada: true,
      sim_identity_mode: 'CARD_ID',
      sim_card_id: 10,
      sim_is_embedded: false,
      sim_carrier_id: 2476,
      sim_mcc: '334',
      sim_mnc: '140',
      sim_mcc_mnc: '334140',
      sim_slot_index: 0,
      sim_identity_epoch: 7,
      requires_revalidation: false,
      estado_dispositivo: 'ACTIVO',
      auth_generation: 1,
      send_sms_concedido: false,
    };
    let obtenerResult = { ...svcResult };
    const mockService = {
      async autenticarDispositivo({ bearerToken }) {
        if (authBehavior === 'bad') {
          const err = new Error('Credenciales de dispositivo inválidas.');
          err.statusCode = 401;
          err.code = 'GATEWAY_INVALID_CREDENTIALS';
          throw err;
        }
        assert.ok(bearerToken === 'gw1_test_token');
        return { id: 35, device_uuid: '85e67b77-0889-48f6-8574-fade91135274', estado: 'ACTIVO' };
      },
      async obtenerEstadoDispositivoSoloLectura(id) {
        obtenerCalls++;
        lastRequestedId = id;
        return obtenerResult;
      },
    };

    const app = createMockApp();
    registerSmsGatewayRoutes(app, {
      smsGatewayService: mockService,
      requireFunctionality: () => (_req, _res, next) => next(),
      requirePermission: () => (_req, _res, next) => next(),
    });

    const handlers = app._routes['GET /api/gateway/sms/authorized-sim'];
    assert.ok(Array.isArray(handlers), 'debe existir GET /api/gateway/sms/authorized-sim');
    assert.strictEqual(app._routes['POST /api/gateway/sms/authorized-sim'], undefined, 'no debe existir una variante POST');

    // 10/13/14/16. Consulta válida del dispositivo autenticado; el ID del frontend se ignora.
    {
      const req = createMockReq({ query: { id: '99' }, body: { id: 99, device_uuid: 'otro-dispositivo' }, params: { id: '99' } });
      const res = createMockRes();
      await runChain(handlers, req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.deepStrictEqual(Object.keys(res.body).sort(), [...AUTH_KEYS].sort());
      assert.deepStrictEqual(res.body, svcResult);
      assert.strictEqual(lastRequestedId, 35, 'debe consultar el ID interno ya autenticado, nunca el del frontend');
      assertNoSecrets(res.body);
    }

    // 12. Credenciales inválidas -> 401 y el servicio de lectura no se invoca.
    {
      authBehavior = 'bad';
      const before = obtenerCalls;
      const res = createMockRes();
      await runChain(handlers, createMockReq(), res);
      assert.strictEqual(res.statusCode, 401);
      assert.strictEqual(res.body.code, 'GATEWAY_INVALID_CREDENTIALS');
      assert.strictEqual(obtenerCalls, before);
      authBehavior = 'ok';
    }

    // 11. Dispositivo autenticado pero sin registro legible -> 404 sin secretos.
    {
      obtenerResult = null;
      const res = createMockRes();
      await runChain(handlers, createMockReq(), res);
      assert.strictEqual(res.statusCode, 404);
      assert.strictEqual(res.body.code, 'DEVICE_NOT_FOUND');
      assertNoSecrets(res.body);
      obtenerResult = { ...svcResult };
    }
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
}

// ------------------------------------------------------- helpers JS (enroll)
async function testEnrollHelpers() {
  const calls = [];
  global.window = {
    Capacitor: {
      Plugins: {
        GatewaySms: {
          async requestReadPhoneState(...args) { calls.push(['requestReadPhoneState', args]); return { granted: true }; },
          async getAuthorizedSim(...args) {
            calls.push(['getAuthorizedSim', args]);
            return {
              ok: true, code: 'OK', message: 'OK', connectivity: 'OK',
              sim_validada: true, sim_identity_mode: 'CARD_ID', sim_card_id: 10,
              sim_identity_epoch: 7, requires_revalidation: false,
              estado_dispositivo: 'ACTIVO', auth_generation: 1, send_sms_concedido: false,
            };
          },
        },
      },
    },
  };
  const enroll = require('../android/app/src/main/assets/public/gateway-enroll.js');

  const perm = await enroll.requestReadPhoneState();
  assert.deepStrictEqual(perm, { ok: true, granted: true });

  // 17/19. La consulta pasa por el plugin nativo y devuelve la identidad del backend.
  const auth = await enroll.getAuthorizedSim();
  assert.strictEqual(auth.ok, true);
  assert.strictEqual(auth.connectivity, 'OK');
  assert.strictEqual(auth.data.sim_identity_mode, 'CARD_ID');
  assert.strictEqual(auth.data.sim_card_id, 10);
  assert.strictEqual(auth.data.sim_identity_epoch, 7);
  assert.strictEqual(auth.data.send_sms_concedido, false);
  assertNoSecrets(auth.data);

  // El frontend no envía ningún ID ni token al plugin: el dispositivo lo resuelve el nativo.
  const getCall = calls.find((c) => c[0] === 'getAuthorizedSim');
  assert.ok(getCall, 'debió invocarse plugin.getAuthorizedSim');
  assert.strictEqual(getCall[1].length, 0, 'el frontend no debe pasar ID/token al plugin');

  // Fallo del plugin -> conectividad desconocida, nunca éxito simulado (20).
  global.window.Capacitor.Plugins.GatewaySms.getAuthorizedSim = async () => { throw { code: 'NETWORK', message: 'sin ruta' }; };
  const failed = await enroll.getAuthorizedSim();
  assert.strictEqual(failed.ok, false);
  assert.strictEqual(failed.connectivity, 'UNKNOWN');
  assert.strictEqual(failed.data, null);

  delete global.window;
}

async function runTests() {
  await testService();
  await testRoutes();
  await testEnrollHelpers();
  console.log('ALL_GATEWAY_AUTHORIZED_SIM_TESTS_PASSED (servicio+rutas+helpers JS)');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
