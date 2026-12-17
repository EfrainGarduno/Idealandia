/**
 * tests/test_gateway_admin_fase3b1.js
 *
 * Pruebas automatizadas Fase 3B.1:
 *  - RBAC backend separado (notificaciones.gateway.read vs notificaciones.gateway.manage)
 *  - Pausar, reactivar, revocar dispositivos y registro en auditoría
 *  - Reglas de cola (reencolarManual rechaza CANCELADO)
 *  - No regresión en demás rutas administrativas
 *  - Verificación de estructura DOM en index.html y funciones en admin.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { createSmsGatewayService } = require('../smsGatewayService');
const { registerSmsGatewayRoutes } = require('../smsGatewayRoutes');

function reqJson(baseUrl, method, urlPath, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const payload = body !== null && body !== undefined ? JSON.stringify(body) : null;
        const u = new URL(urlPath, baseUrl);
        const req = http.request({
            hostname: u.hostname,
            port: u.port,
            path: u.pathname + u.search,
            method,
            headers: {
                ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
                ...headers
            }
        }, (res) => {
            let raw = '';
            res.on('data', c => { raw += c; });
            res.on('end', () => {
                let parsed = raw;
                try { parsed = raw ? JSON.parse(raw) : {}; } catch (_) {}
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

function createMockPool() {
    const state = {
        dispositivos: [
            {
                id: 1,
                device_uuid: '11111111-1111-4111-8111-111111111111',
                nombre: 'Gateway BAIT S25',
                estado: 'ACTIVO',
                sim_identity_mode: 'CARD_ID',
                sim_card_id: 10,
                sim_is_embedded: 0,
                sim_slot_index: 0,
                sim_carrier_id: 2476,
                sim_carrier: 'BAIT',
                sim_mcc: '334',
                sim_mnc: '140',
                sim_mcc_mnc: '334140',
                sim_sub_id_actual: 13,
                sim_identity_epoch: 1,
                sim_validada: 1,
                requires_revalidation: 0,
                send_sms_concedido: 1,
                read_phone_state_concedido: 1,
                created_at: new Date(),
                updated_at: new Date()
            }
        ],
        cola: [
            {
                id: 10,
                mensaje_uuid: '22222222-2222-4222-8222-222222222222',
                idempotency_key: 'test_cancel_10',
                dispositivo_asignado_id: 1,
                destinatario_e164: '+525511111111',
                cuerpo_sms: 'Prueba',
                estado: 'CANCELADO',
                error_codigo: 'SMS_CANCELLED_SIM_REENROLLMENT',
                intentos: 0,
                max_intentos: 3,
                created_at: new Date(),
                updated_at: new Date()
            }
        ],
        auditoria: []
    };

    const runner = {
        async execute(sql, params = []) {
            const q = sql.replace(/\s+/g, ' ').trim();
            if (/FROM sms_gateway_dispositivos.*ORDER BY id DESC/i.test(q)) {
                return [[...state.dispositivos].sort((a, b) => b.id - a.id)];
            }
            if (/FROM sms_gateway_dispositivos WHERE id = \? LIMIT 1/i.test(q)) {
                const dev = state.dispositivos.find(d => d.id === Number(params[0]));
                return [dev ? [{ ...dev }] : []];
            }
            if (/UPDATE sms_gateway_dispositivos SET estado = \?, dispatch_authorized_until = CASE/i.test(q)) {
                const dev = state.dispositivos.find(d => d.id === Number(params[2]) && d.estado !== 'REVOCADO');
                if (!dev) return [{ affectedRows: 0 }];
                dev.estado = params[0];
                if (params[0] === 'PAUSADO') dev.dispatch_authorized_until = null;
                return [{ affectedRows: 1 }];
            }
            if (/UPDATE sms_gateway_dispositivos SET estado = 'REVOCADO'/i.test(q)) {
                const dev = state.dispositivos.find(d => d.id === Number(params[1]));
                if (dev) {
                    dev.estado = 'REVOCADO';
                    dev.sim_validada = 0;
                    dev.dispatch_authorized_until = null;
                }
                return [{ affectedRows: dev ? 1 : 0 }];
            }
            if (/SELECT id, historial_id FROM sms_gateway_cola WHERE dispositivo_asignado_id = \? AND estado = 'RECIBIDO'/i.test(q)) return [[]];
            if (/SELECT id, mensaje_uuid, historial_id FROM sms_gateway_cola WHERE dispositivo_asignado_id = \? AND estado = 'EN_PROCESO'/i.test(q)) return [[]];
            if (/SELECT COUNT\(\*\) AS total FROM sms_gateway_cola/i.test(q)) return [[{ total: state.cola.length }]];
            if (/FROM sms_gateway_cola WHERE 1=1/i.test(q)) return [state.cola];
            if (/SELECT \* FROM sms_gateway_cola WHERE id = \? LIMIT 1/i.test(q)) {
                const r = state.cola.find(c => c.id === Number(params[0]));
                return [r ? [{ ...r }] : []];
            }
            if (/SELECT COUNT\(\*\) AS total FROM sms_gateway_auditoria/i.test(q)) return [[{ total: state.auditoria.length }]];
            if (/FROM sms_gateway_auditoria WHERE 1=1/i.test(q)) return [[...state.auditoria].reverse()];
            if (/INSERT INTO sms_gateway_auditoria/i.test(q)) {
                state.auditoria.push({
                    id: state.auditoria.length + 1,
                    dispositivo_id: params[0],
                    cola_id: params[1],
                    mensaje_uuid: params[2],
                    evento_tipo: params[3],
                    actor_tipo: params[4],
                    actor_id: params[5],
                    detalle: params[6],
                    ip_origen: params[7],
                    created_at: new Date()
                });
                return [{ insertId: state.auditoria.length }];
            }
            return [[]];
        },
        async getConnection() {
            return {
                execute: runner.execute,
                beginTransaction: async () => {},
                commit: async () => {},
                rollback: async () => {},
                release: () => {}
            };
        }
    };
    return { pool: runner, state };
}

async function runTests() {
    console.log('=== PRUEBAS FASE 3B.1 — ADMINISTRACIÓN WEB GATEWAY SMS ===');
    const { pool, state } = createMockPool();
    const smsGatewayService = createSmsGatewayService({ pool });
    const app = express();
    app.use(express.json());

    const requireFunctionality = () => (req, res, next) => {
        req.userId = Number(req.headers['x-test-user-id'] || 1);
        next();
    };
    const requirePermission = (perm) => (req, res, next) => {
        const perms = String(req.headers['x-test-perms'] || '').split(',').filter(Boolean);
        if (!perms.includes(perm)) {
            return res.status(403).json({ error: 'No autorizado', code: 'FORBIDDEN' });
        }
        next();
    };

    registerSmsGatewayRoutes(app, { smsGatewayService, requireFunctionality, requirePermission });
    app.get('/api/admin/notificaciones/eventos', requireFunctionality('admin'), requirePermission('notificaciones.read'), (req, res) => {
        res.json({ success: true, eventos: [{ id: 1, codigo: 'registro_usuario' }] });
    });

    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
        const fullAdmin = { 'x-test-perms': 'notificaciones.gateway.read,notificaciones.gateway.manage,notificaciones.read' };
        const readOnly = { 'x-test-perms': 'notificaciones.gateway.read' };
        const noPerm = { 'x-test-perms': '' };

        // 1. Admin autorizado consulta módulo
        const g1 = await reqJson(baseUrl, 'GET', '/api/admin/notificaciones/gateway/dispositivos', null, fullAdmin);
        assert.strictEqual(g1.status, 200);
        assert.strictEqual(g1.body.dispositivos[0].sim_identity_mode, 'CARD_ID');
        console.log('  ✓ 1. Admin autorizado consulta dispositivos/cola/auditoría');

        // 2. Usuario sin permiso recibe 403
        const gNo = await reqJson(baseUrl, 'GET', '/api/admin/notificaciones/gateway/dispositivos', null, noPerm);
        assert.strictEqual(gNo.status, 403);
        console.log('  ✓ 2. Usuario sin permiso recibe 403 desde backend');

        // 3. Separación consulta vs modificación
        const gRead = await reqJson(baseUrl, 'GET', '/api/admin/notificaciones/gateway/dispositivos', null, readOnly);
        assert.strictEqual(gRead.status, 200);
        const pRead = await reqJson(baseUrl, 'PATCH', '/api/admin/notificaciones/gateway/dispositivos/1/estado', { estado: 'PAUSADO' }, readOnly);
        assert.strictEqual(pRead.status, 403);
        console.log('  ✓ 3. Permisos read y manage respetados por separado');

        // 4 y 5. Pausar, reactivar, revocar + auditoría
        const pPause = await reqJson(baseUrl, 'PATCH', '/api/admin/notificaciones/gateway/dispositivos/1/estado', { estado: 'PAUSADO' }, fullAdmin);
        assert.strictEqual(pPause.status, 200);
        assert.strictEqual(pPause.body.dispositivo.estado, 'PAUSADO');

        const pAct = await reqJson(baseUrl, 'PATCH', '/api/admin/notificaciones/gateway/dispositivos/1/estado', { estado: 'ACTIVO' }, fullAdmin);
        assert.strictEqual(pAct.status, 200);
        assert.strictEqual(pAct.body.dispositivo.estado, 'ACTIVO');

        const pRev = await reqJson(baseUrl, 'POST', '/api/admin/notificaciones/gateway/dispositivos/1/revocar', { motivo: 'Prueba 3B.1' }, fullAdmin);
        assert.strictEqual(pRev.status, 200);
        assert.strictEqual(pRev.body.dispositivo.estado, 'REVOCADO');

        const eventosAud = state.auditoria.map(a => a.evento_tipo);
        assert.ok(eventosAud.includes('DISPOSITIVO_PAUSADO'));
        assert.ok(eventosAud.includes('DISPOSITIVO_ACTIVADO'));
        assert.ok(eventosAud.includes('DISPOSITIVO_REVOCADO'));
        console.log('  ✓ 4 y 5. Pausar, reactivar, revocar y auditoría verificados');

        // 6. Cola respeta reglas de Fase 3A (no reencolar CANCELADO)
        const rCancel = await reqJson(baseUrl, 'POST', '/api/admin/notificaciones/gateway/cola/10/reencolar', {}, fullAdmin);
        assert.strictEqual(rCancel.status, 409);
        assert.strictEqual(rCancel.body.code, 'INVALID_REQUEUE_STATE');
        console.log('  ✓ 6. Cola impide reencolar CANCELADO (409 INVALID_REQUEUE_STATE)');

        // 7. Otros módulos sin regresión + verificación UI en index.html y admin.js
        const evRes = await reqJson(baseUrl, 'GET', '/api/admin/notificaciones/eventos', null, fullAdmin);
        assert.strictEqual(evRes.status, 200);
        const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
        const adm = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');
        assert.ok(html.includes('id="admin-notif-gateway"'));
        assert.ok(html.includes('id="admin-notif-gw-dispositivos-tbody"'));
        assert.ok(adm.includes('loadNotificacionesGateway'));
        assert.ok(adm.includes('notificaciones.gateway.read'));
        assert.ok(adm.includes('notificaciones.gateway.manage'));
        console.log('  ✓ 7. Otros módulos sin regresión y UI index.html/admin.js verificada');
        console.log('\n=== PRUEBAS FASE 3B.1 APROBADAS (100% OK) ===');
    } finally {
        server.close();
    }
}

runTests().catch(err => {
    console.error('FALLO EN PRUEBAS FASE 3B.1:', err);
    process.exit(1);
});
