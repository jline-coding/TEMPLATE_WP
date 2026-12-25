import './tools/each-site.js'; // first: with "sites", runs this command for every site
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, mkdirSync, createWriteStream, rmSync, renameSync, unlinkSync, readFileSync } from 'fs';
import { get } from 'https';
import { createHash } from 'crypto';
import AdmZip from 'adm-zip';
import { ensureRootBridgeFiles } from './wp-bridge.js';
import { currentConfig } from './site-config.js';
import { loadSiteLayout } from './site-layout.js';
import { parentTheme } from './verify-output.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

function resolveSourceFolder() {
  const config = currentConfig();
  return (config.source_folder && config.source_folder.trim()) || 'public';
}

const SOURCE_FOLDER_NAME = resolveSourceFolder();
const LAYOUT = loadSiteLayout();
const FOLDER_WP = LAYOUT.folderWp;
const PUBLIC_DIR = resolve(ROOT, SOURCE_FOLDER_NAME);
const WP_DIR = FOLDER_WP ? resolve(PUBLIC_DIR, FOLDER_WP) : PUBLIC_DIR;
/** Optional "wp_version" in deploy-config.json pins the WordPress release ("latest" or empty = newest). */
function resolveConfiguredVersion() {
  const raw = String(currentConfig().wp_version ?? '').trim();
  if (!raw || raw.toLowerCase() === 'latest') return null;
  if (!/^\d+\.\d+(\.\d+)?$/.test(raw)) {
    console.warn(`⚠️ Ignoring wp_version "${raw}" in deploy-config.json (expected a version such as 6.7.1). Using the latest release.`);
    return null;
  }
  return raw;
}

const versionArg = process.argv.find(arg => arg.startsWith('--version='));
const version = versionArg ? versionArg.split('=')[1] : resolveConfiguredVersion();

const WP_DOWNLOAD_URL = version 
    ? `https://ja.wordpress.org/wordpress-${version}-ja.zip`
    : 'https://ja.wordpress.org/latest-ja.zip';

// With "sites", each-site.js gives a temporary folder where the archive stays for the next site.
const SHARED_ZIP_DIR = process.env.WP_ZIP_DIR;
const WP_ZIP_PATH = resolve(SHARED_ZIP_DIR || ROOT, version ? `wordpress-${version}-ja.zip` : 'latest-ja.zip');

function ensureDir(dir) {
    if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
    }
}

function downloadOnce(url, dest) {
    return new Promise((resolve, reject) => {
        const options = {
            headers: {
                'User-Agent': 'Mozilla/5.0 (WordPress Theme Builder CI)',
                'Accept': '*/*',
            },
        };
        const parsedUrl = new URL(url);
        options.hostname = parsedUrl.hostname;
        options.path = parsedUrl.pathname + parsedUrl.search;

        const file = createWriteStream(dest);
        const fail = (err) => {
            file.close();
            try { unlinkSync(dest); } catch { /* ignore */ }
            reject(err);
        };
        get(options, (response) => {
            response.on('error', fail); // the connection was lost during the download
            if (response.statusCode === 301 || response.statusCode === 302) {
                file.close();
                return downloadOnce(new URL(response.headers.location, url).href, dest).then(resolve).catch(reject);
            }
            if (response.statusCode !== 200) {
                file.close();
                try { unlinkSync(dest); } catch { /* ignore */ }
                return reject(new Error(`HTTP ${response.statusCode}`));
            }
            response.pipe(file);
            file.on('finish', () => {
                file.close(resolve);
            });
        }).on('error', fail);
    });
}

async function downloadFile(url, dest, maxRetries = 3) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            await downloadOnce(url, dest);
            return;
        } catch (err) {
            // Lost connections and busy servers are retried; an answer such as 404 is final.
            const isRetryable = !/^HTTP \d+$/.test(err.message) || /^HTTP (429|5\d\d)$/.test(err.message);
            if (!isRetryable || attempt === maxRetries) {
                throw new Error(`Failed to get '${url}' (${err.message}) after ${attempt} attempt(s)`);
            }
            const delay = attempt * 5;
            console.log(`   ⚠️ Attempt ${attempt} failed (${err.message}). Retrying in ${delay}s...`);
            await new Promise(r => setTimeout(r, delay * 1000));
        }
    }
}

/** Fetches a small text resource; resolves null when it is unavailable. */
function fetchText(url) {
    return new Promise((resolveText) => {
        const parsedUrl = new URL(url);
        get({ hostname: parsedUrl.hostname, path: parsedUrl.pathname + parsedUrl.search, headers: { 'User-Agent': 'Mozilla/5.0' } }, (response) => {
            if (response.statusCode === 301 || response.statusCode === 302) {
                response.resume();
                return fetchText(response.headers.location).then(resolveText);
            }
            if (response.statusCode !== 200) { response.resume(); return resolveText(null); }
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => { body += chunk; });
            response.on('end', () => resolveText(body));
        }).on('error', () => resolveText(null));
    });
}

/**
 * Compares the archive with the SHA-1 checksum published next to it.
 * A missing checksum only warns; a mismatch stops the install.
 */
async function verifyChecksum(url, zipPath) {
    const published = await fetchText(`${url}.sha1`);
    const expected = published ? published.trim().split(/\s+/)[0].toLowerCase() : '';
    if (!/^[0-9a-f]{40}$/.test(expected)) {
        console.warn('   ⚠️ No SHA-1 checksum was published for this archive; skipping the integrity check.');
        return;
    }
    const actual = createHash('sha1').update(readFileSync(zipPath)).digest('hex');
    if (actual !== expected) {
        try { unlinkSync(zipPath); } catch { /* ignore */ }
        throw new Error(`Checksum mismatch for ${url} (expected ${expected}, got ${actual}). The download was removed; run the command again.`);
    }
    console.log('   ✓ SHA-1 checksum verified');
}

async function main() {
    console.log('╔══════════════════════════════════════╗');
    console.log('║    WordPress (JA) Downloader         ║');
    console.log('╚══════════════════════════════════════╝\n');

    try {
        if (!existsSync(WP_DIR)) {
            ensureDir(WP_DIR);
        }

        const displayPath = FOLDER_WP ? `${SOURCE_FOLDER_NAME}/${FOLDER_WP}` : `${SOURCE_FOLDER_NAME}/`;

        // Check if WP already exists in target directory
        if (existsSync(join(WP_DIR, 'wp-config-sample.php'))) {
            console.log(`➜ WordPress appears to be already installed in ${displayPath} directory.`);
            if (FOLDER_WP) {
                ensureRootBridgeFiles(PUBLIC_DIR, FOLDER_WP);
            }
            console.log(`➜ Skipping download. If you want to reinstall, delete the ${displayPath} folder first.\n`);
            return;
        }

        // Auto-migration: if WP existed in root public/ but folder_wp is now configured
        if (FOLDER_WP && existsSync(join(PUBLIC_DIR, 'wp-config-sample.php'))) {
            console.log(`➜ Detected existing WordPress installation in ${SOURCE_FOLDER_NAME}/ root.`);
            console.log(`➜ Migrating WordPress files to ${displayPath}...`);
            ensureDir(WP_DIR);
            const fs = await import('fs');
            const entries = fs.readdirSync(PUBLIC_DIR);
            const wpItems = new Set([
                'wp-admin', 'wp-includes', 'wp-content',
                'index.php', 'wp-activate.php', 'wp-blog-header.php',
                'wp-comments-post.php', 'wp-config-sample.php', 'wp-config.php',
                'wp-cron.php', 'wp-links-opml.php', 'wp-load.php',
                'wp-login.php', 'wp-mail.php', 'wp-settings.php',
                'wp-signup.php', 'wp-trackback.php', 'xmlrpc.php',
                'license.txt', 'readme.html', '.htaccess'
            ]);
            let migratedCount = 0;
            for (const entry of entries) {
                if (entry === FOLDER_WP) continue;
                if (wpItems.has(entry) || entry.startsWith('wp-')) {
                    const srcPath = join(PUBLIC_DIR, entry);
                    const destPath = join(WP_DIR, entry);
                    try {
                        fs.renameSync(srcPath, destPath);
                    } catch {
                        if (fs.statSync(srcPath).isDirectory()) {
                            fs.cpSync(srcPath, destPath, { recursive: true });
                            fs.rmSync(srcPath, { recursive: true, force: true });
                        } else {
                            fs.copyFileSync(srcPath, destPath);
                            fs.unlinkSync(srcPath);
                        }
                    }
                    migratedCount++;
                }
            }
            console.log(`   ✓ Successfully migrated ${migratedCount} items to ${displayPath}\n`);
            if (FOLDER_WP) {
                ensureRootBridgeFiles(PUBLIC_DIR, FOLDER_WP);
            }
            return;
        }

        if (version) {
            console.log(`[1/3] Downloading WordPress (JA) version ${version} from: ${WP_DOWNLOAD_URL}...`);
        } else {
            console.log(`[1/3] Downloading latest WordPress (JA) from: ${WP_DOWNLOAD_URL}...`);
        }
        if (SHARED_ZIP_DIR && existsSync(WP_ZIP_PATH)) {
            console.log('   ✓ Using the archive downloaded for the previous site');
        } else {
            await downloadFile(WP_DOWNLOAD_URL, WP_ZIP_PATH);
            await verifyChecksum(WP_DOWNLOAD_URL, WP_ZIP_PATH);
            console.log(`   ✓ Download complete (${WP_ZIP_PATH})`);
        }

        console.log(`\n[2/3] Extracting zip file...`);
        const zip = new AdmZip(WP_ZIP_PATH);
        
        // Extract to a temporary folder first to handle the inner "wordpress" folder
        const tempExtractDir = resolve(ROOT, '.wp_temp');
        ensureDir(tempExtractDir);
        zip.extractAllTo(tempExtractDir, true);

        console.log(`\n[3/3] Moving files to ${displayPath}...`);
        // The zip contains a single 'wordpress' folder. We want its contents in WP_DIR
        const innerWpDir = join(tempExtractDir, 'wordpress');
        
        if (existsSync(innerWpDir)) {
             const fs = await import('fs');
             const entries = fs.readdirSync(innerWpDir);
             for(let entry of entries) {
                 const srcPath = join(innerWpDir, entry);
                 const destPath = join(WP_DIR, entry);
                 try {
                     // Try renaming first (fastest, same partition)
                     fs.renameSync(srcPath, destPath);
                 } catch {
                     // Fallback: copy + delete (cross-partition safe, e.g. Linux tmpfs)
                     if (fs.statSync(srcPath).isDirectory()) {
                         fs.cpSync(srcPath, destPath, { recursive: true });
                     } else {
                         fs.copyFileSync(srcPath, destPath);
                     }
                 }
             }
        }
        
        // Cleanup temporary files
        rmSync(tempExtractDir, { recursive: true, force: true });
        if (!SHARED_ZIP_DIR) rmSync(WP_ZIP_PATH, { force: true });

        // Remove default WordPress themes
        const themesDir = join(WP_DIR, 'wp-content', 'themes');
        if (existsSync(themesDir)) {
            const entries = await import('fs').then(fs => fs.readdirSync(themesDir, { withFileTypes: true }));
            let deletedCount = 0;
            for (let entry of entries) {
                if (entry.isDirectory()) {
                    rmSync(join(themesDir, entry.name), { recursive: true, force: true });
                    deletedCount++;
                }
            }
            if (deletedCount > 0) {
                console.log(`   ✓ Removed ${deletedCount} default themes to free up space.`);
            }
        }

        console.log(`\n   ✓ WordPress successfully extracted to ${WP_DIR}\n`);
        if (FOLDER_WP) {
            ensureRootBridgeFiles(PUBLIC_DIR, FOLDER_WP);
        }
    } catch (err) {
        console.error('\n❌ Error downloading or extracting WordPress:', err.message);
        process.exit(1);
    }
}

/**
 * A child theme does not work without its parent, and WordPress no longer ships the older
 * default themes: install the parent from wordpress.org when it is missing.
 */
async function installParentTheme() {
    const parent = parentTheme(resolve(ROOT, LAYOUT.themeSource));
    const themesDir = join(WP_DIR, 'wp-content', 'themes');
    if (!parent || existsSync(join(themesDir, parent))) return;
    const zipPath = resolve(ROOT, '.wp_temp', `${parent}.zip`);
    try {
        console.log(`➜ Child theme: downloading its parent "${parent}" from wordpress.org...`);
        ensureDir(dirname(zipPath));
        await downloadFile(`https://downloads.wordpress.org/theme/${parent}.zip`, zipPath);
        new AdmZip(zipPath).extractAllTo(themesDir, true);
        console.log(`   ✓ Parent theme installed: ${parent}\n`);
    } catch (err) {
        console.warn(`⚠️ Could not download the parent theme "${parent}" (${err.message}). Copy it into ${themesDir} yourself.\n`);
    } finally {
        rmSync(dirname(zipPath), { recursive: true, force: true });
    }
}

await main();
await installParentTheme();
