const assert = require('assert');
const {
  validateQrPayload,
  submitQrToNative,
} = require('../android/app/src/main/assets/public/gateway-enroll');

const PROD_URL = 'https://idealandia.com.mx';
const UUID_A = '123e4567-e89b-12d3-a456-426614174000';
const UUID_B = '9f1c2a44-0f5b-4c2a-9a11-0123456789ab';

// 1. Payload válido con endpoint HTTPS de producción (sin pin a loopback)
{
  const res = validateQrPayload(JSON.stringify({
    api_base_url: PROD_URL,
    device_uuid: UUID_A,
    enrollment_token: 'gwe_valid_token_mock',
  }));
  assert.strictEqual(res.ok, true);
  assert.ok(res.payloadJson.includes(UUID_A));
  assert.strictEqual(res.deviceUuid, UUID_A);
  assert.strictEqual(res.apiBaseUrl, PROD_URL);
}

// 2. Otro UUID válido y loopback HTTPS de desarrollo también aceptados (regla por esquema/formato, sin identidad fija)
{
  const resB = validateQrPayload(JSON.stringify({
    api_base_url: PROD_URL,
    device_uuid: UUID_B,
    enrollment_token: 'gwe_valid_token_mock',
  }));
  assert.strictEqual(resB.ok, true);
  assert.strictEqual(resB.deviceUuid, UUID_B);

  const resLocal = validateQrPayload(JSON.stringify({
    api_base_url: 'https://127.0.0.1:8443',
    device_uuid: UUID_A,
    enrollment_token: 'gwe_valid_token_mock',
  }));
  assert.strictEqual(resLocal.ok, true);
}

// 3. HTTP (sin TLS) y URL con userinfo -> rechazo
{
  const resHttp = validateQrPayload(JSON.stringify({
    api_base_url: 'http://idealandia.com.mx',
    device_uuid: UUID_A,
    enrollment_token: 'gwe_valid_token_mock',
  }));
  assert.strictEqual(resHttp.ok, false);
  assert.strictEqual(resHttp.code, 'INVALID_API_BASE_URL');

  const resUserinfo = validateQrPayload(JSON.stringify({
    api_base_url: 'https://user:pass@idealandia.com.mx',
    device_uuid: UUID_A,
    enrollment_token: 'gwe_valid_token_mock',
  }));
  assert.strictEqual(resUserinfo.ok, false);
  assert.strictEqual(resUserinfo.code, 'INVALID_API_BASE_URL');
}

// 4. UUID malformado -> rechazo
{
  const res = validateQrPayload(JSON.stringify({
    api_base_url: PROD_URL,
    device_uuid: 'otro-uuid-distinto',
    enrollment_token: 'gwe_valid_token_mock',
  }));
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, 'INVALID_DEVICE_UUID');
}

// 5. Token vacío -> rechazo
{
  const res = validateQrPayload(JSON.stringify({
    api_base_url: PROD_URL,
    device_uuid: UUID_A,
    enrollment_token: '',
  }));
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, 'INVALID_ENROLLMENT_TOKEN');
}

// 6. JSON inválido -> rechazo
{
  const res = validateQrPayload('no-es-json');
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, 'QR_INVALID_JSON');
}

// 7. Puente Capacitor-Nativo simulado (sin llamar backend): expectedDeviceUuid sale del QR
(async () => {
  let calledWith = null;
  global.window = {
    Capacitor: {
      Plugins: {
        GatewaySms: {
          async enrollFromQrPayload(args) {
            calledWith = args;
            return { enrolled: true, device_uuid: UUID_A };
          },
        },
      },
    },
  };
  const out = await submitQrToNative(JSON.stringify({
    api_base_url: PROD_URL,
    device_uuid: UUID_A,
    enrollment_token: 'gwe_ficticio_bridge_test',
  }), { simulatedDebugOnly: true });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(calledWith.expectedDeviceUuid, UUID_A);
  assert.strictEqual(calledWith.simulatedDebugOnly, true);
  assert.ok(calledWith.qrPayload.includes('gwe_ficticio_bridge_test'));
  assert.ok(calledWith.qrPayload.includes(PROD_URL));

  // 8. Token FAKE- bloqueado localmente en modo real (nunca llega al plugin/backend)
  calledWith = null;
  const blocked = await submitQrToNative(JSON.stringify({
    api_base_url: PROD_URL,
    device_uuid: UUID_A,
    enrollment_token: 'FAKE-QR-TEST-ONLY-NOT-A-VALID-ENROLLMENT-TOKEN',
  }), { simulatedDebugOnly: false });
  assert.strictEqual(blocked.ok, false);
  assert.strictEqual(blocked.code, 'FAKE_TOKEN_BLOCKED_IN_REAL_MODE');
  assert.strictEqual(calledWith, null);

  delete global.window;
  console.log('ALL_GATEWAY_QR_ENROLL_TESTS_PASSED (8/8)');
})().catch((e) => { console.error(e); process.exit(1); });
