const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');

async function runTests() {
    const adminSrc = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');

    const dom = new JSDOM(`<!DOCTYPE html><html><body>
        <div id="gw-dispositivos-wrap">
            <table>
                <thead><tr><th>ID</th><th>Nombre</th><th>Estado</th><th>SIM</th><th>Último</th><th>Acciones</th></tr></thead>
                <tbody id="admin-notif-gw-dispositivos-tbody"></tbody>
            </table>
        </div>
        <div id="gw-cola-wrap">
            <table>
                <thead><tr><th>ID</th><th>Mensaje</th><th>Estado</th><th>Disp</th><th>Intentos</th><th>Error</th><th>Acciones</th></tr></thead>
                <tbody id="admin-notif-gw-cola-tbody"></tbody>
            </table>
        </div>
    </body></html>`, { url: 'http://localhost:3000/admin', runScripts: 'dangerously' });

    const { window } = dom;
    global.window = window;
    global.document = window.document;

    // Extraer initNotifTableBulkDelete desde admin.js
    const startIdx = adminSrc.indexOf('function initNotifTableBulkDelete(');
    const endIdx = adminSrc.indexOf('async function loadNotificacionesPlantillas()');
    assert.ok(startIdx !== -1 && endIdx !== -1, 'Debe existir initNotifTableBulkDelete en admin.js');
    const helperCode = adminSrc.slice(startIdx, endIdx);

    const confirms = [];
    const modals = [];
    const fetches = [];
    window.STANDARD_UNAUTHORIZED_MESSAGE = 'No autorizado';
    window.showConfirm = async (msg) => { confirms.push(msg); return true; };
    window.showModal = (msg) => { modals.push(msg); };
    window.createAdminActionButton = ({ title, disabled, onClick }) => {
        const btn = window.document.createElement('button');
        btn.type = 'button';
        btn.title = title || '';
        btn.disabled = Boolean(disabled);
        btn.className = 'admin-action-btn-delete';
        btn.addEventListener('click', onClick);
        return btn;
    };
    window.fetch = async (url, opts) => {
        fetches.push({ url, opts });
        return {
            ok: true,
            json: async () => ({
                success: true,
                eliminados: [{ id: 2 }, { id: 3 }],
                bloqueados: []
            })
        };
    };

    window.eval(helperCode);

    // 1. Probar tabla de Dispositivos Gateway
    const dispTbody = window.document.getElementById('admin-notif-gw-dispositivos-tbody');
    const dispRows = [
        { id: 1, nombre: 'Activo', estado: 'ACTIVO' },
        { id: 2, nombre: 'Pendiente', estado: 'PENDIENTE_ENROLAMIENTO' },
        { id: 3, nombre: 'Revocado', estado: 'REVOCADO' }
    ];
    dispRows.forEach(d => {
        const tr = window.document.createElement('tr');
        tr.innerHTML = `<td>${d.id}</td><td>${d.nombre}</td><td>${d.estado}</td><td>-</td><td>-</td><td></td>`;
        dispTbody.appendChild(tr);
    });

    let reloadedDisp = 0;
    window.initNotifTableBulkDelete({
        tableSelector: '#admin-notif-gw-dispositivos-tbody',
        toolbarId: 'notif-gw-dispositivos-bulk-toolbar',
        rows: dispRows,
        getId: d => Number(d.id),
        isDeletable: d => d.estado !== 'ACTIVO',
        getProtectedReason: () => 'Dispositivo ACTIVO protegido.',
        getLabel: d => `dispositivo ${d.nombre}`,
        dependencyNote: 'Dependencias dispositivos.',
        endpointSingle: id => `/api/admin/notificaciones/gateway/dispositivos/${id}`,
        endpointBulk: '/api/admin/notificaciones/gateway/dispositivos/eliminar-lote',
        canDelete: true,
        onDeleted: async () => { reloadedDisp++; }
    });

    const dispToolbar = window.document.getElementById('notif-gw-dispositivos-bulk-toolbar');
    assert.ok(dispToolbar, 'Debe renderizarse la barra de eliminación múltiple en Dispositivos Gateway');
    const dispCheckboxes = dispTbody.querySelectorAll('input.notif-row-checkbox');
    assert.strictEqual(dispCheckboxes.length, 3);
    assert.strictEqual(dispCheckboxes[0].disabled, true, 'Dispositivo ACTIVO debe tener checkbox deshabilitado');
    assert.strictEqual(dispCheckboxes[1].disabled, false, 'Dispositivo PENDIENTE debe ser seleccionable');
    assert.strictEqual(dispCheckboxes[2].disabled, false, 'Dispositivo REVOCADO debe ser seleccionable');

    // Seleccionar todos visibles
    const dispSelectAll = dispToolbar.querySelector('.notif-toolbar-select-all');
    dispSelectAll.checked = true;
    dispSelectAll.dispatchEvent(new window.Event('change'));
    assert.strictEqual(dispToolbar.querySelector('.notif-bulk-count').textContent, 'Seleccionados: 2');
    const dispBulkBtn = dispToolbar.querySelector('.notif-bulk-delete-btn');
    assert.strictEqual(dispBulkBtn.disabled, false);

    dispBulkBtn.click();
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(confirms.length, 1);
    assert.strictEqual(fetches[0].url, '/api/admin/notificaciones/gateway/dispositivos/eliminar-lote');
    assert.deepStrictEqual(JSON.parse(fetches[0].opts.body), { ids: [2, 3] });
    assert.strictEqual(reloadedDisp, 1);

    // 2. Probar tabla de Cola de mensajes Gateway
    const colaTbody = window.document.getElementById('admin-notif-gw-cola-tbody');
    const colaRows = [
        { id: 10, estado: 'ENTREGADO', es_prueba: 0 },
        { id: 11, estado: 'CANCELADO', es_prueba: 1 },
        { id: 12, estado: 'FALLIDO_PERMANENTE', es_prueba: 1 }
    ];
    colaRows.forEach(c => {
        const tr = window.document.createElement('tr');
        tr.innerHTML = `<td>${c.id}</td><td>msg</td><td>${c.estado}</td><td>-</td><td>1/3</td><td>-</td><td></td>`;
        colaTbody.appendChild(tr);
    });

    window.initNotifTableBulkDelete({
        tableSelector: '#admin-notif-gw-cola-tbody',
        toolbarId: 'notif-gw-cola-bulk-toolbar',
        rows: colaRows,
        getId: c => Number(c.id),
        isDeletable: c => Number(c.es_prueba) === 1 && !['EN_PROCESO', 'ASIGNADO'].includes(c.estado),
        getProtectedReason: () => 'Envío real protegido.',
        getLabel: c => `mensaje #${c.id}`,
        dependencyNote: 'Dependencias cola.',
        endpointSingle: id => `/api/admin/notificaciones/gateway/cola/${id}`,
        endpointBulk: '/api/admin/notificaciones/gateway/cola/eliminar-lote',
        canDelete: true,
        onDeleted: async () => {}
    });

    const colaToolbar = window.document.getElementById('notif-gw-cola-bulk-toolbar');
    assert.ok(colaToolbar, 'Debe renderizarse la barra de eliminación múltiple en Cola Gateway');
    const colaCheckboxes = colaTbody.querySelectorAll('input.notif-row-checkbox');
    assert.strictEqual(colaCheckboxes[0].disabled, true, 'Envío real (es_prueba=0) debe estar protegido');
    assert.strictEqual(colaCheckboxes[1].disabled, false, 'Envío de prueba debe ser seleccionable');
    assert.strictEqual(colaCheckboxes[2].disabled, false, 'Envío de prueba fallido debe ser seleccionable');

    console.log('✓ test_gateway_ui_eliminacion.js: todas las aserciones pasaron');
    process.exit(0);
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
