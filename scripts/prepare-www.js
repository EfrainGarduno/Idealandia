/**
 * scripts/prepare-www.js
 * 
 * Script reproducible para preparar el directorio `www/` requerido por Capacitor.
 * Solo incluye los recursos esenciales del frontend y excluye estrictamente
 * archivos de backend, secretos, tests, bases de datos y dependencias de servidor.
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const WWW_DIR = path.join(ROOT_DIR, 'www');

// Lista estricta de archivos raíz que componen el frontend
const ROOT_FILES = [
    'index.html',
    'styles.css',
    'universo_creativo.css',
    'favicon.svg',
    'admin.js',
    'pension.js',
    'motorFinanciero.js',
    'simuladorFinanciero.js',
    'universo_creativo.js',
    'audio-worklet-processor.js',
    'apk.css',
    'apk.js',
    'gateway-enroll.html',
    'gateway-enroll.js',
    'gateway-sms.html'
];

function ensureDir(dirPath) {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
}

function copyFileSafe(srcPath, destPath) {
    if (!fs.existsSync(srcPath)) {
        throw new Error(`Archivo de origen no encontrado: ${srcPath}`);
    }
    ensureDir(path.dirname(destPath));
    fs.copyFileSync(srcPath, destPath);
    console.log(`  ✓ Copiado: ${path.relative(ROOT_DIR, destPath)}`);
}

function copyDirRecursive(srcDir, destDir) {
    if (!fs.existsSync(srcDir)) {
        throw new Error(`Directorio de origen no encontrado: ${srcDir}`);
    }
    ensureDir(destDir);
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
        const srcPath = path.join(srcDir, entry.name);
        const destPath = path.join(destDir, entry.name);
        if (entry.isDirectory()) {
            copyDirRecursive(srcPath, destPath);
        } else if (entry.isFile()) {
            fs.copyFileSync(srcPath, destPath);
            console.log(`  ✓ Copiado: ${path.relative(ROOT_DIR, destPath)}`);
        }
    }
}

function verifyNoSecrets(dir) {
    const forbiddenPatterns = [
        /\.env(\.|$)/i,
        /server\.js$/i,
        /\.sql$/i,
        /test_.*\.js$/i,
        /visitas\.json$/i
    ];

    function scan(currentDir) {
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(currentDir, entry.name);
            const relPath = path.relative(WWW_DIR, fullPath);

            for (const pattern of forbiddenPatterns) {
                if (pattern.test(entry.name)) {
                    throw new Error(`VIOLACIÓN DE SEGURIDAD: Archivo no permitido encontrado en www: ${relPath}`);
                }
            }

            if (entry.isDirectory()) {
                scan(fullPath);
            } else if (entry.isFile()) {
                // Verificar que no contenga accidentalmente la cadena GEMINI_API_KEY asignada con valor real
                if (entry.name.endsWith('.js') || entry.name.endsWith('.html')) {
                    const content = fs.readFileSync(fullPath, 'utf8');
                    if (content.includes('AIzaSy')) {
                        throw new Error(`VIOLACIÓN DE SEGURIDAD: Posible clave de API de Google expuesta en: ${relPath}`);
                    }
                }
            }
        }
    }

    scan(dir);
}

function prepareWww() {
    console.log('=== Preparando directorio www para Capacitor ===');

    // 1. Limpiar o crear www/
    if (fs.existsSync(WWW_DIR)) {
        console.log('Limpiando directorio www anterior...');
        fs.rmSync(WWW_DIR, { recursive: true, force: true });
    }
    ensureDir(WWW_DIR);

    // 2. Copiar archivos raíz del frontend
    console.log('\nCopiando archivos principales del frontend:');
    for (const file of ROOT_FILES) {
        const src = path.join(ROOT_DIR, file);
        const dest = path.join(WWW_DIR, file);
        copyFileSafe(src, dest);
    }

    // 3. Copiar recursos multimedia (img/)
    console.log('\nCopiando recursos multimedia (img/):');
    copyDirRecursive(path.join(ROOT_DIR, 'img'), path.join(WWW_DIR, 'img'));

    // 4. Copiar modelo VRM de Idealita (public/models/idealita.vrm)
    console.log('\nCopiando modelo VRM de Idealita:');
    const vrmSrc = path.join(ROOT_DIR, 'public', 'models', 'idealita.vrm');
    const vrmDest = path.join(WWW_DIR, 'public', 'models', 'idealita.vrm');
    copyFileSafe(vrmSrc, vrmDest);

    // 5. Copiar libphonenumber-js minificado (vendor/libphonenumber-js/libphonenumber-js.min.js)
    console.log('\nCopiando librería vendor libphonenumber-js:');
    const libSrc = path.join(ROOT_DIR, 'node_modules', 'libphonenumber-js', 'bundle', 'libphonenumber-js.min.js');
    const libDest = path.join(WWW_DIR, 'vendor', 'libphonenumber-js', 'libphonenumber-js.min.js');
    copyFileSafe(libSrc, libDest);

    // 6. Copiar bundle oficial de Secure Storage (API pública)
    console.log('\nCopiando bundle oficial de Secure Storage:');
    const secureStorageSrc = path.join(ROOT_DIR, 'vendor', 'capacitor-secure-storage', 'capacitor-secure-storage.js');
    const secureStorageDest = path.join(WWW_DIR, 'vendor', 'capacitor-secure-storage', 'capacitor-secure-storage.js');
    copyFileSafe(secureStorageSrc, secureStorageDest);

    // 7. Verificación de seguridad
    console.log('\nEjecutando verificación de seguridad en www/...');
    verifyNoSecrets(WWW_DIR);

    console.log('\n=== Directorio www preparado exitosamente y libre de secretos ===');
}

if (require.main === module) {
    try {
        prepareWww();
    } catch (err) {
        console.error('\n❌ Error al preparar www:', err.message);
        process.exit(1);
    }
}

module.exports = { prepareWww };
