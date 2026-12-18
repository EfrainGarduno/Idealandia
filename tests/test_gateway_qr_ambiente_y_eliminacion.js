const assert = require('assert');
const { resolverApiBaseUrlAmbiente, createSmsGatewayService } = require('../smsGatewayService');
const { createNotificacionesService } = require('../notificacionesService');

function createMockPool(handler) {
    const calls = [];
    const conn = {
        beginTransaction: async () => { calls.push('beginTransaction'); },
        commit: async () => { calls.push('commit'); },
        rollback: async () => { calls.push('rollback'); },
        release: () => { calls.push('release'); },
        query: async (sql, params) => {
            calls.push({ sql: sql.trim(), params });
            return handler(sql, params);
        },
        execute: async (sql, params) => {
            calls.push({ sql: sql.trim(), params });
            return handler(sql, params);
        }
    };
    return {
        calls,
        getConnection: async () => conn,
        query: conn.query,
        execute: conn.query
    };
}

async function runTests() {
    // 1. Pruebas de selección de ambiente HTTPS para QR
    {
        const devOk = resolverApiBaseUrlAmbiente({
            env: {
                NODE_ENV: 'development',
                GATEWAY_DEV_HTTPS_URL: 'https://dev-tunnel.idealandia.com.mx/',
                GATEWAY_PROD_HTTPS_URL: 'https://idealandia.com.mx'
            },
            requestOrigin: 'http://localhost:3000'
        });
        assert.strictEqual(devOk.ok, true);
        assert.strictEqual(devOk.ambiente, 'desarrollo');
        assert.strictEqual(devOk.api_base_url, 'https://dev-tunnel.idealandia.com.mx');

        // Nunca usar Producción como alternativa cuando falla Desarrollo
        const devMissing = resolverApiBaseUrlAmbiente({
            env: {
                NODE_ENV: 'development',
                APP_URL: 'http://localhost:3000',
                GATEWAY_PROD_HTTPS_URL: 'https://idealandia.com.mx'
            },
            requestOrigin: 'http://localhost:3000'
        });
        assert.strictEqual(devMissing.ok, false);
        assert.strictEqual(devMissing.ambiente, 'desarrollo');
        assert.strictEqual(devMissing.code, 'GATEWAY_HTTPS_URL_MISSING');

        // Producción usa exclusivamente URL HTTPS de Producción
        const prodOk = resolverApiBaseUrlAmbiente({
            env: {
                NODE_ENV: 'production',
                GATEWAY_DEV_HTTPS_URL: 'https://dev-tunnel.idealandia.com.mx',
                GATEWAY_PROD_HTTPS_URL: 'https://idealandia.com.mx'
            },
            requestOrigin: 'http://localhost:3000'
        });
        assert.strictEqual(prodOk.ok, true);
        assert.strictEqual(prodOk.ambiente, 'produccion');
        assert.strictEqual(prodOk.api_base_url, 'https://idealandia.com.mx');

        const prodMissing = resolverApiBaseUrlAmbiente({
            env: { NODE_ENV: 'production', APP_URL: 'http://localhost:3000' },
            requestOrigin: 'http://localhost:3000'
        });
        assert.strictEqual(prodMissing.ok, false);
        assert.strictEqual(prodMissing.ambiente, 'produccion');
    }

    // 2. Eliminación de plantillas y protección de auditoría en historial
    {
        const pool = createMockPool((sql, params) => {
            if (sql.includes('FROM notificaciones_plantillas WHERE id = ?')) {
                return [[{ id: params[0], evento_id: 1, canal: 'sms', nombre: 'Tpl' }]];
            }
            if (sql.includes('FROM notificaciones_historial WHERE id = ?')) {
                if (params[0] === 10) return [[{ id: 10, canal: 'sms', estado: 'ENVIADO', es_prueba: 0 }]];
                if (params[0] === 11) return [[{ id: 11, canal: 'sms', estado: 'ENVIADO', es_prueba: 1 }]];
                return [[]];
            }
            return [{ affectedRows: 1 }];
        });
        const notifSvc = createNotificacionesService({ pool });
        const tplRes = await notifSvc.eliminarPlantillas([5], 99);
        assert.strictEqual(tplRes.eliminados.length, 1);
        assert.ok(pool.calls.includes('beginTransaction'));
        assert.ok(pool.calls.includes('commit'));

        const histRes = await notifSvc.eliminarHistorialPruebas([10, 11, 999], 99);
        assert.strictEqual(histRes.eliminados.length, 1);
        assert.strictEqual(histRes.eliminados[0].id, 11);
        assert.strictEqual(histRes.bloqueados.length, 1);
        assert.strictEqual(histRes.bloqueados[0].id, 10);
        assert.ok(histRes.bloqueados[0].motivo.includes('protegido'));
        assert.deepStrictEqual(histRes.no_encontrados, [999]);
    }

    // 3. Integridad referencial y protección de auditoría en Gateway SMS
    {
        const auditInserts = [];
        const pool = createMockPool((sql, params) => {
            if (sql.includes('FROM sms_gateway_dispositivos WHERE id = ?')) {
                if (params[0] === 1) return [[{ id: 1, device_uuid: 'u1', nombre: 'Activo', estado: 'ACTIVO' }]];
                if (params[0] === 2) return [[{ id: 2, device_uuid: 'u2', nombre: 'ConOps', estado: 'REVOCADO' }]];
                if (params[0] === 3) return [[{ id: 3, device_uuid: 'u3', nombre: 'Pendiente', estado: 'PENDIENTE_ENROLAMIENTO' }]];
                return [[]];
            }
            if (sql.includes('INFORMATION_SCHEMA.TABLES')) {
                return [[{ total: 0 }]];
            }
            if (sql.includes('FROM sms_gateway_cola') && sql.includes('COUNT(*)')) {
                return [[{ total: params[0] === 2 ? 3 : 0 }]];
            }
            if (sql.includes('FROM sms_gateway_cola WHERE id = ?')) {
                if (params[0] === 20) return [[{ id: 20, estado: 'ENTREGADO', es_prueba: 0, destinatario_e164: '5512345678' }]];
                if (params[0] === 21) return [[{ id: 21, estado: 'CANCELADO', es_prueba: 1, destinatario_e164: '5512345678' }]];
                return [[]];
            }
            if (sql.includes('INSERT INTO sms_gateway_auditoria')) {
                auditInserts.push(params);
            }
            return [{ affectedRows: 1 }];
        });

        const gwSvc = createSmsGatewayService({ pool });
        const devRes = await gwSvc.eliminarDispositivos([1, 2, 3], 7, '127.0.0.1');
        assert.strictEqual(devRes.eliminados.length, 1);
        assert.strictEqual(devRes.eliminados[0].id, 3);
        assert.strictEqual(devRes.bloqueados.length, 2);
        assert.ok(devRes.bloqueados.some(b => b.id === 1 && b.motivo.includes('ACTIVO')));
        assert.ok(devRes.bloqueados.some(b => b.id === 2 && b.motivo.includes('historial operativo')));

        const colaRes = await gwSvc.eliminarColaMensajes([20, 21], 7, '127.0.0.1');
        assert.strictEqual(colaRes.eliminados.length, 1);
        assert.strictEqual(colaRes.eliminados[0].id, 21);
        assert.strictEqual(colaRes.bloqueados.length, 1);
        assert.strictEqual(colaRes.bloqueados[0].id, 20);
        assert.strictEqual(auditInserts.length, 2);
        assert.strictEqual(auditInserts[0][3], 'DISPOSITIVO_ELIMINADO');
        assert.strictEqual(auditInserts[0][5], '7');
        assert.strictEqual(auditInserts[0][7], '127.0.0.1');
        assert.strictEqual(auditInserts[1][3], 'COLA_PRUEBA_ELIMINADA');
        assert.strictEqual(auditInserts[1][5], '7');
        assert.strictEqual(auditInserts[1][7], '127.0.0.1');

        // Verificar que nunca se ejecutó UPDATE ni DELETE sobre sms_gateway_auditoria
        const audMutaciones = pool.calls.filter(c => typeof c === 'object' && /(UPDATE|DELETE)\s+.*sms_gateway_auditoria/i.test(c.sql));
        assert.strictEqual(audMutaciones.length, 0, 'No debe haber UPDATE ni DELETE sobre sms_gateway_auditoria');
    }

    // 4. Atomicidad: si falla INSERT INTO sms_gateway_auditoria, debe ejecutarse rollback
    {
        const failPool = createMockPool((sql, params) => {
            if (sql.includes('FROM sms_gateway_dispositivos WHERE id = ?')) {
                return [[{ id: 4, device_uuid: 'u4', nombre: 'RollbackTest', estado: 'REVOCADO' }]];
            }
            if (sql.includes('INFORMATION_SCHEMA.TABLES')) return [[{ total: 0 }]];
            if (sql.includes('FROM sms_gateway_cola') && sql.includes('COUNT(*)')) return [[{ total: 0 }]];
            if (sql.includes('INSERT INTO sms_gateway_auditoria')) {
                throw new Error('Simulated audit INSERT failure');
            }
            return [{ affectedRows: 1 }];
        });
        const gwFail = createSmsGatewayService({ pool: failPool });
        await assert.rejects(
            () => gwFail.eliminarDispositivos([4], 7, '127.0.0.1'),
            /Simulated audit INSERT failure/
        );
        assert.ok(failPool.calls.includes('beginTransaction'));
        assert.ok(failPool.calls.includes('rollback'), 'Debe ejecutarse rollback si falla la auditoría');
        assert.ok(!failPool.calls.includes('commit'), 'No debe ejecutarse commit si falla la auditoría');

        // Atomicidad en eliminarColaMensajes
        const failColaPool = createMockPool((sql) => {
            if (sql.includes('FROM sms_gateway_cola WHERE id = ?')) {
                return [[{ id: 22, estado: 'CANCELADO', es_prueba: 1, destinatario_e164: '5512345678' }]];
            }
            if (sql.includes('INSERT INTO sms_gateway_auditoria')) {
                throw new Error('Simulated cola audit INSERT failure');
            }
            return [{ affectedRows: 1 }];
        });
        const gwColaFail = createSmsGatewayService({ pool: failColaPool });
        await assert.rejects(
            () => gwColaFail.eliminarColaMensajes([22], 7, '127.0.0.1'),
            /Simulated cola audit INSERT failure/
        );
        assert.ok(failColaPool.calls.includes('beginTransaction'));
        assert.ok(failColaPool.calls.includes('rollback'), 'Debe ejecutarse rollback en eliminarColaMensajes si falla la auditoría');
        assert.ok(!failColaPool.calls.includes('commit'), 'No debe ejecutarse commit en eliminarColaMensajes si falla la auditoría');

        // Validación directa de registrarAuditoria: rechazar undefined, null, '' y '   '
        for (const badEvt of [undefined, null, '', '   ']) {
            await assert.rejects(
                () => gwFail.registrarAuditoria(null, { eventoTipo: badEvt, actorTipo: 'ADMIN' })
            );
        }
    }

    console.log('✓ test_gateway_qr_ambiente_y_eliminacion.js: todas las aserciones pasaron');
    process.exit(0);
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
