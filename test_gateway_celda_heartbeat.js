// C-1: celda Despacho / Heartbeat de dispositivos Gateway (admin.js).
// Carga, con jsdom, las funciones REALES extraidas de admin.js (escapeHTML,
// formatNotifFecha, formatGwEstadoBadge, loadGatewayDispositivos y helpers de
// botones) y las ejecuta contra un tbody en memoria con fetch simulado.
// No requiere servidor, backend ni datos reales.

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const assert = require('assert');

const ADMIN_JS = path.join(__dirname, 'admin.js');
const src = fs.readFileSync(ADMIN_JS, 'utf8');

function extractFunction(name) {
    const start = src.indexOf(`function ${name}(`);
    assert(start >= 0, `no se encontro function ${name} en admin.js`);
    const rest = src.slice(start);
    const nextFn = rest.slice(1).search(/\n(async )?function \w+\(/);
    assert(nextFn > 0, `no se pudo delimitar function ${name}`);
    return rest.slice(0, nextFn + 1);
}

function extractAsyncFunction(name) {
    const start = src.indexOf(`async function ${name}(`);
    assert(start >= 0, `no se encontro async function ${name} en admin.js`);
    const rest = src.slice(start);
    const nextFn = rest.slice(1).search(/\n(async )?function \w+\(/);
    assert(nextFn > 0, `no se pudo delimitar async function ${name}`);
    return rest.slice(0, nextFn + 1);
}

const extracted = [
    extractFunction('escapeHTML'),
    extractFunction('createAdminActionButton'),
    extractFunction('createAdminActionsGroup'),
    extractFunction('handleAdminError'),
    extractFunction('canNotif'),
    extractFunction('formatNotifFecha'),
    extractFunction('formatGwEstadoBadge'),
    extractAsyncFunction('loadGatewayDispositivos'),
].join('\n');

const dom = new JSDOM(
    '<!DOCTYPE html><body><table><tbody id="admin-notif-gw-dispositivos-tbody"></tbody></table></body>',
    { runScripts: 'dangerously', url: 'http://localhost/' }
);
const { window } = dom;
window.userAdminPermissions = new Set([
    'notificaciones.gateway.read',
    'notificaciones.gateway.manage',
]);
window.eval(extracted);

const tbody = window.document.getElementById('admin-notif-gw-dispositivos-tbody');

function setFetch(dispositivos) {
    window.fetch = async () => ({
        ok: true,
        json: async () => ({ dispositivos }),
    });
}

function gatewayCell() {
    const row = tbody.querySelector('tr');
    assert(row, 'debe existir una fila renderizada');
    const cells = row.querySelectorAll('td');
    assert.strictEqual(cells.length, 5, 'la fila debe tener 5 celdas');
    return cells[3]; // Despacho / Heartbeat
}

async function testFullDeviceMarkupIsNotEscaped() {
    tbody.innerHTML = '';
    setFetch([{
        id: 99,
        nombre: 'Gateway de prueba',
        device_uuid: 'uuid-prueba-99',
        modelo: 'ModeloX',
        android_version: '17',
        estado: 'ACTIVO',
        sim_identity_mode: 'ICCID_HASH',
        sim_validada: 1,
        sim_identity_epoch: 4,
        sim_carrier: 'BAIT',
        sim_card_id: 12345,
        sim_sub_id_actual: 2,
        sim_slot_index: 0,
        requires_revalidation: 0,
        send_sms_concedido: 1,
        auth_generation: 3,
        despachos_comprometidos_activos: 2,
        estado_revocacion: null,
        dispatch_authorized_until: '2030-01-01T00:00:00.000Z',
        ultimo_heartbeat_at: '2030-01-01T12:00:00.000Z',
    }]);
    await window.loadGatewayDispositivos();

    const cell = gatewayCell();
    const html = cell.innerHTML;
    const text = cell.textContent;

    // El markup confiable se renderiza como HTML, no como texto literal.
    assert(!html.includes('&lt;span'), 'no debe verse HTML escapado en la celda');
    assert(!text.includes('<span'), 'el texto no debe contener etiquetas literales');
    const permSpan = Array.from(cell.querySelectorAll('span'))
        .find((s) => s.textContent.includes('Permiso concedido'));
    assert(permSpan, 'debe existir el span real de "Permiso concedido"');
    assert(text.includes('Gen 3'), 'debe mostrar la generacion de autorizacion');
    assert(text.includes('COMMITTED activos: 2'), 'debe mostrar COMMITTED activos');
    assert(text.includes('Heartbeat:'), 'debe mostrar la etiqueta Heartbeat');
    assert(text.includes('Autorizado hasta:'), 'debe mostrar la autorizacion vigente');
    console.log('PASS celda completa: markup renderizado, permiso/gen/COMMITTED/heartbeat visibles');
}

async function testNullFieldsDoNotBreakCell() {
    tbody.innerHTML = '';
    setFetch([{
        id: 100,
        nombre: 'Gateway sin datos',
        device_uuid: 'uuid-prueba-100',
        estado: 'ACTIVO',
        sim_validada: 0,
        requires_revalidation: 0,
        send_sms_concedido: 0,
        // auth_generation, despachos_comprometidos_activos, estado_revocacion,
        // dispatch_authorized_until y ultimo_heartbeat_at ausentes (undefined).
    }]);
    await window.loadGatewayDispositivos();

    const cell = gatewayCell();
    const text = cell.textContent;
    assert(text.includes('Permiso revocado'), 'permiso 0 debe mostrarse revocado');
    assert(text.includes('Sin autorizacion vigente') || text.includes('Sin autorización vigente'),
        'sin ventana de autorizacion debe indicarlo');
    assert(text.includes('Sin heartbeat'), 'sin heartbeat debe indicarlo');
    assert(!text.includes('undefined'), 'no debe aparecer "undefined"');
    assert(!/null/.test(text), 'no debe aparecer "null"');
    console.log('PASS campos nulos/ausentes: celda estable sin undefined/null');
}

async function testDynamicValuesAreEscapedNoXss() {
    tbody.innerHTML = '';
    const evilNombre = '<img src=x onerror="window.__pwned=1">';
    const evilRevocacion = '<script>window.__pwned=2</script>';
    const evilCard = '<b onmouseover="window.__pwned=3">7</b>';
    const evilHeartbeat = '<img src=y onerror="window.__pwned=4">';
    setFetch([{
        id: 101,
        nombre: evilNombre,
        device_uuid: 'uuid-prueba-101',
        modelo: '<svg onload="window.__pwned=5"></svg>',
        estado: 'ACTIVO',
        sim_validada: 1,
        sim_card_id: evilCard,
        send_sms_concedido: 1,
        auth_generation: 1,
        despachos_comprometidos_activos: 0,
        estado_revocacion: evilRevocacion,
        dispatch_authorized_until: null,
        ultimo_heartbeat_at: evilHeartbeat,
    }]);
    await window.loadGatewayDispositivos();

    assert.strictEqual(window.__pwned, undefined, 'ningun payload debe ejecutarse');
    assert.strictEqual(tbody.querySelector('img'), null, 'no debe crearse ningun <img>');
    assert.strictEqual(tbody.querySelector('script'), null, 'no debe crearse ningun <script>');
    assert.strictEqual(tbody.querySelector('svg'), null, 'no debe crearse ningun <svg>');

    const text = tbody.textContent;
    assert(text.includes(evilNombre), 'el nombre debe verse como texto escapado');
    assert(text.includes(evilRevocacion), 'estado_revocacion debe verse como texto escapado');
    assert(text.includes(evilCard), 'sim_card_id debe verse como texto escapado');
    // ultimo_heartbeat_at pasa por formatNotifFecha: una cadena no-fecha con
    // < > se escapa ahi mismo; en este caso el payload ni siquiera crea un
    // elemento. Lo invariante: no hay <img> y nada se ejecuto (asserts arriba).
    assert(!gatewayCell().textContent.includes('<img'), 'el heartbeat no debe inyectar markup');
    assert(gatewayCell().textContent.includes('Heartbeat:'), 'la etiqueta Heartbeat sigue presente');

    // El markup confiable sigue renderizandose (span de permiso real).
    const cell = gatewayCell();
    assert(Array.from(cell.querySelectorAll('span'))
        .some((s) => s.textContent.includes('Permiso concedido')),
        'el span confiable de permiso debe seguir siendo markup real');
    console.log('PASS XSS: valores dinamicos escapados, payloads inertes, markup confiable intacto');
}

(async () => {
    try {
        await testFullDeviceMarkupIsNotEscaped();
        await testNullFieldsDoNotBreakCell();
        await testDynamicValuesAreEscapedNoXss();
        console.log('C-1 OK: las 3 verificaciones de la celda Despacho/Heartbeat pasaron.');
    } catch (err) {
        console.error('C-1 FAIL:', err && err.message ? err.message : err);
        process.exit(1);
    } finally {
        window.close();
    }
})();
