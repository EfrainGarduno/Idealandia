/**
 * tests/test_gateway_reencolar_manual_1t.js
 *
 * Etapa 1N-T: política de reencolado manual (mock pool, CERO MySQL real).
 *  - ERROR pre-envío / EXPIRADO sin despacho: crea mensaje NUEVO con UUID nuevo.
 *  - UNCERTAIN_DISPATCH: prohibido (REQUEUE_UNCERTAIN_FORBIDDEN).
 *  - ENVIADO / ENTREGADO: prohibido (REQUEUE_ALREADY_SENT).
 *  - Intentos agotados: REQUEUE_ATTEMPT_LIMIT_EXCEEDED.
 *  - Motivo obligatorio: REQUEUE_REASON_REQUIRED.
 *  - La fila anterior permanece terminal; auditoría enlaza anterior <-> nuevo.
 *  - Se crea historial nuevo PENDIENTE enlazado a la nueva fila de cola.
 */

const assert = require('assert');
const { createSmsGatewayService } = require('../smsGatewayService');

function makeMockPool(initialCola, initialHistorial = []) {
    const state = {
        cola: initialCola.map((r) => ({ ...r })),
        historial: initialHistorial.map((r) => ({ ...r })),
        audits: [],
        nextColaId: Math.max(...initialCola.map((r) => r.id)) + 1,
        nextHistorialId: initialHistorial.reduce((m, r) => Math.max(m, r.id), 9000) + 1,
    };

    const conn = {
        async beginTransaction() {},
        async commit() {},
        async rollback() {},
        release() {},
        async execute(sql, params = []) {
            const q = String(sql);
            if (/SELECT \* FROM sms_gateway_cola WHERE id = \?/i.test(q)) {
                const row = state.cola.find((c) => c.id === Number(params[0]));
                return [row ? [{ ...row }] : []];
            }
            if (/INSERT INTO sms_gateway_cola/i.test(q)) {
                const row = {
                    id: state.nextColaId++,
                    mensaje_uuid: params[0],
                    idempotency_key: params[1],
                    historial_id: params[2],
                    dispositivo_asignado_id: params[3],
                    destinatario_e164: params[4],
                    cuerpo_sms: params[5],
                    estado: 'PENDIENTE',
                    prioridad: params[6],
                    es_prueba: params[7],
                    intentos: Number(params[9] || 0),
                    max_intentos: Number(params[10] || 3),
                    lease_token: null,
                    expires_at: new Date(Date.now() + Number(params[8]) * 1000),
                };
                state.cola.push(row);
                return [{ insertId: row.id }];
            }
            if (/SELECT expires_at FROM sms_gateway_cola WHERE id = \?/i.test(q)) {
                const row = state.cola.find((c) => c.id === Number(params[0]));
                return [row ? [{ expires_at: row.expires_at }] : []];
            }
            if (/SELECT \* FROM notificaciones_historial WHERE id = \?/i.test(q)) {
                const row = state.historial.find((h) => h.id === Number(params[0]));
                return [row ? [{ ...row }] : []];
            }
            if (/INSERT INTO notificaciones_historial/i.test(q)) {
                const row = {
                    id: state.nextHistorialId++,
                    evento_id: params[0],
                    evento_codigo: params[1],
                    canal: params[2],
                    destinatario_id: params[3],
                    destinatario_nombre: params[4],
                    destinatario_destino: params[5],
                    es_prueba: params[6],
                    estado: 'PENDIENTE',
                    proveedor: params[7],
                    provider_message_id: null,
                    asunto_renderizado: params[8],
                    mensaje_resumen: params[9],
                    error_codigo: null,
                    detalle_respuesta: params[10],
                    payload_contexto: params[11],
                    usuario_disparador_id: params[12],
                    duracion_ms: null,
                };
                state.historial.push(row);
                return [{ insertId: row.id }];
            }
            if (/INSERT INTO sms_gateway_auditoria/i.test(q)) {
                state.audits.push({
                    dispositivo_id: params[0],
                    cola_id: params[1],
                    mensaje_uuid: params[2],
                    evento_tipo: params[3],
                    actor_tipo: params[4],
                    actor_id: params[5],
                    detalle: params[6] ? JSON.parse(params[6]) : null,
                    ip_origen: params[7],
                });
                return [{ insertId: state.audits.length }];
            }
            return [[]];
        },
        async query(sql, params) { return conn.execute(sql, params); },
    };

    const pool = {
        async getConnection() { return conn; },
        async execute(sql, params) { return conn.execute(sql, params); },
        async query(sql, params) { return conn.execute(sql, params); },
    };

    return { pool, state };
}

function colaRow(overrides = {}) {
    return {
        id: 10,
        mensaje_uuid: '11111111-2222-3333-4444-555555555555',
        idempotency_key: 'original-key-1',
        historial_id: 77,
        dispositivo_asignado_id: 5,
        destinatario_e164: '+525500000000',
        cuerpo_sms: 'mensaje de prueba 1T',
        estado: 'ERROR',
        prioridad: 3,
        es_prueba: 0,
        intentos: 1,
        max_intentos: 3,
        lease_token: 'lease-original',
        expires_at: new Date(Date.now() + 60000),
        error_codigo: 'RADIO_OFF',
        ...overrides,
    };
}

let passed = 0;
function ok(name) { passed += 1; console.log(`ok ${passed} - ${name}`); }

(async () => {
    // 7+8+12. ERROR pre-envío: UUID nuevo, anterior terminal intacto, auditoría enlazada
    {
        const { pool, state } = makeMockPool([colaRow()], [{
            id: 77, evento_id: 5, evento_codigo: 'usuario_registrado', canal: 'sms',
            destinatario_id: 9, destinatario_nombre: 'Administración', destinatario_destino: '+525500000000',
            es_prueba: 0, estado: 'ERROR', proveedor: 'android_gateway', provider_message_id: '11111111-2222-3333-4444-555555555555',
            asunto_renderizado: null, mensaje_resumen: 'mensaje de prueba 1T', error_codigo: 'RADIO_OFF',
            detalle_respuesta: 'original', payload_contexto: '{"origen":"test"}', usuario_disparador_id: 99, duracion_ms: 12,
        }]);
        const svc = createSmsGatewayService({ pool });
        const res = await svc.reencolarManual(10, 99, '127.0.0.1', 'Fallo pre-envío confirmado por radio apagada');
        assert.strictEqual(res.estado, 'PENDIENTE');
        assert.strictEqual(res.reencolado_como_nuevo_uuid, true);
        assert.strictEqual(res.mensaje_anterior_id, 10);
        assert.strictEqual(res.mensaje_anterior_uuid, '11111111-2222-3333-4444-555555555555');
        assert.notStrictEqual(res.mensaje_uuid, '11111111-2222-3333-4444-555555555555');
        assert.ok(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(res.mensaje_uuid));

        assert.strictEqual(state.cola.length, 2);
        const anterior = state.cola.find((c) => c.id === 10);
        assert.strictEqual(anterior.estado, 'ERROR', 'el UUID anterior permanece terminal');
        assert.strictEqual(anterior.mensaje_uuid, '11111111-2222-3333-4444-555555555555');
        assert.strictEqual(anterior.intentos, 1);

        const nuevo = state.cola.find((c) => c.id === res.id);
        assert.strictEqual(nuevo.estado, 'PENDIENTE');
        assert.strictEqual(nuevo.mensaje_uuid, res.mensaje_uuid);
        assert.strictEqual(nuevo.destinatario_e164, '+525500000000');
        assert.strictEqual(nuevo.cuerpo_sms, 'mensaje de prueba 1T');
        assert.strictEqual(nuevo.prioridad, 3);
        assert.strictEqual(nuevo.intentos, 1, 'intentos heredados de la cadena');
        assert.strictEqual(nuevo.max_intentos, 3);
        assert.ok(res.historial_id && res.historial_id !== 77, 'historial nuevo enlazado');
        assert.strictEqual(nuevo.historial_id, res.historial_id);
        const histNuevo = state.historial.find((h) => h.id === res.historial_id);
        assert.ok(histNuevo, 'historial nuevo existe');
        assert.strictEqual(histNuevo.estado, 'PENDIENTE');
        assert.strictEqual(histNuevo.evento_codigo, 'usuario_registrado');
        assert.strictEqual(histNuevo.destinatario_destino, '+525500000000');
        assert.strictEqual(histNuevo.proveedor, 'android_gateway');
        assert.strictEqual(histNuevo.provider_message_id, null);
        const histAnterior = state.historial.find((h) => h.id === 77);
        assert.strictEqual(histAnterior.estado, 'ERROR', 'historial anterior permanece terminal intacto');
        assert.strictEqual(nuevo.dispositivo_asignado_id, null);
        assert.ok(nuevo.idempotency_key.startsWith('manual-requeue:'));

        const audits = state.audits.filter((a) => a.evento_tipo === 'COLA_REENCOLADO_MANUAL');
        assert.strictEqual(audits.length, 2);
        const auditAnterior = audits.find((a) => a.cola_id === 10);
        const auditNuevo = audits.find((a) => a.cola_id === res.id);
        assert.ok(auditAnterior && auditNuevo, 'auditoría en ambas filas');
        assert.strictEqual(auditAnterior.detalle.mensaje_nuevo_uuid, res.mensaje_uuid);
        assert.strictEqual(auditNuevo.detalle.mensaje_anterior_uuid, '11111111-2222-3333-4444-555555555555');
        assert.strictEqual(auditNuevo.detalle.motivo, 'Fallo pre-envío confirmado por radio apagada');
        assert.strictEqual(auditNuevo.detalle.politica, 'A1');
        assert.strictEqual(auditNuevo.detalle.historial_anterior_id, 77);
        assert.strictEqual(auditNuevo.detalle.historial_nuevo_id, res.historial_id);
        assert.strictEqual(auditNuevo.actor_tipo, 'ADMIN');
        ok('ERROR pre-envío: reencolado crea UUID nuevo, anterior terminal, auditoría enlazada');
    }

    // EXPIRADO sin despacho: también crea UUID nuevo
    {
        const { pool, state } = makeMockPool([colaRow({ id: 11, mensaje_uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', estado: 'EXPIRADO', intentos: 0, error_codigo: 'SMS_QUEUE_EXPIRED' })]);
        const svc = createSmsGatewayService({ pool });
        const res = await svc.reencolarManual(11, 99, '127.0.0.1', 'Expiró en cola sin despacho');
        assert.strictEqual(res.estado, 'PENDIENTE');
        assert.notStrictEqual(res.mensaje_uuid, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
        assert.strictEqual(state.cola.find((c) => c.id === 11).estado, 'EXPIRADO');
        ok('EXPIRADO sin despacho: reencolado crea UUID nuevo y conserva el anterior');
    }

    // 9. UNCERTAIN_DISPATCH: prohibido
    {
        const { pool, state } = makeMockPool([colaRow({ id: 12, estado: 'UNCERTAIN_DISPATCH' })]);
        const svc = createSmsGatewayService({ pool });
        await assert.rejects(
            () => svc.reencolarManual(12, 99, '127.0.0.1', 'motivo cualquiera'),
            (e) => e.statusCode === 409 && e.code === 'REQUEUE_UNCERTAIN_FORBIDDEN'
        );
        assert.strictEqual(state.cola.length, 1);
        ok('UNCERTAIN_DISPATCH: reencolado rechazado sin crear mensaje');
    }

    // 10+11. ENVIADO / ENTREGADO: prohibido
    for (const [id, estado] of [[13, 'ENVIADO'], [14, 'ENTREGADO']]) {
        const { pool, state } = makeMockPool([colaRow({ id, estado })]);
        const svc = createSmsGatewayService({ pool });
        await assert.rejects(
            () => svc.reencolarManual(id, 99, '127.0.0.1', 'motivo cualquiera'),
            (e) => e.statusCode === 409 && e.code === 'REQUEUE_ALREADY_SENT'
        );
        assert.strictEqual(state.cola.length, 1);
        ok(`${estado}: reencolado rechazado sin crear mensaje`);
    }

    // CANCELADO: INVALID_REQUEUE_STATE (compatibilidad con pruebas previas)
    {
        const { pool } = makeMockPool([colaRow({ id: 15, estado: 'CANCELADO' })]);
        const svc = createSmsGatewayService({ pool });
        await assert.rejects(
            () => svc.reencolarManual(15, 99, '127.0.0.1', 'motivo cualquiera'),
            (e) => e.statusCode === 409 && e.code === 'INVALID_REQUEUE_STATE'
        );
        ok('CANCELADO: INVALID_REQUEUE_STATE');
    }

    // Sin motivo: 400
    {
        const { pool, state } = makeMockPool([colaRow({ id: 16 })]);
        const svc = createSmsGatewayService({ pool });
        await assert.rejects(
            () => svc.reencolarManual(16, 99, '127.0.0.1', '   '),
            (e) => e.statusCode === 400 && e.code === 'REQUEUE_REASON_REQUIRED'
        );
        assert.strictEqual(state.cola.length, 1);
        ok('Sin motivo: REQUEUE_REASON_REQUIRED sin crear mensaje');
    }

    // 13. Límite de intentos respetado
    {
        const { pool, state } = makeMockPool([colaRow({ id: 17, intentos: 3, max_intentos: 3 })]);
        const svc = createSmsGatewayService({ pool });
        await assert.rejects(
            () => svc.reencolarManual(17, 99, '127.0.0.1', 'motivo cualquiera'),
            (e) => e.statusCode === 409 && e.code === 'REQUEUE_ATTEMPT_LIMIT_EXCEEDED'
        );
        assert.strictEqual(state.cola.length, 1);
        ok('Intentos agotados (3/3): REQUEUE_ATTEMPT_LIMIT_EXCEEDED');
    }

    console.log(`ALL_GATEWAY_REENCOLAR_MANUAL_1T_TESTS_PASSED (${passed}/${passed})`);
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
