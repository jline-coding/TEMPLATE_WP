/**
 * link.js — Automatically create Symbolic Link to web server directory → public/
 *
 * Cross-platform: Windows (Laragon/XAMPP), macOS (MAMP/Valet), Linux (Apache)
 *
 * How it works:
 *   Windows: mklink /D  D:\laragon\www\[project_name]  →  [project_root]\public
 *   macOS/Linux: ln -s  [project_root]/public  /var/www/html/[project_name]
 */

import { resolve, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync, unlinkSync, symlinkSync } from 'fs';
import { execFileSync } from 'child_process';
import { platform } from 'os';
import dotenv from 'dotenv';
import { ensureRootBridgeFiles } from './wp-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
function resolveSourceFolder() {
  try {
    const configPath = resolve(ROOT, 'deploy-config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    if (config.source_folder && config.source_folder.trim() !== '') {
      return config.source_folder.trim();
    }
  } catch { /* fallback */ }
  return 'public';
}

function resolveFolderWp() {
  try {
    const configPath = resolve(ROOT, 'deploy-config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    const env = process.env.DEPLOY_ENV;
    const raw = (env && config[env] && config[env].folder_wp !== undefined)
      ? config[env].folder_wp
      : config.folder_wp;

    if (raw === undefined || raw === null || raw === false || raw === 'false') {
      return '';
    }
    const trimmed = String(raw).trim().replace(/^[\/\\]+|[\/\\]+$/g, '');
    if (trimmed.includes('..') || !/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
      return '';
    }
    return trimmed;
  } catch { /* fallback */ }
  return '';
}

const SOURCE_FOLDER_NAME = resolveSourceFolder();
const FOLDER_WP = resolveFolderWp();
const PUBLIC_DIR = resolve(ROOT, SOURCE_FOLDER_NAME);
const WP_DIR = FOLDER_WP ? resolve(PUBLIC_DIR, FOLDER_WP) : PUBLIC_DIR;

// Read project_dir from deploy-config.json to set local web root
function resolveProjectDir() {
  try {
    const config = JSON.parse(readFileSync(resolve(ROOT, 'deploy-config.json'), 'utf8'));
    const env = process.env.DEPLOY_ENV;
    if (env && config[env] && config[env].project_dir) return config[env].project_dir;
    if (config.test && config.test.project_dir) return config.test.project_dir;
    if (config.production && config.production.project_dir) return config.production.project_dir;
    if (config.project_dir) return config.project_dir;
  } catch { /* fallback */ }
  return basename(ROOT);
}
const PROJECT_DIR = resolveProjectDir();
if (typeof PROJECT_DIR !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(PROJECT_DIR)) {
  console.error('❌ Invalid project_dir. Use only letters, numbers, hyphens and underscores.');
  process.exit(1);
}
const IS_WIN = platform() === 'win32';

// Load .env file if it exists
dotenv.config({ path: resolve(ROOT, '.env') });

// ─────────────────────────────────────────────
// Detect web server directory: --www= arg > WEB_ROOT env > auto-detect
// ─────────────────────────────────────────────
function detectServerWww() {
  // --www= arg has the highest priority
  const wwwArg = process.argv.find(arg => arg.startsWith('--www='));
  if (wwwArg) return wwwArg.split('=')[1];

  // WEB_ROOT from .env
  if (process.env.WEB_ROOT) return process.env.WEB_ROOT;

  // Fallback: auto-detect theo OS
  if (IS_WIN) return 'D:\\laragon\\www';

  // macOS
  if (platform() === 'darwin') {
    if (existsSync('/Applications/MAMP/htdocs')) return '/Applications/MAMP/htdocs';
    const valetPath = resolve(process.env.HOME || '~', '.valet', 'Sites');
    if (existsSync(valetPath)) return valetPath;
    return '/var/www/html';
  }

  // Linux
  return '/var/www/html';
}

function detectProjectDomain() {
  // PROXY_URL from .env (adds http:// if missing)
  if (process.env.PROXY_URL) {
    let url = process.env.PROXY_URL.trim();
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      url = `http://${url}`;
    }
    return url.replace(/\/+$/, '');
  }

  // Fallback: project_dir.test (Laragon-style)
  if (IS_WIN) return `http://${PROJECT_DIR}.test`;
  return `http://localhost/${PROJECT_DIR}`;
}

const SERVER_WWW = detectServerWww();
const PROJECT_DOMAIN = detectProjectDomain();
const LINK_PATH = resolve(SERVER_WWW, PROJECT_DIR);
if (dirname(LINK_PATH) !== resolve(SERVER_WWW)) {
  console.error('❌ Invalid project_dir. Use only letters, numbers, hyphens and underscores.');
  process.exit(1);
}

// ─────────────────────────────────────────────
// Check write permissions for server directory (macOS/Linux)
// ─────────────────────────────────────────────
function hasWriteAccess() {
  try {
    const testFile = resolve(SERVER_WWW, '.link_test_' + Date.now());
    writeFileSync(testFile, '');
    unlinkSync(testFile);
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────
// macOS/Linux: Auto elevate via sudo
// ─────────────────────────────────────────────
function elevateUnix() {
  console.log('⚠ No write permission. Elevating via sudo...\n');

  try {
    // Recheck under sudo and unlink only a symbolic link. Never remove real data.
    const script = `set -eu
if [ -L "$2" ]; then
  unlink "$2"
elif [ -e "$2" ]; then
  echo "Refusing to replace an existing file or directory: $2" >&2
  exit 1
fi
ln -s "$1" "$2"`;
    execFileSync('sudo', ['sh', '-c', script, 'template-link', PUBLIC_DIR, LINK_PATH], { stdio: 'inherit' });

    console.log(`\n✓ Symlink created!`);
    console.log(`  Site Domain  : ${PROJECT_DOMAIN}/`);
    if (FOLDER_WP) {
      console.log(`  WP Admin     : ${PROJECT_DOMAIN}/${FOLDER_WP}/wp-admin/`);
    }
    console.log('');
  } catch {
    console.error('\n❌ Could not elevate permissions. Run manually:\n');
    console.error(`  sudo ln -s "${PUBLIC_DIR}" "${LINK_PATH}"\n`);
    console.error('Or specify a directory you can write to:');
    console.error(`  npm run link -- --www=/path/you/own\n`);
    process.exit(1);
  }
}

// ─────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────
console.log('╔══════════════════════════════════════════════╗');
console.log('║      Server Symlink Creator                  ║');
console.log('╚══════════════════════════════════════════════╝\n');

console.log(`  OS           : ${platform()}`);
console.log(`  WEB_ROOT     : ${SERVER_WWW}`);
console.log(`  Project Name : ${PROJECT_DIR}`);
if (FOLDER_WP) {
  console.log(`  WP Folder    : ${FOLDER_WP} (${PROJECT_DIR}/${FOLDER_WP})`);
}
console.log(`  Source       : ${PUBLIC_DIR}`);
console.log(`  Link         : ${LINK_PATH}`);
console.log(`  Site Domain  : ${PROJECT_DOMAIN}/`);
if (FOLDER_WP) {
  console.log(`  WP Admin     : ${PROJECT_DOMAIN}/${FOLDER_WP}/wp-admin/`);
}
console.log('');

// Check if WordPress exists
if (!existsSync(WP_DIR)) {
  const displayWpFolder = FOLDER_WP ? `${SOURCE_FOLDER_NAME}/${FOLDER_WP}` : `${SOURCE_FOLDER_NAME}`;
  console.log(`⚠ Directory ${displayWpFolder}/ does not exist. Run "npm run wp:download" first.\n`);
  process.exit(1);
}

// Ensure bridge files if folder_wp is configured
if (FOLDER_WP) {
  ensureRootBridgeFiles(PUBLIC_DIR, FOLDER_WP, { quiet: true });
}

// Check server directory
if (!existsSync(SERVER_WWW)) {
  console.error(`❌ Server directory not found: ${SERVER_WWW}`);
  if (!IS_WIN) {
    console.error(`   Create it: sudo mkdir -p ${SERVER_WWW}`);
  }
  console.error(`   Or adjust WEB_ROOT in the .env file\n`);
  process.exit(1);
}

// Existing files and directories belong to the user. Only links may be replaced.
let existingLink = false;
try {
  const stats = lstatSync(LINK_PATH);
  if (!stats.isSymbolicLink()) {
    console.error(`❌ Path is already a real file or directory: ${LINK_PATH}`);
    console.error('   Data left untouched. Choose another project_dir or move the data yourself.');
    process.exit(1);
  }
  existingLink = true;
  try {
    if (realpathSync(LINK_PATH) === realpathSync(PUBLIC_DIR)) {
      console.log(`✓ Link already correct: ${LINK_PATH} → ${PUBLIC_DIR}`);
      process.exit(0);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
} catch (err) {
  if (err.code !== 'ENOENT') {
    console.error('❌ Could not check the link:', err.message);
    process.exit(1);
  }
}

// ─────────────────────────────────────────────
// Create link
// ─────────────────────────────────────────────
if (!IS_WIN && !hasWriteAccess()) {
  elevateUnix();
} else {
  try {
    if (existingLink) unlinkSync(LINK_PATH);
    symlinkSync(PUBLIC_DIR, LINK_PATH, IS_WIN ? 'junction' : 'dir');
    console.log(`✓ ${IS_WIN ? 'Junction' : 'Symlink'} created!`);
    console.log(`  Domain Server: ${PROJECT_DOMAIN}\n`);
  } catch (err) {
    console.error('❌ Failed to create link:', err.message);
    process.exit(1);
  }
}
