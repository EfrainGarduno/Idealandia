(function () {
    'use strict';

    if (typeof window.isCapacitorApp !== 'function' || !window.isCapacitorApp()) {
        return;
    }

    document.documentElement.classList.add('apk-mode');

    const apkStyles = document.createElement('link');
    apkStyles.rel = 'stylesheet';
    apkStyles.href = 'apk.css';
    document.head.appendChild(apkStyles);

    function findMenuLink(section) {
        return document.querySelector(
            '#sidebar a[data-section="' + section + '"]'
        );
    }

    function ensureGatewayMenuItems() {
        const menuList = document.getElementById('dynamic-menu-list');
        if (!menuList) return;

        const gatewayItems = [
            { id: 'apk-gateway-enroll-item', href: 'gateway-enroll.html', label: 'Enrolar Gateway', icon: 'fa-qrcode' },
            { id: 'apk-gateway-sms-item', href: 'gateway-sms.html', label: 'Gateway SMS', icon: 'fa-mobile-screen-button' }
        ];

        gatewayItems.forEach(function (item) {
            if (document.getElementById(item.id)) return;
            const li = document.createElement('li');
            const a = document.createElement('a');
            a.id = item.id;
            a.href = item.href;
            a.innerHTML = '<i class="fas ' + item.icon + '"></i> ' + item.label;
            li.appendChild(a);
            menuList.appendChild(li);
        });
    }

    function createNavigation() {
        if (document.getElementById('apk-bottom-nav')) return;

        const nav = document.createElement('nav');
        nav.id = 'apk-bottom-nav';
        nav.setAttribute('aria-label', 'Navegación principal');

        const items = [
            { id: 'inicio', label: 'Inicio', icon: 'fa-house', section: 'inicio' },
            { id: 'ideas', label: 'Ideas', icon: 'fa-lightbulb', section: 'ideas' },
            { id: 'chat', label: 'Idealita', icon: 'fa-comments', section: 'chat' },
            { id: 'gratis', label: 'Gratis', icon: 'fa-gift', section: 'gratis' },
            { id: 'mas', label: 'Más', icon: 'fa-bars', action: 'menu' }
        ];

        items.forEach(function (item) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'apk-nav-button';
            button.dataset.navId = item.id;
            button.setAttribute('aria-label', item.label);

            button.innerHTML =
                '<i class="fas ' + item.icon + '" aria-hidden="true"></i>' +
                '<span>' + item.label + '</span>';
             button.addEventListener('click', function (event) {
                if (item.action === 'menu') {
                    // Evitar que el detector global cierre el menú inmediatamente.
                    event.stopPropagation();

                    const sidebar = document.getElementById('sidebar');
                    const overlay = document.getElementById('sidebar-overlay');

                    if (!sidebar) return;

                    const isOpen = sidebar.classList.contains('sidebar-open');

                    sidebar.classList.toggle('sidebar-open', !isOpen);

                    if (overlay) {
                        overlay.classList.toggle('active', !isOpen);
                    }

                    return;
                }

                const link = findMenuLink(item.section);

                if (link) {
                    link.click();
                }
            });

            nav.appendChild(button);
        });

        document.body.appendChild(nav);
        updateNavigation();

        const menuList = document.getElementById('dynamic-menu-list');

        if (menuList && typeof MutationObserver !== 'undefined') {
            const observer = new MutationObserver(updateNavigation);
            observer.observe(menuList, {
                childList: true,
                subtree: true,
                attributes: true
            });
        }

        document.addEventListener('click', function () {
            window.requestAnimationFrame(updateActiveNavigation);
        });

        updateActiveNavigation();
        document.body.classList.add('apk-navigation-ready');
    }

    function updateNavigation() {
        ensureGatewayMenuItems();
        const nav = document.getElementById('apk-bottom-nav');
        if (!nav) return;

        ['inicio', 'ideas', 'chat', 'gratis'].forEach(function (section) {
            const button = nav.querySelector('[data-nav-id="' + section + '"]');
            if (!button) return;

            const link = findMenuLink(section);

            // Inicio y Chat también pueden existir fuera del menú dinámico.
            button.hidden = !link;
        });

        updateActiveNavigation();
    }

    function updateActiveNavigation() {
        const nav = document.getElementById('apk-bottom-nav');
        if (!nav) return;

        const activeSection = Array.from(
            document.querySelectorAll('.content-section')
        ).find(function (section) {
            return getComputedStyle(section).display !== 'none';
        });

        const activeId = activeSection ? activeSection.id : 'inicio';

        nav.querySelectorAll('.apk-nav-button').forEach(function (button) {
            const isActive = button.dataset.navId === activeId;

            button.classList.toggle('active', isActive);

            if (isActive) {
                button.setAttribute('aria-current', 'page');
            } else {
                button.removeAttribute('aria-current');
            }
        });
    }

    function initialize() {
        if (!document.body) return;
        createNavigation();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize, { once: true });
    } else {
        initialize();
    }
})();