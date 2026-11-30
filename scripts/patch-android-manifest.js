/**
 * scripts/patch-android-manifest.js
 * 
 * Script para verificar y configurar los permisos de Android en AndroidManifest.xml:
 * - Verifica que `android.permission.INTERNET` ya esté proporcionado por Capacitor para no duplicarlo.
 * - Inyecta exclusivamente los permisos necesarios para Idealita (audio y micrófono):
 *     android.permission.RECORD_AUDIO
 *     android.permission.MODIFY_AUDIO_SETTINGS
 * - No modifica permisos si ya se encuentran presentes.
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');

const REQUIRED_PERMISSIONS = [
    'android.permission.RECORD_AUDIO',
    'android.permission.MODIFY_AUDIO_SETTINGS'
];

function patchAndroidManifest() {
    if (!fs.existsSync(MANIFEST_PATH)) {
        console.log(`[AndroidManifest] El archivo aún no existe en: ${MANIFEST_PATH}`);
        console.log('[AndroidManifest] Se aplicará automáticamente una vez que se inicialice la plataforma Android con Capacitor.');
        return;
    }

    let content = fs.readFileSync(MANIFEST_PATH, 'utf8');

    // 1. Verificar si INTERNET ya está declarado
    const hasInternet = content.includes('android.permission.INTERNET');
    if (hasInternet) {
        console.log('  ✓ android.permission.INTERNET ya proporcionado por Capacitor (no se duplica).');
    } else {
        console.log('  ⚠️ android.permission.INTERNET no encontrado en el manifiesto.');
    }

    // 2. Verificar o inyectar permisos requeridos
    let added = 0;
    for (const perm of REQUIRED_PERMISSIONS) {
        if (content.includes(perm)) {
            console.log(`  ✓ Permiso ya presente: ${perm}`);
        } else {
            const permTag = `    <uses-permission android:name="${perm}" />\n`;
            // Inyectar después del comentario <!-- Permissions --> o después de INTERNET
            if (content.includes('android.permission.INTERNET" />')) {
                content = content.replace(
                    'android.permission.INTERNET" />',
                    `android.permission.INTERNET" />\n${permTag.trimEnd()}`
                );
                added++;
                console.log(`  + Inyectado permiso: ${perm}`);
            } else if (content.includes('<!-- Permissions -->')) {
                content = content.replace(
                    '<!-- Permissions -->',
                    `<!-- Permissions -->\n${permTag.trimEnd()}`
                );
                added++;
                console.log(`  + Inyectado permiso: ${perm}`);
            } else {
                content = content.replace(
                    '<application',
                    `${permTag}<application`
                );
                added++;
                console.log(`  + Inyectado permiso antes de <application: ${perm}`);
            }
        }
    }

    if (added > 0) {
        fs.writeFileSync(MANIFEST_PATH, content, 'utf8');
        console.log(`[AndroidManifest] Se actualizaron ${added} permisos en AndroidManifest.xml exitosamente.`);
    } else {
        console.log('[AndroidManifest] Todos los permisos necesarios ya están correctamente configurados.');
    }
}

if (require.main === module) {
    patchAndroidManifest();
}

module.exports = { patchAndroidManifest };
