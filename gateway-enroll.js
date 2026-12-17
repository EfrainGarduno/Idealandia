(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.GatewayQrEnroll = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const UUID_FORMAT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function isValidHttpsBaseUrl(value) {
    if (!value || typeof value !== 'string') return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
    } catch (_e) {
      return false;
    }
  }

  function validateQrPayload(rawText) {
    if (!rawText || typeof rawText !== 'string') {
      return { ok: false, code: 'QR_EMPTY', message: 'El código QR está vacío.' };
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText.trim());
    } catch (_e) {
      return { ok: false, code: 'QR_INVALID_JSON', message: 'El código QR no tiene formato JSON válido.' };
    }
    const apiBaseUrl = typeof parsed.api_base_url === 'string' ? parsed.api_base_url.trim() : '';
    const deviceUuid = typeof parsed.device_uuid === 'string' ? parsed.device_uuid.trim() : '';
    const enrollmentToken = typeof parsed.enrollment_token === 'string' ? parsed.enrollment_token.trim() : '';

    if (!isValidHttpsBaseUrl(apiBaseUrl)) {
      return { ok: false, code: 'INVALID_API_BASE_URL', message: 'La api_base_url del QR debe ser una URL HTTPS válida.' };
    }
    if (!deviceUuid || !UUID_FORMAT_RE.test(deviceUuid)) {
      return { ok: false, code: 'INVALID_DEVICE_UUID', message: 'El device_uuid del QR no es un UUID válido.' };
    }
    if (!enrollmentToken) {
      return { ok: false, code: 'INVALID_ENROLLMENT_TOKEN', message: 'El QR no contiene un enrollment_token válido.' };
    }
    return {
      ok: true,
      apiBaseUrl: apiBaseUrl.replace(/\/+$/, ''),
      deviceUuid,
      payloadJson: JSON.stringify({ api_base_url: apiBaseUrl.replace(/\/+$/, ''), device_uuid: deviceUuid, enrollment_token: enrollmentToken }),
    };
  }

  async function submitQrToNative(rawText, { simulatedDebugOnly = false } = {}) {
    let validation = validateQrPayload(rawText);
    if (!validation.ok) return validation;
    if (!simulatedDebugOnly && validation.payloadJson.includes('"FAKE-')) {
      return { ok: false, code: 'FAKE_TOKEN_BLOCKED_IN_REAL_MODE', message: 'Token ficticio bloqueado en modo real; usa Probar lector QR (simulado).' };
    }
    let payloadStr = validation.payloadJson;
    const expectedDeviceUuid = validation.deviceUuid;
    validation = null;
    try {
      const plugin = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.GatewaySms)
        ? window.Capacitor.Plugins.GatewaySms
        : null;
      if (!plugin || typeof plugin.enrollFromQrPayload !== 'function') {
        return { ok: false, code: 'PLUGIN_UNAVAILABLE', message: 'GatewaySmsPlugin no disponible en este entorno.' };
      }
      const res = await plugin.enrollFromQrPayload({
        qrPayload: payloadStr,
        expectedDeviceUuid: expectedDeviceUuid,
        simulatedDebugOnly: Boolean(simulatedDebugOnly),
      });
      return { ok: true, result: res };
    } catch (err) {
      return { ok: false, code: (err && err.code) || 'ENROLL_FAILED', message: (err && err.message) || 'Error durante el enrolamiento.' };
    } finally {
      payloadStr = null;
    }
  }

  async function requestSendSmsPermission() {
    try {
      const plugin = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.GatewaySms)
        ? window.Capacitor.Plugins.GatewaySms
        : null;
      if (!plugin || typeof plugin.requestSendSmsPermission !== 'function') {
        return { ok: false, code: 'PLUGIN_UNAVAILABLE', message: 'GatewaySmsPlugin no disponible en este entorno.' };
      }
      const res = await plugin.requestSendSmsPermission();
      return { ok: true, granted: Boolean(res && res.granted) };
    } catch (err) {
      return { ok: false, code: (err && err.code) || 'PERMISSION_ERROR', message: (err && err.message) || 'Error solicitando permiso SEND_SMS.' };
    }
  }

  async function requestReadPhoneState() {
    try {
      const plugin = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.GatewaySms)
        ? window.Capacitor.Plugins.GatewaySms
        : null;
      if (!plugin || typeof plugin.requestReadPhoneState !== 'function') {
        return { ok: false, code: 'PLUGIN_UNAVAILABLE', message: 'GatewaySmsPlugin no disponible en este entorno.', granted: false };
      }
      const res = await plugin.requestReadPhoneState();
      return { ok: true, granted: Boolean(res && res.granted) };
    } catch (err) {
      return { ok: false, code: (err && err.code) || 'PERMISSION_ERROR', message: (err && err.message) || 'Error solicitando permiso de lectura telefónica.', granted: false };
    }
  }

  async function requestNotificationPermission() {
    try {
      const plugin = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.GatewaySms)
        ? window.Capacitor.Plugins.GatewaySms
        : null;
      if (!plugin || typeof plugin.requestNotificationPermission !== 'function') {
        return { ok: false, code: 'PLUGIN_UNAVAILABLE', message: 'GatewaySmsPlugin no disponible en este entorno.', granted: false };
      }
      const res = await plugin.requestNotificationPermission();
      return { ok: true, granted: Boolean(res && res.granted) };
    } catch (err) {
      return { ok: false, code: (err && err.code) || 'PERMISSION_ERROR', message: (err && err.message) || 'Error solicitando permiso de notificaciones.', granted: false };
    }
  }

  // Consulta GET autenticada de solo lectura (vía plugin nativo; el secreto nunca llega
  // a JavaScript). No ejecuta heartbeat ni guarda perfiles locales.
  async function getAuthorizedSim() {
    try {
      const plugin = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.GatewaySms)
        ? window.Capacitor.Plugins.GatewaySms
        : null;
      if (!plugin || typeof plugin.getAuthorizedSim !== 'function') {
        return { ok: false, code: 'PLUGIN_UNAVAILABLE', message: 'GatewaySmsPlugin no disponible en este entorno.', connectivity: 'UNKNOWN', data: null };
      }
      const res = await plugin.getAuthorizedSim();
      const ok = Boolean(res && res.ok);
      return {
        ok,
        code: (res && res.code) || (ok ? 'OK' : 'UNKNOWN'),
        message: (res && res.message) || '',
        connectivity: (res && res.connectivity) || 'UNKNOWN',
        data: ok ? {
          sim_validada: res.sim_validada === undefined ? null : res.sim_validada,
          sim_identity_mode: res.sim_identity_mode === undefined ? null : res.sim_identity_mode,
          sim_card_id: res.sim_card_id === undefined ? null : res.sim_card_id,
          sim_identity_epoch: res.sim_identity_epoch === undefined ? null : res.sim_identity_epoch,
          requires_revalidation: res.requires_revalidation === undefined ? null : res.requires_revalidation,
          estado_dispositivo: res.estado_dispositivo === undefined ? null : res.estado_dispositivo,
          auth_generation: res.auth_generation === undefined ? null : res.auth_generation,
          send_sms_concedido: res.send_sms_concedido === undefined ? null : res.send_sms_concedido,
        } : null,
      };
    } catch (err) {
      return { ok: false, code: (err && err.code) || 'AUTHORIZED_SIM_ERROR', message: (err && err.message) || 'Error consultando la identidad SIM autorizada.', connectivity: 'UNKNOWN', data: null };
    }
  }

  async function runDispatchCycle() {
    try {
      const plugin = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.GatewaySms)
        ? window.Capacitor.Plugins.GatewaySms
        : null;
      if (!plugin || typeof plugin.runDispatchCycle !== 'function') {
        return { ok: false, code: 'PLUGIN_UNAVAILABLE', message: 'GatewaySmsPlugin no disponible en este entorno.' };
      }
      const res = await plugin.runDispatchCycle();
      return { ok: Boolean(res && res.ok), code: (res && res.code) || 'OK', message: (res && res.message) || '' };
    } catch (err) {
      return { ok: false, code: (err && err.code) || 'DISPATCH_ERROR', message: (err && err.message) || 'Error ejecutando ciclo de despacho.' };
    }
  }

  async function getAutonomousServiceStatus() {
    try {
      const plugin = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.GatewaySms)
        ? window.Capacitor.Plugins.GatewaySms
        : null;
      if (!plugin || typeof plugin.getGatewayServiceStatus !== 'function') {
        return { ok: false, code: 'PLUGIN_UNAVAILABLE', message: 'GatewaySmsPlugin no disponible en este entorno.', status: null };
      }
      const status = await plugin.getGatewayServiceStatus();
      return { ok: true, status: status || null };
    } catch (err) {
      return { ok: false, code: (err && err.code) || 'SERVICE_STATUS_ERROR', message: (err && err.message) || 'Error consultando el servicio autónomo.', status: null };
    }
  }

  async function setAutonomousServiceEnabled(enabled) {
    try {
      const plugin = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.GatewaySms)
        ? window.Capacitor.Plugins.GatewaySms
        : null;
      if (!plugin || typeof plugin.setGatewayServiceEnabled !== 'function') {
        return { ok: false, code: 'PLUGIN_UNAVAILABLE', message: 'GatewaySmsPlugin no disponible en este entorno.', status: null };
      }
      const status = await plugin.setGatewayServiceEnabled({ enabled: Boolean(enabled) });
      return {
        ok: Boolean(status && status.ok),
        code: (status && status.code) || 'UNKNOWN',
        message: (status && status.message) || '',
        status: status || null,
      };
    } catch (err) {
      return { ok: false, code: (err && err.code) || 'SERVICE_TOGGLE_ERROR', message: (err && err.message) || 'Error cambiando el servicio autónomo.', status: null };
    }
  }

  return {
    validateQrPayload,
    submitQrToNative,
    requestSendSmsPermission,
    requestReadPhoneState,
    requestNotificationPermission,
    getAuthorizedSim,
    runDispatchCycle,
    getAutonomousServiceStatus,
    setAutonomousServiceEnabled,
  };
}));
