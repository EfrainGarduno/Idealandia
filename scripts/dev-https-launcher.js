const fs = require('fs');
const path = require('path');
const https = require('https');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { createSmsGatewayService } = require('../smsGatewayService');

const AUTHORIZED_SIM_PATH = '/api/gateway/sms/authorized-sim';
const DEV_DB_NAME = 'idealandia_dev';
const DEV_HTTPS_HOST = '127.0.0.1';
const DEV_HTTPS_PORT = 8443;

const REQUIRED_ENV = [
    'DB_HOST',
    'DB_PORT',
    'DB_USER',
    'DB_PASSWORD',
    'DB_NAME',
    'HTTPS_HOST',
    'HTTPS_PORT',
    'TLS_CERT_PATH',
    'TLS_KEY_PATH',
];

function normalizeSql(sql) {
    return String(sql == null ? '' : sql).replace(/\s+/g, ' ').trim();
}

// Acceso a MySQL estrictamente limitado a las consultas exactas que usan la
// autenticación del Gateway, la lectura de identidad SIM autorizada y la
// comprobación inicial de la base. Cualquier otra sentencia se rechaza antes
// de llegar al pool real, sin registrar SQL ni parámetros en el error.
const ALLOWED_QUERIES = [
    {
        id: 'auth-by-uuid',
        sql: 'SELECT id, device_uuid, secret_hash, estado, sim_validada, sim_identity_mode, sim_card_id, sim_iccid_hash, iccid_accesible, sim_is_embedded, sim_mcc, sim_mnc, sim_slot_index, sim_carrier_id, sim_mcc_mnc, sim_sub_id_actual, sim_identity_epoch, requires_revalidation, send_sms_concedido FROM sms_gateway_dispositivos WHERE device_uuid = ? LIMIT 1',
        paramCount: 1,
        validateParams(params) {
            return typeof params[0] === 'string' && params[0].length > 0;
        },
    },
    {
        id: 'authorized-sim-state',
        sql: 'SELECT sim_validada, sim_identity_mode, sim_card_id, sim_is_embedded, sim_carrier_id, sim_mcc, sim_mnc, sim_mcc_mnc, sim_slot_index, sim_identity_epoch, requires_revalidation, estado, auth_generation, send_sms_concedido FROM sms_gateway_dispositivos WHERE id = ? LIMIT 1',
        paramCount: 1,
        validateParams(params) {
            return Number.isInteger(params[0]) && params[0] > 0;
        },
    },
    {
        id: 'database-name',
        sql: 'SELECT DATABASE()',
        paramCount: 0,
        validateParams() {
            return true;
        },
    },
];

function sqlNotAllowedError() {
    const err = new Error('Consulta SQL no permitida por la allowlist de solo lectura del lanzador dev.');
    err.code = 'SQL_NOT_ALLOWED';
    err.statusCode = 500;
    return err;
}

function matchAllowedSql(sql, params) {
    const normalized = normalizeSql(sql);
    const effectiveParams = params == null ? [] : params;
    if (!Array.isArray(effectiveParams)) {
        throw sqlNotAllowedError();
    }
    const rule = ALLOWED_QUERIES.find((candidate) => candidate.sql === normalized);
    if (!rule) {
        throw sqlNotAllowedError();
    }
    if (effectiveParams.length !== rule.paramCount || !rule.validateParams(effectiveParams)) {
        throw sqlNotAllowedError();
    }
    return rule;
}

function createReadOnlyPoolGuard(pool) {
    if (!pool || typeof pool.execute !== 'function') {
        throw new Error('Se requiere un pool MySQL válido para el guard de solo lectura.');
    }
    return {
        async execute(sql, params) {
            matchAllowedSql(sql, params);
            return pool.execute(sql, params == null ? [] : params);
        },
        async query() {
            throw sqlNotAllowedError();
        },
        getConnection() {
            throw sqlNotAllowedError();
        },
        async end() {
            if (typeof pool.end === 'function') {
                return pool.end();
            }
            return undefined;
        },
    };
}

function createDevError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

function validateDevEnvironment(env = process.env) {
    const problems = [];
    const values = {};
    for (const name of REQUIRED_ENV) {
        const raw = env ? env[name] : undefined;
        if (raw === undefined || raw === null || String(raw).trim() === '') {
            problems.push(`${name} ausente`);
        } else {
            values[name] = String(raw).trim();
        }
    }

    if (values.DB_NAME !== undefined && values.DB_NAME !== DEV_DB_NAME) {
        problems.push(`DB_NAME debe ser exactamente ${DEV_DB_NAME}`);
    }
    if (values.DB_HOST !== undefined && values.DB_HOST !== '127.0.0.1' && values.DB_HOST !== '::1') {
        problems.push('DB_HOST debe ser loopback (127.0.0.1 o ::1)');
    }
    if (values.HTTPS_HOST !== undefined && values.HTTPS_HOST !== DEV_HTTPS_HOST) {
        problems.push(`HTTPS_HOST debe ser exactamente ${DEV_HTTPS_HOST}`);
    }

    let dbPort = NaN;
    if (values.DB_PORT !== undefined) {
        dbPort = Number(values.DB_PORT);
        if (!Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535) {
            problems.push('DB_PORT debe ser un puerto entero válido');
        }
    }

    let httpsPort = NaN;
    if (values.HTTPS_PORT !== undefined) {
        httpsPort = Number(values.HTTPS_PORT);
        if (!Number.isInteger(httpsPort) || httpsPort !== DEV_HTTPS_PORT) {
            problems.push(`HTTPS_PORT debe ser exactamente ${DEV_HTTPS_PORT}`);
        }
    }

    if (problems.length > 0) {
        const err = createDevError(
            'DEV_ENV_INVALID',
            `Configuración dev inválida: ${problems.join('; ')}. El servicio no arrancó y no se creó conexión a MySQL.`
        );
        err.problems = problems;
        throw err;
    }

    return {
        dbHost: values.DB_HOST,
        dbPort,
        dbUser: values.DB_USER,
        dbPassword: values.DB_PASSWORD,
        dbName: values.DB_NAME,
        httpsHost: values.HTTPS_HOST,
        httpsPort,
        tlsCertPath: values.TLS_CERT_PATH,
        tlsKeyPath: values.TLS_KEY_PATH,
    };
}

// Solo se carga un archivo de entorno cuando el operador lo indica de forma
// explícita (--env-file) y siempre dentro de este proyecto. Nunca hay un
// .env por defecto ni ningún fallback a rutas fuera del proyecto.
function loadExplicitEnvFile(fileArg, projectRoot = path.resolve(__dirname, '..')) {
    if (!fileArg) {
        return false;
    }
    const resolved = path.resolve(projectRoot, String(fileArg));
    const relative = path.relative(projectRoot, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw createDevError('DEV_ENV_FILE_INVALID', 'El archivo de entorno explícito debe estar dentro del proyecto autorizado.');
    }
    if (!fs.existsSync(resolved)) {
        throw createDevError('DEV_ENV_FILE_INVALID', 'El archivo de entorno explícito indicado no existe dentro del proyecto.');
    }
    require('dotenv').config({ path: resolved });
    return true;
}

function extractBearerToken(req) {
    const authHeader = req.headers && (req.headers.authorization || req.headers.Authorization);
    if (!authHeader || typeof authHeader !== 'string') return '';
    const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
}

function sendServiceError(res, err) {
    if (err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 500) {
        return res.status(err.statusCode).json({
            error: err.message || 'Solicitud rechazada.',
            code: err.code || 'SMS_GATEWAY_ERROR',
        });
    }
    return res.status(500).json({
        error: 'Error interno del servicio dev.',
        code: 'SMS_GATEWAY_INTERNAL_ERROR',
    });
}

function createDevApp({ service } = {}) {
    if (!service || typeof service.autenticarDispositivo !== 'function' || typeof service.obtenerEstadoDispositivoSoloLectura !== 'function') {
        throw new Error('Se requiere un servicio Gateway válido para la aplicación dev.');
    }

    // Limitadores propios de esta ruta. No reutilizan el bypass de desarrollo
    // de otros limiters: deben funcionar también con NODE_ENV=development.
    const ipLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 240,
        standardHeaders: true,
        legacyHeaders: false,
        validate: false,
        keyGenerator: (req) => `ip:${req.ip || 'unknown'}`,
        message: { error: 'Límite de solicitudes excedido.', code: 'GATEWAY_RATE_LIMITED' },
    });
    const deviceLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 120,
        standardHeaders: true,
        legacyHeaders: false,
        validate: false,
        keyGenerator: (req) => {
            const verifiedUuid = req.gatewayDevice && req.gatewayDevice.device_uuid;
            return verifiedUuid ? `gw_auth:${String(verifiedUuid).trim()}` : `ip:${req.ip || 'unknown'}`;
        },
        message: { error: 'Límite de solicitudes por dispositivo excedido.', code: 'GATEWAY_RATE_LIMITED' },
    });

    const app = express();
    app.disable('x-powered-by');
    app.set('case sensitive routing', true);
    app.set('strict routing', true);

    const setNoStore = (_req, res, next) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        next();
    };

    const requireGatewayDeviceReadOnly = async (req, res, next) => {
        try {
            const device = await service.autenticarDispositivo({
                deviceUuid: req.headers['x-gateway-device-id'],
                bearerToken: extractBearerToken(req),
                ipOrigen: req.ip,
                auditFailedAttempts: false,
            });
            req.gatewayDevice = device;
            return next();
        } catch (err) {
            return sendServiceError(res, err);
        }
    };

    app.get(AUTHORIZED_SIM_PATH, setNoStore, ipLimiter, requireGatewayDeviceReadOnly, deviceLimiter, async (req, res) => {
        try {
            const dispositivoId = req.gatewayDevice ? req.gatewayDevice.id : null;
            const estado = await service.obtenerEstadoDispositivoSoloLectura(dispositivoId);
            if (!estado) {
                return res.status(404).json({
                    error: 'Dispositivo no encontrado.',
                    code: 'DEVICE_NOT_FOUND',
                });
            }
            return res.json(estado);
        } catch (err) {
            return sendServiceError(res, err);
        }
    });

    app.use((_req, res) => {
        res.status(404).json({
            error: 'Ruta no encontrada.',
            code: 'NOT_FOUND',
        });
    });

    app.use((_err, _req, res, _next) => {
        res.status(500).json({
            error: 'Error interno del servicio dev.',
            code: 'SMS_GATEWAY_INTERNAL_ERROR',
        });
    });

    return app;
}

async function startDevHttpsLauncher({ env = process.env, deps = {} } = {}) {
    const config = validateDevEnvironment(env);

    const readFileSync = deps.readFileSync || fs.readFileSync;
    let cert;
    let key;
    try {
        cert = readFileSync(config.tlsCertPath);
        key = readFileSync(config.tlsKeyPath);
    } catch (_err) {
        throw createDevError('DEV_TLS_FILES_UNREADABLE', 'No se pudieron leer los archivos TLS indicados por TLS_CERT_PATH/TLS_KEY_PATH. El servicio no arrancó.');
    }

    const createPool = deps.createPool || (() => {
        const mysql = require('mysql2/promise');
        return mysql.createPool({
            host: config.dbHost,
            port: config.dbPort,
            user: config.dbUser,
            password: config.dbPassword,
            database: config.dbName,
            waitForConnections: true,
            connectionLimit: 5,
            queueLimit: 0,
            multipleStatements: false,
        });
    });

    const rawPool = createPool();
    const pool = createReadOnlyPoolGuard(rawPool);

    try {
        const [rows] = await pool.execute('SELECT DATABASE()', []);
        const confirmedDb = rows && rows[0] ? Object.values(rows[0])[0] : null;
        if (confirmedDb !== DEV_DB_NAME) {
            await pool.end().catch(() => {});
            throw createDevError('DEV_DB_MISMATCH', `La base confirmada por MySQL no es ${DEV_DB_NAME}. El pool se cerró y el servicio no arrancó.`);
        }
    } catch (err) {
        if (err && err.code === 'DEV_DB_MISMATCH') {
            throw err;
        }
        await pool.end().catch(() => {});
        throw createDevError('DEV_DB_UNVERIFIED', 'No se pudo confirmar la base de datos dev. El pool se cerró y el servicio no arrancó.');
    }

    const createService = deps.createService || createSmsGatewayService;
    const service = createService({ pool });
    const app = deps.createApp ? deps.createApp({ service }) : createDevApp({ service });

    const createHttpsServer = deps.createHttpsServer || https.createServer;
    const server = createHttpsServer({ key, cert }, app);

    await new Promise((resolve, reject) => {
        const onError = (err) => {
            server.removeListener('listening', onListening);
            reject(err);
        };
        const onListening = () => {
            server.removeListener('error', onError);
            resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(config.httpsPort, config.httpsHost);
    }).catch(async (err) => {
        await pool.end().catch(() => {});
        throw err;
    });

    return { server, pool, app, service, config: { dbName: config.dbName, httpsHost: config.httpsHost, httpsPort: config.httpsPort } };
}

function parseEnvFileArg(argv) {
    for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith('--env-file=')) {
            return argv[i].slice('--env-file='.length);
        }
        if (argv[i] === '--env-file' && i + 1 < argv.length) {
            return argv[i + 1];
        }
    }
    return null;
}

if (require.main === module) {
    (async () => {
        let server;
        let pool;
        try {
            loadExplicitEnvFile(parseEnvFileArg(process.argv.slice(2)));
            const started = await startDevHttpsLauncher();
            server = started.server;
            pool = started.pool;
            console.log(`Gateway SMS dev HTTPS escuchando en ${DEV_HTTPS_HOST}:${DEV_HTTPS_PORT} (base ${DEV_DB_NAME}, solo lectura).`);

            const shutdown = async () => {
                if (server) await new Promise((resolve) => server.close(() => resolve()));
                if (pool) await pool.end().catch(() => {});
                process.exit(0);
            };
            process.once('SIGINT', shutdown);
            process.once('SIGTERM', shutdown);
        } catch (err) {
            console.error(`Arranque dev HTTPS abortado: ${err && err.message ? err.message : 'error desconocido'}`);
            process.exit(1);
        }
    })();
}

module.exports = {
    AUTHORIZED_SIM_PATH,
    DEV_DB_NAME,
    DEV_HTTPS_HOST,
    DEV_HTTPS_PORT,
    REQUIRED_ENV,
    ALLOWED_QUERIES,
    normalizeSql,
    matchAllowedSql,
    createReadOnlyPoolGuard,
    validateDevEnvironment,
    loadExplicitEnvFile,
    createDevApp,
    startDevHttpsLauncher,
};
