'use strict';
/**
 * Fase 9.1: R1 (errores de INSERT de auditoria) y R2 (fallos de COMMIT).
 * SOLO aislamiento: MySQL desechable 127.0.0.1:33311 / idealandia_dev.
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
  host: '127.0.0.1', port: resolveDisposablePort('GW_FASE91_DB_PORT', process.env.GW_FASE91_DB_PORT),
  user: process.env.GW_F91_DB_USER || 'f91test',
  password: process.env.GW_F91_DB_PASSWORD || 'F91_Sintetica_2026',
  database: 'idealandia_dev', waitForConnections: true,
  connectionLimit: 6, timezone: 'Z'
};
const DEST = '+525512345678';
const ICCID_HASH = hashToken('890126000000000001F91SINTETICO');

let pool, svc;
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
async function countAudit(where, params) {
  const r = await one(`SELECT COUNT(*) c FROM sms_gateway_auditoria WHERE ${where}`, params);
  return Number(r.c);
}
async function makeDevice(label) {
  const created = await svc.crearDispositivo({ nombre: 'F91-' + label }, 991, '127.0.0.1');
  const enr = await svc.enrolarDispositivo({
    enrollmentToken: created.enrollment_token, modelo: 'Synthetic F91',
    sendSmsConcedido: true, readPhoneStateConcedido: true, sim: simOk()
  }, '127.0.0.1');
  await svc.validarSimDispositivo(created.id, {
    identity_mode: 'ICCID', motivo: 'Validacion sintetica Fase 9.1', sim: simOk()
  }, 991, '127.0.0.1');
  // F10.1/H-09: el permiso de envio ya no nace del payload de enrolamiento;
  // lo concede configuracion admin (adaptacion F10.4 de esta suite).
  await svc.configurarPermisoEnvioDispositivo(created.id, {
    sendSmsConcedido: true, motivo: 'Permiso sintetico Fase 9.1', adminUserId: 991, ipOrigen: '127.0.0.1'
  });
  const device = await svc.autenticarDispositivo({ deviceUuid: enr.device_uuid, bearerToken: enr.device_secret });
  return { id: created.id, uuid: enr.device_uuid, secret: enr.device_secret, device };
}
async function makeHistorial() {
  const [ins] = await pool.execute(
    `INSERT INTO notificaciones_historial
     (evento_codigo, canal, destinatario_destino, es_prueba, estado, proveedor, mensaje_resumen)
     VALUES ('F91_SINTETICO', 'sms', ?, 0, 'PENDIENTE', 'android_gateway', 'F91 sintetico')`, [DEST]);
  return ins.insertId;
}
async function makeEnProceso(label) {
  const d = await makeDevice(label);
  const hid = await makeHistorial();
  const uuid = crypto.randomUUID();
  await pool.execute(
    `INSERT INTO sms_gateway_cola
     (mensaje_uuid, idempotency_key, historial_id, destinatario_e164, cuerpo_sms, estado, prioridad, es_prueba, expires_at)
     VALUES (?, ?, ?, ?, 'F91 en proceso', 'PENDIENTE', 5, 0, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 30 MINUTE))`,
    [uuid, 'f91:' + label, hid, DEST]);
  const pull = await svc.pullMensajes(d.device, { limit: 1, sim: simOk() });
  assert.strictEqual(pull.mensajes.length, 1);
  const lease = pull.mensajes[0].lease_token;
  await svc.ackMensaje(d.device, uuid, { leaseToken: lease, sim: simOk() });
  return { d, hid, uuid, lease };
}
async function makeUncertain(label) {
  const ctx = await makeEnProceso(label);
  const a = await svc.prepararAutorizacionDespacho(ctx.d.device, ctx.uuid);
  await svc.comprometerDespacho(ctx.d.device, ctx.uuid, a.dispatch_auth_token);
  const r = await svc.reportarResultado(ctx.d.device, ctx.uuid, {
    leaseToken: ctx.lease, estadoResultado: 'ERROR', preSendFailure: false, errorCodigo: 'F91_UNCERTAIN_SINTETICO'
  });
  assert.strictEqual(r.estado, 'UNCERTAIN_DISPATCH');
  return ctx;
}
async function makeExpiredDevice(label) {
  const c = await svc.crearDispositivo({ nombre: 'F91-' + label }, 991, '127.0.0.1');
  await pool.execute('UPDATE sms_gateway_dispositivos SET enrollment_expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE id = ?', [c.id]);
  return c;
}
function makeShimPool({ failAudit = false, failCommit = false, failRollback = false } = {}) {
  const state = { releaseCalled: false };
  const wrappedPool = {
    execute: (...a) => pool.execute(...a),
    getConnection: async () => {
      const c = await pool.getConnection();
      const origExecute = c.execute.bind(c);
      return {
        execute: async (sql, ...a) => {
          if (failAudit && /INSERT INTO sms_gateway_auditoria/i.test(String(sql))) {
            const e = new Error('F91 audit insert simulado'); e.code = 'ER_SIM_AUDIT_INSERT'; throw e;
          }
          return origExecute(sql, ...a);
        },
        beginTransaction: () => c.beginTransaction(),
        commit: async () => {
          if (failCommit) { const e = new Error('F91 commit simulado'); e.code = 'ER_SIM_COMMIT'; throw e; }
          return c.commit();
        },
        rollback: async () => {
          if (failRollback) {
            // Se delega el rollback real antes de lanzar el error simulado: el doble
            // simula el fallo en la interfaz sin dejar la conexion del pool en transaccion.
            try { await c.rollback(); } catch (_) {}
            const e = new Error('F91 rollback simulado'); e.code = 'ER_SIM_ROLLBACK'; throw e;
          }
          return c.rollback();
        },
        release: async () => { state.releaseCalled = true; c.release(); }
      };
    }
  };
  return { wrappedPool, state };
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

  await check('S1 R1 insert exitoso: rechazo critico persiste evento (conexion independiente)', async () => {
    expiredDev = await makeExpiredDevice('S1-expirado');
    const err = await expectErr(() => svc.enrolarDispositivo(
      { enrollmentToken: expiredDev.enrollment_token, sim: simOk() }, '127.0.0.1'));
    assert.strictEqual(err.code, 'ENROLLMENT_TOKEN_EXPIRED');
    assert.strictEqual(err.statusCode, 401);
    const r = await indep("SELECT COUNT(*) c FROM sms_gateway_auditoria WHERE dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [expiredDev.id]);
    assert.strictEqual(Number(r[0].c), 1);
  });

  await check('S2 R1 insert fallido en operacion critica: aflora error SQL, 0 eventos, sin mutacion', async () => {
    const exp2 = await makeExpiredDevice('S2-expirado');
    const before = await devRow(exp2.id);
    const { wrappedPool, state } = makeShimPool({ failAudit: true });
    const svcFail = createSmsGatewayService({ pool: wrappedPool });
    const err = await expectErr(() => svcFail.enrolarDispositivo(
      { enrollmentToken: exp2.enrollment_token, sim: simOk() }, '127.0.0.1'));
    assert.strictEqual(err.code, 'ER_SIM_AUDIT_INSERT', 'debe aflorar el error SQL de auditoria, no el rechazo de negocio');
    assert.notStrictEqual(err.code, 'ENROLLMENT_TOKEN_EXPIRED');
    assert.strictEqual(state.releaseCalled, true, 'conexion liberada');
    assert.strictEqual(await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [exp2.id]), 0);
    const after = await devRow(exp2.id);
    assert.strictEqual(after.estado, 'PENDIENTE_ENROLAMIENTO');
    assert.strictEqual(after.enrollment_token_hash, before.enrollment_token_hash);
    assert.strictEqual(after.secret_hash, null);
  });

  await check('S3 R1 insert fallido en complementaria HEARTBEAT: la operacion continua sin evento', async () => {
    const d = await makeDevice('S3-hb');
    const hbBefore = Number(await countAudit("dispositivo_id = ? AND evento_tipo = 'HEARTBEAT'", [d.id]));
    const { wrappedPool, state } = makeShimPool({ failAudit: true });
    const svcFail = createSmsGatewayService({ pool: wrappedPool });
    const r = await svcFail.registrarHeartbeat(d.device, { sim: simOk() }, '127.0.0.1');
    assert.strictEqual(r.ok, true, 'heartbeat complementario no debe bloquearse por auditoria');
    assert.strictEqual(state.releaseCalled, true);
    const hbAfter = Number(await countAudit("dispositivo_id = ? AND evento_tipo = 'HEARTBEAT'", [d.id]));
    assert.strictEqual(hbAfter, hbBefore, 'sin evento nuevo (insert simulado), pero sin fallo de la operacion');
    const row = await devRow(d.id);
    assert.ok(row.ultimo_heartbeat_at, 'heartbeat aplicado pese al fallo de auditoria');
  });

  await check('S4 R1/R2 commit fallido en forma retorno: error SQL aflora y no se declara persistencia', async () => {
    const exp3 = await makeExpiredDevice('S4-expirado');
    const { wrappedPool, state } = makeShimPool({ failCommit: true });
    const svcFail = createSmsGatewayService({ pool: wrappedPool });
    const err = await expectErr(() => svcFail.enrolarDispositivo(
      { enrollmentToken: exp3.enrollment_token, sim: simOk() }, '127.0.0.1'));
    assert.strictEqual(err.code, 'ER_SIM_COMMIT');
    assert.notStrictEqual(err.code, 'ENROLLMENT_TOKEN_EXPIRED');
    assert.strictEqual(state.releaseCalled, true);
    assert.strictEqual(await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [exp3.id]), 0);
    const row = await devRow(exp3.id);
    assert.strictEqual(row.estado, 'PENDIENTE_ENROLAMIENTO');
    assert.strictEqual(row.secret_hash, null);
  });

  await check('S5 R2 propiedad (preparar duplicado): rechazo conserva 409 y persiste evento', async () => {
    const ctx = await makeEnProceso('S5-prep');
    await svc.prepararAutorizacionDespacho(ctx.d.device, ctx.uuid);
    const err = await expectErr(() => svc.prepararAutorizacionDespacho(ctx.d.device, ctx.uuid));
    assert.strictEqual(err.code, 'DISPATCH_AUTH_ALREADY_ISSUED');
    assert.strictEqual(err.statusCode, 409);
    const r = await indep("SELECT COUNT(*) c FROM sms_gateway_auditoria WHERE mensaje_uuid = ? AND evento_tipo = 'DESPACHO_AUTORIZACION_DUPLICADA_RECHAZADA'", [ctx.uuid]);
    assert.strictEqual(Number(r[0].c), 1);
  });

  await check('S6 R2 propiedad con COMMIT fallido: aflora error SQL, sin evento nuevo, ISSUED unico intacto', async () => {
    const ctx = await makeEnProceso('S6-prep');
    await svc.prepararAutorizacionDespacho(ctx.d.device, ctx.uuid);
    const { wrappedPool, state } = makeShimPool({ failCommit: true });
    const svcFail = createSmsGatewayService({ pool: wrappedPool });
    const err = await expectErr(() => svcFail.prepararAutorizacionDespacho(ctx.d.device, ctx.uuid));
    assert.strictEqual(err.code, 'ER_SIM_COMMIT', 'el fallo de commit no debe ocultarse tras el 409 de negocio');
    assert.notStrictEqual(err.code, 'DISPATCH_AUTH_ALREADY_ISSUED');
    assert.strictEqual(state.releaseCalled, true);
    assert.strictEqual(await countAudit("mensaje_uuid = ? AND evento_tipo = 'DESPACHO_AUTORIZACION_DUPLICADA_RECHAZADA'", [ctx.uuid]), 0);
    const issued = await one("SELECT COUNT(*) c FROM sms_gateway_dispatch_authorizations WHERE mensaje_uuid = ? AND estado = 'ISSUED'", [ctx.uuid]);
    assert.strictEqual(Number(issued.c), 1);
  });

  await check('S7 R2 propiedad (resultado sin autorizacion): 409 persiste evento y cola intacta', async () => {
    const ctx = await makeEnProceso('S7-noauth');
    const err = await expectErr(() => svc.reportarResultado(ctx.d.device, ctx.uuid, {
      leaseToken: ctx.lease, estadoResultado: 'ENVIADO', subIdUsado: 42
    }));
    assert.strictEqual(err.code, 'DISPATCH_AUTH_NOT_COMMITTED');
    assert.strictEqual(err.statusCode, 409);
    assert.strictEqual(await countAudit("mensaje_uuid = ? AND evento_tipo = 'DESPACHO_RESULTADO_SIN_AUTORIZACION'", [ctx.uuid]), 1);
    assert.strictEqual((await colaByUuid(ctx.uuid)).estado, 'EN_PROCESO');
  });

  await check('S8 R2 COMMIT y ROLLBACK fallidos: aflora COMMIT, conexion liberada y pool reutilizable', async () => {
    const ctx = await makeEnProceso('S8-noauth');
    const { wrappedPool, state } = makeShimPool({ failCommit: true, failRollback: true });
    const svcFail = createSmsGatewayService({ pool: wrappedPool });
    const err = await expectErr(() => svcFail.reportarResultado(ctx.d.device, ctx.uuid, {
      leaseToken: ctx.lease, estadoResultado: 'ENVIADO', subIdUsado: 42
    }));
    assert.strictEqual(err.code, 'ER_SIM_COMMIT');
    assert.notStrictEqual(err.code, 'DISPATCH_AUTH_NOT_COMMITTED');
    assert.strictEqual(state.releaseCalled, true, 'release en finally pese a commit+rollback fallidos');
    assert.strictEqual(await countAudit("mensaje_uuid = ? AND evento_tipo = 'DESPACHO_RESULTADO_SIN_AUTORIZACION'", [ctx.uuid]), 0);
    assert.strictEqual((await colaByUuid(ctx.uuid)).estado, 'EN_PROCESO');
    const err2 = await expectErr(() => svc.reportarResultado(ctx.d.device, ctx.uuid, {
      leaseToken: ctx.lease, estadoResultado: 'ENVIADO', subIdUsado: 42
    }));
    assert.strictEqual(err2.code, 'DISPATCH_AUTH_NOT_COMMITTED', 'el pool sigue usable tras el fallo simulado');
  });

  await check('S9 regresion F8.1: tardio sobre UNCERTAIN y TOKEN_NOT_FOUND persisten', async () => {
    const unc = await makeUncertain('S9-incierto');
    const err = await expectErr(() => svc.reportarResultado(unc.d.device, unc.uuid, {
      leaseToken: unc.lease, estadoResultado: 'ENVIADO', subIdUsado: 42
    }));
    assert.strictEqual(err.code, 'INVALID_RESULT_TRANSITION');
    assert.strictEqual(await countAudit("mensaje_uuid = ? AND evento_tipo = 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN'", [unc.uuid]), 1);
    assert.strictEqual((await colaByUuid(unc.uuid)).estado, 'UNCERTAIN_DISPATCH');
    const tkBefore = await countAudit("evento_tipo = 'ENROLAMIENTO_RECHAZADO' AND CAST(detalle AS CHAR) LIKE '%TOKEN_NOT_FOUND%'", []);
    const errTk = await expectErr(() => svc.enrolarDispositivo(
      { enrollmentToken: 'gwe_' + crypto.randomBytes(12).toString('base64url'), sim: simOk() }, '127.0.0.1'));
    assert.strictEqual(errTk.code, 'INVALID_ENROLLMENT_TOKEN');
    const tkAfter = await countAudit("evento_tipo = 'ENROLAMIENTO_RECHAZADO' AND CAST(detalle AS CHAR) LIKE '%TOKEN_NOT_FOUND%'", []);
    assert.strictEqual(tkAfter, tkBefore + 1);
  });

  await check('S10 conexiones liberadas: pool limite 2 completa rechazos repetidos', async () => {
    const pool2 = mysql.createPool({ ...DB_CFG, connectionLimit: 2 });
    try {
      const [[i2]] = await pool2.execute('SELECT @@port AS p, DATABASE() AS db');
      assert.strictEqual(Number(i2.p), DB_CFG.port);
      assert.strictEqual(i2.db, 'idealandia_dev');
      const svcSmall = createSmsGatewayService({ pool: pool2 });
      const before = await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [expiredDev.id]);
      for (let k = 0; k < 6; k++) {
        const e = await expectErr(() => svcSmall.enrolarDispositivo(
          { enrollmentToken: expiredDev.enrollment_token, sim: simOk() }, '127.0.0.1'));
        assert.strictEqual(e.code, 'ENROLLMENT_TOKEN_EXPIRED');
      }
      const after = await countAudit("dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [expiredDev.id]);
      assert.strictEqual(after, before + 6);
    } finally { await pool2.end(); }
  });

  const passed = results.filter((r) => r.ok).length;
  console.log('RESUMEN ' + JSON.stringify({ total: results.length, passed, failed: results.length - passed, failures: results.filter((r) => !r.ok) }));
  await pool.end();
  process.exit(passed === results.length ? 0 : 1);
}

main().catch(async (e) => {
  console.error('ERROR FATAL', e && e.code, e && e.message);
  try { if (pool) await pool.end(); } catch (_) {}
  process.exit(2);
});
