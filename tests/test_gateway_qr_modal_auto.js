const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');

async function runTests() {
    const qrcodeSrc = fs.readFileSync(path.join(ROOT, 'public/js/qrcode-generator.js'), 'utf8');
    const adminSrc = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');

    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        url: 'https://idealandia.test/',
        runScripts: 'dangerously'
    });
    const { window } = dom;
    global.window = window;
    global.document = window.document;

    // Cargar qrcode-generator localmente
    window.eval(qrcodeSrc);
    assert.strictEqual(typeof window.qrcode, 'function', 'qrcode-generator debe exponerse en window.qrcode');

    // Extraer únicamente las funciones del modal QR desde admin.js para probarlas aisladas
    const startIdx = adminSrc.indexOf('let gwEnrollPollingTimer = null;');
    const endIdx = adminSrc.indexOf('async function crearGatewayDispositivo()');
    assert.ok(startIdx !== -1 && endIdx !== -1, 'Deben existir las funciones del modal QR en admin.js');
    const qrModalCode = adminSrc.slice(startIdx, endIdx);

    let loadCalled = 0;
    window.loadNotificacionesGateway = async () => { loadCalled++; };
    window.fetch = async () => ({
        ok: true,
        json: async () => ({
            dispositivos: [{ id: 49, device_uuid: 'uuid-test-49', estado: 'ACTIVO' }]
        })
    });

    window.eval(qrModalCode);

    // 1. Verificar generación local de QR con payload válido
    const futureExp = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    window.mostrarGwEnrollQrModal({
        payloadObj: {
            api_base_url: 'https://idealandia.test',
            device_uuid: 'uuid-test-49',
            enrollment_token: 'tok_secret_123'
        },
        deviceId: 49,
        deviceName: 'Gateway #49',
        expiresAt: futureExp
    });

    const overlay = window.document.getElementById('gw-enroll-qr-modal-overlay');
    assert.ok(overlay, 'Debe mostrarse el modal QR');
    const svg = overlay.querySelector('#gw-enroll-qr-code svg');
    assert.ok(svg, 'Debe generarse el código QR en SVG localmente');
    assert.ok(overlay.textContent.includes('Escanea este código con la APK de Idealandia'), 'Debe mostrar instrucción para APK');
    assert.ok(overlay.textContent.includes('Gateway #49'), 'Debe mostrar nombre del dispositivo');
    assert.ok(overlay.textContent.includes('Vigencia restante:'), 'Debe mostrar tiempo restante');

    // 2. Verificar cierre y limpieza de datos sensibles
    const closeBtn = overlay.querySelector('#gw-enroll-qr-close-btn');
    closeBtn.click();
    assert.strictEqual(window.document.getElementById('gw-enroll-qr-modal-overlay'), null, 'Al cerrar debe eliminarse el modal del DOM');

    // 3. Verificar expiración de token
    const pastExp = new Date(Date.now() - 5000).toISOString();
    window.mostrarGwEnrollQrModal({
        payloadObj: {
            api_base_url: 'https://idealandia.test',
            device_uuid: 'uuid-test-49',
            enrollment_token: 'tok_expired'
        },
        deviceId: 49,
        deviceName: 'Gateway #49',
        expiresAt: pastExp
    });
    const expiredOverlay = window.document.getElementById('gw-enroll-qr-modal-overlay');
    assert.ok(expiredOverlay.textContent.includes('expirado'), 'Debe indicar claramente que el QR expiró');
    assert.strictEqual(expiredOverlay.querySelector('#gw-enroll-qr-code svg'), null, 'No debe mantener el QR activo tras expirar');
    expiredOverlay.querySelector('#gw-enroll-qr-close-btn').click();

    console.log('✓ test_gateway_qr_modal_auto.js: todas las aserciones pasaron');
    process.exit(0);
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
