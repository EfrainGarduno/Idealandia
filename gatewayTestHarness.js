const crypto = require('crypto');

const TERMINAL_STATES = new Set(['COMPLETED', 'EXPIRED', 'REVOKED']);
const AUTHORIZED_TEST_DEVICE_ID = 35;

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isLoopbackAddress(addr) {
    if (!addr || typeof addr !== 'string') return false;
    return LOOPBACK_ADDRESSES.has(addr.trim().toLowerCase());
}

function isHarnessEnvironmentValid({ env = process.env, host = '127.0.0.1', listenAddress = null } = {}) {
    const cleanHost = String(host || '').split(':')[0].trim().toLowerCase();
    const envOk = (
        env.NODE_ENV === 'development'
        && env.DB_NAME === 'idealandia_dev'
        && env.GATEWAY_TEST_HARNESS_ENABLED === '1'
        && (cleanHost === '127.0.0.1' || cleanHost === 'localhost')
    );
    if (!envOk) return false;
    if (listenAddress !== null && listenAddress !== undefined && listenAddress !== '') {
        return isLoopbackAddress(String(listenAddress));
    }
    return true;
}

function createHarnessError(statusCode, code, message) {
    const err = new Error(message);
    err.statusCode = statusCode;
    err.code = code;
    return err;
}

function createGatewayTestHarness({ nowFn = () => Date.now() } = {}) {
    const tokens = new Map();

    function checkExpired(entry) {
        if (!entry) return false;
        if (TERMINAL_STATES.has(entry.state)) return entry.state === 'EXPIRED';
        if (nowFn() > entry.expiresAtMs) {
            entry.state = 'EXPIRED';
            return true;
        }
        return false;
    }

    function issueToken({ dispositivoId, mensajeUuid, simIdentityEpoch, ttlMs = 300_000 }) {
        const devId = Number(dispositivoId);
        const epoch = Number(simIdentityEpoch);
        if (!Number.isInteger(devId) || devId !== AUTHORIZED_TEST_DEVICE_ID) {
            throw createHarnessError(403, 'INVALID_TEST_DEVICE', `Solo se autoriza el dispositivo ${AUTHORIZED_TEST_DEVICE_ID} para el Test Harness.`);
        }
        if (!mensajeUuid || typeof mensajeUuid !== 'string') {
            throw createHarnessError(400, 'INVALID_MESSAGE_UUID', 'mensajeUuid obligatorio.');
        }
        if (!Number.isInteger(epoch) || epoch < 0) {
            throw createHarnessError(400, 'INVALID_SIM_EPOCH', 'simIdentityEpoch inválido.');
        }
        const token = `gwt_${crypto.randomBytes(24).toString('base64url')}`;
        const now = nowFn();
        const entry = {
            token,
            dispositivoId: devId,
            mensajeUuid: mensajeUuid.trim(),
            simIdentityEpoch: epoch,
            state: 'ISSUED',
            createdAtMs: now,
            expiresAtMs: now + Math.max(1000, Number(ttlMs) || 300_000),
        };
        tokens.set(token, entry);
        return { ...entry };
    }

    function getEntryOrThrow(token, { dispositivoId, mensajeUuid = null, simIdentityEpoch } = {}) {
        if (!token || typeof token !== 'string' || !tokens.has(token)) {
            throw createHarnessError(403, 'TEST_TOKEN_INVALID', 'Token de prueba inválido o inexistente.');
        }
        const entry = tokens.get(token);
        if (checkExpired(entry)) {
            throw createHarnessError(409, 'TEST_TOKEN_EXPIRED', 'Token de prueba expirado.');
        }
        if (entry.state === 'REVOKED') {
            throw createHarnessError(409, 'TEST_TOKEN_REVOKED', 'Token de prueba revocado.');
        }
        if (entry.state === 'COMPLETED') {
            throw createHarnessError(409, 'TEST_TOKEN_COMPLETED', 'Token de prueba ya completado.');
        }
        if (Number(dispositivoId) !== entry.dispositivoId) {
            throw createHarnessError(403, 'TEST_TOKEN_DEVICE_MISMATCH', 'El token no corresponde a este dispositivo.');
        }
        if (Number(simIdentityEpoch) !== entry.simIdentityEpoch) {
            throw createHarnessError(409, 'TEST_TOKEN_EPOCH_MISMATCH', 'El epoch SIM no coincide con el token.');
        }
        if (mensajeUuid !== null && String(mensajeUuid) !== entry.mensajeUuid) {
            throw createHarnessError(403, 'TEST_TOKEN_UUID_MISMATCH', 'El mensaje_uuid no coincide con el autorizado.');
        }
        return entry;
    }

    function beginPull(token, ctx) {
        const entry = getEntryOrThrow(token, ctx);
        if (entry.state !== 'ISSUED') {
            throw createHarnessError(409, 'TEST_TOKEN_ALREADY_CLAIMED', `Pull inválido en estado ${entry.state}.`);
        }
        entry.state = 'CLAIM_PENDING';
        return entry.mensajeUuid;
    }

    function commitPull(token) {
        const entry = tokens.get(token);
        if (!entry || entry.state !== 'CLAIM_PENDING') {
            throw createHarnessError(409, 'TEST_TOKEN_INVALID_STATE', 'Estado inválido para confirmar pull.');
        }
        if (checkExpired(entry)) {
            throw createHarnessError(409, 'TEST_TOKEN_EXPIRED', 'Token de prueba expiró durante pull.');
        }
        entry.state = 'CLAIMED';
        return { ...entry };
    }

    function beginAck(token, ctx) {
        const entry = getEntryOrThrow(token, ctx);
        if (entry.state !== 'CLAIMED') {
            throw createHarnessError(409, 'TEST_TOKEN_ALREADY_ACKNOWLEDGED', `ACK inválido en estado ${entry.state}.`);
        }
        entry.state = 'ACK_PENDING';
        return { ...entry };
    }

    function commitAck(token) {
        const entry = tokens.get(token);
        if (!entry || entry.state !== 'ACK_PENDING') {
            throw createHarnessError(409, 'TEST_TOKEN_INVALID_STATE', 'Estado inválido para confirmar ACK.');
        }
        if (checkExpired(entry)) {
            throw createHarnessError(409, 'TEST_TOKEN_EXPIRED', 'Token de prueba expiró durante ACK.');
        }
        entry.state = 'ACKNOWLEDGED';
        return { ...entry };
    }

    function beginResult(token, ctx) {
        const entry = getEntryOrThrow(token, ctx);
        if (entry.state !== 'ACKNOWLEDGED') {
            throw createHarnessError(409, 'TEST_TOKEN_RESULT_INVALID_STATE', `reportResult inválido en estado ${entry.state}.`);
        }
        entry.state = 'RESULT_PENDING';
        return { ...entry };
    }

    function commitResult(token) {
        const entry = tokens.get(token);
        if (!entry || entry.state !== 'RESULT_PENDING') {
            throw createHarnessError(409, 'TEST_TOKEN_INVALID_STATE', 'Estado inválido para confirmar reportResult.');
        }
        if (checkExpired(entry)) {
            throw createHarnessError(409, 'TEST_TOKEN_EXPIRED', 'Token de prueba expiró durante reportResult.');
        }
        entry.state = 'COMPLETED';
        return { ...entry };
    }

    function revokeToken(token) {
        const entry = tokens.get(token);
        if (entry && entry.state !== 'COMPLETED' && entry.state !== 'EXPIRED') {
            entry.state = 'REVOKED';
        }
    }

    function getState(token) {
        const entry = tokens.get(token);
        return entry ? entry.state : null;
    }

    function claimIssuedTokenForDevice({ dispositivoId, simIdentityEpoch }) {
        const devId = Number(dispositivoId);
        const epoch = Number(simIdentityEpoch);
        if (devId !== AUTHORIZED_TEST_DEVICE_ID) {
            throw createHarnessError(403, 'INVALID_TEST_DEVICE', `Solo se autoriza el dispositivo ${AUTHORIZED_TEST_DEVICE_ID}.`);
        }
        for (const entry of tokens.values()) {
            if (checkExpired(entry)) continue;
            if (entry.state === 'ISSUED' && !entry.delivered && entry.dispositivoId === devId && entry.simIdentityEpoch === epoch) {
                entry.delivered = true;
                return {
                    token: entry.token,
                    mensajeUuid: entry.mensajeUuid,
                    simIdentityEpoch: entry.simIdentityEpoch,
                };
            }
        }
        throw createHarnessError(404, 'TEST_TOKEN_NOT_AVAILABLE', 'No hay token de prueba disponible para entrega.');
    }

    return {
        issueToken,
        claimIssuedTokenForDevice,
        beginPull,
        commitPull,
        beginAck,
        commitAck,
        beginResult,
        commitResult,
        revokeToken,
        getState,
    };
}

module.exports = {
    isLoopbackAddress,
    isHarnessEnvironmentValid,
    createGatewayTestHarness,
};
