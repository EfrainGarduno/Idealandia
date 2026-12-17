'use strict';
/**
 * Fase 10.4 (A2+E2, adaptada desde Fase 9.2): enrolamiento DIRECTO durable y
 * transaccional contra MySQL desechable. La suite historica two-phase
 * (secreto pendiente en sms_gateway_enrolamientos_pendientes + confirmacion)
 * fue RETIRADA en F10.4: el enrolamiento persiste el secreto definitivo en la
 * misma transaccion, nace ACTIVO y autenticable, sin dependencia funcional de
 * la tabla 006 (que permanece como vestigio inerte, sin DROP).
 * SOLO aislamiento: MySQL desechable 127.0.0.1:<GW_FASE92_DB_PORT!=3306> /
 * idealandia_dev verificada con guard F9.3. Nunca produccion, MySQL80,
 * dispositivo fisico ni SIM real. Sin SMS.
 */
process.env.NODE_ENV = 'development';
process.env.DB_NAME = 'idealandia_dev';

const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
const {
  createSmsGatewayService, hashToken, sanitizeDeviceRow,
  ejecutarMigracion006EnConexion, ejecutarMigracion007EnConexion
} = require('../smsGatewayService');

const { resolveDisposablePort, verifyServerIdentity } = require('./isolationGuard');
const PORT = resolveDisposablePort('GW_FASE92_DB_PORT', process.env.GW_FASE92_DB_PORT);
const DB_CFG = {
  host: '127.0.0.1', port: PORT,
  user: process.env.GW_F92_DB_USER || 'f104test',
  password: process.env.GW_F92_DB_PASSWORD || 'F104_Sintetica_2026',
  database: 'idealandia_dev', waitForConnections: true,
  connectionLimit: 6, timezone: 'Z'
};
const ICCID_HASH = hashToken('890126000000000001F104SINTETICO');

let pool, svc;
const extraPools = [];
const results = [];

function simOk(over = {}) {
  return {
    simState: 'LOADED', loaded: true, isEmbedded: false, cardId: 12345,
    slotIndex: 0, carrierId: 7, carrier: 'BAIT', displayName: 'BAIT',
    mcc: '334', mnc: '050', mccMnc: '334050', subId: 42,
    iccidHash: ICCID_HASH, iccidAccesible: true, ...over
  };
}
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('PASS ' + name); }
  catch (e) {
    const msg = `${e.code || ''} ${e.message || String(e)}`.trim().slice(0, 300);
    results.push({ name, ok: false, error: msg }); console.log('FAIL ' + name + ' :: ' + msg);
  }
}
async function expectErr(fn) {
  try { await fn(); } catch (e) { return e; }
  throw new Error('esperaba rechazo y la operacion tuvo exito');
}
async function rows(sql, params = []) { const [r] = await pool.execute(sql, params); return r; }
async function one(sql, params = []) { const r = await rows(sql, params); return r && r[0]; }
async function resetAll() {
  await pool.execute('DELETE FROM sms_gateway_enrolamientos_pendientes');
  await pool.execute('DELETE FROM sms_gateway_dispatch_authorizations');
  await pool.execute('DELETE FROM sms_gateway_cola');
  await pool.execute('DELETE FROM notificaciones_historial');
  await pool.execute('DELETE FROM sms_gateway_auditoria');
  await pool.execute('DELETE FROM sms_gateway_dispositivos');
}
function newSvcInstance(opts = {}) {
  const p = mysql.createPool({ ...DB_CFG, connectionLimit: 4 });
  extraPools.push(p);
  return { pool: p, svc: createSmsGatewayService({ pool: p, ...opts }) };
}
// Shim que delega en conexiones reales y solo altera la operacion indicada.
function shimSvc({ failExecuteIncludes = null, failCode = 'ER_SIM', failCommit = false } = {}) {
  const realPool = mysql.createPool({ ...DB_CFG, connectionLimit: 4 });
  extraPools.push(realPool);
  const shimPool = {
    async getConnection() {
      const conn = await realPool.getConnection();
      return {
        execute: async (sql, params) => {
          if (failExecuteIncludes && String(sql).includes(failExecuteIncludes)) {
            const e = new Error('fallo simulado: ' + failCode); e.code = failCode; throw e;
          }
          return conn.execute(sql, params);
        },
        query: (...a) => conn.query(...a),
        beginTransaction: () => conn.beginTransaction(),
        commit: async () => {
          if (failCommit) { const e = new Error('fallo simulado de COMMIT'); e.code = 'ER_SIM_COMMIT'; throw e; }
          return conn.commit();
        },
        rollback: () => conn.rollback(),
        release: () => conn.release()
      };
    },
    execute: (...a) => realPool.execute(...a)
  };
  return createSmsGatewayService({ pool: shimPool });
}
async function makeCreated(label) {
  return svc.crearDispositivo({ nombre: 'F104-' + label }, 992, '127.0.0.1');
}
async function enrolDirect(created, svcInst = svc, extra = {}) {
  return svcInst.enrolarDispositivo({
    enrollmentToken: created.enrollment_token,
    modelo: 'Synthetic F104', sendSmsConcedido: true, readPhoneStateConcedido: true, sim: simOk(),
    ...extra
  }, '127.0.0.1');
}
async function devRow(id) { return one('SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1', [id]); }
async function countPendientes(deviceId) {
  const r = await one('SELECT COUNT(*) c FROM sms_gateway_enrolamientos_pendientes WHERE dispositivo_id = ?', [deviceId]);
  return Number(r.c);
}
async function countAudit(deviceId, evento) {
  const r = await one('SELECT COUNT(*) c FROM sms_gateway_auditoria WHERE dispositivo_id = ? AND evento_tipo = ?', [deviceId, evento]);
  return Number(r.c);
}

async function main() {
  pool = mysql.createPool(DB_CFG);
  svc = createSmsGatewayService({ pool });
  const ident = await verifyServerIdentity((sql) => rows(sql), { expectedPort: PORT, expectedDatabase: 'idealandia_dev' });
  console.log(`IDENT_OK port=${ident.p} version=${ident.v}`);
  const mig6 = await ejecutarMigracion006EnConexion(pool);
  const mig7 = await ejecutarMigracion007EnConexion(pool);
  console.log(`MIG006_IDEMPOTENTE statements=${mig6.executed} MIG007 statements=${mig7.executed}`);

  await check('A1 enrolamiento directo: secreto definitivo inmediato, ACTIVO, sin pendientes ni confirmacion', async () => {
    await resetAll();
    const created = await makeCreated('A1');
    assert.strictEqual(typeof svc.confirmarEnrolamiento, 'undefined', 'confirmarEnrolamiento retirado');
    assert.strictEqual(typeof svc.limpiarEnrolamientosPendientesExpirados, 'undefined', 'limpieza de pendientes retirada');
    const enr = await enrolDirect(created);
    assert.strictEqual(enr.estado, 'ACTIVO');
    const dev = await devRow(created.id);
    assert.strictEqual(dev.estado, 'ACTIVO');
    assert.strictEqual(dev.secret_hash, hashToken(enr.device_secret), 'hash definitivo en la misma transaccion');
    assert.strictEqual(dev.secret_prefix, enr.device_secret.slice(0, 12));
    assert.strictEqual(dev.enrollment_token_hash, null, 'token consumido');
    assert.strictEqual(dev.fcm_token, null, 'E2: sin FCM persistido');
    assert.strictEqual(await countPendientes(created.id), 0, 'tabla 006 sin uso funcional');
    assert.strictEqual(await countAudit(created.id, 'DISPOSITIVO_ENROLADO'), 1);
    assert.strictEqual(await countAudit(created.id, 'DISPOSITIVO_ENROLAMIENTO_CONFIRMADO'), 0);
    const { svc: svc2 } = newSvcInstance();
    const auth = await svc2.autenticarDispositivo({ deviceUuid: enr.device_uuid, bearerToken: enr.device_secret });
    assert.strictEqual(auth.id, created.id, 'autenticable de inmediato con otra instancia (sin estado en memoria)');
  });

  await check('A2 secreto de otro dispositivo no autentica en ninguno de los dos sentidos', async () => {
    await resetAll();
    const cA = await makeCreated('A2A'); const eA = await enrolDirect(cA);
    const cB = await makeCreated('A2B'); const eB = await enrolDirect(cB);
    assert.strictEqual((await expectErr(() => svc.autenticarDispositivo({ deviceUuid: eA.device_uuid, bearerToken: eB.device_secret }))).code, 'GATEWAY_INVALID_CREDENTIALS');
    assert.strictEqual((await expectErr(() => svc.autenticarDispositivo({ deviceUuid: eB.device_uuid, bearerToken: eA.device_secret }))).code, 'GATEWAY_INVALID_CREDENTIALS');
    assert.strictEqual((await svc.autenticarDispositivo({ deviceUuid: eA.device_uuid, bearerToken: eA.device_secret })).id, cA.id);
    assert.strictEqual((await svc.autenticarDispositivo({ deviceUuid: eB.device_uuid, bearerToken: eB.device_secret })).id, cB.id);
  });

  await check('A3 token vencido: rechaza sin persistir secreto ni enrolar', async () => {
    await resetAll();
    const created = await makeCreated('A3');
    await pool.execute('UPDATE sms_gateway_dispositivos SET enrollment_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL -1 SECOND) WHERE id = ?', [created.id]);
    const err = await expectErr(() => enrolDirect(created));
    assert.strictEqual(err.code, 'ENROLLMENT_TOKEN_EXPIRED');
    const dev = await devRow(created.id);
    assert.strictEqual(dev.secret_hash, null);
    assert.strictEqual(dev.estado, 'PENDIENTE_ENROLAMIENTO');
    assert.strictEqual(await countPendientes(created.id), 0);
    assert.strictEqual(await countAudit(created.id, 'DISPOSITIVO_ENROLADO'), 0);
  });

  await check('A4 token ya consumido: segundo enrolamiento rechazado (single-use)', async () => {
    await resetAll();
    const created = await makeCreated('A4');
    await enrolDirect(created);
    const err = await expectErr(() => enrolDirect(created));
    assert.strictEqual(err.code, 'INVALID_ENROLLMENT_TOKEN');
  });

  await check('A5 enrolamientos concurrentes con mismo token: un solo ganador', async () => {
    await resetAll();
    const created = await makeCreated('A5');
    const { svc: sA } = newSvcInstance(); const { svc: sB } = newSvcInstance();
    const settled = await Promise.allSettled([enrolDirect(created, sA), enrolDirect(created, sB)]);
    const oks = settled.filter(s => s.status === 'fulfilled');
    const errs = settled.filter(s => s.status === 'rejected');
    assert.strictEqual(oks.length, 1, `un solo ganador: ${settled.map(s => s.status)}`);
    assert.strictEqual(errs.length, 1);
    // Comportamiento observable en InnoDB: el perdedor es rechazado al
    // serializar sobre la fila del token (INVALID_ENROLLMENT_TOKEN tras
    // esperar el bloqueo, o ER_LOCK_DEADLOCK si el motor lo elige victima).
    // El invariante de seguridad es un solo enrolamiento y token consumido
    // una sola vez; el reintento secuencial ya es deterministicamente invalido.
    assert.ok(['INVALID_ENROLLMENT_TOKEN', 'ER_LOCK_DEADLOCK'].includes(errs[0].reason.code),
      `rechazo del perdedor inesperado: ${errs[0].reason.code}`);
    assert.strictEqual((await expectErr(() => enrolDirect(created))).code, 'INVALID_ENROLLMENT_TOKEN');
    assert.strictEqual(await countPendientes(created.id), 0);
    const auth = await svc.autenticarDispositivo({ deviceUuid: oks[0].value.device_uuid, bearerToken: oks[0].value.device_secret });
    assert.strictEqual(auth.id, created.id);
  });

  await check('A6 re-enrolamiento admin invalida el secreto previo y el nuevo enrolamiento directo autentica', async () => {
    await resetAll();
    const created = await makeCreated('A6');
    const e1 = await enrolDirect(created);
    const re = await svc.solicitarReenrolamientoAdmin(created.id, 992, '127.0.0.1');
    assert.strictEqual((await expectErr(() => svc.autenticarDispositivo({ deviceUuid: e1.device_uuid, bearerToken: e1.device_secret }))).code, 'GATEWAY_INVALID_CREDENTIALS');
    const e2 = await enrolDirect({ enrollment_token: re.enrollment_token });
    assert.strictEqual((await devRow(created.id)).secret_hash, hashToken(e2.device_secret));
    assert.strictEqual((await svc.autenticarDispositivo({ deviceUuid: e2.device_uuid, bearerToken: e2.device_secret })).id, created.id);
  });

  await check('A7 fallo del UPDATE de enrolamiento: rollback completo (token intacto, sin hash)', async () => {
    await resetAll();
    const created = await makeCreated('A7');
    const svcFail = shimSvc({ failExecuteIncludes: "estado = 'ACTIVO'", failCode: 'ER_SIM_ENROLL_UPDATE' });
    const err = await expectErr(() => enrolDirect(created, svcFail));
    assert.strictEqual(err.code, 'ER_SIM_ENROLL_UPDATE');
    const dev = await devRow(created.id);
    assert.strictEqual(dev.estado, 'PENDIENTE_ENROLAMIENTO', 'sin enrolamiento parcial');
    assert.strictEqual(dev.secret_hash, null);
    assert.strictEqual(dev.enrollment_token_hash, hashToken(created.enrollment_token), 'token no consumido (rollback)');
    assert.strictEqual(await countPendientes(created.id), 0);
    const enr = await enrolDirect(created);
    assert.strictEqual(enr.estado, 'ACTIVO', 'reintento tras rollback funciona');
  });

  await check('A8 fallo de auditoria al enrolar: rollback total, sin enrolamiento sin auditoria', async () => {
    await resetAll();
    const created = await makeCreated('A8');
    const svcFail = shimSvc({ failExecuteIncludes: 'INSERT INTO sms_gateway_auditoria', failCode: 'ER_SIM_AUDIT_INSERT' });
    const err = await expectErr(() => enrolDirect(created, svcFail));
    assert.strictEqual(err.code, 'ER_SIM_AUDIT_INSERT');
    const dev = await devRow(created.id);
    assert.strictEqual(dev.secret_hash, null);
    assert.strictEqual(dev.enrollment_token_hash, hashToken(created.enrollment_token));
    const enr = await enrolDirect(created);
    assert.strictEqual(await countAudit(created.id, 'DISPOSITIVO_ENROLADO'), 1);
  });

  await check('A9 fallo de COMMIT al enrolar: rollback, token reutilizable', async () => {
    await resetAll();
    const created = await makeCreated('A9');
    const svcFail = shimSvc({ failCommit: true });
    const err = await expectErr(() => enrolDirect(created, svcFail));
    assert.strictEqual(err.code, 'ER_SIM_COMMIT');
    const dev = await devRow(created.id);
    assert.strictEqual(dev.secret_hash, null, 'sin falsa persistencia');
    assert.strictEqual(dev.enrollment_token_hash, hashToken(created.enrollment_token));
    const enr = await enrolDirect(created);
    assert.strictEqual(enr.estado, 'ACTIVO');
  });

  await check('A10 compatibilidad legada: twoPhase:true y fcmToken se ignoran (directo, sin FCM)', async () => {
    await resetAll();
    const created = await makeCreated('A10');
    const enr = await enrolDirect(created, svc, { twoPhase: true, fcmToken: 'fcm_legado_no_guardar' });
    assert.strictEqual(enr.estado, 'ACTIVO');
    const dev = await devRow(created.id);
    assert.strictEqual(dev.fcm_token, null, 'fcmToken del cliente no se persiste');
    assert.strictEqual(await countPendientes(created.id), 0);
  });

  await check('A11 E2 heartbeat: limpia FCM legado, no acepta nuevo y no expone has_fcm_token', async () => {
    await resetAll();
    const created = await makeCreated('A11');
    const enr = await enrolDirect(created);
    await pool.execute('UPDATE sms_gateway_dispositivos SET fcm_token = ? WHERE id = ?', ['fcm_legado_heartbeat', created.id]);
    const device = await svc.autenticarDispositivo({ deviceUuid: enr.device_uuid, bearerToken: enr.device_secret });
    await svc.registrarHeartbeat(device, { fcmToken: 'fcm_nuevo_no_debe_guardarse', modelo: 'Synthetic F104' }, '127.0.0.1');
    assert.strictEqual((await devRow(created.id)).fcm_token, null, 'heartbeat limpia fcm_token');
    const sanitized = sanitizeDeviceRow(await devRow(created.id));
    assert.ok(!Object.prototype.hasOwnProperty.call(sanitized, 'has_fcm_token'), 'has_fcm_token retirado');
  });

  await check('A12 R (caracterizacion vigente): rotacion reemplaza el secreto; el anterior queda invalido', async () => {
    await resetAll();
    const created = await makeCreated('A12');
    const enr = await enrolDirect(created);
    const before = await devRow(created.id);
    const rot = await svc.rotarSecretoDispositivo({ dispositivoId: created.id, actorTipo: 'DISPOSITIVO', actorId: enr.device_uuid, ipOrigen: '127.0.0.1' });
    assert.strictEqual(rot.secret_version, Number(before.secret_version) + 1);
    assert.strictEqual((await devRow(created.id)).secret_hash, hashToken(rot.device_secret));
    assert.strictEqual((await svc.autenticarDispositivo({ deviceUuid: enr.device_uuid, bearerToken: rot.device_secret })).id, created.id);
    assert.strictEqual((await expectErr(() => svc.autenticarDispositivo({ deviceUuid: enr.device_uuid, bearerToken: enr.device_secret }))).code, 'GATEWAY_INVALID_CREDENTIALS',
      'contrato vigente: sin convivencia de secretos (riesgo R documentado; diseno futuro en migracion 008)');
    assert.strictEqual(await countAudit(created.id, 'SECRETO_ROTADO'), 1);
  });

  await check('A13 ausencia de secretos en logs y en la fila persistida', async () => {
    await resetAll();
    const created = await makeCreated('A13');
    const captured = [];
    const orig = { log: console.log, error: console.error, warn: console.warn };
    console.log = (...a) => captured.push(a.map(String).join(' '));
    console.error = (...a) => captured.push(a.map(String).join(' '));
    console.warn = (...a) => captured.push(a.map(String).join(' '));
    let enr;
    try {
      enr = await enrolDirect(created);
      await expectErr(() => svc.autenticarDispositivo({ deviceUuid: enr.device_uuid, bearerToken: 'gw1_wrong_f104_a13' }));
    } finally {
      console.log = orig.log; console.error = orig.error; console.warn = orig.warn;
    }
    const blob = captured.join('\n');
    assert.ok(!blob.includes(enr.device_secret), 'secreto en logs');
    assert.ok(!blob.includes(hashToken(enr.device_secret)), 'hash completo en logs');
    assert.ok(!blob.includes(created.enrollment_token), 'token en logs');
    const dev = await devRow(created.id);
    assert.ok(!JSON.stringify(dev).includes(enr.device_secret), 'secreto en fila dispositivo');
  });

  const passed = results.filter(r => r.ok).length;
  console.log(`FASE104_DIRECT_ENROLL_RESULT ${passed}/${results.length}`);
  for (const p of extraPools) { try { await p.end(); } catch (_) {} }
  await pool.end();
  process.exit(passed === results.length ? 0 : 1);
}

main().catch(async (e) => {
  console.error('FATAL', e.code || '', e.message);
  try { if (pool) await pool.end(); } catch (_) {}
  process.exit(2);
});
