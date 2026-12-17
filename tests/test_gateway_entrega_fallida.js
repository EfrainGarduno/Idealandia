'use strict';
/**
 * Fase 10.4 (C1): contrato backend de ENTREGA_FALLIDA.
 * Diagnostico de entrega tras envio aceptado: NO es nuevo estado de cola.
 * La fila conserva ENVIADO, registra entrega_fallida_at /
 * entrega_fallida_error_codigo (migracion 007) + auditoria
 * COLA_ENTREGA_FALLIDA, es idempotente, no reenvia SMS y un reporte tardio
 * tras ENTREGADO no sobrescribe la entrega confirmada. Cero MySQL real.
 */
const assert = require('assert');
const { createSmsGatewayService } = require('../smsGatewayService');

const DEVICE = { id: 35, device_uuid: '85e67b77-0889-48f6-8574-fade91135274' };
const UUID_MSG = '9f1c2a44-0f5b-4c2a-9a11-0123456789ab';

function makeMockDb({ colaEstado = 'ENVIADO', asignadoId = 35, existe = true, forceUpdateZero = false } = {}) {
  const cola = {
    id: 501,
    mensaje_uuid: UUID_MSG,
    dispositivo_asignado_id: asignadoId,
    historial_id: 9001,
    estado: colaEstado,
    entrega_fallida_at: null,
    entrega_fallida_error_codigo: null,
    carrier_result_code: null,
    message_vigente: 1,
  };
  const historial = { id: 9001, estado: 'ENVIADO', error_codigo: null, detalle_respuesta: null };
  const auth = [{ id: 700, estado: 'COMMITTED' }];
  const audits = [];
  const mockConn = {
    async execute(sql, params = []) {
      if (sql.includes('FROM sms_gateway_dispositivos WHERE id = ?')) {
        return [[{ id: DEVICE.id }]];
      }
      if (sql.includes('FROM sms_gateway_cola') && sql.includes('mensaje_uuid = ?')) {
        if (!existe) return [[]];
        return [[{ ...cola }]];
      }
      if (sql.includes('FROM sms_gateway_dispatch_authorizations')) {
        return [auth.filter((a) => ['COMMITTED', 'COMPLETED', 'UNCERTAIN'].includes(a.estado)).map((a) => ({ ...a }))];
      }
      if (sql.includes('UPDATE sms_gateway_dispatch_authorizations')) {
        if (auth[0] && auth[0].estado === 'COMMITTED') { auth[0].estado = params[0]; return [{ affectedRows: 1 }]; }
        return [{ affectedRows: 0 }];
      }
      if (sql.includes('UPDATE sms_gateway_cola') && sql.includes("estado = 'ENTREGADO'")) {
        cola.estado = 'ENTREGADO';
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE sms_gateway_cola') && sql.includes('entrega_fallida_at')) {
        if (forceUpdateZero) return [{ affectedRows: 0 }];
        if (cola.estado === 'ENVIADO' && !cola.entrega_fallida_at) {
          cola.entrega_fallida_at = new Date();
          cola.entrega_fallida_error_codigo = params[0];
          if (params[1] !== null && params[1] !== undefined) cola.carrier_result_code = params[1];
          return [{ affectedRows: 1 }];
        }
        return [{ affectedRows: 0 }];
      }
      if (sql.includes('UPDATE notificaciones_historial')) {
        if (sql.includes("estado = 'ENTREGADO'")) {
          // SET estado = 'ENTREGADO', entregado_at, error_codigo = NULL, detalle_respuesta = ?
          historial.estado = 'ENTREGADO';
          historial.error_codigo = null;
          historial.detalle_respuesta = params[0];
        } else {
          // SET estado = 'ENVIADO' (literal), error_codigo = ?, detalle_respuesta = ?
          historial.estado = 'ENVIADO';
          historial.error_codigo = params[0];
          historial.detalle_respuesta = params[1];
        }
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT INTO sms_gateway_auditoria')) {
        audits.push({ colaId: params[1], evento: params[3], detalle: JSON.parse(params[6]) });
        return [{ insertId: audits.length }];
      }
      return [[]];
    },
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
  };
  const pool = {
    async getConnection() { return mockConn; },
    async execute(s, p) { return mockConn.execute(s, p); },
  };
  return { svc: createSmsGatewayService({ pool }), cola, historial, audits, auth };
}

async function runTests() {
  // 1. Primer ENTREGA_FALLIDA sobre ENVIADO: diagnostico registrado, ENVIADO
  //    conservado en cola e historial, auditoria unica.
  {
    const { svc, cola, historial, audits } = makeMockDb();
    const res = await svc.reportarResultado(DEVICE, UUID_MSG, {
      estadoResultado: 'ENTREGA_FALLIDA',
      errorCodigo: 'DELIVERED_CALLBACK_FAILED',
      carrierResultCode: 4
    }, '127.0.0.1');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.estado, 'ENVIADO', 'no crea nuevo estado de cola');
    assert.strictEqual(res.entrega_fallida, true);
    assert.ok(!res.idempotent);
    assert.ok(cola.entrega_fallida_at instanceof Date);
    assert.strictEqual(cola.entrega_fallida_error_codigo, 'DELIVERED_CALLBACK_FAILED');
    assert.strictEqual(cola.carrier_result_code, 4);
    assert.strictEqual(cola.estado, 'ENVIADO');
    assert.strictEqual(historial.estado, 'ENVIADO', 'historial conserva ENVIADO con diagnostico');
    assert.strictEqual(historial.error_codigo, 'DELIVERED_CALLBACK_FAILED');
    assert.strictEqual(audits.length, 1);
    assert.strictEqual(audits[0].evento, 'COLA_ENTREGA_FALLIDA');
    assert.strictEqual(audits[0].detalle.error_codigo, 'DELIVERED_CALLBACK_FAILED');
    assert.strictEqual(audits[0].detalle.carrier_result_code, 4);

    // 2. Duplicado: idempotente, sin segunda auditoria ni sobrescritura.
    const res2 = await svc.reportarResultado(DEVICE, UUID_MSG, {
      estadoResultado: 'ENTREGA_FALLIDA',
      errorCodigo: 'OTRO_CODIGO',
      carrierResultCode: 9
    }, '127.0.0.1');
    assert.strictEqual(res2.idempotent, true);
    assert.strictEqual(res2.entrega_fallida, true);
    assert.strictEqual(audits.length, 1, 'duplicado no audita de nuevo');
    assert.strictEqual(cola.entrega_fallida_error_codigo, 'DELIVERED_CALLBACK_FAILED');
    assert.strictEqual(cola.carrier_result_code, 4);
  }

  // 3. Sin errorCodigo: codigo por defecto DELIVERED_CALLBACK_FAILED.
  {
    const { svc, cola } = makeMockDb();
    const res = await svc.reportarResultado(DEVICE, UUID_MSG, { estadoResultado: 'ENTREGA_FALLIDA' }, '127.0.0.1');
    assert.strictEqual(res.entrega_fallida, true);
    assert.strictEqual(cola.entrega_fallida_error_codigo, 'DELIVERED_CALLBACK_FAILED');
    assert.strictEqual(cola.carrier_result_code, null, 'carrier ausente no inventa valor');
  }

  // 4. Tardio tras ENTREGADO: entrega confirmada prevalece, no-op sin auditoria.
  {
    const { svc, cola, audits } = makeMockDb({ colaEstado: 'ENTREGADO' });
    const res = await svc.reportarResultado(DEVICE, UUID_MSG, {
      estadoResultado: 'ENTREGA_FALLIDA', errorCodigo: 'DELIVERED_CALLBACK_FAILED'
    }, '127.0.0.1');
    assert.strictEqual(res.estado, 'ENTREGADO');
    assert.strictEqual(res.entrega_fallida_ignored, true);
    assert.strictEqual(res.idempotent, true);
    assert.strictEqual(cola.entrega_fallida_at, null, 'no sobrescribe tras ENTREGADO');
    assert.strictEqual(audits.length, 0);
  }

  // 5. Estados no ENVIADO (PENDIENTE y UNCERTAIN_DISPATCH): 409, sin mutacion.
  for (const estado of ['PENDIENTE', 'RECIBIDO', 'EN_PROCESO', 'UNCERTAIN_DISPATCH', 'ERROR', 'EXPIRADO', 'CANCELADO']) {
    const { svc, cola, audits } = makeMockDb({ colaEstado: estado });
    await assert.rejects(
      () => svc.reportarResultado(DEVICE, UUID_MSG, { estadoResultado: 'ENTREGA_FALLIDA' }, '127.0.0.1'),
      (e) => e.code === 'INVALID_RESULT_TRANSITION',
      `estado ${estado} debe rechazarse`
    );
    assert.strictEqual(cola.entrega_fallida_at, null);
    assert.strictEqual(audits.filter(a => a.evento === 'COLA_ENTREGA_FALLIDA').length, 0);
  }

  // 6. UUID ajeno (propiedad de otro dispositivo): 403.
  {
    const { svc, audits } = makeMockDb({ asignadoId: 99 });
    await assert.rejects(
      () => svc.reportarResultado(DEVICE, UUID_MSG, { estadoResultado: 'ENTREGA_FALLIDA' }, '127.0.0.1'),
      (e) => e.code === 'SMS_NOT_ASSIGNED_TO_DEVICE'
    );
    assert.strictEqual(audits.length, 0);
  }

  // 7. UUID inexistente: 404.
  {
    const { svc } = makeMockDb({ existe: false });
    await assert.rejects(
      () => svc.reportarResultado(DEVICE, UUID_MSG, { estadoResultado: 'ENTREGA_FALLIDA' }, '127.0.0.1'),
      (e) => e.code === 'SMS_MESSAGE_NOT_FOUND'
    );
  }

  // 8. Estado de resultado invalido: 400 antes de tocar BD.
  {
    const { svc } = makeMockDb();
    await assert.rejects(
      () => svc.reportarResultado(DEVICE, UUID_MSG, { estadoResultado: 'FOO' }, '127.0.0.1'),
      (e) => e.code === 'INVALID_RESULT_STATE'
    );
  }

  // 9. Carrera SELECT->UPDATE (affectedRows=0): idempotente, sin auditoria duplicada.
  {
    const { svc, audits } = makeMockDb({ forceUpdateZero: true });
    const res = await svc.reportarResultado(DEVICE, UUID_MSG, { estadoResultado: 'ENTREGA_FALLIDA' }, '127.0.0.1');
    assert.strictEqual(res.idempotent, true);
    assert.strictEqual(res.entrega_fallida, true);
    assert.strictEqual(audits.length, 0);
  }

  // 10. Proyeccion en listarCola: entrega_fallida_at como ISO-8601 UTC (statico).
  {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'smsGatewayService.js'), 'utf8');
    assert.ok(src.includes('entrega_fallida_at: toUtcIsoString(r.entrega_fallida_at)'), 'listarCola proyecta entrega_fallida_at');
    assert.ok(src.includes('entrega_fallida_error_codigo,'), 'listarCola proyecta entrega_fallida_error_codigo');
  }

  // 11. ENTREGA_FALLIDA seguida de ENTREGADO: el historial limpia el
  //     error_codigo transitorio; el diagnostico de cola se conserva.
  {
    const { svc, cola, historial, audits } = makeMockDb();
    await svc.reportarResultado(DEVICE, UUID_MSG, {
      estadoResultado: 'ENTREGA_FALLIDA', errorCodigo: 'DELIVERED_CALLBACK_FAILED', carrierResultCode: 4
    }, '127.0.0.1');
    assert.strictEqual(historial.error_codigo, 'DELIVERED_CALLBACK_FAILED');
    const res = await svc.reportarResultado(DEVICE, UUID_MSG, {
      estadoResultado: 'ENTREGADO', carrierResultCode: 4
    }, '127.0.0.1');
    assert.strictEqual(res.estado, 'ENTREGADO');
    assert.strictEqual(cola.estado, 'ENTREGADO');
    assert.strictEqual(cola.entrega_fallida_error_codigo, 'DELIVERED_CALLBACK_FAILED', 'diagnostico de cola conservado como historia');
    assert.strictEqual(historial.estado, 'ENTREGADO');
    assert.strictEqual(historial.error_codigo, null, 'ENTREGADO limpia el error transitorio del historial');
    assert.ok(audits.some((a) => a.evento === 'COLA_ENTREGADO'));
  }

  console.log('ALL_GATEWAY_ENTREGA_FALLIDA_TESTS_PASSED (11/11)');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
