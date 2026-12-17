'use strict';
/**
 * Fase 10.4 (C1): ENTREGA_FALLIDA contra MySQL desechable real.
 * Verifica SQL real de reportarResultado (migracion 007 aplicada), guard
 * transaccional WHERE estado='ENVIADO' AND entrega_fallida_at IS NULL,
 * idempotencia, no-op tardio tras ENTREGADO, propiedad por dispositivo,
 * auditoria unica e historial conservado en ENVIADO con diagnostico.
 * SOLO aislamiento: 127.0.0.1:<GW_FASE104_DB_PORT!=3306> / idealandia_dev
 * verificada con guard F9.3. Sin SMS, sin backend real, sin Android.
 */
process.env.NODE_ENV = 'development';
process.env.DB_NAME = 'idealandia_dev';

const assert = require('node:assert/strict');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const {
  createSmsGatewayService, hashToken, ejecutarMigracion007EnConexion
} = require('../smsGatewayService');

const { resolveDisposablePort, verifyServerIdentity } = require('./isolationGuard');
const PORT = resolveDisposablePort('GW_FASE104_DB_PORT', process.env.GW_FASE104_DB_PORT);
const DB_CFG = {
  host: '127.0.0.1', port: PORT,
  user: process.env.GW_F104_DB_USER || 'f104test',
  password: process.env.GW_F104_DB_PASSWORD || 'F104_Sintetica_2026',
  database: 'idealandia_dev', waitForConnections: true,
  connectionLimit: 6, timezone: 'Z'
};
const ICCID_HASH = hashToken('890126000000000001F104SINTETICO');
const DEST = '+525512345678';

let pool, svc;
const results = [];

function simOk() {
  return {
    simState: 'LOADED', loaded: true, isEmbedded: false, cardId: 12345,
    slotIndex: 0, carrierId: 7, carrier: 'BAIT', displayName: 'BAIT',
    mcc: '334', mnc: '050', mccMnc: '334050', subId: 42,
    iccidHash: ICCID_HASH, iccidAccesible: true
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
  await pool.execute('DELETE FROM sms_gateway_dispatch_authorizations');
  await pool.execute('DELETE FROM sms_gateway_cola');
  await pool.execute('DELETE FROM notificaciones_historial');
  await pool.execute('DELETE FROM sms_gateway_auditoria');
  await pool.execute('DELETE FROM sms_gateway_dispositivos');
}
async function makeDevice(label) {
  const created = await svc.crearDispositivo({ nombre: 'F104-C1-' + label }, 993, '127.0.0.1');
  const enr = await svc.enrolarDispositivo({
    enrollmentToken: created.enrollment_token, modelo: 'Synthetic F104',
    sendSmsConcedido: true, readPhoneStateConcedido: true, sim: simOk()
  }, '127.0.0.1');
  const device = await svc.autenticarDispositivo({ deviceUuid: enr.device_uuid, bearerToken: enr.device_secret });
  return { id: created.id, device, secret: enr.device_secret, deviceUuid: enr.device_uuid };
}
async function seedCola({ estado, asignadoId, key }) {
  const [insH] = await pool.execute(
    `INSERT INTO notificaciones_historial
     (evento_codigo, canal, destinatario_destino, es_prueba, estado, proveedor, mensaje_resumen)
     VALUES ('F104_C1_SINTETICO', 'sms', ?, 0, ?, 'android_gateway', 'F104 C1 sintetico')`,
    [DEST, estado === 'PENDIENTE' ? 'PENDIENTE' : 'ENVIADO']);
  const historialId = insH.insertId;
  const uuid = crypto.randomUUID();
  await pool.execute(
    `INSERT INTO sms_gateway_cola
     (mensaje_uuid, idempotency_key, historial_id, dispositivo_asignado_id,
      destinatario_e164, cuerpo_sms, estado, expires_at, enviado_at)
     VALUES (?, ?, ?, ?, ?, 'Mensaje sintetico C1', ?,
             DATE_ADD(UTC_TIMESTAMP(), INTERVAL 30 MINUTE),
             IF(? IN ('ENVIADO','ENTREGADO'), UTC_TIMESTAMP(), NULL))`,
    [uuid, key, historialId, asignadoId, DEST, estado, estado]);
  return { uuid, historialId };
}
async function colaByUuid(uuid) { return one('SELECT * FROM sms_gateway_cola WHERE mensaje_uuid = ? LIMIT 1', [uuid]); }
async function countAudit(uuid, evento) {
  const r = await one('SELECT COUNT(*) c FROM sms_gateway_auditoria WHERE mensaje_uuid = ? AND evento_tipo = ?', [uuid, evento]);
  return Number(r.c);
}

async function main() {
  pool = mysql.createPool(DB_CFG);
  svc = createSmsGatewayService({ pool });
  const ident = await verifyServerIdentity((sql) => rows(sql), { expectedPort: PORT, expectedDatabase: 'idealandia_dev' });
  console.log(`IDENT_OK port=${ident.p}`);

  await check('C0 migracion 007 idempotente sobre MySQL real (columnas exactamente 2)', async () => {
    await ejecutarMigracion007EnConexion(pool);
    await ejecutarMigracion007EnConexion(pool);
    const r = await one(
      `SELECT COUNT(*) c FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sms_gateway_cola'
         AND COLUMN_NAME IN ('entrega_fallida_at', 'entrega_fallida_error_codigo')`);
    assert.strictEqual(Number(r.c), 2);
  });

  let dev;
  await check('C1 primer ENTREGA_FALLIDA: diagnostico persistido, ENVIADO conservado, auditoria unica', async () => {
    await resetAll();
    dev = await makeDevice('C1');
    const { uuid, historialId } = await seedCola({ estado: 'ENVIADO', asignadoId: dev.id, key: 'f104-c1-primer' });
    dev._ultimoUuid = uuid;
    const res = await svc.reportarResultado(dev.device, uuid, {
      estadoResultado: 'ENTREGA_FALLIDA', errorCodigo: 'DELIVERED_CALLBACK_FAILED', carrierResultCode: 4
    }, '127.0.0.1');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.estado, 'ENVIADO');
    assert.strictEqual(res.entrega_fallida, true);
    assert.ok(!res.idempotent);
    const cola = await colaByUuid(uuid);
    assert.strictEqual(cola.estado, 'ENVIADO', 'sin nuevo estado de cola');
    assert.ok(cola.entrega_fallida_at, 'entrega_fallida_at persistido');
    assert.strictEqual(cola.entrega_fallida_error_codigo, 'DELIVERED_CALLBACK_FAILED');
    assert.strictEqual(Number(cola.carrier_result_code), 4);
    const hist = await one('SELECT * FROM notificaciones_historial WHERE id = ? LIMIT 1', [historialId]);
    assert.strictEqual(hist.estado, 'ENVIADO', 'historial conserva ENVIADO');
    assert.strictEqual(hist.error_codigo, 'DELIVERED_CALLBACK_FAILED');
    assert.strictEqual(await countAudit(uuid, 'COLA_ENTREGA_FALLIDA'), 1);
    // Proyeccion listarCola: ISO-8601 UTC + codigo.
    const lista = await svc.listarCola({ estado: 'ENVIADO', dispositivoId: dev.id, limit: 10 });
    const fila = lista.registros.find((x) => x.mensaje_uuid === uuid);
    assert.ok(fila, 'fila visible en listarCola');
    assert.strictEqual(fila.entrega_fallida_error_codigo, 'DELIVERED_CALLBACK_FAILED');
    assert.ok(typeof fila.entrega_fallida_at === 'string' && fila.entrega_fallida_at.endsWith('Z'),
      `proyeccion UTC: ${fila.entrega_fallida_at}`);
  });

  await check('C2 duplicado: idempotente, sin segunda auditoria ni sobrescritura', async () => {
    const uuid = dev._ultimoUuid;
    const res = await svc.reportarResultado(dev.device, uuid, {
      estadoResultado: 'ENTREGA_FALLIDA', errorCodigo: 'OTRO_CODIGO', carrierResultCode: 9
    }, '127.0.0.1');
    assert.strictEqual(res.idempotent, true);
    const cola = await colaByUuid(uuid);
    assert.strictEqual(cola.entrega_fallida_error_codigo, 'DELIVERED_CALLBACK_FAILED');
    assert.strictEqual(Number(cola.carrier_result_code), 4);
    assert.strictEqual(await countAudit(uuid, 'COLA_ENTREGA_FALLIDA'), 1);
  });

  await check('C3 tardio tras ENTREGADO: no-op idempotente, entrega confirmada prevalece', async () => {
    const { uuid } = await seedCola({ estado: 'ENTREGADO', asignadoId: dev.id, key: 'f104-c1-tardio' });
    const res = await svc.reportarResultado(dev.device, uuid, {
      estadoResultado: 'ENTREGA_FALLIDA', errorCodigo: 'DELIVERED_CALLBACK_FAILED'
    }, '127.0.0.1');
    assert.strictEqual(res.estado, 'ENTREGADO');
    assert.strictEqual(res.entrega_fallida_ignored, true);
    const cola = await colaByUuid(uuid);
    assert.strictEqual(cola.entrega_fallida_at, null);
    assert.strictEqual(await countAudit(uuid, 'COLA_ENTREGA_FALLIDA'), 0);
  });

  await check('C4 estados no ENVIADO rechazados con 409 sin mutar la cola', async () => {
    for (const estado of ['PENDIENTE', 'EN_PROCESO', 'UNCERTAIN_DISPATCH']) {
      const { uuid } = await seedCola({ estado, asignadoId: dev.id, key: 'f104-c1-' + estado.toLowerCase() });
      const err = await expectErr(() => svc.reportarResultado(dev.device, uuid, { estadoResultado: 'ENTREGA_FALLIDA' }, '127.0.0.1'));
      assert.strictEqual(err.code, 'INVALID_RESULT_TRANSITION', estado);
      assert.strictEqual((await colaByUuid(uuid)).entrega_fallida_at, null);
    }
  });

  await check('C5 UUID ajeno: 403; UUID inexistente: 404', async () => {
    const otro = await makeDevice('C5');
    const { uuid } = await seedCola({ estado: 'ENVIADO', asignadoId: otro.id, key: 'f104-c1-ajeno' });
    assert.strictEqual(
      (await expectErr(() => svc.reportarResultado(dev.device, uuid, { estadoResultado: 'ENTREGA_FALLIDA' }, '127.0.0.1'))).code,
      'SMS_NOT_ASSIGNED_TO_DEVICE');
    assert.strictEqual(
      (await expectErr(() => svc.reportarResultado(dev.device, crypto.randomUUID(), { estadoResultado: 'ENTREGA_FALLIDA' }, '127.0.0.1'))).code,
      'SMS_MESSAGE_NOT_FOUND');
  });

  await check('C6 concurrencia: dos reportes simultaneos producen exactamente una auditoria', async () => {
    const { uuid } = await seedCola({ estado: 'ENVIADO', asignadoId: dev.id, key: 'f104-c1-conc' });
    const settled = await Promise.allSettled([
      svc.reportarResultado(dev.device, uuid, { estadoResultado: 'ENTREGA_FALLIDA', errorCodigo: 'DELIVERED_CALLBACK_FAILED', carrierResultCode: 4 }, '127.0.0.1'),
      svc.reportarResultado(dev.device, uuid, { estadoResultado: 'ENTREGA_FALLIDA', errorCodigo: 'DELIVERED_CALLBACK_FAILED', carrierResultCode: 4 }, '127.0.0.1')
    ]);
    const oks = settled.filter(s => s.status === 'fulfilled');
    assert.ok(oks.length >= 1, `al menos un reporte acepta: ${settled.map(s => s.status === 'fulfilled' ? 'ok' : String(s.reason && s.reason.code))}`);
    for (const s of settled) {
      if (s.status === 'rejected') {
        assert.ok(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(s.reason.code),
          `rechazo concurrente inesperado: ${s.reason.code}`);
      }
    }
    assert.strictEqual((await colaByUuid(uuid)).estado, 'ENVIADO');
    assert.strictEqual(await countAudit(uuid, 'COLA_ENTREGA_FALLIDA'), 1, 'exactamente una auditoria pese a concurrencia');
  });

  const passed = results.filter(r => r.ok).length;
  console.log(`FASE104_C1_RESULT ${passed}/${results.length}`);
  await pool.end();
  process.exit(passed === results.length ? 0 : 1);
}

main().catch(async (e) => {
  console.error('FATAL', e.code || '', e.message);
  try { if (pool) await pool.end(); } catch (_) {}
  process.exit(2);
});
