/**
 * notificacionesRoutes.js
 *
 * Rutas REST administrativas para el Sistema de Notificaciones Multicanal (Fase 2).
 * Protegidas con RBAC existente (requireFunctionality('admin') + requirePermission).
 *
 * REGLAS DE SEGURIDAD Y COMPATIBILIDAD:
 *  - NO expone credenciales, tokens ni variables sensibles al navegador/APK.
 *  - NO permite crear eventos arbitrarios desde consola (catálogo controlado por migraciones).
 *  - NO modifica ni intercepta flujos existentes de registro, contacto o Asociados.
 */

const rateLimit = require('express-rate-limit');
const { sanitizeProviderDetail } = require('./notificacionesProviders');

function createTestEndpointLimiter() {
    const isTestEnv = process.env.NODE_ENV !== 'production' || Boolean(global.__TESTING__);
    if (isTestEnv) {
        return (req, res, next) => next();
    }
    return rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 30,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Demasiadas pruebas de notificación en poco tiempo. Intenta nuevamente en unos minutos.' }
    });
}

function handleRouteError(res, err, fallbackMsg) {
    if (err && err.statusCode) {
        return res.status(err.statusCode).json({
            error: err.message,
            code: err.code || 'NOTIFICACIONES_ERROR'
        });
    }
    console.error(`[Notificaciones API] ${fallbackMsg}:`, err && err.message ? err.message : err);
    return res.status(500).json({ error: fallbackMsg });
}

function registerNotificacionesRoutes(app, {
    notificacionesService,
    requireFunctionality,
    requirePermission
}) {
    if (!app || !notificacionesService || !requireFunctionality || !requirePermission) {
        throw new Error('Faltan dependencias requeridas para registrar rutas de notificaciones.');
    }

    const withAdmin = requireFunctionality('admin');
    const testLimiter = createTestEndpointLimiter();

    // 1. Estado seguro de proveedores (solo booleanos, sin secretos)
    app.get('/api/admin/notificaciones/estado-proveedores', withAdmin, requirePermission('notificaciones.read'), async (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            const estado = notificacionesService.getEstadoProveedores();
            return res.json({ success: true, proveedores: estado });
        } catch (err) {
            return handleRouteError(res, err, 'Error al consultar estado de proveedores.');
        }
    });

    // 2. Catálogo de eventos y matriz de canales (solo lectura y toggles, sin creación arbitraria)
    app.get('/api/admin/notificaciones/eventos', withAdmin, requirePermission('notificaciones.read'), async (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            const eventos = await notificacionesService.listarEventosMatriz();
            return res.json({ success: true, eventos });
        } catch (err) {
            return handleRouteError(res, err, 'Error al consultar el catálogo de eventos de notificaciones.');
        }
    });

    app.patch('/api/admin/notificaciones/eventos/:id/estado', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const { activo } = req.body || {};
            if (activo === undefined) {
                return res.status(400).json({ error: 'El campo activo es obligatorio.', code: 'INVALID_BODY' });
            }
            const result = await notificacionesService.actualizarEstadoEvento(req.params.id, Boolean(activo), req.userId);
            return res.json({ success: true, evento: result });
        } catch (err) {
            return handleRouteError(res, err, 'Error al actualizar el estado del evento.');
        }
    });

    app.patch('/api/admin/notificaciones/eventos/:id/canales/:canal', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const { activo } = req.body || {};
            if (activo === undefined) {
                return res.status(400).json({ error: 'El campo activo es obligatorio.', code: 'INVALID_BODY' });
            }
            const result = await notificacionesService.actualizarCanalEvento(
                req.params.id,
                req.params.canal,
                Boolean(activo),
                req.userId
            );
            return res.json({ success: true, configuracion: result });
        } catch (err) {
            return handleRouteError(res, err, 'Error al actualizar canal del evento.');
        }
    });

    // 3. Destinatarios y relación Evento <-> Destinatario
    app.get('/api/admin/notificaciones/destinatarios', withAdmin, requirePermission('notificaciones.read'), async (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            const destinatarios = await notificacionesService.listarDestinatarios({
                canal: req.query.canal || null,
                activo: req.query.activo !== undefined ? req.query.activo : null
            });
            return res.json({ success: true, destinatarios });
        } catch (err) {
            return handleRouteError(res, err, 'Error al listar destinatarios de notificaciones.');
        }
    });

    app.post('/api/admin/notificaciones/destinatarios', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const created = await notificacionesService.crearDestinatario(req.body || {}, req.userId);
            return res.status(201).json({ success: true, destinatario: created });
        } catch (err) {
            return handleRouteError(res, err, 'Error al registrar destinatario.');
        }
    });

    app.put('/api/admin/notificaciones/destinatarios/:id', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const updated = await notificacionesService.actualizarDestinatario(req.params.id, req.body || {}, req.userId);
            return res.json({ success: true, destinatario: updated });
        } catch (err) {
            return handleRouteError(res, err, 'Error al actualizar destinatario.');
        }
    });

    app.patch('/api/admin/notificaciones/destinatarios/:id/estado', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const { activo } = req.body || {};
            if (activo === undefined) {
                return res.status(400).json({ error: 'El campo activo es obligatorio.', code: 'INVALID_BODY' });
            }
            const result = await notificacionesService.actualizarEstadoDestinatario(req.params.id, Boolean(activo), req.userId);
            return res.json({ success: true, destinatario: result });
        } catch (err) {
            return handleRouteError(res, err, 'Error al cambiar estado del destinatario.');
        }
    });

    app.put('/api/admin/notificaciones/destinatarios/:id/eventos', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const { recibe_todos_eventos, evento_ids } = req.body || {};
            const result = await notificacionesService.guardarEventosDestinatario(
                req.params.id,
                {
                    recibe_todos_eventos: Boolean(recibe_todos_eventos),
                    evento_ids: Array.isArray(evento_ids) ? evento_ids : []
                },
                req.userId
            );
            return res.json({ success: true, suscripcion: result });
        } catch (err) {
            return handleRouteError(res, err, 'Error al guardar eventos del destinatario.');
        }
    });

    app.delete('/api/admin/notificaciones/destinatarios/:id', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const result = await notificacionesService.eliminarDestinatario(req.params.id);
            return res.json({ success: true, ...result });
        } catch (err) {
            return handleRouteError(res, err, 'Error al eliminar destinatario.');
        }
    });

    // 4. Plantillas y Mensajes
    app.get('/api/admin/notificaciones/plantillas', withAdmin, requirePermission('notificaciones.read'), async (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            const plantillas = await notificacionesService.listarPlantillas({
                eventoId: req.query.evento_id || null,
                canal: req.query.canal || null
            });
            return res.json({ success: true, plantillas });
        } catch (err) {
            return handleRouteError(res, err, 'Error al consultar plantillas de notificaciones.');
        }
    });

    app.put('/api/admin/notificaciones/plantillas/:eventoId/:canal', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const plantilla = await notificacionesService.guardarPlantilla(
                req.params.eventoId,
                req.params.canal,
                req.body || {},
                req.userId
            );
            return res.json({ success: true, plantilla });
        } catch (err) {
            return handleRouteError(res, err, 'Error al actualizar la plantilla.');
        }
    });

    // 5. Envío de prueba controlada (es_prueba = 1, respeta estado deshabilitado de WhatsApp/SMS)
    app.post('/api/admin/notificaciones/prueba', testLimiter, withAdmin, requirePermission('notificaciones.test'), async (req, res) => {
        try {
            const { canal, destinatario_id, destino, nombre_etiqueta, evento_codigo } = req.body || {};
            if (!canal) {
                return res.status(400).json({ error: 'Debes indicar el canal a probar.', code: 'INVALID_BODY' });
            }
            if (!destinatario_id && !destino) {
                return res.status(400).json({ error: 'Debes seleccionar un destinatario o ingresar un destino válido.', code: 'DESTINATION_REQUIRED' });
            }

            const resultado = await notificacionesService.enviarPrueba({
                canal,
                destinatarioId: destinatario_id ? parseInt(destinatario_id, 10) : null,
                destino: destino || null,
                nombreEtiqueta: nombre_etiqueta || 'Prueba manual',
                eventoCodigo: evento_codigo || null,
                usuarioId: req.userId
            });

            return res.json({
                success: true,
                resultado: {
                    ...resultado,
                    detail: sanitizeProviderDetail(resultado.detail, process.env)
                }
            });
        } catch (err) {
            if (err && !err.statusCode && /inválido|obligatorio|encontrado|pertenece/i.test(err.message)) {
                return res.status(400).json({ error: err.message, code: 'VALIDATION_ERROR' });
            }
            return handleRouteError(res, err, 'Error al ejecutar la prueba de notificación.');
        }
    });

    // 6. Auditoría / Historial
    app.get('/api/admin/notificaciones/historial', withAdmin, requirePermission('notificaciones.logs'), async (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            const historial = await notificacionesService.consultarHistorial({
                evento_codigo: req.query.evento_codigo || null,
                canal: req.query.canal || null,
                estado: req.query.estado || null,
                es_prueba: req.query.es_prueba !== undefined ? req.query.es_prueba : null,
                fecha_desde: req.query.fecha_desde || null,
                fecha_hasta: req.query.fecha_hasta || null,
                limit: req.query.limit || 50,
                offset: req.query.offset || 0
            });
            return res.json({ success: true, ...historial });
        } catch (err) {
            return handleRouteError(res, err, 'Error al consultar el historial de notificaciones.');
        }
    });

    app.delete('/api/admin/notificaciones/plantillas/:id', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const resultado = await notificacionesService.eliminarPlantillas([req.params.id], req.userId);
            return res.json({ success: true, ...resultado });
        } catch (err) {
            return handleRouteError(res, err, 'Error al eliminar la plantilla.');
        }
    });

    app.post('/api/admin/notificaciones/plantillas/eliminar-lote', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
            const resultado = await notificacionesService.eliminarPlantillas(ids, req.userId);
            return res.json({ success: true, ...resultado });
        } catch (err) {
            return handleRouteError(res, err, 'Error al eliminar plantillas seleccionadas.');
        }
    });

    app.delete('/api/admin/notificaciones/historial/:id', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const resultado = await notificacionesService.eliminarHistorialPruebas([req.params.id], req.userId);
            return res.json({ success: true, ...resultado });
        } catch (err) {
            return handleRouteError(res, err, 'Error al eliminar el registro de historial.');
        }
    });

    app.post('/api/admin/notificaciones/historial/eliminar-lote', withAdmin, requirePermission('notificaciones.update'), async (req, res) => {
        try {
            const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
            const resultado = await notificacionesService.eliminarHistorialPruebas(ids, req.userId);
            return res.json({ success: true, ...resultado });
        } catch (err) {
            return handleRouteError(res, err, 'Error al eliminar registros de historial seleccionados.');
        }
    });
}

module.exports = {
    registerNotificacionesRoutes
};
