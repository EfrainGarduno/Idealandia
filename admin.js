function broadcastRbacUpdate() {
    try {
        if (typeof BroadcastChannel !== 'undefined') {
            const bc = new BroadcastChannel('idealandia_rbac');
            bc.postMessage({ type: 'RBAC_UPDATE', timestamp: Date.now() });
            bc.close();
        }
    } catch (e) {
        console.error('Error broadcasting RBAC update:', e);
    }
}


function escapeHTML(str) {
    if (!str) return '';
    return String(str).replace(/[&<>'"]/g,
        tag => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            "'": '&#39;',
            '"': '&quot;'
        }[tag])
    );
}

/**
 * Crea un botón de acción homogéneo y accesible para las tablas administrativas.
 * @param {Object} options
 * @param {string} options.type - Tipo de acción (edit, delete, revoke, toggle-active, toggle-inactive, perms, default)
 * @param {string} options.icon - Clase de FontAwesome
 * @param {string} options.title - Texto descriptivo para tooltip y aria-label
 * @param {string} [options.srText] - Texto para lectores de pantalla y pruebas
 * @param {boolean} [options.disabled=false] - Si el botón debe estar deshabilitado
 * @param {string} [options.disabledTitle] - Tooltip alternativo para cuando está deshabilitado
 * @param {Function} [options.onClick] - Manejador de clic
 * @param {string} [options.className] - Clases adicionales
 * @returns {HTMLButtonElement}
 */
function createAdminActionButton({
    type = "default",
    icon,
    title,
    srText,
    disabled = false,
    disabledTitle,
    onClick,
    className = ""
}) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `admin-action-btn admin-action-btn--${type} ${className}`.trim();

    const finalTitle = disabled && disabledTitle ? disabledTitle : title;
    btn.title = finalTitle;
    btn.setAttribute("aria-label", finalTitle);

    const screenReaderLabel = srText || title;
    btn.innerHTML = `<i class="${icon}" aria-hidden="true"></i><span class="sr-only">${escapeHTML(screenReaderLabel)}</span>`;

    if (disabled) {
        btn.disabled = true;
        btn.classList.add("disabled");
        btn.style.cursor = "not-allowed";
    } else if (typeof onClick === "function") {
        btn.onclick = onClick;
    }

    return btn;
}

/**
 * Crea un contenedor agrupador para la barra compacta de acciones.
 * @returns {HTMLDivElement}
 */
function createAdminActionsGroup() {
    const group = document.createElement("div");
    group.className = "admin-actions-group";
    return group;
}

/**
 * Configura ordenamiento por columnas para una tabla administrativa.
 * Clic 1: Ascendente (↑)
 * Clic 2: Descendente (↓)
 * Clic 3: Restaura orden original
 * Excluye la columna "Acciones".
 */
function makeAdminTableSortable(table) {
    if (!table) return;
    if (table.classList.contains('simulador-table') || table.id === 'simulador-main-table' || table.closest('#servicios-financieras-view')) return;
    const thead = table.querySelector('thead');
    const tbody = table.querySelector('tbody');
    if (!thead || !tbody) return;

    // Snapshot current rows as original order if not already set or changed
    tbody._originalRows = Array.from(tbody.querySelectorAll('tr'));

    const ths = thead.querySelectorAll('th');
    ths.forEach((th, colIndex) => {
        const headerText = th.textContent.replace(/[⇅▲▼↑↓]/g, '').trim().toLowerCase();
        if (headerText === 'acciones' || th.dataset.noSort === 'true') {
            th.classList.remove('sortable-th');
            return;
        }

        th.classList.add('sortable-th');
        th.setAttribute('tabindex', '0');
        th.setAttribute('role', 'button');
        th.setAttribute('aria-label', `Ordenar por ${th.textContent.trim()}`);

        let indicator = th.querySelector('.sort-indicator');
        if (!indicator) {
            indicator = document.createElement('span');
            indicator.className = 'sort-indicator';
            indicator.innerHTML = ' <i class="fas fa-sort" aria-hidden="true"></i>';
            th.appendChild(indicator);
        }

        th.onclick = () => handleAdminTableSort(table, colIndex, th);
        th.onkeydown = (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                handleAdminTableSort(table, colIndex, th);
            }
        };
    });
}

function handleAdminTableSort(table, colIndex, activeTh) {
    const tbody = table.querySelector('tbody');
    if (!tbody) return;

    const currentRows = Array.from(tbody.querySelectorAll('tr'));
    if (!tbody._originalRows || tbody._originalRows.length !== currentRows.length) {
        tbody._originalRows = [...currentRows];
    }

    const currentDir = activeTh.dataset.sortDir || 'none';
    let newDir = 'asc';
    if (currentDir === 'asc') {
        newDir = 'desc';
    } else if (currentDir === 'desc') {
        newDir = 'none';
    }

    // Reset all headers in this table
    const allThs = table.querySelectorAll('thead th');
    allThs.forEach(th => {
        if (th !== activeTh) {
            delete th.dataset.sortDir;
            th.classList.remove('sort-asc', 'sort-desc');
            const ind = th.querySelector('.sort-indicator');
            if (ind) {
                ind.innerHTML = ' <i class="fas fa-sort" aria-hidden="true"></i>';
            }
        }
    });

    if (newDir === 'none') {
        delete activeTh.dataset.sortDir;
        activeTh.classList.remove('sort-asc', 'sort-desc');
        const ind = activeTh.querySelector('.sort-indicator');
        if (ind) {
            ind.innerHTML = ' <i class="fas fa-sort" aria-hidden="true"></i>';
        }

        // Restore original rows
        tbody.innerHTML = '';
        tbody._originalRows.forEach(row => tbody.appendChild(row));
        return;
    }

    activeTh.dataset.sortDir = newDir;
    activeTh.classList.remove('sort-asc', 'sort-desc');
    activeTh.classList.add(newDir === 'asc' ? 'sort-asc' : 'sort-desc');
    const ind = activeTh.querySelector('.sort-indicator');
    if (ind) {
        ind.innerHTML = newDir === 'asc' 
            ? ' <i class="fas fa-sort-up" aria-hidden="true"></i>' 
            : ' <i class="fas fa-sort-down" aria-hidden="true"></i>';
    }

    // Sort rows
    const sorted = [...currentRows];
    sorted.sort((rowA, rowB) => {
        const cellA = rowA.children[colIndex];
        const cellB = rowB.children[colIndex];
        const textA = (cellA ? cellA.textContent : '').trim();
        const textB = (cellB ? cellB.textContent : '').trim();

        // 1. Numeric compare
        const numA = Number(textA);
        const numB = Number(textB);
        if (!isNaN(numA) && !isNaN(numB) && textA !== '' && textB !== '') {
            return newDir === 'asc' ? numA - numB : numB - numA;
        }

        // 2. Date compare (e.g. 2026-11-05...)
        const datePattern = /^\d{4}-\d{2}-\d{2}/;
        if (datePattern.test(textA) && datePattern.test(textB)) {
            const timeA = new Date(textA).getTime();
            const timeB = new Date(textB).getTime();
            if (!isNaN(timeA) && !isNaN(timeB)) {
                return newDir === 'asc' ? timeA - timeB : timeB - timeA;
            }
        }

        // 3. String compare
        const comp = textA.localeCompare(textB, 'es', { numeric: true, sensitivity: 'base' });
        return newDir === 'asc' ? comp : -comp;
    });

    tbody.innerHTML = '';
    sorted.forEach(row => tbody.appendChild(row));
}

if (typeof window !== 'undefined') {
    window.makeAdminTableSortable = makeAdminTableSortable;
    window.handleAdminTableSort = handleAdminTableSort;
}


const STANDARD_UNAUTHORIZED_MESSAGE = 'Acceso no autorizado o vencido para esta funcionalidad.';

const ADMIN_TAB_PERMISSIONS = {
    'admin-usuarios': 'usuarios.read',
    'admin-roles': 'roles.read',
    'admin-permisos': 'permisos.read',
    'admin-funcionalidades': 'funcionalidades.read',
    'admin-menus': 'menus.read',
    'admin-accesos': 'admin.access',
    'admin-asociados': 'asociados.read',
    'admin-finanzas-instituciones': 'finanzas.read',
    'admin-finanzas-tasas': 'finanzas.read',
    'admin-finanzas-estrategias': 'finanzas.read'
};

const ADMIN_BLOCK_PERMISSIONS = {
    'admin-block-consola': ['usuarios.read', 'roles.read', 'permisos.read', 'funcionalidades.read', 'menus.read', 'admin.access', 'asociados.read'],
    'admin-block-planes': ['admin.access'],
    'admin-block-finanzas': ['finanzas.read'],
    'admin-block-contexto': ['contexto.read'],
    'admin-block-notificaciones': ['notificaciones.read', 'notificaciones.update', 'notificaciones.test', 'notificaciones.logs', 'notificaciones.gateway.read', 'notificaciones.gateway.manage']
};

const ADMIN_TAB_CONFIG = [
    { tabId: 'admin-usuarios', perm: 'usuarios.read', loadFn: () => loadUsuarios() },
    { tabId: 'admin-roles', perm: 'roles.read', loadFn: () => loadRoles() },
    { tabId: 'admin-permisos', perm: 'permisos.read', loadFn: () => loadPermisos() },
    { tabId: 'admin-funcionalidades', perm: 'funcionalidades.read', loadFn: () => loadFuncionalidades() },
    { tabId: 'admin-menus', perm: 'menus.read', loadFn: () => loadMenus() },
    { tabId: 'admin-accesos', perm: 'admin.access', loadFn: () => loadAccesos() },
    { tabId: 'admin-asociados', perm: 'asociados.read', loadFn: () => loadAsociados() },
    { tabId: 'admin-finanzas-instituciones', perm: 'finanzas.read', loadFn: () => loadFinanzasInstituciones() },
    { tabId: 'admin-finanzas-tasas', perm: 'finanzas.read', loadFn: () => loadFinanzasTasas() },
    { tabId: 'admin-finanzas-estrategias', perm: 'finanzas.read', loadFn: () => loadFinanzasEstrategias() }
];

function isUnauthorizedResponse(res, data) {
    if (!res) return false;
    if (res.status === 401 || res.status === 403) return true;
    if (data && (data.code === 'RBAC_PERMISSION_DENIED' || data.code === 'RBAC_ACCESS_DENIED' || data.code === 'AUTH_REQUIRED')) return true;
    if (data && typeof data.error === 'string' && (data.error.includes('Permiso denegado') || data.error.includes('Acceso no autorizado') || data.error.includes('se requiere '))) return true;
    return false;
}

function handleAdminError(res, data, defaultMsg = 'Error al procesar la solicitud.') {
    if (isUnauthorizedResponse(res, data)) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        else alert(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    const msg = (data && data.error) ? `Error: ${data.error}` : defaultMsg;
    if (window.showModal) window.showModal(msg);
    else alert(msg);
}

function clearAllAdminTables() {
    const tableIds = [
        'admin-usuarios-tbody', 'admin-roles-tbody', 'admin-permisos-tbody',
        'admin-funcionalidades-tbody', 'admin-menus-tbody', 'admin-accesos-tbody',
        'admin-asociados-tbody', 'admin-contexto-tbody', 'admin-finanzas-instituciones-tbody',
        'admin-finanzas-estrategias-tbody',
        'admin-pensiones-tbody', 'admin-pensiones-historial-tbody', 'admin-pensiones-syncs-tbody',
        'admin-notif-eventos-tbody', 'admin-notif-destinatarios-tbody', 'admin-notif-plantillas-tbody', 'admin-notif-historial-tbody'
    ];
    tableIds.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.innerHTML = '';
    });
}

let isSyncingAdminTabs = false;
async function syncAdminTabsAndPermissions() {
    if (isSyncingAdminTabs) return;
    isSyncingAdminTabs = true;
    try {
        clearAllAdminTables();

        let perms = [];
        try {
            const res = await fetch('/api/admin/mis-permisos', { cache: 'no-store' });
            if (!res.ok) {
                window.userAdminPermissions = new Set();
                const adminSection = document.getElementById('admin');
                if (adminSection) adminSection.style.display = 'none';
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
                const inicioLink = document.querySelector('a[data-section="inicio"]');
                if (inicioLink) inicioLink.click();
                return;
            }
            const data = await res.json();
            perms = Array.isArray(data.permisos) ? data.permisos : [];
        } catch (fetchErr) {
            console.error('Error fetching mis-permisos:', fetchErr);
            window.userAdminPermissions = new Set();
            return;
        }

        window.userAdminPermissions = new Set(perms);

        // 1. Sincronizar visibilidad de botones de bloques principales en .admin-main-nav
        const consolaPerms = ['usuarios.read', 'roles.read', 'permisos.read', 'funcionalidades.read', 'menus.read', 'admin.access', 'asociados.read'];
        const hasConsolaAccess = consolaPerms.some(p => window.userAdminPermissions.has(p));
        const hasFinanzasAccess = window.userAdminPermissions.has('finanzas.read');
        const hasContextoAccess = window.userAdminPermissions.has('contexto.read');
        const hasPensionesAccess = window.userAdminPermissions.has('asesoria_pensiones.read') || window.userAdminPermissions.has('asesoria_pensiones.update');
        const hasNotifAccess = ['notificaciones.read', 'notificaciones.update', 'notificaciones.test', 'notificaciones.logs', 'notificaciones.gateway.read', 'notificaciones.gateway.manage'].some(p => window.userAdminPermissions.has(p));

        const btnConsola = document.querySelector('.admin-nav-block-btn[data-block="admin-block-consola"]');
        const btnPlanes = document.querySelector('.admin-nav-block-btn[data-block="admin-block-planes"]');
        const btnFinanzas = document.querySelector('.admin-nav-block-btn[data-block="admin-block-finanzas"]');
        const btnContexto = document.querySelector('.admin-nav-block-btn[data-block="admin-block-contexto"]');
        const btnPensiones = document.querySelector('.admin-nav-block-btn[data-block="admin-block-pensiones"]');
        const btnNotificaciones = document.querySelector('.admin-nav-block-btn[data-block="admin-block-notificaciones"]');

        if (btnConsola) {
            btnConsola.style.display = hasConsolaAccess ? 'inline-flex' : 'none';
            if (!hasConsolaAccess) btnConsola.classList.remove('active');
        }
        if (btnPlanes) {
            btnPlanes.style.display = hasConsolaAccess ? 'inline-flex' : 'none';
        }
        if (btnFinanzas) {
            btnFinanzas.style.display = hasFinanzasAccess ? 'inline-flex' : 'none';
            if (!hasFinanzasAccess) btnFinanzas.classList.remove('active');
        }
        if (btnContexto) {
            btnContexto.style.display = hasContextoAccess ? 'inline-flex' : 'none';
            if (!hasContextoAccess) btnContexto.classList.remove('active');
        }
        if (btnPensiones) {
            btnPensiones.style.display = hasPensionesAccess ? 'inline-flex' : 'none';
            if (!hasPensionesAccess) btnPensiones.classList.remove('active');
        }
        if (btnNotificaciones) {
            btnNotificaciones.style.display = hasNotifAccess ? 'inline-flex' : 'none';
            if (!hasNotifAccess) btnNotificaciones.classList.remove('active');
        }

        // Si el usuario no tiene permisos para ningún módulo administrativo:
        if (!hasConsolaAccess && !hasFinanzasAccess && !hasContextoAccess && !hasPensionesAccess && !hasNotifAccess) {
            const adminSection = document.getElementById('admin');
            if (adminSection) adminSection.style.display = 'none';
            if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            const inicioLink = document.querySelector('a[data-section="inicio"]');
            if (inicioLink) inicioLink.click();
            return;
        }

        // Determinar qué bloque principal debe estar activo
        let activeBlockBtn = document.querySelector('.admin-nav-block-btn.active');
        if (activeBlockBtn && activeBlockBtn.style.display === 'none') {
            activeBlockBtn.classList.remove('active');
            activeBlockBtn = null;
        }

        if (!activeBlockBtn) {
            if (hasConsolaAccess && btnConsola) activeBlockBtn = btnConsola;
            else if (hasPensionesAccess && btnPensiones) activeBlockBtn = btnPensiones;
            else if (hasContextoAccess && btnContexto) activeBlockBtn = btnContexto;
            else if (hasFinanzasAccess && btnFinanzas) activeBlockBtn = btnFinanzas;
            else if (hasNotifAccess && btnNotificaciones) activeBlockBtn = btnNotificaciones;
        }

        const blockBtns = document.querySelectorAll('.admin-nav-block-btn');
        const blocks = document.querySelectorAll('.admin-main-block');
        blockBtns.forEach(b => {
            b.classList.remove('active');
            b.style.background = '#f8fafc';
            b.style.color = '#475569';
            b.style.border = '1px solid #cbd5e1';
        });
        blocks.forEach(bl => bl.style.display = 'none');

        let activeBlockId = null;
        if (activeBlockBtn) {
            activeBlockBtn.classList.add('active');
            activeBlockBtn.style.background = '#2563eb';
            activeBlockBtn.style.color = '#ffffff';
            activeBlockBtn.style.border = 'none';
            activeBlockId = activeBlockBtn.getAttribute('data-block');
            const activeBlockEl = document.getElementById(activeBlockId);
            if (activeBlockEl) activeBlockEl.style.display = 'block';

            if (activeBlockId === 'admin-block-contexto') {
                await loadAiContexto();
            } else if (activeBlockId === 'admin-block-finanzas') {
                const subtabActiva = document.querySelector('.admin-finanzas-subtab-btn.active');
                const targetSubtab = subtabActiva ? subtabActiva.getAttribute('data-finanzastab') : 'admin-finanzas-instituciones';
                if (targetSubtab === 'admin-finanzas-instituciones') await loadFinanzasInstituciones();
                else if (targetSubtab === 'admin-finanzas-tasas') await loadFinanzasTasas();
                else if (targetSubtab === 'admin-finanzas-estrategias') await loadFinanzasEstrategias();
            } else if (activeBlockId === 'admin-block-pensiones') {
                const subtabActiva = document.querySelector('.admin-pensiones-subtab-btn.active');
                const targetSubtab = subtabActiva ? subtabActiva.getAttribute('data-pensionestab') : 'admin-pensiones-catalogo';
                if (targetSubtab === 'admin-pensiones-catalogo') await loadPensionesIndicadores();
                else if (targetSubtab === 'admin-pensiones-historial') await loadPensionesHistorial();
                else if (targetSubtab === 'admin-pensiones-syncs') await loadPensionesSyncs();
            } else if (activeBlockId === 'admin-block-notificaciones') {
                if (typeof loadNotificacionesActiveSubtab === 'function') {
                    await loadNotificacionesActiveSubtab();
                }
            }
        }

        // 2. Sincronizar pestañas internas de Consola
        const tabBtns = document.querySelectorAll('#admin-block-consola .admin-tab-btn');
        const tabContents = document.querySelectorAll('#admin-block-consola .admin-tab-content');

        let firstAuthorizedConsolaItem = null;

        ADMIN_TAB_CONFIG.forEach(item => {
            const btn = document.querySelector(`.admin-tab-btn[data-tab="${item.tabId}"]`);
            const content = document.getElementById(item.tabId);
            const isAuth = window.userAdminPermissions.has(item.perm);

            if (isAuth && !firstAuthorizedConsolaItem && item.tabId.startsWith('admin-') && !item.tabId.startsWith('admin-finanzas')) {
                firstAuthorizedConsolaItem = item;
            }

            if (btn) {
                if (isAuth) {
                    btn.style.display = '';
                    btn.removeAttribute('disabled');
                } else {
                    btn.style.display = 'none';
                    btn.setAttribute('disabled', 'true');
                    btn.classList.remove('active');
                }
            }
            if (content) {
                if (!isAuth) {
                    content.classList.remove('active');
                    content.style.display = 'none';
                }
            }
        });

        if (activeBlockId === 'admin-block-consola' && firstAuthorizedConsolaItem) {
            const currentActiveBtn = document.querySelector('#admin-block-consola .admin-tab-btn.active');
            const currentTabId = currentActiveBtn ? currentActiveBtn.getAttribute('data-tab') : null;
            let selectedItem = null;
            if (currentTabId && window.userAdminPermissions.has(ADMIN_TAB_PERMISSIONS[currentTabId])) {
                selectedItem = ADMIN_TAB_CONFIG.find(item => item.tabId === currentTabId);
            }

            if (!selectedItem) {
                selectedItem = firstAuthorizedConsolaItem;
            }

            tabBtns.forEach(b => b.classList.remove('active'));
            tabContents.forEach(c => {
                c.classList.remove('active');
                c.style.display = 'none';
            });

            const activeBtn = document.querySelector(`.admin-tab-btn[data-tab="${selectedItem.tabId}"]`);
            const activeContent = document.getElementById(selectedItem.tabId);
            if (activeBtn) activeBtn.classList.add('active');
            if (activeContent) {
                activeContent.classList.add('active');
                activeContent.style.display = '';
            }

            await selectedItem.loadFn();
        }

    } finally {
        isSyncingAdminTabs = false;
    }
}

if (typeof window !== 'undefined') {
    window.STANDARD_UNAUTHORIZED_MESSAGE = STANDARD_UNAUTHORIZED_MESSAGE;
    window.ADMIN_TAB_PERMISSIONS = ADMIN_TAB_PERMISSIONS;
    window.clearAllAdminTables = clearAllAdminTables;
    window.syncAdminTabsAndPermissions = syncAdminTabsAndPermissions;
    window.handleAdminError = handleAdminError;
    window.isUnauthorizedResponse = isUnauthorizedResponse;
    window.initAdminTabs = initAdminTabs;
}

function initAdminTabs() {
    document.querySelectorAll('.admin-table').forEach(makeAdminTableSortable);
    if (typeof initAdminBlocks === 'function') initAdminBlocks();
    const adminSection = document.getElementById('admin');

    // Setup tabs
    const tabBtns = document.querySelectorAll('.admin-tab-btn');
    const tabContents = document.querySelectorAll('.admin-tab-content');

    tabBtns.forEach(btn => {
        if (btn.dataset.configured) return;
        btn.dataset.configured = 'true';
        btn.addEventListener('click', (e) => {
            const targetId = btn.getAttribute('data-tab');
            const requiredPerm = ADMIN_TAB_PERMISSIONS[targetId];

            if (window.userAdminPermissions && !window.userAdminPermissions.has(requiredPerm)) {
                e.preventDefault();
                e.stopPropagation();
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
                else if (typeof showModal === 'function') showModal(STANDARD_UNAUTHORIZED_MESSAGE);
                return;
            }

            tabBtns.forEach(b => b.classList.remove('active'));
            tabContents.forEach(c => {
                c.classList.remove('active');
                c.style.display = 'none';
            });

            btn.classList.add('active');
            const targetContent = document.getElementById(targetId);
            if (targetContent) {
                targetContent.classList.add('active');
                targetContent.style.display = '';
            }

            // Load data when tab is clicked
            if (targetId === 'admin-usuarios') loadUsuarios();
            if (targetId === 'admin-roles') loadRoles();
            if (targetId === 'admin-permisos') loadPermisos();
            if (targetId === 'admin-funcionalidades') loadFuncionalidades();
            if (targetId === 'admin-accesos') loadAccesos();
            if (targetId === 'admin-menus') loadMenus();
            if (targetId === 'admin-asociados') loadAsociados();
            if (targetId === 'admin-contexto') loadAiContexto();
            if (targetId === 'admin-finanzas-instituciones') loadFinanzasInstituciones();
            if (targetId === 'admin-finanzas-tasas') loadFinanzasTasas();
        });
    });

    // We need to load initial tab data when the admin section becomes visible
    const observer = new MutationObserver((mutations) => {
        mutations.forEach((mutation) => {
            if (mutation.type === 'attributes' && mutation.attributeName === 'style') {
                if (adminSection.style.display === 'flex' || adminSection.style.display === 'block') {
                    syncAdminTabsAndPermissions();
                } else if (adminSection.style.display === 'none') {
                    clearAllAdminTables();
                }
            }
        });
    });

    if (adminSection && !adminSection.dataset.observed) {
        adminSection.dataset.observed = 'true';
        observer.observe(adminSection, { attributes: true });
    }
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initAdminTabs);
    } else {
        initAdminTabs();
    }
}

async function loadUsuarios() {
    const tbody = document.getElementById('admin-usuarios-tbody');
    if (tbody) tbody.innerHTML = '';

    if (window.userAdminPermissions && !window.userAdminPermissions.has('usuarios.read')) {
        return;
    }

    try {
        const response = await fetch('/api/admin/usuarios');
        if (response.status === 401 || response.status === 403) {
            if (tbody) tbody.innerHTML = '';
            if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            return;
        }
        if (!response.ok) {
            if (tbody) tbody.innerHTML = '';
            const errData = await response.json().catch(() => ({}));
            if (isUnauthorizedResponse(response, errData)) {
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            } else {
                if (window.showModal) window.showModal('Error al cargar usuarios.');
            }
            return;
        }
        const usuarios = await response.json();
        if (tbody) tbody.innerHTML = '';

        for (const u of usuarios) {
            const tr = document.createElement('tr');

            // id
            let td = document.createElement('td'); td.textContent = u.id; tr.appendChild(td);
            // usuario
            td = document.createElement('td'); td.textContent = u.usuario; tr.appendChild(td);
            // nombre
            td = document.createElement('td'); td.textContent = u.nombre; tr.appendChild(td);
            // telefono
            td = document.createElement('td'); td.textContent = u.telefono || ''; tr.appendChild(td);
            // email
            td = document.createElement('td'); td.textContent = u.email; tr.appendChild(td);

            // Roles (fetch explicitly)
            td = document.createElement('td');
            const rolesBtn = document.createElement('button');
            rolesBtn.type = 'button';
            rolesBtn.className = 'admin-pill-btn';
            rolesBtn.title = `Gestionar roles de ${escapeHTML(u.usuario)}`;
            rolesBtn.innerHTML = `<i class="fas fa-user-shield" aria-hidden="true"></i><span>Roles</span>`;
            rolesBtn.onclick = () => showEditRolesModal(u.id, u.usuario);
            td.appendChild(rolesBtn);
            tr.appendChild(td);

            // Estatus
            td = document.createElement('td');
            let statusHtml = '';
            if (u.es_asociado) {
                if (u.activo) {
                    statusHtml = '<span class="user-status-badge badge-asoc-activo"><i class="fas fa-user-check"></i> Asociado autorizado</span>';
                } else if (u.solicitud_asociado_estatus === 'rechazado') {
                    statusHtml = '<span class="user-status-badge badge-asoc-rechazado"><i class="fas fa-times-circle"></i> Asociado inactivo</span>';
                } else {
                    statusHtml = '<span class="user-status-badge badge-asoc-inactivo"><i class="fas fa-user-clock"></i> Asociado inactivo</span>';
                }
            } else {
                if (u.activo) {
                    statusHtml = '<span class="user-status-badge badge-user-activo"><i class="fas fa-check-circle"></i> Usuario activo</span>';
                } else {
                    statusHtml = '<span class="user-status-badge badge-user-inactivo"><i class="fas fa-ban"></i> Usuario inactivo</span>';
                }
            }
            td.innerHTML = statusHtml;
            tr.appendChild(td);

            // Acciones
            td = document.createElement('td');
            td.className = 'admin-actions-cell';
            const actionsGroup = createAdminActionsGroup();

            const canUpdateUser = !window.userAdminPermissions || window.userAdminPermissions.has('usuarios.update');
            const canDeleteUser = !window.userAdminPermissions || window.userAdminPermissions.has('usuarios.delete');
            const isSelf = (window.currentUser && window.currentUser.id === u.id);

            const editBtn = createAdminActionButton({
                type: 'edit',
                icon: 'fas fa-pen',
                title: 'Editar usuario',
                srText: 'Editar',
                disabled: !canUpdateUser,
                disabledTitle: 'No tienes permiso para modificar usuarios.',
                onClick: () => showEditUsuarioModal(u)
            });
            actionsGroup.appendChild(editBtn);

            // Botón dinámico Activar / Inactivar
            const isActivo = Boolean(u.activo);
            const toggleBtn = createAdminActionButton({
                type: isActivo ? 'inactivate' : 'activate',
                icon: isActivo ? 'fas fa-user-slash' : 'fas fa-user-check',
                title: isActivo ? 'Inactivar usuario' : 'Activar usuario',
                srText: isActivo ? 'Inactivar' : 'Activar',
                disabled: !canUpdateUser || (isActivo && isSelf),
                disabledTitle: (isActivo && isSelf)
                    ? 'No puedes inactivar tu propia cuenta mientras mantienes la sesión activa.'
                    : (!canUpdateUser ? 'No tienes permiso para modificar usuarios.' : undefined),
                onClick: () => toggleUsuarioEstado(u)
            });
            actionsGroup.appendChild(toggleBtn);

            const deleteBtn = createAdminActionButton({
                type: 'delete',
                icon: 'fas fa-trash-can',
                title: 'Eliminar usuario',
                srText: 'Eliminar',
                disabled: !canDeleteUser || isSelf,
                disabledTitle: isSelf ? 'No puedes eliminar tu propio usuario.' : (!canDeleteUser ? 'No tienes permiso para eliminar usuarios.' : undefined),
                onClick: async () => {
                    const confirmed = await window.showConfirm(`¿Estás seguro de que deseas eliminar al usuario ${u.usuario}?`);
                    if (confirmed) {
                        try {
                            const res = await fetch(`/api/admin/usuarios/${u.id}`, { method: 'DELETE' });
                            const data = await res.json();
                            if (res.ok) {
                                window.showModal('Usuario eliminado exitosamente.');
                                loadUsuarios();
                            } else {
                                handleAdminError(res, data, 'Error al eliminar usuario.');
                            }
                        } catch (e) {
                            console.error(e);
                            window.showModal('Error al eliminar usuario.');
                        }
                    }
                }
            });
            actionsGroup.appendChild(deleteBtn);
            td.appendChild(actionsGroup);

            tr.appendChild(td);

            tbody.appendChild(tr);
        }
        makeAdminTableSortable(tbody.closest('table'));
    } catch (error) {
        console.error(error);
        if (tbody) tbody.innerHTML = '';
        if (window.showModal) window.showModal('Error al cargar usuarios.');
    }
}

async function loadRoles() {
    const tbody = document.getElementById('admin-roles-tbody');
    if (tbody) tbody.innerHTML = '';

    if (window.userAdminPermissions && !window.userAdminPermissions.has('roles.read')) {
        return;
    }

    try {
        const response = await fetch('/api/admin/roles');
        if (response.status === 401 || response.status === 403) {
            if (tbody) tbody.innerHTML = '';
            if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            return;
        }
        if (!response.ok) {
            if (tbody) tbody.innerHTML = '';
            const errData = await response.json().catch(() => ({}));
            if (isUnauthorizedResponse(response, errData)) {
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            } else {
                if (window.showModal) window.showModal('Error al cargar roles.');
            }
            return;
        }
        const roles = await response.json();
        if (tbody) tbody.innerHTML = '';

        for (const r of roles) {
            const tr = document.createElement('tr');

            // id
            let td = document.createElement('td'); td.textContent = r.id; tr.appendChild(td);
            // nombre
            td = document.createElement('td'); td.textContent = r.nombre; tr.appendChild(td);
            // descripcion
            td = document.createElement('td'); td.textContent = r.descripcion; tr.appendChild(td);
            // activo
            td = document.createElement('td'); td.textContent = r.activo ? 'Sí' : 'No'; tr.appendChild(td);

            // Permisos (fetch explicitly)
            td = document.createElement('td');
            const permBtn = document.createElement('button');
            permBtn.type = 'button';
            permBtn.className = 'admin-pill-btn';
            permBtn.title = `Gestionar permisos del rol ${escapeHTML(r.nombre)}`;
            permBtn.innerHTML = `<i class="fas fa-shield-alt" aria-hidden="true"></i><span>Permisos</span>`;
            permBtn.onclick = () => showEditPermisosModal(r.id, r.nombre);
            td.appendChild(permBtn);
            tr.appendChild(td);

            // Acciones
            td = document.createElement('td');
            td.className = 'admin-actions-cell';
            const actionsGroup = createAdminActionsGroup();

            const editBtn = createAdminActionButton({
                type: 'edit',
                icon: 'fas fa-pen',
                title: 'Editar rol',
                srText: 'Editar',
                onClick: () => showEditRolModal(r)
            });
            actionsGroup.appendChild(editBtn);

            const deleteBtn = createAdminActionButton({
                type: 'delete',
                icon: 'fas fa-trash-can',
                title: 'Eliminar rol',
                srText: 'Eliminar',
                onClick: () => showDeleteRolModal(r)
            });
            actionsGroup.appendChild(deleteBtn);
            td.appendChild(actionsGroup);

            tr.appendChild(td);

            tbody.appendChild(tr);
        }
        makeAdminTableSortable(tbody.closest('table'));
    } catch (error) {
        console.error(error);
        if (tbody) tbody.innerHTML = '';
        if (window.showModal) window.showModal('Error al cargar roles.');
    }
}

async function loadPermisos() {
    const tbody = document.getElementById('admin-permisos-tbody');
    if (tbody) tbody.innerHTML = '';

    if (window.userAdminPermissions && !window.userAdminPermissions.has('permisos.read')) {
        return;
    }

    try {
        const response = await fetch('/api/admin/permisos');
        if (response.status === 401 || response.status === 403) {
            if (tbody) tbody.innerHTML = '';
            if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            return;
        }
        if (!response.ok) {
            if (tbody) tbody.innerHTML = '';
            const errData = await response.json().catch(() => ({}));
            if (isUnauthorizedResponse(response, errData)) {
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            } else {
                if (window.showModal) window.showModal('Error al cargar permisos.');
            }
            return;
        }
        const permisos = await response.json();
        if (tbody) tbody.innerHTML = '';

        for (const p of permisos) {
            const tr = document.createElement('tr');

            let td = document.createElement('td'); td.textContent = p.id; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = p.codigo; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = p.nombre; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = p.descripcion; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = p.activo ? 'Sí' : 'No'; tr.appendChild(td);

            td = document.createElement('td');
            td.className = 'admin-actions-cell';
            const actionsGroup = createAdminActionsGroup();

            const editBtn = createAdminActionButton({
                type: 'edit',
                icon: 'fas fa-pen',
                title: 'Editar permiso',
                srText: 'Editar',
                onClick: () => showEditPermisoModal(p)
            });
            actionsGroup.appendChild(editBtn);

            const deleteBtn = createAdminActionButton({
                type: 'delete',
                icon: 'fas fa-trash-can',
                title: 'Eliminar permiso',
                srText: 'Eliminar',
                onClick: () => showDeletePermisoModal(p)
            });
            actionsGroup.appendChild(deleteBtn);
            td.appendChild(actionsGroup);

            tr.appendChild(td);

            tbody.appendChild(tr);
        }
        makeAdminTableSortable(tbody.closest('table'));
    } catch (error) {
        console.error(error);
        if (tbody) tbody.innerHTML = '';
        if (window.showModal) window.showModal('Error al cargar permisos.');
    }
}



let currentAccesoPermisosList = [];

async function renderFunctionalityPermissionsSection(container, funcId, selectedPermisoIds = []) {
    if (!container) return;
    if (!funcId) {
        container.innerHTML = '';
        container.style.display = 'none';
        currentAccesoPermisosList = [];
        return;
    }

    container.style.display = 'block';
    container.innerHTML = '<div style="padding: 10px; color: #666; font-size: 0.9em;"><i class="fas fa-spinner fa-spin" style="margin-right: 6px;"></i>Cargando permisos de la funcionalidad...</div>';

    try {
        const res = await fetch(`/api/admin/funcionalidades/${funcId}/permisos`);
        if (!res.ok) throw new Error('Error al cargar permisos');
        const permisos = await res.json();
        currentAccesoPermisosList = permisos;

        if (!permisos || permisos.length === 0) {
            container.innerHTML = `
                <div style="margin-top: 10px; margin-bottom: 12px;">
                    <label style="font-weight: 600; font-size: 0.9em; display: block; margin-bottom: 4px;">Permisos de la funcionalidad:</label>
                    <div class="acceso-perms-empty-msg" style="padding: 10px 12px; border: 1px dashed #d0d7de; border-radius: 6px; background: #fafafa; color: #666; font-style: italic; font-size: 0.88em;">
                        Esta funcionalidad no tiene permisos específicos configurados.
                    </div>
                </div>
            `;
            return;
        }

        let html = `
            <div style="margin-top: 10px; margin-bottom: 12px;">
                <label style="font-weight: 600; font-size: 0.9em; display: block; margin-bottom: 6px;">Permisos de la funcionalidad:</label>
                <div style="display: flex; gap: 8px; margin-bottom: 8px; align-items: center;">
                    <div style="position: relative; flex-grow: 1;">
                        <input type="text" id="filter-acceso-perms" class="form-input" placeholder="Filtrar permisos..." style="width: 100%; box-sizing: border-box; padding-right: 25px; margin-bottom: 0;">
                        <span id="clear-filter-acceso-perms" style="position: absolute; right: 8px; top: 50%; transform: translateY(-50%); cursor: pointer; color: #888; display: none; font-size: 16px;">&times;</span>
                    </div>
                    <label style="display: inline-flex; align-items: center; gap: 6px; cursor: pointer; user-select: none; font-weight: 600; padding: 6px 10px; border-radius: 4px; background: #eef2f7; border: 1px solid #d0d7de; font-size: 0.9em;">
                        <input type="checkbox" id="cb-select-all-acceso-perms">
                        <span>Todo</span>
                    </label>
                </div>
                <div id="acceso-perms-list-container" style="max-height: 180px; overflow-y: auto; border: 1px solid #e0e0e0; border-radius: 6px; padding: 8px; background: #fafafa;">
        `;

        const selectedSet = new Set(
            (selectedPermisoIds || []).map(id => typeof id === 'object' ? Number(id.id) : Number(id)).filter(n => !isNaN(n))
        );

        permisos.forEach(p => {
            const isChecked = selectedSet.has(Number(p.id)) ? 'checked' : '';
            html += `
                <div class="acceso-perm-item-row" data-perm-id="${p.id}" data-perm-nombre="${escapeHTML(p.nombre).toLowerCase()}" data-perm-codigo="${escapeHTML(p.codigo).toLowerCase()}" style="padding: 4px 6px; display: flex; align-items: center; gap: 8px; border-bottom: 1px solid #f0f0f0;">
                    <input type="checkbox" class="acceso-perm-checkbox" id="acceso-perm-cb-${p.id}" value="${p.id}" ${isChecked} style="cursor: pointer;">
                    <label for="acceso-perm-cb-${p.id}" style="cursor: pointer; font-size: 0.9em; display: flex; flex-direction: column; margin: 0;">
                        <span style="font-weight: 500;">${escapeHTML(p.nombre)} <code style="font-size: 0.85em; color: #57606a;">(${escapeHTML(p.codigo)})</code></span>
                        ${p.descripcion ? `<span style="font-size: 0.78em; color: #6e7781;">${escapeHTML(p.descripcion)}</span>` : ''}
                    </label>
                </div>
            `;
        });

        html += `
                    <div id="acceso-perms-filter-empty" style="display: none; padding: 8px; color: #888; font-style: italic; text-align: center; font-size: 0.85em;">
                        No se encontraron permisos coincidentes.
                    </div>
                </div>
            </div>
        `;

        container.innerHTML = html;

        // Tri-state and filter logic
        const filterInput = container.querySelector('#filter-acceso-perms');
        const clearFilterBtn = container.querySelector('#clear-filter-acceso-perms');
        const selectAllCb = container.querySelector('#cb-select-all-acceso-perms');
        const listContainer = container.querySelector('#acceso-perms-list-container');
        const filterEmpty = container.querySelector('#acceso-perms-filter-empty');
        const rows = Array.from(listContainer.querySelectorAll('.acceso-perm-item-row'));

        function updateSelectAllState() {
            const visibleRows = rows.filter(r => r.style.display !== 'none');
            if (visibleRows.length === 0) {
                selectAllCb.checked = false;
                selectAllCb.indeterminate = false;
                if (filterEmpty) filterEmpty.style.display = 'block';
                return;
            }
            if (filterEmpty) filterEmpty.style.display = 'none';

            const visibleCheckboxes = visibleRows.map(r => r.querySelector('.acceso-perm-checkbox'));
            const checkedCount = visibleCheckboxes.filter(cb => cb && cb.checked).length;

            if (checkedCount === 0) {
                selectAllCb.checked = false;
                selectAllCb.indeterminate = false;
            } else if (checkedCount === visibleCheckboxes.length) {
                selectAllCb.checked = true;
                selectAllCb.indeterminate = false;
            } else {
                selectAllCb.checked = false;
                selectAllCb.indeterminate = true;
            }
        }

        selectAllCb.onclick = () => {
            const targetState = selectAllCb.checked;
            const visibleRows = rows.filter(r => r.style.display !== 'none');
            visibleRows.forEach(r => {
                const cb = r.querySelector('.acceso-perm-checkbox');
                if (cb) cb.checked = targetState;
            });
            selectAllCb.indeterminate = false;
            updateSelectAllState();
        };

        rows.forEach(r => {
            const cb = r.querySelector('.acceso-perm-checkbox');
            if (cb) cb.addEventListener('change', updateSelectAllState);
        });

        function applyFilter() {
            const term = filterInput.value.trim().toLowerCase();
            clearFilterBtn.style.display = term ? 'block' : 'none';
            rows.forEach(r => {
                const nombre = r.getAttribute('data-perm-nombre') || '';
                const codigo = r.getAttribute('data-perm-codigo') || '';
                const match = !term || nombre.includes(term) || codigo.includes(term);
                r.style.display = match ? 'flex' : 'none';
            });
            updateSelectAllState();
        }

        filterInput.addEventListener('input', applyFilter);
        clearFilterBtn.onclick = () => {
            filterInput.value = '';
            applyFilter();
            filterInput.focus();
        };

        updateSelectAllState();
    } catch (err) {
        console.error('Error rendering functionality permissions:', err);
        container.innerHTML = '<div style="color: #c00; font-size: 0.85em; padding: 6px;">Error al cargar los permisos de la funcionalidad.</div>';
    }
}

async function loadAccesos() {
    const tbody = document.getElementById('admin-accesos-tbody');
    if (tbody) tbody.innerHTML = '';

    if (window.userAdminPermissions && !window.userAdminPermissions.has('admin.access')) {
        return;
    }

    try {
        const response = await fetch('/api/admin/accesos');
        if (response.status === 401 || response.status === 403) {
            if (tbody) tbody.innerHTML = '';
            if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            return;
        }
        if (!response.ok) {
            if (tbody) tbody.innerHTML = '';
            const errData = await response.json().catch(() => ({}));
            if (isUnauthorizedResponse(response, errData)) {
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            } else {
                if (window.showModal) window.showModal('Error al cargar accesos.');
            }
            return;
        }
        const accesos = await response.json();
        if (tbody) tbody.innerHTML = '';

        if (accesos.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 10;
            td.textContent = 'No hay accesos temporales asignados o encontrados.';
            td.style.textAlign = 'center';
            tr.appendChild(td);
            tbody.appendChild(tr);
        }

        for (const a of accesos) {
            const tr = document.createElement('tr');

            let td = document.createElement('td'); td.textContent = a.id; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = a.usuario_nombre; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = a.funcionalidad_nombre; tr.appendChild(td);

            // Permisos asignados
            td = document.createElement('td');
            if (Array.isArray(a.permisos) && a.permisos.length > 0) {
                const badgesDiv = document.createElement('div');
                badgesDiv.style.display = 'flex';
                badgesDiv.style.flexWrap = 'wrap';
                badgesDiv.style.gap = '4px';
                a.permisos.forEach(p => {
                    const span = document.createElement('span');
                    span.className = 'admin-pill-badge';
                    span.textContent = p.codigo || p.nombre || p;
                    span.title = p.nombre || p.descripcion || '';
                    badgesDiv.appendChild(span);
                });
                td.appendChild(badgesDiv);
            } else {
                const emptySpan = document.createElement('span');
                emptySpan.style.color = '#888';
                emptySpan.style.fontSize = '0.85em';
                emptySpan.textContent = 'Sin permisos específicos';
                td.appendChild(emptySpan);
            }
            tr.appendChild(td);

            td = document.createElement('td'); td.textContent = a.tipo_acceso; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = a.fecha_inicio ? new Date(a.fecha_inicio).toLocaleString() : 'N/A'; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = a.fecha_fin ? new Date(a.fecha_fin).toLocaleString() : 'N/A'; tr.appendChild(td);

            let computedEstado = a.estado;
            if (computedEstado === 'activo' && a.tipo_acceso === 'temporal') {
                const now = new Date();
                if (a.fecha_inicio && new Date(a.fecha_inicio) > now) {
                    computedEstado = 'programado';
                } else if (a.fecha_fin && new Date(a.fecha_fin) < now) {
                    computedEstado = 'expirado';
                }
            }
            td = document.createElement('td');
            td.textContent = computedEstado;

            // Highlight specific statuses for better UX
            if (computedEstado === 'programado') td.style.color = '#FFA500';
            if (computedEstado === 'expirado') td.style.color = '#808080';
            if (computedEstado === 'revocado') td.style.color = '#FF0000';

            tr.appendChild(td);

            td = document.createElement('td'); td.textContent = a.asignado_por_nombre || 'N/A'; tr.appendChild(td);

            td = document.createElement('td');
            td.className = 'admin-actions-cell';
            const actionsGroup = createAdminActionsGroup();

            const isRevocado = a.estado === 'revocado';
            const editBtn = createAdminActionButton({
                type: 'edit',
                icon: 'fas fa-pen',
                title: 'Editar acceso temporal',
                srText: 'Editar',
                disabled: isRevocado,
                disabledTitle: 'No se puede editar un acceso revocado',
                onClick: () => showEditAccesoModal(a)
            });
            actionsGroup.appendChild(editBtn);

            if (a.estado === 'activo') {
                const revokeBtn = createAdminActionButton({
                    type: 'revoke',
                    icon: 'fas fa-ban',
                    title: 'Revocar acceso',
                    srText: 'Revocar',
                    onClick: () => showRevokeAccesoModal(a)
                });
                actionsGroup.appendChild(revokeBtn);
            }

            // Botón Eliminar: SOLO se muestra en las filas cuyo estado permita eliminar (Vencido o Revocado)
            const canDelete = isRevocado || (computedEstado === 'expirado');
            if (canDelete) {
                const deleteBtn = createAdminActionButton({
                    type: 'delete',
                    icon: 'fas fa-trash-can',
                    title: 'Eliminar acceso temporal',
                    srText: 'Eliminar',
                    onClick: () => showDeleteAccesoModal(a)
                });
                actionsGroup.appendChild(deleteBtn);
            }
            td.appendChild(actionsGroup);
            tr.appendChild(td);
            tbody.appendChild(tr);
        }
        makeAdminTableSortable(tbody.closest('table'));
    } catch (error) {
        console.error(error);
        if (tbody) tbody.innerHTML = '';
        if (window.showModal) window.showModal('Error al cargar accesos.');
    }
}

function showRevokeAccesoModal(a) {
    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Revocar Acceso</h3><p>¿Estás seguro de que deseas revocar este acceso para el usuario ${escapeHTML(a.usuario_nombre)} a la funcionalidad ${escapeHTML(a.funcionalidad_nombre)}?</p>`;

    buttonsContainer.innerHTML = `
        <button id="btn-confirm-revoke-acceso" class="btn btn-danger">Revocar</button>
        <button id="btn-cancel-revoke-acceso" class="btn btn-secondary">Cancelar</button>
    `;

    overlay.classList.add('active');

    document.getElementById('btn-cancel-revoke-acceso').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-confirm-revoke-acceso').onclick = async () => {
        try {
            const res = await fetch(`/api/admin/accesos/${a.id}/revocar`, {
                method: 'PUT'
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Acceso revocado.');
                broadcastRbacUpdate();
                loadAccesos();
            } else {
                handleAdminError(res, data, 'Error al revocar acceso.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al revocar acceso.');
        }
    };
}

function showDeleteAccesoModal(a) {
    const isRevocado = a.estado === 'revocado';
    let computedEstado = a.estado;
    if (computedEstado === 'activo' && a.tipo_acceso === 'temporal' && a.fecha_fin && new Date(a.fecha_fin) < new Date()) {
        computedEstado = 'expirado';
    }

    if (!isRevocado && computedEstado !== 'expirado') {
        if (window.showModal) window.showModal('Solo se pueden eliminar accesos temporales vencidos o revocados.');
        return;
    }

    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Eliminar Acceso Temporal</h3><p>¿Estás seguro de que deseas eliminar permanentemente este registro de acceso de <strong>${escapeHTML(a.usuario_nombre)}</strong> a la funcionalidad <strong>${escapeHTML(a.funcionalidad_nombre)}</strong>?</p>`;

    buttonsContainer.innerHTML = `
        <button id="btn-confirm-delete-acceso" class="btn btn-danger">Eliminar</button>
        <button id="btn-cancel-delete-acceso" class="btn btn-secondary">Cancelar</button>
    `;

    overlay.classList.add('active');

    document.getElementById('btn-cancel-delete-acceso').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-confirm-delete-acceso').onclick = async () => {
        try {
            const res = await fetch(`/api/admin/accesos/${a.id}`, {
                method: 'DELETE'
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                if (window.showModal) window.showModal('Acceso temporal eliminado exitosamente.');
                if (typeof broadcastRbacUpdate === 'function') broadcastRbacUpdate();
                loadAccesos();
            } else {
                handleAdminError(res, data, 'No se pudo eliminar el acceso.');
            }
        } catch (e) {
            console.error(e);
            if (window.showModal) window.showModal('Error al eliminar acceso temporal.');
        }
    };
}

async function showCreateAccesoModal() {
    try {
        const [funcRes, userRes] = await Promise.all([
            fetch('/api/admin/funcionalidades'),
            fetch('/api/admin/usuarios')
        ]);
        if (!funcRes.ok || !userRes.ok) throw new Error('Error al cargar datos necesarios');

        const funcionalidades = await funcRes.json();
        const usuarios = await userRes.json();

        let userOptions = usuarios.map(u => `
            <div>
                <input type="checkbox" id="user-cb-${u.id}" value="${escapeHTML(u.id)}">
                <label for="user-cb-${u.id}">${escapeHTML(u.nombre)} (${escapeHTML(u.usuario)})</label>
            </div>
        `).join('');

        let funcOptions = '<option value="">-- Seleccionar --</option>' + funcionalidades.map(f => `<option value="${escapeHTML(f.id)}">${escapeHTML(f.nombre)}</option>`).join('');

        const html = `
            <div style="text-align: left; max-height: 400px; overflow-y: auto;">
                <label>Usuarios (Selecciona uno o más):</label>
                <div style="max-height: 100px; overflow-y: auto; border: 1px solid #ccc; padding: 5px; margin-bottom: 10px;">
                    ${userOptions}
                </div>

                <label>Funcionalidad:</label>
                <select id="create-acceso-func" class="form-input" style="width: 100%; margin-bottom: 10px;">
                    ${funcOptions}
                </select>

                <div id="create-acceso-perms-container" style="display: none;"></div>

                <label>Tipo de Acceso:</label>
                <select id="create-acceso-tipo" class="form-input" style="width: 100%; margin-bottom: 10px;" onchange="toggleAccesoDates()">
                    <option value="temporal">Temporal</option>
                    <option value="permanente">Permanente</option>
                </select>

                <div id="create-acceso-fechas">
                    <label>Fecha y Hora de Inicio:</label>
                    <input type="datetime-local" id="create-acceso-inicio" class="form-input" style="width: 100%; margin-bottom: 10px;">

                    <label>Fecha y Hora de Fin:</label>
                    <input type="datetime-local" id="create-acceso-fin" class="form-input" style="width: 100%; margin-bottom: 10px;">
                </div>
            </div>
        `;

        const overlay = document.getElementById('custom-modal');
        const textElement = document.getElementById('custom-modal-message');
        const buttonsContainer = document.getElementById('custom-modal-buttons');

        textElement.innerHTML = `<h3>Otorgar Acceso a Funcionalidad</h3>` + html;

        buttonsContainer.innerHTML = `
            <button id="btn-save-acceso" class="btn btn-primary">Asignar</button>
            <button id="btn-cancel-acceso" class="btn btn-secondary">Cancelar</button>
        `;

        overlay.classList.add('active');

        const funcSelect = document.getElementById('create-acceso-func');
        const permsContainer = document.getElementById('create-acceso-perms-container');
        if (funcSelect && permsContainer) {
            funcSelect.addEventListener('change', () => {
                const funcId = funcSelect.value;
                renderFunctionalityPermissionsSection(permsContainer, funcId, []);
            });
        }

        window.toggleAccesoDates = () => {
             const tipo = document.getElementById('create-acceso-tipo').value;
             document.getElementById('create-acceso-fechas').style.display = tipo === 'temporal' ? 'block' : 'none';
        };

        document.getElementById('btn-cancel-acceso').onclick = () => overlay.classList.remove('active');
        document.getElementById('btn-save-acceso').onclick = async () => {
            const selectedUsers = Array.from(document.querySelectorAll('input[id^="user-cb-"]:checked')).map(cb => parseInt(cb.value));
            const funcionalidad_id = parseInt(document.getElementById('create-acceso-func').value);
            const tipo_acceso = document.getElementById('create-acceso-tipo').value;
            const fecha_inicio = document.getElementById('create-acceso-inicio').value;
            const fecha_fin = document.getElementById('create-acceso-fin').value;

            if (selectedUsers.length === 0 || !funcionalidad_id) {
                window.showModal('Selecciona al menos un usuario y una funcionalidad.');
                return;
            }

            const selectedPermisos = Array.from(document.querySelectorAll('#create-acceso-perms-container .acceso-perm-checkbox:checked')).map(cb => parseInt(cb.value));
            try {
                const res = await fetch('/api/admin/accesos', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        usuarios: selectedUsers,
                        funcionalidad_id,
                        tipo_acceso,
                        fecha_inicio: fecha_inicio ? fecha_inicio.replace('T', ' ') + ':00' : null,
                        fecha_fin: fecha_fin ? fecha_fin.replace('T', ' ') + ':00' : null,
                        permisos: selectedPermisos
                    })
                });
                const data = await res.json();
                overlay.classList.remove('active');
                if (res.ok) {
                    window.showModal('Accesos otorgados exitosamente.');
                    broadcastRbacUpdate();
                    loadAccesos();
                } else {
                    handleAdminError(res, data, 'Error al otorgar accesos.');
                }
            } catch (e) {
                console.error(e);
                window.showModal('Error al otorgar accesos.');
            }
        };
    } catch (e) {
        console.error(e);
        window.showModal('Error al preparar el formulario de accesos.');
    }
}

async function loadFuncionalidades() {
    const tbody = document.getElementById('admin-funcionalidades-tbody');
    if (tbody) tbody.innerHTML = '';

    if (window.userAdminPermissions && !window.userAdminPermissions.has('funcionalidades.read')) {
        return;
    }

    try {
        const response = await fetch('/api/admin/funcionalidades');
        if (response.status === 401 || response.status === 403) {
            if (tbody) tbody.innerHTML = '';
            if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            return;
        }
        if (!response.ok) {
            if (tbody) tbody.innerHTML = '';
            const errData = await response.json().catch(() => ({}));
            if (isUnauthorizedResponse(response, errData)) {
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            } else {
                if (window.showModal) window.showModal('Error al cargar funcionalidades.');
            }
            return;
        }
        const funcionalidades = await response.json();
        if (tbody) tbody.innerHTML = '';

        for (const f of funcionalidades) {
            const tr = document.createElement('tr');

            let td = document.createElement('td'); td.textContent = f.id; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = f.codigo; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = f.nombre; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = f.descripcion; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = f.ruta || ''; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = f.activo ? 'Sí' : 'No'; tr.appendChild(td);


            td = document.createElement('td');
            td.className = 'admin-actions-cell';
            const actionsGroup = createAdminActionsGroup();

            const editBtn = createAdminActionButton({
                type: 'edit',
                icon: 'fas fa-pen',
                title: 'Editar funcionalidad',
                srText: 'Editar',
                onClick: () => showEditFuncionalidadModal(f)
            });
            actionsGroup.appendChild(editBtn);

            const permBtn = createAdminActionButton({
                type: 'perms',
                icon: 'fas fa-shield-alt',
                title: 'Gestionar permisos asociados',
                srText: 'Permisos',
                onClick: () => showEditFuncPermisosModal(f.id, f.nombre)
            });
            actionsGroup.appendChild(permBtn);

            const deleteBtn = createAdminActionButton({
                type: 'delete',
                icon: 'fas fa-trash-can',
                title: 'Eliminar funcionalidad',
                srText: 'Eliminar',
                onClick: () => showDeleteFuncionalidadModal(f)
            });
            actionsGroup.appendChild(deleteBtn);
            td.appendChild(actionsGroup);

            tr.appendChild(td);

            tbody.appendChild(tr);
        }
        makeAdminTableSortable(tbody.closest('table'));
    } catch (error) {
        console.error(error);
        if (tbody) tbody.innerHTML = '';
        if (window.showModal) window.showModal('Error al cargar funcionalidades.');
    }
}

async function loadMenus() {
    const tbody = document.getElementById('admin-menus-tbody');
    if (tbody) tbody.innerHTML = '';

    if (window.userAdminPermissions && !window.userAdminPermissions.has('menus.read')) {
        return;
    }

    try {
        const response = await fetch('/api/admin/menus');
        if (response.status === 401 || response.status === 403) {
            if (tbody) tbody.innerHTML = '';
            if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            return;
        }
        if (!response.ok) {
            if (tbody) tbody.innerHTML = '';
            const errData = await response.json().catch(() => ({}));
            if (isUnauthorizedResponse(response, errData)) {
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            } else {
                if (window.showModal) window.showModal('Error al cargar menús.');
            }
            return;
        }
        const menus = await response.json();
        if (tbody) tbody.innerHTML = '';

        for (const m of menus) {
            const tr = document.createElement('tr');

            let td = document.createElement('td'); td.textContent = m.id; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = m.nombre; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = m.funcionalidad_id !== null ? m.funcionalidad_id : 'NULL'; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = m.parent_id !== null ? m.parent_id : 'NULL'; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = m.orden; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = m.publico ? 'Sí' : 'No'; tr.appendChild(td);
            td = document.createElement('td'); td.textContent = m.activo ? 'Sí' : 'No'; tr.appendChild(td);

            td = document.createElement('td');
            td.className = 'admin-actions-cell';
            const actionsGroup = createAdminActionsGroup();

            const editBtn = createAdminActionButton({
                type: 'edit',
                icon: 'fas fa-pen',
                title: 'Editar menú',
                srText: 'Editar',
                onClick: () => showEditMenuModal(m)
            });
            actionsGroup.appendChild(editBtn);

            const toggleBtn = createAdminActionButton({
                type: m.activo ? 'toggle-active' : 'toggle-inactive',
                icon: m.activo ? 'fas fa-toggle-on' : 'fas fa-toggle-off',
                title: m.activo ? 'Desactivar menú' : 'Activar menú',
                srText: m.activo ? 'Desactivar' : 'Activar',
                onClick: async () => {
                    try {
                        const res = await fetch(`/api/admin/menus/${m.id}`, {
                            method: 'PUT',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ ...m, activo: !m.activo })
                        });
                        if (res.ok) {
                            window.showModal(`Menú ${m.activo ? 'desactivado' : 'activado'}.`);
                            loadMenus();
                        } else {
                            const data = await res.json();
                            handleAdminError(res, data, 'Error al cambiar estado del menú.');
                        }
                    } catch (e) {
                        console.error(e);
                        window.showModal('Error al cambiar estado del menú.');
                    }
                }
            });
            actionsGroup.appendChild(toggleBtn);

            const deleteBtn = createAdminActionButton({
                type: 'delete',
                icon: 'fas fa-trash-can',
                title: 'Eliminar menú',
                srText: 'Eliminar',
                onClick: () => showDeleteMenuModal(m)
            });
            actionsGroup.appendChild(deleteBtn);
            td.appendChild(actionsGroup);

            tr.appendChild(td);
            tbody.appendChild(tr);
        }
        makeAdminTableSortable(tbody.closest('table'));
    } catch (error) {
        console.error(error);
        if (tbody) tbody.innerHTML = '';
        if (window.showModal) window.showModal('Error al cargar menús.');
    }
}

// --- MODALS FOR EDITING ---

async function showEditUsuarioModal(u) {
    const html = `
        <div style="text-align: left;">
            <label>Nombre:</label>
            <input type="text" id="edit-user-nombre" value="${escapeHTML(u.nombre)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Teléfono:</label>
            <input type="text" id="edit-user-telefono" value="${escapeHTML(u.telefono || '')}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Email:</label>
            <input type="email" id="edit-user-email" value="${escapeHTML(u.email)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <button id="btn-save-user" class="btn btn-primary" style="margin-top: 10px;">Guardar</button>
            <button id="btn-cancel-user" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
        </div>
    `;

    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Editar Usuario: ${escapeHTML(u.usuario)}</h3>` + html;
    buttonsContainer.innerHTML = '';
    overlay.classList.add('active');

    document.getElementById('btn-cancel-user').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-save-user').onclick = async () => {
        const nombre = document.getElementById('edit-user-nombre').value;
        const telefono = document.getElementById('edit-user-telefono').value;
        const email = document.getElementById('edit-user-email').value;

        try {
            const res = await fetch(`/api/admin/usuarios/${u.id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ nombre, telefono, email })
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Usuario actualizado.');
                loadUsuarios();
            } else {
                handleAdminError(res, data, 'Error al actualizar usuario.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al actualizar usuario.');
        }
    };
}

/**
 * Alterna el estado activo/inactivo de un usuario solicitando confirmación modal.
 * @param {Object} u - Datos del usuario
 */
async function toggleUsuarioEstado(u) {
    if (window.userAdminPermissions && !window.userAdminPermissions.has('usuarios.update')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }

    const isActivo = Boolean(u.activo);
    const targetUsuario = u.usuario || 'este usuario';

    let confirmed = false;
    if (isActivo) {
        confirmed = await window.showConfirm(`¿Deseas inactivar al usuario ${targetUsuario}?`, {
            subtext: 'El usuario no podrá iniciar sesión mientras permanezca inactivo.',
            confirmText: 'Inactivar',
            cancelText: 'Cancelar',
            confirmClass: 'custom-modal-btn warning'
        });
    } else {
        confirmed = await window.showConfirm(`¿Deseas activar al usuario ${targetUsuario}?`, {
            confirmText: 'Activar',
            cancelText: 'Cancelar',
            confirmClass: 'custom-modal-btn primary'
        });
    }

    if (!confirmed) return;

    try {
        const nuevoActivo = isActivo ? 0 : 1;
        const res = await fetch(`/api/admin/usuarios/${u.id}/estado`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ activo: nuevoActivo })
        });
        const data = await res.json();
        if (res.ok) {
            const mensajeExito = isActivo ? 'Usuario inactivado exitosamente.' : 'Usuario activado exitosamente.';
            if (window.showModal) window.showModal(mensajeExito);
            await loadUsuarios();
        } else {
            handleAdminError(res, data, isActivo ? 'Error al inactivar usuario.' : 'Error al activar usuario.');
        }
    } catch (e) {
        console.error('Error in toggleUsuarioEstado:', e);
        if (window.showModal) window.showModal(isActivo ? 'Error al inactivar usuario.' : 'Error al activar usuario.');
    }
}

async function showEditRolesModal(userId, username) {
    try {
        const [userRolesRes, allRolesRes] = await Promise.all([
            fetch(`/api/admin/usuario_roles/${userId}`),
            fetch('/api/admin/roles')
        ]);

        if (!userRolesRes.ok || !allRolesRes.ok) throw new Error('Error al obtener datos');

        const userRoles = await userRolesRes.json();
        const allRoles = await allRolesRes.json();

        let html = `
            <div style="text-align: left; max-height: 300px; overflow-y: auto; margin-bottom: 10px;">
        `;

        allRoles.forEach(r => {
            const isChecked = userRoles.includes(r.id) ? 'checked' : '';
            html += `
                <div>
                    <input type="checkbox" id="role-cb-${r.id}" value="${escapeHTML(r.id)}" ${isChecked}>
                    <label for="role-cb-${r.id}">${escapeHTML(r.nombre)} (${escapeHTML(r.descripcion)})</label>
                </div>
            `;
        });

        html += `
            </div>
            <button id="btn-save-user-roles" class="btn btn-primary" style="margin-top: 10px;">Guardar</button>
            <button id="btn-cancel-user-roles" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
        `;

        const overlay = document.getElementById('custom-modal');
        const textElement = document.getElementById('custom-modal-message');
        const buttonsContainer = document.getElementById('custom-modal-buttons');

        textElement.innerHTML = `<h3>Roles de: ${escapeHTML(username)}</h3>` + html;
        buttonsContainer.innerHTML = '';
        overlay.classList.add('active');

        document.getElementById('btn-cancel-user-roles').onclick = () => overlay.classList.remove('active');
        document.getElementById('btn-save-user-roles').onclick = async () => {
            const selectedRoles = Array.from(document.querySelectorAll('input[id^="role-cb-"]:checked')).map(cb => parseInt(cb.value));
            try {
                const res = await fetch(`/api/admin/usuario_roles/${userId}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ roles: selectedRoles })
                });
                const data = await res.json();
                overlay.classList.remove('active');
                if (res.ok) {
                    window.showModal('Roles actualizados.');
                    broadcastRbacUpdate();
                    loadUsuarios();
                } else {
                    handleAdminError(res, data, 'Error al actualizar roles.');
                }
            } catch (e) {
                console.error(e);
                window.showModal('Error al actualizar roles.');
            }
        };

    } catch (error) {
        console.error(error);
        window.showModal('Error al cargar roles del usuario.');
    }
}

async function showEditPermisosModal(rolId, rolName) {
    try {
        const [rolPermsRes, allPermsRes] = await Promise.all([
            fetch(`/api/admin/rol_permisos/${rolId}`),
            fetch('/api/admin/permisos')
        ]);

        if (!rolPermsRes.ok || !allPermsRes.ok) throw new Error('Error al obtener datos');

        const rolPerms = await rolPermsRes.json();
        const allPerms = await allPermsRes.json();

        let html = `
            <div class="rol-perms-modal-wrapper" style="text-align: left;">
                <div class="rol-perms-toolbar" style="display: flex; gap: 10px; align-items: center; margin-bottom: 12px; flex-wrap: wrap;">
                    <div style="position: relative; flex: 1; min-width: 200px;">
                        <input type="text" id="filter-rol-perms" class="form-input" placeholder="Buscar permisos (código, nombre)..." style="width: 100%; box-sizing: border-box; padding-right: 28px;">
                        <span id="clear-filter-rol-perms" style="position: absolute; right: 8px; top: 50%; transform: translateY(-50%); cursor: pointer; color: #888; display: none; font-size: 16px;">&times;</span>
                    </div>
                    <label style="display: inline-flex; align-items: center; gap: 6px; cursor: pointer; user-select: none; font-weight: 600; padding: 6px 10px; border-radius: 4px; background: #eef2f7; border: 1px solid #d0d7de;">
                        <input type="checkbox" id="cb-select-all-rol-perms">
                        <span>Todo</span>
                    </label>
                </div>
                <div id="rol-perms-list-container" style="max-height: 320px; overflow-y: auto; border: 1px solid #e0e0e0; border-radius: 6px; padding: 10px; margin-bottom: 12px; background: #fafafa;">
        `;

        allPerms.forEach(p => {
            const isChecked = rolPerms.includes(p.id) ? 'checked' : '';
            html += `
                <div class="perm-item-row" data-perm-id="${p.id}" data-perm-nombre="${escapeHTML(p.nombre).toLowerCase()}" data-perm-codigo="${escapeHTML(p.codigo).toLowerCase()}" style="padding: 5px 4px; display: flex; align-items: center; gap: 8px; border-bottom: 1px solid #f0f0f0;">
                    <input type="checkbox" class="perm-checkbox" id="perm-cb-${p.id}" value="${escapeHTML(p.id)}" ${isChecked}>
                    <label for="perm-cb-${p.id}" style="cursor: pointer; margin: 0; line-height: 1.3; flex: 1;">
                        <strong>${escapeHTML(p.nombre)}</strong> <span style="color: #666; font-size: 0.9em;">(${escapeHTML(p.codigo)})</span>
                    </label>
                </div>
            `;
        });

        html += `
                </div>
                <div id="rol-perms-empty-msg" style="display: none; padding: 12px; color: #888; text-align: center; font-style: italic;">
                    No se encontraron permisos que coincidan con la búsqueda.
                </div>
                <div style="display: flex; justify-content: flex-end; gap: 10px; margin-top: 15px;">
                    <button id="btn-cancel-rol-perms" class="btn btn-secondary">Cancelar</button>
                    <button id="btn-save-rol-perms" class="btn btn-primary">Guardar</button>
                </div>
            </div>
        `;

        const overlay = document.getElementById('custom-modal');
        const textElement = document.getElementById('custom-modal-message');
        const buttonsContainer = document.getElementById('custom-modal-buttons');

        textElement.innerHTML = `<h3>Permisos de Rol: ${escapeHTML(rolName)}</h3>` + html;
        buttonsContainer.innerHTML = '';
        overlay.classList.add('active');

        // Logic for Filter, "Todo" Tri-state, and Individual Checkboxes
        const filterInput = document.getElementById('filter-rol-perms');
        const clearFilterBtn = document.getElementById('clear-filter-rol-perms');
        const selectAllCb = document.getElementById('cb-select-all-rol-perms');
        const listContainer = document.getElementById('rol-perms-list-container');
        const emptyMsg = document.getElementById('rol-perms-empty-msg');
        const rows = Array.from(listContainer.querySelectorAll('.perm-item-row'));

        function updateSelectAllState() {
            const visibleRows = rows.filter(r => r.style.display !== 'none');
            if (visibleRows.length === 0) {
                selectAllCb.checked = false;
                selectAllCb.indeterminate = false;
                if (emptyMsg) emptyMsg.style.display = 'block';
                return;
            }
            if (emptyMsg) emptyMsg.style.display = 'none';

            const visibleCheckboxes = visibleRows.map(r => r.querySelector('.perm-checkbox'));
            const checkedCount = visibleCheckboxes.filter(cb => cb && cb.checked).length;

            if (checkedCount === 0) {
                selectAllCb.checked = false;
                selectAllCb.indeterminate = false;
            } else if (checkedCount === visibleCheckboxes.length) {
                selectAllCb.checked = true;
                selectAllCb.indeterminate = false;
            } else {
                selectAllCb.checked = false;
                selectAllCb.indeterminate = true;
            }
        }

        // Handle "Todo" checkbox click
        selectAllCb.onclick = () => {
            const targetState = selectAllCb.checked;
            const visibleRows = rows.filter(r => r.style.display !== 'none');
            visibleRows.forEach(r => {
                const cb = r.querySelector('.perm-checkbox');
                if (cb) {
                    cb.checked = targetState;
                }
            });
            selectAllCb.indeterminate = false;
            updateSelectAllState();
        };

        // Handle individual checkbox changes
        rows.forEach(r => {
            const cb = r.querySelector('.perm-checkbox');
            if (cb) {
                cb.addEventListener('change', updateSelectAllState);
            }
        });

        // Handle search filter
        function applyFilter() {
            const term = (filterInput.value || '').toLowerCase().trim();
            if (clearFilterBtn) {
                clearFilterBtn.style.display = term ? 'inline' : 'none';
            }
            rows.forEach(r => {
                const nombre = r.dataset.permNombre || '';
                const codigo = r.dataset.permCodigo || '';
                const fullText = r.textContent.toLowerCase();
                const matches = !term || fullText.includes(term) || nombre.includes(term) || codigo.includes(term);
                r.style.display = matches ? 'flex' : 'none';
            });
            updateSelectAllState();
        }

        filterInput.addEventListener('input', applyFilter);
        if (clearFilterBtn) {
            clearFilterBtn.onclick = () => {
                filterInput.value = '';
                applyFilter();
                filterInput.focus();
            };
        }

        // Initialize "Todo" state based on currently loaded role permissions
        updateSelectAllState();

        document.getElementById('btn-cancel-rol-perms').onclick = () => overlay.classList.remove('active');
        document.getElementById('btn-save-rol-perms').onclick = async () => {
            const selectedPerms = Array.from(document.querySelectorAll('input[id^="perm-cb-"]:checked')).map(cb => parseInt(cb.value));
            try {
                const res = await fetch(`/api/admin/rol_permisos/${rolId}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ permisos: selectedPerms })
                });
                const data = await res.json();
                overlay.classList.remove('active');
                if (res.ok) {
                    window.showModal('Permisos actualizados.');
                    broadcastRbacUpdate();
                    loadRoles();
                } else {
                    handleAdminError(res, data, 'Error al actualizar permisos.');
                }
            } catch (e) {
                console.error(e);
                window.showModal('Error al actualizar permisos.');
            }
        };

    } catch (error) {
        console.error(error);
        window.showModal('Error al cargar permisos del rol.');
    }
}

function showCreatePermisoModal() {
    const html = `
        <div style="text-align: left;">
            <label>Código:</label>
            <input type="text" id="create-permiso-codigo" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Nombre:</label>
            <input type="text" id="create-permiso-nombre" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Descripción:</label>
            <input type="text" id="create-permiso-desc" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>
                <input type="checkbox" id="create-permiso-activo" checked> Activo
            </label>
            <br>
            <button id="btn-save-new-permiso" class="btn btn-primary" style="margin-top: 10px;">Guardar</button>
            <button id="btn-cancel-new-permiso" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
        </div>
    `;

    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Crear Nuevo Permiso</h3>` + html;
    buttonsContainer.innerHTML = '';
    overlay.classList.add('active');

    document.getElementById('btn-cancel-new-permiso').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-save-new-permiso').onclick = async () => {
        const codigo = document.getElementById('create-permiso-codigo').value;
        const nombre = document.getElementById('create-permiso-nombre').value;
        const descripcion = document.getElementById('create-permiso-desc').value;
        const activo = document.getElementById('create-permiso-activo').checked;

        try {
            const res = await fetch('/api/admin/permisos', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ codigo, nombre, descripcion, activo })
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Permiso creado.');
                loadPermisos();
            } else {
                handleAdminError(res, data, 'Error al crear permiso.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al crear permiso.');
        }
    };
}

function showEditPermisoModal(p) {
    const html = `
        <div style="text-align: left;">
            <label>Código:</label>
            <input type="text" id="edit-permiso-codigo" value="${escapeHTML(p.codigo)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Nombre:</label>
            <input type="text" id="edit-permiso-nombre" value="${escapeHTML(p.nombre)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Descripción:</label>
            <input type="text" id="edit-permiso-desc" value="${escapeHTML(p.descripcion)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>
                <input type="checkbox" id="edit-permiso-activo" ${p.activo ? 'checked' : ''}> Activo
            </label>
            <br>
            <button id="btn-save-edit-permiso" class="btn btn-primary" style="margin-top: 10px;">Guardar</button>
            <button id="btn-cancel-edit-permiso" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
        </div>
    `;

    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Editar Permiso (ID: ${p.id})</h3>` + html;
    buttonsContainer.innerHTML = '';
    overlay.classList.add('active');

    document.getElementById('btn-cancel-edit-permiso').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-save-edit-permiso').onclick = async () => {
        const codigo = document.getElementById('edit-permiso-codigo').value;
        const nombre = document.getElementById('edit-permiso-nombre').value;
        const descripcion = document.getElementById('edit-permiso-desc').value;
        const activo = document.getElementById('edit-permiso-activo').checked;

        try {
            const res = await fetch(`/api/admin/permisos/${p.id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ codigo, nombre, descripcion, activo })
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Permiso actualizado.');
                loadPermisos();
            } else {
                handleAdminError(res, data, 'Error al actualizar permiso.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al actualizar permiso.');
        }
    };
}

function showDeletePermisoModal(p) {
    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Eliminar Permiso</h3><p>¿Estás seguro de que deseas eliminar el permiso "${escapeHTML(p.codigo)}"?</p>`;

    buttonsContainer.innerHTML = `
        <button id="btn-confirm-delete-permiso" class="btn btn-danger">Eliminar</button>
        <button id="btn-cancel-delete-permiso" class="btn btn-secondary">Cancelar</button>
    `;

    overlay.classList.add('active');

    document.getElementById('btn-cancel-delete-permiso').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-confirm-delete-permiso').onclick = async () => {
        try {
            const res = await fetch(`/api/admin/permisos/${p.id}`, {
                method: 'DELETE'
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Permiso eliminado.');
                loadPermisos();
            } else {
                handleAdminError(res, data, 'Error al eliminar permiso.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al eliminar permiso.');
        }
    };
}

function showCreateFuncionalidadModal() {
    const html = `
        <div style="text-align: left;">
            <label>Código:</label>
            <input type="text" id="create-func-codigo" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Nombre:</label>
            <input type="text" id="create-func-nombre" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Descripción:</label>
            <input type="text" id="create-func-desc" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Ruta (Opcional):</label>
            <input type="text" id="create-func-ruta" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>
                <input type="checkbox" id="create-func-activo" checked> Activo
            </label>
            <br>
            <button id="btn-save-new-func" class="btn btn-primary" style="margin-top: 10px;">Guardar</button>
            <button id="btn-cancel-new-func" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
        </div>
    `;

    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Crear Nueva Funcionalidad</h3>` + html;
    buttonsContainer.innerHTML = '';
    overlay.classList.add('active');

    document.getElementById('btn-cancel-new-func').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-save-new-func').onclick = async () => {
        const codigo = document.getElementById('create-func-codigo').value;
        const nombre = document.getElementById('create-func-nombre').value;
        const descripcion = document.getElementById('create-func-desc').value;
        const ruta = document.getElementById('create-func-ruta').value;
        const activo = document.getElementById('create-func-activo').checked;

        try {
            const res = await fetch('/api/admin/funcionalidades', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ codigo, nombre, descripcion, ruta, activo })
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Funcionalidad creada.');
                loadFuncionalidades();
            } else {
                handleAdminError(res, data, 'Error al crear funcionalidad.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al crear funcionalidad.');
        }
    };
}

function showDeleteFuncionalidadModal(f) {
    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Eliminar Funcionalidad</h3><p>¿Estás seguro de que deseas eliminar la funcionalidad "${escapeHTML(f.codigo)}"?</p>`;

    buttonsContainer.innerHTML = `
        <button id="btn-confirm-delete-func" class="btn btn-danger">Eliminar</button>
        <button id="btn-cancel-delete-func" class="btn btn-secondary">Cancelar</button>
    `;

    overlay.classList.add('active');

    document.getElementById('btn-cancel-delete-func').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-confirm-delete-func').onclick = async () => {
        try {
            const res = await fetch(`/api/admin/funcionalidades/${f.id}`, {
                method: 'DELETE'
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Funcionalidad eliminada.');
                loadFuncionalidades();
            } else {
                handleAdminError(res, data, 'Error al eliminar funcionalidad.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al eliminar funcionalidad.');
        }
    };
}

document.addEventListener('DOMContentLoaded', () => {
    const permisosTab = document.getElementById('admin-permisos');
    if (permisosTab) {
        const btn = document.getElementById('admin-btn-create-permiso');
        if (btn) {
            const controlsDiv = document.createElement('div');
            controlsDiv.style.display = 'flex';
            controlsDiv.style.gap = '10px';
            controlsDiv.style.marginBottom = '10px';
            controlsDiv.style.flexWrap = 'wrap';

            btn.parentNode.insertBefore(controlsDiv, btn);
            controlsDiv.appendChild(btn);

            const searchInput = document.createElement('input');
            searchInput.type = 'text';
            searchInput.id = 'search-permisos';
            searchInput.placeholder = 'Buscar permisos...';
            searchInput.className = 'form-input';

            controlsDiv.appendChild(searchInput);

            searchInput.addEventListener('input', (e) => {
                const term = e.target.value.toLowerCase();
                const rows = document.querySelectorAll('#admin-permisos-tbody tr');
                rows.forEach(row => {
                    const text = row.textContent.toLowerCase();
                    row.style.display = text.includes(term) ? '' : 'none';
                });
            });
        }
    }

    const funcionalidadesTab = document.getElementById('admin-funcionalidades');
    if (funcionalidadesTab) {
        const btn = document.getElementById('admin-btn-create-funcionalidad');
        if (btn) {
            const controlsDiv = document.createElement('div');
            controlsDiv.style.display = 'flex';
            controlsDiv.style.gap = '10px';
            controlsDiv.style.marginBottom = '10px';
            controlsDiv.style.flexWrap = 'wrap';

            btn.parentNode.insertBefore(controlsDiv, btn);
            controlsDiv.appendChild(btn);

            const searchInput = document.createElement('input');
            searchInput.type = 'text';
            searchInput.id = 'search-funcionalidades';
            searchInput.placeholder = 'Buscar funcionalidades...';
            searchInput.className = 'form-input';

            controlsDiv.appendChild(searchInput);

            searchInput.addEventListener('input', (e) => {
                const term = e.target.value.toLowerCase();
                const rows = document.querySelectorAll('#admin-funcionalidades-tbody tr');
                rows.forEach(row => {
                    const text = row.textContent.toLowerCase();
                    row.style.display = text.includes(term) ? '' : 'none';
                });
            });
        }
    }

    const btnCreateFuncionalidad = document.getElementById('admin-btn-create-funcionalidad');
    if (btnCreateFuncionalidad) {
        btnCreateFuncionalidad.addEventListener('click', showCreateFuncionalidadModal);
    }

    const btnCreateAcceso = document.getElementById('admin-btn-create-acceso');
    if (btnCreateAcceso) {
        btnCreateAcceso.addEventListener('click', showCreateAccesoModal);
    }
    const btnCreatePermiso = document.getElementById('admin-btn-create-permiso');
    if (btnCreatePermiso) {
        btnCreatePermiso.addEventListener('click', showCreatePermisoModal);
    }

    const btnCreateRol = document.getElementById('admin-btn-create-rol');
    if (btnCreateRol) {
        btnCreateRol.addEventListener('click', () => {
            const html = `
                <div style="text-align: left;">
                    <label>Nombre:</label>
                    <input type="text" id="create-rol-nombre" class="form-input" style="width: 100%; margin-bottom: 10px;">
                    <label>Descripción:</label>
                    <input type="text" id="create-rol-desc" class="form-input" style="width: 100%; margin-bottom: 10px;">
                    <label>
                        <input type="checkbox" id="create-rol-activo" checked> Activo
                    </label>
                    <br>
                    <button id="btn-save-new-rol" class="btn btn-primary" style="margin-top: 10px;">Guardar</button>
                    <button id="btn-cancel-new-rol" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
                </div>
            `;

            const overlay = document.getElementById('custom-modal');
            const textElement = document.getElementById('custom-modal-message');
            const buttonsContainer = document.getElementById('custom-modal-buttons');

            textElement.innerHTML = `<h3>Crear Nuevo Rol</h3>` + html;
            buttonsContainer.innerHTML = '';
            overlay.classList.add('active');

            document.getElementById('btn-cancel-new-rol').onclick = () => overlay.classList.remove('active');
            document.getElementById('btn-save-new-rol').onclick = async () => {
                const nombre = document.getElementById('create-rol-nombre').value;
                const descripcion = document.getElementById('create-rol-desc').value;
                const activo = document.getElementById('create-rol-activo').checked;

                try {
                    const res = await fetch('/api/admin/roles', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ nombre, descripcion, activo })
                    });
                    const data = await res.json();
                    overlay.classList.remove('active');
                    if (res.ok) {
                        window.showModal('Rol creado.');
                        loadRoles();
                    } else {
                        handleAdminError(res, data, 'Error al crear rol.');
                    }
                } catch (e) {
                    console.error(e);
                    window.showModal('Error al crear rol.');
                }
            };
        });
    }
});

function showDeleteRolModal(r) {
    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Eliminar Rol</h3><p>¿Estás seguro de que deseas eliminar el rol "${escapeHTML(r.nombre)}"?</p>`;

    buttonsContainer.innerHTML = `
        <button id="btn-confirm-delete-rol" class="btn btn-danger">Eliminar</button>
        <button id="btn-cancel-delete-rol" class="btn btn-secondary">Cancelar</button>
    `;

    overlay.classList.add('active');

    document.getElementById('btn-cancel-delete-rol').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-confirm-delete-rol').onclick = async () => {
        try {
            const res = await fetch(`/api/admin/roles/${r.id}`, {
                method: 'DELETE'
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Rol eliminado.');
                loadRoles();
            } else {
                handleAdminError(res, data, 'Error al eliminar rol.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al eliminar rol.');
        }
    };
}

function showEditRolModal(r) {
    const html = `
        <div style="text-align: left;">
            <label>Nombre:</label>
            <input type="text" id="edit-rol-nombre" value="${escapeHTML(r.nombre)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Descripción:</label>
            <input type="text" id="edit-rol-desc" value="${escapeHTML(r.descripcion)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>
                <input type="checkbox" id="edit-rol-activo" ${r.activo ? 'checked' : ''}> Activo
            </label>
            <br>
            <button id="btn-save-rol" class="btn btn-primary" style="margin-top: 10px;">Guardar</button>
            <button id="btn-cancel-rol" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
        </div>
    `;

    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Editar Rol: ${escapeHTML(r.nombre)}</h3>` + html;
    buttonsContainer.innerHTML = '';
    overlay.classList.add('active');

    document.getElementById('btn-cancel-rol').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-save-rol').onclick = async () => {
        const nombre = document.getElementById('edit-rol-nombre').value;
        const descripcion = document.getElementById('edit-rol-desc').value;
        const activo = document.getElementById('edit-rol-activo').checked;

        try {
            const res = await fetch(`/api/admin/roles/${r.id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ nombre, descripcion, activo })
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Rol actualizado.');
                loadRoles();
            } else {
                handleAdminError(res, data, 'Error al actualizar rol.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al actualizar rol.');
        }
    };
}

function showEditFuncionalidadModal(f) {
    const html = `
        <div style="text-align: left;">
            <label>Código:</label>
            <input type="text" id="edit-func-codigo" value="${escapeHTML(f.codigo)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Nombre:</label>
            <input type="text" id="edit-func-nombre" value="${escapeHTML(f.nombre)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Descripción:</label>
            <input type="text" id="edit-func-desc" value="${escapeHTML(f.descripcion)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Ruta:</label>
            <input type="text" id="edit-func-ruta" value="${escapeHTML(f.ruta || '')}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>
                <input type="checkbox" id="edit-func-activo" ${f.activo ? 'checked' : ''}> Activo
            </label>
            <br>
            <button id="btn-save-func" class="btn btn-primary" style="margin-top: 10px;">Guardar</button>
            <button id="btn-cancel-func" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
        </div>
    `;

    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Editar Funcionalidad: ${escapeHTML(f.nombre)}</h3>` + html;
    buttonsContainer.innerHTML = '';
    overlay.classList.add('active');

    document.getElementById('btn-cancel-func').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-save-func').onclick = async () => {
        const codigo = document.getElementById('edit-func-codigo').value;
        const nombre = document.getElementById('edit-func-nombre').value;
        const descripcion = document.getElementById('edit-func-desc').value;
        const ruta = document.getElementById('edit-func-ruta').value;
        const activo = document.getElementById('edit-func-activo').checked;

        try {
            const res = await fetch(`/api/admin/funcionalidades/${f.id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ codigo, nombre, descripcion, ruta, activo })
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Funcionalidad actualizada.');
                loadFuncionalidades();
            } else {
                handleAdminError(res, data, 'Error al actualizar funcionalidad.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al actualizar funcionalidad.');
        }
    };
}

function showEditMenuModal(m) {
    const html = `
        <div style="text-align: left;">
            <label>Nombre:</label>
            <input type="text" id="edit-menu-nombre" value="${escapeHTML(m.nombre)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Funcionalidad ID (Dejar en blanco para NULL):</label>
            <input type="number" id="edit-menu-func" value="${escapeHTML(m.funcionalidad_id || '')}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Parent ID (Dejar en blanco para NULL):</label>
            <input type="number" id="edit-menu-parent" value="${escapeHTML(m.parent_id || '')}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Orden:</label>
            <input type="number" id="edit-menu-orden" value="${escapeHTML(m.orden)}" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>
                <input type="checkbox" id="edit-menu-publico" ${m.publico ? 'checked' : ''}> Público
            </label>
            <label style="margin-left: 10px;">
                <input type="checkbox" id="edit-menu-activo" ${m.activo ? 'checked' : ''}> Activo
            </label>
            <br>
            <button id="btn-save-menu" class="btn btn-primary" style="margin-top: 10px;">Guardar</button>
            <button id="btn-cancel-menu" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
        </div>
    `;

    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Editar Menú: ${escapeHTML(m.nombre)}</h3>` + html;
    buttonsContainer.innerHTML = '';
    overlay.classList.add('active');

    document.getElementById('btn-cancel-menu').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-save-menu').onclick = async () => {
        const nombre = document.getElementById('edit-menu-nombre').value;
        const func_val = document.getElementById('edit-menu-func').value;
        const parent_val = document.getElementById('edit-menu-parent').value;
        const orden = parseInt(document.getElementById('edit-menu-orden').value) || 0;
        const publico = document.getElementById('edit-menu-publico').checked;
        const activo = document.getElementById('edit-menu-activo').checked;

        const funcionalidad_id = func_val === '' ? null : parseInt(func_val);
        const parent_id = parent_val === '' ? null : parseInt(parent_val);

        try {
            const res = await fetch(`/api/admin/menus/${m.id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ nombre, funcionalidad_id, parent_id, orden, publico, activo })
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Menú actualizado.');
                loadMenus();
            } else {
                handleAdminError(res, data, 'Error al actualizar menú.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al actualizar menú.');
        }
    };
}


document.addEventListener('DOMContentLoaded', () => {
    const btnCreateUser = document.createElement('button');
    btnCreateUser.textContent = 'Crear Usuario';
    btnCreateUser.className = 'btn btn-primary';


    const btnCreateMenu = document.createElement('button');
    btnCreateMenu.textContent = 'Crear Menú';
    btnCreateMenu.className = 'btn btn-primary';
    btnCreateMenu.style.marginBottom = '15px';
    btnCreateMenu.onclick = showCreateMenuModal;

    const menusTab = document.getElementById('admin-menus');
    if (menusTab) {
        const controlsDiv = document.createElement('div');
        controlsDiv.style.display = 'flex';
        controlsDiv.style.gap = '10px';
        controlsDiv.style.marginBottom = '10px';
        controlsDiv.style.flexWrap = 'wrap';

        menusTab.insertBefore(controlsDiv, menusTab.querySelector('h3').nextSibling);
        controlsDiv.appendChild(btnCreateMenu);

        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.id = 'search-menus';
        searchInput.placeholder = 'Buscar menús...';
        searchInput.className = 'form-input';

        controlsDiv.appendChild(searchInput);

        searchInput.addEventListener('input', (e) => {
            const term = e.target.value.toLowerCase();
            const rows = document.querySelectorAll('#admin-menus-tbody tr');
            rows.forEach(row => {
                const text = row.textContent.toLowerCase();
                row.style.display = text.includes(term) ? '' : 'none';
            });
        });
    }

// Add create user button and search input to Users tab
    const usersTab = document.getElementById('admin-usuarios');
    if (usersTab) {
        const header = usersTab.querySelector('h3');

        const controlsDiv = document.createElement('div');
        controlsDiv.style.display = 'flex';
        controlsDiv.style.gap = '10px';
        controlsDiv.style.marginBottom = '10px';
        controlsDiv.style.flexWrap = 'wrap';

        controlsDiv.appendChild(btnCreateUser);

        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.id = 'search-usuarios';
        searchInput.placeholder = 'Buscar usuarios...';
        searchInput.className = 'form-input';
        controlsDiv.appendChild(searchInput);

        header.after(controlsDiv);

        searchInput.addEventListener('input', (e) => {
            const term = e.target.value.toLowerCase();
            const rows = document.querySelectorAll('#admin-usuarios-tbody tr');
            rows.forEach(row => {
                const text = row.textContent.toLowerCase();
                row.style.display = text.includes(term) ? '' : 'none';
            });
        });

        btnCreateUser.addEventListener('click', () => {
            const html = `
                <div style="text-align: left;">
                    <label>Usuario:</label>
                    <input type="text" id="create-user-usuario" class="form-input" style="width: 100%; margin-bottom: 10px;">
                    <label>Contraseña:</label>
                    <input type="password" id="create-user-password" class="form-input" style="width: 100%; margin-bottom: 10px;">
                    <label>Nombre:</label>
                    <input type="text" id="create-user-nombre" class="form-input" style="width: 100%; margin-bottom: 10px;">
                    <label>Teléfono:</label>
                    <input type="text" id="create-user-telefono" class="form-input" style="width: 100%; margin-bottom: 10px;">
                    <label>Email:</label>
                    <input type="email" id="create-user-email" class="form-input" style="width: 100%; margin-bottom: 10px;">
                    <button id="btn-save-new-user" class="btn btn-primary" style="margin-top: 10px;">Guardar</button>
                    <button id="btn-cancel-new-user" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
                </div>
            `;

            const overlay = document.getElementById('custom-modal');
            const textElement = document.getElementById('custom-modal-message');
            const buttonsContainer = document.getElementById('custom-modal-buttons');

            textElement.innerHTML = `<h3>Crear Nuevo Usuario</h3>` + html;
            buttonsContainer.innerHTML = '';
            overlay.classList.add('active');

            document.getElementById('btn-cancel-new-user').onclick = () => overlay.classList.remove('active');
            document.getElementById('btn-save-new-user').onclick = async () => {
                const usuario = document.getElementById('create-user-usuario').value;
                const password = document.getElementById('create-user-password').value;
                const nombre = document.getElementById('create-user-nombre').value;
                const telefono = document.getElementById('create-user-telefono').value;
                const email = document.getElementById('create-user-email').value;

                try {
                    const res = await fetch('/api/admin/usuarios', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ usuario, password, nombre, telefono, email })
                    });
                    const data = await res.json();
                    if (res.ok) {
                        overlay.classList.remove('active');
                        window.showModal('Usuario creado.');
                        loadUsuarios();
                    } else {
                        // Display error but don't close modal so user can correct it
                        alert(`Error: ${data.error}`);
                    }
                } catch (e) {
                    console.error(e);
                    alert('Error al crear usuario.');
                }
            };
        });
    }
});


document.addEventListener('DOMContentLoaded', () => {
    const rolesTab = document.getElementById('admin-roles');
    if (rolesTab) {
        const btn = document.getElementById('admin-btn-create-rol');
        if (btn) {
            const controlsDiv = document.createElement('div');
            controlsDiv.style.display = 'flex';
            controlsDiv.style.gap = '10px';
            controlsDiv.style.marginBottom = '10px';
            controlsDiv.style.flexWrap = 'wrap';

            btn.parentNode.insertBefore(controlsDiv, btn);
            controlsDiv.appendChild(btn);

            const searchInput = document.createElement('input');
            searchInput.type = 'text';
            searchInput.id = 'search-roles';
            searchInput.placeholder = 'Buscar roles...';
            searchInput.className = 'form-input';

            controlsDiv.appendChild(searchInput);

            searchInput.addEventListener('input', (e) => {
                const term = e.target.value.toLowerCase();
                const rows = document.querySelectorAll('#admin-roles-tbody tr');
                rows.forEach(row => {
                    const text = row.textContent.toLowerCase();
                    row.style.display = text.includes(term) ? '' : 'none';
                });
            });
        }
    }
});


async function showEditFuncPermisosModal(funcId, funcName) {
    try {
        const [funcPermsRes, allPermsRes] = await Promise.all([
            fetch(`/api/admin/funcionalidad_permisos/${funcId}`),
            fetch(`/api/admin/funcionalidades/${funcId}/permisos_disponibles`)
        ]);

        if (!funcPermsRes.ok || !allPermsRes.ok) throw new Error('Error al obtener datos');

        const funcPerms = await funcPermsRes.json();
        const allPerms = await allPermsRes.json();

        let html = `
            <div style="text-align: left; max-height: 300px; overflow-y: auto; margin-bottom: 10px;">
        `;

        allPerms.forEach(p => {
            const isChecked = funcPerms.includes(p.id) ? 'checked' : '';
            html += `
                <div>
                    <input type="checkbox" id="func-perm-cb-${p.id}" value="${escapeHTML(p.id)}" ${isChecked}>
                    <label for="func-perm-cb-${p.id}">${escapeHTML(p.nombre)} (${escapeHTML(p.codigo)})</label>
                </div>
            `;
        });

        html += `
            </div>
            <button id="btn-save-func-perms" class="btn btn-primary" style="margin-top: 10px;">Guardar</button>
            <button id="btn-cancel-func-perms" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
        `;

        const overlay = document.getElementById('custom-modal');
        const textElement = document.getElementById('custom-modal-message');
        const buttonsContainer = document.getElementById('custom-modal-buttons');

        textElement.innerHTML = `<h3>Permisos de Funcionalidad: ${escapeHTML(funcName)}</h3>` + html;
        buttonsContainer.innerHTML = '';
        overlay.classList.add('active');

        document.getElementById('btn-cancel-func-perms').onclick = () => overlay.classList.remove('active');
        document.getElementById('btn-save-func-perms').onclick = async () => {
            const selectedPerms = Array.from(document.querySelectorAll('input[id^="func-perm-cb-"]:checked')).map(cb => parseInt(cb.value));
            try {
                const res = await fetch(`/api/admin/funcionalidad_permisos/${funcId}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ permisos: selectedPerms })
                });
                const data = await res.json();
                overlay.classList.remove('active');
                if (res.ok) {
                    window.showModal('Permisos de funcionalidad actualizados.');
                    loadFuncionalidades();
                } else {
                    handleAdminError(res, data, 'Error al actualizar permisos de funcionalidad.');
                }
            } catch (e) {
                console.error(e);
                window.showModal('Error al actualizar permisos de funcionalidad.');
            }
        };

    } catch (error) {
        console.error(error);
        window.showModal('Error al cargar permisos de la funcionalidad.');
    }
}


function showDeleteMenuModal(m) {
    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Eliminar Menú</h3><p>¿Estás seguro de que deseas eliminar el menú "${escapeHTML(m.nombre)}"?</p>`;

    buttonsContainer.innerHTML = `
        <button id="btn-confirm-delete-menu" class="btn btn-danger">Eliminar</button>
        <button id="btn-cancel-delete-menu" class="btn btn-secondary">Cancelar</button>
    `;

    overlay.classList.add('active');

    document.getElementById('btn-cancel-delete-menu').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-confirm-delete-menu').onclick = async () => {
        try {
            const res = await fetch(`/api/admin/menus/${m.id}`, {
                method: 'DELETE'
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Menú eliminado.');
                loadMenus();
            } else {
                handleAdminError(res, data, 'Error al eliminar menú.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al eliminar menú.');
        }
    };
}

function showCreateMenuModal() {
    const html = `
        <div style="text-align: left;">
            <label>Nombre:</label>
            <input type="text" id="create-menu-nombre" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Funcionalidad ID (Dejar en blanco para NULL):</label>
            <input type="number" id="create-menu-func" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Parent ID (Dejar en blanco para NULL):</label>
            <input type="number" id="create-menu-parent" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>Orden:</label>
            <input type="number" id="create-menu-orden" value="0" class="form-input" style="width: 100%; margin-bottom: 10px;">
            <label>
                <input type="checkbox" id="create-menu-publico"> Público
            </label>
            <label style="margin-left: 10px;">
                <input type="checkbox" id="create-menu-activo" checked> Activo
            </label>
            <br>
            <button id="btn-save-new-menu" class="btn btn-primary" style="margin-top: 10px;">Crear</button>
            <button id="btn-cancel-new-menu" class="btn btn-secondary" style="margin-top: 10px;">Cancelar</button>
        </div>
    `;

    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Crear Nuevo Menú</h3>` + html;
    buttonsContainer.innerHTML = '';
    overlay.classList.add('active');

    document.getElementById('btn-cancel-new-menu').onclick = () => {
        overlay.classList.remove('active');
    };

    document.getElementById('btn-save-new-menu').onclick = async () => {
        const nombre = document.getElementById('create-menu-nombre').value;
        const func_val = document.getElementById('create-menu-func').value;
        const parent_val = document.getElementById('create-menu-parent').value;
        const orden = parseInt(document.getElementById('create-menu-orden').value) || 0;
        const publico = document.getElementById('create-menu-publico').checked;
        const activo = document.getElementById('create-menu-activo').checked;

        const funcionalidad_id = func_val === '' ? null : parseInt(func_val);
        const parent_id = parent_val === '' ? null : parseInt(parent_val);

        try {
            const res = await fetch('/api/admin/menus', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ nombre, funcionalidad_id, parent_id, orden, publico, activo })
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Menú creado.');
                loadMenus();
            } else {
                handleAdminError(res, data, 'Error al crear menú.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al crear menú.');
        }
    };
}

async function showEditAccesoModal(a) {
    if (a.estado === 'revocado') {
        if (window.showModal) window.showModal('No se puede editar un acceso con estatus revocado.');
        return;
    }

    let preselectedPermIds = [];
    try {
        const pRes = await fetch(`/api/admin/accesos/${a.id}/permisos`);
        if (pRes.ok) {
            preselectedPermIds = await pRes.json();
        }
    } catch (e) {
        console.warn('Error fetching permisos for acceso:', e);
    }

    if ((!preselectedPermIds || preselectedPermIds.length === 0) && Array.isArray(a.permisos) && a.permisos.length > 0) {
        preselectedPermIds = a.permisos.map(p => typeof p === 'object' ? p.id : parseInt(p));
    }

    const html = `
        <div style="text-align: left; max-height: 480px; overflow-y: auto;">
            <label>Tipo de Acceso:</label>
            <select id="edit-acceso-tipo" class="form-input" style="width: 100%; margin-bottom: 10px;" onchange="toggleEditAccesoDates()">
                <option value="temporal" ${a.tipo_acceso === 'temporal' ? 'selected' : ''}>Temporal</option>
                <option value="permanente" ${a.tipo_acceso === 'permanente' ? 'selected' : ''}>Permanente</option>
            </select>

            <div id="edit-acceso-fechas" style="display: ${a.tipo_acceso === 'temporal' ? 'block' : 'none'};">
                <label>Fecha y Hora de Inicio:</label>
                <input type="datetime-local" id="edit-acceso-inicio" class="form-input" style="width: 100%; margin-bottom: 10px;" value="${a.fecha_inicio ? new Date(new Date(a.fecha_inicio).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''}">

                <label>Fecha y Hora de Fin:</label>
                <input type="datetime-local" id="edit-acceso-fin" class="form-input" style="width: 100%; margin-bottom: 10px;" value="${a.fecha_fin ? new Date(new Date(a.fecha_fin).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''}">
            </div>

            <div id="edit-acceso-perms-container"></div>
        </div>
    `;

    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');

    textElement.innerHTML = `<h3>Editar Acceso de ${escapeHTML(a.usuario_nombre)} a ${escapeHTML(a.funcionalidad_nombre)}</h3>` + html;

    buttonsContainer.innerHTML = `
        <button id="btn-save-edit-acceso" class="btn btn-primary">Guardar</button>
        <button id="btn-cancel-edit-acceso" class="btn btn-secondary">Cancelar</button>
    `;

    overlay.classList.add('active');

    const editPermsContainer = document.getElementById('edit-acceso-perms-container');
    if (editPermsContainer) {
        await renderFunctionalityPermissionsSection(editPermsContainer, a.funcionalidad_id, preselectedPermIds);
    }

    window.toggleEditAccesoDates = () => {
         const tipo = document.getElementById('edit-acceso-tipo').value;
         document.getElementById('edit-acceso-fechas').style.display = tipo === 'temporal' ? 'block' : 'none';
    };

    document.getElementById('btn-cancel-edit-acceso').onclick = () => overlay.classList.remove('active');
    document.getElementById('btn-save-edit-acceso').onclick = async () => {
        const tipo_acceso = document.getElementById('edit-acceso-tipo').value;
        const fecha_inicio = document.getElementById('edit-acceso-inicio').value;
        const fecha_fin = document.getElementById('edit-acceso-fin').value;
        const selectedPermisos = Array.from(document.querySelectorAll('#edit-acceso-perms-container .acceso-perm-checkbox:checked')).map(cb => parseInt(cb.value));

        try {
            const res = await fetch(`/api/admin/accesos/${a.id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    tipo_acceso,
                    fecha_inicio: fecha_inicio ? fecha_inicio.replace('T', ' ') + ':00' : null,
                    fecha_fin: fecha_fin ? fecha_fin.replace('T', ' ') + ':00' : null,
                    permisos: selectedPermisos
                })
            });
            const data = await res.json();
            overlay.classList.remove('active');
            if (res.ok) {
                window.showModal('Acceso actualizado exitosamente.');
                broadcastRbacUpdate();
                loadAccesos();
            } else {
                handleAdminError(res, data, 'Error al actualizar el acceso.');
            }
        } catch (e) {
            console.error(e);
            window.showModal('Error al actualizar el acceso.');
        }
    };
}

document.addEventListener('DOMContentLoaded', () => {
    // Search for Accesos
    const accesosTabContent = document.getElementById('admin-accesos');
    if (accesosTabContent) {
        const header = accesosTabContent.querySelector('.admin-header');
        if (header) {
            const controlsDiv = document.createElement('div');
            controlsDiv.className = 'admin-controls';
            controlsDiv.style.marginBottom = '15px';

            const searchInput = document.createElement('input');
            searchInput.type = 'text';
            searchInput.id = 'search-accesos';
            searchInput.placeholder = 'Buscar accesos...';
            searchInput.className = 'form-input';

            controlsDiv.appendChild(searchInput);
            header.after(controlsDiv);

            searchInput.addEventListener('input', (e) => {
                const term = e.target.value.toLowerCase();
                const rows = document.querySelectorAll('#admin-accesos-tbody tr');
                rows.forEach(row => {
                    if (row.children.length === 1 && row.children[0].colSpan > 1) return; // skip empty state
                    const text = row.textContent.toLowerCase();
                    row.style.display = text.includes(term) ? '' : 'none';
                });
            });
        }
    }
});

// =============================================================================
// GESTIÓN DE ASOCIADOS EN PANEL ADMINISTRATIVO
// =============================================================================

let currentAsociadosFilter = '';

async function loadAsociados(statusFilter = currentAsociadosFilter) {
    currentAsociadosFilter = statusFilter || '';
    const tbody = document.getElementById('admin-asociados-tbody');
    if (tbody) tbody.innerHTML = '';

    if (window.userAdminPermissions && !window.userAdminPermissions.has('asociados.read')) {
        return;
    }

    try {
        const url = `/api/admin/asociados${currentAsociadosFilter ? '?estatus=' + encodeURIComponent(currentAsociadosFilter) : ''}`;
        const response = await fetch(url);
        if (response.status === 401 || response.status === 403) {
            if (tbody) tbody.innerHTML = '';
            if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            return;
        }
        if (!response.ok) {
            if (tbody) tbody.innerHTML = '';
            const errData = await response.json().catch(() => ({}));
            if (isUnauthorizedResponse(response, errData)) {
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            } else {
                if (window.showModal) window.showModal('Error al cargar asociados.');
            }
            return;
        }

        const data = await response.json();
        if (tbody) tbody.innerHTML = '';

        if (!data || data.length === 0) {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td colspan="10" style="text-align: center; color: #777; padding: 25px;">No se encontraron solicitudes de asociados.</td>`;
            tbody.appendChild(tr);
            return;
        }

        data.forEach(s => {
            const tr = document.createElement('tr');

            // 1. ID
            const tdId = document.createElement('td');
            tdId.textContent = s.id;
            tr.appendChild(tdId);

            // 2. Candidato (Nombre)
            const tdNombre = document.createElement('td');
            tdNombre.textContent = s.nombre;
            tr.appendChild(tdNombre);

            // 3. Usuario
            const tdUsuario = document.createElement('td');
            tdUsuario.textContent = s.usuario;
            tr.appendChild(tdUsuario);

            // 4. Correo
            const tdEmail = document.createElement('td');
            tdEmail.textContent = s.email;
            tr.appendChild(tdEmail);

            // 5. Teléfono
            const tdTel = document.createElement('td');
            tdTel.textContent = s.telefono || '—';
            tr.appendChild(tdTel);

            // 6. Servicio
            const tdServ = document.createElement('td');
            if (s.servicio_id === 999 && s.nombre_servicio_otro) {
                tdServ.textContent = `Otros (${s.nombre_servicio_otro})`;
            } else {
                tdServ.textContent = s.servicio_nombre || '—';
            }
            tr.appendChild(tdServ);

            // 7. Estado
            const tdStatus = document.createElement('td');
            let badgeClass = 'badge-por-aprobar';
            let labelStatus = 'Por aprobar';
            if (s.estatus === 'mas_informacion') { badgeClass = 'badge-mas-informacion'; labelStatus = 'Más información'; }
            if (s.estatus === 'autorizado') { badgeClass = 'badge-autorizado'; labelStatus = 'Autorizado'; }
            if (s.estatus === 'rechazado') { badgeClass = 'badge-rechazado'; labelStatus = 'Rechazado'; }
            tdStatus.innerHTML = `<span class="asociado-badge ${badgeClass}">${labelStatus}</span>`;
            tr.appendChild(tdStatus);

            // 8. Correo Validado
            const tdEmailVal = document.createElement('td');
            if (s.correo_validado) {
                tdEmailVal.innerHTML = `<span class="badge-correo-ok"><i class="fas fa-check"></i> Validado</span>`;
            } else {
                tdEmailVal.innerHTML = `<span class="badge-correo-pending"><i class="fas fa-clock"></i> Pendiente</span>`;
            }
            tr.appendChild(tdEmailVal);

            // 9. Fecha Solicitud
            const tdFecha = document.createElement('td');
            tdFecha.textContent = s.fecha_solicitud ? new Date(s.fecha_solicitud).toLocaleDateString('es-MX', { year: 'numeric', month: 'short', day: 'numeric' }) : '—';
            tr.appendChild(tdFecha);

            // 10. Acciones
            const tdActions = document.createElement('td');
            tdActions.className = 'admin-actions-cell';
            const actionsGroup = createAdminActionsGroup();

            const viewBtn = createAdminActionButton({
                type: 'view',
                icon: 'fas fa-eye',
                title: 'Ver detalle de la solicitud',
                srText: 'Detalle',
                onClick: () => showAsociadoDetalle(s.id)
            });
            actionsGroup.appendChild(viewBtn);
            tdActions.appendChild(actionsGroup);
            tr.appendChild(tdActions);

            tbody.appendChild(tr);
        });

    } catch (error) {
        console.error('Error al cargar asociados:', error);
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="10" style="text-align: center; color: #dc3545; padding: 20px;">Error al cargar asociados.</td></tr>`;
        }
    }
}

// Inicializar listeners de filtros de Asociados y modal
document.addEventListener('DOMContentLoaded', () => {
    const filterBtns = document.querySelectorAll('.btn-filter-asociado');
    filterBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            filterBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            const status = btn.getAttribute('data-status');
            loadAsociados(status);
        });
    });

    const btnCerrarModal = document.getElementById('btn-cerrar-modal-asociado');
    const modalAsociado = document.getElementById('modal-asociado-detalle');
    if (btnCerrarModal && modalAsociado) {
        btnCerrarModal.addEventListener('click', () => {
            modalAsociado.style.display = 'none';
        });
        modalAsociado.addEventListener('click', (e) => {
            if (e.target === modalAsociado) modalAsociado.style.display = 'none';
        });
    }
});

async function showAsociadoDetalle(id) {
    const modal = document.getElementById('modal-asociado-detalle');
    const body = document.getElementById('modal-asociado-detalle-body');
    if (!modal || !body) return;

    body.innerHTML = '<div style="text-align: center; padding: 30px;"><i class="fas fa-spinner fa-spin fa-2x"></i><p>Cargando información...</p></div>';
    modal.style.display = 'flex';

    try {
        const res = await fetch(`/api/admin/asociados/${id}`);
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            if (isUnauthorizedResponse(res, err)) {
                body.innerHTML = `<div style="color: #dc3545; padding: 20px; text-align: center;"><p>${STANDARD_UNAUTHORIZED_MESSAGE}</p><button type="button" class="btn btn-secondary" onclick="document.getElementById('modal-asociado-detalle').style.display='none'">Cerrar</button></div>`;
                return;
            }
            throw new Error(err.error || 'No se pudo obtener la solicitud.');
        }

        const data = await res.json();
        const s = data.solicitud;
        const historial = data.historial || [];

        let statusBadge = 'badge-por-aprobar';
        let statusLabel = 'Por aprobar';
        if (s.estatus === 'mas_informacion') { statusBadge = 'badge-mas-informacion'; statusLabel = 'Más información'; }
        if (s.estatus === 'autorizado') { statusBadge = 'badge-autorizado'; statusLabel = 'Autorizado'; }
        if (s.estatus === 'rechazado') { statusBadge = 'badge-rechazado'; statusLabel = 'Rechazado'; }

        const correoValidadoHtml = s.correo_validado
            ? `<span class="badge-correo-ok"><i class="fas fa-check"></i> Validado</span>`
            : `<span class="badge-correo-pending"><i class="fas fa-clock"></i> Pendiente de validación</span>`;

        const userActivoHtml = s.usuario_activo
            ? `<span style="color: #28a745; font-weight: bold;">Activo</span>`
            : `<span style="color: #6c757d; font-weight: bold;">Inactivo</span>`;

        let historialHtml = '';
        if (historial.length > 0) {
            historialHtml = `
                <div class="detalle-section">
                    <div class="detalle-title">Historial de Revisiones</div>
                    <ul style="padding-left: 20px; margin: 0; font-size: 13px; color: #555;">
                        ${historial.map(h => `
                            <li style="margin-bottom: 6px;">
                                <strong>${new Date(h.fecha).toLocaleString('es-MX')}:</strong>
                                ${escapeHTML(h.estatus_anterior || 'Inicio')} &rarr; <strong>${escapeHTML(h.estatus_nuevo)}</strong>
                                ${h.observaciones ? ` — <em>${escapeHTML(h.observaciones)}</em>` : ''}
                            </li>
                        `).join('')}
                    </ul>
                </div>
            `;
        }

        const actionsHtml = s.estatus !== 'autorizado' ? `
            <div class="detalle-actions-bar">
                <button type="button" class="btn btn-secondary" onclick="document.getElementById('modal-asociado-detalle').style.display='none'">Cerrar</button>
                <button type="button" class="btn btn-warning" id="btn-asoc-mas-info" style="background-color: #ffc107; color: #212529; border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; font-weight: 600;">
                    <i class="fas fa-question-circle"></i> Pedir más información
                </button>
                <button type="button" class="btn btn-danger" id="btn-asoc-rechazar" style="background-color: #dc3545; color: white; border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; font-weight: 600;">
                    <i class="fas fa-ban"></i> Rechazar
                </button>
                <button type="button" class="btn btn-success" id="btn-asoc-autorizar" style="background-color: #28a745; color: white; border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; font-weight: 600;">
                    <i class="fas fa-check-circle"></i> Autorizar
                </button>
            </div>
        ` : `
            <div class="detalle-actions-bar">
                <button type="button" class="btn btn-secondary" onclick="document.getElementById('modal-asociado-detalle').style.display='none'">Cerrar</button>
            </div>
        `;

        body.innerHTML = `
            <div class="detalle-section">
                <div class="detalle-title">Datos del Candidato</div>
                <div class="detalle-grid">
                    <div class="detalle-item"><strong>Nombre:</strong> ${escapeHTML(s.nombre)}</div>
                    <div class="detalle-item"><strong>Usuario:</strong> ${escapeHTML(s.usuario)}</div>
                    <div class="detalle-item"><strong>Correo:</strong> ${escapeHTML(s.email)}</div>
                    <div class="detalle-item"><strong>Teléfono:</strong> ${escapeHTML(s.telefono || 'No proporcionado')}</div>
                    <div class="detalle-item"><strong>Estado del Usuario:</strong> ${userActivoHtml}</div>
                </div>
            </div>

            <div class="detalle-section">
                <div class="detalle-title">Validación de Correo</div>
                <div class="detalle-item">${correoValidadoHtml}</div>
            </div>

            <div class="detalle-section">
                <div class="detalle-title">Servicio Ofrecido</div>
                <div class="detalle-item" style="margin-bottom: 8px;">
                    <strong>Servicio:</strong> ${escapeHTML(s.servicio_id === 999 && s.nombre_servicio_otro ? `Otros — ${s.nombre_servicio_otro}` : s.servicio_nombre)}
                </div>
                <div class="detalle-title" style="margin-top: 10px;">Descripción detallada:</div>
                <div class="detalle-desc-box">${escapeHTML(s.descripcion_servicio)}</div>
            </div>

            <div class="detalle-section">
                <div class="detalle-title">Estado de la Solicitud</div>
                <div class="detalle-grid">
                    <div class="detalle-item"><strong>Estado actual:</strong> <span class="asociado-badge ${statusBadge}">${statusLabel}</span></div>
                    <div class="detalle-item"><strong>Fecha solicitud:</strong> ${new Date(s.fecha_solicitud).toLocaleString('es-MX')}</div>
                    ${s.revisor_nombre ? `<div class="detalle-item"><strong>Revisado por:</strong> ${escapeHTML(s.revisor_nombre)}</div>` : ''}
                </div>
                ${s.observaciones ? `
                    <div style="margin-top: 10px;">
                        <strong>Observaciones vigentes:</strong>
                        <div class="detalle-desc-box" style="margin-top: 5px; background: #fff8e1; border-color: #ffe082;">${escapeHTML(s.observaciones)}</div>
                    </div>
                ` : ''}
            </div>

            ${historialHtml}
            ${actionsHtml}
        `;

        // Vincular acciones (asignación directa de onclick para evitar acumulación de listeners)
        const btnAutorizar = document.getElementById('btn-asoc-autorizar');
        if (btnAutorizar) {
            btnAutorizar.onclick = () => autorizarAsociado(s);
        }

        const btnRechazar = document.getElementById('btn-asoc-rechazar');
        if (btnRechazar) {
            btnRechazar.onclick = () => pedirObservacionesRechazo(s);
        }

        const btnMasInfo = document.getElementById('btn-asoc-mas-info');
        if (btnMasInfo) {
            btnMasInfo.onclick = () => pedirObservacionesMasInfo(s);
        }

    } catch (err) {
        console.error('Error in showAsociadoDetalle:', err);
        body.innerHTML = `<div style="color: #dc3545; padding: 20px; text-align: center;"><p>Error al cargar el detalle: ${escapeHTML(err.message)}</p><button type="button" class="btn btn-secondary" onclick="document.getElementById('modal-asociado-detalle').style.display='none'">Cerrar</button></div>`;
    }
}

function closeCustomModal() {
    const overlay = document.getElementById('custom-modal');
    if (overlay) {
        overlay.classList.remove('active');
        overlay.style.removeProperty('display');
        const btns = document.getElementById('custom-modal-buttons');
        if (btns) btns.innerHTML = '';
        const msg = document.getElementById('custom-modal-message');
        if (msg) msg.innerHTML = '';
    }
}

async function autorizarAsociado(s) {
    if (!s.correo_validado) {
        window.showModal('No se puede autorizar la solicitud: el correo electrónico del candidato aún no ha sido validado.');
        return;
    }

    const confirmed = await window.showConfirm(
        `¿Confirmas que deseas autorizar a ${s.nombre} como Asociado de Idealandia y activar su cuenta?`,
        { confirmText: 'Confirmar', cancelText: 'Cancelar' }
    );
    if (!confirmed) return;

    try {
        const res = await fetch(`/api/admin/asociados/${s.id}/autorizar`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        });
        const data = await res.json();
        if (res.ok) {
            window.showModal(data.message || 'Solicitud autorizada exitosamente.');
            document.getElementById('modal-asociado-detalle').style.display = 'none';
            loadAsociados();
        } else {
            handleAdminError(res, data, 'Error al autorizar la solicitud.');
        }
    } catch (error) {
        console.error('Error al autorizar:', error);
        window.showModal('Error interno al autorizar la solicitud.');
    }
}

function pedirObservacionesRechazo(s) {
    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');
    if (!overlay || !textElement || !buttonsContainer) return;

    overlay.style.removeProperty('display');

    textElement.innerHTML = `
        <div style="text-align: left;">
            <h4 style="margin: 0 0 10px 0; color: #dc3545;">Rechazar Solicitud de Asociado</h4>
            <p style="margin-bottom: 10px; font-size: 14px;">Indica obligatoriamente el motivo / observaciones del rechazo para informar a <strong>${escapeHTML(s.nombre)}</strong>:</p>
            <textarea id="modal-input-rechazo" rows="4" style="width: 100%; padding: 8px; border: 1px solid #ced4da; border-radius: 4px; font-family: inherit; font-size: 14px; box-sizing: border-box;" placeholder="Escribe aquí las observaciones obligatorias..."></textarea>
            <span id="error-input-rechazo" style="color: #dc3545; font-size: 12px; display: none; margin-top: 4px;"></span>
        </div>
    `;

    buttonsContainer.innerHTML = '';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'custom-modal-btn secondary';
    cancelBtn.textContent = 'Cancelar';
    cancelBtn.onclick = () => { closeCustomModal(); };

    const confirmBtn = document.createElement('button');
    confirmBtn.className = 'custom-modal-btn primary';
    confirmBtn.style.backgroundColor = '#dc3545';
    confirmBtn.textContent = 'Rechazar solicitud';
    confirmBtn.onclick = async () => {
        const textarea = document.getElementById('modal-input-rechazo');
        const errSpan = document.getElementById('error-input-rechazo');
        const observaciones = textarea ? textarea.value.trim() : '';

        if (!observaciones) {
            if (errSpan) {
                errSpan.textContent = 'Las observaciones son obligatorias para rechazar la solicitud.';
                errSpan.style.display = 'block';
            }
            if (textarea) textarea.focus();
            return;
        }

        try {
            confirmBtn.disabled = true;
            confirmBtn.textContent = 'Rechazando...';
            const res = await fetch(`/api/admin/asociados/${s.id}/rechazar`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ observaciones })
            });
            const data = await res.json();
            closeCustomModal();

            if (res.ok) {
                window.showModal(data.message || 'Solicitud rechazada correctamente.');
                document.getElementById('modal-asociado-detalle').style.display = 'none';
                loadAsociados();
            } else {
                handleAdminError(res, data, 'Error al rechazar la solicitud.');
            }
        } catch (err) {
            console.error('Error al rechazar:', err);
            closeCustomModal();
            window.showModal('Error interno al rechazar la solicitud.');
        }
    };

    buttonsContainer.appendChild(cancelBtn);
    buttonsContainer.appendChild(confirmBtn);
    overlay.classList.add('active');
    setTimeout(() => {
        const t = document.getElementById('modal-input-rechazo');
        if (t) t.focus();
    }, 100);
}

function pedirObservacionesMasInfo(s) {
    const overlay = document.getElementById('custom-modal');
    const textElement = document.getElementById('custom-modal-message');
    const buttonsContainer = document.getElementById('custom-modal-buttons');
    if (!overlay || !textElement || !buttonsContainer) return;

    overlay.style.removeProperty('display');

    textElement.innerHTML = `
        <div style="text-align: left;">
            <h4 style="margin: 0 0 10px 0; color: #d39e00;">Solicitar Información Adicional</h4>
            <p style="margin-bottom: 10px; font-size: 14px;">¿Qué información necesita proporcionar <strong>${escapeHTML(s.nombre)}</strong> para continuar su solicitud?</p>
            <textarea id="modal-input-mas-info" rows="4" style="width: 100%; padding: 8px; border: 1px solid #ced4da; border-radius: 4px; font-family: inherit; font-size: 14px; box-sizing: border-box;" placeholder="Ejemplo: Por favor especifica qué incluye el servicio y qué experiencia tienes..."></textarea>
            <span id="error-input-mas-info" style="color: #dc3545; font-size: 12px; display: none; margin-top: 4px;"></span>
        </div>
    `;

    buttonsContainer.innerHTML = '';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'custom-modal-btn secondary';
    cancelBtn.textContent = 'Cancelar';
    cancelBtn.onclick = () => { closeCustomModal(); };

    const confirmBtn = document.createElement('button');
    confirmBtn.className = 'custom-modal-btn primary';
    confirmBtn.style.backgroundColor = '#17a2b8';
    confirmBtn.textContent = 'Solicitar información';
    confirmBtn.onclick = async () => {
        const textarea = document.getElementById('modal-input-mas-info');
        const errSpan = document.getElementById('error-input-mas-info');
        const observaciones = textarea ? textarea.value.trim() : '';

        if (!observaciones) {
            if (errSpan) {
                errSpan.textContent = 'Debes especificar qué información adicional se requiere.';
                errSpan.style.display = 'block';
            }
            if (textarea) textarea.focus();
            return;
        }

        try {
            confirmBtn.disabled = true;
            confirmBtn.textContent = 'Enviando...';
            const res = await fetch(`/api/admin/asociados/${s.id}/mas-informacion`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ observaciones })
            });
            const data = await res.json();
            closeCustomModal();

            if (res.ok) {
                if (data.warning) {
                    window.showModal(data.warning);
                } else {
                    window.showModal(data.message || 'Solicitud de información enviada correctamente al candidato.');
                }
                document.getElementById('modal-asociado-detalle').style.display = 'none';
                loadAsociados();
            } else {
                handleAdminError(res, data, 'Error al solicitar más información.');
            }
        } catch (err) {
            console.error('Error al pedir más información:', err);
            closeCustomModal();
            window.showModal('Error interno al solicitar más información.');
        }
    };

    buttonsContainer.appendChild(cancelBtn);
    buttonsContainer.appendChild(confirmBtn);
    overlay.classList.add('active');
    setTimeout(() => {
        const t = document.getElementById('modal-input-mas-info');
        if (t) t.focus();
    }, 100);
}

window.loadAsociados = loadAsociados;
window.showAsociadoDetalle = showAsociadoDetalle;


// =============================================================================
// ADMINISTRACIÓN - MÓDULO FINANZAS (INSTITUCIONES, ESQUEMAS Y TRAMOS)
// =============================================================================

let finanzasInstitucionesCache = [];

function initAdminBlocks() {
    const blockBtns = document.querySelectorAll('.admin-nav-block-btn');
    const blocks = document.querySelectorAll('.admin-main-block');

    blockBtns.forEach(btn => {
        if (btn.dataset.configured) return;
        btn.dataset.configured = 'true';
        btn.addEventListener('click', () => {
            const blockId = btn.getAttribute('data-block');

            // Control de acceso RBAC por bloque principal
            if (blockId === 'admin-block-contexto') {
                if (window.userAdminPermissions && !window.userAdminPermissions.has('contexto.read')) {
                    if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
                    return;
                }
            } else if (blockId === 'admin-block-finanzas') {
                if (window.userAdminPermissions && !window.userAdminPermissions.has('finanzas.read')) {
                    if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
                    return;
                }
            } else if (blockId === 'admin-block-consola') {
                const consolaPerms = ['usuarios.read', 'roles.read', 'permisos.read', 'funcionalidades.read', 'menus.read', 'admin.access', 'asociados.read'];
                const hasConsola = consolaPerms.some(p => window.userAdminPermissions && window.userAdminPermissions.has(p));
                if (window.userAdminPermissions && !hasConsola) {
                    if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
                    return;
                }
            } else if (blockId === 'admin-block-pensiones') {
                const hasPensiones = window.userAdminPermissions && (window.userAdminPermissions.has('asesoria_pensiones.read') || window.userAdminPermissions.has('asesoria_pensiones.update'));
                if (!hasPensiones) {
                    if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
                    return;
                }
            } else if (blockId === 'admin-block-notificaciones') {
                const notifPerms = ['notificaciones.read', 'notificaciones.update', 'notificaciones.test', 'notificaciones.logs', 'notificaciones.gateway.read', 'notificaciones.gateway.manage'];
                const hasNotif = notifPerms.some(p => window.userAdminPermissions && window.userAdminPermissions.has(p));
                if (!hasNotif) {
                    if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
                    return;
                }
            }

            blockBtns.forEach(b => {
                b.classList.remove('active');
                b.style.background = '#f8fafc';
                b.style.color = '#475569';
                b.style.border = '1px solid #cbd5e1';
            });
            blocks.forEach(bl => bl.style.display = 'none');

            btn.classList.add('active');
            btn.style.background = '#2563eb';
            btn.style.color = '#ffffff';
            btn.style.border = 'none';

            const activeBlock = document.getElementById(blockId);
            if (activeBlock) {
                activeBlock.style.display = 'block';
            }

            if (blockId === 'admin-block-finanzas') {
                const subtabActiva = document.querySelector('.admin-finanzas-subtab-btn.active');
                const targetSubtab = subtabActiva ? subtabActiva.getAttribute('data-finanzastab') : 'admin-finanzas-instituciones';
                if (targetSubtab === 'admin-finanzas-instituciones') loadFinanzasInstituciones();
                else if (targetSubtab === 'admin-finanzas-tasas') loadFinanzasTasas();
                else if (targetSubtab === 'admin-finanzas-estrategias') loadFinanzasEstrategias();
            } else if (blockId === 'admin-block-contexto') {
                loadAiContexto();
            } else if (blockId === 'admin-block-pensiones') {
                const subtabActiva = document.querySelector('.admin-pensiones-subtab-btn.active');
                const targetSubtab = subtabActiva ? subtabActiva.getAttribute('data-pensionestab') : 'admin-pensiones-catalogo';
                if (targetSubtab === 'admin-pensiones-catalogo') loadPensionesIndicadores();
                else if (targetSubtab === 'admin-pensiones-historial') loadPensionesHistorial();
                else if (targetSubtab === 'admin-pensiones-syncs') loadPensionesSyncs();
            } else if (blockId === 'admin-block-notificaciones') {
                if (typeof loadNotificacionesActiveSubtab === 'function') loadNotificacionesActiveSubtab();
            }
        });
    });

    // Subtabs de Pensiones
    const pensionesSubtabBtns = document.querySelectorAll('.admin-pensiones-subtab-btn');
    pensionesSubtabBtns.forEach(btn => {
        if (btn.dataset.configured) return;
        btn.dataset.configured = 'true';
        btn.addEventListener('click', () => {
            const target = btn.getAttribute('data-pensionestab');
            pensionesSubtabBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');

            document.querySelectorAll('.admin-pensiones-content').forEach(c => c.style.display = 'none');
            const targetContent = document.getElementById(target);
            if (targetContent) targetContent.style.display = 'block';

            if (target === 'admin-pensiones-catalogo') loadPensionesIndicadores();
            else if (target === 'admin-pensiones-historial') loadPensionesHistorial();
            else if (target === 'admin-pensiones-syncs') loadPensionesSyncs();
        });
    });

    if (typeof initPensionesAdmin === 'function') {
        initPensionesAdmin();
    }
    if (typeof initNotificacionesAdmin === 'function') {
        initNotificacionesAdmin();
    }

    // Subtabs de Finanzas
    const finanzasSubtabBtns = document.querySelectorAll('.admin-finanzas-subtab-btn');
    finanzasSubtabBtns.forEach(btn => {
        if (btn.dataset.configured) return;
        btn.dataset.configured = 'true';
        btn.addEventListener('click', () => {
            const target = btn.getAttribute('data-finanzastab');
            finanzasSubtabBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');

            document.querySelectorAll('.admin-finanzas-content').forEach(c => c.style.display = 'none');
            const targetContent = document.getElementById(target);
            if (targetContent) targetContent.style.display = 'block';

            if (target === 'admin-finanzas-instituciones') loadFinanzasInstituciones();
            else if (target === 'admin-finanzas-tasas') loadFinanzasTasas();
            else if (target === 'admin-finanzas-estrategias') loadFinanzasEstrategias();
        });
    });

    // Filtro por institución en pestaña de tasas
    const filtroInstSelect = document.getElementById('admin-finanzas-filtro-inst');
    if (filtroInstSelect && !filtroInstSelect.dataset.configured) {
        filtroInstSelect.dataset.configured = 'true';
        filtroInstSelect.addEventListener('change', () => {
            renderizarEsquemasContainer(filtroInstSelect.value);
        });
    }

    // Botones de alta
    const btnNuevaInst = document.getElementById('admin-btn-nueva-institucion');
    if (btnNuevaInst && !btnNuevaInst.dataset.configured) {
        btnNuevaInst.dataset.configured = 'true';
        btnNuevaInst.addEventListener('click', () => abrirModalNuevaInstitucion());
    }

    const btnNuevoEsq = document.getElementById('admin-btn-nuevo-esquema');
    if (btnNuevoEsq && !btnNuevoEsq.dataset.configured) {
        btnNuevoEsq.dataset.configured = 'true';
        btnNuevoEsq.addEventListener('click', () => abrirModalNuevoEsquema());
    }

    // Modal eventos - Institución
    const modalInst = document.getElementById('modal-finanzas-institucion');
    const btnCerrarModalInst = document.getElementById('btn-cerrar-modal-finanzas-inst');
    const btnCancelarModalInst = document.getElementById('btn-cancelar-modal-finanzas-inst');
    const btnInstAgregarTramo = document.getElementById('btn-inst-agregar-tramo');
    const formInst = document.getElementById('form-finanzas-institucion');

    const cerrarModalInst = () => {
        if (modalInst) modalInst.style.display = 'none';
    };
    if (btnCerrarModalInst) btnCerrarModalInst.onclick = cerrarModalInst;
    if (btnCancelarModalInst) btnCancelarModalInst.onclick = cerrarModalInst;

    if (btnInstAgregarTramo && !btnInstAgregarTramo.dataset.configured) {
        btnInstAgregarTramo.dataset.configured = 'true';
        btnInstAgregarTramo.addEventListener('click', () => agregarFilaTramoInstForm());
    }

    const btnInstAgregarRestriccion = document.getElementById('btn-inst-agregar-restriccion');
    if (btnInstAgregarRestriccion && !btnInstAgregarRestriccion.dataset.configured) {
        btnInstAgregarRestriccion.dataset.configured = 'true';
        btnInstAgregarRestriccion.addEventListener('click', () => agregarFilaRestriccionInstForm());
    }

    if (formInst && !formInst.dataset.configured) {
        formInst.dataset.configured = 'true';
        formInst.addEventListener('submit', async (e) => {
            e.preventDefault();
            await guardarInstitucionForm();
        });
    }

    const selectTipoProt = document.getElementById('finanzas-inst-tipo-proteccion');
    const inputLimiteUdis = document.getElementById('finanzas-inst-limite-udis');
    if (selectTipoProt && !selectTipoProt.dataset.configured) {
        selectTipoProt.dataset.configured = 'true';
        selectTipoProt.addEventListener('change', () => {
            const val = selectTipoProt.value;
            if (inputLimiteUdis) {
                if (val === 'IPAB') {
                    inputLimiteUdis.value = 400000;
                } else if (val === 'PROSOFIPO' || val === 'FOCOOP') {
                    inputLimiteUdis.value = 25000;
                } else if (val === 'Sin protección') {
                    inputLimiteUdis.value = 0;
                }
            }
            actualizarPreviewPesosProteccionModal();
        });
    }
    if (inputLimiteUdis && !inputLimiteUdis.dataset.configured) {
        inputLimiteUdis.dataset.configured = 'true';
        inputLimiteUdis.addEventListener('input', () => {
            actualizarPreviewPesosProteccionModal();
        });
    }

    // Modal eventos - Esquema
    const modalEsq = document.getElementById('modal-finanzas-esquema');
    const btnCerrarModalEsq = document.getElementById('btn-cerrar-modal-finanzas-esq');
    const btnCancelarModalEsq = document.getElementById('btn-cancelar-modal-finanzas-esq');
    const btnAgregarTramo = document.getElementById('btn-agregar-tramo-form');
    const formEsq = document.getElementById('form-finanzas-esquema');

    const cerrarModalEsq = () => {
        if (modalEsq) modalEsq.style.display = 'none';
    };
    if (btnCerrarModalEsq) btnCerrarModalEsq.onclick = cerrarModalEsq;
    if (btnCancelarModalEsq) btnCancelarModalEsq.onclick = cerrarModalEsq;

    if (btnAgregarTramo && !btnAgregarTramo.dataset.configured) {
        btnAgregarTramo.dataset.configured = 'true';
        btnAgregarTramo.addEventListener('click', () => agregarFilaTramoForm());
    }

    if (formEsq && !formEsq.dataset.configured) {
        formEsq.dataset.configured = 'true';
        formEsq.addEventListener('submit', async (e) => {
            e.preventDefault();
            await guardarEsquemaForm();
        });
    }
}

async function loadFinanzasInstituciones() {
    const tbody = document.getElementById('admin-finanzas-instituciones-tbody');
    if (!tbody) return;

    tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; padding: 20px;"><i class="fas fa-spinner fa-spin"></i> Cargando instituciones...</td></tr>';

    try {
        const res = await fetch('/api/admin/finanzas/instituciones');
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            handleAdminError(res, data, 'Error al cargar instituciones financieras.');
            return;
        }

        const data = await res.json();
        finanzasInstitucionesCache = Array.isArray(data.instituciones) ? data.instituciones : [];

        tbody.innerHTML = '';
        if (finanzasInstitucionesCache.length === 0) {
            tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; padding: 20px; color: #64748b;">No hay instituciones registradas.</td></tr>';
            return;
        }

        const tipoMap = {
            'B': { label: 'Banco', color: '#1d4ed8', bg: '#dbeafe' },
            'S': { label: 'Sofipo', color: '#047857', bg: '#d1fae5' },
            'F': { label: 'Fintech', color: '#7c3aed', bg: '#ede9fe' },
            'O': { label: 'Otro', color: '#b45309', bg: '#fef3c7' }
        };

        const riesgoMap = {
            'Bajo': { color: '#166534', bg: '#dcfce7' },
            'Medio': { color: '#1d4ed8', bg: '#dbeafe' },
            'Alto': { color: '#c2410c', bg: '#ffedd5' },
            'Muy alto': { color: '#991b1b', bg: '#fee2e2' }
        };

        finanzasInstitucionesCache.forEach(inst => {
            const tr = document.createElement('tr');
            const tInfo = tipoMap[inst.tipo] || { label: inst.tipo || 'O', color: '#475569', bg: '#f1f5f9' };
            const rInfo = riesgoMap[inst.nivel_riesgo] || { color: '#475569', bg: '#f1f5f9' };

            // Determinar vigencia actual
            const esquemas = inst.esquemas || [];
            const esqActivo = esquemas.find(e => e.activo === 1 && (!e.fecha_fin_vigencia || e.fecha_fin_vigencia >= new Date().toISOString().slice(0, 10)));
            const vigenciaTexto = esqActivo 
                ? `<span style="color: #166534; font-weight: 600;">Desde ${esqActivo.fecha_inicio_vigencia} (${esqActivo.fecha_fin_vigencia || 'Abierta'})</span>`
                : `<span style="color: #991b1b; font-style: italic;">Sin vigencia activa</span>`;

            // Columna 1: Institución
            let td = document.createElement('td');
            const infoAdicionalTexto = inst.informacion_adicional;
            const hasInfoAdicional = infoAdicionalTexto && typeof infoAdicionalTexto === 'string' && infoAdicionalTexto.trim().length > 0;
            td.innerHTML = `<strong>${escapeHTML(inst.nombre)}</strong>${hasInfoAdicional ? ' <i class="fas fa-info-circle" style="color: #2563eb; font-size: 0.8rem;" title="Cuenta con información adicional para el simulador"></i>' : ''}`;
            tr.appendChild(td);

            // Columna 2: Tipo
            td = document.createElement('td');
            td.style.textAlign = 'center';
            td.innerHTML = `<span style="font-weight: 700; padding: 2px 8px; border-radius: 4px; background: ${tInfo.bg}; color: ${tInfo.color}; font-size: 0.82rem;">${tInfo.label}</span>`;
            tr.appendChild(td);

            // Columna 3: Riesgo
            td = document.createElement('td');
            td.style.textAlign = 'center';
            td.innerHTML = `<span style="font-weight: 700; padding: 2px 8px; border-radius: 4px; background: ${rInfo.bg}; color: ${rInfo.color}; font-size: 0.82rem;">${escapeHTML(inst.nivel_riesgo || 'Medio')}</span>`;
            tr.appendChild(td);

            // Columna 4: Monto / Plazo Mínimo
            td = document.createElement('td');
            td.style.textAlign = 'center';
            td.style.fontSize = '0.85rem';
            const mMin = parseFloat(inst.monto_minimo) || 0;
            const pMin = parseInt(inst.plazo_minimo, 10) || 1;
            td.innerHTML = `<span>$${mMin.toLocaleString('es-MX')} / <strong>${pMin}m</strong></span>`;
            tr.appendChild(td);

            // Columna 5: Protección Institucional
            td = document.createElement('td');
            td.style.textAlign = 'center';
            td.style.fontSize = '0.82rem';
            const tipoProt = inst.tipo_proteccion || 'Sin protección';
            const limUdis = parseFloat(inst.limite_proteccion_udis) || 0;
            if (tipoProt === 'Sin protección' || limUdis <= 0) {
                td.innerHTML = `<span style="color: #94a3b8; font-size: 0.78rem;">Sin protección</span>`;
            } else {
                td.innerHTML = `<span style="font-weight: 700; color: #0369a1;">${escapeHTML(tipoProt)}</span><br><small style="color: #64748b; font-weight: 600;">${limUdis.toLocaleString('es-MX')} UDIS</small>`;
            }
            tr.appendChild(td);

            // Columna 6: Condición Resumen
            td = document.createElement('td');
            td.style.fontSize = '0.85rem';
            td.style.color = '#475569';
            td.textContent = inst.condiciones_resumen || '—';
            tr.appendChild(td);

            // Columna 7: Orden
            td = document.createElement('td');
            td.style.textAlign = 'center';
            td.textContent = inst.orden_visual;
            tr.appendChild(td);

            // Columna 8: Vigencia Actual
            td = document.createElement('td');
            td.style.fontSize = '0.85rem';
            td.innerHTML = vigenciaTexto;
            tr.appendChild(td);

            // Columna 8: Acciones (Patrón homogéneo de Gestión de Menús: Editar + Toggle Activo/Inactivo)
            td = document.createElement('td');
            td.className = 'admin-actions-cell';
            const actionsGroup = createAdminActionsGroup();

            const editBtn = createAdminActionButton({
                type: 'edit',
                icon: 'fas fa-pen',
                title: 'Editar institución',
                srText: 'Editar',
                className: 'btn-edit-inst',
                onClick: () => abrirModalEditarInstitucion(inst)
            });
            actionsGroup.appendChild(editBtn);

            const toggleBtn = createAdminActionButton({
                type: inst.activo ? 'toggle-active' : 'toggle-inactive',
                icon: inst.activo ? 'fas fa-toggle-on' : 'fas fa-toggle-off',
                title: inst.activo ? 'Desactivar institución' : 'Activar institución',
                srText: inst.activo ? 'Desactivar' : 'Activar',
                className: 'btn-toggle-inst',
                onClick: async () => {
                    await toggleEstatusInstitucion(inst.id, inst.activo ? 0 : 1);
                }
            });
            actionsGroup.appendChild(toggleBtn);
            td.appendChild(actionsGroup);
            tr.appendChild(td);

            tbody.appendChild(tr);
        });

    } catch (err) {
        console.error('Error in loadFinanzasInstituciones:', err);
        tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; color: #991b1b; padding: 20px;">Error interno al cargar instituciones.</td></tr>';
    }
}

async function loadFinanzasTasas() {
    const container = document.getElementById('admin-finanzas-esquemas-container');
    const selectFiltro = document.getElementById('admin-finanzas-filtro-inst');
    if (!container) return;

    container.innerHTML = '<div style="text-align: center; padding: 30px;"><i class="fas fa-spinner fa-spin"></i> Cargando tasas y condiciones...</div>';

    try {
        const res = await fetch('/api/admin/finanzas/instituciones');
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            handleAdminError(res, data, 'Error al consultar esquemas de tasas.');
            return;
        }

        const data = await res.json();
        finanzasInstitucionesCache = Array.isArray(data.instituciones) ? data.instituciones : [];

        // Llenar select filtro
        if (selectFiltro) {
            const valorActual = selectFiltro.value;
            selectFiltro.innerHTML = '<option value="todas">-- Todas las instituciones --</option>';
            finanzasInstitucionesCache.forEach(inst => {
                const opt = document.createElement('option');
                opt.value = inst.id;
                opt.textContent = `${inst.nombre} (${inst.tipo})`;
                selectFiltro.appendChild(opt);
            });
            if (valorActual && selectFiltro.querySelector(`option[value="${valorActual}"]`)) {
                selectFiltro.value = valorActual;
            }
        }

        renderizarEsquemasContainer(selectFiltro ? selectFiltro.value : 'todas');

    } catch (err) {
        console.error('Error in loadFinanzasTasas:', err);
        container.innerHTML = '<div style="color: #991b1b; padding: 20px; text-align: center;">Error al cargar tasas y condiciones.</div>';
    }
}

function renderizarEsquemasContainer(filtroId = 'todas') {
    const container = document.getElementById('admin-finanzas-esquemas-container');
    if (!container) return;

    container.innerHTML = '';

    const institucionesAFiltrar = filtroId === 'todas'
        ? finanzasInstitucionesCache
        : finanzasInstitucionesCache.filter(i => i.id == filtroId);

    if (institucionesAFiltrar.length === 0) {
        container.innerHTML = '<div style="padding: 24px; text-align: center; color: #64748b;">No hay instituciones o esquemas que coincidan con la selección.</div>';
        return;
    }

    const hoy = new Date().toISOString().slice(0, 10);

    institucionesAFiltrar.forEach(inst => {
        const card = document.createElement('div');
        card.style.background = '#ffffff';
        card.style.border = '1px solid #e2e8f0';
        card.style.borderRadius = '10px';
        card.style.padding = '20px';
        card.style.marginBottom = '20px';
        card.style.boxShadow = '0 2px 8px rgba(0,0,0,0.02)';

        const esquemas = inst.esquemas || [];

        let esquemasHtml = '';
        if (esquemas.length === 0) {
            esquemasHtml = '<p style="color: #64748b; font-style: italic; margin: 10px 0;">No tiene políticas o esquemas de tasas registrados.</p>';
        } else {
            esquemasHtml = esquemas.map(esq => {
                const esVigenteActual = esq.activo === 1 && esq.fecha_inicio_vigencia <= hoy && (!esq.fecha_fin_vigencia || esq.fecha_fin_vigencia >= hoy);
                const esHistorico = esq.fecha_fin_vigencia && esq.fecha_fin_vigencia < hoy;
                const esFuturo = esq.fecha_inicio_vigencia > hoy;

                let badgeVigencia = '';
                if (!esq.activo) {
                    badgeVigencia = '<span style="background: #fee2e2; color: #991b1b; padding: 2px 8px; border-radius: 4px; font-size: 0.75rem; font-weight: 700;">Inactivo</span>';
                } else if (esVigenteActual) {
                    badgeVigencia = '<span style="background: #dcfce7; color: #166534; padding: 2px 8px; border-radius: 4px; font-size: 0.75rem; font-weight: 700;"><i class="fas fa-check-circle"></i> VIGENTE</span>';
                } else if (esHistorico) {
                    badgeVigencia = '<span style="background: #f1f5f9; color: #475569; padding: 2px 8px; border-radius: 4px; font-size: 0.75rem; font-weight: 700;">Histórico</span>';
                } else if (esFuturo) {
                    badgeVigencia = '<span style="background: #e0f2fe; color: #0369a1; padding: 2px 8px; border-radius: 4px; font-size: 0.75rem; font-weight: 700;">Futuro</span>';
                }

                const tramos = esq.tramos || [];
                const tramosHtml = tramos.length === 0
                    ? '<tr><td colspan="4" style="text-align: center; color: #94a3b8;">Sin tramos configurados</td></tr>'
                    : tramos.map(t => `
                        <tr>
                            <td style="font-weight: 600;">Tramo ${t.numero_tramo}</td>
                            <td>$${Number(t.limite_inferior).toLocaleString('es-MX', { minimumFractionDigits: 2 })} ${t.limite_superior !== null ? `a $${Number(t.limite_superior).toLocaleString('es-MX', { minimumFractionDigits: 2 })}` : 'a Sin tope (+∞)'}</td>
                            <td style="font-weight: 700; color: #2563eb; text-align: right;">${Number(t.tasa_anual).toFixed(2)}%</td>
                            <td style="color: #64748b; font-size: 0.82rem;">${escapeHTML(t.descripcion_tramo || '—')}</td>
                        </tr>
                    `).join('');

                return `
                    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px 16px; margin-top: 12px;">
                        <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 10px;">
                            <div style="display: flex; align-items: center; gap: 10px;">
                                <strong>${escapeHTML(esq.nombre_esquema)}</strong>
                                ${badgeVigencia}
                                <span style="font-size: 0.85rem; color: #475569;">
                                    <i class="far fa-calendar-alt"></i> Vigencia: <strong>${esq.fecha_inicio_vigencia}</strong> al <strong>${esq.fecha_fin_vigencia || 'Indefinida'}</strong>
                                </span>
                            </div>
                            <div style="display: flex; gap: 6px;">
                                <button type="button" class="btn btn-secondary btn-sm btn-edit-esq" data-esq-id="${esq.id}" data-inst-id="${inst.id}" style="font-size: 0.78rem; padding: 3px 8px;">
                                    <i class="fas fa-edit"></i> Editar Tramos
                                </button>
                                <button type="button" class="btn btn-sm btn-toggle-esq" data-esq-id="${esq.id}" data-activo="${esq.activo}" style="font-size: 0.78rem; padding: 3px 8px; font-weight: 600; background: ${esq.activo ? '#fee2e2' : '#dcfce7'}; color: ${esq.activo ? '#991b1b' : '#166534'}; border: 1px solid ${esq.activo ? '#fca5a5' : '#86efac'}; border-radius: 4px; cursor: pointer;">
                                    <i class="fas ${esq.activo ? 'fa-ban' : 'fa-check'}"></i> ${esq.activo ? 'Desactivar' : 'Activar'}
                                </button>
                            </div>
                        </div>

                        <!-- Tabla de tramos -->
                        <div class="table-responsive">
                            <table style="width: 100%; border-collapse: collapse; font-size: 0.82rem; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 6px;">
                                <thead>
                                    <tr style="background: #edf2f7; text-align: left; color: #475569;">
                                        <th style="padding: 5px 8px; width: 80px;">Tramo</th>
                                        <th style="padding: 5px 8px;">Rango de Saldo</th>
                                        <th style="padding: 5px 8px; text-align: right; width: 110px;">Tasa Nominal</th>
                                        <th style="padding: 5px 8px;">Condición / Descripción</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    ${tramosHtml}
                                </tbody>
                            </table>
                        </div>
                    </div>
                `;
            }).join('');
        }

        card.innerHTML = `
            <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #f1f5f9; padding-bottom: 10px; margin-bottom: 12px; flex-wrap: wrap; gap: 10px;">
                <div style="display: flex; align-items: center; gap: 10px;">
                    <h4 style="margin: 0; color: #0f172a; font-size: 1.15rem;">${escapeHTML(inst.nombre)}</h4>
                    <span style="font-size: 0.75rem; font-weight: 700; padding: 2px 6px; border-radius: 4px; background: #e0e7ff; color: #3730a3;">Tipo ${inst.tipo}</span>
                    <span style="font-size: 0.85rem; color: #64748b;">${escapeHTML(inst.condiciones_resumen || '')}</span>
                </div>
                <button type="button" class="btn btn-primary btn-sm btn-nueva-vigencia-inst" data-inst-id="${inst.id}" style="font-size: 0.82rem; padding: 5px 12px;">
                    <i class="fas fa-calendar-plus"></i> + Nueva Vigencia
                </button>
            </div>
            <div>${esquemasHtml}</div>
        `;

        container.appendChild(card);
    });

    // Listeners
    container.querySelectorAll('.btn-nueva-vigencia-inst').forEach(btn => {
        btn.addEventListener('click', () => {
            const instId = parseInt(btn.dataset.instId, 10);
            abrirModalNuevoEsquema(instId);
        });
    });

    container.querySelectorAll('.btn-edit-esq').forEach(btn => {
        btn.addEventListener('click', () => {
            const esqId = parseInt(btn.dataset.esqId, 10);
            const instId = parseInt(btn.dataset.instId, 10);
            const inst = finanzasInstitucionesCache.find(i => i.id === instId);
            if (inst) {
                const esq = (inst.esquemas || []).find(e => e.id === esqId);
                if (esq) abrirModalEditarEsquema(esq, inst);
            }
        });
    });

    container.querySelectorAll('.btn-toggle-esq').forEach(btn => {
        btn.addEventListener('click', async () => {
            const esqId = parseInt(btn.dataset.esqId, 10);
            const activoActual = parseInt(btn.dataset.activo, 10);
            await toggleEstatusEsquema(esqId, activoActual === 1 ? 0 : 1);
        });
    });
}

let restriccionesBorradasCache = [];

function abrirModalNuevaInstitucion() {
    const modal = document.getElementById('modal-finanzas-institucion');
    const form = document.getElementById('form-finanzas-institucion');
    const titulo = document.getElementById('modal-finanzas-inst-titulo');
    const tbody = document.getElementById('finanzas-inst-tramos-tbody');
    const wrapperNuevaVigencia = document.getElementById('finanzas-inst-nueva-vigencia-wrapper');

    if (!modal || !form) return;

    form.reset();
    restriccionesBorradasCache = [];
    document.getElementById('finanzas-inst-id').value = '';
    document.getElementById('finanzas-inst-esquema-id').value = '';
    document.getElementById('finanzas-inst-activo').checked = true;
    document.getElementById('finanzas-inst-esq-activo').checked = true;
    document.getElementById('finanzas-inst-esq-nombre').value = 'Vigente 2026';
    document.getElementById('finanzas-inst-esq-fecha-inicio').value = new Date().toISOString().slice(0, 10);
    document.getElementById('finanzas-inst-esq-fecha-fin').value = '';

    const inputMontoMinNew = document.getElementById('finanzas-inst-monto-min');
    if (inputMontoMinNew) inputMontoMinNew.value = '0';
    const inputPlazoMinNew = document.getElementById('finanzas-inst-plazo-min');
    if (inputPlazoMinNew) inputPlazoMinNew.value = '1';
    const selectRiesgoNew = document.getElementById('finanzas-inst-nivel-riesgo');
    if (selectRiesgoNew) selectRiesgoNew.value = 'Medio';

    const selectTipoProtNew = document.getElementById('finanzas-inst-tipo-proteccion');
    if (selectTipoProtNew) selectTipoProtNew.value = 'Sin protección';
    const inputLimiteUdisNew = document.getElementById('finanzas-inst-limite-udis');
    if (inputLimiteUdisNew) inputLimiteUdisNew.value = '0';
    const inputInfoAdicionalNew = document.getElementById('finanzas-inst-info-adicional');
    if (inputInfoAdicionalNew) inputInfoAdicionalNew.value = '';
    actualizarPreviewPesosProteccionModal();

    if (wrapperNuevaVigencia) wrapperNuevaVigencia.style.display = 'none';
    if (titulo) titulo.textContent = 'Nueva Institución Financiera y Condiciones';

    if (tbody) {
        tbody.innerHTML = '';
        agregarFilaTramoInstForm({ numero_tramo: 1, limite_inferior: 0.00, limite_superior: null, tasa_anual: 10.0, descripcion_tramo: 'Saldo total' });
    }

    const tbodyRest = document.getElementById('finanzas-inst-restricciones-tbody');
    if (tbodyRest) tbodyRest.innerHTML = '';

    recalcularResumenCondicionesInstModal();
    modal.style.display = 'flex';
}

function abrirModalEditarInstitucion(inst) {
    const modal = document.getElementById('modal-finanzas-institucion');
    const form = document.getElementById('form-finanzas-institucion');
    const titulo = document.getElementById('modal-finanzas-inst-titulo');
    const tbody = document.getElementById('finanzas-inst-tramos-tbody');
    const chkNuevaVigencia = document.getElementById('finanzas-inst-nueva-vigencia-chk');
    const wrapperNuevaVigencia = document.getElementById('finanzas-inst-nueva-vigencia-wrapper');

    if (!modal || !form || !inst) return;

    form.reset();
    restriccionesBorradasCache = [];
    document.getElementById('finanzas-inst-id').value = inst.id;
    document.getElementById('finanzas-inst-nombre').value = inst.nombre || '';
    document.getElementById('finanzas-inst-tipo').value = inst.tipo || 'B';
    document.getElementById('finanzas-inst-desc').value = inst.descripcion || '';
    document.getElementById('finanzas-inst-orden').value = inst.orden_visual || 0;
    document.getElementById('finanzas-inst-activo').checked = inst.activo == 1;

    const inputMontoMin = document.getElementById('finanzas-inst-monto-min');
    if (inputMontoMin) inputMontoMin.value = inst.monto_minimo !== undefined && inst.monto_minimo !== null ? inst.monto_minimo : 0;
    const inputPlazoMin = document.getElementById('finanzas-inst-plazo-min');
    if (inputPlazoMin) inputPlazoMin.value = inst.plazo_minimo !== undefined && inst.plazo_minimo !== null ? inst.plazo_minimo : 1;
    const selectRiesgo = document.getElementById('finanzas-inst-nivel-riesgo');
    if (selectRiesgo) selectRiesgo.value = inst.nivel_riesgo || 'Medio';

    const selectTipoProt = document.getElementById('finanzas-inst-tipo-proteccion');
    if (selectTipoProt) selectTipoProt.value = inst.tipo_proteccion || 'Sin protección';
    const inputLimiteUdis = document.getElementById('finanzas-inst-limite-udis');
    if (inputLimiteUdis) inputLimiteUdis.value = inst.limite_proteccion_udis !== undefined && inst.limite_proteccion_udis !== null ? inst.limite_proteccion_udis : 0;
    const inputInfoAdicional = document.getElementById('finanzas-inst-info-adicional');
    if (inputInfoAdicional) inputInfoAdicional.value = inst.informacion_adicional || '';
    actualizarPreviewPesosProteccionModal();

    if (titulo) titulo.textContent = `Editar Institución: ${inst.nombre}`;

    // Buscar esquema activo o más reciente
    const hoy = new Date().toISOString().slice(0, 10);
    const esquemas = inst.esquemas || [];
    const esqActivo = esquemas.find(e => e.activo === 1 && (!e.fecha_fin_vigencia || e.fecha_fin_vigencia >= hoy)) || esquemas[0];

    if (esqActivo) {
        document.getElementById('finanzas-inst-esquema-id').value = esqActivo.id;
        document.getElementById('finanzas-inst-esq-nombre').value = esqActivo.nombre_esquema || 'Vigente 2026';
        document.getElementById('finanzas-inst-esq-fecha-inicio').value = esqActivo.fecha_inicio_vigencia || '';
        document.getElementById('finanzas-inst-esq-fecha-fin').value = esqActivo.fecha_fin_vigencia || '';
        document.getElementById('finanzas-inst-esq-activo').checked = esqActivo.activo == 1;

        if (chkNuevaVigencia) chkNuevaVigencia.checked = false;
        if (wrapperNuevaVigencia) wrapperNuevaVigencia.style.display = 'block';

        if (tbody) {
            tbody.innerHTML = '';
            const tramos = esqActivo.tramos || [];
            if (tramos.length === 0) {
                agregarFilaTramoInstForm({ numero_tramo: 1, limite_inferior: 0.00, limite_superior: null, tasa_anual: 10.0, descripcion_tramo: '' });
            } else {
                tramos.forEach(t => agregarFilaTramoInstForm(t));
            }
        }
    } else {
        document.getElementById('finanzas-inst-esquema-id').value = '';
        document.getElementById('finanzas-inst-esq-nombre').value = 'Vigente 2026';
        document.getElementById('finanzas-inst-esq-fecha-inicio').value = hoy;
        document.getElementById('finanzas-inst-esq-fecha-fin').value = '';
        document.getElementById('finanzas-inst-esq-activo').checked = true;

        if (chkNuevaVigencia) chkNuevaVigencia.checked = false;
        if (wrapperNuevaVigencia) wrapperNuevaVigencia.style.display = 'none';

        if (tbody) {
            tbody.innerHTML = '';
            agregarFilaTramoInstForm({ numero_tramo: 1, limite_inferior: 0.00, limite_superior: null, tasa_anual: 10.0, descripcion_tramo: 'Saldo total' });
        }
    }

    // Cargar restricciones en el modal
    const tbodyRest = document.getElementById('finanzas-inst-restricciones-tbody');
    if (tbodyRest) {
        tbodyRest.innerHTML = '';
        const restricciones = inst.restricciones || [];
        restricciones.forEach(r => agregarFilaRestriccionInstForm(r));
    }

    recalcularResumenCondicionesInstModal();
    modal.style.display = 'flex';
}

function agregarFilaRestriccionInstForm(restData = null) {
    const tbody = document.getElementById('finanzas-inst-restricciones-tbody');
    if (!tbody) return;

    const filasActuales = tbody.querySelectorAll('tr.restriccion-row-inst-form').length;
    const numOrden = restData && restData.orden ? restData.orden : (filasActuales + 1);
    const desc = restData ? (restData.descripcion || '') : '';
    const activo = restData ? (restData.activo == 1) : true;
    const restId = restData ? restData.id : '';

    const tr = document.createElement('tr');
    tr.className = 'restriccion-row-inst-form';
    if (restId) tr.dataset.restriccionId = restId;

    tr.innerHTML = `
        <td style="text-align: center;">
            <input type="number" class="form-control restriccion-orden-input" value="${numOrden}" min="1" style="padding: 4px 6px; font-size: 0.85rem; width: 45px; text-align: center;">
        </td>
        <td>
            <input type="text" class="form-control restriccion-desc-input" value="${escapeHTML(desc)}" placeholder="Ej. Requiere al menos una compra al mes..." required style="padding: 4px 6px; font-size: 0.85rem; width: 100%;">
        </td>
        <td style="text-align: center;">
            <label style="display: inline-flex; align-items: center; gap: 4px; cursor: pointer; font-size: 0.85rem; margin: 0;">
                <input type="checkbox" class="restriccion-activo-input" ${activo ? 'checked' : ''} style="width: 16px; height: 16px;">
                <span>${activo ? 'Activa' : 'Inactiva'}</span>
            </label>
        </td>
        <td style="text-align: center;">
            <button type="button" class="btn btn-secondary btn-sm btn-delete-restriccion-row" style="padding: 2px 6px; font-size: 0.75rem; color: #ef4444;" title="Quitar restricción">
                <i class="fas fa-trash"></i>
            </button>
        </td>
    `;

    tbody.appendChild(tr);

    const chkActivo = tr.querySelector('.restriccion-activo-input');
    const spanEstado = tr.querySelector('td:nth-child(3) span');
    if (chkActivo && spanEstado) {
        chkActivo.addEventListener('change', (e) => {
            spanEstado.textContent = e.target.checked ? 'Activa' : 'Inactiva';
        });
    }

    tr.querySelector('.btn-delete-restriccion-row').addEventListener('click', () => {
        if (restId) {
            restriccionesBorradasCache.push(restId);
        }
        tr.remove();
        tbody.querySelectorAll('tr.restriccion-row-inst-form').forEach((row, idx) => {
            const ordInput = row.querySelector('.restriccion-orden-input');
            if (ordInput) ordInput.value = idx + 1;
        });
    });
}

function agregarFilaTramoInstForm(tramoData = null) {
    const tbody = document.getElementById('finanzas-inst-tramos-tbody');
    if (!tbody) return;

    const filasActuales = tbody.querySelectorAll('tr').length;
    const numTramo = filasActuales + 1;

    let infSugerido = 0;
    if (filasActuales > 0 && !tramoData) {
        const ultimaFila = tbody.querySelectorAll('tr')[filasActuales - 1];
        const supAnteriorInput = ultimaFila.querySelector('.tramo-sup-input');
        if (supAnteriorInput && supAnteriorInput.value) {
            infSugerido = parseFloat(supAnteriorInput.value) || 0;
        }
    }

    const inf = tramoData ? tramoData.limite_inferior : infSugerido;
    const sup = tramoData && tramoData.limite_superior !== null && tramoData.limite_superior !== undefined ? tramoData.limite_superior : '';
    const tasa = tramoData ? tramoData.tasa_anual : 10.00;
    const desc = tramoData ? (tramoData.descripcion_tramo || '') : '';

    const tr = document.createElement('tr');
    tr.className = 'tramo-row-inst-form';
    tr.innerHTML = `
        <td style="font-weight: 700; text-align: center;" class="tramo-num-col">${numTramo}</td>
        <td>
            <input type="number" step="0.01" class="form-control tramo-inf-input" value="${inf}" required style="padding: 4px 6px; font-size: 0.85rem; width: 100%;">
        </td>
        <td>
            <input type="number" step="0.01" class="form-control tramo-sup-input" value="${sup}" placeholder="Sin tope (+∞)" style="padding: 4px 6px; font-size: 0.85rem; width: 100%;">
        </td>
        <td>
            <input type="number" step="0.01" min="0" max="100" class="form-control tramo-tasa-input" value="${tasa}" required style="padding: 4px 6px; font-size: 0.85rem; width: 100%;">
        </td>
        <td>
            <input type="text" class="form-control tramo-desc-input" value="${escapeHTML(desc)}" placeholder="Descripción opcional..." style="padding: 4px 6px; font-size: 0.85rem; width: 100%;">
        </td>
        <td style="text-align: center;">
            <button type="button" class="btn btn-secondary btn-sm btn-delete-tramo-inst-row" style="padding: 2px 6px; font-size: 0.75rem; color: #ef4444;" title="Quitar tramo">
                <i class="fas fa-trash"></i>
            </button>
        </td>
    `;

    tbody.appendChild(tr);

    // Eventos input para actualizar en vivo el resumen de condiciones
    tr.querySelectorAll('input').forEach(inp => {
        inp.addEventListener('input', () => recalcularResumenCondicionesInstModal());
    });

    // Quitar tramo
    tr.querySelector('.btn-delete-tramo-inst-row').addEventListener('click', () => {
        if (tbody.querySelectorAll('tr').length <= 1) {
            if (window.showModal) window.showModal('Debe existir al menos un tramo de tasa.');
            return;
        }
        tr.remove();
        tbody.querySelectorAll('tr').forEach((row, idx) => {
            const numCol = row.querySelector('.tramo-num-col');
            if (numCol) numCol.textContent = idx + 1;
        });
        recalcularResumenCondicionesInstModal();
    });

    recalcularResumenCondicionesInstModal();
}

let udiValorAdminCache = 8.865882;

function actualizarPreviewPesosProteccionModal() {
    const limInput = document.getElementById('finanzas-inst-limite-udis');
    const previewEl = document.getElementById('finanzas-inst-pesos-calculados');
    if (!previewEl) return;
    const udis = Math.max(0, parseFloat(limInput ? limInput.value : 0) || 0);
    const pesos = udis * (udiValorAdminCache || 8.865882);
    previewEl.textContent = `Equivalente aprox: $${pesos.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} MXN`;
}

function recalcularResumenCondicionesInstModal() {
    const tbody = document.getElementById('finanzas-inst-tramos-tbody');
    const previewDiv = document.getElementById('finanzas-inst-condiciones-preview');
    const hiddenInput = document.getElementById('finanzas-inst-condiciones');
    if (!tbody || !previewDiv) return;

    const filas = tbody.querySelectorAll('tr');
    const tramos = [];
    filas.forEach((row, idx) => {
        const inf = parseFloat(row.querySelector('.tramo-inf-input').value) || 0;
        const supVal = row.querySelector('.tramo-sup-input').value;
        const sup = (supVal !== '' && supVal !== null && !isNaN(parseFloat(supVal))) ? parseFloat(supVal) : null;
        const tasa = parseFloat(row.querySelector('.tramo-tasa-input').value) || 0;
        const desc = row.querySelector('.tramo-desc-input').value.trim();
        tramos.push({
            numero_tramo: idx + 1,
            limite_inferior: inf,
            limite_superior: sup,
            tasa_anual: tasa,
            descripcion_tramo: desc
        });
    });

    const resumen = (window.MotorFinanciero && typeof window.MotorFinanciero.generarResumenCondiciones === 'function')
        ? window.MotorFinanciero.generarResumenCondiciones(tramos)
        : (tramos.length > 0 ? `Tasa anual ${tramos[0].tasa_anual}%` : 'Sin condiciones');

    previewDiv.textContent = resumen;
    if (hiddenInput) hiddenInput.value = resumen;
}

async function guardarInstitucionForm() {
    const id = document.getElementById('finanzas-inst-id').value;
    const nombre = document.getElementById('finanzas-inst-nombre').value.trim();
    const tipo = document.getElementById('finanzas-inst-tipo').value;
    const descripcion = document.getElementById('finanzas-inst-desc').value.trim();
    const orden_visual = parseInt(document.getElementById('finanzas-inst-orden').value, 10) || 0;
    const activo = document.getElementById('finanzas-inst-activo').checked ? 1 : 0;
    const monto_minimo = Math.max(0, parseFloat(document.getElementById('finanzas-inst-monto-min')?.value) || 0);
    const plazo_minimo = Math.max(1, parseInt(document.getElementById('finanzas-inst-plazo-min')?.value, 10) || 1);
    const nivel_riesgo = document.getElementById('finanzas-inst-nivel-riesgo')?.value || 'Medio';
    const tipo_proteccion = document.getElementById('finanzas-inst-tipo-proteccion')?.value || 'Sin protección';
    const limite_proteccion_udis = Math.max(0, parseFloat(document.getElementById('finanzas-inst-limite-udis')?.value) || 0);
    const informacion_adicional = document.getElementById('finanzas-inst-info-adicional')?.value.trim() || null;

    // Datos del esquema
    const esquemaId = document.getElementById('finanzas-inst-esquema-id').value;
    const nombre_esquema = document.getElementById('finanzas-inst-esq-nombre').value.trim() || 'Vigente 2026';
    const fecha_inicio_vigencia = document.getElementById('finanzas-inst-esq-fecha-inicio').value;
    const fecha_fin_vigencia = document.getElementById('finanzas-inst-esq-fecha-fin').value || null;
    const esqActivo = document.getElementById('finanzas-inst-esq-activo').checked ? 1 : 0;
    const chkNuevaVigencia = document.getElementById('finanzas-inst-nueva-vigencia-chk');
    const nueva_vigencia = chkNuevaVigencia ? chkNuevaVigencia.checked : false;

    // Extraer tramos
    const tbody = document.getElementById('finanzas-inst-tramos-tbody');
    const filas = tbody ? tbody.querySelectorAll('tr') : [];
    const tramos = [];

    filas.forEach((row, idx) => {
        const inf = parseFloat(row.querySelector('.tramo-inf-input').value);
        const supRaw = row.querySelector('.tramo-sup-input').value;
        const sup = (supRaw !== '' && supRaw !== null && !isNaN(parseFloat(supRaw))) ? parseFloat(supRaw) : null;
        const tasa = parseFloat(row.querySelector('.tramo-tasa-input').value);
        const desc = row.querySelector('.tramo-desc-input').value.trim();

        tramos.push({
            numero_tramo: idx + 1,
            limite_inferior: inf,
            limite_superior: sup,
            tasa_anual: tasa,
            descripcion_tramo: desc
        });
    });

    // Validar tramos con el motor
    const val = window.MotorFinanciero.validarTramos(tramos);
    if (!val.valido) {
        if (window.showModal) window.showModal(val.error);
        else alert(val.error);
        return;
    }

    const condiciones_resumen = window.MotorFinanciero.generarResumenCondiciones(tramos);

    // Extraer restricciones dinámicas
    const tbodyRest = document.getElementById('finanzas-inst-restricciones-tbody');
    const filasRest = tbodyRest ? tbodyRest.querySelectorAll('tr.restriccion-row-inst-form') : [];
    const restricciones = [];

    filasRest.forEach((row, idx) => {
        const restId = row.dataset.restriccionId ? parseInt(row.dataset.restriccionId, 10) : null;
        const descInput = row.querySelector('.restriccion-desc-input');
        const desc = descInput ? descInput.value.trim() : '';
        const ordInput = row.querySelector('.restriccion-orden-input');
        const orden = ordInput ? (parseInt(ordInput.value, 10) || (idx + 1)) : (idx + 1);
        const actInput = row.querySelector('.restriccion-activo-input');
        const activoRest = actInput ? (actInput.checked ? 1 : 0) : 1;

        if (desc) {
            restricciones.push({
                id: restId,
                descripcion: desc,
                orden: orden,
                activo: activoRest
            });
        }
    });

    if (Array.isArray(restriccionesBorradasCache)) {
        restriccionesBorradasCache.forEach(delId => {
            restricciones.push({ id: delId, _deleted: true });
        });
    }

    const payload = {
        nombre,
        tipo,
        descripcion,
        condiciones_resumen,
        orden_visual,
        activo,
        monto_minimo,
        plazo_minimo,
        nivel_riesgo,
        tipo_proteccion,
        limite_proteccion_udis,
        informacion_adicional,
        restricciones,
        esquema: {
            id: esquemaId ? parseInt(esquemaId, 10) : null,
            nombre_esquema,
            fecha_inicio_vigencia,
            fecha_fin_vigencia,
            activo: esqActivo,
            nueva_vigencia,
            cerrar_anterior: true,
            tramos
        }
    };

    const url = id ? `/api/admin/finanzas/instituciones/${id}` : '/api/admin/finanzas/instituciones';
    const method = id ? 'PUT' : 'POST';

    try {
        const res = await fetch(url, {
            method: method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        const data = await res.json();
        if (res.ok) {
            document.getElementById('modal-finanzas-institucion').style.display = 'none';
            if (window.showModal) window.showModal(data.message || 'Institución y condiciones guardadas correctamente.');
            await loadFinanzasInstituciones();
            if (window.SimuladorFinanciero && typeof window.SimuladorFinanciero.cargarDatosSimulador === 'function') {
                window.SimuladorFinanciero.cargarDatosSimulador();
            }
        } else {
            handleAdminError(res, data, 'Error al guardar la institución.');
        }
    } catch (err) {
        console.error('Error guardando institución:', err);
        if (window.showModal) window.showModal('Error de red al guardar la institución.');
    }
}

async function toggleEstatusInstitucion(id, nuevoEstatus) {
    try {
        const res = await fetch(`/api/admin/finanzas/instituciones/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ activo: nuevoEstatus })
        });
        const data = await res.json();
        if (res.ok) {
            const inst = finanzasInstitucionesCache.find(i => i.id === id);
            if (inst) inst.activo = nuevoEstatus;
            await loadFinanzasInstituciones();
            if (window.SimuladorFinanciero && typeof window.SimuladorFinanciero.cargarDatosSimulador === 'function') {
                window.SimuladorFinanciero.cargarDatosSimulador();
            }
        } else {
            handleAdminError(res, data, 'Error al cambiar estatus de la institución.');
        }
    } catch (err) {
        console.error('Error in toggleEstatusInstitucion:', err);
    }
}

function abrirModalNuevoEsquema(instIdPredeterminado = null) {
    const modal = document.getElementById('modal-finanzas-esquema');
    const form = document.getElementById('form-finanzas-esquema');
    const titulo = document.getElementById('modal-finanzas-esq-titulo');
    const selectInst = document.getElementById('finanzas-esq-inst');
    const tramosTbody = document.getElementById('finanzas-tramos-tbody');
    const wrapperCerrarAnterior = document.getElementById('finanzas-esq-cerrar-anterior-wrapper');

    if (!modal || !form) return;

    form.reset();
    document.getElementById('finanzas-esq-id').value = '';
    if (titulo) titulo.textContent = 'Nueva Vigencia y Tramos de Inversión';
    if (wrapperCerrarAnterior) wrapperCerrarAnterior.style.display = 'block';

    // Llenar selector de instituciones
    if (selectInst) {
        selectInst.innerHTML = '';
        selectInst.removeAttribute('disabled');
        finanzasInstitucionesCache.forEach(inst => {
            const opt = document.createElement('option');
            opt.value = inst.id;
            opt.textContent = `${inst.nombre} (${inst.tipo})`;
            selectInst.appendChild(opt);
        });
        if (instIdPredeterminado) {
            selectInst.value = instIdPredeterminado;
        }
    }

    // Default fecha inicio: hoy
    document.getElementById('finanzas-esq-fecha-inicio').value = new Date().toISOString().slice(0, 10);
    document.getElementById('finanzas-esq-fecha-fin').value = '';

    // Cargar 1 tramo inicial por defecto
    if (tramosTbody) {
        tramosTbody.innerHTML = '';
        agregarFilaTramoForm({ numero_tramo: 1, limite_inferior: 0.00, limite_superior: null, tasa_anual: 10.0, descripcion_tramo: 'Saldo total' });
    }

    modal.style.display = 'flex';
}

function abrirModalEditarEsquema(esq, inst) {
    const modal = document.getElementById('modal-finanzas-esquema');
    const form = document.getElementById('form-finanzas-esquema');
    const titulo = document.getElementById('modal-finanzas-esq-titulo');
    const selectInst = document.getElementById('finanzas-esq-inst');
    const tramosTbody = document.getElementById('finanzas-tramos-tbody');
    const wrapperCerrarAnterior = document.getElementById('finanzas-esq-cerrar-anterior-wrapper');

    if (!modal || !form || !esq) return;

    document.getElementById('finanzas-esq-id').value = esq.id;
    if (titulo) titulo.textContent = `Editar Esquema: ${inst.nombre} — ${esq.nombre_esquema}`;
    if (wrapperCerrarAnterior) wrapperCerrarAnterior.style.display = 'none';

    if (selectInst) {
        selectInst.innerHTML = `<option value="${inst.id}">${inst.nombre} (${inst.tipo})</option>`;
        selectInst.setAttribute('disabled', 'true');
    }

    document.getElementById('finanzas-esq-nombre').value = esq.nombre_esquema || 'General';
    document.getElementById('finanzas-esq-fecha-inicio').value = esq.fecha_inicio_vigencia || '';
    document.getElementById('finanzas-esq-fecha-fin').value = esq.fecha_fin_vigencia || '';

    // Cargar tramos existentes
    if (tramosTbody) {
        tramosTbody.innerHTML = '';
        const tramos = esq.tramos || [];
        if (tramos.length === 0) {
            agregarFilaTramoForm({ numero_tramo: 1, limite_inferior: 0.00, limite_superior: null, tasa_anual: 0.00, descripcion_tramo: '' });
        } else {
            tramos.forEach(t => agregarFilaTramoForm(t));
        }
    }

    modal.style.display = 'flex';
}

function agregarFilaTramoForm(tramoData = null) {
    const tbody = document.getElementById('finanzas-tramos-tbody');
    if (!tbody) return;

    const filasActuales = tbody.querySelectorAll('tr').length;
    const numTramo = filasActuales + 1;

    let infSugerido = 0;
    if (filasActuales > 0 && !tramoData) {
        const ultimaFila = tbody.querySelectorAll('tr')[filasActuales - 1];
        const supAnteriorInput = ultimaFila.querySelector('.tramo-sup-input');
        if (supAnteriorInput && supAnteriorInput.value) {
            infSugerido = parseFloat(supAnteriorInput.value) || 0;
        }
    }

    const inf = tramoData ? tramoData.limite_inferior : infSugerido;
    const sup = tramoData && tramoData.limite_superior !== null && tramoData.limite_superior !== undefined ? tramoData.limite_superior : '';
    const tasa = tramoData ? tramoData.tasa_anual : 10.00;
    const desc = tramoData ? (tramoData.descripcion_tramo || '') : '';

    const tr = document.createElement('tr');
    tr.className = 'tramo-row-form';
    tr.innerHTML = `
        <td style="font-weight: 700; text-align: center;" class="tramo-num-col">${numTramo}</td>
        <td>
            <input type="number" step="0.01" class="form-control tramo-inf-input" value="${inf}" required style="padding: 4px 6px; font-size: 0.85rem; width: 100%;">
        </td>
        <td>
            <input type="number" step="0.01" class="form-control tramo-sup-input" value="${sup}" placeholder="Sin tope (+∞)" style="padding: 4px 6px; font-size: 0.85rem; width: 100%;">
        </td>
        <td>
            <input type="number" step="0.01" min="0" max="100" class="form-control tramo-tasa-input" value="${tasa}" required style="padding: 4px 6px; font-size: 0.85rem; width: 100%;">
        </td>
        <td>
            <input type="text" class="form-control tramo-desc-input" value="${escapeHTML(desc)}" placeholder="Descripción opcional..." style="padding: 4px 6px; font-size: 0.85rem; width: 100%;">
        </td>
        <td style="text-align: center;">
            <button type="button" class="btn btn-secondary btn-sm btn-delete-tramo-row" style="padding: 2px 6px; font-size: 0.75rem; color: #ef4444;" title="Quitar tramo">
                <i class="fas fa-trash"></i>
            </button>
        </td>
    `;

    tbody.appendChild(tr);

    // Listener para quitar tramo
    tr.querySelector('.btn-delete-tramo-row').addEventListener('click', () => {
        if (tbody.querySelectorAll('tr').length <= 1) {
            if (window.showModal) window.showModal('Debe existir al menos un tramo de tasa.');
            return;
        }
        tr.remove();
        // Renumerar
        tbody.querySelectorAll('tr').forEach((row, idx) => {
            const numCol = row.querySelector('.tramo-num-col');
            if (numCol) numCol.textContent = idx + 1;
        });
    });
}

async function guardarEsquemaForm() {
    const id = document.getElementById('finanzas-esq-id').value;
    const selectInst = document.getElementById('finanzas-esq-inst');
    const institucion_id = selectInst ? selectInst.value : null;
    const nombre_esquema = document.getElementById('finanzas-esq-nombre').value.trim();
    const fecha_inicio_vigencia = document.getElementById('finanzas-esq-fecha-inicio').value;
    const fecha_fin_vigencia = document.getElementById('finanzas-esq-fecha-fin').value || null;
    const chkCerrar = document.getElementById('finanzas-esq-cerrar-anterior');
    const cerrar_anterior = chkCerrar ? chkCerrar.checked : false;

    // Extraer tramos de la tabla
    const tbody = document.getElementById('finanzas-tramos-tbody');
    const filas = tbody ? tbody.querySelectorAll('tr') : [];
    const tramos = [];

    filas.forEach((row, idx) => {
        const inf = parseFloat(row.querySelector('.tramo-inf-input').value);
        const supRaw = row.querySelector('.tramo-sup-input').value;
        const sup = (supRaw !== '' && supRaw !== null && !isNaN(parseFloat(supRaw))) ? parseFloat(supRaw) : null;
        const tasa = parseFloat(row.querySelector('.tramo-tasa-input').value);
        const desc = row.querySelector('.tramo-desc-input').value.trim();

        tramos.push({
            numero_tramo: idx + 1,
            limite_inferior: inf,
            limite_superior: sup,
            tasa_anual: tasa,
            descripcion_tramo: desc
        });
    });

    // Validar con el motor matemático en cliente antes de enviar
    const val = window.MotorFinanciero.validarTramos(tramos);
    if (!val.valido) {
        if (window.showModal) window.showModal(val.error);
        else alert(val.error);
        return;
    }

    const payload = {
        institucion_id,
        nombre_esquema,
        fecha_inicio_vigencia,
        fecha_fin_vigencia,
        cerrar_anterior,
        tramos
    };

    const url = id ? `/api/admin/finanzas/esquemas/${id}` : '/api/admin/finanzas/esquemas';
    const method = id ? 'PUT' : 'POST';

    try {
        const res = await fetch(url, {
            method: method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        const data = await res.json();
        if (res.ok) {
            document.getElementById('modal-finanzas-esquema').style.display = 'none';
            if (window.showModal) window.showModal(data.message || 'Esquema y tramos guardados exitosamente.');
            await loadFinanzasTasas();
        } else {
            handleAdminError(res, data, 'Error al registrar el esquema.');
        }
    } catch (err) {
        console.error('Error guardando esquema:', err);
        if (window.showModal) window.showModal('Error de red al guardar el esquema.');
    }
}

async function toggleEstatusEsquema(id, nuevoEstatus) {
    try {
        const res = await fetch(`/api/admin/finanzas/esquemas/${id}`, {
            method: nuevoEstatus === 0 ? 'DELETE' : 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ activo: nuevoEstatus })
        });
        const data = await res.json();
        if (res.ok) {
            await loadFinanzasTasas();
        } else {
            handleAdminError(res, data, 'Error al cambiar estatus del esquema.');
        }
    } catch (err) {
        console.error('Error in toggleEstatusEsquema:', err);
    }
}

let catalogoEstrategiasAdmin = [];

async function loadFinanzasEstrategias() {
    const tbody = document.getElementById('admin-finanzas-estrategias-tbody');
    if (!tbody) return;

    tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; padding: 20px;"><i class="fas fa-spinner fa-spin"></i> Cargando estrategias de inversión...</td></tr>';

    try {
        const res = await fetch('/api/admin/finanzas/estrategias', {
            headers: { 'Accept': 'application/json' }
        });

        if (res.status === 401 || res.status === 403) {
            tbody.innerHTML = `<tr><td colspan="8" style="text-align: center; color: #ef4444; padding: 20px;">${STANDARD_UNAUTHORIZED_MESSAGE}</td></tr>`;
            return;
        }

        const data = await res.json();
        catalogoEstrategiasAdmin = Array.isArray(data.estrategias) ? data.estrategias : [];

        if (catalogoEstrategiasAdmin.length === 0) {
            tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; padding: 20px; color: #64748b;">No hay estrategias de inversión configuradas.</td></tr>';
            return;
        }

        tbody.innerHTML = '';
        catalogoEstrategiasAdmin.forEach(est => {
            const tr = document.createElement('tr');
            const maxInstStr = `${parseFloat(est.max_concentracion_inst || 0).toFixed(1)}%`;
            const maxTipoStr = est.max_concentracion_tipo !== null && est.max_concentracion_tipo !== undefined
                ? `${parseFloat(est.max_concentracion_tipo).toFixed(1)}%`
                : '<span style="color: #94a3b8;">Sin límite</span>';
            const asigMinStr = `$${parseFloat(est.asignacion_minima_viable || 1000).toLocaleString('es-MX', { minimumFractionDigits: 2 })}`;
            const activoBadge = est.activo == 1
                ? '<span style="background: #dcfce7; color: #166534; padding: 2px 8px; border-radius: 4px; font-weight: 600; font-size: 0.8rem;">Activo</span>'
                : '<span style="background: #fee2e2; color: #991b1b; padding: 2px 8px; border-radius: 4px; font-weight: 600; font-size: 0.8rem;">Inactivo</span>';
            const divBadge = est.diversificar_tipos == 1
                ? '<span style="background: #e0e7ff; color: #3730a3; padding: 2px 8px; border-radius: 4px; font-weight: 600; font-size: 0.8rem;"><i class="fas fa-check"></i> Sí</span>'
                : '<span style="background: #f1f5f9; color: #64748b; padding: 2px 8px; border-radius: 4px; font-weight: 600; font-size: 0.8rem;">No</span>';

            tr.innerHTML = `
                <td>
                    <div style="font-weight: 700; color: #1e293b; display: flex; align-items: center; gap: 8px;">
                        <span style="display: inline-block; width: 10px; height: 10px; border-radius: 50%; background: ${est.color || '#2563eb'};"></span>
                        <i class="${est.icono || 'fas fa-chart-line'}" style="color: ${est.color || '#2563eb'};"></i>
                        <span>${est.nombre}</span>
                    </div>
                    <small style="color: #64748b; font-size: 0.75rem; display: block; margin-top: 2px;">${est.descripcion_criterio || ''}</small>
                </td>
                <td style="text-align: right; font-weight: 700; color: #047857;">${maxInstStr}</td>
                <td style="text-align: center; font-weight: 600;">${est.min_instituciones || 1}</td>
                <td style="text-align: right; font-weight: 600;">${maxTipoStr}</td>
                <td style="text-align: center;">${divBadge}</td>
                <td style="text-align: right; font-weight: 600;">${asigMinStr}</td>
                <td style="text-align: center;">${activoBadge}</td>
                <td style="text-align: center;">
                    <button type="button" class="btn btn-secondary btn-sm btn-editar-estrategia" data-id="${est.id}" style="padding: 4px 10px; font-size: 0.82rem;" title="Editar Parámetros">
                        <i class="fas fa-edit"></i> Editar
                    </button>
                </td>
            `;
            tbody.appendChild(tr);
        });

        // Configurar botones de editar
        tbody.querySelectorAll('.btn-editar-estrategia').forEach(btn => {
            btn.addEventListener('click', () => {
                const id = parseInt(btn.getAttribute('data-id'), 10);
                abrirModalEditarEstrategia(id);
            });
        });

        configurarModalFinanzasEstrategia();
    } catch (err) {
        console.error('Error cargando estrategias de inversión:', err);
        tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; color: #ef4444; padding: 20px;">Error de red al consultar estrategias.</td></tr>';
    }
}

function abrirModalEditarEstrategia(id) {
    const est = catalogoEstrategiasAdmin.find(e => e.id === id);
    if (!est) return;

    const modal = document.getElementById('modal-finanzas-estrategia');
    if (!modal) return;

    document.getElementById('finanzas-estrategia-id').value = est.id;
    document.getElementById('finanzas-estrategia-nombre').value = est.nombre || '';
    document.getElementById('finanzas-estrategia-max-inst').value = parseFloat(est.max_concentracion_inst || 100);
    document.getElementById('finanzas-estrategia-min-inst').value = parseInt(est.min_instituciones || 1, 10);
    document.getElementById('finanzas-estrategia-max-tipo').value = est.max_concentracion_tipo !== null && est.max_concentracion_tipo !== undefined ? parseFloat(est.max_concentracion_tipo) : '';
    document.getElementById('finanzas-estrategia-asig-min').value = parseFloat(est.asignacion_minima_viable || 1000);
    document.getElementById('finanzas-estrategia-div-tipos').value = est.diversificar_tipos == 1 ? '1' : '0';
    document.getElementById('finanzas-estrategia-activo').value = est.activo == 1 ? '1' : '0';
    document.getElementById('finanzas-estrategia-descripcion').value = est.descripcion_criterio || '';

    const tit = document.getElementById('modal-finanzas-estrategia-titulo');
    if (tit) tit.textContent = `Editar Estrategia: ${est.nombre}`;

    modal.style.display = 'block';
}

function configurarModalFinanzasEstrategia() {
    const modal = document.getElementById('modal-finanzas-estrategia');
    const form = document.getElementById('form-finanzas-estrategia');
    const btnCerrar = document.getElementById('btn-cerrar-modal-finanzas-estrategia');
    const btnCancelar = document.getElementById('btn-cancelar-modal-finanzas-estrategia');

    if (!modal || !form || form.dataset.configured) return;
    form.dataset.configured = 'true';

    const cerrar = () => { modal.style.display = 'none'; };
    if (btnCerrar) btnCerrar.addEventListener('click', cerrar);
    if (btnCancelar) btnCancelar.addEventListener('click', cerrar);

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const id = document.getElementById('finanzas-estrategia-id').value;
        const nombre = document.getElementById('finanzas-estrategia-nombre').value;
        const maxInst = document.getElementById('finanzas-estrategia-max-inst').value;
        const minInst = document.getElementById('finanzas-estrategia-min-inst').value;
        const maxTipo = document.getElementById('finanzas-estrategia-max-tipo').value;
        const asigMin = document.getElementById('finanzas-estrategia-asig-min').value;
        const divTipos = document.getElementById('finanzas-estrategia-div-tipos').value;
        const activo = document.getElementById('finanzas-estrategia-activo').value;
        const descripcion = document.getElementById('finanzas-estrategia-descripcion').value;

        try {
            const res = await fetch(`/api/admin/finanzas/estrategias/${id}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    nombre,
                    max_concentracion_inst: parseFloat(maxInst),
                    min_instituciones: parseInt(minInst, 10),
                    max_concentracion_tipo: maxTipo ? parseFloat(maxTipo) : null,
                    diversificar_tipos: parseInt(divTipos, 10),
                    asignacion_minima_viable: parseFloat(asigMin) || 1000,
                    descripcion_criterio: descripcion,
                    activo: parseInt(activo, 10)
                })
            });

            const data = await res.json();
            if (res.ok) {
                modal.style.display = 'none';
                if (window.showModal) window.showModal(data.message || 'Estrategia actualizada exitosamente.');
                await loadFinanzasEstrategias();
            } else {
                handleAdminError(res, data, 'Error al actualizar la estrategia.');
            }
        } catch (err) {
            console.error('Error guardando estrategia:', err);
            if (window.showModal) window.showModal('Error de red al actualizar la estrategia.');
        }
    });
}

window.loadFinanzasInstituciones = loadFinanzasInstituciones;
window.loadFinanzasTasas = loadFinanzasTasas;
window.loadFinanzasEstrategias = loadFinanzasEstrategias;
window.initAdminBlocks = initAdminBlocks;

// =========================================================================
// MÓDULO: CONTEXTO DE IDEALITA (ai_contexto - FASE 1)
// =========================================================================

let aiContextoCache = [];
let aiContextoCategoriasCache = [];
let aiContextoListenersConfigurados = false;

/**
 * Devuelve el estilo HTML de la insignia de categoría según su nombre.
 */
function getCategoriaBadgeHtml(categoria) {
    const cat = String(categoria || 'General').toLowerCase().trim();
    const map = {
        'idealandia': { bg: '#eff6ff', color: '#1d4ed8', border: '#bfdbfe' },
        'idealita': { bg: '#f5f3ff', color: '#6d28d9', border: '#ddd6fe' },
        'finanzas': { bg: '#ecfdf5', color: '#047857', border: '#a7f3d0' },
        'pensiones': { bg: '#fef3c7', color: '#b45309', border: '#fde68a' },
        'reglas': { bg: '#fef2f2', color: '#b91c1c', border: '#fecaca' },
        'ideas': { bg: '#fdf4ff', color: '#a21caf', border: '#f5d0fe' },
        'asociados': { bg: '#e0e7ff', color: '#3730a3', border: '#c7d2fe' },
        'servicios': { bg: '#f0fdf4', color: '#166534', border: '#bbf7d0' },
        'administración': { bg: '#f1f5f9', color: '#334155', border: '#cbd5e1' },
        'administracion': { bg: '#f1f5f9', color: '#334155', border: '#cbd5e1' }
    };

    const style = map[cat] || { bg: '#f8fafc', color: '#475569', border: '#e2e8f0' };
    return `<span style="font-weight: 700; padding: 2px 8px; border-radius: 4px; background: ${style.bg}; color: ${style.color}; border: 1px solid ${style.border}; font-size: 0.8rem; display: inline-block;">${escapeHTML(categoria || 'General')}</span>`;
}

/**
 * Carga los registros de ai_contexto desde la API administrativa.
 */
async function loadAiContexto() {
    const tbody = document.getElementById('admin-contexto-tbody');
    if (!tbody) return;

    tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; padding: 20px;"><i class="fas fa-spinner fa-spin"></i> Cargando contexto de Idealita...</td></tr>';

    try {
        const res = await fetch('/api/admin/contexto');
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            handleAdminError(res, data, 'Error al cargar el contexto de Idealita.');
            return;
        }

        const data = await res.json();
        aiContextoCache = Array.isArray(data.contextos) ? data.contextos : [];
        aiContextoCategoriasCache = Array.isArray(data.categorias) ? data.categorias : [];

        actualizarSelectCategoriasContexto();
        configurarEventosAiContexto();
        filtrarYRenderizarAiContexto();
    } catch (err) {
        console.error('Error in loadAiContexto:', err);
        tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; padding: 20px; color: #dc2626;">Error de red al cargar el contexto.</td></tr>';
    }
}

/**
 * Actualiza el select de categorías y el datalist del formulario.
 */
function actualizarSelectCategoriasContexto() {
    const select = document.getElementById('admin-contexto-filtro-categoria');
    const datalist = document.getElementById('lista-categorias-contexto');

    // Categorías combinadas
    const defaults = ['General', 'Idealandia', 'Idealita', 'Reglas', 'Ideas', 'Finanzas', 'Pensiones', 'Asociados', 'Servicios', 'Administración'];
    const categoriasFromCache = aiContextoCache.map(c => c.categoria).filter(Boolean);
    const todas = Array.from(new Set([...defaults, ...aiContextoCategoriasCache, ...categoriasFromCache])).sort();

    if (select) {
        const currentVal = select.value;
        select.innerHTML = '<option value="todas">Todas las categorías</option>';
        todas.forEach(cat => {
            const opt = document.createElement('option');
            opt.value = cat;
            opt.textContent = cat;
            select.appendChild(opt);
        });
        if (currentVal && (currentVal === 'todas' || todas.includes(currentVal))) {
            select.value = currentVal;
        }
    }

    if (datalist) {
        datalist.innerHTML = '';
        todas.forEach(cat => {
            const opt = document.createElement('option');
            opt.value = cat;
            datalist.appendChild(opt);
        });
    }
}

/**
 * Aplica los filtros de búsqueda, categoría y estado sobre el caché y dibuja las filas.
 */
function filtrarYRenderizarAiContexto() {
    const tbody = document.getElementById('admin-contexto-tbody');
    const counter = document.getElementById('admin-contexto-counter');
    const searchInput = document.getElementById('admin-contexto-search');
    const catSelect = document.getElementById('admin-contexto-filtro-categoria');
    const statusSelect = document.getElementById('admin-contexto-filtro-estatus');

    if (!tbody) return;

    const canCreate = !window.userAdminPermissions || window.userAdminPermissions.has('contexto.create');
    const canUpdate = !window.userAdminPermissions || window.userAdminPermissions.has('contexto.update');
    const canDelete = !window.userAdminPermissions || window.userAdminPermissions.has('contexto.delete');

    const btnNuevo = document.getElementById('btn-nuevo-contexto');
    if (btnNuevo) {
        btnNuevo.style.display = canCreate ? 'inline-flex' : 'none';
    }

    const query = searchInput ? searchInput.value.toLowerCase().trim() : '';
    const categoria = catSelect ? catSelect.value : 'todas';
    const estatus = statusSelect ? statusSelect.value : 'todos';

    const filtrados = aiContextoCache.filter(item => {
        // Filtro por estatus
        if (estatus !== 'todos') {
            const esperado = estatus === '1' ? 1 : 0;
            if (item.activo !== esperado) return false;
        }

        // Filtro por categoría
        if (categoria !== 'todas') {
            if (String(item.categoria || '').toLowerCase() !== categoria.toLowerCase()) return false;
        }

        // Filtro por texto
        if (query) {
            const matchTitulo = String(item.titulo || '').toLowerCase().includes(query);
            const matchContenido = String(item.contenido || '').toLowerCase().includes(query);
            const matchCat = String(item.categoria || '').toLowerCase().includes(query);
            if (!matchTitulo && !matchContenido && !matchCat) return false;
        }

        return true;
    });

    if (counter) {
        counter.textContent = `${filtrados.length} de ${aiContextoCache.length} registros`;
    }

    tbody.innerHTML = '';

    if (filtrados.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="8" style="text-align: center; padding: 32px 20px; color: #64748b;">
                    <i class="fas fa-search" style="font-size: 1.3rem; margin-bottom: 8px; display: block; color: #cbd5e1;"></i>
                    No se encontraron registros de contexto con los filtros aplicados.
                </td>
            </tr>
        `;
        return;
    }

    filtrados.forEach(item => {
        const tr = document.createElement('tr');
        tr.dataset.contextoId = item.id;

        // 1. Categoría
        const tdCat = document.createElement('td');
        tdCat.innerHTML = getCategoriaBadgeHtml(item.categoria);
        tr.appendChild(tdCat);

        // 2. Título
        const tdTitulo = document.createElement('td');
        tdTitulo.innerHTML = `<strong>${escapeHTML(item.titulo)}</strong>`;
        tr.appendChild(tdTitulo);

        // 3. Contenido (preview con visualización de texto largo)
        const tdContenido = document.createElement('td');
        tdContenido.style.fontSize = '0.86rem';
        tdContenido.style.color = '#334155';
        tdContenido.style.lineHeight = '1.45';

        const contenidoStr = String(item.contenido || '');
        if (contenidoStr.length > 130) {
            const textoCorto = escapeHTML(contenidoStr.slice(0, 120));
            tdContenido.innerHTML = `
                <span>${textoCorto}...</span>
                <button type="button" class="btn-ver-mas-contexto" style="background: none; border: none; color: #7c3aed; font-weight: 700; cursor: pointer; padding: 0 4px; font-size: 0.8rem;" title="Hacer clic para ver el contenido completo">
                    [Ver más]
                </button>
            `;
            const btnMas = tdContenido.querySelector('.btn-ver-mas-contexto');
            if (btnMas) btnMas.onclick = () => abrirModalEditarContexto(item);
        } else {
            tdContenido.textContent = contenidoStr;
        }
        tr.appendChild(tdContenido);

        // 4. Prioridad
        const tdPrio = document.createElement('td');
        tdPrio.style.textAlign = 'center';
        tdPrio.innerHTML = `<span style="font-weight: 700; color: #1e293b; background: #f8fafc; padding: 2px 8px; border-radius: 4px; border: 1px solid #e2e8f0;">${item.prioridad}</span>`;
        tr.appendChild(tdPrio);

        // 5. Versión
        const tdVersion = document.createElement('td');
        tdVersion.style.textAlign = 'center';
        tdVersion.innerHTML = `<span style="font-weight: 600; color: #475569; font-size: 0.82rem; background: #f1f5f9; padding: 2px 6px; border-radius: 4px;">v${item.version}</span>`;
        tr.appendChild(tdVersion);

        // 6. Estatus
        const tdStatus = document.createElement('td');
        tdStatus.style.textAlign = 'center';
        if (item.activo === 1) {
            tdStatus.innerHTML = '<span style="font-weight: 700; color: #166534; background: #dcfce7; padding: 3px 8px; border-radius: 4px; font-size: 0.78rem;"><i class="fas fa-check-circle"></i> Activo</span>';
        } else {
            tdStatus.innerHTML = '<span style="font-weight: 700; color: #64748b; background: #f1f5f9; padding: 3px 8px; border-radius: 4px; font-size: 0.78rem;"><i class="fas fa-ban"></i> Inactivo</span>';
        }
        tr.appendChild(tdStatus);

        // 7. Actualizado
        const tdFecha = document.createElement('td');
        tdFecha.style.textAlign = 'center';
        tdFecha.style.fontSize = '0.8rem';
        tdFecha.style.color = '#64748b';
        tdFecha.textContent = item.updated_at ? item.updated_at.replace('T', ' ').slice(0, 16) : '—';
        tr.appendChild(tdFecha);

        // 8. Acciones
        const tdAcciones = document.createElement('td');
        tdAcciones.className = 'admin-actions-cell';
        const actionsGroup = createAdminActionsGroup();

        if (canUpdate) {
            // Botón Editar
            const editBtn = createAdminActionButton({
                type: 'edit',
                icon: 'fas fa-pen',
                title: 'Editar contexto',
                srText: 'Editar',
                onClick: () => abrirModalEditarContexto(item)
            });
            actionsGroup.appendChild(editBtn);

            // Botón Activar / Desactivar
            const toggleBtn = createAdminActionButton({
                type: item.activo ? 'toggle-active' : 'toggle-inactive',
                icon: item.activo ? 'fas fa-toggle-on' : 'fas fa-toggle-off',
                title: item.activo ? 'Desactivar contexto' : 'Activar contexto',
                srText: item.activo ? 'Desactivar' : 'Activar',
                onClick: async () => {
                    await toggleEstatusContexto(item.id, item.activo ? 0 : 1);
                }
            });
            actionsGroup.appendChild(toggleBtn);
        }

        if (canDelete) {
            // Botón Eliminar
            const deleteBtn = createAdminActionButton({
                type: 'delete',
                icon: 'fas fa-trash',
                title: 'Eliminar contexto',
                srText: 'Eliminar',
                onClick: async () => {
                    await confirmarEliminarContexto(item);
                }
            });
            actionsGroup.appendChild(deleteBtn);
        }

        if (!canUpdate && !canDelete) {
            tdAcciones.innerHTML = '<span style="color: #94a3b8; font-size: 0.8rem; font-style: italic;">Solo lectura</span>';
        } else {
            tdAcciones.appendChild(actionsGroup);
        }
        tr.appendChild(tdAcciones);

        tbody.appendChild(tr);
    });

    const table = document.getElementById('admin-contexto-table');
    if (table) makeAdminTableSortable(table);
}

/**
 * Abre el modal para crear un nuevo registro de contexto.
 */
function abrirModalCrearContexto() {
    if (window.userAdminPermissions && !window.userAdminPermissions.has('contexto.create')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    const modal = document.getElementById('modal-ai-contexto');
    const form = document.getElementById('form-ai-contexto');
    const titulo = document.getElementById('modal-ai-contexto-titulo');
    const versionBadge = document.getElementById('ai-contexto-version-badge');

    if (!modal || !form) return;

    form.reset();
    document.getElementById('ai-contexto-id').value = '';
    document.getElementById('ai-contexto-categoria').value = 'General';
    document.getElementById('ai-contexto-prioridad').value = '100';
    document.getElementById('ai-contexto-activo').checked = true;

    if (titulo) {
        titulo.innerHTML = '<i class="fas fa-brain" style="color: #8b5cf6;"></i> <span>Nuevo Contexto de Idealita</span>';
    }
    if (versionBadge) {
        versionBadge.style.display = 'none';
    }

    modal.style.display = 'flex';
}

/**
 * Abre el modal para editar un contexto existente.
 */
function abrirModalEditarContexto(item) {
    if (window.userAdminPermissions && !window.userAdminPermissions.has('contexto.update')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    const modal = document.getElementById('modal-ai-contexto');
    const form = document.getElementById('form-ai-contexto');
    const titulo = document.getElementById('modal-ai-contexto-titulo');
    const versionBadge = document.getElementById('ai-contexto-version-badge');
    const versionVal = document.getElementById('ai-contexto-version-val');

    if (!modal || !form || !item) return;

    form.reset();
    document.getElementById('ai-contexto-id').value = item.id;
    document.getElementById('ai-contexto-categoria').value = item.categoria || 'General';
    document.getElementById('ai-contexto-titulo').value = item.titulo || '';
    document.getElementById('ai-contexto-contenido').value = item.contenido || '';
    document.getElementById('ai-contexto-prioridad').value = item.prioridad || 100;
    document.getElementById('ai-contexto-activo').checked = item.activo === 1;

    if (titulo) {
        titulo.innerHTML = `<i class="fas fa-pen-fancy" style="color: #8b5cf6;"></i> <span>Editar Contexto: ${escapeHTML(item.titulo)}</span>`;
    }
    if (versionVal) {
        versionVal.textContent = item.version || 1;
    }
    if (versionBadge) {
        versionBadge.style.display = 'inline-block';
    }

    modal.style.display = 'flex';
}

/**
 * Cierra el modal de contexto.
 */
function cerrarModalAiContexto() {
    const modal = document.getElementById('modal-ai-contexto');
    if (modal) modal.style.display = 'none';
}

/**
 * Alterna el estatus activo/inactivo de un contexto.
 */
async function toggleEstatusContexto(id, nuevoActivo) {
    if (window.userAdminPermissions && !window.userAdminPermissions.has('contexto.update')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    try {
        const res = await fetch(`/api/admin/contexto/${id}/toggle`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ activo: nuevoActivo })
        });

        const data = await res.json();
        if (res.ok) {
            if (window.showModal) window.showModal(data.message || 'Estatus actualizado.');
            await loadAiContexto();
        } else {
            handleAdminError(res, data, 'Error al cambiar estatus del contexto.');
        }
    } catch (err) {
        console.error('Error toggling contexto:', err);
        if (window.showModal) window.showModal('Error de red al actualizar estatus.');
    }
}

/**
 * Solicita confirmación y elimina un registro de contexto.
 */
async function confirmarEliminarContexto(item) {
    if (window.userAdminPermissions && !window.userAdminPermissions.has('contexto.delete')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    const confirmacion = window.confirm(`¿Estás seguro de que deseas eliminar el contexto "${item.titulo}"?\n\nEsta acción eliminará el conocimiento de la base de datos.`);
    if (!confirmacion) return;

    try {
        const res = await fetch(`/api/admin/contexto/${item.id}`, {
            method: 'DELETE'
        });

        const data = await res.json();
        if (res.ok) {
            if (window.showModal) window.showModal(data.message || 'Contexto eliminado.');
            await loadAiContexto();
        } else {
            handleAdminError(res, data, 'Error al eliminar contexto.');
        }
    } catch (err) {
        console.error('Error deleting contexto:', err);
        if (window.showModal) window.showModal('Error de red al eliminar contexto.');
    }
}

/**
 * Configura los eventos e interacciones del módulo de contexto.
 */
function configurarEventosAiContexto() {
    if (aiContextoListenersConfigurados) return;
    aiContextoListenersConfigurados = true;

    // Botón abrir modal nuevo
    const btnNuevo = document.getElementById('btn-nuevo-contexto');
    if (btnNuevo) {
        btnNuevo.addEventListener('click', () => abrirModalCrearContexto());
    }

    // Botones cerrar modal
    const btnCerrar = document.getElementById('btn-cerrar-modal-ai-contexto');
    const btnCancelar = document.getElementById('btn-cancelar-modal-ai-contexto');
    if (btnCerrar) btnCerrar.addEventListener('click', cerrarModalAiContexto);
    if (btnCancelar) btnCancelar.addEventListener('click', cerrarModalAiContexto);

    // Filtros interactivos
    const searchInput = document.getElementById('admin-contexto-search');
    const catSelect = document.getElementById('admin-contexto-filtro-categoria');
    const statusSelect = document.getElementById('admin-contexto-filtro-estatus');

    if (searchInput) searchInput.addEventListener('input', () => filtrarYRenderizarAiContexto());
    if (catSelect) catSelect.addEventListener('change', () => filtrarYRenderizarAiContexto());
    if (statusSelect) statusSelect.addEventListener('change', () => filtrarYRenderizarAiContexto());

    // Submit del formulario (crear / editar)
    const form = document.getElementById('form-ai-contexto');
    if (form) {
        form.addEventListener('submit', async (e) => {
            e.preventDefault();

            const id = document.getElementById('ai-contexto-id').value;
            const categoria = document.getElementById('ai-contexto-categoria').value.trim();
            const titulo = document.getElementById('ai-contexto-titulo').value.trim();
            const contenido = document.getElementById('ai-contexto-contenido').value.trim();
            const prioridad = parseInt(document.getElementById('ai-contexto-prioridad').value, 10) || 100;
            const activo = document.getElementById('ai-contexto-activo').checked ? 1 : 0;

            if (!titulo || !contenido) {
                if (window.showModal) window.showModal('El título y contenido son obligatorios.');
                else alert('El título y contenido son obligatorios.');
                return;
            }

            const isEdit = !!id;
            if (isEdit && window.userAdminPermissions && !window.userAdminPermissions.has('contexto.update')) {
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
                return;
            }
            if (!isEdit && window.userAdminPermissions && !window.userAdminPermissions.has('contexto.create')) {
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
                return;
            }
            const url = isEdit ? `/api/admin/contexto/${id}` : '/api/admin/contexto';
            const method = isEdit ? 'PUT' : 'POST';

            try {
                const res = await fetch(url, {
                    method,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        categoria: categoria || 'General',
                        titulo,
                        contenido,
                        prioridad,
                        activo
                    })
                });

                const data = await res.json();
                if (res.ok) {
                    cerrarModalAiContexto();
                    if (window.showModal) window.showModal(data.message || 'Contexto guardado exitosamente.');
                    await loadAiContexto();
                } else {
                    handleAdminError(res, data, 'Error al guardar contexto.');
                }
            } catch (err) {
                console.error('Error saving contexto:', err);
                if (window.showModal) window.showModal('Error de red al guardar contexto.');
            }
        });
    }
}

window.loadAiContexto = loadAiContexto;
window.abrirModalCrearContexto = abrirModalCrearContexto;
window.abrirModalEditarContexto = abrirModalEditarContexto;
window.toggleEstatusContexto = toggleEstatusContexto;
window.confirmarEliminarContexto = confirmarEliminarContexto;

// =========================================================================
// GESTIÓN DE INDICADORES DE PENSIONES (FASE 4 - ADMIN UI)
// =========================================================================

let pensionesIndicadoresData = [];
let pensionesHistorialData = [];
let pensionesSyncsData = [];

function formatPensionCurrency(num) {
    if (num === null || num === undefined || isNaN(num)) return '-';
    return new Intl.NumberFormat('es-MX', {
        style: 'currency',
        currency: 'MXN',
        minimumFractionDigits: 2,
        maximumFractionDigits: 4
    }).format(num);
}

function formatPensionValor(val, unidad) {
    if (val === null || val === undefined || isNaN(val)) return '-';
    if (unidad === 'PESOS_DIARIOS' || unidad === 'PESOS_MENSUALES') {
        return formatPensionCurrency(val);
    }
    return Number(val).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

function renderPensionRegimenBadge(regimen) {
    const reg = (regimen || '').toLowerCase();
    if (reg === 'ley73') {
        return '<span class="admin-pensiones-badge admin-pensiones-badge--ley73">Ley 73</span>';
    } else if (reg === 'ley97') {
        return '<span class="admin-pensiones-badge admin-pensiones-badge--ley97">Ley 97</span>';
    }
    return '<span class="admin-pensiones-badge admin-pensiones-badge--general">General</span>';
}

function renderPensionTipoBadge(tipo) {
    if (tipo === 'OFICIAL') {
        return '<span class="admin-pensiones-badge admin-pensiones-badge--oficial"><i class="fas fa-certificate"></i> OFICIAL</span>';
    }
    return '<span class="admin-pensiones-badge admin-pensiones-badge--estimado"><i class="fas fa-hourglass-half"></i> ESTIMADO</span>';
}

function renderPensionMetodoBadge(metodo) {
    if (metodo === 'AUTOMATICA') {
        return '<span class="admin-pensiones-badge admin-pensiones-badge--auto"><i class="fas fa-bolt"></i> AUTO</span>';
    }
    return '<span class="admin-pensiones-badge admin-pensiones-badge--manual"><i class="fas fa-hand"></i> MANUAL</span>';
}

function renderPensionEstadoBadge(activo) {
    if (activo) {
        return '<span class="badge" style="background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0; padding: 3px 8px; border-radius: 9999px; font-weight: 600; font-size: 0.75rem;"><i class="fas fa-check-circle"></i> Activo</span>';
    }
    return '<span class="badge" style="background: #f1f5f9; color: #64748b; border: 1px solid #cbd5e1; padding: 3px 8px; border-radius: 9999px; font-weight: 600; font-size: 0.75rem;"><i class="fas fa-ban"></i> Inactivo</span>';
}

function renderPensionBloqueoBadge(bloqueado) {
    if (bloqueado) {
        return '<span class="admin-pensiones-badge admin-pensiones-badge--locked" title="Auto-sync bloqueada: no será sobreescrito automáticamente"><i class="fas fa-lock"></i> 🔒</span>';
    }
    return '<span class="admin-pensiones-badge admin-pensiones-badge--unlocked" title="Auto-sync permitida"><i class="fas fa-rotate"></i> 🔄</span>';
}

async function loadPensionesIndicadores() {
    try {
        const res = await fetch('/api/admin/pensiones/indicadores');
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            handleAdminError(res, data, 'Error al cargar los indicadores de pensiones.');
            return;
        }
        const data = await res.json();
        pensionesIndicadoresData = (data && data.indicadores) ? data.indicadores : [];

        // Poblar dinámicamente el selector de año
        const anioSelect = document.getElementById('admin-pensiones-filtro-anio');
        if (anioSelect) {
            const currentSelected = anioSelect.value;
            const years = Array.from(new Set(pensionesIndicadoresData.map(i => i.anio_referencia).filter(Boolean))).sort((a, b) => b - a);
            anioSelect.innerHTML = '<option value="todos">Todos los años</option>' + 
                years.map(y => `<option value="${y}">${y}</option>`).join('');
            if (currentSelected && (currentSelected === 'todos' || years.includes(parseInt(currentSelected, 10)))) {
                anioSelect.value = currentSelected;
            }
        }

        // Visibilidad del botón de sincronizar según asesoria_pensiones.update
        const btnSync = document.getElementById('admin-pensiones-btn-sync');
        if (btnSync) {
            const canUpdate = window.userAdminPermissions && window.userAdminPermissions.has('asesoria_pensiones.update');
            btnSync.style.display = canUpdate ? 'inline-flex' : 'none';
        }

        renderPensionesIndicadoresTabla();
    } catch (err) {
        console.error('Error in loadPensionesIndicadores:', err);
        const counter = document.getElementById('admin-pensiones-counter');
        if (counter) counter.textContent = 'Error al cargar indicadores.';
    }
}

function renderPensionesIndicadoresTabla() {
    const tbody = document.getElementById('admin-pensiones-tbody');
    const counter = document.getElementById('admin-pensiones-counter');
    if (!tbody) return;

    const fRegimen = (document.getElementById('admin-pensiones-filtro-regimen')?.value || 'todos').toLowerCase();
    const fAnio = document.getElementById('admin-pensiones-filtro-anio')?.value || 'todos';
    const fTipo = document.getElementById('admin-pensiones-filtro-tipo')?.value || 'todos';
    const fMetodo = document.getElementById('admin-pensiones-filtro-metodo')?.value || 'todos';
    const fEstado = document.getElementById('admin-pensiones-filtro-estado')?.value || 'todos';

    const filtered = pensionesIndicadoresData.filter(item => {
        if (fRegimen !== 'todos' && (item.regimen || '').toLowerCase() !== fRegimen) return false;
        if (fAnio !== 'todos' && String(item.anio_referencia) !== String(fAnio)) return false;
        if (fTipo !== 'todos' && item.tipo_valor !== fTipo) return false;
        if (fMetodo !== 'todos' && item.metodo_obtencion !== fMetodo) return false;
        if (fEstado !== 'todos' && String(item.activo) !== String(fEstado)) return false;
        return true;
    });

    if (counter) {
        counter.textContent = `Mostrando ${filtered.length} de ${pensionesIndicadoresData.length} indicadores`;
    }

    tbody.innerHTML = '';
    if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="12" style="text-align: center; color: #64748b; padding: 24px;">No se encontraron indicadores con los filtros seleccionados.</td></tr>';
        return;
    }

    const canUpdate = window.userAdminPermissions && window.userAdminPermissions.has('asesoria_pensiones.update');

    filtered.forEach(ind => {
        const tr = document.createElement('tr');
        
        // Indicador
        const tdNombre = document.createElement('td');
        tdNombre.innerHTML = `<strong>${escapeHTML(ind.nombre)}</strong>`;

        // Código
        const tdCodigo = document.createElement('td');
        tdCodigo.innerHTML = `<span class="admin-pensiones-badge" style="background: #f1f5f9; color: #334155; font-family: monospace;">${escapeHTML(ind.codigo)}</span>`;

        // Régimen
        const tdRegimen = document.createElement('td');
        tdRegimen.style.textAlign = 'center';
        tdRegimen.innerHTML = renderPensionRegimenBadge(ind.regimen);

        // Año
        const tdAnio = document.createElement('td');
        tdAnio.style.textAlign = 'center';
        tdAnio.innerHTML = `<strong>${escapeHTML(ind.anio_referencia)}</strong>`;

        // Valor
        const tdValor = document.createElement('td');
        tdValor.style.textAlign = 'right';
        tdValor.style.fontWeight = '700';
        tdValor.innerHTML = formatPensionValor(ind.valor, ind.unidad);

        // Unidad
        const tdUnidad = document.createElement('td');
        tdUnidad.style.textAlign = 'center';
        tdUnidad.innerHTML = `<span style="font-size: 0.8rem; color: #64748b;">${escapeHTML(ind.unidad)}</span>`;

        // Tipo
        const tdTipo = document.createElement('td');
        tdTipo.style.textAlign = 'center';
        tdTipo.innerHTML = renderPensionTipoBadge(ind.tipo_valor);

        // Vigencia
        const tdVigencia = document.createElement('td');
        tdVigencia.style.textAlign = 'center';
        tdVigencia.style.fontSize = '0.82rem';
        const finStr = ind.fecha_vigencia_fin || 'Indefinida';
        tdVigencia.innerHTML = `<span>${escapeHTML(ind.fecha_vigencia_inicio)}</span><br><span style="color: #94a3b8;">a</span><br><span>${escapeHTML(finStr)}</span>`;

        // Fuente
        const tdFuente = document.createElement('td');
        tdFuente.style.fontSize = '0.85rem';
        if (ind.fuente_url) {
            tdFuente.innerHTML = `<a href="${escapeHTML(ind.fuente_url)}" target="_blank" rel="noopener noreferrer" style="color: #2563eb; text-decoration: underline;" title="${escapeHTML(ind.fuente_url)}">${escapeHTML(ind.fuente)} <i class="fas fa-external-link-alt" style="font-size: 0.75rem;"></i></a>`;
        } else {
            tdFuente.textContent = ind.fuente || '-';
        }

        // Método
        const tdMetodo = document.createElement('td');
        tdMetodo.style.textAlign = 'center';
        tdMetodo.innerHTML = renderPensionMetodoBadge(ind.metodo_obtencion);

        // Estado (con bloqueo auto-sync)
        const tdEstado = document.createElement('td');
        tdEstado.style.textAlign = 'center';
        tdEstado.innerHTML = `<div style="display: flex; flex-direction: column; gap: 4px; align-items: center;">
            ${renderPensionEstadoBadge(ind.activo)}
            ${renderPensionBloqueoBadge(ind.bloqueo_actualizacion_automatica)}
        </div>`;

        // Acciones
        const tdAcciones = document.createElement('td');
        tdAcciones.className = 'admin-actions-cell';
        tdAcciones.style.textAlign = 'center';
        const group = createAdminActionsGroup();

        // 1. Ver Detalle (siempre accesible para asesoria_pensiones.read)
        const btnDetalle = createAdminActionButton({
            type: 'detail',
            icon: 'fas fa-circle-info',
            title: `Ver detalle completo de ${ind.nombre} (${ind.anio_referencia})`,
            srText: 'Ver detalle',
            onClick: () => abrirModalDetalleIndicador(ind.id)
        });
        group.appendChild(btnDetalle);

        // 2. Acciones mutadoras (sólo si tiene asesoria_pensiones.update)
        if (canUpdate) {
            // Editar
            const btnEdit = createAdminActionButton({
                type: 'edit',
                icon: 'fas fa-pen-to-square',
                title: `Editar indicador ${ind.nombre}`,
                srText: 'Editar',
                onClick: () => abrirModalEditarIndicador(ind.id)
            });
            group.appendChild(btnEdit);

            // Toggle Activo/Inactivo
            const btnToggleEstado = createAdminActionButton({
                type: ind.activo ? 'toggle-active' : 'toggle-inactive',
                icon: ind.activo ? 'fas fa-toggle-on' : 'fas fa-toggle-off',
                title: ind.activo ? 'Desactivar indicador' : 'Activar indicador',
                srText: ind.activo ? 'Desactivar' : 'Activar',
                onClick: () => toggleEstadoIndicador(ind.id, ind.activo ? 0 : 1)
            });
            group.appendChild(btnToggleEstado);

            // Toggle Bloqueo auto-sync
            const btnToggleBloqueo = createAdminActionButton({
                type: ind.bloqueo_actualizacion_automatica ? 'lock' : 'unlock',
                icon: ind.bloqueo_actualizacion_automatica ? 'fas fa-lock' : 'fas fa-lock-open',
                title: ind.bloqueo_actualizacion_automatica ? 'Desbloquear auto-sync (permitir actualización automática)' : 'Bloquear auto-sync (proteger contra actualización automática)',
                srText: ind.bloqueo_actualizacion_automatica ? 'Desbloquear auto-sync' : 'Bloquear auto-sync',
                onClick: () => toggleBloqueoIndicador(ind.id, ind.bloqueo_actualizacion_automatica ? 0 : 1)
            });
            group.appendChild(btnToggleBloqueo);

            // Eliminar Indicador
            const btnDelete = createAdminActionButton({
                type: 'delete',
                icon: 'fas fa-trash-can',
                title: `Eliminar indicador ${ind.nombre} (${ind.anio_referencia})`,
                srText: 'Eliminar',
                onClick: () => confirmarEliminarIndicador(ind)
            });
            group.appendChild(btnDelete);
        }

        tdAcciones.appendChild(group);

        tr.appendChild(tdNombre);
        tr.appendChild(tdCodigo);
        tr.appendChild(tdRegimen);
        tr.appendChild(tdAnio);
        tr.appendChild(tdValor);
        tr.appendChild(tdUnidad);
        tr.appendChild(tdTipo);
        tr.appendChild(tdVigencia);
        tr.appendChild(tdFuente);
        tr.appendChild(tdMetodo);
        tr.appendChild(tdEstado);
        tr.appendChild(tdAcciones);

        tbody.appendChild(tr);
    });

    const tabla = document.getElementById('admin-pensiones-tabla');
    if (tabla) makeAdminTableSortable(tabla);
}

async function abrirModalDetalleIndicador(id) {
    let ind = pensionesIndicadoresData.find(i => i.id === id);
    if (!ind) {
        try {
            const res = await fetch(`/api/admin/pensiones/indicadores/${id}`);
            if (res.ok) {
                const data = await res.json();
                ind = data.indicador;
            }
        } catch (e) {
            console.error('Error fetching indicator details:', e);
        }
    }
    if (!ind) {
        if (window.showModal) window.showModal('No se pudo encontrar el detalle del indicador.');
        return;
    }

    const modal = document.getElementById('modal-pension-detalle');
    const modalBody = document.getElementById('modal-pension-detalle-body');
    const modalTitulo = document.getElementById('modal-pension-detalle-titulo');
    if (!modal || !modalBody) return;

    if (modalTitulo) {
        modalTitulo.innerHTML = `<i class="fas fa-circle-info" style="color: #2563eb;"></i> <span>Detalle: ${escapeHTML(ind.nombre)} (${escapeHTML(ind.anio_referencia)})</span>`;
    }

    // Determinación de fecha de observación de fuente para transparencia
    let fechaObservacionStr = ind.fecha_vigencia_inicio;
    if (ind.codigo === 'SALARIO_MINIMO_GENERAL' && ind.anio_referencia === 2026) {
        fechaObservacionStr = '01/10/2026 (publicado por Banxico / CONASAMI)';
    } else if (ind.codigo === 'PENSION_MINIMA_LEY_73' && ind.anio_referencia === 2026) {
        fechaObservacionStr = 'Derivada atómicamente de SMG 2026 (observación 01/10/2026)';
    }

    modalBody.innerHTML = `
        <!-- TRANSPARENCIA DE FECHAS (Requisito clave de auditoría) -->
        <div style="background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 8px; padding: 14px; margin-bottom: 18px;">
            <div style="font-weight: 700; color: #1e40af; margin-bottom: 8px; display: flex; align-items: center; gap: 8px;">
                <i class="fas fa-calendar-check"></i> Transparencia de Fechas y Vigencia Legal
            </div>
            <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; font-size: 0.85rem;">
                <div>
                    <span style="color: #64748b; display: block; font-weight: 600;">Fecha Observación Fuente:</span>
                    <strong style="color: #1e293b;">${escapeHTML(fechaObservacionStr)}</strong>
                </div>
                <div>
                    <span style="color: #64748b; display: block; font-weight: 600;">Inicio de Vigencia Legal:</span>
                    <strong style="color: #1e293b;">${escapeHTML(ind.fecha_vigencia_inicio)}</strong>
                </div>
                <div>
                    <span style="color: #64748b; display: block; font-weight: 600;">Fin de Vigencia Legal:</span>
                    <strong style="color: #1e293b;">${escapeHTML(ind.fecha_vigencia_fin || 'Indefinida / En vigor')}</strong>
                </div>
                <div>
                    <span style="color: #64748b; display: block; font-weight: 600;">Ejercicio Fiscal Aplicable:</span>
                    <strong style="color: #1e293b;">${escapeHTML(ind.anio_referencia)}</strong>
                </div>
            </div>
            <div style="margin-top: 8px; font-size: 0.78rem; color: #3b82f6; border-top: 1px dashed #bfdbfe; padding-top: 6px;">
                <i class="fas fa-circle-exclamation"></i> <em>Nota Institucional:</em> La fecha de observación de la fuente corresponde a la publicación de la serie oficial por la autoridad emisora. La vigencia legal surte efectos jurídicos en Idealandia durante todo el ejercicio fiscal indicado (1 de enero al 31 de diciembre).
            </div>
        </div>

        <!-- 18 CAMPOS COMPLETOS -->
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 14px; font-size: 0.88rem; margin-bottom: 16px;">
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">1. ID DE REGISTRO</span>
                <span style="font-weight: 600; color: #1e293b;">${escapeHTML(ind.id)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">2. CÓDIGO</span>
                <span style="font-weight: 600; font-family: monospace; color: #1e293b;">${escapeHTML(ind.codigo)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">3. RÉGIMEN</span>
                <span>${renderPensionRegimenBadge(ind.regimen)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">4. NOMBRE DEL INDICADOR</span>
                <span style="font-weight: 600; color: #1e293b;">${escapeHTML(ind.nombre)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">5. VALOR NUMÉRICO</span>
                <span style="font-weight: 700; color: #0f172a; font-size: 1.05rem;">${formatPensionValor(ind.valor, ind.unidad)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">6. UNIDAD DE MEDIDA</span>
                <span style="font-weight: 600; color: #475569;">${escapeHTML(ind.unidad)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">7. TIPO DE VALOR</span>
                <span>${renderPensionTipoBadge(ind.tipo_valor)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">8. AÑO DE REFERENCIA</span>
                <span style="font-weight: 700; color: #1e293b;">${escapeHTML(ind.anio_referencia)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">9. INICIO DE VIGENCIA</span>
                <span style="font-weight: 600; color: #1e293b;">${escapeHTML(ind.fecha_vigencia_inicio)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">10. FIN DE VIGENCIA</span>
                <span style="font-weight: 600; color: #1e293b;">${escapeHTML(ind.fecha_vigencia_fin || 'Indefinida')}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">11. FUENTE OFICIAL</span>
                <span style="font-weight: 600; color: #1e293b;">${escapeHTML(ind.fuente)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">12. MÉTODO DE OBTENCIÓN</span>
                <span>${renderPensionMetodoBadge(ind.metodo_obtencion)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">13. BLOQUEO AUTO-SYNC</span>
                <span>${renderPensionBloqueoBadge(ind.bloqueo_actualizacion_automatica)} ${ind.bloqueo_actualizacion_automatica ? 'Protegido contra auto-sync' : 'Auto-sync habilitado'}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">14. ESTADO OPERATIVO</span>
                <span>${renderPensionEstadoBadge(ind.activo)}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">15. FECHA DE CREACIÓN</span>
                <span style="color: #64748b;">${escapeHTML(ind.created_at || '-')}</span>
            </div>
            <div style="padding: 8px 12px; background: #f8fafc; border-radius: 6px;">
                <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">16. ÚLTIMA ACTUALIZACIÓN</span>
                <span style="color: #64748b;">${escapeHTML(ind.updated_at || '-')}</span>
            </div>
        </div>

        <div style="margin-bottom: 12px; padding: 10px 14px; background: #f8fafc; border-radius: 6px; font-size: 0.88rem;">
            <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">17. FUNDAMENTO LEGAL</span>
            <div style="color: #1e293b; margin-top: 4px; line-height: 1.4;">${escapeHTML(ind.fundamento_legal || 'No especificado')}</div>
        </div>

        <div style="margin-bottom: 16px; padding: 10px 14px; background: #f8fafc; border-radius: 6px; font-size: 0.88rem;">
            <span style="color: #64748b; display: block; font-size: 0.75rem; font-weight: 700;">18. FÓRMULA DE CÁLCULO / DERIVACIÓN</span>
            <div style="color: #1e293b; margin-top: 4px; font-family: monospace;">${escapeHTML(ind.formula_calculo || 'Directo / No aplica fórmula')}</div>
        </div>

        ${ind.fuente_url ? `
        <div style="margin-bottom: 16px; font-size: 0.85rem;">
            <span style="color: #64748b; font-weight: 600;">Enlace a fuente oficial: </span>
            <a href="${escapeHTML(ind.fuente_url)}" target="_blank" rel="noopener noreferrer" style="color: #2563eb; text-decoration: underline;">
                ${escapeHTML(ind.fuente_url)} <i class="fas fa-arrow-up-right-from-square" style="font-size: 0.75rem;"></i>
            </a>
        </div>` : ''}

        <div style="display: flex; justify-content: flex-end; border-top: 1px solid #e2e8f0; padding-top: 14px;">
            <button type="button" class="btn" onclick="document.getElementById('modal-pension-detalle').style.display='none'" style="background: #e2e8f0; color: #334155; padding: 8px 18px; border-radius: 6px; font-weight: 600; border: none; cursor: pointer;">Cerrar</button>
        </div>
    `;

    modal.style.display = 'flex';
}

async function abrirModalEditarIndicador(id) {
    if (window.userAdminPermissions && !window.userAdminPermissions.has('asesoria_pensiones.update')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }

    let ind = pensionesIndicadoresData.find(i => i.id === id);
    if (!ind) {
        try {
            const res = await fetch(`/api/admin/pensiones/indicadores/${id}`);
            if (res.ok) {
                const data = await res.json();
                ind = data.indicador;
            }
        } catch (e) {
            console.error('Error fetching indicator for edit:', e);
        }
    }
    if (!ind) {
        if (window.showModal) window.showModal('No se pudo encontrar el indicador.');
        return;
    }

    document.getElementById('edit-pension-id').value = ind.id;
    document.getElementById('edit-pension-nombre-display').textContent = ind.nombre;
    document.getElementById('edit-pension-codigo-display').textContent = ind.codigo;
    document.getElementById('edit-pension-anio-display').textContent = ind.anio_referencia;

    document.getElementById('edit-pension-valor').value = ind.valor;
    document.getElementById('edit-pension-tipo').value = ind.tipo_valor || 'OFICIAL';
    document.getElementById('edit-pension-vigencia-inicio').value = ind.fecha_vigencia_inicio || '';
    document.getElementById('edit-pension-vigencia-fin').value = ind.fecha_vigencia_fin || '';
    document.getElementById('edit-pension-fuente').value = ind.fuente || '';
    document.getElementById('edit-pension-fuente-url').value = ind.fuente_url || '';
    document.getElementById('edit-pension-fundamento').value = ind.fundamento_legal || '';
    document.getElementById('edit-pension-formula').value = ind.formula_calculo || '';
    document.getElementById('edit-pension-bloqueo').checked = !!ind.bloqueo_actualizacion_automatica;
    document.getElementById('edit-pension-motivo').value = '';

    const modal = document.getElementById('modal-pension-editar');
    if (modal) modal.style.display = 'flex';
}

async function toggleEstadoIndicador(id, nuevoEstado) {
    if (window.userAdminPermissions && !window.userAdminPermissions.has('asesoria_pensiones.update')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }

    const accion = nuevoEstado ? 'activar' : 'desactivar';
    const motivo = prompt(`Motivo para ${accion} este indicador:`, `Cambio administrativo de estado a ${nuevoEstado ? 'Activo' : 'Inactivo'}`);
    if (motivo === null) return;

    try {
        const res = await fetch(`/api/admin/pensiones/indicadores/${id}/estado`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ activo: nuevoEstado, motivo: motivo.trim() || undefined })
        });
        const data = await res.json();
        if (res.ok) {
            if (window.showModal) window.showModal(data.message || `Indicador ${accion}do exitosamente.`);
            await loadPensionesIndicadores();
            await loadPensionesHistorial();
        } else {
            handleAdminError(res, data, `Error al ${accion} el indicador.`);
        }
    } catch (e) {
        console.error('Error toggling estado indicador:', e);
        if (window.showModal) window.showModal('Error de conexión al actualizar estado.');
    }
}

async function toggleBloqueoIndicador(id, nuevoBloqueo) {
    if (window.userAdminPermissions && !window.userAdminPermissions.has('asesoria_pensiones.update')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }

    const accion = nuevoBloqueo ? 'bloquear' : 'desbloquear';
    const motivo = prompt(`Motivo para ${accion} la actualización automática de este indicador:`, `${nuevoBloqueo ? 'Protección contra sobreescritura automática' : 'Habilitación de sincronización automática'}`);
    if (motivo === null) return;

    try {
        const res = await fetch(`/api/admin/pensiones/indicadores/${id}/bloqueo`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ bloqueo: nuevoBloqueo, motivo: motivo.trim() || undefined })
        });
        const data = await res.json();
        if (res.ok) {
            if (window.showModal) window.showModal(data.message || `Bloqueo de auto-sync actualizado exitosamente.`);
            await loadPensionesIndicadores();
            await loadPensionesHistorial();
        } else {
            handleAdminError(res, data, 'Error al actualizar el bloqueo de auto-sync.');
        }
    } catch (e) {
        console.error('Error toggling bloqueo indicador:', e);
        if (window.showModal) window.showModal('Error de conexión al actualizar bloqueo.');
    }
}

async function confirmarEliminarIndicador(ind) {
    if (!ind || !ind.id) return;

    if (window.userAdminPermissions && !window.userAdminPermissions.has('asesoria_pensiones.update')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }

    const esOficial = ind.tipo_valor === 'OFICIAL' || ind.metodo_obtencion === 'AUTOMATICA';
    let confirmed = false;

    if (esOficial) {
        confirmed = await window.showConfirm(
            `¿Estás seguro de que deseas eliminar el indicador OFICIAL "${ind.nombre}" (${ind.anio_referencia})?`,
            {
                title: 'Eliminar Indicador Oficial',
                subtext: `⚠️ ADVERTENCIA CRÍTICA: Este es un indicador OFICIAL activo (${ind.tipo_valor}, obtención ${ind.metodo_obtencion}). Su eliminación dejará al sistema sin este valor para el ejercicio ${ind.anio_referencia}. Si no existe, los cálculos de pensión requerirán captura manual.`,
                confirmText: 'Eliminar',
                cancelText: 'Cancelar',
                confirmClass: 'custom-modal-btn danger'
            }
        );
    } else {
        confirmed = await window.showConfirm(
            `¿Estás seguro de que deseas eliminar el indicador "${ind.nombre}" (${ind.anio_referencia})?`,
            {
                title: 'Eliminar Indicador',
                subtext: 'Esta acción removerá permanentemente el indicador y su historial de auditoría asociado de la base de datos.',
                confirmText: 'Eliminar',
                cancelText: 'Cancelar',
                confirmClass: 'custom-modal-btn danger'
            }
        );
    }

    if (!confirmed) {
        return; // Usuario canceló: no se modifica absolutamente nada
    }

    try {
        const res = await fetch(`/api/admin/pensiones/indicadores/${ind.id}`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' }
        });
        const data = await res.json().catch(() => ({}));

        if (res.ok) {
            if (window.showModal) {
                window.showModal(data.message || `Indicador "${ind.nombre}" eliminado exitosamente.`);
            }
            await loadPensionesIndicadores();
            await loadPensionesHistorial();
        } else {
            handleAdminError(res, data, 'Error al eliminar el indicador.');
        }
    } catch (err) {
        console.error('Error in confirmarEliminarIndicador:', err);
        if (window.showModal) window.showModal('Ocurrió un error al intentar eliminar el indicador.');
    }
}

async function confirmarEliminarHistorial(h) {
    if (!h || !h.id) return;

    if (window.userAdminPermissions && !window.userAdminPermissions.has('asesoria_pensiones.update')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }

    const confirmed = await window.showConfirm(
        `¿Deseas eliminar este registro de cambio histórico para "${h.indicador_nombre || h.codigo}"?`,
        {
            title: 'Eliminar Registro de Historial',
            subtext: `Se eliminará la entrada puntual de auditoría del ${h.fecha_cambio || ''} (${h.tipo_valor || ''}: ${h.valor_anterior || '-'} -> ${h.valor_nuevo || '-'}). El indicador vigente en el catálogo NO será modificado.`,
            confirmText: 'Eliminar',
            cancelText: 'Cancelar',
            confirmClass: 'custom-modal-btn danger'
        }
    );

    if (!confirmed) {
        return; // Usuario canceló: no se modifica absolutamente nada
    }

    try {
        const res = await fetch(`/api/admin/pensiones/indicadores/historial/${h.id}`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' }
        });
        const data = await res.json().catch(() => ({}));

        if (res.ok) {
            if (window.showModal) {
                window.showModal(data.message || 'Registro de historial eliminado exitosamente.');
            }
            await loadPensionesHistorial();
        } else {
            handleAdminError(res, data, 'Error al eliminar el registro de historial.');
        }
    } catch (err) {
        console.error('Error in confirmarEliminarHistorial:', err);
        if (window.showModal) window.showModal('Ocurrió un error al intentar eliminar el registro de historial.');
    }
}

function abrirModalSincronizarIndicadores() {
    if (window.userAdminPermissions && !window.userAdminPermissions.has('asesoria_pensiones.update')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }

    const modal = document.getElementById('modal-pension-sync');
    const dryRunCheck = document.getElementById('sync-pension-dryrun');
    const resultadoDiv = document.getElementById('sync-pension-resultado');
    const btnReal = document.getElementById('btn-ejecutar-sync-real');
    const actionText = document.getElementById('btn-sync-action-text');

    if (dryRunCheck) dryRunCheck.checked = true;
    if (resultadoDiv) {
        resultadoDiv.style.display = 'none';
        resultadoDiv.innerHTML = '';
    }
    if (btnReal) btnReal.style.display = 'none';
    if (actionText) actionText.textContent = 'Ejecutar Simulación (Dry Run)';

    if (modal) modal.style.display = 'flex';
}

async function ejecutarSincronizacionIndicadores(isReal = false) {
    if (window.userAdminPermissions && !window.userAdminPermissions.has('asesoria_pensiones.update')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }

    const fuenteRadio = document.querySelector('input[name="sync-pension-fuente"]:checked');
    const fuente = fuenteRadio ? fuenteRadio.value : 'BANXICO_SIE';
    const dryRun = !isReal;

    const btnSim = document.getElementById('btn-ejecutar-sync-simulacion');
    const btnReal = document.getElementById('btn-ejecutar-sync-real');
    const resultadoDiv = document.getElementById('sync-pension-resultado');

    if (btnSim) btnSim.disabled = true;
    if (btnReal) btnReal.disabled = true;

    if (resultadoDiv) {
        resultadoDiv.style.display = 'block';
        resultadoDiv.style.background = '#f8fafc';
        resultadoDiv.style.border = '1px solid #cbd5e1';
        resultadoDiv.innerHTML = `<div style="display: flex; align-items: center; gap: 10px; color: #475569;">
            <i class="fas fa-spinner fa-spin"></i>
            <span>Consultando ${escapeHTML(fuente)} en modo ${dryRun ? 'SIMULACIÓN (Dry Run)' : 'SINCRONIZACIÓN REAL'}...</span>
        </div>`;
    }

    try {
        const res = await fetch('/api/admin/pensiones/indicadores/sincronizar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fuente, dryRun })
        });
        const data = await res.json();

        if (btnSim) btnSim.disabled = false;
        if (btnReal) btnReal.disabled = false;

        const resObj = data.resultado || data;
        const estado = resObj.estado || data.estado || data.error || 'ERROR_DESCONOCIDO';
        const isSuccess = data.success && (estado === 'EXITO_ACTUALIZADO' || estado === 'EXITO_SIN_CAMBIOS' || estado === 'EXITO_DRY_RUN');

        let bg = '#eff6ff';
        let borderColor = '#93c5fd';
        let textColor = '#1e3a8a';

        if (estado === 'EXITO_ACTUALIZADO' || estado === 'EXITO_DRY_RUN') {
            bg = '#f0fdf4';
            borderColor = '#86efac';
            textColor = '#14532d';
        } else if (estado.startsWith('ERROR_') || estado.startsWith('RECHAZADO_')) {
            bg = '#fef2f2';
            borderColor = '#fca5a5';
            textColor = '#7f1d1d';
        }

        if (resultadoDiv) {
            resultadoDiv.style.background = bg;
            resultadoDiv.style.border = `1px solid ${borderColor}`;
            resultadoDiv.style.color = textColor;

            let cambiosHtml = '';
            if (Array.isArray(resObj.cambiosPropuestos) && resObj.cambiosPropuestos.length > 0) {
                cambiosHtml = '<div style="margin-top: 8px; border-top: 1px dashed #cbd5e1; padding-top: 6px;"><strong>Cambios calculados:</strong><ul style="margin: 4px 0 0 16px; padding: 0;">' +
                    resObj.cambiosPropuestos.map(c => `<li><strong>${escapeHTML(c.codigo)} (${c.ejercicioFiscal}):</strong> Actual $${c.valorAnterior || '-'} ➔ Candidato $${c.valorCandidato}</li>`).join('') +
                    '</ul></div>';
            }

            resultadoDiv.innerHTML = `
                <div style="font-weight: 700; margin-bottom: 8px; display: flex; align-items: center; gap: 8px;">
                    <i class="${isSuccess ? 'fas fa-circle-check' : 'fas fa-circle-exclamation'}"></i>
                    <span>Resultado: ${escapeHTML(estado)} ${dryRun ? '(SIMULACIÓN)' : '(APLICADO EN BD)'}</span>
                </div>
                <div style="font-size: 0.85rem; line-height: 1.5;">
                    <div><strong>Mensaje:</strong> ${escapeHTML(data.mensaje || resObj.mensaje || 'Proceso finalizado.')}</div>
                    ${resObj.indicador ? `<div><strong>Indicador:</strong> ${escapeHTML(resObj.indicador)} (Año: ${escapeHTML(resObj.anio)})</div>` : ''}
                    ${resObj.valorCandidato ? `<div><strong>Valor obtenido:</strong> ${formatPensionValor(resObj.valorCandidato, 'PESOS_DIARIOS')}</div>` : ''}
                    ${resObj.valorAnterior ? `<div><strong>Valor anterior:</strong> ${formatPensionValor(resObj.valorAnterior, 'PESOS_DIARIOS')}</div>` : ''}
                    ${resObj.duracionMs ? `<div><strong>Tiempo de respuesta de fuente:</strong> ${resObj.duracionMs} ms</div>` : ''}
                    ${resObj.fechaObservacionFuente ? `<div><strong>Fecha observación de fuente:</strong> ${escapeHTML(resObj.fechaObservacionFuente)}</div>` : ''}
                    ${cambiosHtml}
                </div>
            `;
        }

        if (dryRun && isSuccess && btnReal) {
            btnReal.style.display = 'inline-flex';
        }

        if (!dryRun && isSuccess) {
            await loadPensionesIndicadores();
            await loadPensionesHistorial();
            await loadPensionesSyncs();
            if (window.showModal) window.showModal('Sincronización real aplicada exitosamente.');
        }
    } catch (err) {
        console.error('Error during synchronization:', err);
        if (btnSim) btnSim.disabled = false;
        if (btnReal) btnReal.disabled = false;
        if (resultadoDiv) {
            resultadoDiv.style.background = '#fef2f2';
            resultadoDiv.style.border = '1px solid #fca5a5';
            resultadoDiv.style.color = '#7f1d1d';
            resultadoDiv.innerHTML = `<i class="fas fa-circle-xmark"></i> Error de conexión al sincronizar indicadores.`;
        }
    }
}

async function loadPensionesHistorial() {
    const tbody = document.getElementById('admin-pensiones-historial-tbody');
    if (!tbody) return;

    tbody.innerHTML = '<tr><td colspan="11" style="text-align: center; color: #64748b; padding: 20px;"><i class="fas fa-spinner fa-spin"></i> Cargando historial de cambios...</td></tr>';

    try {
        const res = await fetch('/api/admin/pensiones/historial?limit=100');
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            handleAdminError(res, data, 'Error al cargar historial.');
            return;
        }
        const data = await res.json();
        pensionesHistorialData = (data && data.historial) ? data.historial : [];

        tbody.innerHTML = '';
        if (pensionesHistorialData.length === 0) {
            tbody.innerHTML = '<tr><td colspan="11" style="text-align: center; color: #64748b; padding: 24px;">No hay registros de cambios en el historial.</td></tr>';
            return;
        }

        const canUpdate = window.userAdminPermissions && window.userAdminPermissions.has('asesoria_pensiones.update');

        pensionesHistorialData.forEach(h => {
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td style="font-size: 0.85rem; color: #475569;">${escapeHTML(h.fecha_cambio || h.created_at)}</td>
                <td>
                    <strong>${escapeHTML(h.indicador_nombre || h.codigo)}</strong>
                    <div style="font-size: 0.75rem; color: #64748b; font-family: monospace;">${escapeHTML(h.codigo)} (${escapeHTML(h.anio_referencia)})</div>
                </td>
                <td style="text-align: right; font-size: 0.88rem; color: #64748b;">${formatPensionValor(h.valor_anterior, 'PESOS_DIARIOS')}</td>
                <td style="text-align: right; font-size: 0.88rem; font-weight: 700; color: #0f172a;">${formatPensionValor(h.valor_nuevo, 'PESOS_DIARIOS')}</td>
                <td style="text-align: center;">${renderPensionTipoBadge(h.tipo_valor)}</td>
                <td style="font-size: 0.85rem; max-width: 250px;">${escapeHTML(h.motivo || '-')}</td>
                <td style="font-size: 0.85rem;">${escapeHTML(h.fuente || '-')}</td>
                <td style="font-size: 0.8rem;">
                    ${h.fuente_url ? `<a href="${escapeHTML(h.fuente_url)}" target="_blank" rel="noopener noreferrer" style="color: #2563eb; text-decoration: underline;" title="${escapeHTML(h.fuente_url)}">Enlace <i class="fas fa-external-link-alt" style="font-size: 0.7rem;"></i></a>` : '-'}
                </td>
                <td style="font-size: 0.85rem; color: #334155;">
                    <i class="fas fa-user-circle" style="color: #94a3b8;"></i> ${escapeHTML(h.usuario_nombre || (h.usuario_id ? `ID #${h.usuario_id}` : 'Sistema Automático'))}
                </td>
                <td style="text-align: center;">${renderPensionMetodoBadge(h.metodo_actualizacion)}</td>
            `;

            // Columna de Acciones para Historial
            const tdAcciones = document.createElement('td');
            tdAcciones.className = 'admin-actions-cell';
            tdAcciones.style.textAlign = 'center';

            if (canUpdate) {
                const group = createAdminActionsGroup();
                const btnDeleteHist = createAdminActionButton({
                    type: 'delete',
                    icon: 'fas fa-trash-can',
                    title: `Eliminar registro histórico #${h.id}`,
                    srText: 'Eliminar',
                    onClick: () => confirmarEliminarHistorial(h)
                });
                group.appendChild(btnDeleteHist);
                tdAcciones.appendChild(group);
            } else {
                tdAcciones.innerHTML = '<span style="color: #94a3b8; font-size: 0.8rem;">-</span>';
            }
            tr.appendChild(tdAcciones);

            tbody.appendChild(tr);
        });
    } catch (err) {
        console.error('Error in loadPensionesHistorial:', err);
        tbody.innerHTML = '<tr><td colspan="11" style="text-align: center; color: #dc2626; padding: 20px;">Error al cargar historial.</td></tr>';
    }
}

async function loadPensionesSyncs() {
    const tbody = document.getElementById('admin-pensiones-syncs-tbody');
    if (!tbody) return;

    tbody.innerHTML = '<tr><td colspan="11" style="text-align: center; color: #64748b; padding: 20px;"><i class="fas fa-spinner fa-spin"></i> Cargando registro de sincronizaciones...</td></tr>';

    try {
        const res = await fetch('/api/admin/pensiones/sincronizaciones?limit=100');
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            handleAdminError(res, data, 'Error al consultar sincronizaciones.');
            return;
        }
        const data = await res.json();
        pensionesSyncsData = (data && data.sincronizaciones) ? data.sincronizaciones : [];

        tbody.innerHTML = '';
        if (pensionesSyncsData.length === 0) {
            tbody.innerHTML = '<tr><td colspan="11" style="text-align: center; color: #64748b; padding: 24px;">No hay registros de sincronizaciones.</td></tr>';
            return;
        }

        pensionesSyncsData.forEach(s => {
            const tr = document.createElement('tr');
            
            let estadoBadgeClass = 'admin-pensiones-badge';
            let estadoIcon = 'fa-info-circle';
            const est = s.estado || '';
            if (est === 'EXITO_ACTUALIZADO') {
                estadoBadgeClass += ' admin-pensiones-badge--sync-success';
                estadoIcon = 'fa-check-circle';
            } else if (est === 'EXITO_SIN_CAMBIOS') {
                estadoBadgeClass += ' admin-pensiones-badge--sync-unchanged';
                estadoIcon = 'fa-equals';
            } else if (est.startsWith('ERROR_')) {
                estadoBadgeClass += ' admin-pensiones-badge--sync-error';
                estadoIcon = 'fa-triangle-exclamation';
            } else if (est.startsWith('RECHAZADO_')) {
                estadoBadgeClass += ' admin-pensiones-badge--sync-rejected';
                estadoIcon = 'fa-shield-halved';
            }

            const isDryRun = Boolean(s.es_dry_run === 1 || s.es_dry_run === true || s.dry_run);
            const dryRunBadge = isDryRun ? 
                '<span class="admin-pensiones-badge admin-pensiones-badge--estimado"><i class="fas fa-flask"></i> SÍ</span>' : 
                '<span class="admin-pensiones-badge admin-pensiones-badge--oficial"><i class="fas fa-database"></i> NO</span>';

            tr.innerHTML = `
                <td style="font-size: 0.85rem; color: #475569;">${escapeHTML(s.created_at || s.fecha_ejecucion)}</td>
                <td><strong style="color: #1e293b;">${escapeHTML(s.fuente)}</strong></td>
                <td style="font-family: monospace; font-size: 0.85rem;">${escapeHTML(s.indicador_codigo || s.codigo_indicador || '-')}</td>
                <td style="text-align: center; font-weight: 600;">${escapeHTML(s.ejercicio_fiscal || '-')}</td>
                <td style="text-align: center;">
                    <span class="${estadoBadgeClass}">
                        <i class="fas ${estadoIcon}"></i> ${escapeHTML(est)}
                    </span>
                </td>
                <td style="text-align: right; font-size: 0.85rem;">${formatPensionValor(s.valor_anterior, 'PESOS_DIARIOS')}</td>
                <td style="text-align: right; font-size: 0.85rem; font-weight: 700;">${formatPensionValor(s.valor_candidato, 'PESOS_DIARIOS')}</td>
                <td style="text-align: center;">${dryRunBadge}</td>
                <td style="text-align: right; font-size: 0.85rem; color: #64748b;">${s.duracion_ms ? `${s.duracion_ms} ms` : '-'}</td>
                <td style="font-size: 0.85rem;">${escapeHTML(s.ejecutado_por || s.usuario_nombre || (s.usuario_id ? `ID #${s.usuario_id}` : (s.tipo_ejecucion === 'CRON' ? 'CRON Automático' : 'Sistema')))}</td>
                <td style="font-size: 0.82rem; color: #475569; max-width: 300px; word-break: break-word;">${escapeHTML(s.detalles || s.mensaje || '-')}</td>
            `;
            tbody.appendChild(tr);
        });
    } catch (err) {
        console.error('Error in loadPensionesSyncs:', err);
        tbody.innerHTML = '<tr><td colspan="11" style="text-align: center; color: #dc2626; padding: 20px;">Error al consultar sincronizaciones.</td></tr>';
    }
}

function initPensionesAdmin() {
    // 1. Filtros
    const filtros = [
        'admin-pensiones-filtro-regimen',
        'admin-pensiones-filtro-anio',
        'admin-pensiones-filtro-tipo',
        'admin-pensiones-filtro-metodo',
        'admin-pensiones-filtro-estado'
    ];
    filtros.forEach(id => {
        const el = document.getElementById(id);
        if (el && !el.dataset.configured) {
            el.dataset.configured = 'true';
            el.addEventListener('change', () => renderPensionesIndicadoresTabla());
        }
    });

    const btnResetFiltros = document.getElementById('admin-pensiones-btn-reset-filtros');
    if (btnResetFiltros && !btnResetFiltros.dataset.configured) {
        btnResetFiltros.dataset.configured = 'true';
        btnResetFiltros.addEventListener('click', () => {
            filtros.forEach(id => {
                const el = document.getElementById(id);
                if (el) el.value = 'todos';
            });
            renderPensionesIndicadoresTabla();
        });
    }

    // 2. Botón Sincronizar Indicadores
    const btnSync = document.getElementById('admin-pensiones-btn-sync');
    if (btnSync && !btnSync.dataset.configured) {
        btnSync.dataset.configured = 'true';
        btnSync.addEventListener('click', () => abrirModalSincronizarIndicadores());
    }

    // 3. Botones de Actualizar Historial y Sincronizaciones
    const btnRefHist = document.getElementById('admin-pensiones-btn-refresh-historial');
    if (btnRefHist && !btnRefHist.dataset.configured) {
        btnRefHist.dataset.configured = 'true';
        btnRefHist.addEventListener('click', () => loadPensionesHistorial());
    }

    const btnRefSyncs = document.getElementById('admin-pensiones-btn-refresh-syncs');
    if (btnRefSyncs && !btnRefSyncs.dataset.configured) {
        btnRefSyncs.dataset.configured = 'true';
        btnRefSyncs.addEventListener('click', () => loadPensionesSyncs());
    }

    // 4. Modales - Cierre
    const closeButtons = [
        { btnId: 'btn-cerrar-modal-pension-detalle', modalId: 'modal-pension-detalle' },
        { btnId: 'btn-cerrar-modal-pension-editar', modalId: 'modal-pension-editar' },
        { btnId: 'btn-cancelar-edit-pension', modalId: 'modal-pension-editar' },
        { btnId: 'btn-cerrar-modal-pension-sync', modalId: 'modal-pension-sync' },
        { btnId: 'btn-cancelar-sync-pension', modalId: 'modal-pension-sync' }
    ];
    closeButtons.forEach(({ btnId, modalId }) => {
        const btn = document.getElementById(btnId);
        const modal = document.getElementById(modalId);
        if (btn && modal && !btn.dataset.configured) {
            btn.dataset.configured = 'true';
            btn.addEventListener('click', () => { modal.style.display = 'none'; });
        }
    });

    // Cierre al hacer clic fuera del contenido del modal
    ['modal-pension-detalle', 'modal-pension-editar', 'modal-pension-sync'].forEach(modalId => {
        const modal = document.getElementById(modalId);
        if (modal && !modal.dataset.configuredOverlay) {
            modal.dataset.configuredOverlay = 'true';
            modal.addEventListener('click', (e) => {
                if (e.target === modal) modal.style.display = 'none';
            });
        }
    });

    // 5. Formulario de Edición
    const formEdit = document.getElementById('form-pension-editar');
    if (formEdit && !formEdit.dataset.configured) {
        formEdit.dataset.configured = 'true';
        formEdit.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (window.userAdminPermissions && !window.userAdminPermissions.has('asesoria_pensiones.update')) {
                if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
                return;
            }

            const id = document.getElementById('edit-pension-id').value;
            const valor = parseFloat(document.getElementById('edit-pension-valor').value);
            const tipo_valor = document.getElementById('edit-pension-tipo').value;
            const fecha_vigencia_inicio = document.getElementById('edit-pension-vigencia-inicio').value;
            const fecha_vigencia_fin = document.getElementById('edit-pension-vigencia-fin').value || null;
            const fuente = document.getElementById('edit-pension-fuente').value.trim();
            const fuente_url = document.getElementById('edit-pension-fuente-url').value.trim() || null;
            const fundamento_legal = document.getElementById('edit-pension-fundamento').value.trim();
            const formula_calculo = document.getElementById('edit-pension-formula').value.trim() || null;
            const bloqueo_actualizacion_automatica = document.getElementById('edit-pension-bloqueo').checked ? 1 : 0;
            const motivo = document.getElementById('edit-pension-motivo').value.trim();

            if (isNaN(valor) || valor <= 0) {
                if (window.showModal) window.showModal('El valor numérico debe ser mayor a 0.');
                return;
            }
            if (!fecha_vigencia_inicio) {
                if (window.showModal) window.showModal('La fecha de inicio de vigencia es obligatoria.');
                return;
            }
            if (!fuente) {
                if (window.showModal) window.showModal('La fuente oficial es obligatoria.');
                return;
            }
            if (!fundamento_legal) {
                if (window.showModal) window.showModal('El fundamento legal es obligatorio.');
                return;
            }
            if (!motivo) {
                if (window.showModal) window.showModal('El motivo del cambio es obligatorio para auditoría.');
                return;
            }

            try {
                const res = await fetch(`/api/admin/pensiones/indicadores/${id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        valor,
                        tipo_valor,
                        fecha_vigencia_inicio,
                        fecha_vigencia_fin,
                        fuente,
                        fuente_url,
                        fundamento_legal,
                        formula_calculo,
                        bloqueo_actualizacion_automatica,
                        motivo
                    })
                });
                const data = await res.json();
                if (res.ok) {
                    document.getElementById('modal-pension-editar').style.display = 'none';
                    if (window.showModal) window.showModal(data.message || 'Indicador actualizado correctamente.');
                    await loadPensionesIndicadores();
                    await loadPensionesHistorial();
                } else {
                    handleAdminError(res, data, 'Error al actualizar el indicador.');
                }
            } catch (err) {
                console.error('Error saving pension indicator:', err);
                if (window.showModal) window.showModal('Error de red al guardar indicador.');
            }
        });
    }

    // 6. Botones de Sincronización
    const dryRunCheck = document.getElementById('sync-pension-dryrun');
    const actionText = document.getElementById('btn-sync-action-text');
    if (dryRunCheck && actionText && !dryRunCheck.dataset.configured) {
        dryRunCheck.dataset.configured = 'true';
        dryRunCheck.addEventListener('change', () => {
            actionText.textContent = dryRunCheck.checked ? 'Ejecutar Simulación (Dry Run)' : 'Ejecutar Sincronización';
        });
    }

    const btnSim = document.getElementById('btn-ejecutar-sync-simulacion');
    if (btnSim && !btnSim.dataset.configured) {
        btnSim.dataset.configured = 'true';
        btnSim.addEventListener('click', () => {
            const isDryRun = document.getElementById('sync-pension-dryrun')?.checked ?? true;
            ejecutarSincronizacionIndicadores(!isDryRun);
        });
    }

    const btnReal = document.getElementById('btn-ejecutar-sync-real');
    if (btnReal && !btnReal.dataset.configured) {
        btnReal.dataset.configured = 'true';
        btnReal.addEventListener('click', async () => {
            const confirmed = await window.showConfirm(
                '¿Está seguro de aplicar la sincronización real de los indicadores en la base de datos?',
                {
                    title: 'Confirmar sincronización',
                    subtext: 'Esta acción actualizará los valores oficiales de Idealandia y quedará registrada en el historial de auditoría.',
                    confirmText: 'Confirmar sincronización',
                    cancelText: 'Cancelar',
                    confirmClass: 'custom-modal-btn primary'
                }
            );
            if (confirmed) {
                ejecutarSincronizacionIndicadores(true);
            }
        });
    }
}

window.loadPensionesIndicadores = loadPensionesIndicadores;
window.loadPensionesHistorial = loadPensionesHistorial;
window.loadPensionesSyncs = loadPensionesSyncs;
window.abrirModalDetalleIndicador = abrirModalDetalleIndicador;
window.abrirModalEditarIndicador = abrirModalEditarIndicador;
window.toggleEstadoIndicador = toggleEstadoIndicador;
window.toggleBloqueoIndicador = toggleBloqueoIndicador;
window.confirmarEliminarIndicador = confirmarEliminarIndicador;
window.confirmarEliminarHistorial = confirmarEliminarHistorial;
window.abrirModalSincronizarIndicadores = abrirModalSincronizarIndicadores;
window.ejecutarSincronizacionIndicadores = ejecutarSincronizacionIndicadores;
window.initPensionesAdmin = initPensionesAdmin;

// =============================================================================
// MÓDULO: NOTIFICACIONES MULTICANAL (Fase 2 - Consola Administrativa)
// =============================================================================
let notifEventosCache = [];
let notifDestinatariosCache = [];
let notifPlantillasCache = [];

function canNotif(perm) {
    return !window.userAdminPermissions || window.userAdminPermissions.has(perm);
}

function formatNotifCanalBadge(canal) {
    if (canal === 'whatsapp') return '<span style="background:#dcfce7;color:#166534;padding:3px 9px;border-radius:12px;font-weight:700;font-size:0.8em;">WhatsApp</span>';
    if (canal === 'sms') return '<span style="background:#e0f2fe;color:#075985;padding:3px 9px;border-radius:12px;font-weight:700;font-size:0.8em;">SMS</span>';
    return '<span style="background:#ede9fe;color:#5b21b6;padding:3px 9px;border-radius:12px;font-weight:700;font-size:0.8em;">Correo</span>';
}

function formatNotifEstadoBadge(estado) {
    if (estado === 'ENVIADO') return '<span style="background:#dcfce7;color:#166534;padding:3px 9px;border-radius:12px;font-weight:700;font-size:0.8em;">ENVIADO</span>';
    if (estado === 'OMITIDO') return '<span style="background:#fef3c7;color:#92400e;padding:3px 9px;border-radius:12px;font-weight:700;font-size:0.8em;">OMITIDO</span>';
    if (estado === 'ERROR') return '<span style="background:#fee2e2;color:#991b1b;padding:3px 9px;border-radius:12px;font-weight:700;font-size:0.8em;">ERROR</span>';
    return `<span style="background:#f1f5f9;color:#475569;padding:3px 9px;border-radius:12px;font-weight:700;font-size:0.8em;">${escapeHTML(estado || '')}</span>`;
}

function formatNotifFecha(val) {
    if (!val) return '-';
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? escapeHTML(String(val)) : d.toLocaleString('es-MX');
}

async function loadNotificacionesProveedoresStatus() {
    const container = document.getElementById('admin-notif-proveedores-status');
    if (!container) return;
    if (!canNotif('notificaciones.read')) {
        container.innerHTML = '';
        return;
    }
    try {
        const res = await fetch('/api/admin/notificaciones/estado-proveedores', { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok || !data.proveedores) return;
        const p = data.proveedores;
        const renderChip = (label, icon, st) => {
            const ok = st && st.configured;
            const bg = ok ? '#f0fdf4' : '#f8fafc';
            const border = ok ? '#86efac' : '#cbd5e1';
            const color = ok ? '#166534' : '#475569';
            const txt = ok ? 'Configurado en servidor' : (st && st.enabled ? 'Habilitado sin credenciales completas' : 'Deshabilitado en servidor');
            return `<div style="background:${bg};border:1px solid ${border};color:${color};padding:6px 12px;border-radius:8px;font-size:0.83rem;font-weight:600;display:inline-flex;align-items:center;gap:6px;">
                <i class="${icon}"></i><span>${escapeHTML(label)}:</span><span>${escapeHTML(txt)}</span>
            </div>`;
        };
        container.innerHTML = [
            renderChip('Correo (SMTP)', 'fas fa-envelope', p.email),
            renderChip('WhatsApp (Meta Cloud)', 'fab fa-whatsapp', p.whatsapp),
            renderChip('SMS (Adaptador)', 'fas fa-comment-sms', p.sms)
        ].join('');
    } catch (err) {
        console.error('Error cargando estado de proveedores:', err);
    }
}

async function loadNotificacionesEventos() {
    const tbody = document.getElementById('admin-notif-eventos-tbody');
    if (!tbody) return;
    if (!canNotif('notificaciones.read')) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#64748b;">No tienes permiso para consultar eventos de notificaciones.</td></tr>';
        return;
    }
    try {
        const res = await fetch('/api/admin/notificaciones/eventos', { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok) {
            handleAdminError(res, data, 'Error al cargar eventos.');
            return;
        }
        notifEventosCache = Array.isArray(data.eventos) ? data.eventos : [];
        populateNotifEventoSelectors();

        if (notifEventosCache.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#64748b;">Sin eventos registrados.</td></tr>';
            return;
        }

        const allowUpdate = canNotif('notificaciones.update');
        tbody.innerHTML = '';
        notifEventosCache.forEach(ev => {
            const tr = document.createElement('tr');
            const mkChannelBtn = (canal) => {
                const active = ev.canales && Number(ev.canales[canal]) === 1;
                const dot = active ? '🟢 Activo' : '🔴 Inactivo';
                const bg = active ? '#dcfce7' : '#fee2e2';
                const fg = active ? '#166534' : '#991b1b';
                const disabledAttr = allowUpdate ? '' : 'disabled';
                return `<button type="button" class="btn-toggle-notif-canal" data-ev-id="${ev.id}" data-canal="${canal}" data-next="${active ? 0 : 1}" ${disabledAttr} style="background:${bg};color:${fg};border:1px solid ${active ? '#86efac' : '#fca5a5'};border-radius:14px;padding:4px 10px;font-weight:700;font-size:0.82rem;cursor:${allowUpdate ? 'pointer' : 'not-allowed'};">${dot}</button>`;
            };

            const evActive = Number(ev.activo) === 1;
            const destSummary = `WA: ${ev.destinatarios_activos?.whatsapp || 0} | SMS: ${ev.destinatarios_activos?.sms || 0} | Mail: ${ev.destinatarios_activos?.email || 0}`;

            tr.innerHTML = `
                <td>
                    <div style="font-weight:700;color:#1e293b;">${escapeHTML(ev.nombre)}</div>
                    <div style="font-size:0.78rem;color:#64748b;"><code>${escapeHTML(ev.codigo)}</code></div>
                </td>
                <td style="text-align:center;">
                    <button type="button" class="btn-toggle-notif-evento" data-ev-id="${ev.id}" data-next="${evActive ? 0 : 1}" ${allowUpdate ? '' : 'disabled'} style="background:${evActive ? '#dbeafe' : '#f1f5f9'};color:${evActive ? '#1e40af' : '#64748b'};border:1px solid #cbd5e1;border-radius:14px;padding:4px 10px;font-weight:700;font-size:0.82rem;cursor:${allowUpdate ? 'pointer' : 'not-allowed'};">
                        ${evActive ? 'Activo' : 'Pausado'}
                    </button>
                </td>
                <td style="text-align:center;">${mkChannelBtn('whatsapp')}</td>
                <td style="text-align:center;">${mkChannelBtn('sms')}</td>
                <td style="text-align:center;">${mkChannelBtn('email')}</td>
                <td style="text-align:center;font-size:0.82rem;color:#475569;font-weight:600;">${escapeHTML(destSummary)}</td>
            `;
            tbody.appendChild(tr);
        });

        tbody.querySelectorAll('.btn-toggle-notif-evento').forEach(btn => {
            btn.addEventListener('click', async () => {
                await toggleNotifEventoEstado(btn.dataset.evId, btn.dataset.next === '1');
            });
        });
        tbody.querySelectorAll('.btn-toggle-notif-canal').forEach(btn => {
            btn.addEventListener('click', async () => {
                await toggleNotifEventoCanal(btn.dataset.evId, btn.dataset.canal, btn.dataset.next === '1');
            });
        });
    } catch (err) {
        console.error('Error cargando eventos de notificaciones:', err);
    }
}

async function toggleNotifEventoEstado(eventoId, activo) {
    try {
        const res = await fetch(`/api/admin/notificaciones/eventos/${eventoId}/estado`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ activo })
        });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al actualizar estado del evento.');
        await loadNotificacionesEventos();
    } catch (err) {
        if (window.showModal) window.showModal('Error de red al cambiar estado del evento.');
    }
}

async function toggleNotifEventoCanal(eventoId, canal, activo) {
    try {
        const res = await fetch(`/api/admin/notificaciones/eventos/${eventoId}/canales/${canal}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ activo })
        });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al actualizar canal del evento.');
        await loadNotificacionesEventos();
    } catch (err) {
        if (window.showModal) window.showModal('Error de red al actualizar canal del evento.');
    }
}

function populateNotifEventoSelectors() {
    const selTpl = document.getElementById('admin-notif-filtro-evento-tpl');
    if (selTpl) {
        const prev = selTpl.value;
        selTpl.innerHTML = '<option value="">Todos los eventos</option>';
        notifEventosCache.forEach(ev => {
            const opt = document.createElement('option');
            opt.value = String(ev.id);
            opt.textContent = ev.nombre;
            selTpl.appendChild(opt);
        });
        if (prev) selTpl.value = prev;
    }

    const selPruebaEv = document.getElementById('admin-notif-prueba-evento');
    if (selPruebaEv) {
        const prev = selPruebaEv.value;
        selPruebaEv.innerHTML = '<option value="">Mensaje genérico de prueba</option>';
        notifEventosCache.forEach(ev => {
            const opt = document.createElement('option');
            opt.value = ev.codigo;
            opt.textContent = ev.nombre;
            selPruebaEv.appendChild(opt);
        });
        if (prev) selPruebaEv.value = prev;
    }
}

function populateNotifPruebaDestinatarios() {
    const selCanal = document.getElementById('admin-notif-prueba-canal');
    const selDest = document.getElementById('admin-notif-prueba-destinatario');
    if (!selCanal || !selDest) return;
    const canal = selCanal.value;
    const prev = selDest.value;
    selDest.innerHTML = '<option value="">— Ingresar destino manual —</option>';
    notifDestinatariosCache
        .filter(d => d.canal === canal)
        .forEach(d => {
            const opt = document.createElement('option');
            opt.value = String(d.id);
            opt.textContent = `${d.nombre_etiqueta} (${d.destino})${d.activo ? '' : ' [Inactivo]'}`;
            selDest.appendChild(opt);
        });
    if (prev) selDest.value = prev;
}

async function loadNotificacionesDestinatarios() {
    const tbody = document.getElementById('admin-notif-destinatarios-tbody');
    if (!tbody) return;
    if (!canNotif('notificaciones.read')) {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#64748b;">No tienes permiso para consultar destinatarios.</td></tr>';
        return;
    }
    const canalFiltro = document.getElementById('admin-notif-filtro-canal-dest')?.value || '';
    const qs = canalFiltro ? `?canal=${encodeURIComponent(canalFiltro)}` : '';
    try {
        const res = await fetch(`/api/admin/notificaciones/destinatarios${qs}`, { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al cargar destinatarios.');

        notifDestinatariosCache = Array.isArray(data.destinatarios) ? data.destinatarios : [];
        populateNotifPruebaDestinatarios();

        if (notifDestinatariosCache.length === 0) {
            tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#64748b;">No hay destinatarios configurados para este filtro.</td></tr>';
            return;
        }

        const allowUpdate = canNotif('notificaciones.update');
        tbody.innerHTML = '';
        notifDestinatariosCache.forEach(dest => {
            const tr = document.createElement('tr');
            const alcanceText = dest.recibe_todos_eventos
                ? '<span style="background:#dbeafe;color:#1e40af;padding:3px 8px;border-radius:10px;font-size:0.78rem;font-weight:700;">Todos los eventos</span>'
                : (dest.eventos && dest.eventos.length > 0
                    ? dest.eventos.map(e => `<span style="background:#f1f5f9;color:#334155;padding:2px 7px;border-radius:8px;font-size:0.76rem;display:inline-block;margin:2px;">${escapeHTML(e.evento_nombre)}</span>`).join('')
                    : '<span style="color:#94a3b8;font-size:0.8rem;">Sin eventos asignados</span>');

            const isAct = Number(dest.activo) === 1;
            const actionCell = document.createElement('td');
            actionCell.style.textAlign = 'center';
            actionCell.appendChild(createAdminActionButton({
                type: 'edit',
                icon: 'fas fa-pen',
                title: 'Editar destinatario y eventos',
                disabled: !allowUpdate,
                onClick: () => abrirModalNotifDestinatario(dest)
            }));
            actionCell.appendChild(createAdminActionButton({
                type: isAct ? 'toggle-active' : 'toggle-inactive',
                icon: isAct ? 'fas fa-toggle-on' : 'fas fa-toggle-off',
                title: isAct ? 'Desactivar destinatario' : 'Activar destinatario',
                disabled: !allowUpdate,
                onClick: () => toggleNotifDestinatarioEstado(dest.id, !isAct)
            }));
            actionCell.appendChild(createAdminActionButton({
                type: 'delete',
                icon: 'fas fa-trash',
                title: 'Eliminar destinatario',
                disabled: !allowUpdate,
                onClick: () => confirmarEliminarNotifDestinatario(dest)
            }));

            tr.innerHTML = `
                <td style="font-weight:700;color:#1e293b;">${escapeHTML(dest.nombre_etiqueta)}</td>
                <td>${formatNotifCanalBadge(dest.canal)}</td>
                <td><code>${escapeHTML(dest.destino)}</code></td>
                <td>${alcanceText}</td>
                <td style="text-align:center;">${isAct ? '<span style="color:#166534;font-weight:700;">Activo</span>' : '<span style="color:#991b1b;font-weight:700;">Inactivo</span>'}</td>
                <td style="font-size:0.84rem;color:#64748b;">${escapeHTML(dest.notas || '-')}</td>
            `;
            tr.appendChild(actionCell);
            tbody.appendChild(tr);
        });
    } catch (err) {
        console.error('Error cargando destinatarios:', err);
    }
}

async function abrirModalNotifDestinatario(dest = null) {
    if (notifEventosCache.length === 0) {
        await loadNotificacionesEventos();
    }
    const modal = document.getElementById('modal-notif-destinatario');
    const titulo = document.getElementById('modal-notif-dest-titulo');
    const idInp = document.getElementById('notif-dest-id');
    const nomInp = document.getElementById('notif-dest-nombre');
    const canalSel = document.getElementById('notif-dest-canal');
    const destInp = document.getElementById('notif-dest-destino');
    const notasInp = document.getElementById('notif-dest-notas');
    const actChk = document.getElementById('notif-dest-activo');
    const todosChk = document.getElementById('notif-dest-todos-eventos');
    const evList = document.getElementById('notif-dest-eventos-list');
    const evWrapper = document.getElementById('notif-dest-eventos-wrapper');
    if (!modal || !evList) return;

    const isEdit = Boolean(dest && dest.id);
    titulo.textContent = isEdit ? 'Editar Destinatario' : 'Agregar Destinatario';
    idInp.value = isEdit ? String(dest.id) : '';
    nomInp.value = isEdit ? dest.nombre_etiqueta : '';
    canalSel.value = isEdit ? dest.canal : 'whatsapp';
    destInp.value = isEdit ? dest.destino : '';
    notasInp.value = isEdit ? (dest.notas || '') : '';
    actChk.checked = isEdit ? Number(dest.activo) === 1 : true;
    todosChk.checked = isEdit ? Number(dest.recibe_todos_eventos) === 1 : false;

    const selectedSet = new Set(isEdit && Array.isArray(dest.evento_ids) ? dest.evento_ids.map(Number) : []);
    evList.innerHTML = '';
    notifEventosCache.forEach(ev => {
        const lbl = document.createElement('label');
        lbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:0.84rem;color:#334155;cursor:pointer;';
        lbl.innerHTML = `<input type="checkbox" class="notif-dest-evento-chk" value="${ev.id}" ${selectedSet.has(Number(ev.id)) ? 'checked' : ''}> <span>${escapeHTML(ev.nombre)}</span>`;
        evList.appendChild(lbl);
    });

    if (evWrapper) evWrapper.style.display = todosChk.checked ? 'none' : 'block';
    modal.style.display = 'flex';
}

async function toggleNotifDestinatarioEstado(id, activo) {
    try {
        const res = await fetch(`/api/admin/notificaciones/destinatarios/${id}/estado`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ activo })
        });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al cambiar estado.');
        await loadNotificacionesDestinatarios();
        await loadNotificacionesEventos();
    } catch (err) {
        if (window.showModal) window.showModal('Error de red al cambiar estado.');
    }
}

async function confirmarEliminarNotifDestinatario(dest) {
    const confirmed = await window.showConfirm(
        `¿Eliminar el destinatario "${dest.nombre_etiqueta}" (${dest.destino})?`,
        {
            title: 'Eliminar destinatario',
            subtext: 'El historial de envíos anteriores se conservará íntegro para auditoría.',
            confirmText: 'Eliminar',
            cancelText: 'Cancelar',
            confirmClass: 'custom-modal-btn danger'
        }
    );
    if (!confirmed) return;
    try {
        const res = await fetch(`/api/admin/notificaciones/destinatarios/${dest.id}`, { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al eliminar destinatario.');
        await loadNotificacionesDestinatarios();
        await loadNotificacionesEventos();
    } catch (err) {
        if (window.showModal) window.showModal('Error de red al eliminar destinatario.');
    }
}

function initNotifTableBulkDelete({
    tableSelector,
    toolbarId,
    rows,
    getId,
    isDeletable,
    getProtectedReason,
    getLabel,
    dependencyNote,
    endpointSingle,
    endpointBulk,
    canDelete,
    onDeleted,
    appendActionCell = false
}) {
    const tbody = document.querySelector(tableSelector);
    if (!tbody) return;
    const table = tbody.closest('table');
    if (!table) return;

    const theadRow = table.querySelector('thead tr');
    if (theadRow && !theadRow.querySelector('th.notif-bulk-th')) {
        const th = document.createElement('th');
        th.className = 'notif-bulk-th';
        th.style.width = '36px';
        th.style.textAlign = 'center';
        th.innerHTML = '<input type="checkbox" class="notif-bulk-select-all" title="Seleccionar todos visibles">';
        theadRow.insertBefore(th, theadRow.firstChild);
    }
    if (appendActionCell && theadRow && !theadRow.querySelector('th.notif-bulk-action-th')) {
        const thAct = document.createElement('th');
        thAct.className = 'notif-bulk-action-th';
        thAct.style.textAlign = 'center';
        thAct.textContent = 'Acciones';
        theadRow.appendChild(thAct);
    }

    let toolbar = document.getElementById(toolbarId);
    if (!toolbar) {
        toolbar = document.createElement('div');
        toolbar.id = toolbarId;
        toolbar.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;margin:8px 0;padding:8px 12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;flex-wrap:wrap;';
        toolbar.innerHTML = `
            <div style="display:flex;align-items:center;gap:10px;">
                <label style="display:flex;align-items:center;gap:6px;font-size:0.85rem;color:#334155;cursor:pointer;margin:0;">
                    <input type="checkbox" class="notif-toolbar-select-all">
                    <span>Seleccionar todos visibles</span>
                </label>
                <span class="notif-bulk-count" style="font-size:0.82rem;color:#475569;font-weight:600;">Seleccionados: 0</span>
            </div>
            <button type="button" class="btn-secondary notif-bulk-delete-btn" disabled style="background:#fee2e2;color:#991b1b;border:1px solid #fecaca;padding:6px 12px;border-radius:6px;font-size:0.83rem;font-weight:600;cursor:pointer;">
                <i class="fas fa-trash"></i> Eliminar seleccionados (0)
            </button>
        `;
        const wrapper = table.parentElement;
        if (wrapper) wrapper.insertBefore(toolbar, table);
    }

    const selectedIds = new Set();
    const trList = Array.from(tbody.querySelectorAll('tr'));
    const selectAllHeader = theadRow ? theadRow.querySelector('.notif-bulk-select-all') : null;
    const selectAllToolbar = toolbar.querySelector('.notif-toolbar-select-all');
    const countEl = toolbar.querySelector('.notif-bulk-count');
    const bulkBtn = toolbar.querySelector('.notif-bulk-delete-btn');

    function syncBulkUi() {
        const count = selectedIds.size;
        if (countEl) countEl.textContent = `Seleccionados: ${count}`;
        if (bulkBtn) {
            bulkBtn.disabled = !canDelete || count === 0;
            bulkBtn.innerHTML = `<i class="fas fa-trash"></i> Eliminar seleccionados (${count})`;
        }
        const checkables = Array.from(tbody.querySelectorAll('input.notif-row-checkbox:not(:disabled)'));
        const allChecked = checkables.length > 0 && checkables.every(cb => cb.checked);
        if (selectAllHeader) selectAllHeader.checked = allChecked;
        if (selectAllToolbar) selectAllToolbar.checked = allChecked;
    }

    async function ejecutarEliminacion(idsToDelete, isBulk) {
        if (!canDelete) {
            if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
            return;
        }
        if (!idsToDelete.length) return;
        const msg = isBulk
            ? `¿Eliminar ${idsToDelete.length} registro(s) seleccionado(s)?\n\n${dependencyNote}`
            : `¿Eliminar el registro #${idsToDelete[0]}?\n\n${dependencyNote}`;
        const ok = window.showConfirm
            ? await window.showConfirm(msg, { title: 'Confirmar eliminación', confirmText: 'Eliminar', cancelText: 'Cancelar', confirmClass: 'custom-modal-btn danger' })
            : window.confirm(msg);
        if (!ok) return;

        try {
            const res = isBulk
                ? await fetch(endpointBulk, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ids: idsToDelete })
                })
                : await fetch(endpointSingle(idsToDelete[0]), { method: 'DELETE' });
            const data = await res.json();
            if (!res.ok) return handleAdminError(res, data, 'Error al eliminar registros.');

            const elimCount = (data.eliminados || []).length;
            const bloqList = data.bloqueados || [];
            let summary = `Eliminados: ${elimCount}.`;
            if (bloqList.length > 0) {
                summary += `\nBloqueados / protegidos (${bloqList.length}):\n` + bloqList.map(b => `- #${b.id}: ${b.motivo}`).join('\n');
            }
            if (window.showModal) window.showModal(summary);
            if (typeof onDeleted === 'function') await onDeleted();
        } catch (err) {
            if (window.showModal) window.showModal('Error de red al eliminar registros.');
        }
    }

    trList.forEach((tr, idx) => {
        const row = rows[idx];
        if (!row) return;
        const id = getId(row);
        const deletable = isDeletable(row);

        const tdCheck = document.createElement('td');
        tdCheck.style.textAlign = 'center';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'notif-row-checkbox';
        cb.dataset.recordId = String(id);
        tr.dataset.recordId = String(id);
        cb.disabled = !deletable || !canDelete;
        if (!deletable) cb.title = getProtectedReason(row);
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', () => {
            if (cb.checked) selectedIds.add(id);
            else selectedIds.delete(id);
            syncBulkUi();
        });
        tdCheck.appendChild(cb);
        tr.insertBefore(tdCheck, tr.firstChild);

        let actionTd = appendActionCell ? document.createElement('td') : tr.lastElementChild;
        if (appendActionCell) {
            actionTd.style.textAlign = 'center';
            tr.appendChild(actionTd);
        }
        if (actionTd) {
            if (deletable) {
                const delBtn = createAdminActionButton({
                    type: 'delete',
                    icon: 'fas fa-trash',
                    title: `Eliminar ${getLabel(row)}`,
                    disabled: !canDelete,
                    onClick: () => ejecutarEliminacion([id], false)
                });
                actionTd.appendChild(delBtn);
            } else {
                const badge = document.createElement('span');
                badge.title = getProtectedReason(row);
                badge.style.cssText = 'display:inline-block;margin-left:4px;padding:2px 6px;border-radius:6px;background:#f1f5f9;color:#64748b;font-size:0.72rem;font-weight:600;';
                badge.textContent = 'Protegido';
                actionTd.appendChild(badge);
            }
        }
    });

    function toggleAll(checked) {
        const checkables = Array.from(tbody.querySelectorAll('input.notif-row-checkbox:not(:disabled)'));
        selectedIds.clear();
        checkables.forEach((cb) => {
            cb.checked = checked;
            if (checked) {
                const recId = Number(cb.dataset.recordId);
                if (Number.isInteger(recId) && recId > 0) selectedIds.add(recId);
            }
        });
        syncBulkUi();
    }

    if (selectAllHeader) {
        selectAllHeader.onclick = (e) => { e.stopPropagation(); };
        selectAllHeader.onchange = () => toggleAll(selectAllHeader.checked);
    }
    if (selectAllToolbar) {
        selectAllToolbar.onclick = (e) => { e.stopPropagation(); };
        selectAllToolbar.onchange = () => toggleAll(selectAllToolbar.checked);
    }
    if (bulkBtn) bulkBtn.onclick = () => ejecutarEliminacion(Array.from(selectedIds), true);
    syncBulkUi();
}

async function loadNotificacionesPlantillas() {
    const tbody = document.getElementById('admin-notif-plantillas-tbody');
    if (!tbody) return;
    if (!canNotif('notificaciones.read')) {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#64748b;">No tienes permiso para consultar plantillas.</td></tr>';
        return;
    }
    const evId = document.getElementById('admin-notif-filtro-evento-tpl')?.value || '';
    const qs = evId ? `?evento_id=${encodeURIComponent(evId)}` : '';
    try {
        const res = await fetch(`/api/admin/notificaciones/plantillas${qs}`, { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al cargar plantillas.');
        notifPlantillasCache = Array.isArray(data.plantillas) ? data.plantillas : [];

        if (notifPlantillasCache.length === 0) {
            tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#64748b;">Sin plantillas registradas.</td></tr>';
            return;
        }

        const allowUpdate = canNotif('notificaciones.update');
        tbody.innerHTML = '';
        notifPlantillasCache.forEach(tpl => {
            const tr = document.createElement('tr');
            const metaInfo = tpl.canal === 'email'
                ? (tpl.asunto || '-')
                : (tpl.canal === 'whatsapp'
                    ? (tpl.whatsapp_template_name ? `<code>${escapeHTML(tpl.whatsapp_template_name)}</code>` : '-')
                    : '-');
            const bodyPreview = String(tpl.cuerpo || '').length > 90
                ? String(tpl.cuerpo).slice(0, 90) + '...'
                : String(tpl.cuerpo || '');
            const actionCell = document.createElement('td');
            actionCell.style.textAlign = 'center';
            actionCell.appendChild(createAdminActionButton({
                type: 'edit',
                icon: 'fas fa-pen',
                title: 'Editar plantilla',
                disabled: !allowUpdate,
                onClick: () => abrirModalNotifPlantilla(tpl)
            }));

            tr.innerHTML = `
                <td style="font-weight:600;color:#1e293b;">${escapeHTML(tpl.evento_nombre)}</td>
                <td>${formatNotifCanalBadge(tpl.canal)}</td>
                <td style="font-size:0.84rem;color:#334155;">${metaInfo}</td>
                <td style="font-size:0.83rem;color:#475569;white-space:pre-line;">${escapeHTML(bodyPreview)}</td>
                <td style="text-align:center;">${tpl.activo ? '<span style="color:#166534;font-weight:700;">Activa</span>' : '<span style="color:#64748b;">Inactiva</span>'}</td>
                <td style="text-align:center;">v${Number(tpl.version || 1)}</td>
            `;
            tr.appendChild(actionCell);
            tbody.appendChild(tr);
        });
        initNotifTableBulkDelete({
            tableSelector: '#admin-notif-plantillas-tbody',
            toolbarId: 'notif-plantillas-bulk-toolbar',
            rows: notifPlantillasCache,
            getId: tpl => Number(tpl.id),
            isDeletable: () => true,
            getProtectedReason: () => '',
            getLabel: tpl => `plantilla ${tpl.evento_nombre || tpl.id}`,
            dependencyNote: 'Se eliminará la plantilla seleccionada sin afectar eventos ni historial.',
            endpointSingle: id => `/api/admin/notificaciones/plantillas/${id}`,
            endpointBulk: '/api/admin/notificaciones/plantillas/eliminar-lote',
            canDelete: allowUpdate,
            onDeleted: loadNotificacionesPlantillas
        });
    } catch (err) {
        console.error('Error cargando plantillas:', err);
    }
}

function abrirModalNotifPlantilla(tpl) {
    const modal = document.getElementById('modal-notif-plantilla');
    const titulo = document.getElementById('modal-notif-tpl-titulo');
    const varsDiv = document.getElementById('notif-tpl-vars-disponibles');
    const asuntoGroup = document.getElementById('notif-tpl-asunto-group');
    const waGroup = document.getElementById('notif-tpl-whatsapp-group');
    if (!modal || !tpl) return;

    titulo.textContent = `Editar Plantilla — ${tpl.evento_nombre} (${tpl.canal.toUpperCase()})`;
    document.getElementById('notif-tpl-evento-id').value = String(tpl.evento_id);
    document.getElementById('notif-tpl-canal').value = tpl.canal;
    document.getElementById('notif-tpl-asunto').value = tpl.asunto || '';
    document.getElementById('notif-tpl-cuerpo').value = tpl.cuerpo || '';
    document.getElementById('notif-tpl-activo').checked = Number(tpl.activo) === 1;

    const avail = Array.isArray(tpl.variables_disponibles) ? tpl.variables_disponibles : [];
    const displayVars = avail.includes('fecha') ? avail : [...avail, 'fecha'];
    varsDiv.innerHTML = displayVars.map(v => `<code style="background:#e2e8f0;color:#1e293b;padding:2px 7px;border-radius:6px;font-size:0.8rem;">{{${escapeHTML(v)}}}</code>`).join('');

    asuntoGroup.style.display = tpl.canal === 'email' ? 'block' : 'none';
    if (tpl.canal === 'whatsapp') {
        waGroup.style.display = 'block';
        document.getElementById('notif-tpl-wa-name').value = tpl.whatsapp_template_name || '';
        document.getElementById('notif-tpl-wa-lang').value = tpl.whatsapp_template_lang || 'es_MX';
        const waVars = Array.isArray(tpl.whatsapp_template_vars) ? tpl.whatsapp_template_vars : [];
        document.getElementById('notif-tpl-wa-vars').value = waVars.join(', ');
    } else {
        waGroup.style.display = 'none';
    }

    modal.style.display = 'flex';
}

async function loadNotificacionesHistorial() {
    const tbody = document.getElementById('admin-notif-historial-tbody');
    if (!tbody) return;
    if (!canNotif('notificaciones.logs')) {
        tbody.innerHTML = '<tr><td colspan="10" style="text-align:center;color:#64748b;">No tienes permiso para consultar el historial de auditoría.</td></tr>';
        return;
    }

    const canal = document.getElementById('admin-notif-hist-canal')?.value || '';
    const estado = document.getElementById('admin-notif-hist-estado')?.value || '';
    const esPrueba = document.getElementById('admin-notif-hist-prueba')?.value || 'todos';

    const params = new URLSearchParams();
    if (canal) params.set('canal', canal);
    if (estado) params.set('estado', estado);
    if (esPrueba !== 'todos') params.set('es_prueba', esPrueba);
    params.set('limit', '50');

    try {
        const res = await fetch(`/api/admin/notificaciones/historial?${params.toString()}`, { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al cargar historial.');
        const rows = Array.isArray(data.registros) ? data.registros : [];
        if (rows.length === 0) {
            tbody.innerHTML = '<tr><td colspan="10" style="text-align:center;color:#64748b;">No existen envíos registrados en el historial.</td></tr>';
            return;
        }

        tbody.innerHTML = '';
        rows.forEach(r => {
            const tr = document.createElement('tr');
            const tipoBadge = Number(r.es_prueba) === 1
                ? '<span style="background:#e0e7ff;color:#3730a3;padding:2px 8px;border-radius:10px;font-size:0.78rem;font-weight:700;">Prueba</span>'
                : '<span style="background:#f1f5f9;color:#475569;padding:2px 8px;border-radius:10px;font-size:0.78rem;font-weight:600;">Real</span>';
            const destTxt = r.destinatario_nombre
                ? `${escapeHTML(r.destinatario_nombre)} (${escapeHTML(r.destinatario_destino)})`
                : escapeHTML(r.destinatario_destino);
            const detailTxt = r.error_codigo ? `[${r.error_codigo}] ${r.detalle_respuesta || ''}` : (r.detalle_respuesta || '-');

            tr.innerHTML = `
                <td style="font-size:0.82rem;white-space:nowrap;">${formatNotifFecha(r.created_at)}</td>
                <td><code>${escapeHTML(r.evento_codigo)}</code></td>
                <td>${formatNotifCanalBadge(r.canal)}</td>
                <td style="font-size:0.84rem;">${destTxt}</td>
                <td style="text-align:center;">${tipoBadge}</td>
                <td style="text-align:center;">${formatNotifEstadoBadge(r.estado)}</td>
                <td style="font-size:0.82rem;">${escapeHTML(r.proveedor || '-')}</td>
                <td style="font-size:0.78rem;"><code>${escapeHTML(r.provider_message_id || '-')}</code></td>
                <td style="text-align:right;font-size:0.82rem;">${r.duracion_ms !== null && r.duracion_ms !== undefined ? `${Number(r.duracion_ms)} ms` : '-'}</td>
                <td style="font-size:0.82rem;color:#475569;max-width:260px;">${escapeHTML(detailTxt)}</td>
            `;
            tbody.appendChild(tr);
        });
        initNotifTableBulkDelete({
            tableSelector: '#admin-notif-historial-tbody',
            toolbarId: 'notif-historial-bulk-toolbar',
            rows,
            getId: r => Number(r.id),
            isDeletable: r => Number(r.es_prueba) === 1,
            getProtectedReason: () => 'Registro histórico operativo protegido para trazabilidad y auditoría.',
            getLabel: r => `registro #${r.id}`,
            dependencyNote: 'Solo se eliminarán registros de prueba (es_prueba=1). Los registros operativos reales están protegidos.',
            endpointSingle: id => `/api/admin/notificaciones/historial/${id}`,
            endpointBulk: '/api/admin/notificaciones/historial/eliminar-lote',
            canDelete: canNotif('notificaciones.update'),
            onDeleted: loadNotificacionesHistorial,
            appendActionCell: true
        });
    } catch (err) {
        console.error('Error cargando historial:', err);
    }
}

async function enviarNotificacionPruebaAdmin() {
    if (!canNotif('notificaciones.test')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    const canal = document.getElementById('admin-notif-prueba-canal')?.value || 'email';
    const destId = document.getElementById('admin-notif-prueba-destinatario')?.value || '';
    const destino = document.getElementById('admin-notif-prueba-destino')?.value?.trim() || '';
    const eventoCodigo = document.getElementById('admin-notif-prueba-evento')?.value || '';
    const resBox = document.getElementById('admin-notif-prueba-resultado');

    if (!destId && !destino) {
        if (window.showModal) window.showModal('Selecciona un destinatario o escribe un destino válido.');
        return;
    }

    try {
        const res = await fetch('/api/admin/notificaciones/prueba', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                canal,
                destinatario_id: destId ? parseInt(destId, 10) : null,
                destino: destId ? null : destino,
                evento_codigo: eventoCodigo || null
            })
        });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error ejecutando prueba de notificación.');

        const r = data.resultado || {};
        if (resBox) {
            resBox.style.display = 'block';
            resBox.innerHTML = `<div style="padding:10px 12px;border-radius:8px;border:1px solid #cbd5e1;background:#ffffff;font-size:0.86rem;">
                ${formatNotifEstadoBadge(r.estado)} <strong>${escapeHTML(r.canal?.toUpperCase() || canal)}</strong> → <code>${escapeHTML(r.destino || '')}</code>
                | Proveedor: <code>${escapeHTML(r.proveedor || '-')}</code>
                ${r.messageId ? `| ID: <code>${escapeHTML(r.messageId)}</code>` : ''}
                <div style="margin-top:4px;color:#475569;">${escapeHTML(r.detail || '')}</div>
            </div>`;
        }
        await loadNotificacionesHistorial();
    } catch (err) {
        if (window.showModal) window.showModal('Error de red al enviar notificación de prueba.');
    }
}

async function loadNotificacionesActiveSubtab() {
    const btnAddDest = document.getElementById('admin-notif-btn-nuevo-dest');
    if (btnAddDest) {
        const allowUpdate = canNotif('notificaciones.update');
        btnAddDest.disabled = !allowUpdate;
        btnAddDest.style.opacity = allowUpdate ? '1' : '0.5';
        btnAddDest.style.cursor = allowUpdate ? 'pointer' : 'not-allowed';
    }
    const btnSendPrueba = document.getElementById('admin-notif-btn-enviar-prueba');
    if (btnSendPrueba) {
        const allowTest = canNotif('notificaciones.test');
        btnSendPrueba.disabled = !allowTest;
        btnSendPrueba.style.opacity = allowTest ? '1' : '0.5';
        btnSendPrueba.style.cursor = allowTest ? 'pointer' : 'not-allowed';
    }
    const btnGatewaySubtab = document.getElementById('admin-notif-btn-subtab-gateway');
    if (btnGatewaySubtab) {
        const hasGwPerm = canNotif('notificaciones.gateway.read') || canNotif('notificaciones.gateway.manage');
        btnGatewaySubtab.style.display = hasGwPerm ? 'inline-flex' : 'none';
    }
    await loadNotificacionesProveedoresStatus();
    const activeBtn = document.querySelector('.admin-notif-subtab-btn.active');
    const target = activeBtn ? activeBtn.getAttribute('data-notiftab') : 'admin-notif-eventos';
    if (target === 'admin-notif-eventos') await loadNotificacionesEventos();
    else if (target === 'admin-notif-destinatarios') {
        if (notifEventosCache.length === 0) await loadNotificacionesEventos();
        await loadNotificacionesDestinatarios();
    } else if (target === 'admin-notif-plantillas') {
        if (notifEventosCache.length === 0) await loadNotificacionesEventos();
        await loadNotificacionesPlantillas();
    } else if (target === 'admin-notif-auditoria') {
        if (notifEventosCache.length === 0) await loadNotificacionesEventos();
        if (notifDestinatariosCache.length === 0) await loadNotificacionesDestinatarios();
        await loadNotificacionesHistorial();
    } else if (target === 'admin-notif-gateway') {
        await loadNotificacionesGateway();
    }
}

function initNotificacionesAdmin() {
    const subtabBtns = document.querySelectorAll('.admin-notif-subtab-btn');
    subtabBtns.forEach(btn => {
        if (btn.dataset.configured) return;
        btn.dataset.configured = 'true';
        btn.addEventListener('click', () => {
            const target = btn.getAttribute('data-notiftab');
            subtabBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            document.querySelectorAll('.admin-notif-content').forEach(c => c.style.display = 'none');
            const targetEl = document.getElementById(target);
            if (targetEl) targetEl.style.display = 'block';
            loadNotificacionesActiveSubtab();
        });
    });

    const bindClick = (id, fn) => {
        const el = document.getElementById(id);
        if (el && !el.dataset.configured) {
            el.dataset.configured = 'true';
            el.addEventListener('click', fn);
        }
    };

    bindClick('admin-notif-btn-refresh-eventos', () => {
        loadNotificacionesProveedoresStatus();
        loadNotificacionesEventos();
    });
    bindClick('admin-notif-btn-nuevo-dest', () => abrirModalNotifDestinatario(null));
    bindClick('admin-notif-btn-refresh-hist', () => loadNotificacionesHistorial());
    bindClick('admin-notif-btn-refresh-gateway', () => loadNotificacionesGateway());
    bindClick('admin-notif-btn-crear-gw-dispositivo', () => crearGatewayDispositivo());
    bindClick('admin-notif-btn-refresh-gw-cola', () => loadGatewayCola());
    bindClick('admin-notif-btn-refresh-gw-auditoria', () => loadGatewayAuditoria());
    bindClick('admin-notif-btn-enviar-prueba', () => enviarNotificacionPruebaAdmin());
    bindClick('btn-cerrar-modal-notif-dest', () => { document.getElementById('modal-notif-destinatario').style.display = 'none'; });
    bindClick('btn-cancelar-modal-notif-dest', () => { document.getElementById('modal-notif-destinatario').style.display = 'none'; });
    bindClick('btn-cerrar-modal-notif-tpl', () => { document.getElementById('modal-notif-plantilla').style.display = 'none'; });
    bindClick('btn-cancelar-modal-notif-tpl', () => { document.getElementById('modal-notif-plantilla').style.display = 'none'; });

    const bindChange = (id, fn) => {
        const el = document.getElementById(id);
        if (el && !el.dataset.configured) {
            el.dataset.configured = 'true';
            el.addEventListener('change', fn);
        }
    };
    bindChange('admin-notif-filtro-canal-dest', () => loadNotificacionesDestinatarios());
    bindChange('admin-notif-filtro-evento-tpl', () => loadNotificacionesPlantillas());
    bindChange('admin-notif-hist-canal', () => loadNotificacionesHistorial());
    bindChange('admin-notif-hist-estado', () => loadNotificacionesHistorial());
    bindChange('admin-notif-hist-prueba', () => loadNotificacionesHistorial());
    bindChange('admin-notif-gw-cola-estado', () => loadGatewayCola());
    bindChange('admin-notif-prueba-canal', () => populateNotifPruebaDestinatarios());

    const todosChk = document.getElementById('notif-dest-todos-eventos');
    if (todosChk && !todosChk.dataset.configured) {
        todosChk.dataset.configured = 'true';
        todosChk.addEventListener('change', () => {
            const wrapper = document.getElementById('notif-dest-eventos-wrapper');
            if (wrapper) wrapper.style.display = todosChk.checked ? 'none' : 'block';
        });
    }

    const formDest = document.getElementById('form-notif-destinatario');
    if (formDest && !formDest.dataset.configured) {
        formDest.dataset.configured = 'true';
        formDest.addEventListener('submit', async (e) => {
            e.preventDefault();
            const id = document.getElementById('notif-dest-id').value;
            const recibeTodos = document.getElementById('notif-dest-todos-eventos').checked;
            const eventoIds = Array.from(document.querySelectorAll('.notif-dest-evento-chk:checked')).map(c => parseInt(c.value, 10));
            const payload = {
                nombre_etiqueta: document.getElementById('notif-dest-nombre').value.trim(),
                canal: document.getElementById('notif-dest-canal').value,
                destino: document.getElementById('notif-dest-destino').value.trim(),
                notas: document.getElementById('notif-dest-notas').value.trim(),
                activo: document.getElementById('notif-dest-activo').checked,
                recibe_todos_eventos: recibeTodos,
                evento_ids: recibeTodos ? [] : eventoIds
            };
            const url = id ? `/api/admin/notificaciones/destinatarios/${id}` : '/api/admin/notificaciones/destinatarios';
            const method = id ? 'PUT' : 'POST';
            try {
                const res = await fetch(url, {
                    method,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                const data = await res.json();
                if (!res.ok) return handleAdminError(res, data, 'Error al guardar destinatario.');
                document.getElementById('modal-notif-destinatario').style.display = 'none';
                await loadNotificacionesDestinatarios();
                await loadNotificacionesEventos();
            } catch (err) {
                if (window.showModal) window.showModal('Error de red al guardar destinatario.');
            }
        });
    }

    const formTpl = document.getElementById('form-notif-plantilla');
    if (formTpl && !formTpl.dataset.configured) {
        formTpl.dataset.configured = 'true';
        formTpl.addEventListener('submit', async (e) => {
            e.preventDefault();
            const eventoId = document.getElementById('notif-tpl-evento-id').value;
            const canal = document.getElementById('notif-tpl-canal').value;
            const payload = {
                asunto: canal === 'email' ? document.getElementById('notif-tpl-asunto').value : null,
                cuerpo: document.getElementById('notif-tpl-cuerpo').value,
                activo: document.getElementById('notif-tpl-activo').checked
            };
            if (canal === 'whatsapp') {
                payload.whatsapp_template_name = document.getElementById('notif-tpl-wa-name').value;
                payload.whatsapp_template_lang = document.getElementById('notif-tpl-wa-lang').value;
                payload.whatsapp_template_vars = document.getElementById('notif-tpl-wa-vars').value;
            }
            try {
                const res = await fetch(`/api/admin/notificaciones/plantillas/${eventoId}/${canal}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                const data = await res.json();
                if (!res.ok) return handleAdminError(res, data, 'Error al guardar plantilla.');
                document.getElementById('modal-notif-plantilla').style.display = 'none';
                await loadNotificacionesPlantillas();
            } catch (err) {
                if (window.showModal) window.showModal('Error de red al guardar plantilla.');
            }
        });
    }
}

window.loadNotificacionesEventos = loadNotificacionesEventos;
window.loadNotificacionesDestinatarios = loadNotificacionesDestinatarios;
window.loadNotificacionesPlantillas = loadNotificacionesPlantillas;
window.loadNotificacionesHistorial = loadNotificacionesHistorial;
window.loadNotificacionesActiveSubtab = loadNotificacionesActiveSubtab;
window.initNotificacionesAdmin = initNotificacionesAdmin;

// =============================================================================
// SUBMÓDULO: GATEWAY SMS (Fase 3B.1 — Administración Web RBAC)
// =============================================================================
function formatGwEstadoBadge(estado) {
    if (estado === 'ACTIVO' || estado === 'ENTREGADO' || estado === 'ENVIADO') {
        return `<span style="background:#dcfce7;color:#166534;padding:3px 9px;border-radius:12px;font-weight:700;font-size:0.8em;">${escapeHTML(estado)}</span>`;
    }
    if (estado === 'PAUSADO' || estado === 'RECIBIDO' || estado === 'EN_PROCESO' || estado === 'PENDIENTE_ENROLAMIENTO') {
        return `<span style="background:#fef3c7;color:#92400e;padding:3px 9px;border-radius:12px;font-weight:700;font-size:0.8em;">${escapeHTML(estado)}</span>`;
    }
    if (estado === 'REVOCADO' || estado === 'ERROR' || estado === 'UNCERTAIN_DISPATCH' || estado === 'CANCELADO' || estado === 'EXPIRADO') {
        return `<span style="background:#fee2e2;color:#991b1b;padding:3px 9px;border-radius:12px;font-weight:700;font-size:0.8em;">${escapeHTML(estado)}</span>`;
    }
    return `<span style="background:#f1f5f9;color:#475569;padding:3px 9px;border-radius:12px;font-weight:700;font-size:0.8em;">${escapeHTML(estado || '-')}</span>`;
}

async function loadGatewayDispositivos() {
    const tbody = document.getElementById('admin-notif-gw-dispositivos-tbody');
    if (!tbody) return;
    if (!canNotif('notificaciones.gateway.read')) {
        tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:#64748b;">No tienes permiso para consultar dispositivos Gateway.</td></tr>';
        return;
    }
    try {
        const res = await fetch('/api/admin/notificaciones/gateway/dispositivos', { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al cargar dispositivos Gateway.');
        const list = Array.isArray(data.dispositivos) ? data.dispositivos : [];
        if (list.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:#64748b;">No hay dispositivos Gateway registrados.</td></tr>';
            return;
        }
        const allowManage = canNotif('notificaciones.gateway.manage');
        tbody.innerHTML = '';
        list.forEach(d => {
            const tr = document.createElement('tr');
            const mode = d.sim_identity_mode || 'UNVERIFIED';
            const validLabel = Number(d.sim_validada) === 1
                ? '<span style="color:#166534;font-weight:700;">Validada</span>'
                : '<span style="color:#991b1b;font-weight:700;">No validada</span>';
            const revalTxt = Number(d.requires_revalidation) === 1
                ? `<div style="color:#b91c1c;font-size:0.78rem;font-weight:600;">Requiere revalidación (${escapeHTML(d.last_sim_invalidation_code || 'SIM_REVALIDATION_REQUIRED')})</div>`
                : '';
            const simInfo = `<div><code>${escapeHTML(mode)}</code> · ${validLabel} · Época ${Number(d.sim_identity_epoch || 0)}</div>
                <div style="font-size:0.78rem;color:#475569;">${escapeHTML(d.sim_carrier || '-')} | cardId=${escapeHTML(d.sim_card_id ?? '-')} | subId=${escapeHTML(d.sim_sub_id_actual ?? '-')} | slot=${escapeHTML(d.sim_slot_index ?? '-')}</div>
                ${revalTxt}`;
            const dispatchTxt = d.dispatch_authorized_until
                ? `Autorizado hasta: ${formatNotifFecha(d.dispatch_authorized_until)}`
                : 'Sin autorización vigente';
            const permLabel = Number(d.send_sms_concedido) === 1
                ? '<span style="color:#166534;font-weight:700;">Permiso concedido</span>'
                : '<span style="color:#991b1b;font-weight:700;">Permiso revocado</span>';
            const genTxt = d.auth_generation !== undefined && d.auth_generation !== null
                ? ` · Gen ${Number(d.auth_generation)}`
                : '';
            const activeCommittedTxt = d.despachos_comprometidos_activos !== undefined && d.despachos_comprometidos_activos !== null
                ? ` · COMMITTED activos: ${Number(d.despachos_comprometidos_activos)}`
                : '';
            const revocacionTxt = d.estado_revocacion
                ? `<div style="font-size:0.76rem;color:#b45309;font-weight:600;">Revocación: ${escapeHTML(d.estado_revocacion)}</div>`
                : '';
            const hbTxt = `${permLabel}${genTxt}${activeCommittedTxt}${revocacionTxt}` + (d.ultimo_heartbeat_at ? `<div>Heartbeat: ${formatNotifFecha(d.ultimo_heartbeat_at)}</div>` : '<div>Sin heartbeat</div>');

            const actionCell = document.createElement('td');
            actionCell.style.textAlign = 'center';
            const group = createAdminActionsGroup();
            if (d.estado === 'ACTIVO') {
                group.appendChild(createAdminActionButton({
                    type: 'toggle-active',
                    icon: 'fas fa-pause',
                    title: 'Pausar dispositivo',
                    disabled: !allowManage,
                    onClick: () => cambiarEstadoGatewayDispositivo(d.id, 'PAUSADO', d.nombre)
                }));
            } else if (d.estado === 'PAUSADO') {
                group.appendChild(createAdminActionButton({
                    type: 'toggle-inactive',
                    icon: 'fas fa-play',
                    title: 'Reactivar dispositivo',
                    disabled: !allowManage,
                    onClick: () => cambiarEstadoGatewayDispositivo(d.id, 'ACTIVO', d.nombre)
                }));
            }
            if (d.estado !== 'REVOCADO') {
                if (Number(d.send_sms_concedido) !== 1) {
                    group.appendChild(createAdminActionButton({
                        type: 'toggle-inactive',
                        icon: 'fas fa-paper-plane',
                        title: 'Conceder permiso de envío',
                        disabled: !allowManage,
                        onClick: () => configurarPermisoEnvioGateway(d.id, true, d.nombre)
                    }));
                } else {
                    group.appendChild(createAdminActionButton({
                        type: 'toggle-active',
                        icon: 'fas fa-shield-alt',
                        title: 'Revocar permiso de envío',
                        disabled: !allowManage,
                        onClick: () => configurarPermisoEnvioGateway(d.id, false, d.nombre)
                    }));
                }
                group.appendChild(createAdminActionButton({
                    type: 'edit',
                    icon: 'fas fa-sim-card',
                    title: 'Validar SIM autorizada (telemetría explícita)',
                    disabled: !allowManage,
                    onClick: () => validarSimGatewayDispositivo(d.id, d.nombre)
                }));
                group.appendChild(createAdminActionButton({
                    type: 'edit',
                    icon: 'fas fa-key',
                    title: 'Solicitar re-enrolamiento (nueva credencial)',
                    disabled: !allowManage,
                    onClick: () => rotarSecretoGatewayDispositivo(d.id, d.nombre)
                }));
                group.appendChild(createAdminActionButton({
                    type: 'revoke',
                    icon: 'fas fa-ban',
                    title: 'Revocar dispositivo',
                    disabled: !allowManage,
                    onClick: () => revocarGatewayDispositivo(d.id, d.nombre)
                }));
            }
            actionCell.appendChild(group);

            tr.innerHTML = `
                <td>
                    <div style="font-weight:600;color:#1e293b;">#${Number(d.id)} · ${escapeHTML(d.nombre)}</div>
                    <div style="font-size:0.76rem;color:#64748b;"><code>${escapeHTML(d.device_uuid)}</code></div>
                    <div style="font-size:0.76rem;color:#475569;">${escapeHTML(d.modelo || '-')} ${d.android_version ? `(Android ${escapeHTML(d.android_version)})` : ''}</div>
                </td>
                <td style="text-align:center;">${formatGwEstadoBadge(d.estado)}</td>
                <td>${simInfo}</td>
                <td style="font-size:0.8rem;color:#334155;">
                    <div>${escapeHTML(dispatchTxt)}</div>
                    <div style="color:#64748b;">${hbTxt}</div>
                </td>
            `;
            tr.appendChild(actionCell);
            tbody.appendChild(tr);
        });
        initNotifTableBulkDelete({
            tableSelector: '#admin-notif-gw-dispositivos-tbody',
            toolbarId: 'notif-gw-dispositivos-bulk-toolbar',
            rows: list,
            getId: d => Number(d.id),
            isDeletable: d => d.estado !== 'ACTIVO',
            getProtectedReason: () => 'Dispositivo ACTIVO o con historial operativo protegido.',
            getLabel: d => `dispositivo ${d.nombre || d.id}`,
            dependencyNote: 'Se eliminarán enrolamientos pendientes asociados. Dispositivos ACTIVOS o con historial de envíos reales están protegidos.',
            endpointSingle: id => `/api/admin/notificaciones/gateway/dispositivos/${id}`,
            endpointBulk: '/api/admin/notificaciones/gateway/dispositivos/eliminar-lote',
            canDelete: canNotif('notificaciones.gateway.manage'),
            onDeleted: loadNotificacionesGateway
        });
    } catch (err) {
        console.error('Error cargando dispositivos Gateway:', err);
    }
}

async function cambiarEstadoGatewayDispositivo(id, nuevoEstado, nombre) {
    if (!canNotif('notificaciones.gateway.manage')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    const accion = nuevoEstado === 'PAUSADO' ? 'pausar' : 'reactivar';
    if (!window.showConfirm(`¿Confirmas ${accion} el dispositivo Gateway "${nombre}" (#${id})?`, {
        title: 'Confirmar',
        confirmText: 'Confirmar',
        cancelText: 'Cancelar',
        confirmClass: 'custom-modal-btn primary'
    })) return;
    try {
        const res = await fetch(`/api/admin/notificaciones/gateway/dispositivos/${id}/estado`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ estado: nuevoEstado })
        });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, `Error al ${accion} dispositivo.`);
        await loadNotificacionesGateway();
    } catch (err) {
        if (window.showModal) window.showModal(`Error de red al ${accion} dispositivo.`);
    }
}

async function revocarGatewayDispositivo(id, nombre) {
    if (!canNotif('notificaciones.gateway.manage')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    if (!window.showConfirm(`ADVERTENCIA: Revocar "${nombre}" (#${id}) es irreversible y purgará sus credenciales. ¿Continuar?`, {
        title: 'Confirmar',
        confirmText: 'Continuar',
        cancelText: 'Cancelar',
        confirmClass: 'custom-modal-btn danger'
    })) return;

    const motivo = await window.showPrompt(`Motivo de la revocación del dispositivo Gateway "${nombre}" (#${id}):`, {
        title: 'Motivo de revocación',
        confirmText: 'Continuar',
        cancelText: 'Cancelar',
        confirmClass: 'custom-modal-btn danger',
        input: { placeholder: 'Escriba el motivo administrativo...', required: true, minHeight: 120 }
    });
    if (!motivo || !motivo.trim()) {
        if (window.showModal) window.showModal('El motivo de revocación es obligatorio.');
        return;
    }
    try {
        const res = await fetch(`/api/admin/notificaciones/gateway/dispositivos/${id}/revocar`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ motivo })
        });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al revocar dispositivo.');
        await loadNotificacionesGateway();
    } catch (err) {
        if (window.showModal) window.showModal('Error de red al revocar dispositivo.');
    }
}

let permisoEnvioGatewayEnCurso = false;

async function configurarPermisoEnvioGateway(id, conceder, nombre) {
    if (!canNotif('notificaciones.gateway.manage')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    if (permisoEnvioGatewayEnCurso) return;
    const accion = conceder ? 'conceder' : 'revocar';
    if (!window.showConfirm(`¿Confirmas ${accion} el permiso de envío SMS del dispositivo Gateway "${nombre}" (#${id})?`, {
        title: 'Confirmar',
        confirmText: 'Confirmar',
        cancelText: 'Cancelar',
        confirmClass: 'custom-modal-btn primary'
    })) return;

    const motivo = await window.showPrompt(`Motivo para ${accion} el permiso de envío SMS del dispositivo "${nombre}" (#${id}):`, {
        title: 'Motivo administrativo',
        confirmText: 'Confirmar',
        cancelText: 'Cancelar',
        confirmClass: 'custom-modal-btn primary',
        input: { placeholder: 'Escriba el motivo obligatorio...', required: true, minHeight: 120 }
    });
    if (!motivo || !motivo.trim()) {
        if (window.showModal) window.showModal('El motivo administrativo es obligatorio.');
        return;
    }
    permisoEnvioGatewayEnCurso = true;
    try {
        const res = await fetch(`/api/admin/sms-gateway/dispositivos/${id}/permiso-envio`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ send_sms_concedido: Boolean(conceder), motivo: motivo.trim() })
        });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, `Error al ${accion} permiso de envío.`);
        if (window.showModal) {
            const detalle = data.estado_revocacion
                ? ` Revocación: ${data.estado_revocacion} · COMMITTED activos: ${Number(data.despachos_comprometidos_activos || 0)}.`
                : '';
            window.showModal(`Permiso de envío ${conceder ? 'concedido' : 'revocado'} para "${nombre}" (#${id}).${detalle}`);
        }
        await loadNotificacionesGateway();
    } catch (err) {
        if (window.showModal) window.showModal(`Error de red al ${accion} permiso de envío.`);
    } finally {
        permisoEnvioGatewayEnCurso = false;
    }
}

let gwEnrollPollingTimer = null;
let gwEnrollCountdownTimer = null;

function detenerGwEnrollTimers() {
    if (gwEnrollPollingTimer) {
        clearInterval(gwEnrollPollingTimer);
        gwEnrollPollingTimer = null;
    }
    if (gwEnrollCountdownTimer) {
        clearInterval(gwEnrollCountdownTimer);
        gwEnrollCountdownTimer = null;
    }
}

function limpiarGwEnrollModal() {
    detenerGwEnrollTimers();
    const existing = document.getElementById('gw-enroll-qr-modal-overlay');
    if (existing) {
        const qrContainer = existing.querySelector('#gw-enroll-qr-code');
        if (qrContainer) qrContainer.innerHTML = '';
        existing.remove();
    }
}

function formatearTiempoRestanteGw(ms) {
    if (ms <= 0) return '00:00';
    const totalSec = Math.floor(ms / 1000);
    const min = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const sec = String(totalSec % 60).padStart(2, '0');
    return `${min}:${sec}`;
}

function mostrarGwEnrollQrModal({ payloadObj, deviceId, deviceName, expiresAt }) {
    limpiarGwEnrollModal();

    let payloadJson = JSON.stringify(payloadObj);
    const overlay = document.createElement('div');
    overlay.id = 'gw-enroll-qr-modal-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.72);z-index:10050;display:flex;align-items:center;justify-content:center;padding:16px;';

    const card = document.createElement('div');
    card.style.cssText = 'background:#ffffff;border-radius:14px;max-width:440px;width:100%;padding:24px;box-shadow:0 20px 50px rgba(0,0,0,0.28);text-align:center;color:#1e293b;font-family:inherit;';

    const safeName = String(deviceName || 'Gateway').replace(/[<>&"]/g, '');
    const safeUuid = String(payloadObj?.device_uuid || '').replace(/[<>&"]/g, '');

    card.innerHTML = `
        <h3 style="margin:0 0 6px 0;font-size:1.2rem;color:#0f172a;">Enrolar dispositivo Gateway SMS</h3>
        <p style="margin:0 0 14px 0;font-size:0.9rem;color:#475569;"><strong>${safeName}</strong>${deviceId ? ` (#${deviceId})` : ''}<br><span style="font-size:0.78rem;color:#64748b;word-break:break-all;">${safeUuid}</span></p>
        <div id="gw-enroll-qr-code" style="display:flex;justify-content:center;align-items:center;min-height:220px;margin:0 auto 14px auto;padding:12px;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;"></div>
        <p id="gw-enroll-qr-instruction" style="margin:0 0 8px 0;font-weight:600;color:#1e293b;font-size:0.95rem;">Escanea este código con la APK de Idealandia</p>
        <p id="gw-enroll-qr-timer" style="margin:0 0 14px 0;font-size:0.88rem;color:#0369a1;font-weight:600;">Vigencia restante: --:--</p>
        <div id="gw-enroll-qr-status" style="margin:0 0 16px 0;font-size:0.85rem;color:#64748b;">Esperando escaneo desde la APK...</div>
        <button type="button" id="gw-enroll-qr-close-btn" class="custom-modal-btn secondary" style="min-width:120px;">Cerrar</button>
    `;

    overlay.appendChild(card);
    document.body.appendChild(overlay);

    const qrContainer = card.querySelector('#gw-enroll-qr-code');
    const timerEl = card.querySelector('#gw-enroll-qr-timer');
    const statusEl = card.querySelector('#gw-enroll-qr-status');
    const closeBtn = card.querySelector('#gw-enroll-qr-close-btn');

    const cerrar = () => {
        payloadJson = '';
        limpiarGwEnrollModal();
    };
    closeBtn.addEventListener('click', cerrar);
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) cerrar();
    });

    try {
        if (typeof window.qrcode !== 'function') {
            throw new Error('Biblioteca QR local no disponible.');
        }
        const qr = window.qrcode(0, 'M');
        qr.addData(payloadJson);
        qr.make();
        qrContainer.innerHTML = qr.createSvgTag({ cellSize: 5, margin: 4, scalable: true });
        const svg = qrContainer.querySelector('svg');
        if (svg) {
            svg.style.width = '220px';
            svg.style.height = '220px';
            svg.style.display = 'block';
        }
    } catch (err) {
        qrContainer.innerHTML = '<div style="color:#b91c1c;font-size:0.9rem;padding:12px;">No se pudo generar el código QR localmente. Puedes intentarlo de nuevo generando un nuevo token desde Administración.</div>';
        detenerGwEnrollTimers();
        return;
    }

    const expMs = expiresAt ? new Date(expiresAt).getTime() : (Date.now() + 15 * 60 * 1000);
    const updateCountdown = () => {
        const remaining = expMs - Date.now();
        if (remaining <= 0) {
            detenerGwEnrollTimers();
            payloadJson = '';
            qrContainer.innerHTML = '<div style="color:#b91c1c;font-weight:600;padding:16px;">Código QR expirado</div>';
            timerEl.textContent = 'El QR ya no es válido (token expirado).';
            timerEl.style.color = '#b91c1c';
            statusEl.textContent = 'Genera un nuevo token mediante «Nuevo dispositivo» o «Re-enrolar».';
            return false;
        }
        timerEl.textContent = `Vigencia restante: ${formatearTiempoRestanteGw(remaining)}`;
        return true;
    };

    if (updateCountdown()) {
        gwEnrollCountdownTimer = setInterval(updateCountdown, 1000);

        gwEnrollPollingTimer = setInterval(async () => {
            if (!document.getElementById('gw-enroll-qr-modal-overlay')) {
                detenerGwEnrollTimers();
                return;
            }
            try {
                const res = await fetch('/api/admin/notificaciones/gateway/dispositivos', { cache: 'no-store' });
                if (!res.ok) return;
                const data = await res.json();
                const lista = Array.isArray(data.dispositivos) ? data.dispositivos : [];
                const match = lista.find((d) => (deviceId && Number(d.id) === Number(deviceId)) || (safeUuid && d.device_uuid === safeUuid));
                if (match && String(match.estado || '').toUpperCase() === 'ACTIVO') {
                    payloadJson = '';
                    detenerGwEnrollTimers();
                    qrContainer.innerHTML = '<div style="color:#15803d;font-size:2.4rem;">✓</div>';
                    timerEl.textContent = 'Dispositivo enrolado y activo';
                    timerEl.style.color = '#15803d';
                    statusEl.textContent = 'El dispositivo completó el enrolamiento correctamente.';
                    statusEl.style.color = '#15803d';
                    await loadNotificacionesGateway();
                }
            } catch (_) {
                // Ignorar errores transitorios de red durante el polling
            }
        }, 3000);
    }
}

function pedirGwApiBaseUrl() {
    return (window.location && window.location.origin && window.location.origin !== 'null') ? window.location.origin : '';
}

function pedirNombreGatewayDispositivo() {
    return 'Gateway';
}

async function crearGatewayDispositivo() {
    if (!canNotif('notificaciones.gateway.manage')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    const nombre = await pedirNombreGatewayDispositivo();
    if (!nombre) return;
    try {
        const res = await fetch('/api/admin/notificaciones/gateway/dispositivos', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ nombre: nombre.trim() })
        });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al crear dispositivo Gateway.');
        const apiBaseUrl = (data.api_base_url || '').trim();
        if (!apiBaseUrl || !apiBaseUrl.toLowerCase().startsWith('https://')) {
            if (window.showModal) window.showModal('No se recibió una URL HTTPS válida para el ambiente actual. Verifica la configuración del servidor.');
            return;
        }
        const disp = data.dispositivo || {};
        mostrarGwEnrollQrModal({
            payloadObj: {
                api_base_url: apiBaseUrl.replace(/\/+$/, ''),
                device_uuid: disp.device_uuid,
                enrollment_token: disp.enrollment_token
            },
            deviceId: disp.id,
            deviceName: disp.nombre || nombre.trim(),
            expiresAt: disp.enrollment_token_expires_at || data.enrollment_token_expires_at
        });
        await loadNotificacionesGateway();
    } catch (err) {
        if (window.showModal) window.showModal('Error de red al crear dispositivo Gateway.');
    }
}

async function validarSimGatewayDispositivo(id, nombre) {
    if (!canNotif('notificaciones.gateway.manage')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    const simJson = await window.showPrompt(`Telemetría SIM para validar "${nombre}" (#${id}):`, {
        title: 'Telemetría SIM',
        confirmText: 'Validar',
        cancelText: 'Cancelar',
        confirmClass: 'custom-modal-btn primary',
        input: {
            name: 'simJson',
            placeholder: '{"cardId":10,"carrierId":2476,"slotIndex":0,"subId":13,"mcc":"334","mnc":"140","carrier":"BAIT","displayName":"Mi Bait","isEmbedded":false,"loaded":true}',
            required: true,
            minHeight: 200
        }
    });
    if (!simJson || !simJson.trim()) {
        if (window.showModal) window.showModal('La telemetría SIM es obligatoria.');
        return;
    }
    let sim;
    try {
        sim = JSON.parse(simJson);
    } catch (err) {
        if (window.showModal) window.showModal('La telemetría SIM no es JSON válido.');
        return;
    }
    const modoInput = await window.showPrompt(`Modo de identidad SIM (CARD_ID u ICCID) para "${nombre}" (#${id}):`, {
        title: 'Modo de identidad',
        confirmText: 'Aceptar',
        cancelText: 'Cancelar',
        confirmClass: 'custom-modal-btn primary',
        input: {
            name: 'identityMode',
            placeholder: 'CARD_ID o ICCID',
            required: true
        }
    });
    if (!modoInput || !modoInput.trim()) {
        if (window.showModal) window.showModal('El modo de identidad SIM es obligatorio.');
        return;
    }
    const modoRaw = modoInput.trim().toUpperCase();
    if (modoRaw !== 'CARD_ID' && modoRaw !== 'ICCID') {
        if (window.showModal) window.showModal('Modo de identidad inválido. Use CARD_ID o ICCID.');
        return;
    }
    const motivoInput = await window.showPrompt(`Motivo de la validación SIM para "${nombre}" (#${id}):`, {
        title: 'Motivo de validación',
        confirmText: 'Validar',
        cancelText: 'Cancelar',
        confirmClass: 'custom-modal-btn primary',
        input: { placeholder: 'Motivo opcional...', required: false, minHeight: 80 }
    });
    const motivo = motivoInput || '';
    try {
        const res = await fetch(`/api/admin/notificaciones/gateway/dispositivos/${id}/validar-sim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sim, identity_mode: modoRaw.trim().toUpperCase(), motivo })
        });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al validar SIM del dispositivo Gateway.');
        if (window.showModal) window.showModal(`SIM validada para "${nombre}" (#${id}).`);
        await loadNotificacionesGateway();
    } catch (err) {
        if (window.showModal) window.showModal('Error de red al validar SIM del dispositivo Gateway.');
    }
}

async function rotarSecretoGatewayDispositivo(id, nombre) {
    if (!canNotif('notificaciones.gateway.manage')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    if (!window.showConfirm(`¿Solicitar re-enrolamiento de "${nombre}" (#${id})? Se invalidará la credencial actual y se emitirá un nuevo enrollment_token.`, {
        title: 'Confirmar',
        confirmText: 'Continuar',
        cancelText: 'Cancelar',
        confirmClass: 'custom-modal-btn warning'
    })) return;
    try {
        const res = await fetch(`/api/admin/notificaciones/gateway/dispositivos/${id}/rotar-secreto`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al solicitar re-enrolamiento del dispositivo Gateway.');
        const apiBaseUrl = (data.api_base_url || '').trim();
        if (!apiBaseUrl || !apiBaseUrl.toLowerCase().startsWith('https://')) {
            if (window.showModal) window.showModal('No se recibió una URL HTTPS válida para el ambiente actual. Verifica la configuración del servidor.');
            return;
        }
        mostrarGwEnrollQrModal({
            payloadObj: {
                api_base_url: apiBaseUrl.replace(/\/+$/, ''),
                device_uuid: data.device_uuid,
                enrollment_token: data.enrollment_token
            },
            deviceId: id,
            deviceName: nombre,
            expiresAt: data.enrollment_token_expires_at
        });
        await loadNotificacionesGateway();
    } catch (err) {
        if (window.showModal) window.showModal('Error de red al solicitar re-enrolamiento del dispositivo Gateway.');
    }
}

async function loadGatewayCola() {
    const tbody = document.getElementById('admin-notif-gw-cola-tbody');
    if (!tbody) return;
    if (!canNotif('notificaciones.gateway.read')) {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#64748b;">No tienes permiso para consultar la cola Gateway.</td></tr>';
        return;
    }
    const estado = document.getElementById('admin-notif-gw-cola-estado')?.value || '';
    const qs = estado ? `?estado=${encodeURIComponent(estado)}&limit=50` : '?limit=50';
    try {
        const res = await fetch(`/api/admin/notificaciones/gateway/cola${qs}`, { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al cargar cola Gateway.');
        const rows = Array.isArray(data.registros) ? data.registros : [];
        if (rows.length === 0) {
            tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#64748b;">Sin mensajes en cola con los filtros actuales.</td></tr>';
            return;
        }
        const allowManage = canNotif('notificaciones.gateway.manage');
        tbody.innerHTML = '';
        rows.forEach(r => {
            const tr = document.createElement('tr');
            let errTxt = r.error_codigo ? `[${r.error_codigo}] ${r.error_detalle || ''}` : (r.error_detalle || '-');
            if (r.entrega_fallida_at) {
                errTxt += ` | ENTREGA FALLIDA: ${escapeHTML(r.entrega_fallida_error_codigo || 'DELIVERED_CALLBACK_FAILED')} (${formatNotifFecha(r.entrega_fallida_at)})`;
            }
            const actionCell = document.createElement('td');
            actionCell.style.textAlign = 'center';
            const group = createAdminActionsGroup();
            if (['ERROR', 'EXPIRADO'].includes(r.estado)) {
                group.appendChild(createAdminActionButton({
                    type: 'edit',
                    icon: 'fas fa-rotate-right',
                    title: 'Reencolar manualmente',
                    disabled: !allowManage,
                    onClick: () => reencolarGatewayCola(r.id)
                }));
            }
            if (['PENDIENTE', 'RECIBIDO', 'EN_PROCESO'].includes(r.estado)) {
                group.appendChild(createAdminActionButton({
                    type: 'delete',
                    icon: 'fas fa-xmark',
                    title: 'Cancelar solicitud',
                    disabled: !allowManage,
                    onClick: () => cancelarGatewayCola(r.id)
                }));
            }
            actionCell.appendChild(group);

            tr.innerHTML = `
                <td style="font-size:0.8rem;white-space:nowrap;">${formatNotifFecha(r.created_at)}</td>
                <td>
                    <div style="font-size:0.78rem;"><code>${escapeHTML(r.mensaje_uuid)}</code></div>
                    <div style="font-size:0.82rem;color:#334155;">${escapeHTML(r.destinatario_e164)}</div>
                </td>
                <td style="text-align:center;">${formatGwEstadoBadge(r.estado)}</td>
                <td style="font-size:0.8rem;">Disp: ${r.dispositivo_asignado_id ?? '-'}</td>
                <td style="text-align:center;font-size:0.82rem;">${Number(r.intentos || 0)}/${Number(r.max_intentos || 3)}</td>
                <td style="font-size:0.8rem;color:#475569;max-width:240px;">${escapeHTML(errTxt)}</td>
            `;
            tr.appendChild(actionCell);
            tbody.appendChild(tr);
        });
        initNotifTableBulkDelete({
            tableSelector: '#admin-notif-gw-cola-tbody',
            toolbarId: 'notif-gw-cola-bulk-toolbar',
            rows,
            getId: c => Number(c.id),
            isDeletable: c => Number(c.es_prueba) === 1 && !['EN_PROCESO', 'ASIGNADO'].includes(c.estado),
            getProtectedReason: () => 'Registro operativo de envío SMS real o en proceso protegido para auditoría.',
            getLabel: c => `mensaje #${c.id}`,
            dependencyNote: 'Solo se eliminarán mensajes de prueba (es_prueba=1) que no estén en proceso. Los envíos reales están protegidos.',
            endpointSingle: id => `/api/admin/notificaciones/gateway/cola/${id}`,
            endpointBulk: '/api/admin/notificaciones/gateway/cola/eliminar-lote',
            canDelete: canNotif('notificaciones.gateway.manage'),
            onDeleted: loadNotificacionesGateway
        });
    } catch (err) {
        console.error('Error cargando cola Gateway:', err);
    }
}

async function reencolarGatewayCola(id) {
    if (!canNotif('notificaciones.gateway.manage')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    if (window.showModal) window.showModal('Motivo del reencolado manual: Se creará un mensaje nuevo con UUID distinto; el actual permanecerá terminal.');
    const motivo = 'Reencolado manual desde consola administrativa';
    if (!window.showConfirm(`¿Reencolar manualmente el mensaje #${id} como mensaje nuevo?`, {
        title: 'Confirmar',
        confirmText: 'Reencolar',
        cancelText: 'Cancelar',
        confirmClass: 'custom-modal-btn primary'
    })) return;
    try {
        const res = await fetch(`/api/admin/notificaciones/gateway/cola/${id}/reencolar`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ motivo })
        });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al reencolar mensaje.');
        await loadNotificacionesGateway();
    } catch (err) {
        if (window.showModal) window.showModal('Error de red al reencolar mensaje.');
    }
}

async function cancelarGatewayCola(id) {
    if (!canNotif('notificaciones.gateway.manage')) {
        if (window.showModal) window.showModal(STANDARD_UNAUTHORIZED_MESSAGE);
        return;
    }
    if (!window.showConfirm(`¿Cancelar el mensaje de cola #${id}?`, {
        title: 'Confirmar',
        confirmText: 'Cancelar',
        cancelText: 'No cancelar',
        confirmClass: 'custom-modal-btn danger'
    })) return;
    try {
        const res = await fetch(`/api/admin/notificaciones/gateway/cola/${id}/cancelar`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al cancelar mensaje.');
        await loadNotificacionesGateway();
    } catch (err) {
        if (window.showModal) window.showModal('Error de red al cancelar mensaje.');
    }
}

async function loadGatewayAuditoria() {
    const tbody = document.getElementById('admin-notif-gw-auditoria-tbody');
    if (!tbody) return;
    if (!canNotif('notificaciones.gateway.read')) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#64748b;">No tienes permiso para consultar la auditoría Gateway.</td></tr>';
        return;
    }
    try {
        const res = await fetch('/api/admin/notificaciones/gateway/auditoria?limit=50', { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok) return handleAdminError(res, data, 'Error al cargar auditoría Gateway.');
        const rows = Array.isArray(data.registros) ? data.registros : [];
        if (rows.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#64748b;">Sin eventos de auditoría registrados.</td></tr>';
            return;
        }
        tbody.innerHTML = '';
        rows.forEach(r => {
            const tr = document.createElement('tr');
            const detailStr = r.detalle ? (typeof r.detalle === 'string' ? r.detalle : JSON.stringify(r.detalle)) : '-';
            tr.innerHTML = `
                <td style="font-size:0.8rem;white-space:nowrap;">${formatNotifFecha(r.created_at)}</td>
                <td><code>${escapeHTML(r.evento_tipo || r.evento || '-')}</code></td>
                <td style="font-size:0.8rem;">${escapeHTML(r.actor_tipo)} ${r.actor_id ? `(${escapeHTML(r.actor_id)})` : ''}</td>
                <td style="font-size:0.8rem;">Disp: ${r.dispositivo_id ?? '-'} | Cola: ${r.cola_id ?? '-'}</td>
                <td style="font-size:0.8rem;"><code>${escapeHTML(r.ip_origen || '-')}</code></td>
                <td style="font-size:0.78rem;color:#475569;max-width:260px;">${escapeHTML(detailStr.slice(0, 180))}</td>
            `;
            tbody.appendChild(tr);
        });
    } catch (err) {
        console.error('Error cargando auditoría Gateway:', err);
    }
}

function switchGatewaySubTab(tabName) {
    const valid = ['dispositivos', 'cola', 'auditoria'];
    const target = valid.includes(tabName) ? tabName : 'dispositivos';
    valid.forEach((name) => {
        const panel = document.getElementById(`admin-notif-gw-panel-${name}`);
        if (panel) panel.style.display = name === target ? 'block' : 'none';
    });
    document.querySelectorAll('.admin-notif-gw-subtab-btn').forEach((btn) => {
        const isActive = btn.getAttribute('data-gw-subtab') === target;
        btn.classList.toggle('active', isActive);
        btn.style.background = isActive ? '#2563eb' : '#f8fafc';
        btn.style.color = isActive ? '#ffffff' : '#334155';
        btn.style.borderColor = isActive ? '#2563eb' : '#cbd5e1';
    });
}

function bindGatewaySubTabButtons() {
    document.querySelectorAll('.admin-notif-gw-subtab-btn').forEach((btn) => {
        if (btn.dataset.gwBound === '1') return;
        btn.dataset.gwBound = '1';
        btn.addEventListener('click', () => {
            const tab = btn.getAttribute('data-gw-subtab');
            switchGatewaySubTab(tab);
        });
    });
}

async function loadNotificacionesGateway() {
    bindGatewaySubTabButtons();
    await Promise.all([
        loadGatewayDispositivos(),
        loadGatewayCola(),
        loadGatewayAuditoria()
    ]);
}

window.switchGatewaySubTab = switchGatewaySubTab;
window.loadNotificacionesGateway = loadNotificacionesGateway;
window.loadGatewayDispositivos = loadGatewayDispositivos;
window.loadGatewayCola = loadGatewayCola;
window.loadGatewayAuditoria = loadGatewayAuditoria;
