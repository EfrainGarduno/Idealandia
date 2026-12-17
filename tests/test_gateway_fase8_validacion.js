'use strict';
/**
 * Fase 8: validación integral Gateway SMS backend/harness.
 * SOLO entorno aislado: MySQL desechable 127.0.0.1:33308 / idealandia_dev
 * y Express loopback. Nunca producción, MySQL real, OCI ni dispositivo físico.
 */
process.env.NODE_ENV = 'development';
process.env.DB_NAME = 'idealandia_dev';
process.env.GATEWAY_TEST_HARNESS_ENABLED = '1';

const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const mysql = require('mysql2/promise');
const { createSmsGatewayService, hashToken } = require('../smsGatewayService');
const { registerSmsGatewayRoutes } = require('../smsGatewayRoutes');
const { createAndroidGatewaySmsAdapter } = require('../notificacionesProviders');

const ROOT = process.cwd();
const { resolveDisposablePort } = require('./isolationGuard');
const DB_CFG = {
  host: '127.0.0.1', port: resolveDisposablePort('GW_FASE8_DB_PORT', process.env.GW_FASE8_DB_PORT),
  user: process.env.GW_F8_DB_USER || 'f8test',
  password: process.env.GW_F8_DB_PASSWORD || 'f8-solo-pruebas-locales',
  database: 'idealandia_dev', waitForConnections: true,
  connectionLimit: 10, timezone: 'Z'
};
const DEST = '+525512345678';
const ICCID_HASH = hashToken('890126000000000001F8SINTETICO');
const OTRO_HASH = hashToken('890126999999999999F8OTRO');

let pool, svc, adapter, app, server, baseUrl;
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
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('PASS ' + name);
  } catch (e) {
    const msg = `${e.code || ''} ${e.message || String(e)}`.trim().slice(0, 300);
    results.push({ name, ok: false, error: msg });
    console.log('FAIL ' + name + ' :: ' + msg);
  }
}

async function expectCode(fn, codes) {
  const list = Array.isArray(codes) ? codes : [codes];
  try { await fn(); } catch (e) {
    if (list.includes(e.code)) return e;
    throw new Error(`codigo esperado ${list.join('|')} obtuvo ${e.code} (${e.message})`);
  }
  throw new Error(`esperaba error ${list.join('|')} pero la operacion tuvo exito`);
}

async function rows(sql, params = []) { const [r] = await pool.execute(sql, params); return r; }
async function one(sql, params = []) { const r = await rows(sql, params); return r && r[0]; }
async function resetQueue() {
  await pool.execute('DELETE FROM sms_gateway_dispatch_authorizations');
  await pool.execute('DELETE FROM sms_gateway_cola');
  await pool.execute('DELETE FROM notificaciones_historial');
}
async function resetAll() {
  await resetQueue();
  await pool.execute('DELETE FROM sms_gateway_auditoria');
  await pool.execute('DELETE FROM sms_gateway_dispositivos');
}
async function colaByUuid(uuid) { return one('SELECT * FROM sms_gateway_cola WHERE mensaje_uuid = ? LIMIT 1', [uuid]); }
async function histById(id) { return one('SELECT * FROM notificaciones_historial WHERE id = ? LIMIT 1', [id]); }
async function devRow(id) { return one('SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1', [id]); }
async function authsFor(uuid) { return rows('SELECT * FROM sms_gateway_dispatch_authorizations WHERE mensaje_uuid = ? ORDER BY id ASC', [uuid]); }
async function auditTypes(uuid) {
  const r = await rows('SELECT evento_tipo FROM sms_gateway_auditoria WHERE mensaje_uuid = ? ORDER BY id ASC', [uuid]);
  return r.map((x) => x.evento_tipo);
}

async function makeDevice(label, { eligible = true, mode = 'ICCID', sendSms = true } = {}) {
  const created = await svc.crearDispositivo({ nombre: 'F8-' + label }, 991, '127.0.0.1');
  knownSecrets.push(created.enrollment_token);
  const enr = await svc.enrolarDispositivo({
    enrollmentToken: created.enrollment_token, modelo: 'Synthetic F8',
    sendSmsConcedido: sendSms, readPhoneStateConcedido: true, sim: simOk()
  }, '127.0.0.1');
  knownSecrets.push(enr.device_secret);
  if (eligible) {
    await svc.validarSimDispositivo(created.id, {
      identity_mode: mode, motivo: 'Validacion sintetica Fase 8 aislada', sim: simOk()
    }, 991, '127.0.0.1');
  }
  // F10.1/H-09: el enrolamiento ya nunca concede send_sms_concedido desde el
  // payload del cliente; el permiso solo lo otorga configuracion admin.
  if (sendSms) {
    await svc.configurarPermisoEnvioDispositivo(created.id, {
      sendSmsConcedido: true, motivo: 'Permiso sintetico Fase 8 aislada', adminUserId: 991, ipOrigen: '127.0.0.1'
    });
  }
  const device = await svc.autenticarDispositivo({ deviceUuid: enr.device_uuid, bearerToken: enr.device_secret });
  return { id: created.id, uuid: enr.device_uuid, secret: enr.device_secret, created, enr, device };
}
async function authDev(d) {
  return svc.autenticarDispositivo({ deviceUuid: d.uuid, bearerToken: d.secret });
}
async function enc(over = {}) {
  return svc.encolarMensajeSms({ destino: DEST, cuerpo: 'Mensaje sintetico Fase 8', ...over });
}
async function makeHistorial(destino = DEST) {
  const [ins] = await pool.execute(
    `INSERT INTO notificaciones_historial
     (evento_codigo, canal, destinatario_destino, es_prueba, estado, proveedor, mensaje_resumen)
     VALUES ('F8_SINTETICO', 'sms', ?, 0, 'PENDIENTE', 'android_gateway', 'F8 sintetico')`, [destino]);
  return ins.insertId;
}
async function seedCola({ estado, historialId = null, asignadoId = null, intentos = 0, esPrueba = 0 }) {
  const uuid = crypto.randomUUID();
  const [ins] = await pool.execute(
    `INSERT INTO sms_gateway_cola
     (mensaje_uuid, idempotency_key, historial_id, dispositivo_asignado_id, destinatario_e164,
      cuerpo_sms, estado, prioridad, es_prueba, intentos, max_intentos, expires_at)
     VALUES (?, ?, ?, ?, ?, 'Semilla SQL F8', ?, 5, ?, ?, 3, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 30 MINUTE))`,
    [uuid, 'seed:' + uuid, historialId, asignadoId, DEST, estado, esPrueba, intentos]);
  return { id: ins.insertId, uuid };
}
async function drive(devObj, uuid, { authorize = true } = {}) {
  const dev = await authDev(devObj);
  const pull = await svc.pullMensajes(dev, { limit: 5, sim: simOk() });
  const m = (pull.mensajes || []).find((x) => x.mensaje_uuid === uuid);
  assert.ok(m, 'drive: pull no reclamo el mensaje objetivo');
  const ack = await svc.ackMensaje(dev, uuid, { leaseToken: m.lease_token, sim: simOk() });
  assert.strictEqual(ack.estado, 'EN_PROCESO');
  let authToken = null;
  if (authorize) {
    const a = await svc.prepararAutorizacionDespacho(dev, uuid);
    authToken = a.dispatch_auth_token;
    knownSecrets.push(authToken);
    await svc.comprometerDespacho(dev, uuid, authToken);
  }
  return { leaseToken: m.lease_token, authToken, pull, dev };
}
async function httpPost(path, { device = null, body = {}, headers = {} } = {}) {
  const h = { 'Content-Type': 'application/json', ...headers };
  if (device) {
    h['X-Gateway-Device-Id'] = device.uuid;
    h.Authorization = 'Bearer ' + device.secret;
  }
  const res = await fetch(baseUrl + path, { method: 'POST', headers: h, body: JSON.stringify(body) });
  let json = null;
  try { json = await res.json(); } catch (_) { json = null; }
  return { status: res.status, json };
}
async function main() {
  pool = mysql.createPool(DB_CFG);
  const [[ident]] = await pool.execute('SELECT @@port AS p, DATABASE() AS db, @@hostname AS hn');
  assert.strictEqual(Number(ident.p), DB_CFG.port, 'puerto no aislado');
  assert.strictEqual(ident.db, 'idealandia_dev', 'BD no aislada');
  console.log('IDENT', JSON.stringify(ident));

  svc = createSmsGatewayService({ pool });
  adapter = createAndroidGatewaySmsAdapter(svc);

  app = express();
  app.use(express.json());
  registerSmsGatewayRoutes(app, {
    smsGatewayService: svc,
    requireFunctionality: () => (req, res, next) => next(),
    requirePermission: () => (req, res, next) => next()
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
  console.log('BASE', baseUrl, 'listen=' + server.address().address);

  await resetAll();

  // ---- B: enrolamiento / auth / SIM / heartbeat ----
  await check('B1 enrol token invalido no persiste dispositivo', async () => {
    const before = Number((await one('SELECT COUNT(*) c FROM sms_gateway_dispositivos')).c);
    await expectCode(() => svc.enrolarDispositivo({ enrollmentToken: 'gwe_invalido', sim: simOk() }), 'INVALID_ENROLLMENT_TOKEN');
    await expectCode(() => svc.enrolarDispositivo({ enrollmentToken: 'token-sin-prefijo', sim: simOk() }), 'INVALID_ENROLLMENT_TOKEN');
    const after = Number((await one('SELECT COUNT(*) c FROM sms_gateway_dispositivos')).c);
    assert.strictEqual(after, before);
  });

  await check('B2 enrol token expirado conserva PENDIENTE (auditoria persistida tras F8.1)', async () => {
    const c = await svc.crearDispositivo({ nombre: 'F8-B2-expirado' }, 991, '127.0.0.1');
    await pool.execute('UPDATE sms_gateway_dispositivos SET enrollment_expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE id = ?', [c.id]);
    await expectCode(() => svc.enrolarDispositivo({ enrollmentToken: c.enrollment_token, sim: simOk() }), 'ENROLLMENT_TOKEN_EXPIRED');
    const row = await devRow(c.id);
    assert.strictEqual(row.estado, 'PENDIENTE_ENROLAMIENTO');
    assert.ok(row.enrollment_token_hash, 'hash de enrolamiento debe persistir tras expiracion');
    assert.ok((await auditTypes(null).catch(() => [])).length >= 0);
    const aud = await one("SELECT COUNT(*) c FROM sms_gateway_auditoria WHERE dispositivo_id = ? AND evento_tipo = 'ENROLAMIENTO_EXPIRADO'", [c.id]);
    // F8.1 (F8-OBS-1 corregido): la rama confirma la auditoria con __commitAndThrow antes
    // de lanzar ENROLLMENT_TOKEN_EXPIRED; el evento persiste y el dispositivo no muta.
    assert.strictEqual(Number(aud.c), 1, 'la auditoria de expiracion persiste tras el commit');
  });

  await check('B3 enrol separa ACTIVO de permiso/SIM y token es un solo uso', async () => {
    const d = await makeDevice('B3', { eligible: false, sendSms: false });
    const row = await devRow(d.id);
    assert.strictEqual(row.estado, 'ACTIVO');
    assert.strictEqual(Number(row.sim_validada), 0);
    assert.strictEqual(String(row.sim_identity_mode || ''), 'UNVERIFIED');
    assert.strictEqual(Number(row.send_sms_concedido), 0);
    assert.strictEqual(row.enrollment_token_hash, null);
    await expectCode(() => svc.enrolarDispositivo({ enrollmentToken: d.created.enrollment_token, sim: simOk() }), 'INVALID_ENROLLMENT_TOKEN');
    const dev = await authDev(d);
    // exigirPrecondicionesDispositivo verifica permiso SEND_SMS antes que identidad SIM.
    await expectCode(() => svc.pullMensajes(dev, { limit: 1, sim: simOk() }), 'SEND_SMS_NOT_GRANTED');
  });

  await check('B4 auth servicio: secreto malo, faltante y revocado', async () => {
    const d = await makeDevice('B4');
    await expectCode(() => svc.autenticarDispositivo({ deviceUuid: d.uuid, bearerToken: 'gw1_incorrecto_total' }), 'GATEWAY_INVALID_CREDENTIALS');
    await expectCode(() => svc.autenticarDispositivo({ deviceUuid: '', bearerToken: '' }), 'GATEWAY_AUTH_REQUIRED');
    const aud = await one("SELECT COUNT(*) c FROM sms_gateway_auditoria WHERE dispositivo_id = ? AND evento_tipo = 'AUTH_FALLIDA'", [d.id]);
    assert.ok(Number(aud.c) >= 1, 'debe existir auditoria AUTH_FALLIDA');
    await svc.revocarDispositivo(d.id, 991, 'F8 revocacion sintetica B4', '127.0.0.1');
    const row = await devRow(d.id);
    assert.strictEqual(row.estado, 'REVOCADO');
    // F10.3/B: revocar conserva secret_hash/prefix para que solo quien posee
    // el secreto reciba 403 GATEWAY_REVOKED (401 uniforme en caso contrario).
    assert.strictEqual(row.secret_hash, hashToken(d.secret));
    await expectCode(() => authDev(d), 'GATEWAY_REVOKED');
  });

  await check('B5 heartbeat extiende dispatch pero no concede SIM ni permiso', async () => {
    const d = await makeDevice('B5', { eligible: false, sendSms: false });
    const hb = await svc.registrarHeartbeat(d.device, { sim: simOk(), sendSmsConcedido: true, readPhoneStateConcedido: true }, '127.0.0.1');
    assert.strictEqual(Number(hb.sim_validada), 0);
    assert.ok(hb.dispatch_authorized_until, 'heartbeat fija dispatch_authorized_until');
    const row = await devRow(d.id);
    assert.strictEqual(Number(row.sim_validada), 0);
    assert.strictEqual(Number(row.send_sms_concedido), 0, 'heartbeat no persiste send_sms_concedido');
    const vigente = await one('SELECT (dispatch_authorized_until IS NOT NULL AND dispatch_authorized_until > UTC_TIMESTAMP()) v FROM sms_gateway_dispositivos WHERE id = ?', [d.id]);
    assert.strictEqual(Number(vigente.v), 1);
    await expectCode(async () => svc.pullMensajes(await authDev(d), { limit: 1, sim: simOk() }), 'SEND_SMS_NOT_GRANTED');
  });

  await check('B6 pull ICCID mismatch invalida SIM y no reclama', async () => {
    await resetQueue();
    const d = await makeDevice('B6');
    const m = await enc({});
    await expectCode(() => svc.pullMensajes(d.device, { limit: 1, sim: simOk({ iccidHash: OTRO_HASH }) }), 'SIM_ICCID_MISMATCH');
    const row = await devRow(d.id);
    assert.strictEqual(Number(row.sim_validada), 0);
    assert.strictEqual(Number(row.requires_revalidation), 1);
    assert.strictEqual(row.last_sim_invalidation_code, 'SIM_ICCID_MISMATCH');
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'PENDIENTE');
    assert.strictEqual(q.dispositivo_asignado_id, null);
  });

  await check('B7 pull CARD_ID mismatch invalida SIM', async () => {
    await resetQueue();
    const d = await makeDevice('B7', { mode: 'CARD_ID' });
    assert.strictEqual((await devRow(d.id)).sim_identity_mode, 'CARD_ID');
    await enc({});
    await expectCode(() => svc.pullMensajes(d.device, { limit: 1, sim: simOk({ cardId: 999 }) }), 'SIM_CARD_ID_MISMATCH');
    const row = await devRow(d.id);
    assert.strictEqual(Number(row.sim_validada), 0);
    assert.strictEqual(row.last_sim_invalidation_code, 'SIM_CARD_ID_MISMATCH');
  });

  await check('B8 ACK con epoch SIM obsoleto rechazado sin mutar cola', async () => {
    await resetQueue();
    const d = await makeDevice('B8');
    const m = await enc({});
    const pull = await svc.pullMensajes(d.device, { limit: 1, sim: simOk() });
    assert.strictEqual(pull.mensajes.length, 1);
    await pool.execute('UPDATE sms_gateway_dispositivos SET sim_identity_epoch = sim_identity_epoch + 100 WHERE id = ?', [d.id]);
    await expectCode(() => svc.ackMensaje(d.device, m.mensaje_uuid, { leaseToken: pull.mensajes[0].lease_token, sim: simOk() }), 'SIM_EPOCH_MISMATCH');
    assert.strictEqual((await colaByUuid(m.mensaje_uuid)).estado, 'RECIBIDO');
  });

  await check('B9 validar SIM admin: ICCID no disponible rechazado, valido incrementa epoch', async () => {
    const d = await makeDevice('B9', { eligible: false, sendSms: false });
    await expectCode(() => svc.validarSimDispositivo(d.id, { identity_mode: 'ICCID', motivo: 'Validacion sintetica Fase 8', sim: simOk({ iccidHash: null, iccidAccesible: false }) }, 991), 'ICCID_UNAVAILABLE');
    let row = await devRow(d.id);
    assert.strictEqual(Number(row.sim_validada), 0);
    assert.strictEqual(Number(row.sim_identity_epoch), 0);
    await svc.validarSimDispositivo(d.id, { identity_mode: 'ICCID', motivo: 'Validacion sintetica Fase 8', sim: simOk() }, 991);
    row = await devRow(d.id);
    assert.strictEqual(Number(row.sim_validada), 1);
    assert.strictEqual(Number(row.sim_identity_epoch), 1);
    assert.strictEqual(row.sim_identity_mode, 'ICCID');
  });

  await check('B10 configurar permiso envio concede y revoca con motivo', async () => {
    const d = await makeDevice('B10', { sendSms: false });
    let row = await devRow(d.id);
    assert.strictEqual(Number(row.send_sms_concedido), 0);
    const gen0 = Number(row.auth_generation || 1);
    await svc.configurarPermisoEnvioDispositivo(d.id, { sendSmsConcedido: true, motivo: 'Concesion sintetica F8', adminUserId: 991 });
    row = await devRow(d.id);
    assert.strictEqual(Number(row.send_sms_concedido), 1);
    const r = await svc.configurarPermisoEnvioDispositivo(d.id, { sendSmsConcedido: false, motivo: 'Revocacion sintetica F8', adminUserId: 991 });
    assert.strictEqual(Number(r.send_sms_concedido), 0);
    row = await devRow(d.id);
    assert.ok(Number(row.auth_generation) > gen0, 'revocar permiso incrementa auth_generation');
    await expectCode(() => svc.configurarPermisoEnvioDispositivo(d.id, { sendSmsConcedido: true, motivo: '', adminUserId: 991 }), 'MOTIVO_REQUIRED');
  });
  // ---- C/D: encolado, adaptador y maquina de estados ----
  await check('C1 adaptador encola PENDIENTE sin marcar ENVIADO y vincula historial', async () => {
    await resetQueue();
    const hid = await makeHistorial();
    const r = await adapter({ to: DEST, body: 'Cuerpo sintetico C1', metadata: { historialId: hid, idempotencyKey: 'f8-c1' } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.pending, true);
    assert.strictEqual(r.omitted, false);
    assert.ok(r.queueId && r.messageId);
    const q = await colaByUuid(r.messageId);
    assert.strictEqual(q.estado, 'PENDIENTE');
    assert.strictEqual(Number(q.historial_id), Number(hid));
    assert.strictEqual((await histById(hid)).estado, 'PENDIENTE');
    assert.ok((await auditTypes(r.messageId)).includes('COLA_ENCOLADO'));
  });

  await check('C2 idempotencia explicita: misma clave mismo mensaje', async () => {
    await resetQueue();
    const a = await adapter({ to: DEST, body: 'C2 cuerpo', metadata: { idempotencyKey: 'f8-c2-dup' } });
    const b = await adapter({ to: DEST, body: 'C2 cuerpo', metadata: { idempotencyKey: 'f8-c2-dup' } });
    assert.strictEqual(a.queueId, b.queueId);
    assert.strictEqual(a.messageId, b.messageId);
    assert.strictEqual(b.deduplicated, true);
    const c = await one('SELECT COUNT(*) c FROM sms_gateway_cola WHERE idempotency_key = ?', ['f8-c2-dup']);
    assert.strictEqual(Number(c.c), 1);
  });

  await check('C3 idempotencia por historial hist:<id>', async () => {
    await resetQueue();
    const hid = await makeHistorial();
    const a = await enc({ historialId: hid, cuerpo: 'C3' });
    const b = await enc({ historialId: hid, cuerpo: 'C3' });
    assert.strictEqual(a.id, b.id);
    assert.strictEqual(b.deduplicated, true);
    const q = await colaByUuid(a.mensaje_uuid);
    assert.strictEqual(q.idempotency_key, 'hist:' + hid);
  });

  await check('C4 destino/cuerpo invalidos no persisten en cola', async () => {
    await resetQueue();
    let threw = 0;
    try { await enc({ destino: '123', cuerpo: 'x' }); } catch (e) { threw++; assert.ok(e.code || e.message, 'debe fallar por destino invalido'); }
    try { await enc({ cuerpo: '   ' }); } catch (e) { threw++; assert.strictEqual(e.code, 'SMS_BODY_REQUIRED'); }
    assert.strictEqual(threw, 2);
    const c = await one('SELECT COUNT(*) c FROM sms_gateway_cola');
    assert.strictEqual(Number(c.c), 0);
  });

  await check('C5 adaptador prioridad prueba=2 normal=5 y es_prueba persistido', async () => {
    await resetQueue();
    const p = await adapter({ to: DEST, body: 'prueba', metadata: { idempotencyKey: 'f8-c5-p', esPrueba: true } });
    const n = await adapter({ to: DEST, body: 'normal', metadata: { idempotencyKey: 'f8-c5-n' } });
    const qp = await colaByUuid(p.messageId);
    const qn = await colaByUuid(n.messageId);
    assert.strictEqual(Number(qp.prioridad), 2);
    assert.strictEqual(Number(qp.es_prueba), 1);
    assert.strictEqual(Number(qn.prioridad), 5);
    assert.strictEqual(Number(qn.es_prueba), 0);
    assert.strictEqual(qn.estado, 'PENDIENTE');
  });

  await check('D1 pull reclama con lease, asigna dispositivo y sincroniza historial', async () => {
    await resetQueue();
    const d = await makeDevice('D1');
    const hid = await makeHistorial();
    const m = await enc({ historialId: hid });
    const pull = await svc.pullMensajes(d.device, { limit: 5, sim: simOk() });
    assert.strictEqual(pull.mensajes.length, 1);
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'RECIBIDO');
    assert.strictEqual(Number(q.dispositivo_asignado_id), d.id);
    assert.strictEqual(q.lease_token, pull.mensajes[0].lease_token);
    assert.strictEqual(Number(q.claimed_sim_epoch), Number((await devRow(d.id)).sim_identity_epoch));
    const h = await histById(hid);
    assert.strictEqual(h.estado, 'RECIBIDO');
    assert.strictEqual(Number(h.gateway_dispositivo_id), d.id);
  });

  await check('D2 pull respeta orden prioridad ASC luego id ASC', async () => {
    await resetQueue();
    const d = await makeDevice('D2');
    const m9 = await enc({ cuerpo: 'p9', prioridad: 9 });
    const m1 = await enc({ cuerpo: 'p1', prioridad: 1 });
    const m5 = await enc({ cuerpo: 'p5', prioridad: 5 });
    const pull = await svc.pullMensajes(d.device, { limit: 5, sim: simOk() });
    assert.deepStrictEqual(pull.mensajes.map((x) => x.mensaje_uuid), [m1.mensaje_uuid, m5.mensaje_uuid, m9.mensaje_uuid]);
  });

  await check('D3 ACK pasa a EN_PROCESO y extiende lease ~120s; segundo ACK rechazado', async () => {
    await resetQueue();
    const d = await makeDevice('D3');
    const hid = await makeHistorial();
    const m = await enc({ historialId: hid });
    const pull = await svc.pullMensajes(d.device, { limit: 1, sim: simOk() });
    const ack = await svc.ackMensaje(d.device, m.mensaje_uuid, { leaseToken: pull.mensajes[0].lease_token, sim: simOk() });
    assert.strictEqual(ack.estado, 'EN_PROCESO');
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'EN_PROCESO');
    assert.ok(q.en_proceso_at);
    const diff = await one('SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), lease_expires_at) s FROM sms_gateway_cola WHERE mensaje_uuid = ?', [m.mensaje_uuid]);
    assert.ok(Number(diff.s) >= 100 && Number(diff.s) <= 125, 'lease EN_PROCESO ~120s, obtuve ' + diff.s);
    assert.strictEqual((await histById(hid)).estado, 'EN_PROCESO');
    await expectCode(() => svc.ackMensaje(d.device, m.mensaje_uuid, { leaseToken: pull.mensajes[0].lease_token, sim: simOk() }), 'INVALID_ACK_STATE');
  });

  await check('D4 ACK ajeno y lease erroneo no mutan estado', async () => {
    await resetQueue();
    const a = await makeDevice('D4A');
    const b = await makeDevice('D4B');
    const m = await enc({});
    const pull = await svc.pullMensajes(a.device, { limit: 1, sim: simOk() });
    await expectCode(() => svc.ackMensaje(b.device, m.mensaje_uuid, { leaseToken: pull.mensajes[0].lease_token, sim: simOk() }), 'SMS_NOT_ASSIGNED_TO_DEVICE');
    await expectCode(() => svc.ackMensaje(a.device, m.mensaje_uuid, { leaseToken: crypto.randomUUID(), sim: simOk() }), 'LEASE_TOKEN_MISMATCH');
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'RECIBIDO');
    assert.strictEqual(q.lease_token, pull.mensajes[0].lease_token);
  });

  await check('D5 ACK con lease vencido rechazado y permanece RECIBIDO', async () => {
    await resetQueue();
    const d = await makeDevice('D5');
    const m = await enc({});
    const pull = await svc.pullMensajes(d.device, { limit: 1, sim: simOk() });
    await pool.execute('UPDATE sms_gateway_cola SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE mensaje_uuid = ?', [m.mensaje_uuid]);
    await expectCode(() => svc.ackMensaje(d.device, m.mensaje_uuid, { leaseToken: pull.mensajes[0].lease_token, sim: simOk() }), 'LEASE_EXPIRED');
    assert.strictEqual((await colaByUuid(m.mensaje_uuid)).estado, 'RECIBIDO');
  });

  await check('D6 ENVIADO con autorizacion COMMITTED, historial y repeticion idempotente', async () => {
    await resetQueue();
    const d = await makeDevice('D6');
    const hid = await makeHistorial();
    const m = await enc({ historialId: hid });
    const { leaseToken } = await drive(d, m.mensaje_uuid);
    const r = await svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken, estadoResultado: 'ENVIADO', subIdUsado: 42, carrierResultCode: 0 });
    assert.strictEqual(r.ok, true);
    let q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'ENVIADO');
    assert.ok(q.enviado_at);
    assert.strictEqual(q.lease_token, null);
    assert.strictEqual(Number(q.sub_id_usado), 42);
    let h = await histById(hid);
    assert.strictEqual(h.estado, 'ENVIADO');
    assert.strictEqual(h.provider_message_id, m.mensaje_uuid);
    const r2 = await svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken, estadoResultado: 'ENVIADO', subIdUsado: 42, carrierResultCode: 0 });
    assert.strictEqual(r2.idempotent, true);
    q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'ENVIADO');
    assert.ok((await auditTypes(m.mensaje_uuid)).includes('COLA_ENVIADO'));
  });

  await check('D7 ENTREGADO exige ENVIADO previo y luego completa', async () => {
    await resetQueue();
    const d = await makeDevice('D7');
    const hid = await makeHistorial();
    const m = await enc({ historialId: hid });
    const { leaseToken } = await drive(d, m.mensaje_uuid);
    await expectCode(() => svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken, estadoResultado: 'ENTREGADO' }), 'INVALID_RESULT_TRANSITION');
    assert.strictEqual((await colaByUuid(m.mensaje_uuid)).estado, 'EN_PROCESO');
    await svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken, estadoResultado: 'ENVIADO', subIdUsado: 42 });
    const r = await svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken, estadoResultado: 'ENTREGADO', carrierResultCode: 0 });
    assert.strictEqual(r.estado, 'ENTREGADO');
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'ENTREGADO');
    assert.ok(q.entregado_at);
    assert.strictEqual((await histById(hid)).estado, 'ENTREGADO');
  });

  await check('D8 ERROR pre-send cierra en ERROR no reintentable por mismo UUID', async () => {
    await resetQueue();
    const d = await makeDevice('D8');
    const hid = await makeHistorial();
    const m = await enc({ historialId: hid });
    const { leaseToken } = await drive(d, m.mensaje_uuid);
    const r = await svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken, estadoResultado: 'ERROR', preSendFailure: true, errorCodigo: 'RADIO_OFF_F8', errorDetalle: 'fallo previo sintetico' });
    assert.strictEqual(r.estado, 'ERROR');
    assert.strictEqual(r.retryable, false);
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'ERROR');
    assert.strictEqual(Number(q.intentos), 1);
    assert.strictEqual(q.error_codigo, 'RADIO_OFF_F8');
    assert.strictEqual((await histById(hid)).estado, 'ERROR');
    await expectCode(() => svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken, estadoResultado: 'ENVIADO' }), 'INVALID_RESULT_TRANSITION');
  });

  await check('D9 ERROR post-ACK sin pre-send va a UNCERTAIN_DISPATCH y tardio no sobrescribe (auditoria persistida tras F8.1)', async () => {
    await resetQueue();
    const d = await makeDevice('D9');
    const hid = await makeHistorial();
    const m = await enc({ historialId: hid });
    const { leaseToken } = await drive(d, m.mensaje_uuid);
    const r = await svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken, estadoResultado: 'ERROR', preSendFailure: false, errorCodigo: 'TIMEOUT_F8' });
    assert.strictEqual(r.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(r.retryable, false);
    let q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(q.next_retry_at, null);
    const h = await histById(hid);
    assert.strictEqual(h.estado, 'ERROR');
    assert.strictEqual(h.error_codigo, 'UNCERTAIN_DISPATCH');
    await expectCode(() => svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken, estadoResultado: 'ENVIADO' }), 'INVALID_RESULT_TRANSITION');
    q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'UNCERTAIN_DISPATCH');
    // F8.1 (F8-OBS-2 corregido): la rama confirma COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN con
    // __commitAndThrow antes de lanzar INVALID_RESULT_TRANSITION; el evento persiste.
    const tardios = await rows("SELECT id FROM sms_gateway_auditoria WHERE mensaje_uuid = ? AND evento_tipo = 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN'", [m.mensaje_uuid]);
    assert.strictEqual(tardios.length, 1, 'la auditoria tardia persiste tras el commit');
  });

  await check('D10 ENVIADO sin autorizacion COMMITTED rechazado sin mutar', async () => {
    await resetQueue();
    const d = await makeDevice('D10');
    const m = await enc({});
    const { leaseToken } = await drive(d, m.mensaje_uuid, { authorize: false });
    await expectCode(() => svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken, estadoResultado: 'ENVIADO' }), 'DISPATCH_AUTH_NOT_COMMITTED');
    assert.strictEqual((await colaByUuid(m.mensaje_uuid)).estado, 'EN_PROCESO');
    assert.ok((await auditTypes(m.mensaje_uuid)).includes('DESPACHO_RESULTADO_SIN_AUTORIZACION'));
  });

  await check('D11 resultado con lease erroneo rechazado sin mutar', async () => {
    await resetQueue();
    const d = await makeDevice('D11');
    const m = await enc({});
    await drive(d, m.mensaje_uuid);
    await expectCode(() => svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken: crypto.randomUUID(), estadoResultado: 'ENVIADO' }), 'LEASE_TOKEN_MISMATCH');
    assert.strictEqual((await colaByUuid(m.mensaje_uuid)).estado, 'EN_PROCESO');
  });

  await check('D12 reencolar manual crea UUID nuevo desde ERROR y prohibe UNCERTAIN', async () => {
    await resetQueue();
    const hid = await makeHistorial();
    const errSeed = await seedCola({ estado: 'ERROR', historialId: hid, intentos: 1 });
    const out = await svc.reencolarManual(errSeed.id, 991, '127.0.0.1', 'Reencolado sintetico Fase 8');
    assert.notStrictEqual(out.mensaje_uuid, errSeed.uuid);
    const q = await colaByUuid(out.mensaje_uuid);
    assert.strictEqual(q.estado, 'PENDIENTE');
    assert.strictEqual(q.historial_id, null);
    assert.strictEqual(Number(q.intentos), 1);
    const unc = await seedCola({ estado: 'UNCERTAIN_DISPATCH' });
    await expectCode(() => svc.reencolarManual(unc.id, 991, '127.0.0.1', 'Intento sintetico prohibido'), 'REQUEUE_UNCERTAIN_FORBIDDEN');
    assert.strictEqual((await colaByUuid(unc.uuid)).estado, 'UNCERTAIN_DISPATCH');
  });

  await check('D13 cancelar PENDIENTE -> CANCELADO y EN_PROCESO -> UNCERTAIN_DISPATCH', async () => {
    await resetQueue();
    const d = await makeDevice('D13');
    const hid = await makeHistorial();
    const p = await seedCola({ estado: 'PENDIENTE', historialId: hid });
    await svc.cancelarCola(p.id, 991, '127.0.0.1');
    assert.strictEqual((await colaByUuid(p.uuid)).estado, 'CANCELADO');
    const h = await histById(hid);
    assert.strictEqual(h.estado, 'ERROR');
    assert.strictEqual(h.error_codigo, 'SMS_CANCELLED');
    const hid2 = await makeHistorial();
    const ep = await seedCola({ estado: 'EN_PROCESO', historialId: hid2, asignadoId: d.id });
    const out = await svc.cancelarCola(ep.id, 991, '127.0.0.1');
    assert.strictEqual(out.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual((await colaByUuid(ep.uuid)).estado, 'UNCERTAIN_DISPATCH');
  });
  // ---- E/F: autorizacion en dos fases, revocacion, leases y reconciliacion ----
  await check('E1 authorize/commit felices, duplicados rechazados, persistencia', async () => {
    await resetQueue();
    const d = await makeDevice('E1');
    const m = await enc({});
    const pull = await svc.pullMensajes(d.device, { limit: 1, sim: simOk() });
    await svc.ackMensaje(d.device, m.mensaje_uuid, { leaseToken: pull.mensajes[0].lease_token, sim: simOk() });
    const devNow = await authDev(d);
    const a = await svc.prepararAutorizacionDespacho(devNow, m.mensaje_uuid);
    knownSecrets.push(a.dispatch_auth_token);
    assert.ok(a.dispatch_auth_token.startsWith('gwa_'));
    let auths = await authsFor(m.mensaje_uuid);
    assert.strictEqual(auths.length, 1);
    assert.strictEqual(auths[0].estado, 'ISSUED');
    assert.strictEqual(Number(auths[0].auth_generation), Number(devNow.auth_generation || 1));
    await svc.comprometerDespacho(devNow, m.mensaje_uuid, a.dispatch_auth_token);
    auths = await authsFor(m.mensaje_uuid);
    assert.strictEqual(auths[0].estado, 'COMMITTED');
    assert.ok(auths[0].committed_at);
    await expectCode(() => svc.prepararAutorizacionDespacho(devNow, m.mensaje_uuid), 'DISPATCH_AUTH_ALREADY_COMMITTED');
    await expectCode(() => svc.comprometerDespacho(devNow, m.mensaje_uuid, a.dispatch_auth_token), 'DISPATCH_AUTH_ALREADY_USED');
    auths = await authsFor(m.mensaje_uuid);
    assert.strictEqual(auths.length, 1);
    assert.strictEqual(auths[0].estado, 'COMMITTED');
  });

  await check('E2 segunda autorizacion ISSUED vigente rechazada', async () => {
    await resetQueue();
    const d = await makeDevice('E2');
    const m = await enc({});
    await drive(d, m.mensaje_uuid, { authorize: false });
    const a1 = await svc.prepararAutorizacionDespacho(d.device, m.mensaje_uuid);
    knownSecrets.push(a1.dispatch_auth_token);
    await expectCode(() => svc.prepararAutorizacionDespacho(d.device, m.mensaje_uuid), 'DISPATCH_AUTH_ALREADY_ISSUED');
    const auths = await authsFor(m.mensaje_uuid);
    assert.strictEqual(auths.filter((x) => x.estado === 'ISSUED').length, 1);
  });

  await check('E3 commit con autorizacion expirada la cierra EXPIRED y permite nueva', async () => {
    await resetQueue();
    const d = await makeDevice('E3');
    const m = await enc({});
    await drive(d, m.mensaje_uuid, { authorize: false });
    const a1 = await svc.prepararAutorizacionDespacho(d.device, m.mensaje_uuid);
    knownSecrets.push(a1.dispatch_auth_token);
    await pool.execute('UPDATE sms_gateway_dispatch_authorizations SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE mensaje_uuid = ?', [m.mensaje_uuid]);
    await expectCode(() => svc.comprometerDespacho(d.device, m.mensaje_uuid, a1.dispatch_auth_token), 'DISPATCH_AUTH_EXPIRED');
    let auths = await authsFor(m.mensaje_uuid);
    assert.strictEqual(auths[0].estado, 'EXPIRED');
    const a2 = await svc.prepararAutorizacionDespacho(d.device, m.mensaje_uuid);
    knownSecrets.push(a2.dispatch_auth_token);
    assert.notStrictEqual(a2.dispatch_auth_token, a1.dispatch_auth_token);
    auths = await authsFor(m.mensaje_uuid);
    assert.strictEqual(auths.filter((x) => x.estado === 'ISSUED').length, 1);
  });

  await check('E4 revocar permiso revoca ISSUED y bloquea authorize/commit', async () => {
    await resetQueue();
    const d = await makeDevice('E4');
    const m = await enc({});
    await drive(d, m.mensaje_uuid, { authorize: false });
    const a = await svc.prepararAutorizacionDespacho(d.device, m.mensaje_uuid);
    knownSecrets.push(a.dispatch_auth_token);
    await svc.configurarPermisoEnvioDispositivo(d.id, { sendSmsConcedido: false, motivo: 'Revocacion sintetica F8 E4', adminUserId: 991 });
    let auths = await authsFor(m.mensaje_uuid);
    assert.strictEqual(auths[0].estado, 'REVOKED');
    await expectCode(() => svc.comprometerDespacho(d.device, m.mensaje_uuid, a.dispatch_auth_token), 'DISPATCH_PERMISSION_REVOKED');
    await expectCode(() => svc.prepararAutorizacionDespacho(d.device, m.mensaje_uuid), 'DISPATCH_NOT_AUTHORIZED');
    auths = await authsFor(m.mensaje_uuid);
    assert.strictEqual(auths.filter((x) => x.estado === 'ISSUED').length, 0);
  });

  await check('E5 commit con epoch stale revoca autorizacion ISSUED', async () => {
    await resetQueue();
    const d = await makeDevice('E5');
    const m = await enc({});
    await drive(d, m.mensaje_uuid, { authorize: false });
    const a = await svc.prepararAutorizacionDespacho(d.device, m.mensaje_uuid);
    knownSecrets.push(a.dispatch_auth_token);
    await pool.execute('UPDATE sms_gateway_dispositivos SET sim_identity_epoch = sim_identity_epoch + 5 WHERE id = ?', [d.id]);
    await expectCode(() => svc.comprometerDespacho(d.device, m.mensaje_uuid, a.dispatch_auth_token), 'DISPATCH_AUTH_STALE');
    const auths = await authsFor(m.mensaje_uuid);
    assert.strictEqual(auths[0].estado, 'REVOKED');
  });

  await check('E6 revocar dispositivo en EN_PROCESO -> UNCERTAIN_DISPATCH sin reintento', async () => {
    await resetQueue();
    const d = await makeDevice('E6');
    const hid = await makeHistorial();
    const m = await enc({ historialId: hid });
    await drive(d, m.mensaje_uuid);
    await svc.revocarDispositivo(d.id, 991, 'Revocacion sintetica F8 E6', '127.0.0.1');
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(q.error_codigo, 'UNCERTAIN_DISPATCH_DEVICE_REVOKED');
    const h = await histById(hid);
    assert.strictEqual(h.estado, 'ERROR');
    assert.strictEqual(h.error_codigo, 'UNCERTAIN_DISPATCH');
    assert.strictEqual((await devRow(d.id)).estado, 'REVOCADO');
    await expectCode(() => authDev(d), 'GATEWAY_REVOKED');
  });

  await check('F1 reconciliacion RECIBIDO lease vencido reencola a PENDIENTE con backoff', async () => {
    await resetQueue();
    const d = await makeDevice('F1');
    const m = await enc({});
    await svc.pullMensajes(d.device, { limit: 1, sim: simOk() });
    await pool.execute('UPDATE sms_gateway_cola SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE mensaje_uuid = ?', [m.mensaje_uuid]);
    const pull2 = await svc.pullMensajes(d.device, { limit: 5, sim: simOk() });
    assert.strictEqual(pull2.mensajes.length, 0, 'backoff: no reclama de inmediato');
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'PENDIENTE');
    assert.strictEqual(Number(q.intentos), 1);
    assert.strictEqual(q.lease_token, null);
    assert.strictEqual(q.dispositivo_asignado_id, null);
    assert.ok(q.next_retry_at);
    const fut = await one('SELECT (next_retry_at > UTC_TIMESTAMP()) f FROM sms_gateway_cola WHERE mensaje_uuid = ?', [m.mensaje_uuid]);
    assert.strictEqual(Number(fut.f), 1);
  });

  await check('F2 reconciliacion EN_PROCESO lease vencido -> UNCERTAIN_DISPATCH auditado', async () => {
    await resetQueue();
    const d = await makeDevice('F2');
    const m = await enc({});
    await drive(d, m.mensaje_uuid);
    await pool.execute('UPDATE sms_gateway_cola SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE mensaje_uuid = ?', [m.mensaje_uuid]);
    await svc.pullMensajes(d.device, { limit: 1, sim: simOk() });
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'UNCERTAIN_DISPATCH');
    assert.strictEqual(q.error_codigo, 'UNCERTAIN_DISPATCH_LEASE_EXPIRED');
    assert.strictEqual(q.lease_token, null);
    assert.ok((await auditTypes(m.mensaje_uuid)).includes('COLA_UNCERTAIN_DISPATCH'));
  });

  await check('F3 reconciliacion PENDIENTE expirado -> EXPIRADO', async () => {
    await resetQueue();
    const d = await makeDevice('F3');
    const m = await enc({});
    await pool.execute('UPDATE sms_gateway_cola SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE mensaje_uuid = ?', [m.mensaje_uuid]);
    await svc.pullMensajes(d.device, { limit: 1, sim: simOk() });
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'EXPIRADO');
    assert.strictEqual(q.error_codigo, 'SMS_QUEUE_EXPIRED');
  });

  await check('F4 concurrencia real HTTP: un solo pull reclama el mensaje', async () => {
    await resetQueue();
    const a = await makeDevice('F4A');
    const b = await makeDevice('F4B');
    const m = await enc({ cuerpo: 'concurrencia F4' });
    const [ra, rb] = await Promise.all([
      httpPost('/api/gateway/sms/pull', { device: a, body: { limit: 5, sim: simOk() } }),
      httpPost('/api/gateway/sms/pull', { device: b, body: { limit: 5, sim: simOk() } })
    ]);
    assert.strictEqual(ra.status, 200);
    assert.strictEqual(rb.status, 200);
    const total = [...(ra.json.mensajes || []), ...(rb.json.mensajes || [])]
      .filter((x) => x.mensaje_uuid === m.mensaje_uuid).length;
    assert.strictEqual(total, 1, 'exactamente un reclamo');
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'RECIBIDO');
    const winner = (ra.json.mensajes || []).some((x) => x.mensaje_uuid === m.mensaje_uuid) ? a : b;
    assert.strictEqual(Number(q.dispositivo_asignado_id), winner.id);
  });

  await check('F5 concurrencia real commit mismo token: exactamente uno COMMITTED', async () => {
    await resetQueue();
    const d = await makeDevice('F5');
    const m = await enc({});
    await drive(d, m.mensaje_uuid, { authorize: false });
    const a = await svc.prepararAutorizacionDespacho(d.device, m.mensaje_uuid);
    knownSecrets.push(a.dispatch_auth_token);
    const settled = await Promise.allSettled([
      svc.comprometerDespacho(d.device, m.mensaje_uuid, a.dispatch_auth_token),
      svc.comprometerDespacho(d.device, m.mensaje_uuid, a.dispatch_auth_token)
    ]);
    const okc = settled.filter((s) => s.status === 'fulfilled').length;
    assert.strictEqual(okc, 1, JSON.stringify(settled.map((s) => s.status === 'fulfilled' ? 'ok' : (s.reason && s.reason.code))));
    const auths = await authsFor(m.mensaje_uuid);
    assert.strictEqual(auths.filter((x) => x.estado === 'COMMITTED').length, 1);
  });

  await check('F6 segundo pull secuencial no duplica reclamo RECIBIDO', async () => {
    await resetQueue();
    const d = await makeDevice('F6');
    await enc({});
    const p1 = await svc.pullMensajes(d.device, { limit: 5, sim: simOk() });
    const p2 = await svc.pullMensajes(d.device, { limit: 5, sim: simOk() });
    assert.strictEqual(p1.mensajes.length, 1);
    assert.strictEqual(p2.mensajes.length, 0);
  });
  // ---- G: test harness aislado con dispositivo sintetico id=35 ----
  const HARNESS_SECRET = 'gw1_f8harness35secreto_sintetico_local';
  const HARNESS_UUID = crypto.randomUUID();
  knownSecrets.push(HARNESS_SECRET);
  async function seedHarness35(epoch = 7) {
    await pool.execute(
      `INSERT INTO sms_gateway_dispositivos
       (id, device_uuid, nombre, estado, secret_hash, secret_prefix, secret_version,
        sim_identity_mode, sim_card_id, sim_is_embedded, sim_slot_index, sim_carrier_id,
        sim_carrier, sim_display_name, sim_mcc, sim_mnc, sim_mcc_mnc,
        sim_iccid_hash, iccid_accesible, sim_sub_id_actual, sim_validada, sim_validada_at,
        send_sms_concedido, sim_identity_epoch, auth_generation, ultimo_heartbeat_at, dispatch_authorized_until)
       VALUES (35, ?, 'F8-HARNESS-SINTETICO-35', 'ACTIVO', ?, ?, 1,
        'ICCID', 12345, 0, 0, 7, 'BAIT', 'BAIT', '334', '050', '334050',
        ?, 1, 42, 1, UTC_TIMESTAMP(), 1, ?, 1, UTC_TIMESTAMP(), DATE_ADD(UTC_TIMESTAMP(), INTERVAL 120 SECOND))
       ON DUPLICATE KEY UPDATE
        device_uuid = VALUES(device_uuid), estado = 'ACTIVO', secret_hash = VALUES(secret_hash),
        secret_prefix = VALUES(secret_prefix), sim_identity_mode = 'ICCID', sim_validada = 1,
        send_sms_concedido = 1, sim_identity_epoch = VALUES(sim_identity_epoch),
        requires_revalidation = 0, ultimo_heartbeat_at = UTC_TIMESTAMP(),
        dispatch_authorized_until = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 120 SECOND)`,
      [HARNESS_UUID, hashToken(HARNESS_SECRET), HARNESS_SECRET.slice(0, 12), ICCID_HASH, epoch]);
    return { id: 35, uuid: HARNESS_UUID, secret: HARNESS_SECRET };
  }
  const harness = () => app.locals.gatewayTestHarness;

  await check('G1 harness deshabilitado con flag=0 devuelve TEST_HARNESS_DISABLED', async () => {
    await resetQueue();
    const d35 = await seedHarness35(7);
    const prev = process.env.GATEWAY_TEST_HARNESS_ENABLED;
    process.env.GATEWAY_TEST_HARNESS_ENABLED = '0';
    try {
      const r = await httpPost('/api/gateway/sms/harness-token', { device: d35, body: {} });
      assert.strictEqual(r.status, 403);
      assert.strictEqual(r.json.code, 'TEST_HARNESS_DISABLED');
    } finally { process.env.GATEWAY_TEST_HARNESS_ENABLED = prev; }
  });

  await check('G2 harness flujo completo SIMULATED_NOOP_DISPATCH token un solo uso', async () => {
    await resetQueue();
    const d35 = await seedHarness35(7);
    const m = await enc({ cuerpo: 'Harness sintetico F8', esPrueba: true, idempotencyKey: 'f8-g2-harness' });
    const issued = harness().issueToken({ dispositivoId: 35, mensajeUuid: m.mensaje_uuid, simIdentityEpoch: 7 });
    knownSecrets.push(issued.token);
    const claim = await httpPost('/api/gateway/sms/harness-token', { device: d35, body: {} });
    assert.strictEqual(claim.status, 200, JSON.stringify(claim.json));
    assert.strictEqual(claim.json.test_auth_token, issued.token);
    assert.strictEqual(claim.json.mensaje_uuid, m.mensaje_uuid);
    const pull = await httpPost('/api/gateway/sms/pull', { device: d35, body: { limit: 5, sim: simOk(), test_auth_token: issued.token } });
    assert.strictEqual(pull.status, 200, JSON.stringify(pull.json));
    assert.strictEqual((pull.json.mensajes || []).length, 1);
    assert.strictEqual(pull.json.mensajes[0].mensaje_uuid, m.mensaje_uuid);
    assert.strictEqual(pull.json.mensajes[0].es_prueba, true);
    const lease = pull.json.mensajes[0].lease_token;
    const ack = await httpPost(`/api/gateway/sms/${m.mensaje_uuid}/ack`, { device: d35, body: { lease_token: lease, sim: simOk(), test_auth_token: issued.token } });
    assert.strictEqual(ack.status, 200, JSON.stringify(ack.json));
    const az = await httpPost(`/api/gateway/sms/${m.mensaje_uuid}/authorize-dispatch`, { device: d35, body: {} });
    assert.strictEqual(az.status, 200, JSON.stringify(az.json));
    knownSecrets.push(az.json.dispatch_auth_token);
    const cm = await httpPost(`/api/gateway/sms/${m.mensaje_uuid}/commit-dispatch`, { device: d35, body: { dispatch_auth_token: az.json.dispatch_auth_token } });
    assert.strictEqual(cm.status, 200, JSON.stringify(cm.json));
    const res = await httpPost(`/api/gateway/sms/${m.mensaje_uuid}/resultado`, { device: d35, body: { lease_token: lease, estado: 'ENVIADO', test_auth_token: issued.token, sub_id_usado: 42, carrier_result_code: 0 } });
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.strictEqual(harness().getState(issued.token), 'COMPLETED');
    const q = await colaByUuid(m.mensaje_uuid);
    assert.strictEqual(q.estado, 'ENVIADO');
    assert.strictEqual(Number(q.es_prueba), 1);
    const types = await auditTypes(m.mensaje_uuid);
    assert.ok(types.includes('SIMULATED_NOOP_DISPATCH'), 'debe auditar SIMULATED_NOOP_DISPATCH');
    assert.ok(!types.includes('COLA_ENVIADO'), 'no debe auditar COLA_ENVIADO en harness');
    const reuse = await httpPost('/api/gateway/sms/pull', { device: d35, body: { limit: 5, sim: simOk(), test_auth_token: issued.token } });
    assert.strictEqual(reuse.status, 409);
    assert.strictEqual(reuse.json.code, 'TEST_TOKEN_COMPLETED');
    assert.strictEqual((await colaByUuid(m.mensaje_uuid)).estado, 'ENVIADO');
  });

  await check('G3 harness token de otro dispositivo revocado y sin reclamo', async () => {
    await resetQueue();
    const d35 = await seedHarness35(7);
    const other = await makeDevice('G3-other');
    const m = await enc({ cuerpo: 'Harness G3', esPrueba: true, idempotencyKey: 'f8-g3-harness' });
    const issued = harness().issueToken({ dispositivoId: 35, mensajeUuid: m.mensaje_uuid, simIdentityEpoch: 7 });
    knownSecrets.push(issued.token);
    const claim = await httpPost('/api/gateway/sms/harness-token', { device: d35, body: {} });
    assert.strictEqual(claim.status, 200);
    const wrong = await httpPost('/api/gateway/sms/pull', { device: other, body: { limit: 5, sim: simOk(), test_auth_token: issued.token } });
    assert.strictEqual(wrong.status, 403);
    assert.strictEqual(wrong.json.code, 'TEST_TOKEN_DEVICE_MISMATCH');
    assert.strictEqual(harness().getState(issued.token), 'REVOKED');
    assert.strictEqual((await colaByUuid(m.mensaje_uuid)).estado, 'PENDIENTE');
    const again = await httpPost('/api/gateway/sms/pull', { device: d35, body: { limit: 5, sim: simOk(), test_auth_token: issued.token } });
    assert.strictEqual(again.json.code, 'TEST_TOKEN_REVOKED');
    const otherClaim = await httpPost('/api/gateway/sms/harness-token', { device: other, body: {} });
    assert.strictEqual(otherClaim.status, 403);
    assert.strictEqual(otherClaim.json.code, 'INVALID_TEST_DEVICE');
  });

  await check('G4 harness epoch distinto no entrega token', async () => {
    await resetQueue();
    const d35 = await seedHarness35(7);
    const m = await enc({ cuerpo: 'Harness G4', esPrueba: true, idempotencyKey: 'f8-g4-harness' });
    const issued = harness().issueToken({ dispositivoId: 35, mensajeUuid: m.mensaje_uuid, simIdentityEpoch: 7 });
    knownSecrets.push(issued.token);
    await pool.execute('UPDATE sms_gateway_dispositivos SET sim_identity_epoch = 8 WHERE id = 35');
    try {
      const r = await httpPost('/api/gateway/sms/harness-token', { device: d35, body: {} });
      assert.strictEqual(r.status, 404);
      assert.strictEqual(r.json.code, 'TEST_TOKEN_NOT_AVAILABLE');
    } finally {
      await pool.execute('UPDATE sms_gateway_dispositivos SET sim_identity_epoch = 7 WHERE id = 35');
    }
  });

  // ---- H/I: auditoria sin secretos y seguridad negativa ----
  await check('H1 auditoria completa del ciclo sin secretos crudos', async () => {
    await resetQueue();
    const d = await makeDevice('H1');
    const m = await enc({});
    await drive(d, m.mensaje_uuid);
    await svc.reportarResultado(d.device, m.mensaje_uuid, { leaseToken: (await colaByUuid(m.mensaje_uuid)).lease_token, estadoResultado: 'ENVIADO', subIdUsado: 42 });
    const aud = await svc.consultarAuditoria({ dispositivoId: d.id, limit: 100 });
    const types = new Set(aud.registros.map((x) => x.evento_tipo));
    for (const t of ['DISPOSITIVO_CREADO', 'DISPOSITIVO_ENROLADO', 'SIM_VALIDADA', 'COLA_PULL', 'COLA_ACK_EN_PROCESO', 'DESPACHO_AUTORIZACION_EMITIDA', 'DESPACHO_COMPROMETIDO', 'COLA_ENVIADO']) {
      assert.ok(types.has(t), 'falta evento ' + t + ' en ' + [...types].join(','));
    }
    const dump = JSON.stringify(aud.registros);
    for (const s of knownSecrets.filter(Boolean)) {
      assert.ok(!dump.includes(s), 'auditoria contiene secreto crudo');
    }
    const byUuid = await svc.consultarAuditoria({ eventoTipo: 'SIMULATED_NOOP_DISPATCH', limit: 5 });
    assert.ok(byUuid.total >= 1, 'persiste auditoria harness previa');
  });

  await check('I1 HTTP sin credenciales y con secreto malo rechazados sin mutar cola', async () => {
    await resetQueue();
    const d = await makeDevice('I1');
    const m = await enc({});
    const noAuth = await fetch(baseUrl + '/api/gateway/sms/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limit: 1, sim: simOk() }) });
    assert.strictEqual(noAuth.status, 401);
    assert.strictEqual((await noAuth.json()).code, 'GATEWAY_AUTH_REQUIRED');
    const bad = await httpPost('/api/gateway/sms/pull', { device: { uuid: d.uuid, secret: 'gw1_malo_total_f8' }, body: { limit: 1, sim: simOk() } });
    assert.strictEqual(bad.status, 401);
    assert.strictEqual(bad.json.code, 'GATEWAY_INVALID_CREDENTIALS');
    const cnt = await one('SELECT COUNT(*) c FROM sms_gateway_cola WHERE estado != ?', ['PENDIENTE']);
    assert.strictEqual(Number(cnt.c), 0);
    assert.strictEqual((await colaByUuid(m.mensaje_uuid)).estado, 'PENDIENTE');
  });

  await check('I2 HTTP enroll real devuelve secreto una vez y persiste UNVERIFIED', async () => {
    const created = await svc.crearDispositivo({ nombre: 'F8-I2-http' }, 991, '127.0.0.1');
    knownSecrets.push(created.enrollment_token);
    const r = await httpPost('/api/gateway/sms/enroll', { body: { enrollment_token: created.enrollment_token, modelo: 'Synthetic HTTP', send_sms_concedido: true, sim: simOk() } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.estado, 'ACTIVO');
    assert.ok(r.json.device_secret);
    knownSecrets.push(r.json.device_secret);
    const row = await devRow(created.id);
    assert.strictEqual(row.estado, 'ACTIVO');
    assert.strictEqual(row.enrollment_token_hash, null);
    assert.strictEqual(Number(row.sim_validada), 0);
    // F10.1/H-09: send_sms_concedido del payload de enrolamiento se ignora;
    // el permiso nace en 0 y solo lo concede configuracion admin explicita.
    assert.strictEqual(Number(row.send_sms_concedido), 0);
    const reuse = await httpPost('/api/gateway/sms/enroll', { body: { enrollment_token: created.enrollment_token, modelo: 'x', sim: simOk() } });
    assert.strictEqual(reuse.status, 401);
  });

  await check('I3 rutas admin HTTP con auth sintetica: dispositivos, cola y auditoria', async () => {
    const devsRes = await fetch(baseUrl + '/api/admin/notificaciones/gateway/dispositivos');
    assert.strictEqual(devsRes.status, 200);
    const devs = await devsRes.json();
    assert.ok(Array.isArray(devs.dispositivos) && devs.dispositivos.length >= 1);
    const colaRes = await fetch(baseUrl + '/api/admin/notificaciones/gateway/cola?limit=5');
    assert.strictEqual(colaRes.status, 200);
    const audRes = await fetch(baseUrl + '/api/admin/notificaciones/gateway/auditoria?limit=5');
    assert.strictEqual(audRes.status, 200);
    const dump = JSON.stringify({ devs });
    for (const s of knownSecrets.filter(Boolean)) assert.ok(!dump.includes(s), 'listado admin filtra secreto');
  });

  await check('I4 HTTP ACK/resultados de dispositivo ajeno rechazados persistiendo estado', async () => {
    await resetQueue();
    const a = await makeDevice('I4A');
    const b = await makeDevice('I4B');
    const m = await enc({});
    const pull = await svc.pullMensajes(a.device, { limit: 1, sim: simOk() });
    const ackB = await httpPost(`/api/gateway/sms/${m.mensaje_uuid}/ack`, { device: b, body: { lease_token: pull.mensajes[0].lease_token, sim: simOk() } });
    assert.strictEqual(ackB.status, 403);
    assert.strictEqual(ackB.json.code, 'SMS_NOT_ASSIGNED_TO_DEVICE');
    await svc.ackMensaje(a.device, m.mensaje_uuid, { leaseToken: pull.mensajes[0].lease_token, sim: simOk() });
    const resB = await httpPost(`/api/gateway/sms/${m.mensaje_uuid}/resultado`, { device: b, body: { lease_token: pull.mensajes[0].lease_token, estado: 'ENVIADO' } });
    assert.strictEqual(resB.status, 403);
    assert.strictEqual((await colaByUuid(m.mensaje_uuid)).estado, 'EN_PROCESO');
  });

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log('RESUMEN', JSON.stringify({ total: results.length, passed, failed: failed.length, failures: failed.map((f) => f.name) }));
  return failed.length === 0 ? 0 : 1;
}

main()
  .then(async (code) => {
    try { if (server) await new Promise((r) => server.close(r)); } catch (_) {}
    try { if (pool) await pool.end(); } catch (_) {}
    process.exit(code);
  })
  .catch(async (e) => {
    console.error('FATAL', e.code || '', e.message);
    try { if (server) await new Promise((r) => server.close(r)); } catch (_) {}
    try { if (pool) await pool.end(); } catch (_) {}
    process.exit(2);
  });

