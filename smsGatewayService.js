/**
 * smsGatewayService.js
 *
 * Servicio backend del Gateway SMS Android para Idealandia (Fase 3A).
 *
 * Responsabilidades:
 *  - Gestión e identidad de dispositivos Gateway (tokens opacos de 256 bits + SHA-256).
 *  - Autenticación de dispositivos completamente independiente de JWT de usuarios.
 *  - Validación estricta de huella SIM física (ICCID obligatorio para verificación inequívoca).
 *  - Cola persistente con idempotencia, reclamo atómico por lease, ACK en línea obligatorio,
 *    autorización de despacho de duración limitada y manejo seguro de UNCERTAIN_DISPATCH.
 *  - Sincronización de estado con `notificaciones_historial` y bitácora `sms_gateway_auditoria`.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { normalizeRecipientDestination, createServiceError } = require('./notificacionesService');
const { sanitizeProviderDetail } = require('./notificacionesProviders');

const DEVICE_ESTADOS = Object.freeze(['PENDIENTE_ENROLAMIENTO', 'ACTIVO', 'PAUSADO', 'REVOCADO']);
const COLA_ESTADOS = Object.freeze([
    'PENDIENTE',
    'RECIBIDO',
    'EN_PROCESO',
    'ENVIADO',
    'ENTREGADO',
    'UNCERTAIN_DISPATCH',
    'ERROR',
    'EXPIRADO',
    'CANCELADO'
]);

const DEFAULT_ENROLLMENT_TTL_MS = 10 * 60 * 1000;
// F10.4/A2: el enrolamiento en dos fases (secreto pendiente en
// sms_gateway_enrolamientos_pendientes, migracion 006) queda RETIRADO como
// arquitectura vigente. El enrolamiento directo es el unico camino: el
// secreto definitivo se persiste en la misma transaccion del enrolamiento.
// La tabla 006 puede existir en BDs ya migradas como vestigio inerte, sin
// dependencia funcional alguna (ningun SQL del servicio la referencia).
// F10.3/E (H-08.1): único concepto TTL de despacho. Este valor gobierna la
// ventana dispatch_authorized_until y (por defecto) la expiración real del
// token ISSUED emitido por prepararAutorizacionDespacho; dispatch_ttl_ms
// emitido al cliente coincide con esa expiración. No reintroducir un TTL
// fijo separado para el token.
const DEFAULT_DISPATCH_TTL_MS = 60 * 1000;
const DEFAULT_LEASE_TTL_MS = 60 * 1000;
const DEFAULT_EN_PROCESO_LEASE_TTL_MS = 120 * 1000;
const DEFAULT_MESSAGE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_INTENTOS = 3;
const DEFAULT_PULL_SCAN_WINDOW_MULTIPLIER = 4;
const DEFAULT_PULL_MIN_WINDOW = 20;
const DEFAULT_PULL_MAX_ROUNDS = 5;
const DEFAULT_PULL_MAX_EXAMINED = 200;

function msToSeconds(ms, minSec = 10) {
    const parsed = Number(ms);
    if (!Number.isFinite(parsed) || parsed <= 0) return minSec;
    return Math.max(Math.ceil(parsed / 1000), minSec);
}

const LOOPBACK_IP_ADDRESSES = new Set(['127.0.0.1', '::1', 'localhost']);

function isLoopbackIp(value) {
    if (typeof value !== 'string') return false;
    let v = value.trim().toLowerCase();
    if (!v) return false;
    if (v.startsWith('[')) {
        const end = v.indexOf(']');
        if (end > 0) v = v.slice(1, end);
    } else if (v !== '::1' && !v.startsWith('::ffff:') && v.includes(':')) {
        v = v.split(':')[0];
    }
    if (v.startsWith('::ffff:')) v = v.slice('::ffff:'.length);
    return LOOPBACK_IP_ADDRESSES.has(v);
}

const DEVICE_SELECT_UTC_SQL = `SELECT *, CONVERT_TZ(created_at, @@session.time_zone, '+00:00') AS created_at_utc, CONVERT_TZ(updated_at, @@session.time_zone, '+00:00') AS updated_at_utc FROM sms_gateway_dispositivos`;
const DEVICE_SELECT_WITH_COMMITTED_SQL = DEVICE_SELECT_UTC_SQL.replace(
    'FROM sms_gateway_dispositivos',
    `, (SELECT COUNT(*) FROM sms_gateway_dispatch_authorizations auth_count WHERE auth_count.dispositivo_id = sms_gateway_dispositivos.id AND auth_count.estado = 'COMMITTED') AS despachos_comprometidos_activos FROM sms_gateway_dispositivos`
);

/**
 * Normaliza fechas ya expresadas en UTC (DATETIME escritos con UTC_TIMESTAMP(),
 * CONVERT_TZ(..., '+00:00') o Date JS) al contrato estricto ISO-8601 UTC (...Z).
 * Si recibe un string SQL sin zona cuyo origen es un TIMESTAMP en sesión local,
 * usar sessionDateTimeToUtcIso() en lugar de esta función.
 */
function toUtcIsoString(val) {
    if (val === null || val === undefined || val === '') return null;
    if (val instanceof Date) {
        return Number.isNaN(val.getTime()) ? null : val.toISOString();
    }
    const raw = String(val).trim();
    if (!raw) return null;
    if (/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
        const parsed = new Date(`${raw.replace(' ', 'T')}Z`);
        return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
    }
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function parseDbUtcMs(val) {
    if (val === null || val === undefined || val === '') return NaN;
    if (val instanceof Date) return val.getTime();
    if (typeof val === 'number') return val;
    const raw = String(val).trim();
    if (!raw) return NaN;
    if (/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
        return new Date(`${raw.replace(' ', 'T')}Z`).getTime();
    }
    return new Date(raw).getTime();
}

/**
 * Fallback defensivo para TIMESTAMP de sesión (p. ej. DB_TIMEZONE='-06:00' con dateStrings:true)
 * cuando la consulta no proyectó CONVERT_TZ(..., '+00:00'). Nunca etiqueta como 'Z' un string
 * SQL sin zona horaria asumiendo UTC, ni realiza doble conversión si ya incluye zona horaria.
 */
function sessionDateTimeToUtcIso(val, dbTimezone = (process.env.DB_TIMEZONE || '-06:00')) {
    if (val === null || val === undefined || val === '') return null;
    if (val instanceof Date) {
        return Number.isNaN(val.getTime()) ? null : val.toISOString();
    }
    const raw = String(val).trim();
    if (!raw) return null;
    if (/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
        const tzRaw = String(dbTimezone || '-06:00').trim();
        let suffix = '-06:00';
        if (/^(Z|UTC|\+00:00|-00:00)$/i.test(tzRaw)) {
            suffix = 'Z';
        } else if (/^[+-]\d{2}:\d{2}$/.test(tzRaw)) {
            suffix = tzRaw;
        }
        const parsed = new Date(`${raw.replace(' ', 'T')}${suffix}`);
        return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
    }
    return toUtcIsoString(raw);
}

function parseStrictInt(val) {
    if (typeof val === 'number') {
        return Number.isSafeInteger(val) ? val : null;
    }
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!/^-?\d+$/.test(trimmed)) return null;
        const num = Number(trimmed);
        return Number.isSafeInteger(num) ? num : null;
    }
    return null;
}

function generateOpaqueToken(prefix = 'gw1_', byteLen = 32) {
    return `${prefix}${crypto.randomBytes(byteLen).toString('base64url')}`;
}

function hashToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return '';
    return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function isValidSha256Hex(val) {
    return typeof val === 'string' && /^[a-f0-9]{64}$/i.test(val.trim());
}

function constantTimeEqualHex(hexA, hexB) {
    if (!isValidSha256Hex(hexA) || !isValidSha256Hex(hexB)) {
        return false;
    }
    const bufA = Buffer.from(hexA.trim().toLowerCase(), 'hex');
    const bufB = Buffer.from(hexB.trim().toLowerCase(), 'hex');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function sanitizeDeviceRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        device_uuid: row.device_uuid,
        nombre: row.nombre,
        estado: row.estado,
        secret_prefix: row.secret_prefix || null,
        secret_version: Number(row.secret_version || 1),
        modelo: row.modelo || null,
        android_version: row.android_version || null,
        oneui_version: row.oneui_version || null,
        app_version: row.app_version || null,
        sim_slot_index: row.sim_slot_index !== null && row.sim_slot_index !== undefined ? Number(row.sim_slot_index) : null,
        sim_carrier_id: row.sim_carrier_id !== null && row.sim_carrier_id !== undefined ? Number(row.sim_carrier_id) : null,
        sim_carrier: row.sim_carrier || null,
        sim_display_name: row.sim_display_name || null,
        sim_mcc_mnc: row.sim_mcc_mnc || null,
        sim_iccid_hash: row.sim_iccid_hash || null,
        iccid_accesible: Number(row.iccid_accesible) === 1 ? 1 : 0,
        sim_sub_id_actual: row.sim_sub_id_actual !== null && row.sim_sub_id_actual !== undefined ? Number(row.sim_sub_id_actual) : null,
        sim_validada: Number(row.sim_validada) === 1 ? 1 : 0,
        sim_validada_at: toUtcIsoString(row.sim_validada_at),
        sim_identity_mode: row.sim_identity_mode || 'UNVERIFIED',
        sim_card_id: row.sim_card_id !== null && row.sim_card_id !== undefined ? Number(row.sim_card_id) : null,
        sim_is_embedded: row.sim_is_embedded !== null && row.sim_is_embedded !== undefined ? Number(row.sim_is_embedded) : null,
        sim_mcc: row.sim_mcc || null,
        sim_mnc: row.sim_mnc || null,
        sim_identity_epoch: Number(row.sim_identity_epoch || 0),
        requires_revalidation: Number(row.requires_revalidation) === 1 ? 1 : 0,
        last_sim_invalidation_code: row.last_sim_invalidation_code || null,
        last_sim_invalidation_at: toUtcIsoString(row.last_sim_invalidation_at),
        sim_autorizada: {
            identity_mode: row.sim_identity_mode || 'UNVERIFIED',
            card_id: row.sim_card_id !== null && row.sim_card_id !== undefined ? Number(row.sim_card_id) : null,
            is_embedded: row.sim_is_embedded !== null && row.sim_is_embedded !== undefined ? Number(row.sim_is_embedded) === 1 : null,
            slot_index: row.sim_slot_index !== null && row.sim_slot_index !== undefined ? Number(row.sim_slot_index) : null,
            carrier_id: row.sim_carrier_id !== null && row.sim_carrier_id !== undefined ? Number(row.sim_carrier_id) : null,
            carrier: row.sim_carrier || null,
            display_name: row.sim_display_name || null,
            mcc: row.sim_mcc || null,
            mnc: row.sim_mnc || null,
            mcc_mnc: row.sim_mcc_mnc || null,
            iccid_hash: row.sim_iccid_hash || null,
            iccid_accesible: Number(row.iccid_accesible) === 1 ? 1 : 0,
            sub_id: row.sim_sub_id_actual !== null && row.sim_sub_id_actual !== undefined ? Number(row.sim_sub_id_actual) : null,
            validada_at: toUtcIsoString(row.sim_validada_at)
        },
        sim_observada: {
            card_id: row.obs_sim_card_id !== null && row.obs_sim_card_id !== undefined ? Number(row.obs_sim_card_id) : null,
            is_embedded: row.obs_sim_is_embedded !== null && row.obs_sim_is_embedded !== undefined ? Number(row.obs_sim_is_embedded) === 1 : null,
            slot_index: row.obs_sim_slot_index !== null && row.obs_sim_slot_index !== undefined ? Number(row.obs_sim_slot_index) : null,
            carrier_id: row.obs_sim_carrier_id !== null && row.obs_sim_carrier_id !== undefined ? Number(row.obs_sim_carrier_id) : null,
            carrier: row.obs_sim_carrier || null,
            display_name: row.obs_sim_display_name || null,
            mcc: row.obs_sim_mcc || null,
            mnc: row.obs_sim_mnc || null,
            mcc_mnc: row.obs_sim_mcc_mnc || null,
            iccid_hash: row.obs_sim_iccid_hash || null,
            iccid_accesible: Number(row.obs_iccid_accesible) === 1 ? 1 : 0,
            sub_id: row.obs_sim_sub_id !== null && row.obs_sim_sub_id !== undefined ? Number(row.obs_sim_sub_id) : null,
            sim_state: row.obs_sim_state || null,
            updated_at: toUtcIsoString(row.obs_sim_updated_at)
        },
        send_sms_concedido: Number(row.send_sms_concedido) === 1 ? 1 : 0,
        despachos_comprometidos_activos: row.despachos_comprometidos_activos !== null && row.despachos_comprometidos_activos !== undefined ? Number(row.despachos_comprometidos_activos) : null,
        estado_revocacion: row.estado_revocacion ? row.estado_revocacion : (Number(row.send_sms_concedido) === 1 ? null : (row.despachos_comprometidos_activos === null || row.despachos_comprometidos_activos === undefined ? null : (Number(row.despachos_comprometidos_activos) > 0 ? 'PENDIENTE_DESPACHOS_ACTIVOS' : 'EFECTIVA'))),
        revocacion_efectiva: Number(row.send_sms_concedido) === 1 ? null : (row.despachos_comprometidos_activos === null || row.despachos_comprometidos_activos === undefined ? null : Number(row.despachos_comprometidos_activos) === 0),
        read_phone_state_concedido: Number(row.read_phone_state_concedido) === 1 ? 1 : 0,
        ecm_desbloqueado: Number(row.ecm_desbloqueado) === 1 ? 1 : 0,
        bateria_sin_restricciones: Number(row.bateria_sin_restricciones) === 1 ? 1 : 0,
        ultimo_heartbeat_at: toUtcIsoString(row.ultimo_heartbeat_at),
        dispatch_authorized_until: toUtcIsoString(row.dispatch_authorized_until),
        enrollment_expires_at: toUtcIsoString(row.enrollment_expires_at),
        revoked_at: toUtcIsoString(row.revoked_at),
        created_at: row.created_at_utc ? toUtcIsoString(row.created_at_utc) : sessionDateTimeToUtcIso(row.created_at),
        updated_at: row.updated_at_utc ? toUtcIsoString(row.updated_at_utc) : sessionDateTimeToUtcIso(row.updated_at)
    };
}

function normalizeSimTelemetry(sim) {
    if (!sim || typeof sim !== 'object') return null;
    const slotIndex = parseStrictInt(sim.slotIndex !== undefined ? sim.slotIndex : sim.sim_slot_index);
    const carrierId = parseStrictInt(sim.carrierId !== undefined ? sim.carrierId : sim.sim_carrier_id);
    const subId = parseStrictInt(sim.subId !== undefined ? sim.subId : sim.sim_sub_id_actual);
    const cardId = parseStrictInt(sim.cardId !== undefined ? sim.cardId : sim.sim_card_id);
    const carrier = sim.carrier !== undefined ? String(sim.carrier || '').trim().slice(0, 60) : (sim.sim_carrier !== undefined ? String(sim.sim_carrier || '').trim().slice(0, 60) : null);
    const displayName = sim.displayName !== undefined ? String(sim.displayName || '').trim().slice(0, 60) : (sim.sim_display_name !== undefined ? String(sim.sim_display_name || '').trim().slice(0, 60) : null);
    const rawMcc = sim.mcc !== undefined ? sim.mcc : sim.sim_mcc;
    const rawMnc = sim.mnc !== undefined ? sim.mnc : sim.sim_mnc;
    const rawMccMnc = sim.mccMnc !== undefined ? sim.mccMnc : sim.sim_mcc_mnc;
    let mcc = typeof rawMcc === 'string' || typeof rawMcc === 'number' ? String(rawMcc).trim().slice(0, 4) : null;
    let mnc = typeof rawMnc === 'string' || typeof rawMnc === 'number' ? String(rawMnc).trim().slice(0, 4) : null;
    let mccMnc = typeof rawMccMnc === 'string' || typeof rawMccMnc === 'number' ? String(rawMccMnc).trim().slice(0, 12) : null;
    if (!mccMnc && mcc && mnc) {
        mccMnc = `${mcc}${mnc}`;
    } else if (mccMnc && /^\d{5,6}$/.test(mccMnc)) {
        if (!mcc) mcc = mccMnc.slice(0, 3);
        if (!mnc) mnc = mccMnc.slice(3);
    }
    const rawIccidHash = sim.iccidHash !== undefined ? sim.iccidHash : sim.sim_iccid_hash;
    const iccidHash = isValidSha256Hex(rawIccidHash) ? rawIccidHash.trim().toLowerCase() : null;
    const iccidAccesible = Boolean(sim.iccidAccesible !== undefined ? sim.iccidAccesible : sim.iccid_accesible) && Boolean(iccidHash);
    const isEmbedded = Boolean(sim.isEmbedded !== undefined ? sim.isEmbedded : sim.is_embedded);
    const simState = sim.simState !== undefined ? String(sim.simState || '').trim().toUpperCase().slice(0, 24) : (sim.state ? String(sim.state).trim().toUpperCase().slice(0, 24) : null);
    const loaded = sim.loaded !== undefined ? Boolean(sim.loaded) : (simState ? ['LOADED', 'READY'].includes(simState) : true);

    return {
        slotIndex,
        carrierId,
        subId,
        cardId,
        carrier: carrier || null,
        displayName: displayName || null,
        mcc: mcc || null,
        mnc: mnc || null,
        mccMnc: mccMnc || null,
        iccidHash,
        iccidAccesible,
        isEmbedded,
        simState: simState || null,
        loaded
    };
}

function getMigrationStatements(migrationFile) {
    const sqlPath = path.join(__dirname, 'migrations', migrationFile);
    const rawSql = fs.readFileSync(sqlPath, 'utf8');
    return rawSql
        .split(/;\s*\r?\n/)
        .map(s => s.replace(/^\s*--.*$/gm, '').trim())
        .filter(Boolean);
}

/**
 * Ejecuta todas las sentencias de una migración SQL sobre UNA única conexión MySQL
 * dedicada para garantizar que las variables de sesión (@col_*, @idx_*, PREPARE/EXECUTE)
 * no se dispersen entre conexiones del pool. Nunca se invoca automáticamente al iniciar server.js.
 */
async function ejecutarMigracionEnConexion(migrationFile, connOrPool) {
    if (!connOrPool || (typeof connOrPool.getConnection !== 'function' && typeof connOrPool.query !== 'function' && typeof connOrPool.execute !== 'function')) {
        throw new Error(`Se requiere una conexión o pool MySQL válido para ejecutar ${migrationFile}.`);
    }
    const statements = getMigrationStatements(migrationFile);
    let conn = connOrPool;
    let dedicated = false;
    if (typeof connOrPool.getConnection === 'function') {
        conn = await connOrPool.getConnection();
        dedicated = true;
    }
    try {
        let executed = 0;
        for (const stmt of statements) {
            if (typeof conn.query === 'function') {
                await conn.query(stmt);
            } else {
                await conn.execute(stmt);
            }
            executed += 1;
        }
        return { executed, singleSession: true };
    } finally {
        if (dedicated && conn && typeof conn.release === 'function') {
            try { conn.release(); } catch (_) {}
        }
    }
}

function getMigration002Statements() {
    return getMigrationStatements('002_sms_gateway.sql');
}

async function ejecutarMigracion002EnConexion(connOrPool) {
    return ejecutarMigracionEnConexion('002_sms_gateway.sql', connOrPool);
}

function getMigration003Statements() {
    return getMigrationStatements('003_sms_gateway_pull_concurrency.sql');
}

async function ejecutarMigracion003EnConexion(connOrPool) {
    return ejecutarMigracionEnConexion('003_sms_gateway_pull_concurrency.sql', connOrPool);
}

function getMigration004Statements() {
    return getMigrationStatements('004_sms_gateway_card_id.sql');
}

async function ejecutarMigracion004EnConexion(connOrPool) {
    return ejecutarMigracionEnConexion('004_sms_gateway_card_id.sql', connOrPool);
}

function getMigration006Statements() {
    return getMigrationStatements('006_sms_gateway_enrolamientos_pendientes.sql');
}

async function ejecutarMigracion006EnConexion(connOrPool) {
    return ejecutarMigracionEnConexion('006_sms_gateway_enrolamientos_pendientes.sql', connOrPool);
}

function getMigration007Statements() {
    return getMigrationStatements('007_sms_gateway_entrega_fallida.sql');
}

async function ejecutarMigracion007EnConexion(connOrPool) {
    return ejecutarMigracionEnConexion('007_sms_gateway_entrega_fallida.sql', connOrPool);
}

function getMigration008Statements() {
    return getMigrationStatements('008_sms_gateway_rotacion_secretos.sql');
}

async function ejecutarMigracion008EnConexion(connOrPool) {
    return ejecutarMigracionEnConexion('008_sms_gateway_rotacion_secretos.sql', connOrPool);
}

function createSmsGatewayService({
    pool,
    env = process.env,
    enrollmentTtlMs = DEFAULT_ENROLLMENT_TTL_MS,
    dispatchTtlMs = DEFAULT_DISPATCH_TTL_MS,
    leaseTtlMs = DEFAULT_LEASE_TTL_MS,
    enProcesoLeaseTtlMs = DEFAULT_EN_PROCESO_LEASE_TTL_MS,
    defaultMessageTtlMs = DEFAULT_MESSAGE_TTL_MS
} = {}) {
    if (!pool || typeof pool.execute !== 'function') {
        throw new Error('Se requiere un pool MySQL válido para createSmsGatewayService.');
    }

    // F10.3/E (H-08.4b): la identidad sintética cardId=0 queda bajo el mismo
    // candado múltiple del Test Harness, usando el env inyectado de la
    // factory (nunca process.env directo): marca explícita, entorno dev,
    // BD dev, harness habilitado y origen loopback. En NODE_ENV=production
    // (o ante cualquier faltante) jamás se activa.
    function permiteIdentidadSinteticaTest(ipOrigen) {
        const e = env || {};
        return e.GATEWAY_ALLOW_SYNTHETIC_SIM_IDENTITY === '1'
            && e.NODE_ENV === 'development'
            && e.DB_NAME === 'idealandia_dev'
            && e.GATEWAY_TEST_HARNESS_ENABLED === '1'
            && isLoopbackIp(ipOrigen);
    }

    async function runWithConnection(workFn) {
        let conn = null;
        let hasDedicatedConn = false;
        let hasTx = false;
        try {
            if (typeof pool.getConnection === 'function') {
                conn = await pool.getConnection();
                hasDedicatedConn = true;
                if (conn && typeof conn.beginTransaction === 'function') {
                    await conn.beginTransaction();
                    hasTx = true;
                }
            } else {
                conn = pool;
            }
            const res = await workFn(conn);
            if (hasTx) {
                await conn.commit();
                hasTx = false;
            }
            if (res && res.__commitAndThrow) {
                throw res.__commitAndThrow;
            }
            return res;
        } catch (err) {
            if (err && err.__commitAndThrow === true && hasTx && conn && typeof conn.commit === 'function') {
                try {
                    await conn.commit();
                    hasTx = false;
                } catch (commitErr) {
                    // F9.1-R2: si el COMMIT falla, aflora el error SQL real (nunca el de
                    // negocio como si la auditoria hubiera persistido) y se revierte.
                    if (conn && typeof conn.rollback === 'function') {
                        try { await conn.rollback(); } catch (_) {}
                    }
                    hasTx = false;
                    throw commitErr;
                }
                throw err;
            }
            if (hasTx && conn && typeof conn.rollback === 'function') {
                try { await conn.rollback(); } catch (_) {}
            }
            throw err;
        } finally {
            if (hasDedicatedConn && conn && typeof conn.release === 'function') {
                try { conn.release(); } catch (_) {}
            }
        }
    }

    async function registrarAuditoria(connOrPool, {
        dispositivoId = null,
        colaId = null,
        mensajeUuid = null,
        eventoTipo,
        actorTipo = 'SISTEMA',
        actorId = null,
        detalle = null,
        ipOrigen = null,
        // F9.1-R1: por defecto la auditoria es obligatoria; un fallo de INSERT se
        // propaga (y revierte la operacion en curso) en vez de perderse en silencio.
        // Solo la telemetria complementaria (HEARTBEAT) opta fuera con false explicito.
        throwOnError = true
    }) {
        try {
            const runner = connOrPool || pool;
            const detailJson = detalle ? JSON.stringify(detalle) : null;
            await runner.execute(
                `INSERT INTO sms_gateway_auditoria
                 (dispositivo_id, cola_id, mensaje_uuid, evento_tipo, actor_tipo, actor_id, detalle, ip_origen)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    dispositivoId,
                    colaId,
                    mensajeUuid,
                    String(eventoTipo).slice(0, 64),
                    actorTipo,
                    actorId !== null && actorId !== undefined ? String(actorId).slice(0, 64) : null,
                    detailJson,
                    ipOrigen ? String(ipOrigen).slice(0, 45) : null
                ]
            );
        } catch (err) {
            console.error('[SmsGateway] Error registrando auditoría:', err.message);
            if (throwOnError) throw err;
        }
    }

    function verificarHuellaSimEstricta(device, reportedSim) {
        if (!reportedSim) {
            return { ok: false, code: 'SIM_TELEMETRY_REQUIRED', message: 'Se requiere telemetría de SIM para validar identidad.' };
        }
        if (!reportedSim.loaded) {
            return { ok: false, code: 'SIM_NOT_LOADED', message: 'La SIM no está en estado LOADED/READY.' };
        }
        if (reportedSim.isEmbedded) {
            return { ok: false, code: 'SIM_EMBEDDED_REJECTED', message: 'La eSIM está prohibida como emisora del Gateway SMS.' };
        }
        if (
            reportedSim.slotIndex === null || reportedSim.slotIndex === undefined || !Number.isInteger(reportedSim.slotIndex) || reportedSim.slotIndex < 0
            || reportedSim.carrierId === null || reportedSim.carrierId === undefined || !Number.isInteger(reportedSim.carrierId) || reportedSim.carrierId <= 0
            || typeof reportedSim.mccMnc !== 'string' || !/^\d{5,6}$/.test(reportedSim.mccMnc)
            || reportedSim.subId === null || reportedSim.subId === undefined || !Number.isInteger(reportedSim.subId) || reportedSim.subId <= 0
        ) {
            return {
                ok: false,
                code: 'SIM_INCOMPLETE_FINGERPRINT',
                message: 'Telemetría SIM incompleta o inválida: se requieren slotIndex >= 0, carrierId > 0, mccMnc numérico (5-6 dígitos) y subId > 0.'
            };
        }

        const mode = device.sim_identity_mode || (Number(device.iccid_accesible) === 1 && device.sim_iccid_hash ? 'ICCID' : 'UNVERIFIED');
        if (mode === 'UNVERIFIED') {
            return {
                ok: false,
                code: 'SIM_IDENTITY_UNVERIFIED',
                message: 'La identidad física de la SIM aún no ha sido autorizada.'
            };
        }

        if (mode === 'ICCID') {
            if (!reportedSim.iccidAccesible || !reportedSim.iccidHash) {
                return {
                    ok: false,
                    code: 'ICCID_UNAVAILABLE',
                    message: 'Android no expuso el ICCID; no es posible verificar inequívocamente la tarjeta física BAIT.'
                };
            }
            if (!device.sim_iccid_hash) {
                return {
                    ok: false,
                    code: 'SIM_IDENTITY_UNVERIFIED',
                    message: 'La huella ICCID autorizada en servidor está incompleta y requiere revalidación administrativa.'
                };
            }
            if (!constantTimeEqualHex(reportedSim.iccidHash, device.sim_iccid_hash)) {
                return { ok: false, code: 'SIM_ICCID_MISMATCH', message: 'El ICCID reportado no coincide con la SIM física autorizada.' };
            }
            if (device.sim_is_embedded !== null && device.sim_is_embedded !== undefined && Number(device.sim_is_embedded) !== 0) {
                return { ok: false, code: 'SIM_EMBEDDED_REJECTED', message: 'La huella autorizada no corresponde a una SIM física.' };
            }
        } else if (mode === 'CARD_ID') {
            if (!Number.isInteger(reportedSim.cardId) || reportedSim.cardId < 0) {
                return {
                    ok: false,
                    code: 'CARD_ID_UNAVAILABLE',
                    message: 'Android no expuso un cardId válido (>= 0) para verificar la tarjeta física.'
                };
            }
            if (
                device.sim_card_id === null || device.sim_card_id === undefined
                || Number(device.sim_is_embedded) !== 0
            ) {
                return {
                    ok: false,
                    code: 'SIM_IDENTITY_UNVERIFIED',
                    message: 'La huella CARD_ID autorizada en servidor está incompleta y requiere revalidación administrativa.'
                };
            }
            if (reportedSim.cardId !== Number(device.sim_card_id)) {
                return { ok: false, code: 'SIM_CARD_ID_MISMATCH', message: 'El cardId reportado no coincide con la SIM física autorizada.' };
            }
            if (device.sim_mcc && reportedSim.mcc && String(device.sim_mcc) !== String(reportedSim.mcc)) {
                return { ok: false, code: 'SIM_MCC_MNC_MISMATCH', message: 'El código MCC no coincide con el autorizado.' };
            }
            if (device.sim_mnc && reportedSim.mnc && String(device.sim_mnc) !== String(reportedSim.mnc)) {
                return { ok: false, code: 'SIM_MCC_MNC_MISMATCH', message: 'El código MNC no coincide con el autorizado.' };
            }
        }

        if (
            device.sim_slot_index === null || device.sim_slot_index === undefined
            || device.sim_carrier_id === null || device.sim_carrier_id === undefined
            || !device.sim_mcc_mnc
            || device.sim_sub_id_actual === null || device.sim_sub_id_actual === undefined
        ) {
            return {
                ok: false,
                code: 'SIM_IDENTITY_UNVERIFIED',
                message: 'La huella autorizada en servidor está incompleta y requiere revalidación administrativa.'
            };
        }
        if (reportedSim.slotIndex !== Number(device.sim_slot_index)) {
            return { ok: false, code: 'SIM_SLOT_MISMATCH', message: 'El slot físico de la SIM no coincide con el autorizado.' };
        }
        if (reportedSim.carrierId !== Number(device.sim_carrier_id)) {
            return { ok: false, code: 'SIM_CARRIER_MISMATCH', message: 'El carrierId de la SIM no coincide con el autorizado.' };
        }
        if (reportedSim.mccMnc !== String(device.sim_mcc_mnc)) {
            return { ok: false, code: 'SIM_MCC_MNC_MISMATCH', message: 'El código MCC/MNC no coincide con el autorizado.' };
        }
        if (reportedSim.subId !== Number(device.sim_sub_id_actual)) {
            return { ok: false, code: 'SIM_SUB_ID_CHANGED', message: 'El subId cambió; se requiere revalidación administrativa.' };
        }
        return { ok: true };
    }

    async function actualizarTelemetriaObservada(conn, deviceId, cleanSim) {
        if (!cleanSim) return;
        const runner = conn || pool;
        await runner.execute(
            `UPDATE sms_gateway_dispositivos
             SET obs_sim_card_id = ?,
                 obs_sim_is_embedded = ?,
                 obs_sim_slot_index = ?,
                 obs_sim_carrier_id = ?,
                 obs_sim_carrier = ?,
                 obs_sim_display_name = ?,
                 obs_sim_mcc = ?,
                 obs_sim_mnc = ?,
                 obs_sim_mcc_mnc = ?,
                 obs_sim_sub_id = ?,
                 obs_sim_iccid_hash = ?,
                 obs_iccid_accesible = ?,
                 obs_sim_state = ?,
                 obs_sim_updated_at = UTC_TIMESTAMP()
             WHERE id = ?`,
            [
                Number.isInteger(cleanSim.cardId) ? cleanSim.cardId : null,
                cleanSim.isEmbedded ? 1 : 0,
                Number.isInteger(cleanSim.slotIndex) ? cleanSim.slotIndex : null,
                Number.isInteger(cleanSim.carrierId) ? cleanSim.carrierId : null,
                cleanSim.carrier || null,
                cleanSim.displayName || null,
                cleanSim.mcc || null,
                cleanSim.mnc || null,
                cleanSim.mccMnc || null,
                Number.isInteger(cleanSim.subId) ? cleanSim.subId : null,
                cleanSim.iccidHash || null,
                cleanSim.iccidAccesible ? 1 : 0,
                cleanSim.simState || null,
                deviceId
            ]
        );
    }

    async function invalidarSimDispositivo(conn, deviceId, code, message, reportedSim, ipOrigen = null) {
        const runner = conn || pool;
        await runner.execute(
            `UPDATE sms_gateway_dispositivos
             SET sim_validada = 0,
                 requires_revalidation = 1,
                 last_sim_invalidation_code = ?,
                 last_sim_invalidation_at = UTC_TIMESTAMP()
             WHERE id = ?`,
            [String(code || 'SIM_IDENTITY_UNVERIFIED').slice(0, 80), deviceId]
        );
        await registrarAuditoria(runner, {
            dispositivoId: deviceId,
            eventoTipo: 'SIM_IDENTITY_UNVERIFIED',
            actorTipo: 'SISTEMA',
            detalle: {
                code,
                message,
                observed_sim: reportedSim || null
            },
            ipOrigen
        });
    }

    async function crearDispositivo({ nombre } = {}, adminUserId = null, ipOrigen = null) {
        const cleanNombre = typeof nombre === 'string' ? nombre.trim() : '';
        if (!cleanNombre || cleanNombre.length > 100) {
            throw createServiceError(400, 'INVALID_DEVICE_NAME', 'El nombre del dispositivo es obligatorio (máximo 100 caracteres).');
        }

        const deviceUuid = crypto.randomUUID();
        const enrollmentToken = generateOpaqueToken('gwe_', 24);
        const enrollmentTokenHash = hashToken(enrollmentToken);
        const enrollSec = msToSeconds(enrollmentTtlMs, 60);

        const [ins] = await pool.execute(
            `INSERT INTO sms_gateway_dispositivos
             (device_uuid, nombre, estado, enrollment_token_hash, enrollment_expires_at, created_by)
             VALUES (?, ?, 'PENDIENTE_ENROLAMIENTO', ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND), ?)`,
            [deviceUuid, cleanNombre, enrollmentTokenHash, enrollSec, adminUserId || null]
        );

        const [createdRows] = await pool.execute(
            'SELECT enrollment_expires_at FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1',
            [ins.insertId]
        );
        const expiresAtRaw = (createdRows && createdRows[0] && createdRows[0].enrollment_expires_at)
            ? createdRows[0].enrollment_expires_at
            : new Date(Date.now() + enrollSec * 1000);
        const expiresAt = toUtcIsoString(expiresAtRaw);

        await registrarAuditoria(pool, {
            dispositivoId: ins.insertId,
            eventoTipo: 'DISPOSITIVO_CREADO',
            actorTipo: 'ADMIN',
            actorId: adminUserId,
            detalle: { device_uuid: deviceUuid, nombre: cleanNombre },
            ipOrigen
        });

        return {
            id: ins.insertId,
            device_uuid: deviceUuid,
            nombre: cleanNombre,
            estado: 'PENDIENTE_ENROLAMIENTO',
            enrollment_token: enrollmentToken,
            enrollment_expires_at: expiresAt
        };
    }

    // F10.4/A2: enrolamiento DIRECTO unico. No existe rama two-phase ni
    // secreto pendiente: el secreto definitivo se genera y persiste aqui, en
    // la misma transaccion, y el dispositivo nace ACTIVO solo porque ya es
    // autenticable con ese secreto (verificado por autenticarDispositivo).
    // F10.4/E2: fcmToken ya no se acepta ni se persiste (polling vigente).
    async function enrolarDispositivo({
        enrollmentToken,
        modelo = null,
        androidVersion = null,
        oneuiVersion = null,
        appVersion = null,
        sendSmsConcedido = false,
        readPhoneStateConcedido = false,
        ecmDesbloqueado = false,
        bateriaSinRestricciones = false,
        sim = null
    } = {}, ipOrigen = null) {
        const rawToken = typeof enrollmentToken === 'string' ? enrollmentToken.trim() : '';
        if (!rawToken || !rawToken.startsWith('gwe_')) {
            throw createServiceError(401, 'INVALID_ENROLLMENT_TOKEN', 'Token de enrolamiento inválido.');
        }
        const incomingHash = hashToken(rawToken);
        const cleanSim = normalizeSimTelemetry(sim);

        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute(
                `SELECT *,
                        (enrollment_expires_at IS NOT NULL AND enrollment_expires_at > UTC_TIMESTAMP()) AS enrollment_vigente
                 FROM sms_gateway_dispositivos
                 WHERE enrollment_token_hash = ?
                 LIMIT 1
                 FOR UPDATE`,
                [incomingHash]
            );
            if (!rows || rows.length === 0) {
                await registrarAuditoria(conn, {
                    eventoTipo: 'ENROLAMIENTO_RECHAZADO',
                    actorTipo: 'DISPOSITIVO',
                    detalle: { reason: 'TOKEN_NOT_FOUND' },
                    ipOrigen
                });
                // F8.1 (OBS TOKEN_NOT_FOUND): confirmar la auditoria antes de lanzar el rechazo.
                return { __commitAndThrow: createServiceError(401, 'INVALID_ENROLLMENT_TOKEN', 'Token de enrolamiento inválido o ya utilizado.') };
            }

            const dev = rows[0];
            if (!constantTimeEqualHex(dev.enrollment_token_hash, incomingHash)) {
                throw createServiceError(401, 'INVALID_ENROLLMENT_TOKEN', 'Token de enrolamiento inválido.');
            }
            if (dev.estado !== 'PENDIENTE_ENROLAMIENTO') {
                throw createServiceError(409, 'DEVICE_ALREADY_ENROLLED', 'El dispositivo ya fue enrolado o revocado.');
            }
            if (!Number(dev.enrollment_vigente)) {
                await registrarAuditoria(conn, {
                    dispositivoId: dev.id,
                    eventoTipo: 'ENROLAMIENTO_EXPIRADO',
                    actorTipo: 'DISPOSITIVO',
                    ipOrigen
                });
                // F8-OBS-1: confirmar la auditoria antes de lanzar el rechazo (sin mutar el dispositivo).
                return { __commitAndThrow: createServiceError(401, 'ENROLLMENT_TOKEN_EXPIRED', 'El token de enrolamiento ha expirado.') };
            }

            const deviceSecret = generateOpaqueToken('gw1_', 32);
            const secretHash = hashToken(deviceSecret);
            const secretPrefix = deviceSecret.slice(0, 12);
            const dispatchSec = msToSeconds(dispatchTtlMs, 10);
            const nextVersion = Math.max(Number(dev.secret_version || 1), 1);

            await conn.execute(
                `UPDATE sms_gateway_dispositivos
                 SET estado = 'ACTIVO',
                     secret_hash = COALESCE(?, secret_hash),
                     secret_prefix = COALESCE(?, secret_prefix),
                     secret_version = COALESCE(secret_version, 1),
                      enrollment_token_hash = NULL,
                      enrollment_expires_at = NULL,
                      fcm_token = NULL,
                      modelo = ?,
                     android_version = ?,
                     oneui_version = ?,
                     app_version = ?,
                     sim_identity_mode = 'UNVERIFIED',
                     sim_validada = 0,
                     requires_revalidation = 0,
                     send_sms_concedido = ?,
                     read_phone_state_concedido = ?,
                     ecm_desbloqueado = ?,
                     bateria_sin_restricciones = ?,
                     ultimo_heartbeat_at = UTC_TIMESTAMP(),
                     dispatch_authorized_until = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)
                 WHERE id = ?`,
                [
                    secretHash,
                    secretPrefix,
                    modelo ? String(modelo).slice(0, 80) : null,
                    androidVersion ? String(androidVersion).slice(0, 32) : null,
                    oneuiVersion ? String(oneuiVersion).slice(0, 32) : null,
                    appVersion ? String(appVersion).slice(0, 40) : null,
                    // F10.1/H-09: send_sms_concedido NUNCA proviene del cliente.
                    // El enrolamiento siempre nace sin autorización de envío;
                    // solo la vía administrativa (configurarPermisoEnvioDispositivo)
                    // puede concederla. El valor solicitado por el cliente se
                    // audita en DISPOSITIVO_ENROLADO sin efecto persistente.
                    0,
                    readPhoneStateConcedido ? 1 : 0,
                    ecmDesbloqueado ? 1 : 0,
                    bateriaSinRestricciones ? 1 : 0,
                    dispatchSec,
                    dev.id
                ]
            );
            if (cleanSim) {
                await actualizarTelemetriaObservada(conn, dev.id, cleanSim);
            }

            // F10.4/A2: sin INSERT/DELETE sobre enrolamientos pendientes. El
            // enrolamiento directo no depende de la tabla 006: funciona igual
            // si la tabla no existe en la BD.

            await registrarAuditoria(conn, {
                dispositivoId: dev.id,
                eventoTipo: 'DISPOSITIVO_ENROLADO',
                actorTipo: 'DISPOSITIVO',
                actorId: dev.device_uuid,
                detalle: {
                    modelo: modelo || null,
                    iccid_accesible: cleanSim ? cleanSim.iccidAccesible : false,
                    secret_version: nextVersion,
                    // F10.1/H-09: trazabilidad del intento del cliente; el valor
                    // efectivo persistido es siempre 0 (decisión administrativa).
                    send_sms_concedido_solicitado_por_cliente: sendSmsConcedido ? 1 : 0,
                    send_sms_concedido_efectivo: 0
                },
                ipOrigen
            });

            return {
                device_uuid: dev.device_uuid,
                device_secret: deviceSecret,
                secret_prefix: secretPrefix,
                secret_version: nextVersion,
                estado: 'ACTIVO',
                sim_identity_mode: 'UNVERIFIED',
                sim_validada: 0,
                dispatch_ttl_ms: dispatchTtlMs
            };
        });
    }

    async function autenticarDispositivo({ deviceUuid, bearerToken, ipOrigen = null, auditFailedAttempts = true } = {}) {
        const cleanUuid = typeof deviceUuid === 'string' ? deviceUuid.trim() : '';
        const cleanToken = typeof bearerToken === 'string' ? bearerToken.trim() : '';
        if (!cleanUuid || !cleanToken) {
            throw createServiceError(401, 'GATEWAY_AUTH_REQUIRED', 'Faltan credenciales del dispositivo Gateway.');
        }

        const [rows] = await pool.execute(
            `SELECT id, device_uuid, secret_hash, estado,
                    sim_validada, sim_identity_mode, sim_card_id, sim_iccid_hash, iccid_accesible,
                    sim_is_embedded, sim_mcc, sim_mnc, sim_slot_index, sim_carrier_id, sim_mcc_mnc, sim_sub_id_actual,
                    sim_identity_epoch, requires_revalidation, send_sms_concedido
             FROM sms_gateway_dispositivos
             WHERE device_uuid = ?
             LIMIT 1`,
            [cleanUuid]
        );
        if (!rows || rows.length === 0) {
            if (auditFailedAttempts) {
                await registrarAuditoria(pool, {
                    eventoTipo: 'AUTH_FALLIDA',
                    actorTipo: 'DISPOSITIVO',
                    actorId: cleanUuid,
                    detalle: { reason: 'DEVICE_NOT_FOUND' },
                    ipOrigen
                });
            }
            throw createServiceError(401, 'GATEWAY_INVALID_CREDENTIALS', 'Credenciales de dispositivo inválidas.');
        }

        const dev = rows[0];
        // F10.3/B (H-08.5): la posesión del secreto se verifica ANTES de
        // ramificar por estado. Sin secreto válido (UUID inexistente, hash
        // ausente o secreto incorrecto) la respuesta externa es siempre el
        // mismo 401 uniforme; la causa real solo queda en auditoría interna.
        // El 403 GATEWAY_REVOKED explícito solo se emite a quien demuestra
        // poseer el secreto del dispositivo revocado (hash retenido en
        // revocación, ver revocarDispositivo), que es la señal que Android
        // usa para limpiar credenciales locales.
        const presentedHash = hashToken(cleanToken);
        if (!dev.secret_hash || !constantTimeEqualHex(presentedHash, dev.secret_hash)) {
            if (auditFailedAttempts) {
                await registrarAuditoria(pool, {
                    dispositivoId: dev.id,
                    eventoTipo: 'AUTH_FALLIDA',
                    actorTipo: 'DISPOSITIVO',
                    actorId: cleanUuid,
                    detalle: { reason: 'SECRET_MISMATCH', estado_dispositivo: dev.estado },
                    ipOrigen
                });
            }
            throw createServiceError(401, 'GATEWAY_INVALID_CREDENTIALS', 'Credenciales de dispositivo inválidas.');
        }

        if (dev.estado === 'REVOCADO') {
            if (auditFailedAttempts) {
                await registrarAuditoria(pool, {
                    dispositivoId: dev.id,
                    eventoTipo: 'INTENTO_DISPOSITIVO_REVOCADO',
                    actorTipo: 'DISPOSITIVO',
                    actorId: cleanUuid,
                    ipOrigen
                });
            }
            throw createServiceError(403, 'GATEWAY_REVOKED', 'El dispositivo Gateway ha sido revocado.');
        }

        if (dev.estado !== 'ACTIVO') {
            throw createServiceError(403, 'GATEWAY_DEVICE_NOT_ACTIVE', `El dispositivo no está activo (estado: ${dev.estado}).`);
        }

        return dev;
    }

    // Consulta estrictamente de solo lectura del estado de identidad SIM de un dispositivo
    // ya autenticado. Recibe únicamente el ID numérico interno proveniente de
    // req.gatewayDevice.id (nunca de datos suministrados por el frontend) y ejecuta un
    // único SELECT parametrizado, sin escrituras ni cambios de estado.
    async function obtenerEstadoDispositivoSoloLectura(dispositivoId) {
        const id = Number(dispositivoId);
        if (!Number.isInteger(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_DEVICE_ID', 'Identificador de dispositivo inválido.');
        }
        const [rows] = await pool.execute(
            `SELECT sim_validada, sim_identity_mode, sim_card_id, sim_is_embedded, sim_carrier_id,
                    sim_mcc, sim_mnc, sim_mcc_mnc, sim_slot_index, sim_identity_epoch,
                    requires_revalidation, estado, auth_generation, send_sms_concedido
             FROM sms_gateway_dispositivos
             WHERE id = ?
             LIMIT 1`,
            [id]
        );
        if (!rows || rows.length === 0) {
            return null;
        }
        const row = rows[0];
        return {
            sim_validada: Number(row.sim_validada) === 1,
            sim_identity_mode: row.sim_identity_mode !== null && row.sim_identity_mode !== undefined ? row.sim_identity_mode : null,
            sim_card_id: row.sim_card_id !== null && row.sim_card_id !== undefined ? Number(row.sim_card_id) : null,
            sim_is_embedded: row.sim_is_embedded !== null && row.sim_is_embedded !== undefined ? Number(row.sim_is_embedded) === 1 : null,
            sim_carrier_id: row.sim_carrier_id !== null && row.sim_carrier_id !== undefined ? Number(row.sim_carrier_id) : null,
            sim_mcc: row.sim_mcc !== null && row.sim_mcc !== undefined ? row.sim_mcc : null,
            sim_mnc: row.sim_mnc !== null && row.sim_mnc !== undefined ? row.sim_mnc : null,
            sim_mcc_mnc: row.sim_mcc_mnc !== null && row.sim_mcc_mnc !== undefined ? row.sim_mcc_mnc : null,
            sim_slot_index: row.sim_slot_index !== null && row.sim_slot_index !== undefined ? Number(row.sim_slot_index) : null,
            sim_identity_epoch: row.sim_identity_epoch !== null && row.sim_identity_epoch !== undefined ? Number(row.sim_identity_epoch) : null,
            requires_revalidation: Number(row.requires_revalidation) === 1,
            estado_dispositivo: row.estado !== null && row.estado !== undefined ? row.estado : null,
            auth_generation: row.auth_generation !== null && row.auth_generation !== undefined ? Number(row.auth_generation) : null,
            send_sms_concedido: Number(row.send_sms_concedido) === 1
        };
    }

    async function reconciliarColaPorReinscripcion(conn, deviceId, {
        actorTipo = 'ADMIN',
        actorId = null,
        ipOrigen = null
    } = {}) {
        const [rows] = await conn.execute(
            `SELECT id, mensaje_uuid, historial_id, estado, expires_at,
                    (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS not_expired
             FROM sms_gateway_cola
             WHERE dispositivo_asignado_id = ?
               AND estado IN ('PENDIENTE', 'RECIBIDO', 'EN_PROCESO')
             ORDER BY id ASC
             FOR UPDATE`,
            [deviceId]
        );
        const summary = {
            recibidos_liberados: [],
            recibidos_expirados: [],
            en_proceso_a_uncertain: [],
            pendientes_cancelados: []
        };

        for (const row of rows || []) {
            if (row.estado === 'RECIBIDO') {
                const notExpired = Boolean(Number(row.not_expired));
                if (notExpired) {
                    await conn.execute(
                        `UPDATE sms_gateway_cola
                         SET estado = 'PENDIENTE',
                             dispositivo_asignado_id = NULL,
                             lease_token = NULL,
                             lease_expires_at = NULL,
                             claimed_sim_epoch = NULL
                         WHERE id = ? AND estado = 'RECIBIDO'`,
                        [row.id]
                    );
                    if (row.historial_id) {
                        await conn.execute(
                            `UPDATE notificaciones_historial
                             SET estado = 'PENDIENTE',
                                 gateway_dispositivo_id = NULL
                             WHERE id = ? AND estado = 'RECIBIDO'`,
                            [row.historial_id]
                        );
                    }
                    summary.recibidos_liberados.push(row.mensaje_uuid);
                } else {
                    await conn.execute(
                        `UPDATE sms_gateway_cola
                         SET estado = 'EXPIRADO',
                             dispositivo_asignado_id = NULL,
                             lease_token = NULL,
                             lease_expires_at = NULL,
                             claimed_sim_epoch = NULL,
                             error_codigo = 'SMS_QUEUE_EXPIRED',
                             error_detalle = 'La solicitud expiró antes de completar reinscripción de SIM.'
                         WHERE id = ? AND estado = 'RECIBIDO'`,
                        [row.id]
                    );
                    if (row.historial_id) {
                        await conn.execute(
                            `UPDATE notificaciones_historial
                             SET estado = 'ERROR',
                                 error_codigo = 'SMS_QUEUE_EXPIRED',
                                 detalle_respuesta = 'La solicitud SMS expiró antes de completar reinscripción.'
                             WHERE id = ?`,
                            [row.historial_id]
                        );
                    }
                    summary.recibidos_expirados.push(row.mensaje_uuid);
                }
            } else if (row.estado === 'EN_PROCESO') {
                await conn.execute(
                    `UPDATE sms_gateway_cola
                     SET estado = 'UNCERTAIN_DISPATCH',
                         lease_token = NULL,
                         lease_expires_at = NULL,
                         next_retry_at = NULL,
                         error_codigo = 'UNCERTAIN_DISPATCH_SIM_REVALIDATED',
                         error_detalle = 'Reinscripción de SIM iniciada con envío EN_PROCESO; prohibido reintento automático.'
                     WHERE id = ? AND estado = 'EN_PROCESO'`,
                    [row.id]
                );
                if (row.historial_id) {
                    await conn.execute(
                        `UPDATE notificaciones_historial
                         SET estado = 'ERROR',
                             error_codigo = 'UNCERTAIN_DISPATCH',
                             detalle_respuesta = 'Reinscripción de SIM con envío en proceso; sin reintento automático.'
                         WHERE id = ?`,
                        [row.historial_id]
                    );
                }
                summary.en_proceso_a_uncertain.push(row.mensaje_uuid);
            } else if (row.estado === 'PENDIENTE') {
                await conn.execute(
                    `UPDATE sms_gateway_cola
                     SET estado = 'CANCELADO',
                         lease_token = NULL,
                         lease_expires_at = NULL,
                         next_retry_at = NULL,
                         error_codigo = 'SMS_CANCELLED_SIM_REENROLLMENT',
                         error_detalle = 'Cancelado obligatoriamente por reinscripción de dispositivo/SIM; prohibido despacho automático con la nueva SIM.'
                     WHERE id = ? AND estado = 'PENDIENTE'`,
                    [row.id]
                );
                if (row.historial_id) {
                    await conn.execute(
                        `UPDATE notificaciones_historial
                         SET estado = 'ERROR',
                             error_codigo = 'SMS_CANCELLED_SIM_REENROLLMENT',
                             detalle_respuesta = 'Solicitud cancelada por reinscripción de SIM; requiere nueva solicitud manual.'
                         WHERE id = ?`,
                        [row.historial_id]
                    );
                }
                summary.pendientes_cancelados.push(row.mensaje_uuid);
            }
        }

        const totalAffected = summary.recibidos_liberados.length + summary.recibidos_expirados.length + summary.en_proceso_a_uncertain.length + summary.pendientes_cancelados.length;
        if (totalAffected > 0) {
            await registrarAuditoria(conn, {
                dispositivoId: deviceId,
                eventoTipo: 'COLA_RECONCILIADA_REINSCRIPCION',
                actorTipo,
                actorId,
                detalle: summary,
                ipOrigen
            });
        }
        return summary;
    }

    async function validarSimDispositivo(dispositivoId, simInput = {}, adminUserId = null, ipOrigen = null) {
        const id = parseInt(dispositivoId, 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_DEVICE_ID', 'ID de dispositivo inválido.');
        }

        if (!simInput || typeof simInput !== 'object' || Object.keys(simInput).length === 0) {
            throw createServiceError(400, 'SIM_TELEMETRY_REQUIRED', 'Se requiere telemetría explícita y completa de la SIM para validar.');
        }
        const simPayload = simInput.sim && typeof simInput.sim === 'object' ? simInput.sim : simInput;
        const requestedModeRaw = simInput.identity_mode || simInput.identityMode || simInput.mode || null;
        const sim = normalizeSimTelemetry(simPayload);
        if (!sim || !sim.loaded) {
            throw createServiceError(400, 'SIM_NOT_LOADED', 'La SIM reportada no está cargada.');
        }
        if (sim.isEmbedded) {
            throw createServiceError(400, 'SIM_EMBEDDED_REJECTED', 'No se permite validar una eSIM como emisora del Gateway.');
        }

        const mode = requestedModeRaw
            ? String(requestedModeRaw).trim().toUpperCase()
            : (sim.iccidAccesible && sim.iccidHash ? 'ICCID' : 'ICCID');
        if (!['ICCID', 'CARD_ID'].includes(mode)) {
            throw createServiceError(400, 'INVALID_IDENTITY_MODE', 'identity_mode debe ser ICCID o CARD_ID.');
        }

        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute('SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
            if (!rows || rows.length === 0) {
                throw createServiceError(404, 'DEVICE_NOT_FOUND', 'Dispositivo Gateway no encontrado.');
            }
            const dev = rows[0];
            if (dev.estado === 'REVOCADO') {
                throw createServiceError(409, 'GATEWAY_REVOKED', 'No se puede validar SIM de un dispositivo revocado.');
            }

            const isReinscripcion = Boolean(
                dev.sim_validada_at
                || dev.sim_iccid_hash
                || (dev.sim_card_id !== null && dev.sim_card_id !== undefined)
                || Number(dev.requires_revalidation) === 1
                || Number(dev.sim_identity_epoch || 0) > 0
            );
            const cleanMotivo = typeof simInput.motivo === 'string' ? simInput.motivo.trim() : '';

            if (mode === 'ICCID' && (!sim.iccidAccesible || !sim.iccidHash)) {
                await conn.execute(
                    "UPDATE sms_gateway_dispositivos SET sim_validada = 0 WHERE id = ? AND estado <> 'REVOCADO'",
                    [id]
                );
                await registrarAuditoria(conn, {
                    dispositivoId: id,
                    eventoTipo: 'SIM_VALIDACION_RECHAZADA',
                    actorTipo: 'ADMIN',
                    actorId: adminUserId,
                    detalle: { reason: 'ICCID_UNAVAILABLE', mode, sim_identity_epoch_previous: Number(dev.sim_identity_epoch || 0) },
                    ipOrigen
                });
                return {
                    __commitAndThrow: createServiceError(
                        409,
                        'ICCID_UNAVAILABLE',
                        'No es posible validar inequívocamente la tarjeta física porque el ICCID no está disponible.'
                    )
                };
            }

            if (mode === 'CARD_ID' && (!Number.isInteger(sim.cardId) || sim.cardId < 0)) {
                throw createServiceError(
                    400,
                    'CARD_ID_UNAVAILABLE',
                    'Se requiere un cardId válido (>= 0) para validar en modo CARD_ID.'
                );
            }

            if (
                sim.slotIndex === null || !Number.isInteger(sim.slotIndex) || sim.slotIndex < 0
                || sim.carrierId === null || !Number.isInteger(sim.carrierId) || sim.carrierId <= 0
                || typeof sim.mccMnc !== 'string' || !/^\d{5,6}$/.test(sim.mccMnc)
                || sim.subId === null || !Number.isInteger(sim.subId) || sim.subId <= 0
            ) {
                throw createServiceError(
                    400,
                    'SIM_INCOMPLETE_FINGERPRINT',
                    'Se requieren slotIndex >= 0, carrierId > 0, mccMnc numérico (5-6 dígitos) y subId > 0 válidos para validar la SIM.'
                );
            }

            if (isReinscripcion && cleanMotivo.length < 10) {
                throw createServiceError(
                    400,
                    'SIM_REVALIDATION_REASON_REQUIRED',
                    'La reinscripción o revalidación de SIM requiere un motivo obligatorio (mínimo 10 caracteres).'
                );
            }

            // Refuerzo de seguridad: exigir telemetría reciente (<= 15 min) y coincidencia con última huella observada
            const MAX_TELEMETRY_AGE_MS = 15 * 60 * 1000;
            const lastHbRaw = dev.ultimo_heartbeat_at || dev.obs_sim_updated_at || null;
            const lastHbMs = lastHbRaw ? new Date(lastHbRaw).getTime() : NaN;
            if (!Number.isFinite(lastHbMs) || (Date.now() - lastHbMs) > MAX_TELEMETRY_AGE_MS) {
                await registrarAuditoria(conn, {
                    dispositivoId: id,
                    eventoTipo: 'SIM_VALIDACION_RECHAZADA',
                    actorTipo: 'ADMIN',
                    actorId: adminUserId,
                    detalle: { reason: 'SIM_TELEMETRY_STALE', ultimo_heartbeat_at: lastHbRaw, motivo: cleanMotivo || null, sim_identity_epoch_previous: Number(dev.sim_identity_epoch || 0) },
                    ipOrigen
                });
                return {
                    __commitAndThrow: createServiceError(
                        409,
                        'SIM_TELEMETRY_STALE',
                        'El dispositivo no cuenta con telemetría reciente (máximo 15 minutos) para validar la SIM.'
                    )
                };
            }

            const obsCardId = dev.obs_sim_card_id !== null && dev.obs_sim_card_id !== undefined ? Number(dev.obs_sim_card_id) : null;
            const obsIsEmbedded = Number(dev.obs_sim_is_embedded) === 1;
            const obsCarrierId = dev.obs_sim_carrier_id !== null && dev.obs_sim_carrier_id !== undefined ? Number(dev.obs_sim_carrier_id) : null;
            const obsMccMnc = dev.obs_sim_mcc_mnc ? String(dev.obs_sim_mcc_mnc) : null;

            const mismatchFields = [];
            if (mode === 'CARD_ID' && obsCardId !== null && obsCardId !== sim.cardId) {
                mismatchFields.push('cardId');
            }
            if (obsIsEmbedded || sim.isEmbedded) {
                mismatchFields.push('isEmbedded');
            }
            if (obsCarrierId !== null && obsCarrierId !== sim.carrierId) {
                mismatchFields.push('carrierId');
            }
            if (obsMccMnc && obsMccMnc !== String(sim.mccMnc)) {
                mismatchFields.push('mccMnc');
            }
            if (mismatchFields.length > 0) {
                await registrarAuditoria(conn, {
                    dispositivoId: id,
                    eventoTipo: 'SIM_VALIDACION_RECHAZADA',
                    actorTipo: 'ADMIN',
                    actorId: adminUserId,
                    detalle: {
                        reason: 'SIM_TELEMETRY_MISMATCH',
                        mismatchFields,
                        motivo: cleanMotivo || null,
                        sim_identity_epoch_previous: Number(dev.sim_identity_epoch || 0),
                        observed: {
                            cardId: obsCardId,
                            carrierId: obsCarrierId,
                            mccMnc: obsMccMnc,
                            slotIndex: dev.obs_sim_slot_index,
                            subId: dev.obs_sim_sub_id
                        },
                        submitted: {
                            cardId: sim.cardId,
                            carrierId: sim.carrierId,
                            mccMnc: sim.mccMnc,
                            slotIndex: sim.slotIndex,
                            subId: sim.subId
                        }
                    },
                    ipOrigen
                });
                return {
                    __commitAndThrow: createServiceError(
                        409,
                        'SIM_TELEMETRY_MISMATCH',
                        `La huella SIM presentada no coincide con la última telemetría observada (${mismatchFields.join(', ')}).`
                    )
                };
            }

            if (isReinscripcion) {
                await reconciliarColaPorReinscripcion(conn, id, {
                    actorTipo: 'ADMIN',
                    actorId: adminUserId,
                    ipOrigen
                });
            }

            const prevSnapshot = sanitizeDeviceRow(dev).sim_autorizada;
            const nextEpoch = Number(dev.sim_identity_epoch || 0) + 1;

            const [updRes] = await conn.execute(
                `UPDATE sms_gateway_dispositivos
                 SET sim_identity_mode = ?,
                     sim_card_id = ?,
                     sim_is_embedded = 0,
                     sim_slot_index = ?,
                     sim_carrier_id = ?,
                     sim_carrier = ?,
                     sim_display_name = ?,
                     sim_mcc = ?,
                     sim_mnc = ?,
                     sim_mcc_mnc = ?,
                     sim_iccid_hash = ?,
                     iccid_accesible = ?,
                     sim_sub_id_actual = ?,
                     sim_identity_epoch = ?,
                     sim_validada = 1,
                     sim_validada_at = UTC_TIMESTAMP(),
                     requires_revalidation = 0,
                     last_sim_invalidation_code = NULL,
                     last_sim_invalidation_at = NULL
                 WHERE id = ? AND estado <> 'REVOCADO'`,
                [
                    mode,
                    mode === 'CARD_ID' ? sim.cardId : (Number.isInteger(sim.cardId) && sim.cardId >= 0 ? sim.cardId : null),
                    sim.slotIndex,
                    sim.carrierId,
                    sim.carrier || 'BAIT',
                    sim.displayName || null,
                    sim.mcc || null,
                    sim.mnc || null,
                    sim.mccMnc,
                    mode === 'ICCID' ? sim.iccidHash : null,
                    mode === 'ICCID' ? 1 : 0,
                    sim.subId,
                    nextEpoch,
                    id
                ]
            );
            if (updRes && updRes.affectedRows === 0) {
                throw createServiceError(409, 'GATEWAY_REVOKED', 'No se puede validar SIM de un dispositivo revocado.');
            }

            await registrarAuditoria(conn, {
                dispositivoId: id,
                eventoTipo: isReinscripcion ? 'SIM_REVALIDADA_REINSCRIPCION' : 'SIM_VALIDADA',
                actorTipo: 'ADMIN',
                actorId: adminUserId,
                detalle: {
                    identity_mode: mode,
                    epoch: nextEpoch,
                    sim_identity_epoch_previous: Number(dev.sim_identity_epoch || 0),
                    sim_identity_epoch_new: nextEpoch,
                    motivo: cleanMotivo || null,
                    anterior: isReinscripcion ? prevSnapshot : null,
                    nueva: {
                        cardId: mode === 'CARD_ID' ? sim.cardId : null,
                        slotIndex: sim.slotIndex,
                        carrierId: sim.carrierId,
                        mccMnc: sim.mccMnc,
                        subId: sim.subId,
                        isEmbedded: false
                    }
                },
                ipOrigen
            });

            const [updated] = await conn.execute(`${DEVICE_SELECT_UTC_SQL} WHERE id = ? LIMIT 1`, [id]);
            return sanitizeDeviceRow(updated[0]);
        });
    }

    async function rotarSecretoDispositivo({ dispositivoId, actorTipo = 'ADMIN', actorId = null, ipOrigen = null }) {
        const id = parseInt(dispositivoId, 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_DEVICE_ID', 'ID de dispositivo inválido.');
        }

        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute('SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
            if (!rows || rows.length === 0) {
                throw createServiceError(404, 'DEVICE_NOT_FOUND', 'Dispositivo Gateway no encontrado.');
            }
            const dev = rows[0];
            if (dev.estado === 'REVOCADO') {
                throw createServiceError(409, 'GATEWAY_REVOKED', 'No se puede rotar la credencial de un dispositivo revocado.');
            }
            if (dev.estado === 'PENDIENTE_ENROLAMIENTO') {
                throw createServiceError(409, 'DEVICE_NOT_ENROLLED', 'El dispositivo aún no completa su enrolamiento.');
            }

            const nextSecret = generateOpaqueToken('gw1_', 32);
            const nextHash = hashToken(nextSecret);
            const nextPrefix = nextSecret.slice(0, 12);
            const nextVersion = Number(dev.secret_version || 1) + 1;

            await conn.execute(
                `UPDATE sms_gateway_dispositivos
                 SET secret_hash = ?, secret_prefix = ?, secret_version = ?,
                     secret_hash_pendiente = NULL, secret_prefix_pendiente = NULL,
                     secret_version_pendiente = NULL, secret_pendiente_expira_at = NULL
                 WHERE id = ?`,
                [nextHash, nextPrefix, nextVersion, id]
            );
            // F10.4/A2: sin dependencia de enrolamientos pendientes (tabla 006 inerte).

            await registrarAuditoria(conn, {
                dispositivoId: id,
                eventoTipo: 'SECRETO_ROTADO',
                actorTipo,
                actorId,
                detalle: { secret_version: nextVersion, secret_prefix: nextPrefix },
                ipOrigen
            });

            return {
                device_uuid: dev.device_uuid,
                device_secret: nextSecret,
                secret_prefix: nextPrefix,
                secret_version: nextVersion
            };
        });
    }

    // F10.6B: rotación del secreto del dispositivo en dos fases, recuperable
    // ante pérdida de respuesta. El dispositivo (Android) genera el secreto
    // propuesto, persiste en claro SOLO en su almacén cifrado local y envía
    // únicamente su hash SHA-256 al prepararla. El secreto pendiente solo se
    // acepta como credencial en el endpoint de confirmación (prueba de
    // posesión); nunca en Pull/ACK/heartbeat/resultado ni enrolamiento.
    // TTL del pendiente: 10 minutos. Re-preparar la misma operación es
    // idempotente; re-confirmar una operación ya promovida también.
    const ROTATION_PENDING_TTL_MINUTES = 10;
    const ROTATION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const ROTATION_PREFIX_RE = /^gw1_[A-Za-z0-9_-]{8}$/;

    async function prepararRotacionSecretoDispositivo({
        dispositivoId,
        operacionId,
        secretHashPendiente,
        secretPrefixPendiente,
        secretVersionPendiente,
        actorTipo = 'DISPOSITIVO',
        actorId = null,
        ipOrigen = null
    } = {}) {
        const id = parseInt(dispositivoId, 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_DEVICE_ID', 'ID de dispositivo inválido.');
        }
        const cleanOperacion = typeof operacionId === 'string' ? operacionId.trim().toLowerCase() : '';
        const cleanHash = typeof secretHashPendiente === 'string' ? secretHashPendiente.trim().toLowerCase() : '';
        const cleanPrefix = typeof secretPrefixPendiente === 'string' ? secretPrefixPendiente.trim() : '';
        const cleanVersion = parseStrictInt(secretVersionPendiente);
        if (!ROTATION_UUID_RE.test(cleanOperacion)
            || !isValidSha256Hex(cleanHash)
            || !ROTATION_PREFIX_RE.test(cleanPrefix)
            || cleanVersion === null || cleanVersion <= 0) {
            throw createServiceError(400, 'INVALID_ROTATION_REQUEST', 'Solicitud de preparación de rotación inválida.');
        }

        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute(
                'SELECT *, UTC_TIMESTAMP() AS rot_utc_now FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE',
                [id]
            );
            if (!rows || rows.length === 0) {
                throw createServiceError(404, 'DEVICE_NOT_FOUND', 'Dispositivo Gateway no encontrado.');
            }
            const dev = rows[0];
            if (dev.estado === 'REVOCADO') {
                throw createServiceError(403, 'GATEWAY_REVOKED', 'No se puede rotar la credencial de un dispositivo revocado.');
            }
            if (dev.estado === 'PENDIENTE_ENROLAMIENTO') {
                throw createServiceError(409, 'DEVICE_NOT_ENROLLED', 'El dispositivo aún no completa su enrolamiento.');
            }

            const currentVersion = Number(dev.secret_version || 1);
            const pendingHash = typeof dev.secret_hash_pendiente === 'string' && dev.secret_hash_pendiente
                ? dev.secret_hash_pendiente.toLowerCase() : null;
            let nowMs = parseDbUtcMs(rows[0].rot_utc_now);
            if (Number.isNaN(nowMs)) nowMs = Date.now();
            const pendingExpiryMs = parseDbUtcMs(dev.secret_pendiente_expira_at);
            const pendingExpired = !pendingHash || Number.isNaN(pendingExpiryMs) || pendingExpiryMs <= nowMs;

            if (pendingHash && !pendingExpired) {
                const sameOperation = String(dev.rotacion_operacion_id || '').toLowerCase() === cleanOperacion
                    && pendingHash === cleanHash
                    && Number(dev.secret_version_pendiente) === cleanVersion;
                if (sameOperation) {
                    return {
                        device_uuid: dev.device_uuid,
                        operacion_id: cleanOperacion,
                        secret_version_pendiente: cleanVersion,
                        secret_pendiente_expira_at: toUtcIsoString(dev.secret_pendiente_expira_at),
                        ya_preparada: true
                    };
                }
                throw createServiceError(409, 'ROTATION_IN_PROGRESS', 'Ya existe una rotación de secreto pendiente para este dispositivo.');
            }

            if (cleanVersion !== currentVersion + 1) {
                throw createServiceError(409, 'ROTATION_VERSION_INVALID', 'La versión propuesta no es la siguiente a la vigente.');
            }

            await conn.execute(
                `UPDATE sms_gateway_dispositivos
                 SET secret_hash_pendiente = ?, secret_prefix_pendiente = ?,
                     secret_version_pendiente = ?,
                     secret_pendiente_expira_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${ROTATION_PENDING_TTL_MINUTES} MINUTE),
                     rotacion_operacion_id = ?
                 WHERE id = ?`,
                [cleanHash, cleanPrefix, cleanVersion, cleanOperacion, id]
            );

            await registrarAuditoria(conn, {
                dispositivoId: id,
                eventoTipo: 'SECRETO_ROTACION_PREPARADA',
                actorTipo,
                actorId,
                detalle: {
                    operacion_id: cleanOperacion,
                    secret_version_pendiente: cleanVersion,
                    secret_prefix_pendiente: cleanPrefix
                },
                ipOrigen
            });

            return {
                device_uuid: dev.device_uuid,
                operacion_id: cleanOperacion,
                secret_version_pendiente: cleanVersion,
                secret_pendiente_expira_at: new Date(Date.now() + ROTATION_PENDING_TTL_MINUTES * 60 * 1000).toISOString(),
                ya_preparada: false
            };
        });
    }

    async function confirmarRotacionSecretoDispositivo({ deviceUuid, bearerToken, operacionId, ipOrigen = null } = {}) {
        const cleanUuid = typeof deviceUuid === 'string' ? deviceUuid.trim() : '';
        const cleanToken = typeof bearerToken === 'string' ? bearerToken.trim() : '';
        const cleanOperacion = typeof operacionId === 'string' ? operacionId.trim().toLowerCase() : '';
        if (!cleanUuid || !cleanToken) {
            throw createServiceError(401, 'GATEWAY_AUTH_REQUIRED', 'Faltan credenciales del dispositivo Gateway.');
        }
        if (!ROTATION_UUID_RE.test(cleanOperacion)) {
            throw createServiceError(400, 'INVALID_ROTATION_REQUEST', 'Identificador de operación de rotación inválido.');
        }

        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute(
                'SELECT *, UTC_TIMESTAMP() AS rot_utc_now FROM sms_gateway_dispositivos WHERE device_uuid = ? LIMIT 1 FOR UPDATE',
                [cleanUuid]
            );
            if (!rows || rows.length === 0) {
                throw createServiceError(401, 'GATEWAY_INVALID_CREDENTIALS', 'Credenciales de dispositivo inválidas.');
            }
            const dev = rows[0];
            const presentedHash = hashToken(cleanToken);
            const pendingHash = typeof dev.secret_hash_pendiente === 'string' && dev.secret_hash_pendiente
                ? dev.secret_hash_pendiente.toLowerCase() : null;
            const matchesActive = typeof dev.secret_hash === 'string' && !!dev.secret_hash
                && constantTimeEqualHex(presentedHash, dev.secret_hash);
            const matchesPending = !!pendingHash && constantTimeEqualHex(presentedHash, pendingHash);

            if (dev.estado === 'REVOCADO') {
                if (matchesActive || matchesPending) {
                    throw createServiceError(403, 'GATEWAY_REVOKED', 'El dispositivo Gateway ha sido revocado.');
                }
                throw createServiceError(401, 'GATEWAY_INVALID_CREDENTIALS', 'Credenciales de dispositivo inválidas.');
            }
            if (dev.estado !== 'ACTIVO') {
                if (!matchesActive && !matchesPending) {
                    throw createServiceError(401, 'GATEWAY_INVALID_CREDENTIALS', 'Credenciales de dispositivo inválidas.');
                }
                throw createServiceError(403, 'GATEWAY_DEVICE_NOT_ACTIVE', `El dispositivo no está activo (estado: ${dev.estado}).`);
            }

            if (pendingHash) {
                let nowMs = parseDbUtcMs(dev.rot_utc_now);
                if (Number.isNaN(nowMs)) nowMs = Date.now();
                const pendingExpiryMs = parseDbUtcMs(dev.secret_pendiente_expira_at);
                if (Number.isNaN(pendingExpiryMs) || pendingExpiryMs <= nowMs) {
                    throw createServiceError(409, 'ROTATION_PENDING_EXPIRED', 'La rotación preparada expiró; debe prepararse una nueva.');
                }
                if (String(dev.rotacion_operacion_id || '').toLowerCase() !== cleanOperacion) {
                    throw createServiceError(409, 'ROTATION_OPERATION_MISMATCH', 'La operación de rotación no coincide con la preparada.');
                }
                if (!matchesPending) {
                    throw createServiceError(401, 'GATEWAY_INVALID_CREDENTIALS', 'Credenciales de dispositivo inválidas.');
                }
                const currentVersion = Number(dev.secret_version || 1);
                const pendingVersion = Number(dev.secret_version_pendiente);
                if (!Number.isInteger(pendingVersion) || pendingVersion !== currentVersion + 1) {
                    throw createServiceError(409, 'ROTATION_VERSION_INVALID', 'La versión propuesta no es la siguiente a la vigente.');
                }

                await conn.execute(
                    `UPDATE sms_gateway_dispositivos
                     SET secret_hash = ?, secret_prefix = ?, secret_version = ?,
                         secret_hash_pendiente = NULL, secret_prefix_pendiente = NULL,
                         secret_version_pendiente = NULL, secret_pendiente_expira_at = NULL,
                         rotacion_version_confirmada = ?, rotacion_confirmada_at = UTC_TIMESTAMP()
                     WHERE id = ?`,
                    [pendingHash, dev.secret_prefix_pendiente, pendingVersion, pendingVersion, dev.id]
                );

                await registrarAuditoria(conn, {
                    dispositivoId: dev.id,
                    eventoTipo: 'SECRETO_ROTADO',
                    actorTipo: 'DISPOSITIVO',
                    actorId: cleanUuid,
                    detalle: {
                        operacion_id: cleanOperacion,
                        secret_version: pendingVersion,
                        secret_prefix: dev.secret_prefix_pendiente
                    },
                    ipOrigen
                });

                return {
                    device_uuid: dev.device_uuid,
                    secret_version: pendingVersion,
                    secret_prefix: dev.secret_prefix_pendiente,
                    operacion_id: cleanOperacion,
                    ya_confirmada: false
                };
            }

            // Re-confirmación idempotente: la promoción ya ocurrió y la
            // respuesta se perdió; el secreto presentado es ahora el activo.
            const activeVersion = Number(dev.secret_version || 0);
            if (String(dev.rotacion_operacion_id || '').toLowerCase() === cleanOperacion
                && matchesActive
                && activeVersion > 0
                && Number(dev.rotacion_version_confirmada || 0) === activeVersion) {
                return {
                    device_uuid: dev.device_uuid,
                    secret_version: activeVersion,
                    secret_prefix: dev.secret_prefix,
                    operacion_id: cleanOperacion,
                    ya_confirmada: true
                };
            }

            throw createServiceError(404, 'ROTATION_PENDING_NOT_FOUND', 'No existe una rotación pendiente para este dispositivo.');
        });
    }

    async function solicitarReenrolamientoAdmin(dispositivoId, adminUserId = null, ipOrigen = null) {
        const id = parseInt(dispositivoId, 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_DEVICE_ID', 'ID de dispositivo inválido.');
        }

        const enrollmentToken = generateOpaqueToken('gwe_', 24);
        const enrollmentTokenHash = hashToken(enrollmentToken);
        const enrollSec = msToSeconds(enrollmentTtlMs, 60);

        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute('SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
            if (!rows || rows.length === 0) {
                throw createServiceError(404, 'DEVICE_NOT_FOUND', 'Dispositivo Gateway no encontrado.');
            }
            const dev = rows[0];
            if (dev.estado === 'REVOCADO') {
                throw createServiceError(409, 'GATEWAY_REVOKED', 'No se puede re-enrolar un dispositivo revocado.');
            }

            const nextVersion = Number(dev.secret_version || 1) + 1;
            const nextEpoch = Number(dev.sim_identity_epoch || 0) + 1;
            await reconciliarColaPorReinscripcion(conn, id, {
                actorTipo: 'ADMIN',
                actorId: adminUserId,
                ipOrigen
            });
            await conn.execute(
                `UPDATE sms_gateway_dispositivos
                 SET estado = 'PENDIENTE_ENROLAMIENTO',
                     secret_hash = NULL,
                     secret_prefix = NULL,
                     secret_version = ?,
                     enrollment_token_hash = ?,
                     enrollment_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND),
                     fcm_token = NULL,
                     sim_identity_mode = 'UNVERIFIED',
                     sim_card_id = NULL,
                     sim_is_embedded = NULL,
                     sim_iccid_hash = NULL,
                     iccid_accesible = 0,
                     sim_identity_epoch = ?,
                      sim_validada = 0,
                      requires_revalidation = 0,
                      last_sim_invalidation_code = NULL,
                      last_sim_invalidation_at = NULL,
                      dispatch_authorized_until = NULL,
                      secret_hash_pendiente = NULL,
                      secret_prefix_pendiente = NULL,
                      secret_version_pendiente = NULL,
                      secret_pendiente_expira_at = NULL,
                      rotacion_operacion_id = NULL,
                      rotacion_version_confirmada = NULL,
                      rotacion_confirmada_at = NULL
                 WHERE id = ?`,
                [nextVersion, enrollmentTokenHash, enrollSec, nextEpoch, id]
            );
            // F10.4/A2: sin dependencia de enrolamientos pendientes (tabla 006 inerte).

            const [updatedRows] = await conn.execute(
                'SELECT enrollment_expires_at FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1',
                [id]
            );
            const expiresAtRaw = (updatedRows && updatedRows[0] && updatedRows[0].enrollment_expires_at)
                ? updatedRows[0].enrollment_expires_at
                : new Date(Date.now() + enrollSec * 1000);
            const expiresAt = toUtcIsoString(expiresAtRaw);

            await registrarAuditoria(conn, {
                dispositivoId: id,
                eventoTipo: 'REENROLAMIENTO_SOLICITADO_ADMIN',
                actorTipo: 'ADMIN',
                actorId: adminUserId,
                detalle: { secret_version: nextVersion, previous_estado: dev.estado },
                ipOrigen
            });

            return {
                id,
                device_uuid: dev.device_uuid,
                nombre: dev.nombre,
                estado: 'PENDIENTE_ENROLAMIENTO',
                secret_version: nextVersion,
                enrollment_token: enrollmentToken,
                enrollment_expires_at: expiresAt
            };
        });
    }

    async function actualizarEstadoDispositivo(dispositivoId, nuevoEstado, adminUserId = null, ipOrigen = null) {
        const id = parseInt(dispositivoId, 10);
        const cleanEstado = String(nuevoEstado || '').trim().toUpperCase();
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_DEVICE_ID', 'ID de dispositivo inválido.');
        }
        if (!['ACTIVO', 'PAUSADO'].includes(cleanEstado)) {
            throw createServiceError(400, 'INVALID_DEVICE_STATE', 'Solo se permite cambiar entre ACTIVO y PAUSADO (usa /revocar para revocar).');
        }

        // MEDIO-N1: Transacción + FOR UPDATE + guarda estado <> 'REVOCADO' para impedir carrera con revocarDispositivo.
        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute('SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
            if (!rows || rows.length === 0) {
                throw createServiceError(404, 'DEVICE_NOT_FOUND', 'Dispositivo Gateway no encontrado.');
            }
            const dev = rows[0];
            if (dev.estado === 'REVOCADO') {
                throw createServiceError(409, 'GATEWAY_REVOKED', 'Un dispositivo revocado no puede reactivarse.');
            }
            if (dev.estado === 'PENDIENTE_ENROLAMIENTO') {
                throw createServiceError(409, 'DEVICE_NOT_ENROLLED', 'El dispositivo debe enrolarse primero.');
            }

            const [updRes] = await conn.execute(
                `UPDATE sms_gateway_dispositivos
                 SET estado = ?,
                     dispatch_authorized_until = CASE WHEN ? = 'PAUSADO' THEN NULL ELSE dispatch_authorized_until END
                 WHERE id = ? AND estado <> 'REVOCADO'`,
                [cleanEstado, cleanEstado, id]
            );
            if (updRes && updRes.affectedRows === 0) {
                throw createServiceError(409, 'GATEWAY_REVOKED', 'Un dispositivo revocado no puede reactivarse.');
            }

            await registrarAuditoria(conn, {
                dispositivoId: id,
                eventoTipo: cleanEstado === 'PAUSADO' ? 'DISPOSITIVO_PAUSADO' : 'DISPOSITIVO_ACTIVADO',
                actorTipo: 'ADMIN',
                actorId: adminUserId,
                ipOrigen
            });

            const [updated] = await conn.execute(`${DEVICE_SELECT_UTC_SQL} WHERE id = ? LIMIT 1`, [id]);
            return sanitizeDeviceRow(updated[0]);
        });
    }

    async function revocarDispositivo(dispositivoId, adminUserId = null, motivo = null, ipOrigen = null) {
        const id = parseInt(dispositivoId, 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_DEVICE_ID', 'ID de dispositivo inválido.');
        }

        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute('SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
            if (!rows || rows.length === 0) {
                throw createServiceError(404, 'DEVICE_NOT_FOUND', 'Dispositivo Gateway no encontrado.');
            }

            // F10.3/B (H-08.5): se conserva secret_hash/secret_prefix del
            // dispositivo revocado para que autenticarDispositivo pueda
            // verificar posesión del secreto ANTES de ramificar por estado.
            // Así, el 403 GATEWAY_REVOKED explícito (que Android usa para
            // limpiar credenciales) solo se emite a quien demuestra poseer
            // el secreto; sin él, la respuesta es el mismo 401 uniforme que
            // para un UUID inexistente o un secreto incorrecto. El hash
            // retenido no concede nada: revocado no autentica como ACTIVO,
            // no rota (409) y no se re-enrola por esta vía (409).
            await conn.execute(
                `UPDATE sms_gateway_dispositivos
                 SET estado = 'REVOCADO',
                     enrollment_token_hash = NULL,
                     enrollment_expires_at = NULL,
                     fcm_token = NULL,
                     sim_validada = 0,
                     dispatch_authorized_until = NULL,
                     secret_hash_pendiente = NULL,
                     secret_prefix_pendiente = NULL,
                     secret_version_pendiente = NULL,
                     secret_pendiente_expira_at = NULL,
                     revoked_by = ?,
                     revoked_at = UTC_TIMESTAMP()
                 WHERE id = ?`,
                [adminUserId || null, id]
            );
            // F10.4/A2: sin dependencia de enrolamientos pendientes (tabla 006 inerte).

            // Liberar también cualquier PENDIENTE pre-asignado a este dispositivo
            await conn.execute(
                `UPDATE sms_gateway_cola
                 SET dispositivo_asignado_id = NULL
                 WHERE dispositivo_asignado_id = ? AND estado = 'PENDIENTE'`,
                [id]
            );

            // Liberar mensajes RECIBIDO (sin /ack aún) de vuelta a PENDIENTE en orden determinista de id y sincronizar historial
            const [recibidoRows] = await conn.execute(
                `SELECT id, historial_id
                 FROM sms_gateway_cola
                 WHERE dispositivo_asignado_id = ?
                   AND estado = 'RECIBIDO'
                 ORDER BY id ASC
                 FOR UPDATE`,
                [id]
            );
            if (recibidoRows && recibidoRows.length > 0) {
                for (const rRow of recibidoRows) {
                    await conn.execute(
                        `UPDATE sms_gateway_cola
                         SET estado = 'PENDIENTE',
                             dispositivo_asignado_id = NULL,
                             lease_token = NULL,
                             lease_expires_at = NULL
                         WHERE id = ? AND estado = 'RECIBIDO'`,
                        [rRow.id]
                    );
                    if (rRow.historial_id) {
                        await conn.execute(
                            `UPDATE notificaciones_historial
                             SET estado = 'PENDIENTE',
                                 gateway_dispositivo_id = NULL
                             WHERE id = ? AND estado = 'RECIBIDO'`,
                            [rRow.historial_id]
                        );
                    }
                }
            }

            // Mensajes ya en EN_PROCESO (con /ack confirmado) pasan a UNCERTAIN_DISPATCH sin reintento automático
            const [uncertainRows] = await conn.execute(
                `SELECT id, mensaje_uuid, historial_id
                 FROM sms_gateway_cola
                 WHERE dispositivo_asignado_id = ?
                   AND estado = 'EN_PROCESO'
                 ORDER BY id ASC
                 FOR UPDATE`,
                [id]
            );
            if (uncertainRows && uncertainRows.length > 0) {
                for (const uRow of uncertainRows) {
                    await conn.execute(
                        `UPDATE sms_gateway_cola
                         SET estado = 'UNCERTAIN_DISPATCH',
                             lease_token = NULL,
                             lease_expires_at = NULL,
                             next_retry_at = NULL,
                             error_codigo = 'UNCERTAIN_DISPATCH_DEVICE_REVOKED',
                             error_detalle = 'Dispositivo revocado con envío en proceso; prohibido reintento automático.'
                         WHERE id = ? AND estado = 'EN_PROCESO'`,
                        [uRow.id]
                    );
                    if (uRow.historial_id) {
                        await conn.execute(
                            `UPDATE notificaciones_historial
                             SET estado = 'ERROR',
                                 error_codigo = 'UNCERTAIN_DISPATCH',
                                 detalle_respuesta = 'Dispositivo revocado durante despacho; sin reintento automático.'
                             WHERE id = ?`,
                            [uRow.historial_id]
                        );
                    }
                }
            }

            await registrarAuditoria(conn, {
                dispositivoId: id,
                eventoTipo: 'DISPOSITIVO_REVOCADO',
                actorTipo: 'ADMIN',
                actorId: adminUserId,
                detalle: { motivo: motivo ? String(motivo).slice(0, 200) : null },
                ipOrigen
            });

            const [updated] = await conn.execute(`${DEVICE_SELECT_UTC_SQL} WHERE id = ? LIMIT 1`, [id]);
            return sanitizeDeviceRow(updated[0]);
        });
    }

    async function registrarHeartbeat(device, payload = {}, ipOrigen = null) {
        const cleanSim = normalizeSimTelemetry(payload.sim);
        const dispatchSec = msToSeconds(dispatchTtlMs, 10);

        return runWithConnection(async (conn) => {
            const [devRows] = await conn.execute(
                'SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE',
                [device.id]
            );
            if (!devRows || devRows.length === 0) {
                throw createServiceError(404, 'DEVICE_NOT_FOUND', 'Dispositivo Gateway no encontrado.');
            }
            const freshDev = devRows[0];
            if (freshDev.estado === 'REVOCADO') {
                throw createServiceError(403, 'GATEWAY_REVOKED', 'El dispositivo Gateway ha sido revocado.');
            }
            if (freshDev.estado !== 'ACTIVO') {
                throw createServiceError(403, 'GATEWAY_DEVICE_NOT_ACTIVE', `El dispositivo no está activo (estado: ${freshDev.estado}).`);
            }

            let simValidada = Number(freshDev.sim_validada) === 1 ? 1 : 0;
            let simError = null;
            let requiresRevalidation = Number(freshDev.requires_revalidation) === 1 ? 1 : 0;

            if (cleanSim) {
                await actualizarTelemetriaObservada(conn, freshDev.id, cleanSim);
            }

            if (cleanSim && simValidada === 1) {
                const evalRes = verificarHuellaSimEstricta(freshDev, cleanSim);
                if (!evalRes.ok) {
                    simValidada = 0;
                    requiresRevalidation = 1;
                    simError = evalRes;
                    await invalidarSimDispositivo(conn, freshDev.id, evalRes.code, evalRes.message, cleanSim, ipOrigen);
                }
            }

            // F10.4/E2: el heartbeat ya no acepta FCM; fcm_token se limpia
            // (NULL) sin tocar el resto de la telemetria/estado del dispositivo.
            await conn.execute(
                `UPDATE sms_gateway_dispositivos
                 SET fcm_token = NULL,
                     modelo = COALESCE(?, modelo),
                     android_version = COALESCE(?, android_version),
                     oneui_version = COALESCE(?, oneui_version),
                     app_version = COALESCE(?, app_version),
                     read_phone_state_concedido = ?,
                     ecm_desbloqueado = ?,
                     bateria_sin_restricciones = ?,
                     ultimo_heartbeat_at = UTC_TIMESTAMP(),
                     dispatch_authorized_until = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)
                 WHERE id = ?`,
                [
                    payload.modelo ? String(payload.modelo).slice(0, 80) : null,
                    payload.androidVersion ? String(payload.androidVersion).slice(0, 32) : null,
                    payload.oneuiVersion ? String(payload.oneuiVersion).slice(0, 32) : null,
                    payload.appVersion ? String(payload.appVersion).slice(0, 40) : null,
                    payload.readPhoneStateConcedido ? 1 : 0,
                    payload.ecmDesbloqueado ? 1 : 0,
                    payload.bateriaSinRestricciones ? 1 : 0,
                    dispatchSec,
                    freshDev.id
                ]
            );

            const [hbRows] = await conn.execute(
                'SELECT dispatch_authorized_until FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1',
                [freshDev.id]
            );
            const dispatchUntilRaw = (hbRows && hbRows[0] && hbRows[0].dispatch_authorized_until)
                ? hbRows[0].dispatch_authorized_until
                : new Date(Date.now() + dispatchSec * 1000);

            await registrarAuditoria(conn, {
                dispositivoId: freshDev.id,
                eventoTipo: 'HEARTBEAT',
                actorTipo: 'DISPOSITIVO',
                actorId: freshDev.device_uuid,
                detalle: {
                    sim_validada: simValidada,
                    send_sms_concedido: payload.sendSmsConcedido ? 1 : 0,
                    sim_error: simError ? simError.code : null,
                    observed_sim: cleanSim || null
                },
                ipOrigen,
                throwOnError: false
            });

            const authorizedProfile = simValidada === 1
                ? sanitizeDeviceRow(freshDev).sim_autorizada
                : null;

            return {
                ok: true,
                estado: freshDev.estado,
                sim_identity_mode: freshDev.sim_identity_mode || 'UNVERIFIED',
                sim_identity_epoch: Number(freshDev.sim_identity_epoch || 0),
                sim_validada: simValidada,
                requires_revalidation: requiresRevalidation,
                sim_error: simError,
                authorized_sim_profile: authorizedProfile,
                dispatch_ttl_ms: dispatchTtlMs,
                dispatch_authorized_until: toUtcIsoString(dispatchUntilRaw),
                server_time_utc: new Date().toISOString()
            };
        });
    }

    async function encolarMensajeSms({
        destino,
        cuerpo,
        historialId = null,
        idempotencyKey = null,
        dispositivoAsignadoId = null,
        esPrueba = false,
        prioridad = 5,
        ttlMs = null,
        conn = null
    } = {}) {
        const runner = conn || pool;
        const destinatarioE164 = normalizeRecipientDestination('sms', destino);
        const cleanBody = typeof cuerpo === 'string' ? cuerpo.replace(/[\r\n\x00-\x1F\x7F]+/g, ' ').trim() : '';
        if (!cleanBody) {
            throw createServiceError(400, 'SMS_BODY_REQUIRED', 'El cuerpo del SMS es obligatorio.');
        }

        const mensajeUuid = crypto.randomUUID();
        const cleanIdempotency = (typeof idempotencyKey === 'string' && idempotencyKey.trim())
            ? idempotencyKey.trim().slice(0, 128)
            : (historialId ? `hist:${historialId}` : `uuid:${mensajeUuid}`);

        const [existing] = await runner.execute(
            `SELECT id, mensaje_uuid, idempotency_key, historial_id, destinatario_e164, estado, expires_at
             FROM sms_gateway_cola
             WHERE idempotency_key = ?
             LIMIT 1`,
            [cleanIdempotency]
        );
        if (existing && existing.length > 0) {
            return {
                ...existing[0],
                deduplicated: true
            };
        }

        const effectiveTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : defaultMessageTtlMs;
        const msgSec = msToSeconds(effectiveTtl, 30);
        const cleanPrioridad = Math.min(Math.max(parseInt(prioridad, 10) || 5, 1), 10);

        try {
            const [ins] = await runner.execute(
                `INSERT INTO sms_gateway_cola
                 (mensaje_uuid, idempotency_key, historial_id, dispositivo_asignado_id, destinatario_e164, cuerpo_sms, estado, prioridad, es_prueba, expires_at)
                 VALUES (?, ?, ?, ?, ?, ?, 'PENDIENTE', ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND))`,
                [
                    mensajeUuid,
                    cleanIdempotency,
                    historialId || null,
                    dispositivoAsignadoId || null,
                    destinatarioE164,
                    cleanBody,
                    cleanPrioridad,
                    esPrueba ? 1 : 0,
                    msgSec
                ]
            );

            const [qRows] = await runner.execute(
                'SELECT expires_at FROM sms_gateway_cola WHERE id = ? LIMIT 1',
                [ins.insertId]
            );
            const expiresAtRaw = (qRows && qRows[0] && qRows[0].expires_at)
                ? qRows[0].expires_at
                : new Date(Date.now() + msgSec * 1000);

            await registrarAuditoria(runner, {
                colaId: ins.insertId,
                mensajeUuid,
                eventoTipo: 'COLA_ENCOLADO',
                actorTipo: 'SISTEMA',
                detalle: { es_prueba: Boolean(esPrueba), prioridad: cleanPrioridad }
            });

            return {
                id: ins.insertId,
                mensaje_uuid: mensajeUuid,
                idempotency_key: cleanIdempotency,
                historial_id: historialId || null,
                destinatario_e164: destinatarioE164,
                estado: 'PENDIENTE',
                expires_at: toUtcIsoString(expiresAtRaw),
                deduplicated: false
            };
        } catch (err) {
            if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
                const [dupRows] = await runner.execute(
                    `SELECT id, mensaje_uuid, idempotency_key, historial_id, destinatario_e164, estado, expires_at
                     FROM sms_gateway_cola
                     WHERE idempotency_key = ?
                     LIMIT 1`,
                    [cleanIdempotency]
                );
                if (dupRows && dupRows.length > 0) {
                    return { ...dupRows[0], deduplicated: true };
                }
            }
            throw err;
        }
    }

    async function vincularHistorialACola(colaId, historialId) {
        if (!colaId || !historialId) return;
        await pool.execute(
            'UPDATE sms_gateway_cola SET historial_id = ? WHERE id = ? AND historial_id IS NULL',
            [historialId, colaId]
        );
    }

    async function reconciliarLeasesYExpirados(conn) {
        // MEDIO-N1: Usar FOR UPDATE SKIP LOCKED ordenado por id ASC para evitar contención/deadlocks por locks de rango en InnoDB.
        // 1. Mensajes PENDIENTE cuyo expires_at caducó
        const [expiredPending] = await conn.execute(
            `SELECT id, mensaje_uuid, historial_id
             FROM sms_gateway_cola
             WHERE estado = 'PENDIENTE'
               AND expires_at <= UTC_TIMESTAMP()
             ORDER BY id ASC
             FOR UPDATE SKIP LOCKED`
        );
        for (const row of expiredPending || []) {
            await conn.execute(
                `UPDATE sms_gateway_cola
                 SET estado = 'EXPIRADO',
                     error_codigo = 'SMS_QUEUE_EXPIRED',
                     error_detalle = 'La solicitud expiró en cola antes de ser despachada.'
                 WHERE id = ? AND estado = 'PENDIENTE'`,
                [row.id]
            );
            if (row.historial_id) {
                await conn.execute(
                    `UPDATE notificaciones_historial
                     SET estado = 'ERROR',
                         error_codigo = 'SMS_QUEUE_EXPIRED',
                         detalle_respuesta = 'La solicitud SMS expiró antes de ser despachada.'
                     WHERE id = ?`,
                    [row.historial_id]
                );
            }
        }

        // 2. Leases vencidos únicamente en RECIBIDO (sin /ack hacia EN_PROCESO): seguro reencolar si quedan intentos
        const [expiredRecibido] = await conn.execute(
            `SELECT id, mensaje_uuid, historial_id, intentos, max_intentos, expires_at,
                    (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS not_expired
             FROM sms_gateway_cola
             WHERE estado = 'RECIBIDO'
               AND lease_expires_at <= UTC_TIMESTAMP()
             ORDER BY id ASC
             FOR UPDATE SKIP LOCKED`
        );
        for (const row of expiredRecibido || []) {
            const nextIntentos = Number(row.intentos || 0) + 1;
            const notExpired = Boolean(Number(row.not_expired));
            if (nextIntentos < Number(row.max_intentos || DEFAULT_MAX_INTENTOS) && notExpired) {
                const backoffSec = Math.min(30 * Math.pow(2, nextIntentos - 1), 300);
                await conn.execute(
                    `UPDATE sms_gateway_cola
                     SET estado = 'PENDIENTE',
                         dispositivo_asignado_id = NULL,
                         intentos = ?,
                         lease_token = NULL,
                         lease_expires_at = NULL,
                         next_retry_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)
                     WHERE id = ? AND estado = 'RECIBIDO'`,
                    [nextIntentos, backoffSec, row.id]
                );
                if (row.historial_id) {
                    await conn.execute(
                        `UPDATE notificaciones_historial
                         SET estado = 'PENDIENTE',
                             gateway_dispositivo_id = NULL
                         WHERE id = ? AND estado = 'RECIBIDO'`,
                        [row.historial_id]
                    );
                }
            } else {
                const errCode = notExpired ? 'LEASE_EXPIRED_MAX_RETRIES' : 'SMS_QUEUE_EXPIRED';
                const nextEstado = notExpired ? 'ERROR' : 'EXPIRADO';
                await conn.execute(
                    `UPDATE sms_gateway_cola
                     SET estado = ?,
                         intentos = ?,
                         lease_token = NULL,
                         lease_expires_at = NULL,
                         error_codigo = ?,
                         error_detalle = 'El lease en estado RECIBIDO expiró sin confirmación ACK.'
                     WHERE id = ? AND estado = 'RECIBIDO'`,
                    [nextEstado, nextIntentos, errCode, row.id]
                );
                if (row.historial_id) {
                    await conn.execute(
                        `UPDATE notificaciones_historial
                         SET estado = 'ERROR',
                             error_codigo = ?,
                             detalle_respuesta = 'El dispositivo no confirmó inicio de despacho antes de vencer el lease.'
                         WHERE id = ?`,
                        [errCode, row.historial_id]
                    );
                }
            }
        }

        // 3. Leases vencidos en EN_PROCESO (/ack ya confirmado): NUNCA reencolar -> UNCERTAIN_DISPATCH
        const [expiredEnProceso] = await conn.execute(
            `SELECT id, mensaje_uuid, historial_id, dispositivo_asignado_id
             FROM sms_gateway_cola
             WHERE estado = 'EN_PROCESO'
               AND lease_expires_at <= UTC_TIMESTAMP()
             ORDER BY id ASC
             FOR UPDATE SKIP LOCKED`
        );
        for (const row of expiredEnProceso || []) {
            await conn.execute(
                `UPDATE sms_gateway_cola
                 SET estado = 'UNCERTAIN_DISPATCH',
                     lease_token = NULL,
                     lease_expires_at = NULL,
                     next_retry_at = NULL,
                     error_codigo = 'UNCERTAIN_DISPATCH_LEASE_EXPIRED',
                     error_detalle = 'El lease venció estando en EN_PROCESO; prohibido reintento automático para evitar duplicados.'
                 WHERE id = ? AND estado = 'EN_PROCESO'`,
                [row.id]
            );
            if (row.historial_id) {
                await conn.execute(
                    `UPDATE notificaciones_historial
                     SET estado = 'ERROR',
                         error_codigo = 'UNCERTAIN_DISPATCH',
                         detalle_respuesta = 'Despacho incierto por expiración de lease en EN_PROCESO; requiere revisión humana.'
                     WHERE id = ?`,
                    [row.historial_id]
                );
            }
            await registrarAuditoria(conn, {
                dispositivoId: row.dispositivo_asignado_id,
                colaId: row.id,
                mensajeUuid: row.mensaje_uuid,
                eventoTipo: 'COLA_UNCERTAIN_DISPATCH',
                actorTipo: 'SISTEMA',
                detalle: { reason: 'EN_PROCESO_LEASE_EXPIRED' }
            });
        }
    }

    function exigirPrecondicionesDispositivo(device, reportedSim) {
        if (!reportedSim) {
            throw createServiceError(409, 'SIM_TELEMETRY_REQUIRED', 'Se requiere telemetría de SIM en cada operación de despacho.');
        }
        if (device.estado !== 'ACTIVO') {
            throw createServiceError(403, 'GATEWAY_DEVICE_NOT_ACTIVE', `Dispositivo en estado ${device.estado}.`);
        }
        if (Number(device.send_sms_concedido) !== 1) {
            throw createServiceError(409, 'SEND_SMS_NOT_GRANTED', 'El dispositivo no tiene el permiso SEND_SMS concedido.');
        }
        if (Number(device.requires_revalidation) === 1) {
            throw createServiceError(409, 'SIM_REVALIDATION_REQUIRED', 'La SIM requiere revalidación administrativa explícita antes de despachar.');
        }
        const mode = device.sim_identity_mode || (Number(device.iccid_accesible) === 1 && device.sim_iccid_hash ? 'ICCID' : 'UNVERIFIED');
        if (Number(device.sim_validada) !== 1 || mode === 'UNVERIFIED') {
            throw createServiceError(409, 'SIM_IDENTITY_UNVERIFIED', 'La identidad física de la SIM BAIT no está verificada.');
        }
        const evalRes = verificarHuellaSimEstricta(device, reportedSim);
        if (!evalRes.ok) {
            return evalRes;
        }
        return { ok: true };
    }

    async function pullMensajes(device, {
        limit = 5,
        sim = null,
        ipOrigen = null,
        maxScanRounds = DEFAULT_PULL_MAX_ROUNDS,
        maxExamined = DEFAULT_PULL_MAX_EXAMINED,
        targetMensajeUuid = null
    } = {}) {
        const cleanSim = normalizeSimTelemetry(sim);
        if (!cleanSim) {
            throw createServiceError(409, 'SIM_TELEMETRY_REQUIRED', 'Se requiere telemetría de SIM en cada operación de despacho.');
        }

        const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 5, 1), 10);
        const windowSize = Math.max(safeLimit * DEFAULT_PULL_SCAN_WINDOW_MULTIPLIER, DEFAULT_PULL_MIN_WINDOW);
        const safeMaxRounds = Math.min(Math.max(parseInt(maxScanRounds, 10) || DEFAULT_PULL_MAX_ROUNDS, 1), 20);
        const safeMaxExamined = Math.min(Math.max(parseInt(maxExamined, 10) || DEFAULT_PULL_MAX_EXAMINED, windowSize), 1000);
        const leaseSec = msToSeconds(leaseTtlMs, 10);
        const dispatchSec = msToSeconds(dispatchTtlMs, 10);

        // Solución A (E1): Reconciliar expiraciones y leases vencidos en su propia transacción corta
        // previa al reclamo. Si falla SQL, runWithConnection ejecuta rollback y aborta pullMensajes
        // sin asumir éxito ni proseguir al despacho.
        await runWithConnection(async (reconcileConn) => {
            await reconciliarLeasesYExpirados(reconcileConn);
        });

        // Solución B (E1): Transacción independiente de reclamo en 2 pasos (sin filesort bloqueante).
        return runWithConnection(async (conn) => {
            const [devRows] = await conn.execute(
                `SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE`,
                [device.id]
            );
            if (!devRows || devRows.length === 0) {
                throw createServiceError(404, 'DEVICE_NOT_FOUND', 'Dispositivo Gateway no encontrado.');
            }
            const freshDev = devRows[0];
            await actualizarTelemetriaObservada(conn, freshDev.id, cleanSim);
            const pre = exigirPrecondicionesDispositivo(freshDev, cleanSim);
            if (!pre.ok) {
                // ALTO-N1: Persistir sim_validada=0 sobre el mismo conn bloqueado y confirmar commit antes de lanzar 409.
                await invalidarSimDispositivo(conn, freshDev.id, pre.code, pre.message, cleanSim, ipOrigen);
                return { __commitAndThrow: createServiceError(409, pre.code, pre.message) };
            }

            await conn.execute(
                `UPDATE sms_gateway_dispositivos
                 SET ultimo_heartbeat_at = UTC_TIMESTAMP(),
                     dispatch_authorized_until = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)
                 WHERE id = ?`,
                [dispatchSec, freshDev.id]
            );
            const [devTimeRows] = await conn.execute(
                'SELECT dispatch_authorized_until FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1',
                [freshDev.id]
            );
            const dispatchUntilRaw = (devTimeRows && devTimeRows[0] && devTimeRows[0].dispatch_authorized_until)
                ? devTimeRows[0].dispatch_authorized_until
                : new Date(Date.now() + dispatchSec * 1000);

            const mensajes = [];
            const seenIds = new Set();
            let hasCursor = false;
            let lastPrioridad = null;
            let lastId = null;
            let round = 0;
            let scannedTotal = 0;

            while (mensajes.length < safeLimit && round < safeMaxRounds && scannedTotal < safeMaxExamined) {
                round += 1;
                const remainingBudget = safeMaxExamined - scannedTotal;
                const batchLimit = Math.min(windowSize, remainingBudget);

                // Paso 1: Snapshot SIN bloqueo (cero FOR UPDATE) ordenado estrictamente por (prioridad ASC, id ASC).
                const cursorClause = hasCursor ? ' AND (prioridad, id) > (?, ?)' : '';
                const targetUuidClause = targetMensajeUuid ? ' AND mensaje_uuid = ? AND es_prueba = 1' : ' AND es_prueba = 0';
                const cursorParams = [freshDev.id];
                if (targetMensajeUuid) cursorParams.push(String(targetMensajeUuid).trim());
                if (hasCursor) cursorParams.push(lastPrioridad, lastId);
                const [candRows] = await conn.execute(
                    `SELECT id, prioridad
                     FROM sms_gateway_cola
                     WHERE estado = 'PENDIENTE'
                       AND (next_retry_at IS NULL OR next_retry_at <= UTC_TIMESTAMP())
                       AND expires_at > UTC_TIMESTAMP()
                       AND (dispositivo_asignado_id IS NULL OR dispositivo_asignado_id = ?)${targetUuidClause}${cursorClause}
                     ORDER BY prioridad ASC, id ASC
                     LIMIT ${batchLimit}`,
                    cursorParams
                );

                if (!candRows || candRows.length === 0) {
                    break;
                }

                const tail = candRows[candRows.length - 1];
                lastPrioridad = Number(tail.prioridad);
                lastId = Number(tail.id);
                hasCursor = true;

                // Paso 2: Reclamo individual puntual por PRIMARY KEY (id) con FOR UPDATE SKIP LOCKED.
                for (const cand of candRows) {
                    if (mensajes.length >= safeLimit || scannedTotal >= safeMaxExamined) {
                        break;
                    }
                    const candId = Number(cand.id);
                    if (!Number.isInteger(candId) || candId <= 0 || seenIds.has(candId)) {
                        continue;
                    }
                    seenIds.add(candId);
                    scannedTotal += 1;

                    const [claimedRows] = await conn.execute(
                        `SELECT id, mensaje_uuid, historial_id, destinatario_e164, cuerpo_sms, prioridad, es_prueba, intentos,
                                estado, next_retry_at, expires_at, dispositivo_asignado_id,
                                (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS message_vigente,
                                (next_retry_at IS NULL OR next_retry_at <= UTC_TIMESTAMP()) AS retry_ready
                         FROM sms_gateway_cola
                         WHERE id = ?
                           AND estado = 'PENDIENTE'
                           AND ${targetMensajeUuid ? 'es_prueba = 1' : 'es_prueba = 0'}
                           AND (next_retry_at IS NULL OR next_retry_at <= UTC_TIMESTAMP())
                           AND expires_at > UTC_TIMESTAMP()
                           AND (dispositivo_asignado_id IS NULL OR dispositivo_asignado_id = ?)
                         LIMIT 1
                         FOR UPDATE SKIP LOCKED`,
                        [candId, freshDev.id]
                    );

                    if (!claimedRows || claimedRows.length === 0) {
                        continue;
                    }

                    const row = claimedRows[0];
                    // Revalidación explícita post-bloqueo de fila y vigencia de autorización/SIM antes de mutar estado
                    if (
                        row.estado !== 'PENDIENTE'
                        || !Number(row.message_vigente)
                        || !Number(row.retry_ready)
                        || (row.dispositivo_asignado_id !== null && row.dispositivo_asignado_id !== undefined && Number(row.dispositivo_asignado_id) !== Number(freshDev.id))
                        || (targetMensajeUuid ? Number(row.es_prueba) !== 1 : Number(row.es_prueba) !== 0)
                        || freshDev.estado !== 'ACTIVO'
                        || Number(freshDev.sim_validada) !== 1
                        || !dispatchUntilRaw
                    ) {
                        continue;
                    }

                    const leaseToken = crypto.randomUUID();
                    const [updRes] = await conn.execute(
                        `UPDATE sms_gateway_cola
                         SET estado = 'RECIBIDO',
                             dispositivo_asignado_id = ?,
                             claimed_sim_epoch = ?,
                             lease_token = ?,
                             lease_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND),
                             recibido_at = UTC_TIMESTAMP()
                         WHERE id = ? AND estado = 'PENDIENTE'`,
                        [freshDev.id, Number(freshDev.sim_identity_epoch || 0), leaseToken, leaseSec, row.id]
                    );
                    if (updRes && updRes.affectedRows === 0) {
                        continue;
                    }

                    const [leaseRows] = await conn.execute(
                        'SELECT lease_expires_at FROM sms_gateway_cola WHERE id = ? LIMIT 1',
                        [row.id]
                    );
                    const leaseExpiresAtRaw = (leaseRows && leaseRows[0] && leaseRows[0].lease_expires_at)
                        ? leaseRows[0].lease_expires_at
                        : new Date(Date.now() + leaseSec * 1000);

                    if (row.historial_id) {
                        await conn.execute(
                            `UPDATE notificaciones_historial
                             SET estado = 'RECIBIDO',
                                 gateway_dispositivo_id = ?
                             WHERE id = ? AND estado = 'PENDIENTE'`,
                            [freshDev.id, row.historial_id]
                        );
                    }

                    mensajes.push({
                        mensaje_uuid: row.mensaje_uuid,
                        lease_token: leaseToken,
                        lease_expires_at: toUtcIsoString(leaseExpiresAtRaw),
                        destinatario_e164: row.destinatario_e164,
                        cuerpo_sms: row.cuerpo_sms,
                        prioridad: row.prioridad,
                        es_prueba: Number(row.es_prueba) === 1,
                        expires_at: toUtcIsoString(row.expires_at)
                    });
                }

                if (candRows.length < batchLimit) {
                    break;
                }
            }

            if (mensajes.length > 0) {
                await registrarAuditoria(conn, {
                    dispositivoId: freshDev.id,
                    eventoTipo: 'COLA_PULL',
                    actorTipo: 'DISPOSITIVO',
                    actorId: freshDev.device_uuid,
                    detalle: { count: mensajes.length, uuids: mensajes.map(m => m.mensaje_uuid) },
                    ipOrigen
                });
            }

            return {
                dispatch_ttl_ms: dispatchTtlMs,
                dispatch_authorized_until: toUtcIsoString(dispatchUntilRaw),
                lease_ttl_ms: leaseTtlMs,
                sim_identity_epoch: Number(freshDev.sim_identity_epoch || 0),
                server_time_utc: new Date().toISOString(),
                mensajes
            };
        });
    }

    async function ackMensaje(device, mensajeUuid, { leaseToken, sim = null, ipOrigen = null } = {}) {
        const cleanToken = typeof leaseToken === 'string' ? leaseToken.trim() : '';
        if (!cleanToken) {
            throw createServiceError(400, 'LEASE_TOKEN_REQUIRED', 'El lease_token es obligatorio para confirmar ACK.');
        }

        const cleanSim = normalizeSimTelemetry(sim);
        if (!cleanSim) {
            throw createServiceError(409, 'SIM_TELEMETRY_REQUIRED', 'Se requiere telemetría de SIM en cada operación de despacho.');
        }

        const enProcesoSec = msToSeconds(enProcesoLeaseTtlMs, 15);
        const dispatchSec = msToSeconds(dispatchTtlMs, 10);

        return runWithConnection(async (conn) => {
            const [devRows] = await conn.execute(
                `SELECT *,
                        (dispatch_authorized_until IS NOT NULL AND dispatch_authorized_until > UTC_TIMESTAMP()) AS dispatch_vigente
                 FROM sms_gateway_dispositivos
                 WHERE id = ?
                 LIMIT 1
                 FOR UPDATE`,
                [device.id]
            );
            if (!devRows || devRows.length === 0) {
                throw createServiceError(404, 'DEVICE_NOT_FOUND', 'Dispositivo Gateway no encontrado.');
            }
            const freshDev = devRows[0];
            await actualizarTelemetriaObservada(conn, freshDev.id, cleanSim);
            const pre = exigirPrecondicionesDispositivo(freshDev, cleanSim);
            if (!pre.ok) {
                // ALTO-N1: Usar conn (mismo titular del FOR UPDATE) y confirmar commit antes de lanzar 409.
                await invalidarSimDispositivo(conn, freshDev.id, pre.code, pre.message, cleanSim, ipOrigen);
                return { __commitAndThrow: createServiceError(409, pre.code, pre.message) };
            }
            if (!Number(freshDev.dispatch_vigente)) {
                throw createServiceError(409, 'DISPATCH_AUTHORIZATION_EXPIRED', 'La autorización de despacho expiró; requiere nuevo heartbeat o pull.');
            }

            // Invariante de concurrencia (Revisión 4): máximo 1 mensaje EN_PROCESO por dispositivo Gateway.
            const [busyRows] = await conn.execute(
                `SELECT id, mensaje_uuid
                 FROM sms_gateway_cola
                 WHERE dispositivo_asignado_id = ?
                   AND estado = 'EN_PROCESO'
                   AND mensaje_uuid <> ?
                 LIMIT 1
                 FOR UPDATE`,
                [freshDev.id, mensajeUuid]
            );
            if (busyRows && busyRows.length > 0) {
                await registrarAuditoria(conn, {
                    dispositivoId: freshDev.id,
                    colaId: busyRows[0].id,
                    mensajeUuid,
                    eventoTipo: 'COLA_ACK_RECHAZADO_OCUPADO',
                    actorTipo: 'DISPOSITIVO',
                    actorId: freshDev.device_uuid,
                    detalle: { en_proceso_uuid: busyRows[0].mensaje_uuid },
                    ipOrigen
                });
                return {
                    __commitAndThrow: createServiceError(
                        409,
                        'DEVICE_DISPATCH_BUSY',
                        'El dispositivo ya tiene un mensaje EN_PROCESO; solo se permite un despacho activo a la vez.'
                    )
                };
            }

            const [rows] = await conn.execute(
                `SELECT *,
                        (lease_expires_at IS NOT NULL AND lease_expires_at > UTC_TIMESTAMP()) AS lease_vigente,
                        (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS message_vigente
                 FROM sms_gateway_cola
                 WHERE mensaje_uuid = ?
                 LIMIT 1
                 FOR UPDATE`,
                [mensajeUuid]
            );
            if (!rows || rows.length === 0) {
                throw createServiceError(404, 'SMS_MESSAGE_NOT_FOUND', 'Solicitud SMS no encontrada.');
            }

            const row = rows[0];
            if (Number(row.dispositivo_asignado_id) !== Number(freshDev.id)) {
                throw createServiceError(403, 'SMS_NOT_ASSIGNED_TO_DEVICE', 'Esta solicitud no pertenece al dispositivo autenticado.');
            }
            if (row.estado !== 'RECIBIDO') {
                throw createServiceError(409, 'INVALID_ACK_STATE', `No se puede confirmar ACK en estado ${row.estado}.`);
            }
            if (!row.lease_token || row.lease_token !== cleanToken) {
                throw createServiceError(409, 'LEASE_TOKEN_MISMATCH', 'El lease_token no coincide.');
            }
            if (!Number(row.lease_vigente)) {
                throw createServiceError(409, 'LEASE_EXPIRED', 'El lease del mensaje expiró antes de confirmar ACK.');
            }
            if (!Number(row.message_vigente)) {
                // ALTO-N1: Persistir EXPIRADO sobre el mismo conn bloqueado y confirmar commit antes de lanzar 409.
                await conn.execute(
                    `UPDATE sms_gateway_cola
                     SET estado = 'EXPIRADO',
                         lease_token = NULL,
                         lease_expires_at = NULL,
                         error_codigo = 'SMS_QUEUE_EXPIRED',
                         error_detalle = 'La solicitud SMS expiró antes de confirmar ACK.'
                     WHERE id = ? AND estado = 'RECIBIDO'`,
                    [row.id]
                );
                if (row.historial_id) {
                    await conn.execute(
                        `UPDATE notificaciones_historial
                         SET estado = 'ERROR',
                             error_codigo = 'SMS_QUEUE_EXPIRED',
                             detalle_respuesta = 'La solicitud SMS expiró antes de confirmar ACK.'
                         WHERE id = ?`,
                        [row.historial_id]
                    );
                }
                await registrarAuditoria(conn, {
                    dispositivoId: freshDev.id,
                    colaId: row.id,
                    mensajeUuid: row.mensaje_uuid,
                    eventoTipo: 'COLA_EXPIRADO',
                    actorTipo: 'SISTEMA',
                    detalle: { reason: 'EXPIRED_BEFORE_ACK' },
                    ipOrigen
                });
                return { __commitAndThrow: createServiceError(409, 'SMS_MESSAGE_EXPIRED', 'La solicitud SMS ha expirado.') };
            }
            if (
                row.claimed_sim_epoch !== null
                && row.claimed_sim_epoch !== undefined
                && Number(row.claimed_sim_epoch) !== Number(freshDev.sim_identity_epoch || 0)
            ) {
                throw createServiceError(409, 'SIM_EPOCH_MISMATCH', 'La época de identidad SIM cambió desde que se reclamó el mensaje.');
            }

            await conn.execute(
                `UPDATE sms_gateway_dispositivos
                 SET ultimo_heartbeat_at = UTC_TIMESTAMP(),
                     dispatch_authorized_until = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)
                 WHERE id = ?`,
                [dispatchSec, freshDev.id]
            );
            const [devTimeRows] = await conn.execute(
                'SELECT dispatch_authorized_until FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1',
                [freshDev.id]
            );
            const dispatchUntilRaw = (devTimeRows && devTimeRows[0] && devTimeRows[0].dispatch_authorized_until)
                ? devTimeRows[0].dispatch_authorized_until
                : new Date(Date.now() + dispatchSec * 1000);

            await conn.execute(
                `UPDATE sms_gateway_cola
                 SET estado = 'EN_PROCESO',
                     en_proceso_at = UTC_TIMESTAMP(),
                     lease_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)
                 WHERE id = ?`,
                [enProcesoSec, row.id]
            );

            if (row.historial_id) {
                await conn.execute(
                    `UPDATE notificaciones_historial
                     SET estado = 'EN_PROCESO',
                         gateway_dispositivo_id = ?
                     WHERE id = ?`,
                    [freshDev.id, row.historial_id]
                );
            }

            await registrarAuditoria(conn, {
                dispositivoId: freshDev.id,
                colaId: row.id,
                mensajeUuid: row.mensaje_uuid,
                eventoTipo: 'COLA_ACK_EN_PROCESO',
                actorTipo: 'DISPOSITIVO',
                actorId: freshDev.device_uuid,
                ipOrigen
            });

            return {
                ok: true,
                mensaje_uuid: row.mensaje_uuid,
                estado: 'EN_PROCESO',
                dispatch_ttl_ms: dispatchTtlMs,
                dispatch_authorized_until: toUtcIsoString(dispatchUntilRaw),
                lease_ttl_ms: enProcesoLeaseTtlMs,
                server_time_utc: new Date().toISOString()
            };
        });
    }

    async function reportarResultado(device, mensajeUuid, {
        leaseToken = null,
        estadoResultado,
        errorCodigo = null,
        errorDetalle = null,
        preSendFailure = false,
        retryable = false,
        subIdUsado = null,
        carrierResultCode = null,
        isSimulatedHarness = false
    } = {}, ipOrigen = null) {
        const outcome = String(estadoResultado || '').trim().toUpperCase();
        if (!['ENVIADO', 'ENTREGADO', 'ENTREGA_FALLIDA', 'UNCERTAIN_DISPATCH', 'ERROR'].includes(outcome)) {
            throw createServiceError(400, 'INVALID_RESULT_STATE', 'estadoResultado debe ser ENVIADO, ENTREGADO, ENTREGA_FALLIDA, UNCERTAIN_DISPATCH o ERROR.');
        }

        const safeErrorDetail = errorDetalle ? sanitizeProviderDetail(errorDetalle, env) : null;
        const cleanErrorCode = errorCodigo ? String(errorCodigo).trim().slice(0, 80) : null;
        const cleanSubId = subIdUsado !== null && subIdUsado !== undefined ? parseInt(subIdUsado, 10) : null;
        const cleanCarrierCode = carrierResultCode !== null && carrierResultCode !== undefined ? parseInt(carrierResultCode, 10) : null;

        return runWithConnection(async (conn) => {
            const [devLockRows] = await conn.execute(
                `SELECT id FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE`,
                [device.id]
            );
            if (!devLockRows || devLockRows.length === 0) {
                throw createServiceError(404, 'DEVICE_NOT_FOUND', 'Dispositivo Gateway no encontrado.');
            }

            const registrarRechazoAutorizacion = async (eventoTipo, detalle, statusCode, code, message) => {
                await registrarAuditoria(conn, {
                    dispositivoId: device.id,
                    mensajeUuid,
                    eventoTipo,
                    actorTipo: 'DISPOSITIVO',
                    actorId: device.device_uuid,
                    detalle,
                    ipOrigen
                });
                const err = createServiceError(statusCode, code, message);
                err.__commitAndThrow = true;
                throw err;
            };

            const resolverAutorizacionDespacho = async (targetEstado) => {
                const [authRows] = await conn.execute(
                    `SELECT id, estado
                     FROM sms_gateway_dispatch_authorizations
                     WHERE dispositivo_id = ? AND mensaje_uuid = ? AND estado IN ('COMMITTED', 'COMPLETED', 'UNCERTAIN')
                     ORDER BY id ASC
                     FOR UPDATE`,
                    [device.id, mensajeUuid]
                );
                const rows = (Array.isArray(authRows) ? authRows : []).filter((r) => r
                    && Number.isFinite(Number(r.id))
                    && ['COMMITTED', 'COMPLETED', 'UNCERTAIN'].includes(r.estado));
                if (rows.length === 0) {
                    return null;
                }
                if (rows.length > 1) {
                    await registrarRechazoAutorizacion('DESPACHO_AUTORIZACION_AMBIGUA', {
                        resultado: outcome,
                        estado_objetivo: targetEstado,
                        auth_ids: rows.map((r) => Number(r.id)),
                        auth_estados: rows.map((r) => r.estado),
                    }, 409, 'DISPATCH_AUTH_AMBIGUOUS', 'Existen múltiples autorizaciones de despacho candidatas para este mensaje; se requiere reconciliación manual.');
                }
                const auth = rows[0];
                if (auth.estado !== 'COMMITTED') {
                    return { estado: auth.estado, yaResuelta: true, authId: Number(auth.id) };
                }
                const [updateResult] = await conn.execute(
                    `UPDATE sms_gateway_dispatch_authorizations
                     SET estado = ?, resolved_at = UTC_TIMESTAMP()
                     WHERE id = ? AND estado = 'COMMITTED'`,
                    [targetEstado, auth.id]
                );
                if (!updateResult || Number(updateResult.affectedRows) !== 1) {
                    throw createServiceError(409, 'DISPATCH_AUTH_RESOLUTION_CONFLICT', 'No fue posible resolver la autorización de despacho comprometida.');
                }
                await registrarAuditoria(conn, {
                    dispositivoId: device.id,
                    mensajeUuid,
                    eventoTipo: 'DESPACHO_AUTORIZACION_RESUELTA',
                    actorTipo: 'DISPOSITIVO',
                    actorId: device.device_uuid,
                    detalle: { auth_id: auth.id, estado_anterior: 'COMMITTED', estado_nuevo: targetEstado, resultado: outcome },
                    ipOrigen
                });
                return { estado: targetEstado, yaResuelta: false, authId: Number(auth.id) };
            };

            const exigirAutorizacionParaExito = async ({ permitirPreviamenteResuelta }) => {
                const res = await resolverAutorizacionDespacho('COMPLETED');
                if (!res) {
                    await registrarRechazoAutorizacion('DESPACHO_RESULTADO_SIN_AUTORIZACION', {
                        resultado: outcome,
                    }, 409, 'DISPATCH_AUTH_NOT_COMMITTED', 'No existe una autorización de despacho COMMITTED válida para reportar un resultado exitoso.');
                }
                if (res.estado === 'UNCERTAIN') {
                    await registrarRechazoAutorizacion('DESPACHO_RESULTADO_CON_AUTORIZACION_INCIERTA', {
                        resultado: outcome,
                        auth_id: res.authId,
                    }, 409, 'DISPATCH_AUTH_UNCERTAIN', 'La autorización de despacho está UNCERTAIN y no puede convertirse en un resultado exitoso.');
                }
                if (res.yaResuelta && !permitirPreviamenteResuelta) {
                    await registrarRechazoAutorizacion('DESPACHO_RESULTADO_CON_AUTORIZACION_COMPLETADA', {
                        resultado: outcome,
                        auth_id: res.authId,
                    }, 409, 'DISPATCH_AUTH_ALREADY_COMPLETED', 'La autorización de despacho ya fue completada por un intento previo; este UUID no puede despacharse de nuevo.');
                }
                return res.estado;
            };

            const resolverAutorizacionNoExitosa = async (targetEstado) => {
                const res = await resolverAutorizacionDespacho(targetEstado);
                if (!res) {
                    return null;
                }
                if (res.estado === 'UNCERTAIN' && targetEstado !== 'UNCERTAIN') {
                    await registrarRechazoAutorizacion('DESPACHO_RESULTADO_CON_AUTORIZACION_INCIERTA', {
                        resultado: outcome,
                        auth_id: res.authId,
                    }, 409, 'DISPATCH_AUTH_UNCERTAIN', 'La autorización de despacho está UNCERTAIN; no puede aceptarse este resultado.');
                }
                if (res.estado === 'COMPLETED' && (targetEstado === 'UNCERTAIN' || res.yaResuelta)) {
                    await registrarRechazoAutorizacion('DESPACHO_RESULTADO_CON_AUTORIZACION_COMPLETADA', {
                        resultado: outcome,
                        auth_id: res.authId,
                    }, 409, 'DISPATCH_AUTH_ALREADY_COMPLETED', 'La autorización de despacho ya fue completada por un intento previo; este UUID no puede despacharse de nuevo.');
                }
                return res.estado;
            };

            const [rows] = await conn.execute(
                `SELECT *,
                        (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS message_vigente
                 FROM sms_gateway_cola
                 WHERE mensaje_uuid = ?
                 LIMIT 1
                 FOR UPDATE`,
                [mensajeUuid]
            );
            if (!rows || rows.length === 0) {
                throw createServiceError(404, 'SMS_MESSAGE_NOT_FOUND', 'Solicitud SMS no encontrada.');
            }
            const row = rows[0];
            if (Number(row.dispositivo_asignado_id) !== Number(device.id)) {
                throw createServiceError(403, 'SMS_NOT_ASSIGNED_TO_DEVICE', 'Esta solicitud no pertenece al dispositivo autenticado.');
            }

            if (outcome === 'ENTREGA_FALLIDA') {
                // F10.4/C1: diagnostico de entrega fallida reportado por Android
                // tras un envio aceptado. NO es un nuevo estado de cola: la fila
                // conserva ENVIADO (ya aceptado por radio) y solo registra
                // entrega_fallida_at/entrega_fallida_error_codigo (migracion 007)
                // + auditoria COLA_ENTREGA_FALLIDA. Nunca reenvia el SMS.
                // El lease ya fue liberado por la transicion a ENVIADO, por lo
                // que no se exige lease_token: basta dispositivo autenticado
                // propietario, UUID correcto y cola en ENVIADO.
                if (row.estado === 'ENTREGADO') {
                    // Tardio tras ENTREGADO: la entrega confirmada prevalece.
                    // No-op idempotente, sin sobrescribir ni auditar un diagnostico
                    // contradictorio.
                    return { ok: true, mensaje_uuid: row.mensaje_uuid, estado: 'ENTREGADO', idempotent: true, entrega_fallida_ignored: true };
                }
                if (row.estado !== 'ENVIADO') {
                    throw createServiceError(
                        409,
                        'INVALID_RESULT_TRANSITION',
                        `ENTREGA_FALLIDA solo se acepta sobre una cola ENVIADO; estado actual: ${row.estado}.`
                    );
                }
                if (row.entrega_fallida_at) {
                    // Duplicado: ya registrado, sin segundo evento de auditoria.
                    return { ok: true, mensaje_uuid: row.mensaje_uuid, estado: 'ENVIADO', idempotent: true, entrega_fallida: true };
                }
                const entregaError = cleanErrorCode || 'DELIVERED_CALLBACK_FAILED';
                const [updEntrega] = await conn.execute(
                    `UPDATE sms_gateway_cola
                     SET entrega_fallida_at = UTC_TIMESTAMP(),
                         entrega_fallida_error_codigo = ?,
                         carrier_result_code = COALESCE(?, carrier_result_code)
                     WHERE id = ? AND estado = 'ENVIADO' AND entrega_fallida_at IS NULL`,
                    [entregaError, Number.isFinite(cleanCarrierCode) ? cleanCarrierCode : null, row.id]
                );
                if (!updEntrega || Number(updEntrega.affectedRows) !== 1) {
                    // Carrera con un reporte concurrente equivalente: idempotente.
                    return { ok: true, mensaje_uuid: row.mensaje_uuid, estado: 'ENVIADO', idempotent: true, entrega_fallida: true };
                }
                if (row.historial_id) {
                    // El historial conserva ENVIADO y muestra el diagnostico.
                    await conn.execute(
                        `UPDATE notificaciones_historial
                         SET estado = 'ENVIADO',
                             error_codigo = ?,
                             detalle_respuesta = ?
                         WHERE id = ?`,
                        [entregaError, safeErrorDetail || 'Callback DELIVERED fallido en dispositivo: SMS enviado, no entregado.', row.historial_id]
                    );
                }
                await registrarAuditoria(conn, {
                    dispositivoId: device.id,
                    colaId: row.id,
                    mensajeUuid: row.mensaje_uuid,
                    eventoTipo: 'COLA_ENTREGA_FALLIDA',
                    actorTipo: 'DISPOSITIVO',
                    actorId: device.device_uuid,
                    detalle: { error_codigo: entregaError, carrier_result_code: cleanCarrierCode },
                    ipOrigen
                });
                return { ok: true, mensaje_uuid: row.mensaje_uuid, estado: 'ENVIADO', entrega_fallida: true };
            }

            if (outcome === 'ENTREGADO') {
                // MEDIO-N3: Exigir secuencia estricta EN_PROCESO -> ENVIADO -> ENTREGADO (solo idempotente si ya está ENTREGADO).
                if (row.estado === 'ENTREGADO') {
                    const dispatchAuthorization = await exigirAutorizacionParaExito({ permitirPreviamenteResuelta: true });
                    return { ok: true, mensaje_uuid: row.mensaje_uuid, estado: 'ENTREGADO', idempotent: true, dispatch_authorization: dispatchAuthorization };
                }
                if (row.estado !== 'ENVIADO') {
                    if (row.estado === 'UNCERTAIN_DISPATCH') {
                        await registrarAuditoria(conn, {
                            dispositivoId: device.id,
                            colaId: row.id,
                            mensajeUuid: row.mensaje_uuid,
                            eventoTipo: 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN',
                            actorTipo: 'DISPOSITIVO',
                            actorId: device.device_uuid,
                            detalle: { outcome, carrier_result_code: cleanCarrierCode },
                            ipOrigen
                        });
                        // F8-OBS-2: confirmar la auditoria antes de lanzar el rechazo (sin mutar la cola).
                        return { __commitAndThrow: createServiceError(
                            409,
                            'INVALID_RESULT_TRANSITION',
                            `Se requiere confirmación previa ENVIADO (callback SENT RESULT_OK) antes de marcar ENTREGADO; estado actual: ${row.estado}.`
                        ) };
                    }
                    throw createServiceError(
                        409,
                        'INVALID_RESULT_TRANSITION',
                        `Se requiere confirmación previa ENVIADO (callback SENT RESULT_OK) antes de marcar ENTREGADO; estado actual: ${row.estado}.`
                    );
                }
                const dispatchAuthorization = await exigirAutorizacionParaExito({ permitirPreviamenteResuelta: true });
                await conn.execute(
                    `UPDATE sms_gateway_cola
                     SET estado = 'ENTREGADO',
                         entregado_at = UTC_TIMESTAMP(),
                         lease_token = NULL,
                         lease_expires_at = NULL,
                         sub_id_usado = COALESCE(?, sub_id_usado),
                         carrier_result_code = COALESCE(?, carrier_result_code)
                     WHERE id = ?`,
                    [Number.isFinite(cleanSubId) ? cleanSubId : null, Number.isFinite(cleanCarrierCode) ? cleanCarrierCode : null, row.id]
                );
                if (row.historial_id) {
                    await conn.execute(
                        `UPDATE notificaciones_historial
                         SET estado = 'ENTREGADO',
                             entregado_at = UTC_TIMESTAMP(),
                             error_codigo = NULL,
                             detalle_respuesta = ?
                         WHERE id = ?`,
                        [safeErrorDetail || 'Entrega técnica confirmada en dispositivo destinatario (callback DELIVERED RESULT_OK).', row.historial_id]
                    );
                }
                await registrarAuditoria(conn, {
                    dispositivoId: device.id,
                    colaId: row.id,
                    mensajeUuid: row.mensaje_uuid,
                    eventoTipo: 'COLA_ENTREGADO',
                    actorTipo: 'DISPOSITIVO',
                    actorId: device.device_uuid,
                    detalle: { carrier_result_code: cleanCarrierCode },
                    ipOrigen
                });
                return { ok: true, mensaje_uuid: row.mensaje_uuid, estado: 'ENTREGADO', dispatch_authorization: dispatchAuthorization };
            }

            if (outcome === 'ENVIADO') {
                if (row.estado === 'ENVIADO' || row.estado === 'ENTREGADO') {
                    const dispatchAuthorization = await exigirAutorizacionParaExito({ permitirPreviamenteResuelta: true });
                    return { ok: true, mensaje_uuid: row.mensaje_uuid, estado: row.estado, idempotent: true, dispatch_authorization: dispatchAuthorization };
                }
                if (row.estado !== 'EN_PROCESO') {
                    if (row.estado === 'UNCERTAIN_DISPATCH') {
                        await registrarAuditoria(conn, {
                            dispositivoId: device.id,
                            colaId: row.id,
                            mensajeUuid: row.mensaje_uuid,
                            eventoTipo: 'COLA_RESULTADO_TARDIO_SOBRE_UNCERTAIN',
                            actorTipo: 'DISPOSITIVO',
                            actorId: device.device_uuid,
                            detalle: { outcome, carrier_result_code: cleanCarrierCode },
                            ipOrigen
                        });
                        // F8-OBS-2: confirmar la auditoria antes de lanzar el rechazo (sin mutar la cola).
                        return { __commitAndThrow: createServiceError(409, 'INVALID_RESULT_TRANSITION', `Se requiere ACK previo (EN_PROCESO) antes de marcar ENVIADO; estado actual: ${row.estado}.`) };
                    }
                    throw createServiceError(409, 'INVALID_RESULT_TRANSITION', `Se requiere ACK previo (EN_PROCESO) antes de marcar ENVIADO; estado actual: ${row.estado}.`);
                }
                if (!leaseToken || row.lease_token !== String(leaseToken).trim()) {
                    throw createServiceError(409, 'LEASE_TOKEN_MISMATCH', 'El lease_token no coincide para reportar resultado.');
                }

                const dispatchAuthorization = await exigirAutorizacionParaExito({ permitirPreviamenteResuelta: false });
                await conn.execute(
                    `UPDATE sms_gateway_cola
                     SET estado = 'ENVIADO',
                         enviado_at = UTC_TIMESTAMP(),
                         lease_token = NULL,
                         lease_expires_at = NULL,
                         sub_id_usado = ?,
                         carrier_result_code = ?,
                         error_codigo = NULL,
                         error_detalle = NULL
                     WHERE id = ?`,
                    [
                        Number.isFinite(cleanSubId) ? cleanSubId : null,
                        Number.isFinite(cleanCarrierCode) ? cleanCarrierCode : null,
                        row.id
                    ]
                );
                if (row.historial_id) {
                    await conn.execute(
                        `UPDATE notificaciones_historial
                         SET estado = 'ENVIADO',
                             provider_message_id = ?,
                             gateway_dispositivo_id = ?,
                             error_codigo = NULL,
                             detalle_respuesta = ?
                         WHERE id = ?`,
                        [
                            row.mensaje_uuid,
                            device.id,
                            safeErrorDetail || 'Callback SENT de Android completado con Activity.RESULT_OK.',
                            row.historial_id
                        ]
                    );
                }
                await registrarAuditoria(conn, {
                    dispositivoId: device.id,
                    colaId: row.id,
                    mensajeUuid: row.mensaje_uuid,
                    eventoTipo: isSimulatedHarness ? 'SIMULATED_NOOP_DISPATCH' : 'COLA_ENVIADO',
                    actorTipo: 'DISPOSITIVO',
                    actorId: device.device_uuid,
                    detalle: isSimulatedHarness
                        ? { simulated: true, transport: 'NoOpSmsTransport', sms_manager_invoked: false, sub_id_usado: cleanSubId, carrier_result_code: cleanCarrierCode }
                        : { sub_id_usado: cleanSubId, carrier_result_code: cleanCarrierCode },
                    ipOrigen
                });
                return { ok: true, mensaje_uuid: row.mensaje_uuid, estado: 'ENVIADO', dispatch_authorization: dispatchAuthorization };
            }

            if (outcome === 'UNCERTAIN_DISPATCH' && row.estado === 'UNCERTAIN_DISPATCH') {
                const dispatchAuthorization = await resolverAutorizacionNoExitosa('UNCERTAIN');
                return { ok: true, mensaje_uuid: row.mensaje_uuid, estado: 'UNCERTAIN_DISPATCH', retryable: false, idempotent: true, dispatch_authorization: dispatchAuthorization };
            }

            // Guard estricto de máquina de estados (CRÍTICO-1): solo RECIBIDO y EN_PROCESO
            // aceptan transiciones de ERROR o UNCERTAIN_DISPATCH; jamás sobrescribir estados
            // terminales o no activos (ENVIADO, ENTREGADO, CANCELADO, EXPIRADO, PENDIENTE, ERROR, UNCERTAIN_DISPATCH).
            if (!['RECIBIDO', 'EN_PROCESO'].includes(row.estado)) {
                throw createServiceError(
                    409,
                    'INVALID_RESULT_TRANSITION',
                    `No se puede reportar ${outcome} desde estado ${row.estado}.`
                );
            }

            if (!leaseToken || row.lease_token !== String(leaseToken).trim()) {
                throw createServiceError(409, 'LEASE_TOKEN_MISMATCH', 'El lease_token no coincide para reportar resultado.');
            }

            // Política estricta: si estaba en EN_PROCESO y NO fue un fallo síncrono previo al envío,
            // o si el dispositivo reporta UNCERTAIN_DISPATCH, NUNCA reintentar automáticamente.
            const isUncertain = outcome === 'UNCERTAIN_DISPATCH' || (row.estado === 'EN_PROCESO' && !preSendFailure);
            if (isUncertain) {
                const dispatchAuthorization = await resolverAutorizacionNoExitosa('UNCERTAIN');
                const errCodeFinal = cleanErrorCode || 'UNCERTAIN_DISPATCH';
                const errDetFinal = safeErrorDetail || 'Despacho interrumpido tras confirmar ACK/sendTextMessage; prohibido reintento automático.';
                await conn.execute(
                    `UPDATE sms_gateway_cola
                     SET estado = 'UNCERTAIN_DISPATCH',
                         lease_token = NULL,
                         lease_expires_at = NULL,
                         next_retry_at = NULL,
                         error_codigo = ?,
                         error_detalle = ?,
                         sub_id_usado = COALESCE(?, sub_id_usado),
                         carrier_result_code = COALESCE(?, carrier_result_code)
                     WHERE id = ?`,
                    [
                        errCodeFinal,
                        errDetFinal,
                        Number.isFinite(cleanSubId) ? cleanSubId : null,
                        Number.isFinite(cleanCarrierCode) ? cleanCarrierCode : null,
                        row.id
                    ]
                );
                if (row.historial_id) {
                    await conn.execute(
                        `UPDATE notificaciones_historial
                         SET estado = 'ERROR',
                             error_codigo = 'UNCERTAIN_DISPATCH',
                             detalle_respuesta = ?
                         WHERE id = ?`,
                        [errDetFinal, row.historial_id]
                    );
                }
                await registrarAuditoria(conn, {
                    dispositivoId: device.id,
                    colaId: row.id,
                    mensajeUuid: row.mensaje_uuid,
                    eventoTipo: 'COLA_UNCERTAIN_DISPATCH',
                    actorTipo: 'DISPOSITIVO',
                    actorId: device.device_uuid,
                    detalle: { error_codigo: errCodeFinal },
                    ipOrigen
                });
                return { ok: true, mensaje_uuid: row.mensaje_uuid, estado: 'UNCERTAIN_DISPATCH', retryable: false, dispatch_authorization: dispatchAuthorization };
            }

            // Fallo explícito pre-envío (sin haber invocado sendTextMessage en radio).
            // Etapa 1N, política A1: un UUID admite como máximo un intento de despacho;
            // tras la autorización terminal COMPLETED no existe reintento automático del
            // mismo UUID, así que el mensaje cierra en ERROR sin prometer retryScheduled.
            // Una recuperación manual implicará un mensaje nuevo con UUID distinto.
            const dispatchAuthorization = await resolverAutorizacionNoExitosa('COMPLETED');
            const nextIntentos = Number(row.intentos || 0) + 1;

            await conn.execute(
                `UPDATE sms_gateway_cola
                 SET estado = 'ERROR',
                     intentos = ?,
                     lease_token = NULL,
                     lease_expires_at = NULL,
                     next_retry_at = NULL,
                     error_codigo = ?,
                     error_detalle = ?
                 WHERE id = ?`,
                [nextIntentos, cleanErrorCode || 'SMS_SEND_ERROR', safeErrorDetail || 'Error enviando SMS.', row.id]
            );
            if (row.historial_id) {
                await conn.execute(
                    `UPDATE notificaciones_historial
                     SET estado = 'ERROR',
                         error_codigo = ?,
                         detalle_respuesta = ?
                     WHERE id = ?`,
                    [cleanErrorCode || 'SMS_SEND_ERROR', safeErrorDetail || 'Error enviando SMS.', row.historial_id]
                );
            }
            await registrarAuditoria(conn, {
                dispositivoId: device.id,
                colaId: row.id,
                mensajeUuid: row.mensaje_uuid,
                eventoTipo: 'COLA_ERROR',
                actorTipo: 'DISPOSITIVO',
                actorId: device.device_uuid,
                detalle: { error_codigo: cleanErrorCode, pre_send_failure: true, politica: 'A1' },
                ipOrigen
            });
            return { ok: true, mensaje_uuid: row.mensaje_uuid, estado: 'ERROR', retryable: false, dispatch_authorization: dispatchAuthorization };
        });
    }

    async function listarDispositivos() {
        const [rows] = await pool.execute(
            `${DEVICE_SELECT_WITH_COMMITTED_SQL}
             ORDER BY id DESC`
        );
        return (rows || []).map(sanitizeDeviceRow);
    }

    async function listarCola({ estado = null, dispositivoId = null, incluirPruebas = false, limit = 50, offset = 0 } = {}) {
        let whereSql = ' WHERE 1=1';
        const params = [];
        if (!incluirPruebas) {
            whereSql += ' AND es_prueba = 0';
        }
        if (estado && COLA_ESTADOS.includes(String(estado).toUpperCase())) {
            whereSql += ' AND estado = ?';
            params.push(String(estado).toUpperCase());
        }
        if (dispositivoId) {
            whereSql += ' AND dispositivo_asignado_id = ?';
            params.push(parseInt(dispositivoId, 10));
        }
        const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
        const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);

        const [[countRow]] = await pool.execute(`SELECT COUNT(*) AS total FROM sms_gateway_cola${whereSql}`, params);
        const [rows] = await pool.execute(
            `SELECT id, mensaje_uuid, idempotency_key, historial_id, dispositivo_asignado_id,
                    destinatario_e164, cuerpo_sms, estado, prioridad, es_prueba, intentos, max_intentos,
                     expires_at, recibido_at, en_proceso_at, enviado_at, entregado_at,
                     entrega_fallida_at, entrega_fallida_error_codigo,
                     error_codigo, error_detalle, sub_id_usado, carrier_result_code,
                    created_at, updated_at,
                    CONVERT_TZ(created_at, @@session.time_zone, '+00:00') AS created_at_utc,
                    CONVERT_TZ(updated_at, @@session.time_zone, '+00:00') AS updated_at_utc
             FROM sms_gateway_cola${whereSql}
             ORDER BY id DESC
             LIMIT ${safeLimit} OFFSET ${safeOffset}`,
            params
        );
        const registros = (rows || []).map(r => ({
            ...r,
            expires_at: toUtcIsoString(r.expires_at),
            recibido_at: toUtcIsoString(r.recibido_at),
            en_proceso_at: toUtcIsoString(r.en_proceso_at),
            enviado_at: toUtcIsoString(r.enviado_at),
            entregado_at: toUtcIsoString(r.entregado_at),
            entrega_fallida_at: toUtcIsoString(r.entrega_fallida_at),
            created_at: r.created_at_utc ? toUtcIsoString(r.created_at_utc) : sessionDateTimeToUtcIso(r.created_at),
            updated_at: r.updated_at_utc ? toUtcIsoString(r.updated_at_utc) : sessionDateTimeToUtcIso(r.updated_at)
        }));
        return {
            total: countRow ? Number(countRow.total) : 0,
            limit: safeLimit,
            offset: safeOffset,
            server_time_utc: new Date().toISOString(),
            registros
        };
    }

    async function reencolarManual(colaId, adminUserId = null, ipOrigen = null, motivo = null) {
        const id = parseInt(colaId, 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_QUEUE_ID', 'ID de cola inválido.');
        }
        const msgSec = msToSeconds(defaultMessageTtlMs, 30);

        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute('SELECT * FROM sms_gateway_cola WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
            if (!rows || rows.length === 0) {
                throw createServiceError(404, 'QUEUE_ITEM_NOT_FOUND', 'Solicitud de cola no encontrada.');
            }
            const row = rows[0];
            if (row.estado === 'UNCERTAIN_DISPATCH') {
                throw createServiceError(409, 'REQUEUE_UNCERTAIN_FORBIDDEN', 'Un despacho incierto (UNCERTAIN_DISPATCH) nunca se reencola: podría duplicar un SMS ya emitido. Requiere reconciliación manual previa.');
            }
            if (row.estado === 'ENVIADO' || row.estado === 'ENTREGADO') {
                throw createServiceError(409, 'REQUEUE_ALREADY_SENT', 'Un mensaje ya enviado o entregado no puede reencolarse como continuación del mismo despacho; cualquier envío adicional debe ser una operación nueva y explícita.');
            }
            if (!['ERROR', 'EXPIRADO'].includes(row.estado)) {
                throw createServiceError(409, 'INVALID_REQUEUE_STATE', `Solo pueden reencolarse manualmente registros en ERROR (fallo pre-envío confirmado) o EXPIRADO sin despacho (actual: ${row.estado}).`);
            }

            const intentosActuales = Number(row.intentos || 0);
            const maxIntentos = Number(row.max_intentos || 3);
            if (intentosActuales >= maxIntentos) {
                throw createServiceError(409, 'REQUEUE_ATTEMPT_LIMIT_EXCEEDED', `El límite de intentos (${intentosActuales}/${maxIntentos}) ya fue alcanzado; no procede un nuevo intento para esta cadena.`);
            }

            const cleanMotivo = typeof motivo === 'string' ? motivo.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
            if (!cleanMotivo) {
                throw createServiceError(400, 'REQUEUE_REASON_REQUIRED', 'El motivo del reencolado manual es obligatorio.');
            }

            const nuevoUuid = crypto.randomUUID();
            const cleanIdempotency = `manual-requeue:${nuevoUuid}`;

            // Historial nuevo PENDIENTE enlazado a la nueva fila de cola: sin este
            // enlace, los cambios de estado del reencolado nunca llegarian al
            // historial de notificaciones. La fila e historial anteriores quedan
            // terminales e intactos como registro del intento original.
            let nuevoHistorialId = null;
            if (row.historial_id) {
                const [histRows] = await conn.execute('SELECT * FROM notificaciones_historial WHERE id = ? LIMIT 1 FOR UPDATE', [row.historial_id]);
                const hist = histRows && histRows[0];
                if (hist) {
                    const payloadCtx = hist.payload_contexto === null || hist.payload_contexto === undefined
                        ? null
                        : (typeof hist.payload_contexto === 'string' ? hist.payload_contexto : JSON.stringify(hist.payload_contexto));
                    const [hIns] = await conn.execute(
                        `INSERT INTO notificaciones_historial
                         (evento_id, evento_codigo, canal, destinatario_id, destinatario_nombre, destinatario_destino, es_prueba, estado, proveedor, provider_message_id, asunto_renderizado, mensaje_resumen, error_codigo, detalle_respuesta, payload_contexto, usuario_disparador_id, duracion_ms)
                         VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDIENTE', ?, NULL, ?, ?, NULL, ?, ?, ?, NULL)`,
                        [
                            hist.evento_id || null,
                            hist.evento_codigo,
                            hist.canal,
                            hist.destinatario_id || null,
                            hist.destinatario_nombre || null,
                            hist.destinatario_destino,
                            hist.es_prueba ? 1 : 0,
                            hist.proveedor || 'android_gateway',
                            hist.asunto_renderizado || null,
                            hist.mensaje_resumen || String(row.cuerpo_sms || '').slice(0, 500),
                            `Reencolado manual administrativo del mensaje #${id} (${row.mensaje_uuid}); motivo: ${cleanMotivo}`.slice(0, 900),
                            payloadCtx,
                            hist.usuario_disparador_id || null
                        ]
                    );
                    nuevoHistorialId = hIns.insertId || null;
                }
            }

            const [ins] = await conn.execute(
                `INSERT INTO sms_gateway_cola
                 (mensaje_uuid, idempotency_key, historial_id, dispositivo_asignado_id, destinatario_e164, cuerpo_sms, estado, prioridad, es_prueba, expires_at, intentos, max_intentos)
                 VALUES (?, ?, ?, ?, ?, ?, 'PENDIENTE', ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND), ?, ?)`,
                [
                    nuevoUuid,
                    cleanIdempotency,
                    nuevoHistorialId,
                    null,
                    row.destinatario_e164,
                    row.cuerpo_sms,
                    row.prioridad,
                    row.es_prueba ? 1 : 0,
                    msgSec,
                    intentosActuales,
                    maxIntentos
                ]
            );
            const nuevoId = ins.insertId;
            const [qRows] = await conn.execute('SELECT expires_at FROM sms_gateway_cola WHERE id = ? LIMIT 1', [nuevoId]);
            const newExpiryRaw = (qRows && qRows[0] && qRows[0].expires_at)
                ? qRows[0].expires_at
                : new Date(Date.now() + msgSec * 1000);

            await registrarAuditoria(conn, {
                colaId: id,
                mensajeUuid: row.mensaje_uuid,
                eventoTipo: 'COLA_REENCOLADO_MANUAL',
                actorTipo: 'ADMIN',
                actorId: adminUserId,
                detalle: {
                    operacion: 'nuevo_uuid',
                    mensaje_anterior_uuid: row.mensaje_uuid,
                    mensaje_nuevo_uuid: nuevoUuid,
                    cola_anterior_id: id,
                    cola_nuevo_id: nuevoId,
                    estado_anterior_terminal: row.estado,
                    motivo: cleanMotivo,
                    intentos_previos: intentosActuales,
                    max_intentos: maxIntentos,
                    historial_anterior_id: row.historial_id || null,
                    historial_nuevo_id: nuevoHistorialId,
                    politica: 'A1'
                },
                ipOrigen
            });
            await registrarAuditoria(conn, {
                colaId: nuevoId,
                mensajeUuid: nuevoUuid,
                eventoTipo: 'COLA_REENCOLADO_MANUAL',
                actorTipo: 'ADMIN',
                actorId: adminUserId,
                detalle: {
                    operacion: 'nuevo_uuid',
                    mensaje_anterior_uuid: row.mensaje_uuid,
                    mensaje_nuevo_uuid: nuevoUuid,
                    cola_anterior_id: id,
                    cola_nuevo_id: nuevoId,
                    estado_anterior_terminal: row.estado,
                    motivo: cleanMotivo,
                    intentos_previos: intentosActuales,
                    max_intentos: maxIntentos,
                    historial_anterior_id: row.historial_id || null,
                    historial_nuevo_id: nuevoHistorialId,
                    politica: 'A1'
                },
                ipOrigen
            });
            return {
                id: nuevoId,
                mensaje_uuid: nuevoUuid,
                estado: 'PENDIENTE',
                expires_at: toUtcIsoString(newExpiryRaw),
                historial_id: nuevoHistorialId,
                mensaje_anterior_id: id,
                mensaje_anterior_uuid: row.mensaje_uuid,
                reencolado_como_nuevo_uuid: true,
                intentos: intentosActuales,
                max_intentos: maxIntentos
            };
        });
    }

    async function cancelarCola(colaId, adminUserId = null, ipOrigen = null) {
        const id = parseInt(colaId, 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_QUEUE_ID', 'ID de cola inválido.');
        }

        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute('SELECT * FROM sms_gateway_cola WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
            if (!rows || rows.length === 0) {
                throw createServiceError(404, 'QUEUE_ITEM_NOT_FOUND', 'Solicitud de cola no encontrada.');
            }
            const row = rows[0];
            if (['ENVIADO', 'ENTREGADO', 'CANCELADO', 'EXPIRADO', 'UNCERTAIN_DISPATCH'].includes(row.estado)) {
                throw createServiceError(409, 'INVALID_CANCEL_STATE', `No puede cancelarse en estado ${row.estado}.`);
            }

            // MEDIO-N3: Si el dispositivo ya confirmó ACK (EN_PROCESO), no declarar CANCELADO como si no se hubiera enviado;
            // aplicar la política estricta de incertidumbre (UNCERTAIN_DISPATCH sin reintentos automáticos).
            if (row.estado === 'EN_PROCESO') {
                await conn.execute(
                    `UPDATE sms_gateway_cola
                     SET estado = 'UNCERTAIN_DISPATCH',
                         lease_token = NULL,
                         lease_expires_at = NULL,
                         next_retry_at = NULL,
                         error_codigo = 'UNCERTAIN_DISPATCH_CANCELLED_IN_PROCESS',
                         error_detalle = 'Cancelación administrativa solicitada tras ACK en EN_PROCESO; despacho incierto sin reintento automático.'
                     WHERE id = ? AND estado = 'EN_PROCESO'`,
                    [id]
                );
                if (row.historial_id) {
                    await conn.execute(
                        `UPDATE notificaciones_historial
                         SET estado = 'ERROR',
                             error_codigo = 'UNCERTAIN_DISPATCH',
                             detalle_respuesta = 'Cancelación solicitada con envío EN_PROCESO; despacho incierto sin reintento automático.'
                         WHERE id = ?`,
                        [row.historial_id]
                    );
                }
                await registrarAuditoria(conn, {
                    dispositivoId: row.dispositivo_asignado_id || null,
                    colaId: id,
                    mensajeUuid: row.mensaje_uuid,
                    eventoTipo: 'COLA_UNCERTAIN_DISPATCH',
                    actorTipo: 'ADMIN',
                    actorId: adminUserId,
                    detalle: { reason: 'ADMIN_CANCEL_ON_EN_PROCESO' },
                    ipOrigen
                });
                return {
                    id,
                    mensaje_uuid: row.mensaje_uuid,
                    estado: 'UNCERTAIN_DISPATCH',
                    uncertain: true,
                    retryable: false
                };
            }

            await conn.execute(
                `UPDATE sms_gateway_cola
                 SET estado = 'CANCELADO',
                     lease_token = NULL,
                     lease_expires_at = NULL,
                     next_retry_at = NULL,
                     error_codigo = 'SMS_CANCELLED',
                     error_detalle = 'Solicitud SMS cancelada manualmente por administración.'
                 WHERE id = ?`,
                [id]
            );
            if (row.historial_id) {
                await conn.execute(
                    `UPDATE notificaciones_historial
                     SET estado = 'ERROR',
                         error_codigo = 'SMS_CANCELLED',
                         detalle_respuesta = 'Solicitud SMS cancelada manualmente por administración.'
                     WHERE id = ?`,
                    [row.historial_id]
                );
            }
            await registrarAuditoria(conn, {
                colaId: id,
                mensajeUuid: row.mensaje_uuid,
                eventoTipo: 'COLA_CANCELADA_MANUAL',
                actorTipo: 'ADMIN',
                actorId: adminUserId,
                ipOrigen
            });
            return { id, mensaje_uuid: row.mensaje_uuid, estado: 'CANCELADO' };
        });
    }

    async function consultarAuditoria({ dispositivoId = null, eventoTipo = null, limit = 50, offset = 0 } = {}) {
        let whereSql = ' WHERE 1=1';
        const params = [];
        if (dispositivoId) {
            whereSql += ' AND dispositivo_id = ?';
            params.push(parseInt(dispositivoId, 10));
        }
        if (eventoTipo) {
            whereSql += ' AND evento_tipo = ?';
            params.push(String(eventoTipo).trim().slice(0, 64));
        }
        const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
        const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);

        const [[countRow]] = await pool.execute(`SELECT COUNT(*) AS total FROM sms_gateway_auditoria${whereSql}`, params);
        const [rows] = await pool.execute(
            `SELECT id, dispositivo_id, cola_id, mensaje_uuid, evento_tipo, actor_tipo, actor_id, detalle, ip_origen, created_at,
                    CONVERT_TZ(created_at, @@session.time_zone, '+00:00') AS created_at_utc
             FROM sms_gateway_auditoria${whereSql}
             ORDER BY id DESC
             LIMIT ${safeLimit} OFFSET ${safeOffset}`,
            params
        );
        const registros = (rows || []).map(r => ({
            ...r,
            created_at: r.created_at_utc ? toUtcIsoString(r.created_at_utc) : sessionDateTimeToUtcIso(r.created_at)
        }));
        return {
            total: countRow ? Number(countRow.total) : 0,
            limit: safeLimit,
            offset: safeOffset,
            server_time_utc: new Date().toISOString(),
            registros
        };
    }

    async function getEstadoGatewayResumen() {
        const [rows] = await pool.execute(
            `SELECT id, nombre, estado, sim_validada, send_sms_concedido, ultimo_heartbeat_at
             FROM sms_gateway_dispositivos
             WHERE estado = 'ACTIVO'`
        );
        const activos = rows || [];
        const listos = activos.filter(r => Number(r.sim_validada) === 1 && Number(r.send_sms_concedido) === 1);
        return {
            dispositivosActivos: activos.length,
            dispositivosListos: listos.length
        };
    }

    async function configurarPermisoEnvioDispositivo(dispositivoId, {
        sendSmsConcedido,
        motivo,
        adminUserId = null,
        ipOrigen = null
    } = {}) {
        const id = parseInt(dispositivoId, 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw createServiceError(400, 'INVALID_DEVICE_ID', 'ID de dispositivo inválido.');
        }
        if (typeof sendSmsConcedido !== 'boolean') {
            throw createServiceError(400, 'INVALID_SEND_PERMISSION', 'send_sms_concedido debe ser booleano.');
        }
        const cleanMotivo = typeof motivo === 'string' ? motivo.trim() : '';
        if (!cleanMotivo) {
            throw createServiceError(400, 'MOTIVO_REQUIRED', 'El motivo administrativo es obligatorio.');
        }

        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute('SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
            if (!rows || rows.length === 0) {
                throw createServiceError(404, 'DEVICE_NOT_FOUND', 'Dispositivo Gateway no encontrado.');
            }
            const dev = rows[0];
            // F10.1/H-09 + F10.3/E (H-08.4b): identidad sintética de emulador
            // (cardId=0) solo aceptable con el candado múltiple de pruebas
            // (permiteIdentidadSinteticaTest sobre el env inyectado + loopback).
            // Por defecto (producción inclusive) se exige sim_card_id > 0.
            let identidadSinteticaTest = false;
            if (sendSmsConcedido) {
                if (dev.estado === 'REVOCADO') {
                    throw createServiceError(409, 'GATEWAY_REVOKED', 'No se puede conceder permiso a un dispositivo revocado.');
                }
                if (dev.estado !== 'ACTIVO') {
                    throw createServiceError(409, 'DEVICE_NOT_ACTIVE', 'El dispositivo debe estar ACTIVO para conceder permiso de envío.');
                }
                if (Number(dev.sim_validada) !== 1) {
                    throw createServiceError(409, 'SIM_NOT_VALIDATED', 'La SIM debe estar validada para conceder permiso de envío.');
                }
                if (Number(dev.requires_revalidation) === 1) {
                    throw createServiceError(409, 'SIM_REVALIDATION_REQUIRED', 'El dispositivo requiere revalidación SIM antes de conceder permiso de envío.');
                }
                const epoch = Number(dev.sim_identity_epoch || 0);
                if (!Number.isInteger(epoch) || epoch <= 0) {
                    throw createServiceError(409, 'INVALID_SIM_EPOCH', 'La época SIM vigente debe ser mayor a 0 para conceder permiso de envío.');
                }
                const mode = String(dev.sim_identity_mode || '').trim().toUpperCase();
                if (!['CARD_ID', 'ICCID'].includes(mode)) {
                    throw createServiceError(409, 'INVALID_IDENTITY_MODE', 'El modo de identidad SIM debe ser CARD_ID o ICCID.');
                }
                const isExplicitPhysicalSim = (dev.sim_is_embedded === 0 || dev.sim_is_embedded === false);
                if (!isExplicitPhysicalSim) {
                    throw createServiceError(409, 'SIM_EMBEDDED_OR_UNKNOWN', 'La SIM debe ser explícitamente física (sim_is_embedded=0) para conceder permiso de envío.');
                }
                if (mode === 'CARD_ID') {
                    const cardId = (dev.sim_card_id === null || dev.sim_card_id === undefined) ? NaN : Number(dev.sim_card_id);
                    const permiteSinteticoTest = permiteIdentidadSinteticaTest(ipOrigen);
                    identidadSinteticaTest = Number.isInteger(cardId) && cardId === 0 && permiteSinteticoTest;
                    if (!Number.isInteger(cardId) || cardId < 0 || (cardId === 0 && !permiteSinteticoTest)) {
                        throw createServiceError(409, 'SIM_IDENTITY_INCOMPLETE', 'Identidad CARD_ID inválida o incompleta (se requiere sim_card_id > 0).');
                    }
                }
                if (mode === 'ICCID' && !isValidSha256Hex(dev.sim_iccid_hash)) {
                    throw createServiceError(409, 'SIM_IDENTITY_INCOMPLETE', 'Identidad ICCID incompleta o hash SHA-256 inválido.');
                }
            }
            const anterior = Number(dev.send_sms_concedido || 0);
            const nuevo = sendSmsConcedido ? 1 : 0;

            await conn.execute(
                'UPDATE sms_gateway_dispositivos SET send_sms_concedido = ?, auth_generation = COALESCE(auth_generation, 1) + ? WHERE id = ?',
                [nuevo, sendSmsConcedido ? 0 : 1, id]
            );
            let activeCommittedCount = 0;
            if (!sendSmsConcedido) {
                await conn.execute(
                    "UPDATE sms_gateway_dispatch_authorizations SET estado = 'REVOKED', resolved_at = UTC_TIMESTAMP() WHERE dispositivo_id = ? AND estado = 'ISSUED'",
                    [id]
                );
                const [committedRows] = await conn.execute(
                    "SELECT COUNT(*) AS total FROM sms_gateway_dispatch_authorizations WHERE dispositivo_id = ? AND estado = 'COMMITTED'",
                    [id]
                );
                activeCommittedCount = Number((committedRows && committedRows[0] && committedRows[0].total) || 0);
            }
            await registrarAuditoria(conn, {
                dispositivoId: id,
                eventoTipo: sendSmsConcedido ? 'PERMISO_ENVIO_CONCEDIDO' : 'PERMISO_ENVIO_REVOCADO',
                actorTipo: 'ADMIN',
                actorId: adminUserId,
                detalle: {
                    anterior,
                    nuevo,
                    motivo: cleanMotivo,
                    device_uuid: dev.device_uuid || null,
                    sim_identity_epoch: Number(dev.sim_identity_epoch || 0),
                    resultado: sendSmsConcedido ? 'CONCEDIDO' : 'REVOCADO',
                    despachos_comprometidos_activos: activeCommittedCount,
                    revocacion_efectiva: sendSmsConcedido ? null : (activeCommittedCount === 0),
                    identidad_sintetica_emulador_test: identidadSinteticaTest,
                },
                ipOrigen
            });
            return {
                ok: true,
                id,
                send_sms_concedido: nuevo,
                motivo: cleanMotivo,
                revocacion_efectiva: sendSmsConcedido ? null : (activeCommittedCount === 0),
                estado_revocacion: sendSmsConcedido ? null : (activeCommittedCount === 0 ? 'EFECTIVA' : 'PENDIENTE_DESPACHOS_ACTIVOS'),
                despachos_comprometidos_activos: activeCommittedCount,
            };
        });
    }

    async function prepararAutorizacionDespacho(device, mensajeUuid, { ttlMs = dispatchTtlMs, ipOrigen = null } = {}) {
        const cleanUuid = typeof mensajeUuid === 'string' ? mensajeUuid.trim() : '';
        if (!cleanUuid) {
            throw createServiceError(400, 'INVALID_MESSAGE_UUID', 'mensajeUuid obligatorio.');
        }
        const requestedTtlMs = Number(ttlMs);
        const ttlSec = Math.max(5, Math.min(Math.round((Number.isFinite(requestedTtlMs) && requestedTtlMs > 0 ? requestedTtlMs : dispatchTtlMs) / 1000), 120));
        return runWithConnection(async (conn) => {
            const [rows] = await conn.execute('SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE', [device.id]);
            const dev = rows && rows[0];
            if (!dev || dev.estado !== 'ACTIVO' || Number(dev.sim_validada) !== 1 || Number(dev.requires_revalidation) === 1 || Number(dev.send_sms_concedido) !== 1) {
                throw createServiceError(403, 'DISPATCH_NOT_AUTHORIZED', 'El dispositivo no tiene autorización vigente para despachar.');
            }
            const registrarRechazoPreparacion = async (eventoTipo, detalle, statusCode, code, message) => {
                await registrarAuditoria(conn, {
                    dispositivoId: dev.id,
                    mensajeUuid: cleanUuid,
                    eventoTipo,
                    actorTipo: 'DISPOSITIVO',
                    actorId: dev.device_uuid,
                    detalle,
                    ipOrigen
                });
                const err = createServiceError(statusCode, code, message);
                err.__commitAndThrow = true;
                throw err;
            };
            // F10.1/H-02: la autorización solo puede emitirse para un mensaje
            // asignado a ESTE dispositivo, en EN_PROCESO y con lease/mensaje
            // vigentes. La propiedad se establece desde la fila de cola
            // bloqueada (FOR UPDATE), nunca desde datos del cliente. Sin ACK
            // previo la cola está en RECIBIDO y sin Pull/asignación en
            // PENDIENTE: ambos casos se rechazan sin emitir token.
            const [colaRows] = await conn.execute(
                `SELECT id, estado, dispositivo_asignado_id, claimed_sim_epoch,
                        (lease_expires_at IS NOT NULL AND lease_expires_at > UTC_TIMESTAMP()) AS lease_vigente,
                        (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS message_vigente
                 FROM sms_gateway_cola
                 WHERE mensaje_uuid = ?
                 LIMIT 1 FOR UPDATE`,
                [cleanUuid]
            );
            const cola = colaRows && colaRows[0];
            if (!cola) {
                await registrarRechazoPreparacion('DESPACHO_AUTORIZACION_RECHAZADA', { reason: 'SMS_MESSAGE_NOT_FOUND' }, 404, 'SMS_MESSAGE_NOT_FOUND', 'Solicitud SMS no encontrada.');
            }
            if (Number(cola.dispositivo_asignado_id) !== Number(dev.id)) {
                await registrarRechazoPreparacion('DESPACHO_AUTORIZACION_RECHAZADA', { reason: 'SMS_NOT_ASSIGNED_TO_DEVICE', cola_id: cola.id, cola_estado: cola.estado }, 403, 'SMS_NOT_ASSIGNED_TO_DEVICE', 'Esta solicitud no pertenece al dispositivo autenticado.');
            }
            if (cola.estado !== 'EN_PROCESO') {
                await registrarRechazoPreparacion('DESPACHO_AUTORIZACION_RECHAZADA', { reason: 'DISPATCH_NOT_EN_PROCESO', cola_id: cola.id, cola_estado: cola.estado }, 409, 'DISPATCH_NOT_EN_PROCESO', `El mensaje no está EN_PROCESO (estado ${cola.estado}); se requiere Pull y ACK previos.`);
            }
            if (!Number(cola.lease_vigente)) {
                await registrarRechazoPreparacion('DESPACHO_AUTORIZACION_RECHAZADA', { reason: 'LEASE_EXPIRED', cola_id: cola.id }, 409, 'LEASE_EXPIRED', 'El lease del mensaje expiró.');
            }
            if (!Number(cola.message_vigente)) {
                await registrarRechazoPreparacion('DESPACHO_AUTORIZACION_RECHAZADA', { reason: 'SMS_MESSAGE_EXPIRED', cola_id: cola.id }, 409, 'SMS_MESSAGE_EXPIRED', 'La solicitud SMS ha expirado.');
            }
            if (cola.claimed_sim_epoch !== null && cola.claimed_sim_epoch !== undefined
                && Number(cola.claimed_sim_epoch) !== Number(dev.sim_identity_epoch || 0)) {
                await registrarRechazoPreparacion('DESPACHO_AUTORIZACION_RECHAZADA', { reason: 'SIM_EPOCH_MISMATCH', cola_id: cola.id }, 409, 'SIM_EPOCH_MISMATCH', 'La época de identidad SIM cambió desde que se reclamó el mensaje.');
            }
            const [existingAuthRows] = await conn.execute(
                `SELECT id, estado, (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS vigente
                 FROM sms_gateway_dispatch_authorizations
                 WHERE dispositivo_id = ? AND mensaje_uuid = ?
                 ORDER BY id ASC
                 FOR UPDATE`,
                [dev.id, cleanUuid]
            );
            const existentes = (Array.isArray(existingAuthRows) ? existingAuthRows : []).filter((r) => r
                && Number.isFinite(Number(r.id))
                && typeof r.estado === 'string');
            const terminales = existentes.filter((r) => ['COMMITTED', 'COMPLETED', 'UNCERTAIN'].includes(r.estado));
            if (terminales.length > 1) {
                await registrarRechazoPreparacion('DESPACHO_AUTORIZACION_AMBIGUA', {
                    auth_ids: terminales.map((r) => Number(r.id)),
                    auth_estados: terminales.map((r) => r.estado),
                }, 409, 'DISPATCH_AUTH_AMBIGUOUS', 'Existen múltiples autorizaciones de despacho candidatas para este mensaje; se requiere reconciliación manual.');
            }
            if (terminales.length === 1) {
                const terminal = terminales[0];
                const code = terminal.estado === 'COMMITTED'
                    ? 'DISPATCH_AUTH_ALREADY_COMMITTED'
                    : (terminal.estado === 'COMPLETED' ? 'DISPATCH_AUTH_ALREADY_COMPLETED' : 'DISPATCH_AUTH_UNCERTAIN');
                await registrarRechazoPreparacion('DESPACHO_AUTORIZACION_DUPLICADA_RECHAZADA', {
                    auth_id: Number(terminal.id),
                    auth_estado: terminal.estado,
                }, 409, code, 'Este mensaje ya tiene una autorización de despacho comprometida o terminal; no puede autorizarse un nuevo despacho.');
            }
            const issuedVigentes = existentes.filter((r) => r.estado === 'ISSUED' && Number(r.vigente) === 1);
            if (issuedVigentes.length > 1) {
                await registrarRechazoPreparacion('DESPACHO_AUTORIZACION_AMBIGUA', {
                    auth_ids: issuedVigentes.map((r) => Number(r.id)),
                    auth_estados: issuedVigentes.map((r) => r.estado),
                }, 409, 'DISPATCH_AUTH_AMBIGUOUS', 'Existen múltiples autorizaciones ISSUED vigentes para este mensaje; se requiere reconciliación manual.');
            }
            if (issuedVigentes.length === 1) {
                await registrarRechazoPreparacion('DESPACHO_AUTORIZACION_DUPLICADA_RECHAZADA', {
                    auth_id: Number(issuedVigentes[0].id),
                    auth_estado: 'ISSUED',
                }, 409, 'DISPATCH_AUTH_ALREADY_ISSUED', 'Ya existe una autorización de despacho ISSUED vigente para este mensaje.');
            }
            const issuedExpiradas = existentes.filter((r) => r.estado === 'ISSUED' && Number(r.vigente) !== 1);
            for (const stale of issuedExpiradas) {
                const [expireResult] = await conn.execute(
                    "UPDATE sms_gateway_dispatch_authorizations SET estado = 'EXPIRED', resolved_at = UTC_TIMESTAMP() WHERE id = ? AND estado = 'ISSUED'",
                    [Number(stale.id)]
                );
                if (!expireResult || Number(expireResult.affectedRows) !== 1) {
                    throw createServiceError(409, 'DISPATCH_AUTH_RESOLUTION_CONFLICT', 'No fue posible cerrar de forma exclusiva la autorización ISSUED expirada.');
                }
            }
            const authToken = generateOpaqueToken('gwa_', 24);
            const authHash = hashToken(authToken);
            const authGen = Number(dev.auth_generation || 1);
            await conn.execute(
                `INSERT INTO sms_gateway_dispatch_authorizations
                 (auth_token_hash, dispositivo_id, device_uuid, mensaje_uuid, secret_version, sim_identity_epoch, auth_generation, estado, expires_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'ISSUED', DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND))`,
                [authHash, dev.id, dev.device_uuid, cleanUuid, Number(dev.secret_version || 1), Number(dev.sim_identity_epoch || 0), authGen, ttlSec]
            );
            await registrarAuditoria(conn, {
                dispositivoId: dev.id,
                mensajeUuid: cleanUuid,
                eventoTipo: 'DESPACHO_AUTORIZACION_EMITIDA',
                actorTipo: 'DISPOSITIVO',
                actorId: dev.device_uuid,
                detalle: { auth_generation: authGen, sim_identity_epoch: Number(dev.sim_identity_epoch || 0), ttl_sec: ttlSec, reemplaza_expiradas: issuedExpiradas.map((r) => Number(r.id)) },
                ipOrigen
            });
            return { ok: true, dispatch_auth_token: authToken, mensaje_uuid: cleanUuid, auth_generation: authGen, dispatch_ttl_ms: ttlSec * 1000 };
        });
    }

    async function comprometerDespacho(device, mensajeUuid, authToken, { ipOrigen = null } = {}) {
        const cleanUuid = typeof mensajeUuid === 'string' ? mensajeUuid.trim() : '';
        const rawToken = typeof authToken === 'string' ? authToken.trim() : '';
        if (!cleanUuid || !rawToken) {
            throw createServiceError(400, 'DISPATCH_AUTH_REQUIRED', 'Se requieren mensajeUuid y dispatch_auth_token.');
        }
        const authHash = hashToken(rawToken);
        return runWithConnection(async (conn) => {
            const [devRows] = await conn.execute('SELECT * FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1 FOR UPDATE', [device.id]);
            const dev = devRows && devRows[0];
            if (!dev || dev.estado !== 'ACTIVO' || Number(dev.sim_validada) !== 1 || Number(dev.requires_revalidation) === 1 || Number(dev.send_sms_concedido) !== 1) {
                throw createServiceError(403, 'DISPATCH_PERMISSION_REVOKED', 'Permiso de envío revocado o dispositivo no válido.');
            }
            const [authRows] = await conn.execute(
                `SELECT *, (expires_at > UTC_TIMESTAMP()) AS vigente
                 FROM sms_gateway_dispatch_authorizations
                 WHERE auth_token_hash = ? LIMIT 1 FOR UPDATE`,
                [authHash]
            );
            const auth = authRows && authRows[0];
            if (!auth || Number(auth.dispositivo_id) !== Number(dev.id) || auth.mensaje_uuid !== cleanUuid) {
                throw createServiceError(403, 'DISPATCH_AUTH_INVALID', 'Autorización de despacho inválida o de otro mensaje.');
            }
            if (auth.estado !== 'ISSUED') {
                throw createServiceError(409, 'DISPATCH_AUTH_ALREADY_USED', `Autorización en estado ${auth.estado}.`);
            }
            if (!Number(auth.vigente)) {
                await conn.execute("UPDATE sms_gateway_dispatch_authorizations SET estado = 'EXPIRED', resolved_at = UTC_TIMESTAMP() WHERE id = ? AND estado = 'ISSUED'", [auth.id]);
                await registrarAuditoria(conn, {
                    dispositivoId: dev.id,
                    mensajeUuid: cleanUuid,
                    eventoTipo: 'DESPACHO_AUTORIZACION_RESUELTA',
                    actorTipo: 'DISPOSITIVO',
                    actorId: dev.device_uuid,
                    detalle: { auth_id: auth.id, estado_anterior: 'ISSUED', estado_nuevo: 'EXPIRED', resultado: 'COMPROMETER' },
                    ipOrigen,
                    throwOnError: true
                });
                return { __commitAndThrow: createServiceError(409, 'DISPATCH_AUTH_EXPIRED', 'Autorización de despacho expirada.') };
            }
            if (Number(auth.auth_generation) !== Number(dev.auth_generation || 1)
                || Number(auth.sim_identity_epoch) !== Number(dev.sim_identity_epoch || 0)
                || Number(auth.secret_version) !== Number(dev.secret_version || 1)) {
                await conn.execute("UPDATE sms_gateway_dispatch_authorizations SET estado = 'REVOKED', resolved_at = UTC_TIMESTAMP() WHERE id = ? AND estado = 'ISSUED'", [auth.id]);
                await registrarAuditoria(conn, {
                    dispositivoId: dev.id,
                    mensajeUuid: cleanUuid,
                    eventoTipo: 'DESPACHO_AUTORIZACION_RESUELTA',
                    actorTipo: 'DISPOSITIVO',
                    actorId: dev.device_uuid,
                    detalle: { auth_id: auth.id, estado_anterior: 'ISSUED', estado_nuevo: 'REVOKED', resultado: 'COMPROMETER' },
                    ipOrigen,
                    throwOnError: true
                });
                return { __commitAndThrow: createServiceError(409, 'DISPATCH_AUTH_STALE', 'Autorización invalidada por cambio de generación, época SIM o secreto.') };
            }
            // F10.1/H-02: el compromiso exige la misma asignación vigente que
            // la emisión: cola asignada a este dispositivo, en EN_PROCESO y
            // con lease/mensaje vigentes, leída con FOR UPDATE desde la BD
            // (nunca desde el payload). Si la validación falla, la
            // autorización NO se consume (permanece ISSUED hasta expirar) y
            // el intento queda auditado como DESPACHO_COMPROMISO_RECHAZADO.
            const [colaCommitRows] = await conn.execute(
                `SELECT id, estado, dispositivo_asignado_id, claimed_sim_epoch,
                        (lease_expires_at IS NOT NULL AND lease_expires_at > UTC_TIMESTAMP()) AS lease_vigente,
                        (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS message_vigente
                 FROM sms_gateway_cola
                 WHERE mensaje_uuid = ?
                 LIMIT 1 FOR UPDATE`,
                [cleanUuid]
            );
            const colaCommit = colaCommitRows && colaCommitRows[0];
            const rechazarCompromiso = async (detalle, statusCode, code, message) => {
                await registrarAuditoria(conn, {
                    dispositivoId: dev.id,
                    mensajeUuid: cleanUuid,
                    eventoTipo: 'DESPACHO_COMPROMISO_RECHAZADO',
                    actorTipo: 'DISPOSITIVO',
                    actorId: dev.device_uuid,
                    detalle: { auth_id: auth.id, resultado: 'COMPROMETER', ...detalle },
                    ipOrigen
                });
                return { __commitAndThrow: createServiceError(statusCode, code, message) };
            };
            if (!colaCommit) {
                return rechazarCompromiso({ reason: 'SMS_MESSAGE_NOT_FOUND' }, 404, 'SMS_MESSAGE_NOT_FOUND', 'Solicitud SMS no encontrada.');
            }
            if (Number(colaCommit.dispositivo_asignado_id) !== Number(dev.id)) {
                return rechazarCompromiso({ reason: 'SMS_NOT_ASSIGNED_TO_DEVICE', cola_id: colaCommit.id, cola_estado: colaCommit.estado }, 403, 'SMS_NOT_ASSIGNED_TO_DEVICE', 'Esta solicitud no pertenece al dispositivo autenticado.');
            }
            if (colaCommit.estado !== 'EN_PROCESO') {
                return rechazarCompromiso({ reason: 'DISPATCH_NOT_EN_PROCESO', cola_id: colaCommit.id, cola_estado: colaCommit.estado }, 409, 'DISPATCH_NOT_EN_PROCESO', `El mensaje no está EN_PROCESO (estado ${colaCommit.estado}); no se puede comprometer el despacho.`);
            }
            if (!Number(colaCommit.lease_vigente)) {
                await conn.execute("UPDATE sms_gateway_dispatch_authorizations SET estado = 'EXPIRED', resolved_at = UTC_TIMESTAMP() WHERE id = ? AND estado = 'ISSUED'", [auth.id]);
                await registrarAuditoria(conn, {
                    dispositivoId: dev.id,
                    mensajeUuid: cleanUuid,
                    eventoTipo: 'DESPACHO_COMPROMISO_RECHAZADO',
                    actorTipo: 'DISPOSITIVO',
                    actorId: dev.device_uuid,
                    detalle: { auth_id: auth.id, resultado: 'COMPROMETER', reason: 'LEASE_EXPIRED', cola_id: colaCommit.id },
                    ipOrigen,
                    throwOnError: true
                });
                return { __commitAndThrow: createServiceError(409, 'LEASE_EXPIRED', 'El lease del mensaje expiró antes de comprometer el despacho.') };
            }
            if (!Number(colaCommit.message_vigente)) {
                return rechazarCompromiso({ reason: 'SMS_MESSAGE_EXPIRED', cola_id: colaCommit.id }, 409, 'SMS_MESSAGE_EXPIRED', 'La solicitud SMS ha expirado.');
            }
            if (colaCommit.claimed_sim_epoch !== null && colaCommit.claimed_sim_epoch !== undefined
                && Number(colaCommit.claimed_sim_epoch) !== Number(dev.sim_identity_epoch || 0)) {
                return rechazarCompromiso({ reason: 'SIM_EPOCH_MISMATCH', cola_id: colaCommit.id }, 409, 'SIM_EPOCH_MISMATCH', 'La época de identidad SIM cambió desde que se reclamó el mensaje.');
            }
            const [peerAuthRows] = await conn.execute(
                `SELECT id, estado, (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS vigente
                 FROM sms_gateway_dispatch_authorizations
                 WHERE dispositivo_id = ? AND mensaje_uuid = ?
                 ORDER BY id ASC
                 FOR UPDATE`,
                [dev.id, cleanUuid]
            );
            const candidatas = (Array.isArray(peerAuthRows) ? peerAuthRows : []).filter((r) => r
                && Number.isFinite(Number(r.id))
                && typeof r.estado === 'string');
            const terminales = candidatas.filter((r) => ['COMMITTED', 'COMPLETED', 'UNCERTAIN'].includes(r.estado));
            if (terminales.length > 1) {
                await registrarAuditoria(conn, {
                    dispositivoId: dev.id,
                    mensajeUuid: cleanUuid,
                    eventoTipo: 'DESPACHO_AUTORIZACION_AMBIGUA',
                    actorTipo: 'DISPOSITIVO',
                    actorId: dev.device_uuid,
                    detalle: { auth_ids: terminales.map((r) => Number(r.id)), auth_estados: terminales.map((r) => r.estado), resultado: 'COMPROMETER' },
                    ipOrigen
                });
                return { __commitAndThrow: createServiceError(409, 'DISPATCH_AUTH_AMBIGUOUS', 'Existen múltiples autorizaciones de despacho candidatas para este mensaje; se requiere reconciliación manual.') };
            }
            if (terminales.length === 1) {
                await registrarAuditoria(conn, {
                    dispositivoId: dev.id,
                    mensajeUuid: cleanUuid,
                    eventoTipo: 'DESPACHO_AUTORIZACION_DUPLICADA_RECHAZADA',
                    actorTipo: 'DISPOSITIVO',
                    actorId: dev.device_uuid,
                    detalle: { auth_id: Number(terminales[0].id), auth_estado: terminales[0].estado, resultado: 'COMPROMETER' },
                    ipOrigen
                });
                return { __commitAndThrow: createServiceError(409, 'DISPATCH_AUTH_ALREADY_USED', `Autorización en estado ${terminales[0].estado}.`) };
            }
            const issuedVigentes = candidatas.filter((r) => r.estado === 'ISSUED' && Number(r.vigente) === 1);
            if (issuedVigentes.length > 1) {
                await registrarAuditoria(conn, {
                    dispositivoId: dev.id,
                    mensajeUuid: cleanUuid,
                    eventoTipo: 'DESPACHO_AUTORIZACION_AMBIGUA',
                    actorTipo: 'DISPOSITIVO',
                    actorId: dev.device_uuid,
                    detalle: { auth_ids: issuedVigentes.map((r) => Number(r.id)), auth_estados: issuedVigentes.map((r) => r.estado), resultado: 'COMPROMETER' },
                    ipOrigen
                });
                return { __commitAndThrow: createServiceError(409, 'DISPATCH_AUTH_AMBIGUOUS', 'Existen múltiples autorizaciones ISSUED vigentes para este mensaje; se requiere reconciliación manual.') };
            }
            const [commitResult] = await conn.execute(
                "UPDATE sms_gateway_dispatch_authorizations SET estado = 'COMMITTED', committed_at = UTC_TIMESTAMP() WHERE id = ? AND estado = 'ISSUED'",
                [auth.id]
            );
            if (!commitResult || Number(commitResult.affectedRows) !== 1) {
                throw createServiceError(409, 'DISPATCH_AUTH_RESOLUTION_CONFLICT', 'No fue posible comprometer la autorización de despacho de forma exclusiva.');
            }
            await registrarAuditoria(conn, {
                dispositivoId: dev.id,
                mensajeUuid: cleanUuid,
                eventoTipo: 'DESPACHO_COMPROMETIDO',
                actorTipo: 'DISPOSITIVO',
                actorId: dev.device_uuid,
                detalle: { auth_id: auth.id, auth_generation: auth.auth_generation },
                ipOrigen
            });
            return { ok: true, committed: true, mensaje_uuid: cleanUuid };
        });
    }

    function normalizeGatewayIds(rawIds) {
        if (!Array.isArray(rawIds)) return [];
        const seen = new Set();
        const out = [];
        for (const item of rawIds) {
            const n = Number(item);
            if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
                seen.add(n);
                out.push(n);
            }
        }
        return out;
    }

    async function eliminarDispositivos(rawIds, actorUserId = null, clientIp = null) {
        const ids = normalizeGatewayIds(rawIds);
        if (!ids.length) {
            const err = new Error('Debe proporcionar al menos un ID válido de dispositivo.');
            err.statusCode = 400;
            err.code = 'INVALID_IDS';
            throw err;
        }
        const conn = await pool.getConnection();
        const eliminados = [];
        const bloqueados = [];
        const no_encontrados = [];
        try {
            await conn.beginTransaction();
            for (const id of ids) {
                const [rows] = await conn.query(
                    'SELECT id, device_uuid, nombre, estado FROM sms_gateway_dispositivos WHERE id = ? FOR UPDATE',
                    [id]
                );
                if (!rows.length) {
                    no_encontrados.push(id);
                    continue;
                }
                const dev = rows[0];
                if (dev.estado === 'ACTIVO') {
                    bloqueados.push({
                        id,
                        nombre: dev.nombre,
                        motivo: 'No se puede eliminar un dispositivo ACTIVO. Revócalo o páusalo primero.'
                    });
                    continue;
                }
                const [opsRows] = await conn.query(
                    `SELECT COUNT(*) AS total
                     FROM sms_gateway_cola
                     WHERE dispositivo_asignado_id = ?
                       AND (es_prueba = 0 OR estado IN ('ENVIADO', 'ENTREGADO', 'EN_PROCESO', 'ASIGNADO'))`,
                    [id]
                );
                if (opsRows[0] && Number(opsRows[0].total) > 0) {
                    bloqueados.push({
                        id,
                        nombre: dev.nombre,
                        motivo: 'El dispositivo tiene historial operativo de envíos SMS reales o en curso; no puede eliminarse para preservar la trazabilidad.'
                    });
                    continue;
                }
                const [enrolTableRows] = await conn.query(
                    `SELECT COUNT(*) AS total
                     FROM INFORMATION_SCHEMA.TABLES
                     WHERE TABLE_SCHEMA = DATABASE()
                       AND TABLE_NAME = 'sms_gateway_enrolamientos_pendientes'`
                );
                if (enrolTableRows[0] && Number(enrolTableRows[0].total) > 0) {
                    await conn.query('DELETE FROM sms_gateway_enrolamientos_pendientes WHERE dispositivo_id = ?', [id]);
                }
                await conn.query('UPDATE sms_gateway_cola SET dispositivo_asignado_id = NULL WHERE dispositivo_asignado_id = ?', [id]);
                await conn.query('DELETE FROM sms_gateway_dispositivos WHERE id = ?', [id]);
                await registrarAuditoria(conn, {
                    dispositivoId: null,
                    colaId: null,
                    actorId: actorUserId || null,
                    actorTipo: 'ADMIN',
                    eventoTipo: 'DISPOSITIVO_ELIMINADO',
                    ipOrigen: clientIp || null,
                    detalle: {
                        dispositivo_id: id,
                        device_uuid: dev.device_uuid,
                        nombre: dev.nombre,
                        estado_previo: dev.estado
                    }
                });
                eliminados.push({ id, nombre: dev.nombre, device_uuid: dev.device_uuid });
            }
            await conn.commit();
            return {
                eliminados,
                bloqueados,
                no_encontrados,
                resumen: {
                    total_solicitados: ids.length,
                    total_eliminados: eliminados.length,
                    total_bloqueados: bloqueados.length,
                    total_no_encontrados: no_encontrados.length
                },
                actor_usuario_id: actorUserId || null,
                ejecutado_en: new Date().toISOString()
            };
        } catch (err) {
            try { await conn.rollback(); } catch (_) {}
            throw err;
        } finally {
            conn.release();
        }
    }

    async function eliminarColaMensajes(rawIds, actorUserId = null, clientIp = null) {
        const ids = normalizeGatewayIds(rawIds);
        if (!ids.length) {
            const err = new Error('Debe proporcionar al menos un ID válido de cola SMS.');
            err.statusCode = 400;
            err.code = 'INVALID_IDS';
            throw err;
        }
        const conn = await pool.getConnection();
        const eliminados = [];
        const bloqueados = [];
        const no_encontrados = [];
        try {
            await conn.beginTransaction();
            for (const id of ids) {
                const [rows] = await conn.query(
                    'SELECT id, estado, es_prueba, destinatario_e164 FROM sms_gateway_cola WHERE id = ? FOR UPDATE',
                    [id]
                );
                if (!rows.length) {
                    no_encontrados.push(id);
                    continue;
                }
                const row = rows[0];
                if (Number(row.es_prueba) !== 1) {
                    bloqueados.push({
                        id,
                        motivo: 'Registro operativo de envío SMS real protegido para trazabilidad y auditoría; solo se pueden eliminar registros de prueba.'
                    });
                    continue;
                }
                if (['EN_PROCESO', 'ASIGNADO'].includes(row.estado)) {
                    bloqueados.push({
                        id,
                        motivo: 'No se puede eliminar un mensaje en proceso o asignado a un dispositivo.'
                    });
                    continue;
                }
                await conn.query('DELETE FROM sms_gateway_cola WHERE id = ?', [id]);
                await registrarAuditoria(conn, {
                    dispositivoId: null,
                    colaId: null,
                    actorId: actorUserId || null,
                    actorTipo: 'ADMIN',
                    eventoTipo: 'COLA_PRUEBA_ELIMINADA',
                    ipOrigen: clientIp || null,
                    detalle: {
                        cola_id: id,
                        estado_previo: row.estado
                    }
                });
                eliminados.push({ id, estado: row.estado });
            }
            await conn.commit();
            return {
                eliminados,
                bloqueados,
                no_encontrados,
                resumen: {
                    total_solicitados: ids.length,
                    total_eliminados: eliminados.length,
                    total_bloqueados: bloqueados.length,
                    total_no_encontrados: no_encontrados.length
                },
                actor_usuario_id: actorUserId || null,
                ejecutado_en: new Date().toISOString()
            };
        } catch (err) {
            try { await conn.rollback(); } catch (_) {}
            throw err;
        } finally {
            conn.release();
        }
    }

    return {
        crearDispositivo,
        enrolarDispositivo,
        autenticarDispositivo,
        obtenerEstadoDispositivoSoloLectura,
        validarSimDispositivo,
        rotarSecretoDispositivo,
        prepararRotacionSecretoDispositivo,
        confirmarRotacionSecretoDispositivo,
        solicitarReenrolamientoAdmin,
        actualizarEstadoDispositivo,
        configurarPermisoEnvioDispositivo,
        prepararAutorizacionDespacho,
        comprometerDespacho,
        revocarDispositivo,
        registrarHeartbeat,
        encolarMensajeSms,
        vincularHistorialACola,
        pullMensajes,
        ackMensaje,
        reportarResultado,
        listarDispositivos,
        listarCola,
        reencolarManual,
        cancelarCola,
        consultarAuditoria,
        getEstadoGatewayResumen,
        registrarAuditoria,
        eliminarDispositivos,
        eliminarColaMensajes
    };
}

function validarHttpsUrlGateway(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
            return null;
        }
        return parsed.origin;
    } catch (_) {
        return null;
    }
}

function resolverApiBaseUrlAmbiente({ env = process.env, requestOrigin = '' } = {}) {
    const isProd = env && env.NODE_ENV === 'production';
    const ambiente = isProd ? 'produccion' : 'desarrollo';
    const candidates = isProd
        ? [env.GATEWAY_PROD_HTTPS_URL, env.APP_URL, requestOrigin]
        : [env && env.GATEWAY_DEV_HTTPS_URL, env && env.APP_URL, requestOrigin];

    for (const candidate of candidates) {
        const valid = validarHttpsUrlGateway(candidate);
        if (valid) {
            return { ok: true, ambiente, api_base_url: valid };
        }
    }

    return {
        ok: false,
        ambiente,
        code: 'GATEWAY_HTTPS_URL_MISSING',
        error: isProd
            ? 'No hay una URL HTTPS válida configurada para Producción (configure GATEWAY_PROD_HTTPS_URL o APP_URL con HTTPS).'
            : 'No hay una URL HTTPS válida configurada para Desarrollo (configure GATEWAY_DEV_HTTPS_URL o APP_URL con la URL HTTPS accesible desde el teléfono).'
    };
}

module.exports = {
    DEVICE_ESTADOS,
    COLA_ESTADOS,
    DEFAULT_ENROLLMENT_TTL_MS,
    DEFAULT_DISPATCH_TTL_MS,
    DEFAULT_LEASE_TTL_MS,
    DEFAULT_EN_PROCESO_LEASE_TTL_MS,
    DEFAULT_MESSAGE_TTL_MS,
    DEFAULT_MAX_INTENTOS,
    DEFAULT_PULL_SCAN_WINDOW_MULTIPLIER,
    DEFAULT_PULL_MIN_WINDOW,
    DEFAULT_PULL_MAX_ROUNDS,
    DEFAULT_PULL_MAX_EXAMINED,
    DEVICE_SELECT_UTC_SQL,
    toUtcIsoString,
    sessionDateTimeToUtcIso,
    parseStrictInt,
    generateOpaqueToken,
    hashToken,
    isLoopbackIp,
    isValidSha256Hex,
    constantTimeEqualHex,
    sanitizeDeviceRow,
    normalizeSimTelemetry,
    getMigration002Statements,
    ejecutarMigracion002EnConexion,
    getMigration003Statements,
    ejecutarMigracion003EnConexion,
    getMigration004Statements,
    ejecutarMigracion004EnConexion,
    getMigration006Statements,
    ejecutarMigracion006EnConexion,
    getMigration007Statements,
    ejecutarMigracion007EnConexion,
    getMigration008Statements,
    ejecutarMigracion008EnConexion,
    validarHttpsUrlGateway,
    resolverApiBaseUrlAmbiente,
    createSmsGatewayService
};
