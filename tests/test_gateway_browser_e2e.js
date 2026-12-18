const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');

function createStaticAndMockServer() {
    const server = http.createServer((req, res) => {
        const url = req.url.split('?')[0];
        if (url === '/' || url === '/index.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'));
        }
        if (url === '/admin.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            return res.end(fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8'));
        }
        if (url.endsWith('.js')) {
            const p = path.join(ROOT, url.replace(/^\//, ''));
            if (fs.existsSync(p)) {
                res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
                return res.end(fs.readFileSync(p, 'utf8'));
            }
        }
        if (url.endsWith('.css')) {
            const p = path.join(ROOT, url.replace(/^\//, ''));
            if (fs.existsSync(p)) {
                res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
                return res.end(fs.readFileSync(p, 'utf8'));
            }
        }
        if (url === '/api/auth/status' || url === '/api/auth/me') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                authenticated: true,
                user: { id: 1, nombre: 'Admin', rol: 'admin' }
            }));
        }
        if (url === '/api/admin/notificaciones/gateway/dispositivos') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                success: true,
                dispositivos: [
                    { id: 1, nombre: 'Moto Activo', estado: 'ACTIVO', device_uuid: 'u1', sim_identity_mode: 'ICCID' },
                    { id: 2, nombre: 'Pixel Pendiente', estado: 'PENDIENTE_ENROLAMIENTO', device_uuid: 'u2', sim_identity_mode: 'UNVERIFIED' },
                    { id: 3, nombre: 'Redmi Revocado', estado: 'REVOCADO', device_uuid: 'u3', sim_identity_mode: 'CARD_ID' }
                ]
            }));
        }
        if (url === '/api/admin/notificaciones/gateway/cola') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                success: true,
                registros: [
                    { id: 10, mensaje_uuid: 'm10', destinatario_e164: '+525511111111', estado: 'ENTREGADO', es_prueba: 0, intentos: 1, max_intentos: 3 },
                    { id: 11, mensaje_uuid: 'm11', destinatario_e164: '+525522222222', estado: 'CANCELADO', es_prueba: 1, intentos: 1, max_intentos: 3 },
                    { id: 12, mensaje_uuid: 'm12', destinatario_e164: '+525533333333', estado: 'FALLIDO_PERMANENTE', es_prueba: 1, intentos: 3, max_intentos: 3 }
                ]
            }));
        }
        if (url === '/api/admin/notificaciones/gateway/auditoria') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                success: true,
                registros: [
                    { id: 100, created_at: new Date().toISOString(), evento: 'DISPOSITIVO_ENROLADO', actor_tipo: 'ADMIN', actor_usuario_id: 1, ip: '127.0.0.1', detalle: '{}' }
                ]
            }));
        }
        if (url === '/api/admin/notificaciones/historial') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                success: true,
                registros: [
                    { id: 20, created_at: new Date().toISOString(), evento_codigo: 'REGISTRO', canal: 'sms', destinatario_destino: '+525511111111', es_prueba: 0, estado: 'ENVIADO' },
                    { id: 21, created_at: new Date().toISOString(), evento_codigo: 'PRUEBA', canal: 'sms', destinatario_destino: '+525522222222', es_prueba: 1, estado: 'ENVIADO' },
                    { id: 22, created_at: new Date().toISOString(), evento_codigo: 'PRUEBA', canal: 'email', destinatario_destino: 'a@b.com', es_prueba: 1, estado: 'ERROR' }
                ]
            }));
        }
        if (url.includes('/eliminar-lote') && req.method === 'POST') {
            let body = '';
            req.on('data', c => body += c);
            req.on('end', () => {
                const parsed = JSON.parse(body || '{}');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    success: true,
                    eliminados: (parsed.ids || []).map(id => ({ id })),
                    bloqueados: []
                }));
            });
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

async function run() {
    const server = await createStaticAndMockServer();
    const port = server.address().port;
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') console.log('PAGE CONSOLE ERROR:', msg.text()); });

    await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'domcontentloaded' });

    // Simular permisos de admin y mostrar sección Gateway SMS
    await page.evaluate(async () => {
        window.currentUserPermissions = ['notificaciones.read', 'notificaciones.update', 'notificaciones.logs', 'notificaciones.gateway.read', 'notificaciones.gateway.manage'];
        window.canNotif = () => true;
        window.showConfirm = async () => true;
        window.showModal = (m) => { window.__lastModal = m; };
        let cur = document.getElementById('admin-notif-gateway');
        while (cur && cur !== document.body) {
            cur.classList.remove('hidden');
            cur.style.setProperty('display', 'block', 'important');
            cur = cur.parentElement;
        }
        await window.loadNotificacionesGateway();
    });

    // Verificar Dispositivos Gateway
    assert.strictEqual(await page.locator('#notif-gw-dispositivos-bulk-toolbar').count(), 1, 'Toolbar de Dispositivos Gateway debe existir');
    const dispCheckboxes = await page.locator('#admin-notif-gw-dispositivos-tbody input.notif-row-checkbox').count();
    assert.strictEqual(dispCheckboxes, 3, 'Debe haber 3 casillas en Dispositivos Gateway');

    // Clic en texto del encabezado NO debe seleccionar filas
    await page.locator('#admin-notif-gw-panel-dispositivos thead th').nth(1).dispatchEvent('click');
    const countAfterHeaderClick = await page.locator('#notif-gw-dispositivos-bulk-toolbar .notif-bulk-count').textContent();
    assert.strictEqual(countAfterHeaderClick, 'Seleccionados: 0', 'Clic en encabezado no debe seleccionar filas');

    // Seleccionar fila 2 (Pendiente) y deseleccionar
    const cb2 = page.locator('#admin-notif-gw-dispositivos-tbody input.notif-row-checkbox').nth(1);
    await cb2.evaluate(el => { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); });
    assert.strictEqual(await page.locator('#notif-gw-dispositivos-bulk-toolbar .notif-bulk-count').textContent(), 'Seleccionados: 1');
    await cb2.evaluate(el => { el.checked = false; el.dispatchEvent(new Event('change', { bubbles: true })); });
    assert.strictEqual(await page.locator('#notif-gw-dispositivos-bulk-toolbar .notif-bulk-count').textContent(), 'Seleccionados: 0');

    // Seleccionar todos visibles
    await page.locator('#notif-gw-dispositivos-bulk-toolbar .notif-toolbar-select-all').evaluate(el => { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); });
    assert.strictEqual(await page.locator('#notif-gw-dispositivos-bulk-toolbar .notif-bulk-count').textContent(), 'Seleccionados: 2');

    // Cambiar a subpantalla Cola de Mensajes SMS
    await page.evaluate(() => window.switchGatewaySubTab('cola'));
    assert.strictEqual(await page.locator('#admin-notif-gw-panel-cola').evaluate(el => el.style.display), 'block');
    assert.strictEqual(await page.locator('#admin-notif-gw-panel-dispositivos').evaluate(el => el.style.display), 'none');
    assert.strictEqual(await page.locator('#notif-gw-cola-bulk-toolbar').count(), 1);

    // Verificar Cola de mensajes: real (id=10) protegido, pruebas (id=11,12) seleccionables
    const colaCheckboxes = page.locator('#admin-notif-gw-cola-tbody input.notif-row-checkbox');
    assert.strictEqual(await colaCheckboxes.count(), 3);
    assert.strictEqual(await colaCheckboxes.nth(0).isDisabled(), true, 'Envío real en cola debe estar protegido');
    await page.locator('#notif-gw-cola-bulk-toolbar .notif-toolbar-select-all').evaluate(el => { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); });
    assert.strictEqual(await page.locator('#notif-gw-cola-bulk-toolbar .notif-bulk-count').textContent(), 'Seleccionados: 2');

    // Verificar Auditoría del Gateway (solo lectura y sin 'undefined' en Evento)
    await page.evaluate(() => window.switchGatewaySubTab('auditoria'));
    assert.strictEqual(await page.locator('#admin-notif-gw-panel-auditoria').evaluate(el => el.style.display), 'block');
    const audText = await page.locator('#admin-notif-gw-auditoria-tbody').textContent();
    assert.ok(audText.includes('DISPOSITIVO_ENROLADO'), 'Debe mostrar el evento de auditoría');
    assert.ok(!audText.includes('undefined'), 'No debe mostrar undefined en Auditoría del Gateway');

    // Verificar Auditoría de Envíos (Pruebas y Auditoría)
    await page.evaluate(async () => {
        if (typeof window.loadNotificacionesHistorial === 'function') {
            await window.loadNotificacionesHistorial();
        }
    });
    assert.strictEqual(await page.locator('#notif-historial-bulk-toolbar').count(), 1);
    const histCheckboxes = page.locator('#admin-notif-historial-tbody input.notif-row-checkbox');
    assert.strictEqual(await histCheckboxes.count(), 3);
    assert.strictEqual(await histCheckboxes.nth(0).isDisabled(), true, 'Envío real en Auditoría de Envíos debe estar protegido');
    await page.locator('#notif-historial-bulk-toolbar .notif-toolbar-select-all').evaluate(el => { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); });
    assert.strictEqual(await page.locator('#notif-historial-bulk-toolbar .notif-bulk-count').textContent(), 'Seleccionados: 2');

    await browser.close();
    server.close();
    console.log('✓ test_gateway_browser_e2e.js: todas las aserciones en navegador real pasaron');
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
