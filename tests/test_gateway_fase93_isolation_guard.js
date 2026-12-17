'use strict';
/**
 * Fase 9.3: pruebas del guard de aislamiento (fail-closed) de suites Gateway.
 * NINGUN caso abre una conexion real: los negativos abortan antes de conectar
 * (el guard se evalua sin driver) o usan conexiones falsas en proceso hijo.
 * Nunca se conecta a MySQL80:3306 para "demostrar" el bloqueo.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const GUARD_PATH = JSON.stringify(path.join(__dirname, 'isolationGuard.js'));
const results = [];

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of ['GW_FASE8_DB_PORT', 'GW_FASE81_DB_PORT', 'GW_FASE91_DB_PORT', 'GW_FASE92_DB_PORT', 'DB_PORT', 'DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME', 'GW1N_MYSQL_PORT']) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}
function runChild(code, extraEnv = {}) {
  const r = spawnSync(process.execPath, ['-e', code], {
    cwd: ROOT, env: cleanEnv(extraEnv), encoding: 'utf8', timeout: 120000
  });
  return { status: r.status, out: `${r.stdout || ''}`, err: `${r.stderr || ''}` };
}
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); console.log('PASS ' + name); }
  catch (e) { results.push({ name, ok: false, error: e.message }); console.log('FAIL ' + name + ' :: ' + e.message); }
}

const RESOLVE_SNIPPET = (expr) =>
  `const g = require(${GUARD_PATH}); const p = g.resolveDisposablePort('GW_TEST_DB_PORT', ${expr}); console.log('REACHED_PORT=' + p);`;

check('N1 sin puerto configurado aborta antes de conectar', () => {
  const r = runChild(RESOLVE_SNIPPET('undefined'));
  assert.strictEqual(r.status, 2);
  assert.ok(r.err.includes('no configurado'), r.err);
  assert.ok(!r.out.includes('REACHED_PORT'));
});

check('N2 puerto 3306 aborta antes de abrir conexion', () => {
  const r = runChild(RESOLVE_SNIPPET("'3306'"));
  assert.strictEqual(r.status, 2);
  assert.ok(r.err.includes('3306'), r.err);
  assert.ok(!r.out.includes('REACHED_PORT'));
});

check('N10 variable vacia o en blanco aborta (sin default silencioso)', () => {
  for (const v of ["''", "'   '"]) {
    const r = runChild(RESOLVE_SNIPPET(v));
    assert.strictEqual(r.status, 2, `valor ${v}`);
    assert.ok(!r.out.includes('REACHED_PORT'));
  }
});

const VERIFY_SNIPPET = (rowJson, expectedPort, expectedDb) =>
  `const g = require(${GUARD_PATH}); (async () => {
     const q = async (sql) => { console.log('SQL:' + sql); return ${rowJson}; };
     await g.verifyServerIdentity(q, { expectedPort: ${expectedPort}, expectedDatabase: '${expectedDb}' });
     console.log('VERIFY_OK');
     console.log('WRITE_ATTEMPTED');
   })().catch(e => { console.error('UNEXPECTED', e.message); process.exit(9); });`;

check('N3 puerto distinto del esperado aborta y no escribe', () => {
  const r = runChild(VERIFY_SNIPPET("[{ p: 39999, db: 'idealandia_dev', h: 'x' }]", '33313', 'idealandia_dev'));
  assert.strictEqual(r.status, 2);
  assert.ok(r.err.includes('no coincide'), r.err);
  assert.ok(!r.out.includes('WRITE_ATTEMPTED'));
  assert.ok(!/INSERT|UPDATE|DELETE/i.test(r.out), 'sin SQL de escritura: ' + r.out);
});

check('N4 base de datos incorrecta aborta y no escribe', () => {
  const r = runChild(VERIFY_SNIPPET("[{ p: 33313, db: 'otra_bd', h: 'x' }]", '33313', 'idealandia_dev'));
  assert.strictEqual(r.status, 2);
  assert.ok(r.err.includes('DATABASE()'), r.err);
  assert.ok(!r.out.includes('WRITE_ATTEMPTED'));
});

check('N5 identidad de servidor ausente/incorrecta aborta', () => {
  const r = runChild(VERIFY_SNIPPET("[{ p: 3306, db: 'idealandia_dev', h: 'x' }]", '33313', 'idealandia_dev'));
  assert.strictEqual(r.status, 2);
  assert.ok(!r.out.includes('WRITE_ATTEMPTED'));
});

check('N8 un error de identidad impide cualquier escritura posterior', () => {
  const r = runChild(VERIFY_SNIPPET("[{ p: 1, db: 'nada', h: 'x' }]", '33313', 'idealandia_dev'));
  assert.strictEqual(r.status, 2);
  const sqlLines = r.out.split('\n').filter(l => l.startsWith('SQL:'));
  assert.strictEqual(sqlLines.length, 1);
  assert.ok(sqlLines[0].includes('SELECT @@port'));
});

check('P1 verificacion positiva con identidad correcta', () => {
  const r = runChild(VERIFY_SNIPPET("[{ p: 33313, db: 'idealandia_dev', h: 'ok' }]", '33313', 'idealandia_dev'));
  assert.strictEqual(r.status, 0, r.err);
  assert.ok(r.out.includes('VERIFY_OK'));
  const r2 = runChild(RESOLVE_SNIPPET("'33313'"));
  assert.strictEqual(r2.status, 0);
  assert.ok(r2.out.includes('REACHED_PORT=33313'));
});

check('N6 suite MOCK funciona sin configuracion MySQL y sin conectar', () => {
  const r = spawnSync(process.execPath, ['tests/test_gateway_direct_enroll.js'], {
    cwd: ROOT, env: cleanEnv(), encoding: 'utf8', timeout: 120000
  });
  assert.strictEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(String(r.stdout).includes('PASSED'));
});

check('N7 suite historica 33306 no reconecta a 3306', () => {
  const r = spawnSync(process.execPath, ['tests/test_gateway_dispatch_concurrency_1n.js'], {
    cwd: ROOT, env: cleanEnv(), encoding: 'utf8', timeout: 180000
  });
  const blob = `${r.stdout || ''}\n${r.stderr || ''}`;
  assert.notStrictEqual(r.status, 0, 'debe fallar sin su instancia historica');
  assert.ok(/127\.0\.0\.1:33306/.test(blob), blob.slice(-500));
  assert.ok(!/127\.0\.0\.1:3306(?!\d)/.test(blob), 'jamas debe apuntar a 3306: ' + blob.slice(-500));
});

check('P2 suite de integracion sin env aborta al cargar (exit 2, sin conexion)', () => {
  const r = spawnSync(process.execPath, ['tests/test_gateway_fase8_validacion.js'], {
    cwd: ROOT, env: cleanEnv(), encoding: 'utf8', timeout: 120000
  });
  const blob = `${r.stdout || ''}\n${r.stderr || ''}`;
  assert.strictEqual(r.status, 2, blob.slice(-400));
  assert.ok(blob.includes('ABORTADO AISLAMIENTO'));
  assert.ok(!blob.includes('ECONNREFUSED'), 'no debe haber intentado conectar');
});

check('N9 sin fallback silencioso a 3306 en suites parcheadas', () => {
  const files = [
    'test_sms_gateway_cardid_c1_c4.js',
    'test_gateway_fase8_validacion.js',
    'test_gateway_fase81_observabilidad.js',
    'test_gateway_fase91_r1r2.js',
    'test_gateway_fase92_enrolamiento_durable.js'
  ];
  for (const f of files) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
    assert.ok(src.includes('isolationGuard'), `${f} no usa el guard`);
    assert.ok(src.includes('resolveDisposablePort'), `${f} no resuelve puerto fail-closed`);
    assert.ok(!/\|\|\s*3306/.test(src), `${f} conserva fallback a 3306`);
    assert.ok(!/DB_PORT\s*\|\|\s*'3306'/.test(src), `${f} conserva default 3306`);
  }
  const f8 = fs.readFileSync(path.join(__dirname, 'test_gateway_fase8_validacion.js'), 'utf8');
  assert.ok(!f8.includes('|| 33308'), 'Fase 8 conserva default estatico');
});

const passed = results.filter(r => r.ok).length;
console.log(`FASE93_GUARD_RESULT ${passed}/${results.length}`);
process.exit(passed === results.length ? 0 : 1);
