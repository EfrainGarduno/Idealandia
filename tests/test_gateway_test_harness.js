const assert = require('assert');
const { isHarnessEnvironmentValid, createGatewayTestHarness } = require('../gatewayTestHarness');

// 1. Validación estricta de las 4 condiciones simultáneas
assert.strictEqual(
  isHarnessEnvironmentValid({
    env: { NODE_ENV: 'development', DB_NAME: 'idealandia_dev', GATEWAY_TEST_HARNESS_ENABLED: '1' },
    host: '127.0.0.1:3000',
  }),
  true
);
assert.strictEqual(
  isHarnessEnvironmentValid({
    env: { NODE_ENV: 'production', DB_NAME: 'idealandia_dev', GATEWAY_TEST_HARNESS_ENABLED: '1' },
    host: '127.0.0.1',
  }),
  false
);
assert.strictEqual(
  isHarnessEnvironmentValid({
    env: { NODE_ENV: 'development', DB_NAME: 'idealandia_prod', GATEWAY_TEST_HARNESS_ENABLED: '1' },
    host: '127.0.0.1',
  }),
  false
);
assert.strictEqual(
  isHarnessEnvironmentValid({
    env: { NODE_ENV: 'development', DB_NAME: 'idealandia_dev', GATEWAY_TEST_HARNESS_ENABLED: '0' },
    host: '127.0.0.1',
  }),
  false
);
assert.strictEqual(
  isHarnessEnvironmentValid({
    env: { NODE_ENV: 'development', DB_NAME: 'idealandia_dev', GATEWAY_TEST_HARNESS_ENABLED: '1' },
    host: 'api.idealandia.com.mx',
  }),
  false
);

// 2. Ciclo de vida completo: ISSUED -> CLAIM_PENDING -> CLAIMED -> ACK_PENDING -> ACKNOWLEDGED -> RESULT_PENDING -> COMPLETED
{
  let now = 1_000_000;
  const h = createGatewayTestHarness({ nowFn: () => now });
  const issued = h.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-test-1', simIdentityEpoch: 3, ttlMs: 60_000 });
  assert.strictEqual(h.getState(issued.token), 'ISSUED');

  const uuid = h.beginPull(issued.token, { dispositivoId: 35, simIdentityEpoch: 3 });
  assert.strictEqual(uuid, 'uuid-test-1');
  assert.strictEqual(h.getState(issued.token), 'CLAIM_PENDING');

  // Pull duplicado rechazado
  assert.throws(
    () => h.beginPull(issued.token, { dispositivoId: 35, simIdentityEpoch: 3 }),
    (e) => e.code === 'TEST_TOKEN_ALREADY_CLAIMED'
  );

  h.commitPull(issued.token);
  assert.strictEqual(h.getState(issued.token), 'CLAIMED');

  h.beginAck(issued.token, { dispositivoId: 35, mensajeUuid: 'uuid-test-1', simIdentityEpoch: 3 });
  assert.strictEqual(h.getState(issued.token), 'ACK_PENDING');
  assert.throws(
    () => h.beginAck(issued.token, { dispositivoId: 35, mensajeUuid: 'uuid-test-1', simIdentityEpoch: 3 }),
    (e) => e.code === 'TEST_TOKEN_ALREADY_ACKNOWLEDGED'
  );
  h.commitAck(issued.token);
  assert.strictEqual(h.getState(issued.token), 'ACKNOWLEDGED');

  h.beginResult(issued.token, { dispositivoId: 35, mensajeUuid: 'uuid-test-1', simIdentityEpoch: 3 });
  assert.strictEqual(h.getState(issued.token), 'RESULT_PENDING');
  h.commitResult(issued.token);
  assert.strictEqual(h.getState(issued.token), 'COMPLETED');

  // Reutilización rechazada
  assert.throws(
    () => h.beginPull(issued.token, { dispositivoId: 35, simIdentityEpoch: 3 }),
    (e) => e.code === 'TEST_TOKEN_COMPLETED'
  );
}

// 3. Error SQL -> REVOKED (terminal)
{
  const h = createGatewayTestHarness();
  const issued = h.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-test-2', simIdentityEpoch: 3 });
  h.beginPull(issued.token, { dispositivoId: 35, simIdentityEpoch: 3 });
  h.revokeToken(issued.token);
  assert.strictEqual(h.getState(issued.token), 'REVOKED');
  assert.throws(
    () => h.beginPull(issued.token, { dispositivoId: 35, simIdentityEpoch: 3 }),
    (e) => e.code === 'TEST_TOKEN_REVOKED'
  );
}

// 4. Expiración durante consulta SQL
{
  let now = 1_000_000;
  const h = createGatewayTestHarness({ nowFn: () => now });
  const issued = h.issueToken({ dispositivoId: 35, mensajeUuid: 'uuid-test-3', simIdentityEpoch: 3, ttlMs: 5000 });
  h.beginPull(issued.token, { dispositivoId: 35, simIdentityEpoch: 3 });
  now += 10_000;
  assert.throws(
    () => h.commitPull(issued.token),
    (e) => e.code === 'TEST_TOKEN_EXPIRED'
  );
  assert.strictEqual(h.getState(issued.token), 'EXPIRED');
}

console.log('ALL_GATEWAY_TEST_HARNESS_TESTS_PASSED (4/4)');
