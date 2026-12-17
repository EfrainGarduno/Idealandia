'use strict';
/**
 * Fase 8.1: persistencia de auditoria en rechazos (F8-OBS-1 / F8-OBS-2).
 * SOLO aislamiento: MySQL desechable 127.0.0.1:33309 / idealandia_dev.
 * Nunca produccion, MySQL real, OCI, dispositivo fisico ni SIM real.
 */
process.env.NODE_ENV = 'development';
process.env.DB_NAME = 'idealandia_dev';

const assert = require('node:assert/strict');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { createSmsGatewayService, hashToken } = require('../smsGatewayService');
const { resolveDisposablePort } = require('./isolationGuard');

// F9.3 fail-closed: puerto desechable explicito por entorno; sin default ni 3306.
const DB_CFG = {
  host: '127.0.0.1', port: resolveDisposablePort('GW_FASE81_DB_PORT', process.env.GW_FASE81_DB_PORT),
  user: process.env.GW_F81_DB_USER || 'f81test',
  password: process.env.GW_F81_DB_PASSWORD || 'f81-solo-pruebas-locales',
  database: 'idealandia_dev', waitForConnections: true,
  connectionLimit: 6, timezone: 'Z'
};
const DEST = '+525512345678';
const ICCID_HASH = hashToken('890126000000000001F81SINTETICO');
const ICCID_RAW = '890126000000000001F81SINTETICO';

let pool, svc;
const results = [];
const knownSecrets = [];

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
async function indep(sql, params = []) {
  const c = await mysql.createConnection({
    host: DB_CFG.host, port: DB_CFG.port, user: DB_CFG.user,
    password: DB_CFG.password, database: DB_CFG.database, timezone: 'Z'
  });
  try { const [r] = await c.execute(sql, params); return r; } finally { await c.end(); }
}
async function resetAll() {
  await pool.execute('DELETE FROM sms_gateway_dispatch_authorizations');
  await pool.execute('DELETE FROM sms_gateway_cola');
  await pool.execute('DELETE FROM notificaciones_historial');
  await pool.execute('DELETE FROM sms_gateway_auditoria');
  await pool.execute('DELETE FROM sms_gateway_dispositivos');
}
async function devRow(id) { return one('SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1', [id]); }
async function colaByUuid(uuid) { return one('SELECT * FROM sms_gateway_cola WHERE mensaje_uuid = ? LIMIT 1', [uuid]); }
async function histById(id) { return one('SELECT * FROM notificaciones_historial WHERE id = ? LIMIT 1', [id]); }
async function countAudit(where, params) {
  const r = await one(`SELECT COUNT(*) c FROM sms_gateway_auditoria WHERE ${where}`, params);
  return Number(r.c);
}
async function makeDevice(label) {
  const created = await svc.crearDispositivo({ nombre: 'F81-' + label }, 991, '127.0.0.1');
  knownSecrets.push(created.enrollment_token);
  const enr = await svc.enrolarDispositivo({
    enrollmentToken: created.enrollment_token, modelo: 'Synthetic F81',
    sendSmsConcedido: true, readPhoneStateConcedido: true, sim: simOk()
  }, '127.0.0.1');
  knownSecrets.push(enr.device_secret);
  await svc.validarSimDispositivo(created.id, {
    identity_mode: 'ICCID', motivo: 'Validacion sintetica Fase 8.1', sim: simOk()
  }, 991, '127.0.0.1');
  // F10.1/H-09: el permiso de envio ya no nace del payload de enrolamiento;
  // lo concede configuracion admin (adaptacion F10.4 de esta suite).
  await svc.configurarPermisoEnvioDispositivo(created.id, {
    sendSmsConcedido: true, motivo: 'Permiso sintetico Fase 8.1', adminUserId: 991, ipOrigen: '127.0.0.1'
  });
  const device = await svc.autenticarDispositivo({ deviceUuid: enr.device_uuid, bearerToken: enr.device_secret });
  return { id: created.id, uuid: enr.device_uuid, secret: enr.device_secret, device };
}
async function makeHistorial() {
  const [ins] = await pool.execute(
    `INSERT INTO notificaciones_historial
     (evento_codigo, canal, destinatario_destino, es_prueba, estado, proveedor, mensaje_resumen)
     VALUES ('F81_SINTETICO', 'sms', ?, 0, 'PENDIENTE', 'android_gateway', 'F81 sintetico')`, [DEST]);
  return ins.insertId;
}
async function makeUncertain(label) {
  const d = await makeDevice(label);
  const hid = await makeHistorial();
  const [ins] = await pool.execute(
    `INSERT INTO sms_gateway_cola
     (mensaje_uuid, idempotency_key, historial_id, destinatario_e164, cuerpo_sms, estado, prioridad, es_prueba, expires_at)
     VALUES (?, ?, ?, ?, 'F81 incierto', 'PENDIENTE', 5, 0, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 30 MINUTE))`,
    [crypto.randomUUID(), 'f81:' + label, hid, DEST]);
  const m = await encGet(ins.insertId);
  const pull = await svc.pullMensajes(d.device, { limit: 1, sim: simOk() });
  assert.strictEqual(pull.mensajes.length, 1);
  const lease = pull.mensajes[0].lease_token;
  knownSecrets.push(lease);
  await svc.ackMensaje(d.device, m.mensaje_uuid, { leaseToken: lease, sim: simOk() });
  const a = await svc.prepararAutorizacionDespacho(d.device, m.mensaje_uuid);
  knownSecrets.push(a.dispatch_auth_token);
  await svc.comprometerDespacho(d.device, m.mensaje_uuid, a.dispatch_auth_token);
  const r = await svc.reportarResultado(d.device, m.mensaje_uuid, {
    leaseToken: lease, estadoResultado: 'ERROR', preSendFailure: false, errorCodigo: 'F81_UNCERTAIN_SINTETICO'
  });
  assert.strictEqual(r.estado, 'UNCERTAIN_DISPATCH');
  return { d, hid, uuid: m.mensaje_uuid, lease };
}
async function encGet(id) { return one('SELECT * FROM sms_gateway_cola WHERE id = ? LIMIT 1', [id]); }
async function makeExpiredDevice(label) {
  const c = await svc.crearDispositivo({ nombre: 'F81-' + label }, 991, '127.0.0.1');
  knownSecrets.push(c.enrollment_token);
  await pool.execute('UPDATE sms_gateway_dispositivos SET enrollment_expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE id = ?', [c.id]);
  return c;
}
async function main() {
  pool = mysql.createPool(DB_CFG);
  const [[ident]] = await pool.execute('SELECT @@port AS p, DATABASE() AS db, @@hostname AS hn');
  assert.strictEqual(Number(ident.p), DB_CFG.port, 'puerto no aislado');
  assert.strictEqual(ident.db, 'idealandia_dev', 'BD no aislada');
  console.log('IDENT', JSON.stringify(ident));
  svc = createSmsGatewayService({ pool });
  await resetAll();

  let expiredDev = null;
  let expiredHashBefore = null;
  let unc = null;

  await check('T1 enrolamiento expirado persiste exactamente 1 evento sin mutar dispositivo', async () => {
    expiredDev = await makeExpiredDevice('T1-expirado');
    const before = await devRow(expiredDev.id);
    expiredHashBefore = before.enrollment_token_hash;
    assert.strictEqual(before.estado, 'PENDIENTE_ENROLAMIENTO');
    assert.strictEqual(before.secret_hash, null);
    const err = await expectErr(() => svc.enrolarDispositivo(
      { enrollmentToken: expiredDev.enrollment_token, modelo: 'X', sim: simOk() }, '127.0.0.1'));
    assert.strictEqual(err.code, 'ENROLLMENT_TOKEN_EXPIRED');
    assert.strictEqual(err.statusCode, 401);
    const n = await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [expiredDev.id]);
    assert.strictEqual(n, 1);
    const after = await devRow(expiredDev.id);
    assert.strictEqual(after.estado, 'PENDIENTE_ENROLAMIENTO');
    assert.strictEqual(after.enrollment_token_hash, expiredHashBefore);
    assert.strictEqual(after.secret_hash, null);
    const dcnt = await one('SELECT COUNT(*) c FROM sms_gateway_dispositivos WHERE id = ?', [expiredDev.id]);
    assert.strictEqual(Number(dcnt.c), 1);
  });

  await check('T2 resultado tardio sobre UNCERTAIN persiste 1 evento y conserva estado terminal', async () => {
    unc = await makeUncertain('T2-incierto');
    const qBefore = await colaByUuid(unc.uuid);
    assert.strictEqual(qBefore.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(qBefore.next_retry_at, null);
    const hBefore = await histById(unc.hid);
    const authsBefore = Number((await one('SELECT COUNT(*) c FROM sms_gateway_dispatch_authorizations WHERE mensaje_uuid = ?', [unc.uuid])).c);
    const err = await expectErr(() => svc.reportarResultado(unc.d.device, unc.uuid, {
      leaseToken: unc.lease, estadoResultado: 'ENVIADO', subIdUsado: 42, carrierResultCode: 0
    }));
    assert.strictEqual(err.code, 'INVALID_RESULT_TRANSITION');
    assert.strictEqual(err.statusCode, 409);
    const n = await countAudit("mensaje_uuid = ? AND evento_tipo = 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN'", [unc.uuid]);
    assert.strictEqual(n, 1);
    const q = await colaByUuid(unc.uuid);
    assert.strictEqual(q.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(q.next_retry_at, null);
    assert.strictEqual(q.enviado_at, null);
    assert.strictEqual(q.entregado_at, null);
    const h = await histById(unc.hid);
    assert.strictEqual(h.estado, hBefore.estado);
    assert.strictEqual(h.error_codigo, hBefore.error_codigo);
    assert.strictEqual(h.detalle_respuesta, hBefore.detalle_respuesta);
    assert.strictEqual(await countAudit("mensaje_uuid = ? AND evento_tipo = 'COLA_ENVIADO'", [unc.uuid]), 0);
    assert.strictEqual(await countAudit("mensaje_uuid = ? AND evento_tipo = 'COLA_ENTREGADO'", [unc.uuid]), 0);
    const authsAfter = Number((await one('SELECT COUNT(*) c FROM sms_gateway_dispatch_authorizations WHERE mensaje_uuid = ?', [unc.uuid])).c);
    assert.strictEqual(authsAfter, authsBefore);
  });

  await check('T3 cada intento rechazado genera exactamente 1 evento (sin duplicar por operacion)', async () => {
    const eBefore = await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [expiredDev.id]);
    await expectErr(() => svc.enrolarDispositivo(
      { enrollmentToken: expiredDev.enrollment_token, modelo: 'X', sim: simOk() }, '127.0.0.1'));
    const eAfter = await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [expiredDev.id]);
    assert.strictEqual(eAfter, eBefore + 1, 'un intento = un evento nuevo');
    const tBefore = await countAudit("mensaje_uuid = ? AND evento_tipo = 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN'", [unc.uuid]);
    await expectErr(() => svc.reportarResultado(unc.d.device, unc.uuid, {
      leaseToken: unc.lease, estadoResultado: 'ENTREGADO', carrierResultCode: 0
    }));
    const tAfter = await countAudit("mensaje_uuid = ? AND evento_tipo = 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN'", [unc.uuid]);
    assert.strictEqual(tAfter, tBefore + 1, 'un intento tardio = un evento nuevo');
    assert.strictEqual((await colaByUuid(unc.uuid)).estado, 'UNCERTAIN_DISPATCH');
  });

  await check('T4 el error de negocio se conserva tras el commit (no se convierte en exito)', async () => {
    const e1 = await expectErr(() => svc.enrolarDispositivo(
      { enrollmentToken: expiredDev.enrollment_token, sim: simOk() }, '127.0.0.1'));
    assert.strictEqual(e1.code, 'ENROLLMENT_TOKEN_EXPIRED');
    assert.strictEqual(e1.statusCode, 401);
    const e2 = await expectErr(() => svc.reportarResultado(unc.d.device, unc.uuid, {
      leaseToken: unc.lease, estadoResultado: 'ENVIADO'
    }));
    assert.strictEqual(e2.code, 'INVALID_RESULT_TRANSITION');
    assert.strictEqual(e2.statusCode, 409);
  });

  await check('T5 error durante commit: no se declara persistida una auditoria no confirmada', async () => {
    const exp2 = await makeExpiredDevice('T5-expirado');
    const simErr = Object.assign(new Error('commit simulado fallido F81'), { code: 'ER_SIMULATED_COMMIT' });
    const realConn = await pool.getConnection();
    const shim = {
      execute: (...a) => realConn.execute(...a),
      beginTransaction: (...a) => realConn.beginTransaction(...a),
      commit: async () => { throw simErr; },
      rollback: (...a) => realConn.rollback(...a),
      release: async () => {}
    };
    const wrappedPool = { execute: (...a) => pool.execute(...a), getConnection: async () => shim };
    const svcFail = createSmsGatewayService({ pool: wrappedPool });
    let err = null;
    try {
      err = await expectErr(() => svcFail.enrolarDispositivo(
        { enrollmentToken: exp2.enrollment_token, sim: simOk() }, '127.0.0.1'));
    } finally {
      try { realConn.release(); } catch (_) {}
    }
    assert.strictEqual(err.code, 'ER_SIMULATED_COMMIT', 'debe aflorar el error SQL, no el rechazo de negocio');
    assert.notStrictEqual(err.code, 'ENROLLMENT_TOKEN_EXPIRED');
    const n = await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [exp2.id]);
    assert.strictEqual(n, 0, 'sin commit no hay auditoria persistida');
    const row = await devRow(exp2.id);
    assert.strictEqual(row.estado, 'PENDIENTE_ENROLAMIENTO');
    assert.ok(row.enrollment_token_hash);
    assert.strictEqual(row.secret_hash, null);
  });

  await check('TK investigacion TOKEN_NOT_FOUND: intento sin dispositivo deja auditoria', async () => {
    const before = await countAudit("evento_tipo = 'ENROLAMIENTO_RECHAZADO' AND CAST(detalle AS CHAR) LIKE '%TOKEN_NOT_FOUND%'", []);
    const err = await expectErr(() => svc.enrolarDispositivo(
      { enrollmentToken: 'gwe_' + crypto.randomBytes(12).toString('base64url'), sim: simOk() }, '127.0.0.1'));
    assert.strictEqual(err.code, 'INVALID_ENROLLMENT_TOKEN');
    assert.strictEqual(err.statusCode, 401);
    const after = await countAudit("evento_tipo = 'ENROLAMIENTO_RECHAZADO' AND CAST(detalle AS CHAR) LIKE '%TOKEN_NOT_FOUND%'", []);
    assert.strictEqual(after, before + 1);
  });
  await check('T6 conexiones liberadas: pool pequeno (limite 2) completa muchas operaciones rechazadas', async () => {
    const pool2 = mysql.createPool({ ...DB_CFG, connectionLimit: 2 });
    try {
      const [[i2]] = await pool2.execute('SELECT @@port AS p, DATABASE() AS db');
      assert.strictEqual(Number(i2.p), DB_CFG.port);
      assert.strictEqual(i2.db, 'idealandia_dev');
      const svcSmall = createSmsGatewayService({ pool: pool2 });
      const eBefore = await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [expiredDev.id]);
      const tBefore = await countAudit("mensaje_uuid = ? AND evento_tipo = 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN'", [unc.uuid]);
      const work = (async () => {
        for (let i = 0; i < 4; i++) {
          const e = await expectErr(() => svcSmall.enrolarDispositivo(
            { enrollmentToken: expiredDev.enrollment_token, sim: simOk() }, '127.0.0.1'));
          assert.strictEqual(e.code, 'ENROLLMENT_TOKEN_EXPIRED');
        }
        for (let i = 0; i < 3; i++) {
          const e = await expectErr(() => svcSmall.reportarResultado(unc.d.device, unc.uuid, {
            leaseToken: unc.lease, estadoResultado: 'ENVIADO'
          }));
          assert.strictEqual(e.code, 'INVALID_RESULT_TRANSITION');
        }
      })();
      await Promise.race([
        work,
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout: posible fuga de conexiones')), 20000))
      ]);
      assert.strictEqual(await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [expiredDev.id]), eBefore + 4);
      assert.strictEqual(await countAudit("mensaje_uuid = ? AND evento_tipo = 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN'", [unc.uuid]), tBefore + 3);
    } finally { await pool2.end(); }
  });

  await check('T7 regresion: enrolamiento vigente sigue funcionando sin eventos de expiracion', async () => {
    const c = await svc.crearDispositivo({ nombre: 'F81-T7-valido' }, 991, '127.0.0.1');
    knownSecrets.push(c.enrollment_token);
    const enr = await svc.enrolarDispositivo(
      { enrollmentToken: c.enrollment_token, modelo: 'X', sendSmsConcedido: true, sim: simOk() }, '127.0.0.1');
    knownSecrets.push(enr.device_secret);
    assert.strictEqual(enr.estado, 'ACTIVO');
    const row = await devRow(c.id);
    assert.strictEqual(row.estado, 'ACTIVO');
    assert.strictEqual(row.enrollment_token_hash, null);
    assert.ok(row.secret_hash);
    assert.strictEqual(await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [c.id]), 0);
  });

  await check('T8 regresion UNCERTAIN: terminal, no reencolable, no reclamado por pull', async () => {
    const q = await colaByUuid(unc.uuid);
    const err = await expectErr(() => svc.reencolarManual(q.id, 991, '127.0.0.1', 'Intento sintetico F81 prohibido'));
    assert.strictEqual(err.code, 'REQUEUE_UNCERTAIN_FORBIDDEN');
    const other = await makeDevice('T8-other');
    const pull = await svc.pullMensajes(other.device, { limit: 5, sim: simOk() });
    assert.ok(!(pull.mensajes || []).some((x) => x.mensaje_uuid === unc.uuid));
    const tBefore = await countAudit("mensaje_uuid = ? AND evento_tipo = 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN'", [unc.uuid]);
    const r = await svc.reportarResultado(unc.d.device, unc.uuid, {
      leaseToken: unc.lease, estadoResultado: 'UNCERTAIN_DISPATCH'
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(await countAudit("mensaje_uuid = ? AND evento_tipo = 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN'", [unc.uuid]), tBefore);
    const q2 = await colaByUuid(unc.uuid);
    assert.strictEqual(q2.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(q2.next_retry_at, null);
  });

  await check('T9 eventos corregidos sin secretos ni credenciales', async () => {
    const dump = await rows(
      `SELECT evento_tipo, CAST(detalle AS CHAR) d FROM sms_gateway_auditoria
       WHERE evento_tipo IN ('ENROLAMIENTO_EXPIRADO', 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN', 'ENROLAMIENTO_RECHAZADO')`, []);
    assert.ok(dump.length >= 3);
    const text = JSON.stringify(dump);
    for (const s of knownSecrets.filter((x) => typeof x === 'string' && x.length > 8)) {
      assert.ok(!text.includes(s), 'auditoria contiene un secreto emitido');
    }
    assert.ok(!text.includes(ICCID_RAW), 'auditoria contiene ICCID en claro');
    assert.ok(!text.includes(DB_CFG.password), 'auditoria contiene credencial SQL');
  });

  await check('T10 persistencia visible desde conexion independiente nueva', async () => {
    const tPool = await countAudit("mensaje_uuid = ? AND evento_tipo = 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN'", [unc.uuid]);
    const ePool = await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [expiredDev.id]);
    assert.ok(tPool >= 1 && ePool >= 1);
    const tIndep = await indep("SELECT COUNT(*) c FROM sms_gateway_auditoria WHERE mensaje_uuid = ? AND evento_tipo = 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN'", [unc.uuid]);
    const eIndep = await indep("SELECT COUNT(*) c FROM sms_gateway_auditoria WHERE dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [expiredDev.id]);
    assert.strictEqual(Number(tIndep[0].c), tPool);
    assert.strictEqual(Number(eIndep[0].c), ePool);
    const qIndep = await indep('SELECT estado, next_retry_at FROM sms_gateway_cola WHERE mensaje_uuid = ? LIMIT 1', [unc.uuid]);
    assert.strictEqual(qIndep[0].estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(qIndep[0].next_retry_at, null);
    const dIndep = await indep('SELECT estado FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1', [expiredDev.id]);
    assert.strictEqual(dIndep[0].estado, 'PENDIENTE_ENROLAMIENTO');
  });

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log('RESUMEN', JSON.stringify({ total: results.length, passed, failed: failed.length, failures: failed.map((f) => f.name) }));
  return failed.length === 0 ? 0 : 1;
}

main()
  .then(async (code) => { try { if (pool) await pool.end(); } catch (_) {} process.exit(code); })
  .catch(async (e) => {
    console.error('FATAL', e.code || '', e.message);
    try { if (pool) await pool.end(); } catch (_) {}
    process.exit(2);
  });

