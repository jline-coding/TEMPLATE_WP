const fs = require('fs');
const path = require('path');
const ftp = require('basic-ftp');
const { execSync } = require('child_process');
const crypt = require('apache-crypt');
const crypto = require('crypto');
const { isRuntimeData, normalizeLineEndings, permissionPlan } = require('./mailformpro.cjs');
const { mergeHtaccess } = require('./htaccess-merge.cjs');

// Runtime folders some plugins write into (captcha images, caches, logs) are kept on the server.
const isPluginRuntimeData = (rel) => /(^|\/)(tmp|cache|logs|uploads|backups)(\/|$)/.test(rel);

// ─────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────

/**
 * HTTP GET with redirect support (http→https). "auth" ("user:password") is sent to the first host only.
 */
function httpGet(url, maxRedirects = 5, auth = '') {
    return new Promise((resolve, reject) => {
        const mod = require(url.startsWith('https') ? 'https' : 'http');
        const req = mod.get(url, { timeout: 120000, rejectUnauthorized: false, ...(auth ? { auth } : {}) }, (res) => {
            if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && maxRedirects > 0) {
                console.log(`   ↪️ Redirect → ${res.headers.location.split('?')[0]}`);
                const next = new URL(res.headers.location, url);
                return httpGet(next.href, maxRedirects - 1, next.hostname === new URL(url).hostname ? auth : '').then(resolve).catch(reject);
            }
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve({ status: res.statusCode, body: data.trim() }));
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Timeout (120s)')); });
    });
}

function walkDir(dir, baseDir = dir) {
    const results = [];
    if (!fs.existsSync(dir)) return results;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...walkDir(fullPath, baseDir));
        } else {
            results.push(path.relative(baseDir, fullPath).replace(/\\/g, '/'));
        }
    }
    return results;
}

function validateConfig(config) {
    const errors = [];
    if (!config.server || typeof config.server !== 'string') {
        errors.push('Missing field "server" (string)');
    }
    if (!config.project_dir || typeof config.project_dir !== 'string') {
        errors.push('Missing field "project_dir" (string)');
    }
    if (!config.source_folder || typeof config.source_folder !== 'string') {
        errors.push('Missing field "source_folder" (string)');
    }
    // basic_auth is optional — not required
    return errors;
}



// ─────────────────────────────────────────────
// FTP Upload (recursive directory)
// ─────────────────────────────────────────────

async function uploadDirectory(client, localDir, remoteDir, ftpRoot) {
    const files = walkDir(localDir);
    let uploadCount = 0;

    for (const relPath of files) {
        const localFilePath = path.join(localDir, relPath);
        const remoteFilePath = `${remoteDir}/${relPath}`;

        const remoteFileDir = path.posix.dirname(remoteFilePath);
        await client.ensureDir(remoteFileDir);
        await client.cd(ftpRoot);

        await client.uploadFrom(localFilePath, remoteFilePath);
        uploadCount++;
        console.log(`   ⬆️ ${relPath}`);
    }

    console.log(`   📊 Total: ${uploadCount} files uploaded.`);
}

// ─────────────────────────────────────────────
// FTP Clean Empty Directories (recursive)
// ─────────────────────────────────────────────

async function removeEmptyDirsFTP(client, remoteDir, baseDir, ftpRoot) {
    await client.cd(ftpRoot);
    let list;
    try {
        list = await client.list(remoteDir);
    } catch {
        return;
    }

    for (const item of list) {
        if (item.isDirectory) {
            const subDir = `${remoteDir}/${item.name}`;
            await removeEmptyDirsFTP(client, subDir, baseDir, ftpRoot);
        }
    }

    // Do not delete the base directory (theme root) itself
    if (remoteDir === baseDir) return;

    try {
        await client.cd(ftpRoot);
        const currentList = await client.list(remoteDir);
        if (currentList.length === 0) {
            console.log(`   🗑️ Deleting empty directory on server: ${remoteDir}`);
            await client.removeDir(remoteDir);
        }
    } catch (err) {
        // ignore
    }
}

// ─────────────────────────────────────────────
// FTP Purge Stale Files and Folders (recursive comparison with local)
// ─────────────────────────────────────────────

async function purgeStaleRemoteFilesFTP(client, localThemeDir, remoteThemeDir, ftpRoot, isProtected = isRuntimeData) {
    console.log('   🧹 Cleaning up stale files/directories on the FTP server...');

    // 1. Collect all local files and directories
    const localFiles = new Set();
    const localDirs = new Set();

    function walkLocal(dir) {
        if (!fs.existsSync(dir)) return;
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            const rel = path.relative(localThemeDir, fullPath).replace(/\\/g, '/');
            if (entry.isDirectory()) {
                localDirs.add(rel);
                walkLocal(fullPath);
            } else {
                localFiles.add(rel);
            }
        }
    }
    walkLocal(localThemeDir);

    // 2. Compare and delete files/directories missing locally
    async function scanAndPurge(remoteDir) {
        await client.cd(ftpRoot);
        let list;
        try {
            list = await client.list(remoteDir);
        } catch {
            return;
        }

        for (const item of list) {
            const remoteItemPath = `${remoteDir}/${item.name}`;
            // Compute the relative path with slice to avoid cross-platform path.relative issues
            const relPath = remoteItemPath.slice(remoteThemeDir.length + 1).replace(/\\/g, '/');
            // Server-side runtime data (form logs, uploads, plugin caches) is never purged.
            if (isProtected(relPath)) continue;

            if (item.isDirectory) {
                // Recurse into subdirectories first
                await scanAndPurge(remoteItemPath);

                // Once children are clean, check whether this directory exists locally
                if (!localDirs.has(relPath)) {
                    try {
                        await client.cd(ftpRoot);
                        const subList = await client.list(remoteItemPath);
                        if (subList.length === 0) {
                            console.log(`   🗑️ Deleting stale directory on server: ${relPath}`);
                            await client.removeDir(remoteItemPath);
                        }
                    } catch {}
                }
            } else if (item.isFile) {
                // Delete files that do not exist locally
                if (!localFiles.has(relPath)) {
                    try {
                        await client.cd(ftpRoot);
                        await client.remove(remoteItemPath);
                        console.log(`   🗑️ Deleting stale file on server: ${relPath}`);
                    } catch {}
                }
            }
        }
    }

    await scanAndPurge(remoteThemeDir);
}

// ─────────────────────────────────────────────
// FTP Connection with Retry
// ─────────────────────────────────────────────

async function connectWithRetry(client, serverInfo, maxRetries = 3) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            console.log(`🔗 Connecting to FTP (attempt ${attempt}/${maxRetries})...`);
            await client.access({
                host: serverInfo.host,
                user: serverInfo.user,
                password: serverInfo.pass,
                secure: serverInfo.secure !== undefined ? serverInfo.secure : false,
            });
            console.log(`✅ FTP connected: ${serverInfo.host}`);
            return;
        } catch (err) {
            console.error(`⚠️ Attempt ${attempt} failed: ${err.message}`);
            if (attempt === maxRetries) {
                throw new Error(`Could not connect to FTP after ${maxRetries} attempts: ${err.message}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 3000));
        }
    }
}

// ─────────────────────────────────────────────
// Universal Server Web Path & Site URL Resolver
// ─────────────────────────────────────────────

/**
 * Resolve the web path and site URL from the server info.
 * Supports all server types: cPanel, Plesk, XServer, DirectAdmin, Apache, Nginx, IIS, chrooted FTP, etc.
 */
function resolveServerPaths(serverInfo) {
    const rawFtpDir = (serverInfo.ftp_dir || '').replace(/\\/g, '/');
    const rawRootPath = (serverInfo.root_path || '').replace(/\\/g, '/');

    // 1. Secret sets url or site_url explicitly (highest priority)
    const explicitUrl = serverInfo.url || serverInfo.site_url;
    if (explicitUrl && explicitUrl.trim() !== '') {
        const cleanUrl = explicitUrl.trim().replace(/\/+$/, '');
        let explicitPath = '';
        try {
            const parsed = new URL(cleanUrl);
            explicitPath = parsed.pathname.replace(/\/+$/, '');
        } catch {}
        return {
            siteUrl: cleanUrl,
            webPath: explicitPath,
            extraSubPath: explicitPath.replace(/^\/+|\/+$/g, ''),
        };
    }

    // 2. Secret sets web_path explicitly (e.g. "/client" or "")
    if (serverInfo.web_path !== undefined) {
        const cleanPath = String(serverInfo.web_path).trim().replace(/^\/+|\/+$/g, '');
        const webPath = cleanPath ? '/' + cleanPath : '';
        const protocol = serverInfo.protocol || (serverInfo.secure ? 'https://' : 'http://');
        const host = (serverInfo.host || '').replace(/\/+$/, '');
        return {
            siteUrl: `${protocol}${host}${webPath}`,
            webPath,
            extraSubPath: cleanPath,
        };
    }

    // 3. Scan the standard docroots used by most systems & hosts:
    // - public_html (cPanel, XServer, DirectAdmin)
    // - httpdocs (Plesk)
    // - htdocs (XAMPP, Apache, StarServer, Hetzner)
    // - www (Sakura Internet, Gentoo, openSUSE)
    // - html (Ubuntu/Debian /var/www/html)
    // - public / web (Laravel / custom hosting)
    const WEB_ROOT_MARKERS = [
        'public_html',
        'httpdocs',
        'htdocs',
        'public',
        'www',
        'html',
        'web',
    ];

    let webPath = '';
    let foundMarker = false;

    // Look in ftp_dir first
    for (const marker of WEB_ROOT_MARKERS) {
        const regex = new RegExp(`/(?:${marker})(?:/|$)(.*)`, 'i');
        const match = rawFtpDir.match(regex);
        if (match) {
            webPath = match[1] ? '/' + match[1].replace(/^\/+|\/+$/g, '') : '';
            foundMarker = true;
            break;
        }
    }

    // If ftp_dir has no marker, search root_path
    if (!foundMarker && rawRootPath) {
        for (const marker of WEB_ROOT_MARKERS) {
            const regex = new RegExp(`/(?:${marker})(?:/|$)(.*)`, 'i');
            const match = rawRootPath.match(regex);
            if (match) {
                webPath = match[1] ? '/' + match[1].replace(/^\/+|\/+$/g, '') : '';
                foundMarker = true;
                break;
            }
        }
    }

    // 4. If no marker is found:
    // The FTP account is CHROOTed directly into the web root (common for Plesk / cPanel secondary users)
    // Then ftp_dir itself is the relative web subpath (e.g. ftp_dir = "/client" or "/")
    if (!foundMarker) {
        const cleanFtp = rawFtpDir.replace(/^\/+|\/+$/g, '');
        webPath = cleanFtp ? '/' + cleanFtp : '';
    }

    webPath = webPath.replace(/\/+$/, '');
    const extraSubPath = webPath.replace(/^\/+|\/+$/g, '');
    const protocol = serverInfo.protocol || (serverInfo.secure ? 'https://' : 'http://');
    const host = (serverInfo.host || '').replace(/\/+$/, '');
    const siteUrl = `${protocol}${host}${webPath}`;

    return { siteUrl, webPath, extraSubPath };
}

// ─────────────────────────────────────────────
// WordPress-specific helpers
// ─────────────────────────────────────────────

/**
 * Map changed files in src/ to their paths in public/.
 * Returns the list of files to upload from the build output.
 */
function mapSrcChangesToTheme(diffLines, sourceFolder, themeName, themeSource = 'src') {
    const prefix = `${themeSource}/`;
    const themeOutputDir = path.join(sourceFolder, 'wp-content', 'themes', themeName);
    const result = { upload: [], delete: [], scssChanged: false };

    for (const line of diffLines) {
        const parts = line.split(/\t/);
        const status = parts[0].charAt(0);
        let srcPath = '';

        if (status === 'R') {
            // Renamed: delete the old file, upload the new one
            const oldSrc = parts[1];
            const newSrc = parts[2];

            if (oldSrc.startsWith(prefix)) {
                const oldRel = oldSrc.substring(prefix.length); // Strip 'src/'
                result.delete.push(oldRel);
            }
            srcPath = newSrc;
        } else {
            srcPath = parts[1];
        }

        if (!srcPath || !srcPath.startsWith(prefix)) continue;

        const srcRel = srcPath.substring(prefix.length); // Strip 'src/'

        // Check if SCSS changed → all CSS must be uploaded
        if (srcRel.startsWith('assets/scss/') || srcRel.endsWith('.scss')) {
            result.scssChanged = true;
        }

        if (status === 'D') {
            // File deleted
            let delPath = srcRel;
            // Image JPG/PNG → also delete the matching .webp file (with "use_webp": false there is none)
            if (/\.(jpg|jpeg|png)$/i.test(delPath) && delPath.startsWith('assets/images/')) {
                result.delete.push(delPath);
                delPath = delPath.replace(/\.(jpg|jpeg|png)$/i, '.webp');
            }
            // SCSS → delete the matching CSS (if it is an entry file)
            if (delPath.startsWith('assets/scss/') && !path.basename(delPath).startsWith('_')) {
                delPath = delPath.replace('assets/scss/', 'assets/css/').replace(/\.scss$/, '.css');
            }
            result.delete.push(delPath);
        } else if (status === 'A' || status === 'M') {
            // File added/modified → find the matching file in the build output
            let outRel = srcRel;

            // SCSS → CSS (handled separately when scssChanged)
            if (srcRel.startsWith('assets/scss/')) continue;

            // Image JPG/PNG → WebP (with "use_webp": false the image itself is in the build)
            if (/\.(jpg|jpeg|png)$/i.test(outRel) && outRel.startsWith('assets/images/')) {
                const webp = outRel.replace(/\.(jpg|jpeg|png)$/i, '.webp');
                if (fs.existsSync(path.join(themeOutputDir, webp))) outRel = webp;
            }

            const outFile = path.join(themeOutputDir, outRel);
            if (fs.existsSync(outFile)) {
                result.upload.push({ local: outFile, remote: outRel });
            }
        }
    }

    // If SCSS changed → upload all CSS files (safest)
    if (result.scssChanged) {
        const cssDir = path.join(themeOutputDir, 'assets', 'css');
        if (fs.existsSync(cssDir)) {
            const cssFiles = walkDir(cssDir, cssDir);
            for (const cssRel of cssFiles) {
                const local = path.join(cssDir, cssRel);
                result.upload.push({ local, remote: `assets/css/${cssRel}` });
            }
        }
    }

    return result;
}

// ─────────────────────────────────────────────
// Main Deploy Logic
// ─────────────────────────────────────────────

/** Downloads an existing remote .htaccess (if any) and merges the managed sections into it. */
async function mergeWithServer(client, ftpRoot, remotePath, authBody, wpRules) {
    let existing = '';
    try {
        await client.cd(ftpRoot);
        await client.downloadTo('/tmp/.htaccess_server', remotePath);
        existing = fs.readFileSync('/tmp/.htaccess_server', 'utf8');
    } catch { /* no .htaccess on the server yet */ }
    await client.cd(ftpRoot);
    return mergeHtaccess(existing, authBody, wpRules);
}

/**
 * Applies the Mailform Pro permission plan with SITE CHMOD (the FTP user owns the files).
 * Returns the paths that could not be changed.
 */
async function applyMailformproPermissions(client, ftpRoot, localDir, remoteDir, mode) {
    const plan = permissionPlan(localDir, mode);
    const failed = [];
    for (const { rel, mode: octal } of plan) {
        try {
            await client.cd(ftpRoot);
            await client.send(`SITE CHMOD ${octal} ${remoteDir}/${rel}`);
        } catch (err) {
            failed.push({ rel, octal, reason: err.message });
        }
    }
    return { total: plan.length, failed };
}

/**
 * html_wp: uploads the built files outside WordPress. Nothing is deleted on the server.
 * Only files changed since the last deploy are sent; everything when that is unknown.
 */
async function uploadSiteFiles(client, { localDir, files, changed, targetDir, ftpRoot }) {
    const uploads = changed || files;
    console.log('');
    console.log(`🗂️ Site files outside WordPress: uploading ${uploads.length} of ${files.length} (${changed ? 'changed since the last deploy' : 'full upload'})...`);
    const readyDirs = new Set();
    for (const rel of uploads) {
        const remoteFile = `${targetDir}/${rel}`;
        const remoteDir = path.posix.dirname(remoteFile);
        if (!readyDirs.has(remoteDir)) {
            await client.cd(ftpRoot);
            await client.ensureDir(remoteDir);
            await client.cd(ftpRoot);
            readyDirs.add(remoteDir);
        }
        await client.uploadFrom(path.join(localDir, rel), remoteFile);
        console.log(`   ⬆️ ${rel}`);
    }
    console.log('✅ Site files uploaded (never deleted on the server).');
}

async function runDeploy() {
    // ─── Determine environment ───
    const envName = process.env.DEPLOY_ENV || 'test';

    console.log('');
    console.log('╔══════════════════════════════════════════════╗');
    console.log(`║   🚀 WP DEPLOY [${envName.toUpperCase()}]`.padEnd(47) + '║');
    console.log('╚══════════════════════════════════════════════╝');
    console.log('');

    // ─── Read & validate config ───
    if (!fs.existsSync('deploy-config.json')) {
        console.error('❌ ERROR: deploy-config.json not found!');
        process.exit(1);
    }

    // With "sites" in deploy-config.json, DEPLOY_SITE names the site to deploy, and project_dir and
    // source_folder already include its path ("my-project/recruit", "public/recruit").
    const siteConfig = await import('../../scripts/site-config.js');
    let fullConfig;
    try {
        fullConfig = siteConfig.deployConfig(process.cwd());
    } catch (err) {
        console.error(`❌ CONFIG ERROR: ${err.message}`);
        process.exit(1);
    }
    if (fullConfig.site) console.log(`🌐 Site: ${fullConfig.site.name}`);

    if (!fullConfig[envName]) {
        console.error(`❌ ERROR: No configuration for environment "${envName}" in deploy-config.json!`);
        console.error(`   Make sure a "${envName}" block exists with: server, project_dir, deploy_method`);
        process.exit(1);
    }

    const envConfig = fullConfig[envName];
    const rawFolderWp = (envConfig.folder_wp !== undefined) ? envConfig.folder_wp : fullConfig.folder_wp;
    const folderWp = (rawFolderWp && rawFolderWp !== false && rawFolderWp !== 'false' && String(rawFolderWp).trim() !== '')
        ? String(rawFolderWp).trim().replace(/^\/+|\/+$/g, '')
        : '';

    const config = {
        source_folder: (fullConfig.source_folder && fullConfig.source_folder.trim() !== '') ? fullConfig.source_folder.trim() : 'public',
        project_dir: envConfig.project_dir || fullConfig.project_dir,
        folder_wp: folderWp,
        server: envConfig.server,
        deploy_method: envConfig.deploy_method || 'ftp',
        basic_auth: envConfig.basic_auth || null,
        allow_purge: envConfig.allow_purge !== undefined ? envConfig.allow_purge : fullConfig.allow_purge,
        mailformpro_permissions: envConfig.mailformpro_permissions || fullConfig.mailformpro_permissions || 'standard',
    };

    const configErrors = validateConfig(config);
    if (configErrors.length > 0) {
        console.error(`❌ CONFIG ERROR [${envName}]:`);
        configErrors.forEach((e) => console.error(`   • ${e}`));
        process.exit(1);
    }

    // 🛡️ LAYER 1: PATH TRAVERSAL PROTECTION
    const isValidDir = /^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/.test(config.project_dir);
    if (!isValidDir) {
        console.error(`❌ FATAL: Project name "${config.project_dir}" IS INVALID!`);
        console.error(`   Allowed: letters, numbers, hyphens (-), underscores (_).`);
        process.exit(1);
    }

    if (config.folder_wp && !/^[a-zA-Z0-9_-]+$/.test(config.folder_wp)) {
        console.error(`❌ FATAL: folder_wp name "${config.folder_wp}" IS INVALID!`);
        console.error(`   Allowed: letters, numbers, hyphens (-), underscores (_).`);
        process.exit(1);
    }

    // ─── "site_mode": "html_wp" → src/<folder_wp>_theme/ is the theme, the rest of src/ goes next to WordPress ───
    const siteTool = await import('../../scripts/site-layout.js');
    let layout;
    try {
        layout = siteTool.resolveSiteLayout(fullConfig, { env: envName });
    } catch (err) {
        console.error(`❌ CONFIG ERROR [${envName}]: ${err.message}`);
        process.exit(1);
    }

    // ─── Check source folder ───
    if (config.source_folder.includes('..')) {
        console.error(`❌ FATAL: Source folder "${config.source_folder}" IS INVALID (contains ..)!`);
        process.exit(1);
    }
    if (fs.existsSync(config.source_folder)) {
        // CGI scripts with CRLF line endings fail on the server (500).
        const converted = normalizeLineEndings(config.source_folder);
        if (converted.length) console.log(`🔧 Converted ${converted.length} CGI/Perl file(s) to LF line endings.`);
    }
    if (!fs.existsSync(config.source_folder)) {
        console.error(`❌ ERROR: Source folder "${config.source_folder}" does not exist!`);
        process.exit(1);
    }

    // ─── Theme name === project name from config ───
    const themeName = (fullConfig.theme_name && fullConfig.theme_name.trim() !== "") 
        ? fullConfig.theme_name.trim() 
        : "original-theme";
    console.log(`🎨 Theme name from config: ${themeName} (deploying to: ${config.project_dir})`);

    // ─── Check server secret ───
    if (!process.env.SERVER_SECRET_JSON) {
        console.error(`❌ ERROR: No secret found for server [${config.server}].`);
        console.error(`   Create a GitHub Secret named "${config.server.toUpperCase()}_CONFIG" containing the FTP config JSON.`);
        process.exit(1);
    }

    const serverInfo = JSON.parse(process.env.SERVER_SECRET_JSON);
    const targetDir = `${serverInfo.ftp_dir}/${config.project_dir}`;
    const targetWpDir = config.folder_wp ? `${targetDir}/${config.folder_wp}` : targetDir;
    const sourceWpDir = config.folder_wp ? path.join(config.source_folder, config.folder_wp) : config.source_folder;
    const themeRemoteDir = `${targetWpDir}/wp-content/themes/${themeName}`;

    // Requirement 2: MetaDir fallback logic
    let remoteMetaDir = `${targetDir}/.deploy`;
    if (serverInfo.ftp_git && serverInfo.ftp_git.trim() !== '') {
        remoteMetaDir = `${serverInfo.ftp_git}/.deploy/${config.project_dir}`;
    }

    console.log('');
    console.log(`📋 Config [${envName.toUpperCase()}]:`);
    console.log(`   • Server: ${serverInfo.host}`);
    console.log(`   • FTP directory: ${targetDir}`);
    if (config.folder_wp) {
        console.log(`   • WP directory: ${targetWpDir} (${config.project_dir}/${config.folder_wp})`);
    }
    console.log(`   • Meta directory: ${remoteMetaDir}`);
    console.log(`   • Theme remote: ${themeRemoteDir}`);
    console.log(`   • Basic Auth: ${config.basic_auth ? '✅ Yes' : '❌ No'}`);
    console.log('');

    // ─── Connect to FTP ───
    const client = new ftp.Client();
    client.ftp.verbose = false;

    try {
        await connectWithRetry(client, serverInfo);

        const ftpRoot = await client.pwd();

        // 🛡️ LAYER 2: REPO LOCK (PREVENTS OVERWRITING THE WRONG ENVIRONMENT/PROJECT)
        let isFirstDeploy = false;
        let targetExists = false;
        try {
            await client.cd(targetDir);
            targetExists = true;
            const lockFileLocal = '/tmp/.repo_lock';
            
            try {
                await client.cd(ftpRoot);
                await client.downloadTo(lockFileLocal, `${remoteMetaDir}/.repo_lock`);
            } catch (errFallback) {
                await client.cd(ftpRoot);
                await client.downloadTo(lockFileLocal, `${targetDir}/.deploy/.repo_lock`);
            }
            
            const lockOwner = fs.readFileSync(lockFileLocal, 'utf8').trim();
            const expectedLock = `${process.env.GITHUB_REPO}:${envName}`;

            // Backward compatibility: allow old files that contain only "user/repo"
            if (lockOwner !== expectedLock && lockOwner !== process.env.GITHUB_REPO) {
                throw new Error(
                    `❌ SECURITY WARNING: Directory [${config.project_dir}] belongs to [${lockOwner}]. ` +
                    `Current: [${expectedLock}]. DEPLOY ABORTED TO PREVENT OVERWRITE!`
                );
            }
            console.log('✅ Ownership lock (.repo_lock) matches — safe.');
        } catch (err) {
            if (err.message && err.message.includes('SECURITY WARNING')) throw err;
            // With html_wp or "sites" the target is often an existing site: a first deploy would overwrite
            // its pages and WordPress core, so stop here (the SSH deploy always does).
            if (targetExists && (layout.site || fullConfig.site)) {
                throw new Error(
                    `❌ ABORTED: [${targetDir}] already exists on the server but its .repo_lock could not be read. Nothing was changed.\n` +
                    `   👉 If this site belongs to this repository, create ${remoteMetaDir}/.repo_lock containing: ${process.env.GITHUB_REPO}:${envName}`
                );
            }
            isFirstDeploy = true;
            console.log('ℹ️ First deploy detected (or repo_lock missing) — running full setup.');
        }

        // html_wp: index.php at the site root loads this folder, so WordPress must already be there.
        if (layout.site && !isFirstDeploy) {
            await client.cd(ftpRoot);
            const hasWordPress = await client.size(`${targetWpDir}/wp-load.php`).then(() => true, () => false);
            if (!hasWordPress) {
                throw new Error(
                    `❌ ABORTED: WordPress was not found in [${targetWpDir}]. Nothing was changed.\n` +
                    `   👉 If "folder_wp" was changed, use the name of the WordPress folder on the server.\n` +
                    `   👉 If the first upload was interrupted, remove [${targetDir}] on the server and deploy again.`
                );
            }
        }

        // ════════════════════════════════════════
        // .htpasswd (created only when basic_auth is set)
        // ════════════════════════════════════════
        const hasBasicAuth = !!(config.basic_auth && config.basic_auth.username && config.basic_auth.password);
        if (hasBasicAuth) {
            console.log('🔐 Updating .htpasswd...');
            const hashedPass = crypt(config.basic_auth.password);
            fs.writeFileSync('/tmp/.htpasswd', `${config.basic_auth.username}:${hashedPass}`);
            if (!isFirstDeploy) {
                await client.cd(ftpRoot);
                await client.uploadFrom('/tmp/.htpasswd', `${targetDir}/.htpasswd`);
            }
        } else {
            console.log('ℹ️ No basic_auth — skipping .htpasswd.');
        }

        // ════════════════════════════════════════
        // Get the commit SHA of the previous deploy (from the server)
        // ════════════════════════════════════════
        let lastDeployRef = 'HEAD~1'; // default fallback
        if (!isFirstDeploy) {
            try {
                await client.cd(ftpRoot);
                try {
                    await client.downloadTo('/tmp/.last_deploy_sha', `${remoteMetaDir}/.last_deploy_sha`);
                } catch(e) {
                    await client.downloadTo('/tmp/.last_deploy_sha', `${targetDir}/.deploy/.last_deploy_sha`);
                }
                const lastSha = fs.readFileSync('/tmp/.last_deploy_sha', 'utf8').trim();
                if (lastSha && /^[0-9a-f]{7,40}$/.test(lastSha)) {
                    lastDeployRef = lastSha;
                    console.log(`📌 Comparing with previous deploy: ${lastSha.substring(0, 7)}`);
                }
            } catch {
                console.log('📌 No deploy history found → comparing HEAD~1');
            }
        }

        // ─── Compute site URL (works with any web server / docroot) ───
        const { siteUrl, webPath, extraSubPath } = resolveServerPaths(serverInfo);
        console.log(`🌐 Web Site URL: ${siteUrl}`);
        if (extraSubPath) {
            console.log(`📂 Web Subpath: /${extraSubPath}`);
        }

        // ════════════════════════════════════════
        // MAINTENANCE MODE (.maintenance) BEFORE DEPLOY
        // ════════════════════════════════════════
        if (config.maintenance_mode !== false) {
            try {
                console.log('🚧 Enabling maintenance mode (.maintenance)...');
                await client.ensureDir(targetWpDir);
                await client.cd(ftpRoot);
                fs.writeFileSync('/tmp/.maintenance', '<?php $upgrading = time(); ?>');
                await client.uploadFrom('/tmp/.maintenance', `${targetWpDir}/.maintenance`);
            } catch (err) {
                console.log('ℹ️ Skipping maintenance mode (directory may not be fully set up).');
            }
        }

        // ════════════════════════════════════════
        // MODE 1: FIRST DEPLOY
        // Upload the full WP core + theme
        // ════════════════════════════════════════
        if (isFirstDeploy) {
            console.log('');
            console.log('━━━ FIRST DEPLOY: Upload WP + Theme + Security ━━━');

            await client.ensureDir(targetDir);
            await client.cd(ftpRoot);

            // 1. Create .repo_lock
            console.log(`🔒 Creating .repo_lock at ${remoteMetaDir}...`);
            await client.cd(ftpRoot);
            await client.ensureDir(remoteMetaDir);
            await client.cd(ftpRoot);
            fs.writeFileSync('/tmp/.repo_lock', `${process.env.GITHUB_REPO}:${envName}`);
            await client.uploadFrom('/tmp/.repo_lock', `${remoteMetaDir}/.repo_lock`);

            // 2. Upload .htpasswd (if basic_auth is set)
            if (hasBasicAuth) {
                await client.uploadFrom('/tmp/.htpasswd', `${targetDir}/.htpasswd`);
            }

            // 3. Upload WP + Theme (ZIP + PHP Extract)
            console.log('🚀 Uploading ZIP + extracting on server...');

            // 3a. Remove leftover themes from cache (keep only themeName + default twenty*)
            const themesBaseDir = path.join(sourceWpDir, 'wp-content', 'themes');
            if (fs.existsSync(themesBaseDir)) {
                const themeDirs = fs.readdirSync(themesBaseDir, { withFileTypes: true });
                for (const entry of themeDirs) {
                    if (!entry.isDirectory()) continue;
                    if (entry.name === themeName || entry.name.startsWith('twenty') || entry.name.startsWith('.')) continue;
                    const stalePath = path.join(themesBaseDir, entry.name);
                    console.log(`🧹 Removing leftover theme from cache: ${entry.name}`);
                    fs.rmSync(stalePath, { recursive: true, force: true });
                }
            }

            // 3b. Zip public/
            console.log('📦 Zipping directory...');
            execSync(`cd "${config.source_folder}" && zip -r /tmp/_deploy.zip . -x ".*"`, { stdio: 'pipe' });
            const zipSize = (fs.statSync('/tmp/_deploy.zip').size / 1024 / 1024).toFixed(1);
            console.log(`   📦 File zip: ${zipSize}MB`);

            // 3b. Upload zip qua FTP
            console.log('⬆️ Uploading zip to server...');
            await client.uploadFrom('/tmp/_deploy.zip', `${targetDir}/_deploy.zip`);
            console.log('   ✅ Zip upload complete!');

            // 3c. Create the PHP extract script (protected by a secret token)
            const token = crypto.randomBytes(32).toString('hex');
            const extractPhp = [
                '<?php',
                'error_reporting(0);',
                '// Auto-destruct after 60 seconds',
                'if (time() - filemtime(__FILE__) > 60) { @unlink("_deploy.zip"); @unlink(__FILE__); http_response_code(410); die("Expired"); }',
                `if (($_GET["t"] ?? "") !== "${token}") { http_response_code(403); die("Forbidden"); }`,
                '$zip = new ZipArchive;',
                'if ($zip->open("_deploy.zip") === TRUE) {',
                '    $zip->extractTo("./");',
                '    $zip->close();',
                '    $dir = __DIR__;',
                '    @unlink("_deploy.zip");',
                '    @unlink(__FILE__);',
                '    echo "OK:" . $dir;',
                '} else {',
                '    @unlink("_deploy.zip");',
                '    @unlink(__FILE__);',
                '    echo "FAIL";',
                '}',
            ].join('\n');
            fs.writeFileSync('/tmp/_extract.php', extractPhp);
            await client.uploadFrom('/tmp/_extract.php', `${targetDir}/_extract.php`);

            const extractUrl = `${siteUrl}/${config.project_dir}/_extract.php?t=${token}`;
            console.log(`🔧 Calling extract: ${siteUrl}/${config.project_dir}/_extract.php`);

            // 3e. Call over HTTP to extract
            let serverExtractedDir = '';
            try {
                // A site inside another one is already behind the Basic Auth of its parent
                const extractResult = await httpGet(extractUrl, 5, hasBasicAuth ? `${config.basic_auth.username}:${config.basic_auth.password}` : '');

                if (extractResult.body && extractResult.body.startsWith('OK')) {
                    console.log('✅ Extracted! (zip + script removed themselves)');
                    if (extractResult.body.includes(':')) {
                        serverExtractedDir = extractResult.body.split(':')[1].trim();
                        console.log(`   📍 Detected absolute server path: ${serverExtractedDir}`);
                    }
                } else {
                    throw new Error(`Server returned: ${extractResult.status} - ${extractResult.body}`);
                }
            } catch (extractErr) {
                console.error(`⚠️ Extract failed: ${extractErr.message}`);
                console.log('↩️ Fallback: delete zip/script + upload files one by one...');
                try { await client.remove(`${targetDir}/_deploy.zip`); } catch {}
                try { await client.remove(`${targetDir}/_extract.php`); } catch {}
                await uploadDirectory(client, config.source_folder, targetDir, ftpRoot);
            }

            // 4. Create a standard WordPress .htaccess (with Basic Auth if set) and the bridge index.php
            console.log('📝 Configuring .htaccess and index.php for the site...');

            // WordPress permalink rules cho root
            const wpRootRules = [
                '# BEGIN WordPress',
                '<IfModule mod_rewrite.c>',
                'RewriteEngine On',
                'RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]',
                ...(config.folder_wp ? [
                    '',
                    '# Preserve admin-ajax.php POST requests via internal rewrite',
                    `RewriteRule ^wp-admin/admin-ajax\\.php$ ${config.folder_wp}/wp-admin/admin-ajax.php [L]`,
                    '',
                    '# Admin & Login URLs must go to the WordPress subfolder',
                    `RewriteRule ^wp-admin/?(.*)$ ${config.folder_wp}/wp-admin/$1 [R=301,L]`,
                    `RewriteRule ^wp-login\\.php$ ${config.folder_wp}/wp-login.php [R=301,L]`,
                    '',
                ] : []),
                'RewriteRule ^index\\.php$ - [L]',
                'RewriteCond %{REQUEST_FILENAME} !-f',
                'RewriteCond %{REQUEST_FILENAME} !-d',
                'RewriteRule . index.php [L]',
                '</IfModule>',
                '# END WordPress',
            ].join('\n');

            let basicAuthBlock = '';
            let basicAuthBody = '';
            if (hasBasicAuth) {
                let authFilePath = '';
                if (serverExtractedDir) {
                    authFilePath = `${serverExtractedDir}/.htpasswd`;
                } else if (serverInfo.root_path) {
                    let baseRoot = serverInfo.root_path.replace(/\\/g, '/').replace(/\/+$/, '');
                    if (extraSubPath && !baseRoot.endsWith(extraSubPath)) {
                        authFilePath = `${baseRoot}/${extraSubPath}/${config.project_dir}/.htpasswd`;
                    } else {
                        authFilePath = `${baseRoot}/${config.project_dir}/.htpasswd`;
                    }
                } else {
                    authFilePath = `${targetDir}/.htpasswd`;
                }

                basicAuthBody = [
                    'AuthType Basic',
                    'AuthName "Restricted Area"',
                    `AuthUserFile ${authFilePath}`,
                    'Require valid-user',
                ].join('\n');
                basicAuthBlock = basicAuthBody;
            }

            if (config.folder_wp) {
                // WordPress permalink rules for a WP subfolder (relative rewrite, any directory depth)
                const wpSubRules = [
                    '# BEGIN WordPress',
                    '<IfModule mod_rewrite.c>',
                    'RewriteEngine On',
                    'RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]',
                    'RewriteRule ^index\\.php$ - [L]',
                    'RewriteCond %{REQUEST_FILENAME} !-f',
                    'RewriteCond %{REQUEST_FILENAME} !-d',
                    'RewriteRule . index.php [L]',
                    '</IfModule>',
                    '# END WordPress',
                ].join('\n');

                // a) targetWpDir/.htaccess cho WordPress subfolder
                try {
                    await client.ensureDir(targetWpDir);
                    fs.writeFileSync('/tmp/.htaccess_wp', await mergeWithServer(client, ftpRoot, `${targetWpDir}/.htaccess`, '', wpSubRules));
                    await client.uploadFrom('/tmp/.htaccess_wp', `${targetWpDir}/.htaccess`);
                    try { await client.send(`SITE CHMOD 644 ${targetWpDir}/.htaccess`); } catch {}
                    console.log(`   ✅ Updated WordPress .htaccess at ${targetWpDir}/.htaccess`);
                } catch (errWp) {
                    console.error(`   ⚠️ Could not create WP .htaccess: ${errWp.message}`);
                }

                // b) targetDir/.htaccess (root): Auth + WP Root rewrite rules
                const rootHtaccessContent = await mergeWithServer(client, ftpRoot, `${targetDir}/.htaccess`, basicAuthBody, wpRootRules);
                try {
                    fs.writeFileSync('/tmp/.htaccess_root', rootHtaccessContent);
                    await client.uploadFrom('/tmp/.htaccess_root', `${targetDir}/.htaccess`);
                    try { await client.send(`SITE CHMOD 644 ${targetDir}/.htaccess`); } catch {}
                    console.log(`   ✅ Updated root .htaccess (RewriteBase /) at ${targetDir}/.htaccess`);
                } catch (errRoot) {
                    console.error(`   ⚠️ Could not create root .htaccess: ${errRoot.message}`);
                }

                // c) targetDir/index.php (root): sync the root index.php from the build output
                const localIndexPhp = path.join(config.source_folder, 'index.php');
                if (fs.existsSync(localIndexPhp)) {
                    try {
                        await client.uploadFrom(localIndexPhp, `${targetDir}/index.php`);
                        try { await client.send(`SITE CHMOD 644 ${targetDir}/index.php`); } catch {}
                        console.log(`   ✅ Synced root index.php bridge → ${config.folder_wp}/wp-blog-header.php`);
                    } catch (errBridge) {
                        console.error(`   ⚠️ Could not upload bridge index.php: ${errBridge.message}`);
                    }
                }
            } else {
                const htaccessContent = await mergeWithServer(client, ftpRoot, `${targetDir}/.htaccess`, basicAuthBody, wpRootRules);

                // Check whether the server already has a .htaccess (from a previous WP install)
                try {
                    await client.downloadTo('/tmp/.htaccess_existing', `${targetDir}/.htaccess`);
                    const existingContent = fs.readFileSync('/tmp/.htaccess_existing', 'utf8');
                    // If the file is complete (auth + WP rules), keep it
                    if (existingContent === htaccessContent) {
                        console.log('   ℹ️ .htaccess is complete — kept as is.');
                    } else {
                        // Overwrite with the complete version
                        fs.writeFileSync('/tmp/.htaccess', htaccessContent);
                        await client.uploadFrom('/tmp/.htaccess', `${targetDir}/.htaccess`);
                        try { await client.send(`SITE CHMOD 644 ${targetDir}/.htaccess`); } catch {}
                        console.log('   ✅ Updated .htaccess (Auth + WP Permalinks).');
                    }
                } catch {
                    // No .htaccess on server → create a complete one
                    fs.writeFileSync('/tmp/.htaccess', htaccessContent);
                    await client.uploadFrom('/tmp/.htaccess', `${targetDir}/.htaccess`);
                    try { await client.send(`SITE CHMOD 644 ${targetDir}/.htaccess`); } catch {}
                    console.log('   ✅ Created new .htaccess (Auth + WP Permalinks).');
                }
            }

            console.log('');
            console.log('✅ First deploy complete!');
            console.log('');
            console.log('📝 NEXT STEPS (manual):');
            console.log('   1. FTP into the server → create wp-config.php (copy from wp-config-sample.php)');
            console.log('   2. Create a MySQL database on the hosting');
            console.log('   3. Open the URL in a browser → finish the WordPress installation');
        }

        // ════════════════════════════════════════
        // MODE 2: INCREMENTAL DEPLOY
        // Upload only changed theme files
        // ════════════════════════════════════════
        else {
            console.log('');
            console.log('━━━ UPDATE: Push only changed theme files ━━━');

            const themeLocalDir = path.join(sourceWpDir, 'wp-content', 'themes', themeName);
            await client.cd(ftpRoot);

            let diffOutput = '';
            try {
                const commitCount = execSync('git rev-list --count HEAD').toString().trim();
                if (parseInt(commitCount, 10) < 2) {
                    console.log('ℹ️ Only 1 commit — uploading the full theme...');
                    await uploadDirectory(client, themeLocalDir, themeRemoteDir, ftpRoot);
                    console.log('✅ Done!');
                } else if (layout.site && lastDeployRef === 'HEAD~1') {
                    // html_wp without deploy history (.repo_lock added by hand): the server theme is
                    // unknown, so send every theme file. Server-side form data stays protected below.
                    console.log('ℹ️ No deploy history — uploading the full theme...');
                    diffOutput = execSync(`git -c core.quotepath=off ls-files -- ${layout.themeSource}/`, { maxBuffer: 64 * 1024 * 1024 })
                        .toString().trim().split('\n').filter(Boolean).map((file) => `A\t${file}`).join('\n');
                } else {
                    // Diff on src/ — compared with the previous deploy
                    diffOutput = execSync(`git -c core.quotepath=off diff --name-status ${lastDeployRef} HEAD -- ${layout.themeSource}/`).toString().trim();
                }
            } catch (gitErr) {
                console.error(`⚠️ Git diff failed: ${gitErr.message}`);
                console.log('ℹ️ Fallback: uploading the full theme...');
                await uploadDirectory(client, themeLocalDir, themeRemoteDir, ftpRoot);
                console.log('✅ Done!');
            }

            if (!diffOutput) {
                console.log('ℹ️ No changes in src/ — checking other files...');

                // Check for changes in deploy-config, scripts, etc.
                const otherDiff = execSync(`git -c core.quotepath=off diff --name-status ${lastDeployRef} HEAD`).toString().trim();
                if (!otherDiff) {
                    console.log('ℹ️ No changes.');
                    // Still need to check plugins before returning
                }

                // If only config/scripts changed → no theme deploy needed
                const hasNonSrcChanges = otherDiff.split('\n').some(line => {
                    const filePath = line.split(/\t/)[1] || '';
                    return !filePath.startsWith(`${layout.themeSource}/`) &&
                           !filePath.startsWith('.github/') &&
                           !filePath.startsWith('scripts/') &&
                           filePath !== 'package.json' &&
                           filePath !== '.gitignore';
                });

                // Check whether plugins/ changed
                const hasPluginChanges = otherDiff.split('\n').some(line => {
                    const filePath = line.split(/\t/)[1] || '';
                    return filePath.startsWith('plugins/') || filePath.startsWith('dev_plugins/');
                });

                if (!hasNonSrcChanges && !hasPluginChanges) {
                    console.log('ℹ️ Only config/scripts changed — no theme deploy needed.');
                    return;
                }
            }

            // Map src/ changes → theme output
            const diffLines = diffOutput.split('\n').filter(Boolean);
            const changes = mapSrcChangesToTheme(diffLines, sourceWpDir, themeName, layout.themeSource);

            let uploadCount = 0;
            let deleteCount = 0;
            let skipCount = 0;

            // Upload changed files
            for (const item of changes.upload) {
                const remotePath = `${themeRemoteDir}/${item.remote}`;
                if (isRuntimeData(item.remote)) {
                    await client.cd(ftpRoot);
                    const exists = await client.size(remotePath).then(() => true, () => false);
                    if (exists) {
                        console.log(`   🛡️ Kept server data: ${item.remote}`);
                        skipCount++;
                        continue;
                    }
                }
                const remoteFileDir = path.posix.dirname(remotePath);
                await client.ensureDir(remoteFileDir);
                await client.cd(ftpRoot);
                await client.uploadFrom(item.local, remotePath);
                console.log(`   ⬆️ ${item.remote}`);
                uploadCount++;
            }

            // Delete removed files (theme only, protects WP core)
            if (config.allow_purge === false) {
                console.log('   ℹ️ allow_purge = false: skipping orphan file deletion (protects the target directory).');
                skipCount += changes.delete.length;
            } else {
                for (const delRel of changes.delete) {
                    if (isRuntimeData(delRel)) { skipCount++; continue; }
                    // 🛡️ LAYER 3: Delete only inside the theme directory
                    const remotePath = `${themeRemoteDir}/${delRel}`;
                    try {
                        await client.remove(remotePath);
                        console.log(`   🗑️ Deleted: ${delRel}`);
                        deleteCount++;
                    } catch {
                        // The file may not exist on the server
                    }
                }

                // Compare and remove all stale files/directories on the FTP server to match local
                try {
                    await purgeStaleRemoteFilesFTP(client, themeLocalDir, themeRemoteDir, ftpRoot);
                } catch (cleanErr) {
                    console.log(`   ℹ️ Could not clean up stale files/directories: ${cleanErr.message}`);
                }
            }

            if (changes.scssChanged) {
                console.log('   📝 SCSS changed → uploaded all CSS files.');
            }

            console.log('');
            console.log(`📊 Result: ${uploadCount} uploaded, ${deleteCount} deleted, ${skipCount} protected.`);
            console.log('✅ Theme update complete!');

            // ── Upload Plugins (only the ones in plugins/ and dev_plugins/) ──
            const pluginsLocalDir = path.join(sourceWpDir, 'wp-content', 'plugins');
            const pluginsRemoteDir = `${targetWpDir}/wp-content/plugins`;

            if (fs.existsSync(pluginsLocalDir)) {
                const { managedPlugins: listManaged } = await import('../../scripts/site-plugins.js');
                const managedPlugins = listManaged(fullConfig);

                if (managedPlugins.length > 0) {
                    console.log('');
                    console.log(`📦 Uploading plugins (${managedPlugins.length} managed)...`);

                    let pluginUploadCount = 0;
                    for (const pluginName of managedPlugins) {
                        const localPluginPath = path.join(pluginsLocalDir, pluginName);
                        const remotePluginPath = `${pluginsRemoteDir}/${pluginName}`;

                        if (!fs.existsSync(localPluginPath)) continue;

                        const stat = fs.statSync(localPluginPath);
                        if (stat.isDirectory()) {
                            await uploadDirectory(client, localPluginPath, remotePluginPath, ftpRoot);
                            if (config.allow_purge !== false) {
                                await purgeStaleRemoteFilesFTP(client, localPluginPath, remotePluginPath, ftpRoot, isPluginRuntimeData);
                            }
                        } else {
                            // Single file (e.g. hello.php)
                            const remoteFileDir = path.posix.dirname(remotePluginPath);
                            await client.ensureDir(remoteFileDir);
                            await client.cd(ftpRoot);
                            await client.uploadFrom(localPluginPath, remotePluginPath);
                            console.log(`   ⬆️ plugins/${pluginName}`);
                        }
                        pluginUploadCount++;
                    }
                    console.log(`✅ Uploaded ${pluginUploadCount} plugins!`);
                }
            }

            if (layout.site) {
                const lastSha = lastDeployRef === 'HEAD~1' ? '' : lastDeployRef;
                await uploadSiteFiles(client, {
                    localDir: config.source_folder,
                    files: siteTool.listSiteFiles(layout, { useScss: siteTool.usesScss(fullConfig) }).outputs,
                    changed: siteTool.changedSiteFiles(fullConfig, lastSha, { env: envName, useScss: siteTool.usesScss(fullConfig) }),
                    targetDir,
                    ftpRoot,
                });
            }
        }

        console.log('');
        // ════════════════════════════════════════
        // DISABLE MAINTENANCE MODE
        // ════════════════════════════════════════
        if (config.maintenance_mode !== false) {
            try {
                console.log('🚧 Disabling maintenance mode...');
                await client.cd(ftpRoot);
                await client.remove(`${targetWpDir}/.maintenance`);
            } catch { /* ignore */ }
        }

        // ════════════════════════════════════════
        // MAILFORM PRO - AUTO CHMOD (VIA PHP)
        // ════════════════════════════════════════
        console.log('');
        console.log(`🔧 Mailform Pro permissions (mode: ${config.mailformpro_permissions})...`);
        const themeLocalForMfp = path.join(sourceWpDir, 'wp-content', 'themes', themeName);
        const themeRemoteForMfp = `${targetWpDir}/wp-content/themes/${themeName}`;
        const mfpResult = await applyMailformproPermissions(client, ftpRoot, themeLocalForMfp, themeRemoteForMfp, config.mailformpro_permissions);
        if (mfpResult.total === 0) {
            console.log('   ℹ️ Mailform Pro is not used in this theme.');
        } else if (mfpResult.failed.length === 0) {
            console.log(`   ✅ Mailform Pro permissions applied (${mfpResult.total} paths).`);
        } else {
            for (const item of mfpResult.failed.slice(0, 10)) console.error(`   ❌ ${item.rel}: SITE CHMOD ${item.octal} failed (${item.reason})`);
            console.error(`   ❌ ${mfpResult.failed.length} of ${mfpResult.total} Mailform Pro path(s) could not be changed. Set them in the server file manager, or set mailformpro_permissions in deploy-config.json.`);
            process.exitCode = 1;
        }

        // ════════════════════════════════════════
        // HEALTH CHECK — Check the site after deploy
        // ════════════════════════════════════════
        console.log('');
        console.log('🏥 Health Check...');
        const healthUrl = `${siteUrl}/${config.project_dir}/`;
        try {
            const health = await httpGet(healthUrl);
            if (health.status >= 500) {
                console.error(`⚠️ WARNING: Site returned error ${health.status} after deploy!`);
                console.error(`   URL: ${healthUrl}`);
                console.error(`   Check: wp-config.php, database, file permissions.`);
            } else if (health.status === 401) {
                console.log(`✅ Site responded (401 — Basic Auth is active)`);
            } else if (health.status >= 200 && health.status < 400) {
                console.log(`✅ Site respond OK (${health.status})`);
            } else {
                console.log(`ℹ️ Site respond: ${health.status}`);
            }
        } catch (healthErr) {
            console.log(`ℹ️ Health check could not connect: ${healthErr.message}`);
            console.log(`   (Does not affect the deploy — possibly DNS/firewall)`);
        }

        // Save the current commit SHA on the server (so the next deploy compares accurately)
        try {
            const currentSha = execSync('git rev-parse HEAD').toString().trim();
            fs.writeFileSync('/tmp/.last_deploy_sha', currentSha);
            await client.cd(ftpRoot);
            await client.ensureDir(remoteMetaDir);
            await client.cd(ftpRoot);
            await client.uploadFrom('/tmp/.last_deploy_sha', `${remoteMetaDir}/.last_deploy_sha`);
            console.log(`📌 Saved deploy marker: ${currentSha.substring(0, 7)}`);
        } catch {
            console.log('⚠️ Could not save deploy marker (does not affect the deploy).');
        }
    } catch (error) {
        console.error('');
        console.error('╔══════════════════════════════════════╗');
        console.error('║         ❌ SYSTEM ERROR             ║');
        console.error('╚══════════════════════════════════════╝');
        console.error(error.message);
        process.exit(1);
    } finally {
        client.close();
        console.log('');
        console.log('🔌 FTP disconnected.');
    }
}

runDeploy();
