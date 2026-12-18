const { isHarnessEnvironmentValid, createGatewayTestHarness } = require('./gatewayTestHarness');

/**
 * smsGatewayRoutes.js
 *
 * Rutas REST para el Gateway SMS Android (Fase 3A):
 *  - Máquina a máquina (/api/gateway/sms/*): autenticación exclusiva de dispositivo
 *    (X-Gateway-Device-Id + Authorization: Bearer <gw1_...>) completamente separada de JWT de usuarios.
 *  - Administrativas (/api/admin/notificaciones/gateway/*): protegidas con RBAC existente
 *    (requireFunctionality('admin') + requirePermission('notificaciones.gateway.*')).
 */

const rateLimit = require('express-rate-limit');
const { sanitizeProviderDetail } = require('./notificacionesProviders');

function createGatewayLimiter({
    max = 120,
    message = 'Demasiadas solicitudes al Gateway SMS.',
    keyMode = 'ip' // 'ip' (pre-auth, ignora headers no confiables) | 'authenticated_device' (post-auth)
} = {}) {
    const limiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max,
        standardHeaders: true,
        legacyHeaders: false,
        validate: false,
        keyGenerator: keyMode === 'authenticated_device'
            ? (req) => {
                // Solo usa identidad ya autenticada por requireGatewayDevice; nunca confiar en headers previos al auth
                const verifiedUuid = req.gatewayDevice && req.gatewayDevice.device_uuid;
                return verifiedUuid ? `gw_auth:${String(verifiedUuid).trim()}` : `ip:${req.ip || 'unknown'}`;
            }
            : (req) => `ip:${req.ip || 'unknown'}`,
        message: { error: message, code: 'GATEWAY_RATE_LIMITED' }
    });
    return (req, res, next) => {
        const isTestEnv = process.env.NODE_ENV !== 'production' || Boolean(global.__TESTING__);
        if (isTestEnv && !global.__TEST_FORCE_GATEWAY_RATE_LIMIT__) {
            return next();
        }
        return limiter(req, res, next);
    };
}

function requireHttpsInProduction(req, res, next) {
    if (process.env.NODE_ENV === 'production' && !global.__TESTING__) {
        // Confiar únicamente en req.secure (evaluado por Express según `app.set('trust proxy', ...)`)
        // y nunca leer manualmente cabeceras crudas falsificables como X-Forwarded-Proto.
        if (!req.secure) {
            return res.status(403).json({
                error: 'El Gateway SMS requiere HTTPS en producción.',
                code: 'HTTPS_REQUIRED'
            });
        }
    }
    return next();
}

function extractBearerToken(req) {
    const authHeader = req.headers && (req.headers.authorization || req.headers.Authorization);
    if (!authHeader || typeof authHeader !== 'string') return '';
    const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
}

function getClientIp(req) {
    if (!req) return null;
    return req.ip || (req.connection && req.connection.remoteAddress) || null;
}

function handleGatewayError(res, err, fallbackMsg) {
    if (err && err.statusCode) {
        return res.status(err.statusCode).json({
            error: sanitizeProviderDetail(err.message, process.env),
            code: err.code || 'SMS_GATEWAY_ERROR'
        });
    }
    console.error(`[SmsGateway API] ${fallbackMsg}:`, err && err.message ? err.message : err);
    return res.status(500).json({ error: fallbackMsg, code: 'SMS_GATEWAY_INTERNAL_ERROR' });
}

function registerSmsGatewayRoutes(app, {
    smsGatewayService,
    requireFunctionality,
    requirePermission
}) {
    if (!app || !smsGatewayService || !requireFunctionality || !requirePermission) {
        throw new Error('Faltan dependencias requeridas para registrar rutas de Gateway SMS.');
    }

    const withAdmin = requireFunctionality('admin');
    // Rate limiters en dos capas para impedir DoS por UUID ajeno en cabecera no autenticada:
    //  Capa 1 (pre-auth, exclusivamente por req.ip; ignora X-Gateway-Device-Id):
    //   - enrollLimiter: 20/15min por IP
    //   - preAuthHeartbeatIpLimiter: 240/15min por IP
    //   - preAuthDispatchIpLimiter: 1500/15min por IP
    //   - preAuthRotateIpLimiter: 40/15min por IP
    //  Capa 2 (post-auth, tras validar SHA-256 en requireGatewayDevice, por device_uuid autenticado):
    //   - heartbeatDeviceLimiter: 120/15min por dispositivo autenticado
    //   - dispatchDeviceLimiter: 1200/15min por dispositivo autenticado
    //   - rotateDeviceLimiter: 20/15min por dispositivo autenticado
    const enrollLimiter = createGatewayLimiter({ max: 20, keyMode: 'ip', message: 'Demasiados intentos de enrolamiento.' });
    const preAuthHeartbeatIpLimiter = createGatewayLimiter({ max: 240, keyMode: 'ip', message: 'Límite IP de heartbeats excedido.' });
    const preAuthDispatchIpLimiter = createGatewayLimiter({ max: 1500, keyMode: 'ip', message: 'Límite IP de despacho excedido.' });
    const preAuthRotateIpLimiter = createGatewayLimiter({ max: 40, keyMode: 'ip', message: 'Límite IP de rotación excedido.' });

    const heartbeatDeviceLimiter = createGatewayLimiter({ max: 120, keyMode: 'authenticated_device', message: 'Límite de heartbeats excedido.' });
    const dispatchDeviceLimiter = createGatewayLimiter({ max: 1200, keyMode: 'authenticated_device', message: 'Límite de despacho Gateway excedido.' });
    const rotateDeviceLimiter = createGatewayLimiter({ max: 20, keyMode: 'authenticated_device', message: 'Límite de rotación de credenciales excedido.' });

    const setNoStore = (req, res, next) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        next();
    };

    const requireGatewayDevice = async (req, res, next) => {
        try {
            const deviceUuid = req.headers['x-gateway-device-id'];
            const bearerToken = extractBearerToken(req);
            const device = await smsGatewayService.autenticarDispositivo({
                deviceUuid,
                bearerToken,
                ipOrigen: getClientIp(req)
            });
            req.gatewayDevice = device;
            return next();
        } catch (err) {
            return handleGatewayError(res, err, 'Error autenticando dispositivo Gateway.');
        }
    };

    // =========================================================================
    // 1. Rutas máquina-a-máquina del Dispositivo Gateway (/api/gateway/sms/*)
    // =========================================================================

    app.post('/api/gateway/sms/enroll', setNoStore, requireHttpsInProduction, enrollLimiter, async (req, res) => {
        try {
            const body = req.body || {};
            const result = await smsGatewayService.enrolarDispositivo({
                enrollmentToken: body.enrollment_token || body.enrollmentToken,
                modelo: body.modelo,
                androidVersion: body.android_version || body.androidVersion,
                oneuiVersion: body.oneui_version || body.oneuiVersion,
                appVersion: body.app_version || body.appVersion,
                sendSmsConcedido: body.send_sms_concedido ?? body.sendSmsConcedido,
                readPhoneStateConcedido: body.read_phone_state_concedido ?? body.readPhoneStateConcedido,
                ecmDesbloqueado: body.ecm_desbloqueado ?? body.ecmDesbloqueado,
                bateriaSinRestricciones: body.bateria_sin_restricciones ?? body.bateriaSinRestricciones,
                sim: body.sim
            }, getClientIp(req));
            return res.status(200).json({ success: true, ...result });
        } catch (err) {
            return handleGatewayError(res, err, 'Error al enrolar dispositivo Gateway.');
        }
    });

    // F10.4/A2: la ruta POST /api/gateway/sms/enroll/confirm queda RETIRADA
    // junto con el enrolamiento en dos fases. El enrolamiento directo
    // (POST /api/gateway/sms/enroll) es el unico camino vigente.

    app.post('/api/gateway/sms/heartbeat', setNoStore, requireHttpsInProduction, preAuthHeartbeatIpLimiter, requireGatewayDevice, heartbeatDeviceLimiter, async (req, res) => {
        try {
            const body = req.body || {};
            const result = await smsGatewayService.registrarHeartbeat(req.gatewayDevice, {
                modelo: body.modelo,
                androidVersion: body.android_version || body.androidVersion,
                oneuiVersion: body.oneui_version || body.oneuiVersion,
                appVersion: body.app_version || body.appVersion,
                sendSmsConcedido: body.send_sms_concedido ?? body.sendSmsConcedido,
                readPhoneStateConcedido: body.read_phone_state_concedido ?? body.readPhoneStateConcedido,
                ecmDesbloqueado: body.ecm_desbloqueado ?? body.ecmDesbloqueado,
                bateriaSinRestricciones: body.bateria_sin_restricciones ?? body.bateriaSinRestricciones,
                sim: body.sim
            }, getClientIp(req));
            return res.json(result);
        } catch (err) {
            return handleGatewayError(res, err, 'Error registrando heartbeat del Gateway.');
        }
    });

    // Consulta autenticada estrictamente de solo lectura de la identidad SIM autorizada.
    // El dispositivo consultado es exclusivamente req.gatewayDevice.id, ya autenticado por
    // requireGatewayDevice; nunca se acepta un identificador desde query/body/params y el
    // servicio ejecuta únicamente un SELECT parametrizado.
    app.get('/api/gateway/sms/authorized-sim', setNoStore, requireHttpsInProduction, preAuthHeartbeatIpLimiter, requireGatewayDevice, heartbeatDeviceLimiter, async (req, res) => {
        try {
            const dispositivoId = req.gatewayDevice ? req.gatewayDevice.id : null;
            const estado = await smsGatewayService.obtenerEstadoDispositivoSoloLectura(dispositivoId);
            if (!estado) {
                return res.status(404).json({
                    error: 'Dispositivo no encontrado.',
                    code: 'DEVICE_NOT_FOUND'
                });
            }
            return res.json(estado);
        } catch (err) {
            return handleGatewayError(res, err, 'Error consultando la identidad SIM autorizada.');
        }
    });

    function getHarnessListenAddress(req) {
        const addrObj = req && req.socket && req.socket.server && typeof req.socket.server.address === 'function'
            ? req.socket.server.address()
            : null;
        if (addrObj && typeof addrObj === 'object' && addrObj.address) {
            return addrObj.address;
        }
        return (app && app.locals && app.locals.harnessListenAddress) || null;
    }

    const testHarness = createGatewayTestHarness();
    if (app && app.locals) {
        app.locals.gatewayTestHarness = testHarness;
    }

    app.post('/api/gateway/sms/harness-token', setNoStore, requireHttpsInProduction, preAuthDispatchIpLimiter, requireGatewayDevice, dispatchDeviceLimiter, async (req, res) => {
        try {
            if (!isHarnessEnvironmentValid({ env: process.env, host: req.hostname || (req.headers && req.headers.host) || '', listenAddress: getHarnessListenAddress(req) })) {
                return res.status(403).json({ success: false, code: 'TEST_HARNESS_DISABLED', message: 'Test Harness deshabilitado en este entorno.' });
            }
            const claimed = testHarness.claimIssuedTokenForDevice({
                dispositivoId: req.gatewayDevice.id,
                simIdentityEpoch: req.gatewayDevice.sim_identity_epoch
            });
            return res.json({ success: true, test_auth_token: claimed.token, mensaje_uuid: claimed.mensajeUuid, sim_identity_epoch: claimed.simIdentityEpoch });
        } catch (err) {
            return handleGatewayError(res, err, 'Error entregando token de prueba del Harness.');
        }
    });

    app.post('/api/gateway/sms/pull', setNoStore, requireHttpsInProduction, preAuthDispatchIpLimiter, requireGatewayDevice, dispatchDeviceLimiter, async (req, res) => {
        const body = req.body || {};
        const testToken = typeof body.test_auth_token === 'string' ? body.test_auth_token.trim() : '';
        try {
            let targetMensajeUuid = null;
            if (testToken) {
                if (!isHarnessEnvironmentValid({ env: process.env, host: req.hostname || (req.headers && req.headers.host) || '', listenAddress: getHarnessListenAddress(req) })) {
                    return res.status(403).json({ success: false, code: 'TEST_HARNESS_DISABLED', message: 'Test Harness deshabilitado en este entorno.' });
                }
                targetMensajeUuid = testHarness.beginPull(testToken, {
                    dispositivoId: req.gatewayDevice.id,
                    simIdentityEpoch: req.gatewayDevice.sim_identity_epoch
                });
            }
            const result = await smsGatewayService.pullMensajes(req.gatewayDevice, {
                limit: body.limit,
                sim: body.sim,
                ipOrigen: getClientIp(req),
                targetMensajeUuid
            });
            if (testToken) {
                testHarness.commitPull(testToken);
            }
            return res.json({ success: true, ...result });
        } catch (err) {
            if (testToken) {
                testHarness.revokeToken(testToken);
            }
            return handleGatewayError(res, err, 'Error reclamando cola de SMS.');
        }
    });

    app.post('/api/gateway/sms/:mensajeUuid/ack', setNoStore, requireHttpsInProduction, preAuthDispatchIpLimiter, requireGatewayDevice, dispatchDeviceLimiter, async (req, res) => {
        const body = req.body || {};
        const testToken = typeof body.test_auth_token === 'string' ? body.test_auth_token.trim() : '';
        try {
            if (testToken) {
                if (!isHarnessEnvironmentValid({ env: process.env, host: req.hostname || (req.headers && req.headers.host) || '', listenAddress: getHarnessListenAddress(req) })) {
                    return res.status(403).json({ success: false, code: 'TEST_HARNESS_DISABLED', message: 'Test Harness deshabilitado en este entorno.' });
                }
                testHarness.beginAck(testToken, {
                    dispositivoId: req.gatewayDevice.id,
                    mensajeUuid: req.params.mensajeUuid,
                    simIdentityEpoch: req.gatewayDevice.sim_identity_epoch
                });
            }
            const result = await smsGatewayService.ackMensaje(req.gatewayDevice, req.params.mensajeUuid, {
                leaseToken: body.lease_token || body.leaseToken,
                sim: body.sim,
                ipOrigen: getClientIp(req)
            });
            if (testToken) {
                testHarness.commitAck(testToken);
            }
            return res.json(result);
        } catch (err) {
            if (testToken) {
                testHarness.revokeToken(testToken);
            }
            return handleGatewayError(res, err, 'Error confirmando ACK de mensaje SMS.');
        }
    });

    app.post('/api/gateway/sms/:mensajeUuid/resultado', setNoStore, requireHttpsInProduction, preAuthDispatchIpLimiter, requireGatewayDevice, dispatchDeviceLimiter, async (req, res) => {
        const body = req.body || {};
        const testToken = typeof body.test_auth_token === 'string' ? body.test_auth_token.trim() : '';
        try {
            let isSimulatedHarness = false;
            if (testToken) {
                if (!isHarnessEnvironmentValid({ env: process.env, host: req.hostname || (req.headers && req.headers.host) || '', listenAddress: getHarnessListenAddress(req) })) {
                    return res.status(403).json({ success: false, code: 'TEST_HARNESS_DISABLED', message: 'Test Harness deshabilitado en este entorno.' });
                }
                testHarness.beginResult(testToken, {
                    dispositivoId: req.gatewayDevice.id,
                    mensajeUuid: req.params.mensajeUuid,
                    simIdentityEpoch: req.gatewayDevice.sim_identity_epoch
                });
                isSimulatedHarness = true;
            }
            const result = await smsGatewayService.reportarResultado(req.gatewayDevice, req.params.mensajeUuid, {
                leaseToken: body.lease_token || body.leaseToken,
                estadoResultado: body.estado || body.estado_resultado || body.estadoResultado,
                errorCodigo: body.error_codigo || body.errorCodigo,
                errorDetalle: body.error_detalle || body.errorDetalle,
                preSendFailure: Boolean(body.pre_send_failure ?? body.preSendFailure),
                retryable: Boolean(body.retryable),
                subIdUsado: body.sub_id_usado ?? body.subIdUsado,
                carrierResultCode: body.carrier_result_code ?? body.carrierResultCode,
                isSimulatedHarness
            }, getClientIp(req));
            if (testToken) {
                testHarness.commitResult(testToken);
            }
            return res.json(result);
        } catch (err) {
            if (testToken) {
                testHarness.revokeToken(testToken);
            }
            return handleGatewayError(res, err, 'Error registrando resultado del SMS.');
        }
    });

    app.post('/api/admin/sms-gateway/dispositivos/:id/permiso-envio', withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const body = req.body || {};
            const result = await smsGatewayService.configurarPermisoEnvioDispositivo(req.params.id, {
                sendSmsConcedido: body.send_sms_concedido ?? body.sendSmsConcedido,
                motivo: body.motivo,
                adminUserId: req.user && req.user.id ? req.user.id : null,
                ipOrigen: getClientIp(req)
            });
            return res.json(result);
        } catch (err) {
            return handleGatewayError(res, err, 'Error configurando permiso de envío del dispositivo Gateway.');
        }
    });

    app.post('/api/gateway/sms/:mensajeUuid/authorize-dispatch', setNoStore, requireHttpsInProduction, preAuthDispatchIpLimiter, requireGatewayDevice, dispatchDeviceLimiter, async (req, res) => {
        try {
            const result = await smsGatewayService.prepararAutorizacionDespacho(req.gatewayDevice, req.params.mensajeUuid, {
                ipOrigen: getClientIp(req)
            });
            return res.json(result);
        } catch (err) {
            return handleGatewayError(res, err, 'Error emitiendo autorización de despacho.');
        }
    });

    app.post('/api/gateway/sms/:mensajeUuid/commit-dispatch', setNoStore, requireHttpsInProduction, preAuthDispatchIpLimiter, requireGatewayDevice, dispatchDeviceLimiter, async (req, res) => {
        try {
            const body = req.body || {};
            const result = await smsGatewayService.comprometerDespacho(req.gatewayDevice, req.params.mensajeUuid, body.dispatch_auth_token || body.dispatchAuthToken, {
                ipOrigen: getClientIp(req)
            });
            return res.json(result);
        } catch (err) {
            return handleGatewayError(res, err, 'Error comprometiendo despacho de SMS.');
        }
    });

    // F10.6B: la ruta de un paso POST /api/gateway/sms/rotate-secret queda
    // RETIRADA. La rotación del dispositivo es en dos fases recuperable:
    // prepare (autenticado con el secreto activo; el dispositivo envía solo
    // el hash SHA-256 del secreto propuesto) y confirm (autenticado únicamente
    // con el secreto pendiente propuesto, solo válido en esta ruta).
    app.post('/api/gateway/sms/rotate-secret/prepare', setNoStore, requireHttpsInProduction, preAuthRotateIpLimiter, requireGatewayDevice, rotateDeviceLimiter, async (req, res) => {
        try {
            const body = req.body || {};
            const result = await smsGatewayService.prepararRotacionSecretoDispositivo({
                dispositivoId: req.gatewayDevice.id,
                operacionId: body.operacion_id || body.operacionId,
                secretHashPendiente: body.secret_hash_pendiente || body.secretHashPendiente,
                secretPrefixPendiente: body.secret_prefix_pendiente || body.secretPrefixPendiente,
                secretVersionPendiente: body.secret_version_pendiente ?? body.secretVersionPendiente,
                actorTipo: 'DISPOSITIVO',
                actorId: req.gatewayDevice.device_uuid,
                ipOrigen: getClientIp(req)
            });
            return res.json({ success: true, ...result });
        } catch (err) {
            return handleGatewayError(res, err, 'Error preparando rotación de credencial del dispositivo Gateway.');
        }
    });

    app.post('/api/gateway/sms/rotate-secret/confirm', setNoStore, requireHttpsInProduction, preAuthRotateIpLimiter, async (req, res) => {
        try {
            const body = req.body || {};
            const result = await smsGatewayService.confirmarRotacionSecretoDispositivo({
                deviceUuid: req.headers['x-gateway-device-id'],
                bearerToken: extractBearerToken(req),
                operacionId: body.operacion_id || body.operacionId,
                ipOrigen: getClientIp(req)
            });
            return res.json({ success: true, ...result });
        } catch (err) {
            return handleGatewayError(res, err, 'Error confirmando rotación de credencial del dispositivo Gateway.');
        }
    });

    // =========================================================================
    // 2. Rutas Administrativas RBAC (/api/admin/notificaciones/gateway/*)
    // =========================================================================

    function getRequestOrigin(req) {
        const protoHeader = (req.get('x-forwarded-proto') || req.protocol || '').split(',')[0].trim().toLowerCase();
        const hostHeader = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
        if (!protoHeader || !hostHeader) return '';
        return `${protoHeader}://${hostHeader}`;
    }

    app.get('/api/admin/notificaciones/gateway/config', setNoStore, withAdmin, requirePermission('notificaciones.gateway.read'), (req, res) => {
        const { resolverApiBaseUrlAmbiente } = require('./smsGatewayService');
        const urlRes = resolverApiBaseUrlAmbiente({ env: process.env, requestOrigin: getRequestOrigin(req) });
        return res.json({ success: true, ...urlRes });
    });

    app.get('/api/admin/notificaciones/gateway/dispositivos', setNoStore, withAdmin, requirePermission('notificaciones.gateway.read'), async (req, res) => {
        try {
            const dispositivos = await smsGatewayService.listarDispositivos();
            return res.json({ success: true, dispositivos });
        } catch (err) {
            return handleGatewayError(res, err, 'Error al listar dispositivos Gateway.');
        }
    });

    app.post('/api/admin/notificaciones/gateway/dispositivos', setNoStore, withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const { resolverApiBaseUrlAmbiente } = require('./smsGatewayService');
            const urlRes = resolverApiBaseUrlAmbiente({ env: process.env, requestOrigin: getRequestOrigin(req) });
            if (!urlRes.ok) {
                return res.status(400).json({ error: urlRes.error, code: urlRes.code, ambiente: urlRes.ambiente });
            }
            const dispositivo = await smsGatewayService.crearDispositivo(req.body || {}, req.userId, getClientIp(req));
            return res.status(201).json({ success: true, dispositivo, api_base_url: urlRes.api_base_url, ambiente: urlRes.ambiente });
        } catch (err) {
            return handleGatewayError(res, err, 'Error al crear dispositivo Gateway.');
        }
    });

    app.post('/api/admin/notificaciones/gateway/dispositivos/:id/validar-sim', setNoStore, withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const dispositivo = await smsGatewayService.validarSimDispositivo(req.params.id, req.body || {}, req.userId, getClientIp(req));
            return res.json({ success: true, dispositivo });
        } catch (err) {
            return handleGatewayError(res, err, 'Error al validar SIM del dispositivo Gateway.');
        }
    });

    app.patch('/api/admin/notificaciones/gateway/dispositivos/:id/estado', setNoStore, withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const body = req.body || {};
            if (!body.estado) {
                return res.status(400).json({ error: 'El campo estado es obligatorio.', code: 'INVALID_BODY' });
            }
            const dispositivo = await smsGatewayService.actualizarEstadoDispositivo(req.params.id, body.estado, req.userId, getClientIp(req));
            return res.json({ success: true, dispositivo });
        } catch (err) {
            return handleGatewayError(res, err, 'Error al actualizar estado del dispositivo Gateway.');
        }
    });

    app.post('/api/admin/notificaciones/gateway/dispositivos/:id/rotar-secreto', setNoStore, withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const { resolverApiBaseUrlAmbiente } = require('./smsGatewayService');
            const urlRes = resolverApiBaseUrlAmbiente({ env: process.env, requestOrigin: getRequestOrigin(req) });
            if (!urlRes.ok) {
                return res.status(400).json({ error: urlRes.error, code: urlRes.code, ambiente: urlRes.ambiente });
            }
            // MEDIO-1: La consola administrativa nunca recibe `device_secret` crudo.
            // Invalida el secreto vigente y emite un enrollment_token de un solo uso para re-vincular el teléfono nativamente.
            const rotacion = await smsGatewayService.solicitarReenrolamientoAdmin(
                req.params.id,
                req.userId,
                getClientIp(req)
            );
            return res.json({ success: true, ...rotacion, api_base_url: urlRes.api_base_url, ambiente: urlRes.ambiente });
        } catch (err) {
            return handleGatewayError(res, err, 'Error al iniciar rotación administrativa del dispositivo Gateway.');
        }
    });

    app.post('/api/admin/notificaciones/gateway/dispositivos/:id/revocar', setNoStore, withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const body = req.body || {};
            const dispositivo = await smsGatewayService.revocarDispositivo(req.params.id, req.userId, body.motivo || null, getClientIp(req));
            return res.json({ success: true, dispositivo });
        } catch (err) {
            return handleGatewayError(res, err, 'Error al revocar dispositivo Gateway.');
        }
    });

    app.delete('/api/admin/notificaciones/gateway/dispositivos/:id', setNoStore, withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const resultado = await smsGatewayService.eliminarDispositivos([req.params.id], req.userId, getClientIp(req));
            return res.json({ success: true, ...resultado });
        } catch (err) {
            console.error('[SmsGateway] Error eliminando dispositivo:', err);
            if (!err.statusCode && (err.sqlMessage || err.message)) {
                err.statusCode = 500;
                return res.status(500).json({ error: `Error al eliminar dispositivo Gateway: ${err.sqlMessage || err.message}`, code: err.code || 'DELETE_ERROR' });
            }
            return handleGatewayError(res, err, 'Error al eliminar dispositivo Gateway.');
        }
    });

    app.post('/api/admin/notificaciones/gateway/dispositivos/eliminar-lote', setNoStore, withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
            const resultado = await smsGatewayService.eliminarDispositivos(ids, req.userId, getClientIp(req));
            return res.json({ success: true, ...resultado });
        } catch (err) {
            console.error('[SmsGateway] Error eliminando dispositivos en lote:', err);
            if (!err.statusCode && (err.sqlMessage || err.message)) {
                return res.status(500).json({ error: `Error al eliminar dispositivos Gateway seleccionados: ${err.sqlMessage || err.message}`, code: err.code || 'DELETE_BATCH_ERROR' });
            }
            return handleGatewayError(res, err, 'Error al eliminar dispositivos Gateway seleccionados.');
        }
    });

    app.delete('/api/admin/notificaciones/gateway/cola/:id', setNoStore, withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const resultado = await smsGatewayService.eliminarColaMensajes([req.params.id], req.userId, getClientIp(req));
            return res.json({ success: true, ...resultado });
        } catch (err) {
            console.error('[SmsGateway] Error eliminando mensaje de cola SMS:', err);
            if (!err.statusCode && (err.sqlMessage || err.message)) {
                return res.status(500).json({ error: `Error al eliminar mensaje de cola SMS: ${err.sqlMessage || err.message}`, code: err.code || 'DELETE_COLA_ERROR' });
            }
            return handleGatewayError(res, err, 'Error al eliminar mensaje de cola SMS.');
        }
    });

    app.post('/api/admin/notificaciones/gateway/cola/eliminar-lote', setNoStore, withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
            const resultado = await smsGatewayService.eliminarColaMensajes(ids, req.userId, getClientIp(req));
            return res.json({ success: true, ...resultado });
        } catch (err) {
            console.error('[SmsGateway] Error eliminando mensajes de cola SMS en lote:', err);
            if (!err.statusCode && (err.sqlMessage || err.message)) {
                return res.status(500).json({ error: `Error al eliminar mensajes de cola SMS seleccionados: ${err.sqlMessage || err.message}`, code: err.code || 'DELETE_COLA_BATCH_ERROR' });
            }
            return handleGatewayError(res, err, 'Error al eliminar mensajes de cola SMS seleccionados.');
        }
    });

    app.get('/api/admin/notificaciones/gateway/cola', setNoStore, withAdmin, requirePermission('notificaciones.gateway.read'), async (req, res) => {
        try {
            const incluirPruebas = req.query.incluir_pruebas !== '0' && req.query.incluir_pruebas !== 'false';
            const cola = await smsGatewayService.listarCola({
                estado: req.query.estado || null,
                dispositivoId: req.query.dispositivo_id || null,
                incluirPruebas,
                limit: req.query.limit || 50,
                offset: req.query.offset || 0
            });
            return res.json({ success: true, ...cola });
        } catch (err) {
            return handleGatewayError(res, err, 'Error al consultar la cola SMS.');
        }
    });

    app.post('/api/admin/notificaciones/gateway/cola/:id/reencolar', setNoStore, withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const motivo = (req.body && typeof req.body === 'object') ? req.body.motivo : null;
            const item = await smsGatewayService.reencolarManual(req.params.id, req.userId, getClientIp(req), motivo);
            return res.json({ success: true, item });
        } catch (err) {
            return handleGatewayError(res, err, 'Error al reencolar mensaje SMS.');
        }
    });

    app.post('/api/admin/notificaciones/gateway/cola/:id/cancelar', setNoStore, withAdmin, requirePermission('notificaciones.gateway.manage'), async (req, res) => {
        try {
            const item = await smsGatewayService.cancelarCola(req.params.id, req.userId, getClientIp(req));
            return res.json({ success: true, item });
        } catch (err) {
            return handleGatewayError(res, err, 'Error al cancelar mensaje SMS.');
        }
    });

    app.get('/api/admin/notificaciones/gateway/auditoria', setNoStore, withAdmin, requirePermission('notificaciones.gateway.read'), async (req, res) => {
        try {
            const auditoria = await smsGatewayService.consultarAuditoria({
                dispositivoId: req.query.dispositivo_id || null,
                eventoTipo: req.query.evento_tipo || null,
                limit: req.query.limit || 50,
                offset: req.query.offset || 0
            });
            return res.json({ success: true, ...auditoria });
        } catch (err) {
            return handleGatewayError(res, err, 'Error al consultar auditoría del Gateway SMS.');
        }
    });
}

module.exports = {
    registerSmsGatewayRoutes,
    requireHttpsInProduction,
    extractBearerToken,
    createGatewayLimiter
};
