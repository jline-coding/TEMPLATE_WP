/**
 * build.js — WordPress Theme Build System
 *
 * Features:
 *   - Auto Theme Naming: Takes the parent directory name as the active theme name.
 *   - ALL source files live under `src/`.
 *   - Single watcher on `src/**` for hot-reloading.
 *   - SCSS compile, PostCSS, WebP conversion, file copy.
 *   - BrowserSync proxy mode (configurable via .env or --proxy=).
 *   - WP core in `public/` is never touched.
 *
 * Performance optimizations:
 *   - Parallel image conversion (configurable concurrency)
 *   - Cached file walking (single walk per full build)
 *   - Cached SCSS import parsing
 *   - Parallel SCSS compilation
 *   - Cross-platform proxy URL support
 */

import { resolve, dirname, basename, extname, relative, join, isAbsolute, sep } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import {
  readFileSync, writeFileSync, mkdirSync, existsSync,
  readdirSync, statSync, unlinkSync, rmSync, copyFileSync,
} from 'fs';
import { compileString } from 'sass-embedded';
import postcss from 'postcss';
import autoprefixer from 'autoprefixer';
import sortMediaQueries from 'postcss-sort-media-queries';
import sharp from 'sharp';
import dotenv from 'dotenv';
import { cpus } from 'os';
import { syncSnippets } from './sync-snippets.js';
import { ensureRootBridgeFiles } from './wp-bridge.js';
import { loadSiteLayout, siteScssTarget, siteWarnings, syncSiteFiles } from './site-layout.js';
import { buildWorkbench as buildWorkbenchFull, buildWorkbenchScss as buildWorkbenchScssOnly, cleanWorkbench } from './builders/workbench.js';
import { createApiMiddleware } from './tools/api-middleware.js';
import { ensureGitGuards } from './tools/git-guards.js';
import { installExtension } from './tools/install-extension.js';
import { WORKBENCH_DIR, USE_WEBP, USE_SCSS, USE_WORKBENCH } from './tools/config.js';
import { fileInside } from './tools/safety.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

// --- THEME NAMING ---
// Read theme_name from deploy-config.json. Defaults to "original-theme" when missing.
function resolveProjectName() {
  const defaultTheme = "original-theme";
  try {
    const configPath = resolve(ROOT, 'deploy-config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));

    if (config.theme_name && config.theme_name.trim() !== '') {
      const name = config.theme_name.trim();
      const deployEnv = process.env.DEPLOY_ENV;
      if (deployEnv) {
        console.log(`[Config] CI mode (${deployEnv}) → theme_name: ${name}`);
      }
      return name;
    }
  } catch { /* fallback */ }

  return defaultTheme;
}
const THEME_NAME = resolveProjectName();
console.log(`[Config] Theme Name: ${THEME_NAME}`);
if (!USE_WEBP) console.log('[Config] use_webp: false → JPG/PNG are copied as they are (no WebP)');
if (!USE_SCSS) console.log('[Config] use_scss: false → plain CSS from src/assets/css/ (no SCSS compile, no Workbench)');

// "site_mode": theme in src/, or in src/<folder_wp>_theme/ with the rest of the site around it (site-layout.js).
const LAYOUT = loadSiteLayout();
if (LAYOUT.site) console.log(`[Config] site_mode: html_wp → theme from ${LAYOUT.themeSource}/, other files in src/ go next to WordPress`);

// The Workbench is built from the SCSS of a theme in src/: with "use_scss": false or
// "site_mode": "html_wp" it is skipped (and any old output removed).
let workbenchSkipNoted = false;
async function buildWorkbench(options) {
  if (USE_WORKBENCH) return buildWorkbenchFull(options);
  cleanWorkbench();
  if (!workbenchSkipNoted) {
    workbenchSkipNoted = true;
    console.log(LAYOUT.site
      ? '[workbench] skipped: the Workbench needs "site_mode": "wp"'
      : '[workbench] skipped: the Workbench needs SCSS ("use_scss": false in deploy-config.json)');
  }
}
async function buildWorkbenchScss() {
  if (USE_WORKBENCH) return buildWorkbenchScssOnly();
}

// --- PATHS ---
const SRC_ROOT = resolve(ROOT, 'src');
const SRC_THEME = resolve(ROOT, LAYOUT.themeSource);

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

const SOURCE_FOLDER_NAME = resolveSourceFolder();
const FOLDER_WP = LAYOUT.folderWp;
if (FOLDER_WP) console.log(`[Config] WP Folder: ${FOLDER_WP}`);
const OUT_PUBLIC = resolve(ROOT, SOURCE_FOLDER_NAME);
const OUT_WP = FOLDER_WP ? resolve(OUT_PUBLIC, FOLDER_WP) : OUT_PUBLIC;
const OUT_THEME = resolve(OUT_WP, 'wp-content', 'themes', THEME_NAME);
const OUT_ASSETS = resolve(OUT_THEME, 'assets');
let siteScssEntries = []; // SCSS entries outside the theme (html_wp), set by buildSiteFiles
const PLUGINS_SRC = resolve(ROOT, 'plugins');
const DEV_PLUGINS_SRC = resolve(ROOT, 'dev_plugins');
const PLUGINS_DEST = resolve(OUT_WP, 'wp-content', 'plugins');

// Source sub-directories (all inside src/)
const SCSS_DIR = resolve(SRC_THEME, 'assets', 'scss');
const IMAGES_DIR = resolve(SRC_THEME, 'assets', 'images');

const isWatch = process.argv.includes('--watch');

// --- ENV & PROXY ---
dotenv.config({ path: resolve(ROOT, '.env') });

// --- PROJECT DIR FOR LOCAL DOMAIN ---
function resolveProjectDir() {
  try {
    const configPath = resolve(ROOT, 'deploy-config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    const env = process.env.DEPLOY_ENV;
    if (env && config[env] && config[env].project_dir) return config[env].project_dir;
    if (config.test && config.test.project_dir) return config.test.project_dir;
    if (config.production && config.production.project_dir) return config.production.project_dir;
    if (config.project_dir) return config.project_dir;
  } catch { /* fallback */ }
  return basename(ROOT);
}
const PROJECT_DIR = resolveProjectDir();

// Proxy URL priority: --proxy= arg > PROXY_URL env > fallback to project_dir.test
function resolveProxyTarget() {
  const customProxyArg = process.argv.find(arg => arg.startsWith('--proxy='));
  if (customProxyArg) return customProxyArg.split('=')[1];

  if (process.env.PROXY_URL) {
    const url = process.env.PROXY_URL;
    return url.startsWith('http') ? url : `http://${url}`;
  }

  // Fallback: project_dir.test (Laragon-style)
  return `http://${PROJECT_DIR}.test`;
}
const PROXY_TARGET = resolveProxyTarget();

// --- CONCURRENCY ---
const IMAGE_CONCURRENCY = Math.max(2, Math.min(cpus().length, 8));
const SCSS_CONCURRENCY = Math.max(2, Math.min(cpus().length, 4));

// ─────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────
const norm = (p) => p.replace(/\\/g, '/');

function ensureDir(dir) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function isNewer(src, dest) {
  try {
    return statSync(src).mtimeMs > statSync(dest).mtimeMs;
  } catch {
    return true;
  }
}

function walkSync(dir, filter) {
  const results = [];
  if (!existsSync(dir)) return results;
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSync(fullPath, filter));
    } else if (!filter || filter(fullPath)) {
      results.push(fullPath);
    }
  }
  return results;
}

function removeEmptyDirs(dir) {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      removeEmptyDirs(join(dir, entry.name));
    }
  }
  if (readdirSync(dir).length === 0 && dir !== OUT_PUBLIC && dir !== OUT_THEME) {
    try { rmSync(dir, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * Run async tasks in parallel with limited concurrency.
 * @param {Array} items - Items to process
 * @param {number} concurrency - Max parallel tasks
 * @param {Function} fn - Async function to run for each item
 */
async function parallelRun(items, concurrency, fn) {
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    await Promise.all(batch.map(fn));
  }
}

// ─────────────────────────────────────────────
// Classifiers: determine how a file should be handled
// ─────────────────────────────────────────────
const CONVERT_IMG_EXTS = ['.jpg', '.jpeg', '.png'];
const COPY_IMG_EXTS = ['.gif', '.svg', '.ico', '.webp'];
const VIDEO_EXTS = ['.mp4', '.webm', '.ogg'];

function isUnderDir(filePath, dir) {
  return norm(resolve(filePath)).startsWith(norm(resolve(dir)));
}

function isScssSource(filePath) {
  return isUnderDir(filePath, SCSS_DIR) && extname(filePath) === '.scss';
}

function isConvertImage(filePath) {
  return USE_WEBP && isUnderDir(filePath, IMAGES_DIR) && CONVERT_IMG_EXTS.includes(extname(filePath).toLowerCase());
}

function isCopyImage(filePath) {
  return isUnderDir(filePath, IMAGES_DIR) && COPY_IMG_EXTS.includes(extname(filePath).toLowerCase());
}

// --- DEV-ONLY FILES (Exclusively for local dev & component library) ---
// These files will be available during `npm run dev`, but completely excluded during `npm run build`
const DEV_ONLY_ENTRIES = [
  'page-components.php',
  'includes/components',
];

function isDevOnly(filePath) {
  const rel = norm(relative(SRC_THEME, filePath));
  return DEV_ONLY_ENTRIES.some(entry => rel === entry || rel.startsWith(entry + '/'));
}

/**
 * Get the destination path for a source file.
 * Maps src/X → OUT_THEME/X, but SCSS gets special output to assets/css/.
 */
function getDestPath(srcFile) {
  const rel = relative(SRC_THEME, srcFile);
  return resolve(OUT_THEME, rel);
}

// ─────────────────────────────────────────────
// File Cache — collect all files once, reuse everywhere
// ─────────────────────────────────────────────
class FileCache {
  constructor() {
    this._allSrcFiles = null;
    this._copyableFiles = null;
    this._convertImages = null;
    this._scssFiles = null;
    this._scssEntries = null;
    this._outThemeFiles = null;
  }

  invalidate() {
    this._allSrcFiles = null;
    this._copyableFiles = null;
    this._convertImages = null;
    this._scssFiles = null;
    this._scssEntries = null;
    this._outThemeFiles = null;
  }

  /** All files under src/ */
  get allSrcFiles() {
    if (!this._allSrcFiles) {
      this._allSrcFiles = existsSync(SRC_THEME) ? walkSync(SRC_THEME) : [];
    }
    return this._allSrcFiles;
  }

  /** Files that should be copied (not SCSS source, not convertible images) */
  get copyableFiles() {
    if (!this._copyableFiles) {
      this._copyableFiles = this.allSrcFiles.filter(f =>
        !isScssSource(f) && !isConvertImage(f) && (isWatch || !isDevOnly(f))
      );
    }
    return this._copyableFiles;
  }

  /** JPG/PNG files that need WebP conversion */
  get convertImages() {
    if (!this._convertImages) {
      this._convertImages = this.allSrcFiles.filter(f => isConvertImage(f));
    }
    return this._convertImages;
  }

  /** All SCSS files */
  get scssFiles() {
    if (!this._scssFiles) {
      this._scssFiles = this.allSrcFiles.filter(f => isScssSource(f));
    }
    return this._scssFiles;
  }

  /** SCSS entry files (non-partial) */
  get scssEntries() {
    if (!this._scssEntries) {
      this._scssEntries = this.scssFiles.filter(f => !basename(f).startsWith('_'));
    }
    return this._scssEntries;
  }

  /** All files in output theme (for stale cleaning) */
  get outThemeFiles() {
    if (!this._outThemeFiles) {
      const outCssDir = resolve(OUT_ASSETS, 'css');
      const outScssDir = resolve(OUT_THEME, 'assets', 'scss');
      this._outThemeFiles = existsSync(OUT_THEME)
        ? walkSync(OUT_THEME, f => !isUnderDir(f, outCssDir) && !isUnderDir(f, outScssDir))
        : [];
    }
    return this._outThemeFiles;
  }
}

const fileCache = new FileCache();

// ─────────────────────────────────────────────
// 1. General File Copy (PHP, CSS, TXT, etc.)
//    Copies everything EXCEPT: scss source, convertible images
// ─────────────────────────────────────────────
function buildCopyFiles(changedFile) {
  if (!existsSync(SRC_THEME)) return;

  if (changedFile) {
    // Skip files handled by other builders or dev-only in production
    if (isScssSource(changedFile) || isConvertImage(changedFile)) return;
    if (!isWatch && isDevOnly(changedFile)) return;

    const rel = relative(SRC_THEME, changedFile);
    const dest = resolve(OUT_THEME, rel);
    ensureDir(dirname(dest));
    copyFileSync(changedFile, dest);
    console.log(`[copy] ${norm(rel)}`);
    return;
  }

  // Full build: use cached file list
  const files = fileCache.copyableFiles;

  for (const file of files) {
    const rel = relative(SRC_THEME, file);
    const dest = resolve(OUT_THEME, rel);
    if (isNewer(file, dest)) {
      ensureDir(dirname(dest));
      copyFileSync(file, dest);
      console.log(`[copy] ${norm(rel)}`);
    }
  }

  // Clean stale copied files
  cleanStaleCopiedFiles();
}

function cleanStaleCopiedFiles() {
  if (!existsSync(OUT_THEME)) return;

  // Build set of expected dest files from cached lists
  const srcRelFiles = new Set();
  for (const f of fileCache.copyableFiles) {
    srcRelFiles.add(norm(relative(SRC_THEME, f)));
  }

  // Also account for WebP outputs from convertible images
  for (const f of fileCache.convertImages) {
    const rel = relative(SRC_THEME, f);
    const webpRel = rel.replace(/\.(jpg|jpeg|png)$/i, '.webp');
    srcRelFiles.add(norm(webpRel));
  }

  // Use cached output file list
  for (const f of fileCache.outThemeFiles) {
    const rel = norm(relative(OUT_THEME, f));
    if (!srcRelFiles.has(rel)) {
      try {
        unlinkSync(f);
        console.log(`[clean] removed stale: ${rel}`);
      } catch { /* ignore */ }
    }
  }
  removeEmptyDirs(OUT_THEME);
}

// ─────────────────────────────────────────────
// 2. Plugin Copy (plugins/ → public/wp-content/plugins/)
//    Manages only plugins present in the plugins/ source directory.
//    Other plugins already in the output are left untouched.
// ─────────────────────────────────────────────
function buildCopyPlugins(changedFile) {
  if (!existsSync(PLUGINS_SRC)) return;
  ensureDir(PLUGINS_DEST);

  if (changedFile) {
    // Single file update (watch mode)
    const rel = relative(PLUGINS_SRC, changedFile);
    const dest = resolve(PLUGINS_DEST, rel);
    ensureDir(dirname(dest));
    copyFileSync(changedFile, dest);
    console.log(`[plugins] ${norm(rel)}`);
    return;
  }

  // Full build: copy all plugin files (incremental — only newer)
  const files = walkSync(PLUGINS_SRC);
  let count = 0;
  for (const file of files) {
    const rel = relative(PLUGINS_SRC, file);
    const dest = resolve(PLUGINS_DEST, rel);
    if (isNewer(file, dest)) {
      ensureDir(dirname(dest));
      copyFileSync(file, dest);
      count++;
    }
  }
  if (count > 0) {
    console.log(`[plugins] ✓ Copied ${count} plugin file(s)`);
  } else {
    console.log(`[plugins] ✓ All plugins up to date`);
  }

  // Clean stale plugin files (only within the plugins we manage)
  cleanStalePlugins(files);
}

/**
 * Delete stale output files only when they belong to a plugin
 * we manage (present in the plugins/ source).
 * Never delete plugins installed separately by WP or the user.
 */
function cleanStalePlugins(srcFiles) {
  if (!existsSync(PLUGINS_DEST) || !existsSync(PLUGINS_SRC)) return;

  const allSrcFiles = srcFiles || walkSync(PLUGINS_SRC);
  const srcRelFiles = new Set(
    allSrcFiles.map(f => norm(relative(PLUGINS_SRC, f)))
  );

  // Manage only top-level entries present in the plugins/ source
  const managedEntries = new Set(
    readdirSync(PLUGINS_SRC).map(e => e)
  );

  const destFiles = walkSync(PLUGINS_DEST);
  for (const f of destFiles) {
    const rel = norm(relative(PLUGINS_DEST, f));
    const topEntry = rel.split('/')[0];
    // Delete only files of managed plugins that are no longer in the source
    if (managedEntries.has(topEntry) && !srcRelFiles.has(rel)) {
      try {
        unlinkSync(f);
        console.log(`[plugins:clean] removed stale: ${rel}`);
      } catch { /* ignore */ }
    }
  }
  removeEmptyDirs(PLUGINS_DEST);
}

// ─────────────────────────────────────────────
// 2b. Dev Plugins Copy (dev_plugins/ → public/wp-content/plugins/)
//     Custom-built plugins, watched live in dev mode.
// ─────────────────────────────────────────────
function buildCopyDevPlugins() {
  if (!existsSync(DEV_PLUGINS_SRC)) return;
  ensureDir(PLUGINS_DEST);

  const files = walkSync(DEV_PLUGINS_SRC);
  if (files.length === 0) return;

  let count = 0;
  for (const file of files) {
    const rel = relative(DEV_PLUGINS_SRC, file);
    const dest = resolve(PLUGINS_DEST, rel);
    if (isNewer(file, dest)) {
      ensureDir(dirname(dest));
      copyFileSync(file, dest);
      count++;
    }
  }

  const entries = readdirSync(DEV_PLUGINS_SRC).filter(
    e => statSync(resolve(DEV_PLUGINS_SRC, e)).isDirectory() || e.endsWith('.php')
  );

  if (count > 0) {
    console.log(`[dev_plugins] ✓ Copied ${count} file(s) from: ${entries.join(', ')}`);
  } else {
    console.log(`[dev_plugins] ✓ Up to date (${entries.join(', ')})`);
  }
}

// ─────────────────────────────────────────────
// 2c. Site files (src/ outside <folder_wp>_theme/ → public/, next to WordPress)
//     Only with "site_mode": "html_wp". Images are copied as they are: the HTML names them.
// ─────────────────────────────────────────────
function buildSiteFiles({ warn = false } = {}) {
  const result = syncSiteFiles(LAYOUT, { root: ROOT, outDir: OUT_PUBLIC, useScss: USE_SCSS });
  siteScssEntries = result.compiled.map(({ scss }) => resolve(SRC_ROOT, scss));
  if (warn) siteWarnings(result).forEach((message) => console.warn(`[site] ⚠️ ${message}`));
}

const inTheme = (p) => norm(resolve(p)).startsWith(`${norm(SRC_THEME)}/`);

/** Import root and output of an SCSS file: the theme's assets/scss, or a scss folder of the site. */
function scssTarget(filePath) {
  if (!LAYOUT.site || inTheme(filePath)) {
    const rel = relative(SCSS_DIR, filePath).replace(/\.scss$/, '.css');
    return { scssDir: SCSS_DIR, cssPath: resolve(OUT_ASSETS, 'css', rel) };
  }
  const target = siteScssTarget(norm(relative(SRC_ROOT, filePath)));
  return target && { scssDir: resolve(SRC_ROOT, target.scssDir), cssPath: resolve(OUT_PUBLIC, target.css) };
}

// ─────────────────────────────────────────────
// 3. SCSS → CSS (with import cache & parallel compile)
// ─────────────────────────────────────────────
const postcssPlugins = [
  sortMediaQueries({ sort: 'mobile-first' }),
  autoprefixer({ cascade: false }),
];

// Cache for parsed SCSS imports — cleared on each full build
const importsCache = new Map();

async function buildScss(changedFile) {
  if (!USE_SCSS || (!LAYOUT.site && !existsSync(SCSS_DIR))) return;
  let entryFiles;

  if (changedFile) {
    const changedAbs = resolve(changedFile);
    const changedBase = basename(changedFile);

    // Clear import cache for the changed file (content may have changed)
    importsCache.delete(norm(changedAbs));

    if (changedBase.startsWith('_')) {
      entryFiles = findDependentEntries(changedAbs);
    } else {
      entryFiles = [changedAbs];
    }
  } else {
    // Full build: use cached SCSS entries
    entryFiles = [...fileCache.scssEntries, ...siteScssEntries];
  }

  // Compile in parallel
  await parallelRun(entryFiles, SCSS_CONCURRENCY, compileScssFile);
}

async function compileScssFile(filePath) {
  try {
    const source = readFileSync(filePath, 'utf8');
    const { scssDir, cssPath } = scssTarget(filePath);
    if (!source.trim() || /^{\\rtf/i.test(source)) {
      // The site's file list expects this file (outside the theme only)
      if (LAYOUT.site && !inTheme(filePath)) {
        ensureDir(dirname(cssPath));
        writeFileSync(cssPath, '', 'utf8');
      }
      return;
    }

    const result = compileString(source, {
      url: pathToFileURL(filePath),
      loadPaths: [scssDir],
      style: 'expanded',
      sourceMap: isWatch,
    });

    const processed = await postcss(postcssPlugins).process(result.css, {
      from: filePath,
      to: filePath.replace(/\.scss$/, '.css'),
      map: isWatch ? { inline: false, prev: result.sourceMap, annotation: true } : false,
    });

    const rel = relative(LAYOUT.site ? SRC_ROOT : SCSS_DIR, filePath);
    const mapPath = cssPath + '.map';
    ensureDir(dirname(cssPath));

    writeFileSync(cssPath, processed.css, 'utf8');
    if (isWatch && processed.map) {
      writeFileSync(mapPath, processed.map.toString(), 'utf8');
    } else {
      // In production builds (no source maps), delete any leftover map file
      if (existsSync(mapPath)) {
        try { unlinkSync(mapPath); } catch {}
      }
    }
    console.log(`[scss] ${norm(rel)} → ${basename(cssPath)}`);
  } catch (err) {
    console.error(`[scss] Error compiling ${filePath}:`, err.message);
    // Development keeps watching so the next edit can recover. CI must stop.
    if (!isWatch) throw err;
  }
}

function findDependentEntries(changedPartial) {
  const allFiles = [...walkSync(SCSS_DIR, (f) => extname(f) === '.scss'), ...siteScssEntries];
  const importRegex = /@(use|import|forward)\s+['"]([^'"]+)['"]/g;

  function resolveImport(importPath, fromDir, scssDir) {
    const clean = importPath.replace(/\.(scss|sass)$/, '');
    const searchDirs = [fromDir];
    if (scssDir && resolve(fromDir) !== resolve(scssDir)) {
      searchDirs.push(scssDir);
    }

    for (const dir of searchDirs) {
      const base = resolve(dir, clean);
      const candidates = [];

      for (const ext of ['.scss', '.sass']) {
        candidates.push(base + ext);
        candidates.push(join(dirname(base), '_' + basename(base) + ext));
      }
      candidates.push(join(base, '_index.scss'));
      candidates.push(join(base, 'index.scss'));

      for (const c of candidates) {
        if (existsSync(c)) return resolve(c);
      }
    }
    return null;
  }

  function parseImports(filePath) {
    const key = norm(filePath);
    if (importsCache.has(key)) return importsCache.get(key);

    try {
      const content = readFileSync(filePath, 'utf8');
      const imports = [];
      let match;
      importRegex.lastIndex = 0;
      while ((match = importRegex.exec(content)) !== null) {
        const imp = match[2];
        if (/^(sass:|http:|https:|url\()/i.test(imp)) continue;
        imports.push(imp);
      }
      const resolved = imports
        .map((p) => resolveImport(p, dirname(filePath), scssTarget(filePath)?.scssDir))
        .filter(Boolean);
      importsCache.set(key, resolved);
      return resolved;
    } catch {
      importsCache.set(key, []);
      return [];
    }
  }

  const memo = new Map();
  function dependsOn(file, target) {
    const key = `${file}|${target}`;
    if (memo.has(key)) return memo.get(key);
    memo.set(key, false);
    const imports = parseImports(file);
    if (imports.some((imp) => resolve(imp) === resolve(target))) {
      memo.set(key, true);
      return true;
    }
    for (const imp of imports) {
      if (dependsOn(imp, target)) {
        memo.set(key, true);
        return true;
      }
    }
    return false;
  }

  const entries = [];
  for (const file of allFiles) {
    if (!basename(file).startsWith('_')) {
      if (resolve(file) === resolve(changedPartial) || dependsOn(file, changedPartial)) {
        entries.push(file);
      }
    }
  }
  memo.clear();
  return entries;
}

// Clean stale CSS files
function cleanStaleCss() {
  const outCssDir = resolve(OUT_ASSETS, 'css');
  if (!USE_SCSS) {
    // Plain CSS mode: assets/css mirrors src/assets/css exactly. A file is copied whenever its
    // content differs (an older compiled CSS with the same name may be newer than the source).
    if (!existsSync(outCssDir)) return;
    const srcCssDir = resolve(SRC_THEME, 'assets', 'css');
    const srcCssFiles = existsSync(srcCssDir) ? walkSync(srcCssDir) : [];
    const expected = new Set(srcCssFiles.map(f => norm(relative(srcCssDir, f))));
    for (const file of srcCssFiles) {
      const dest = resolve(outCssDir, relative(srcCssDir, file));
      const content = readFileSync(file);
      if (!existsSync(dest) || !readFileSync(dest).equals(content)) {
        ensureDir(dirname(dest));
        writeFileSync(dest, content);
        console.log(`[css] ${norm(relative(srcCssDir, file))}`);
      }
    }
    for (const f of walkSync(outCssDir)) {
      const rel = norm(relative(outCssDir, f));
      if (!expected.has(rel)) {
        try { unlinkSync(f); console.log(`[clean] removed stale CSS: ${rel}`); } catch { /* ignore */ }
      }
    }
    removeEmptyDirs(outCssDir);
    return;
  }
  if (!existsSync(outCssDir) || !existsSync(SCSS_DIR)) return;

  const scssEntries = fileCache.scssEntries.length > 0
    ? fileCache.scssEntries
    : walkSync(SCSS_DIR, (f) => extname(f) === '.scss' && !basename(f).startsWith('_'));

  const srcEntries = new Set();
  for (const f of scssEntries) {
    const rel = relative(SCSS_DIR, f);
    srcEntries.add(norm(rel.replace(/\.scss$/, '.css')));
    if (isWatch) {
      srcEntries.add(norm(rel.replace(/\.scss$/, '.css.map')));
    }
  }

  for (const f of walkSync(outCssDir)) {
    const rel = norm(relative(outCssDir, f));
    if (!srcEntries.has(rel)) {
      try { unlinkSync(f); console.log(`[clean] removed stale CSS: ${rel}`); } catch { /* ignore */ }
    }
  }
  removeEmptyDirs(outCssDir);
}

// ─────────────────────────────────────────────
// 3. Images (WebP Pipeline — Parallel Processing)
// ─────────────────────────────────────────────
async function buildImages(changedFile) {
  if (!existsSync(IMAGES_DIR)) return;
  const destDir = resolve(OUT_ASSETS, 'images');
  ensureDir(destDir);

  if (changedFile) {
    if (!isConvertImage(changedFile)) return; // copy images handled by buildCopyFiles
    const rel = relative(IMAGES_DIR, changedFile);
    const webpRel = rel.replace(/\.(jpg|jpeg|png)$/i, '.webp');
    const dest = resolve(destDir, webpRel);
    ensureDir(dirname(dest));
    // Read into buffer first to avoid sharp holding a file handle (Windows lock issue)
    const buffer = readFileSync(changedFile);
    await sharp(buffer).webp({ quality: 90 }).toFile(dest);
    console.log(`[images] webp: ${norm(rel)} → ${norm(webpRel)}`);
    return;
  }

  // Full build: parallel convert JPG/PNG → WebP
  const convertFiles = fileCache.convertImages;

  // Filter to only files that need updating
  const filesToConvert = convertFiles.filter(file => {
    const rel = relative(IMAGES_DIR, file);
    const webpRel = rel.replace(/\.(jpg|jpeg|png)$/i, '.webp');
    const dest = resolve(destDir, webpRel);
    return isNewer(file, dest);
  });

  if (filesToConvert.length === 0) return;

  console.log(`[images] Converting ${filesToConvert.length} images (concurrency: ${IMAGE_CONCURRENCY})...`);
  const start = Date.now();

  await parallelRun(filesToConvert, IMAGE_CONCURRENCY, async (file) => {
    const rel = relative(IMAGES_DIR, file);
    const webpRel = rel.replace(/\.(jpg|jpeg|png)$/i, '.webp');
    const dest = resolve(destDir, webpRel);
    ensureDir(dirname(dest));
    // Read into buffer first to avoid sharp holding a file handle (Windows lock issue)
    const buffer = readFileSync(file);
    await sharp(buffer).webp({ quality: 90 }).toFile(dest);
    console.log(`[images] webp: ${norm(rel)} → ${norm(webpRel)}`);
  });

  const elapsed = Date.now() - start;
  console.log(`[images] ✓ ${filesToConvert.length} images converted in ${elapsed}ms`);
}

// ─────────────────────────────────────────────
// Full Build
// ─────────────────────────────────────────────
async function fullBuild(options = {}) {
  console.log('\n╔══════════════════════════════════════╗');
  console.log(`║    Building WP Theme: ${THEME_NAME}`.padEnd(39) + '║');
  console.log('╚══════════════════════════════════════╝\n');

  const start = Date.now();

  ensureGitGuards();
  ensureDir(OUT_THEME);

  // Ensure root bridge index.php and .htaccess exist if folder_wp is used
  if (FOLDER_WP) {
    ensureRootBridgeFiles(OUT_PUBLIC, FOLDER_WP, { quiet: true });
  }

  // Files outside the theme, next to WordPress (only with "site_mode": "html_wp")
  buildSiteFiles({ warn: true });

  // Invalidate file cache for fresh full build
  fileCache.invalidate();
  importsCache.clear();

  // 1. Copy all non-compiled files
  buildCopyFiles();

  // 2. Copy plugins to public/wp-content/plugins/
  buildCopyPlugins();

  // 2b. Copy dev_plugins (custom plugins in development)
  buildCopyDevPlugins();

  // 3. Compile SCSS → CSS (parallel)
  await buildScss();

  // 4. Convert images JPG/PNG → WebP (parallel)
  await buildImages();

  // 5. Clean stale CSS
  cleanStaleCss();

  // 6. Remove scss source from output (don't deploy source files)
  const outScssDir = resolve(OUT_THEME, 'assets', 'scss');
  if (existsSync(outScssDir)) {
    rmSync(outScssDir, { recursive: true, force: true });
    console.log('[clean] removed scss source from output');
  }

  // 6b. Remove dev-only components & page-components from production build, or build Workbench in watch mode
  if (isWatch) {
    await buildWorkbench(options);
  } else {
    cleanWorkbench();
    const devOnlyDestEntries = DEV_ONLY_ENTRIES.map(entry => resolve(OUT_THEME, entry));
    let removedAny = false;
    for (const p of devOnlyDestEntries) {
      if (existsSync(p)) {
        rmSync(p, { recursive: true, force: true });
        console.log(`[production] Excluded dev-only: ${norm(relative(OUT_THEME, p))}`);
        removedAny = true;
      }
    }
    if (removedAny) {
      removeEmptyDirs(OUT_THEME);
    }
  }

  // 7. Sync VS Code snippets from components safely
  try {
    syncSnippets({ quiet: true });
  } catch { /* ignore */ }

  const elapsed = Date.now() - start;
  console.log(`\n✓ Build complete in ${elapsed}ms\n`);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf'
};

// Resolve a URL path to a file inside rootDir. Absolute paths, drive letters,
// traversal and encoded tricks resolve to null instead of escaping the root.
function createWorkbenchStaticMiddleware() {
  const wbOutDir = resolve(OUT_PUBLIC, '__workbench');
  return function workbenchStaticMiddleware(req, res, next) {
    const rawUrl = (req.url || '').split('?')[0];

    if (rawUrl === '/__workbench') {
      res.statusCode = 302;
      res.setHeader('Location', '/__workbench/');
      res.end();
      return;
    }

    if (rawUrl.startsWith('/__workbench/')) {
      const targetFile = fileInside(wbOutDir, rawUrl.slice('/__workbench/'.length) || 'index.html');
      if (targetFile) {
        const ext = extname(targetFile).toLowerCase();
        res.statusCode = 200;
        res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.end(readFileSync(targetFile));
        return;
      }
    }

    if (rawUrl.startsWith('/assets/')) {
      const relAsset = rawUrl.slice('/assets/'.length);
      const fileToServe = fileInside(OUT_ASSETS, relAsset) || fileInside(resolve(SRC_THEME, 'assets'), relAsset);

      if (fileToServe) {
        const ext = extname(fileToServe).toLowerCase();
        res.statusCode = 200;
        res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
        res.end(readFileSync(fileToServe));
        return;
      }
    }

    return next();
  };
}

// ─────────────────────────────────────────────
// Watch Mode — Single watcher on src/** + workbench/**
// ─────────────────────────────────────────────
async function startWatch() {
  const { watch: chokidarWatch } = await import('chokidar');
  const browserSync = (await import('browser-sync')).default.create();
  const net = await import('net');

  // Check whether the port is in use (wildcard/IPv6 and 127.0.0.1)
  function canBindPort(listenOpts) {
    return new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.once('listening', () => { server.close(() => resolve(true)); });
      server.listen(listenOpts);
    });
  }

  async function isPortInUse(port) {
    if (!(await canBindPort({ port, exclusive: true }))) return true;
    if (!(await canBindPort({ port, host: '127.0.0.1', exclusive: true }))) return true;
    return false;
  }

  // Find a free port starting from DEFAULT_PORT
  const DEFAULT_PORT = 6868;
  let port = DEFAULT_PORT;
  for (let i = 0; i < 20; i++) {
    if (!(await isPortInUse(port))) break;
    console.log(`⚠️ Port ${port} is in use, trying port ${port + 1}...`);
    port++;
  }

  await fullBuild({ port });
  installExtension({ quiet: true });

  const baseTarget = PROXY_TARGET.replace(/\/+$/, '');
  const siteUrl = `${baseTarget}/`;
  const adminUrl = FOLDER_WP ? `${baseTarget}/${FOLDER_WP}/wp-admin/` : `${baseTarget}/wp-admin/`;
  const workbenchUrl = `http://localhost:${port}/__workbench/`;

  console.log('\n╔══════════════════════════════════════════════╗');
  console.log(`║ BrowserSync → ${siteUrl}`.padEnd(47) + '║');
  console.log(`║ Local       → http://localhost:${port}/`.padEnd(47) + '║');
  if (USE_WORKBENCH) console.log(`║ Workbench   → ${workbenchUrl}`.padEnd(47) + '║');
  if (FOLDER_WP) {
    console.log(`║ WP Admin    → ${adminUrl}`.padEnd(47) + '║');
  }
  console.log('╚══════════════════════════════════════════════╝\n');

  function shouldOpenBrowser() {
    if (process.argv.includes('--no-open') || process.env.OPEN_BROWSER === 'false') {
      return false;
    }
    // Under `node --watch` / `--watch-path` (e.g. `npm run dev:tools`),
    // only auto-open the browser once per parent watch supervisor process.
    if (process.env.WATCH_REPORT_DEPENDENCIES) {
      const markerPath = resolve(ROOT, 'node_modules', '.cache', '.bs-watch-ppid');
      const currentPpid = String(process.ppid);
      try {
        if (existsSync(markerPath) && readFileSync(markerPath, 'utf8').trim() === currentPpid) {
          return false;
        }
        ensureDir(dirname(markerPath));
        writeFileSync(markerPath, currentPpid, 'utf8');
      } catch { /* ignore */ }
    }
    return true;
  }

  // Serve on this machine only; pass --external (or --lan) to share on the network.
  const isExternalAllowed = process.argv.includes('--external') || process.argv.includes('--lan');

  browserSync.init({
    ...(isExternalAllowed ? {} : { listen: 'localhost' }),
    proxy: PROXY_TARGET,
    startPath: '/',
    port,
    open: shouldOpenBrowser(),
    notify: false,
    ui: false,
    // With html_wp, /assets/ belongs to the site, and the Workbench is off.
    middleware: LAYOUT.site ? [] : [
      createApiMiddleware({
        onProjectChanged: async (action) => {
          fileCache.invalidate();
          importsCache.clear();
          buildCopyFiles();
          await buildScss();
          await buildWorkbench({ port });
          if (action === 'import' || action === 'remove') {
            browserSync.reload();
          }
        }
      }),
      createWorkbenchStaticMiddleware()
    ]
  });

  // Per-file debounce: each filepath gets its own timer,
  // so multiple files added simultaneously are all processed.
  function debouncePerFile(fn, wait = 50) {
    const timers = new Map();
    return (filepath, ...rest) => {
      const key = filepath;
      if (timers.has(key)) clearTimeout(timers.get(key));
      timers.set(key, setTimeout(() => {
        timers.delete(key);
        Promise.resolve().then(() => fn(filepath, ...rest)).catch((err) => {
          console.error(`[watch] Error processing ${filepath}:`, err.message);
        });
      }, wait));
    };
  }

  const watcher = chokidarWatch(`${LAYOUT.themeSource}/**`, {
    cwd: ROOT,
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
  });

  function getAbs(filepath) { return resolve(ROOT, filepath); }

  // ── Handler: determine what to do based on file path ──
  async function handleChange(filepath, eventType) {
    const absPath = getAbs(filepath);

    // SCSS source changed → recompile
    if (isScssSource(absPath)) {
      console.log(`[watch:scss] ${eventType}: ${norm(filepath)}`);
      await buildScss(absPath);
      await buildWorkbenchScss();
      if (norm(filepath).includes('/scss/component/') || norm(filepath).includes('/scss/layout/')) {
        await buildWorkbench({ port });
      }
      browserSync.reload('*.css');
      return;
    }

    // Convertible image changed → re-convert to WebP
    if (isConvertImage(absPath)) {
      console.log(`[watch:images] ${eventType}: ${norm(filepath)}`);
      await buildImages(absPath);
      browserSync.reload();
      return;
    }

    // Everything else → copy to output
    console.log(`[watch:copy] ${eventType}: ${norm(filepath)}`);
    buildCopyFiles(absPath);
    browserSync.reload();
  }

  function handleUnlink(filepath) {
    const absPath = getAbs(filepath);
    const rel = relative(SRC_THEME, absPath);

    if (isScssSource(absPath)) {
      // Clear import cache for deleted file
      importsCache.delete(norm(absPath));

      // Remove corresponding CSS
      const name = basename(filepath);
      if (!name.startsWith('_')) {
        const cssRel = rel.replace(/^assets[\\/]scss[\\/]/, '').replace(/\.scss$/, '.css');
        const cssFile = resolve(OUT_ASSETS, 'css', cssRel);
        const mapFile = cssFile + '.map';
        try { unlinkSync(cssFile); } catch { /* ignore */ }
        try { unlinkSync(mapFile); } catch { /* ignore */ }
        console.log(`[watch:scss] removed CSS: ${basename(cssFile)}`);
      }
      removeEmptyDirs(resolve(OUT_ASSETS, 'css'));
      return;
    }

    if (isConvertImage(absPath)) {
      // Remove corresponding WebP
      const imgRel = relative(IMAGES_DIR, absPath);
      const webpRel = imgRel.replace(/\.(jpg|jpeg|png)$/i, '.webp');
      const dest = resolve(OUT_ASSETS, 'images', webpRel);
      try { unlinkSync(dest); } catch { /* ignore */ }
      console.log(`[watch:images] removed WebP: ${norm(webpRel)}`);
      removeEmptyDirs(resolve(OUT_ASSETS, 'images'));
      return;
    }

    // Remove the copied file from output
    const dest = resolve(OUT_THEME, rel);
    try { unlinkSync(dest); } catch { /* ignore */ }
    console.log(`[watch:copy] removed: ${norm(rel)}`);
    removeEmptyDirs(OUT_THEME);
  }

  watcher.on('change', debouncePerFile(async (filepath) => {
    await handleChange(filepath, 'changed');
  }));

  watcher.on('add', debouncePerFile(async (filepath) => {
    const absPath = getAbs(filepath);
    // Invalidate all caches when any new file is added so it is immediately discovered
    fileCache.invalidate();
    importsCache.clear();
    await handleChange(filepath, 'added');
  }));

  watcher.on('unlink', debouncePerFile((filepath) => {
    const absPath = getAbs(filepath);
    // Invalidate all caches when a file is removed
    fileCache.invalidate();
    importsCache.clear();
    handleUnlink(filepath);
  }));

  // ── Plugins (plugins/): not watched (copied once at build) ──
  // Third-party plugins contain thousands of files → chokidar is unstable.

  // ── Dev Plugins (dev_plugins/): watch live ──
  // Custom plugins have few files → safe to watch.
  if (existsSync(DEV_PLUGINS_SRC)) {
    const devPluginWatcher = chokidarWatch('dev_plugins/**', {
      cwd: ROOT,
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
    });

    devPluginWatcher.on('change', debouncePerFile(async (filepath) => {
      const absPath = getAbs(filepath);
      const rel = relative(DEV_PLUGINS_SRC, absPath);
      const dest = resolve(PLUGINS_DEST, rel);
      ensureDir(dirname(dest));
      copyFileSync(absPath, dest);
      console.log(`[dev_plugins] ${norm(rel)}`);
      browserSync.reload();
    }));

    devPluginWatcher.on('add', debouncePerFile(async (filepath) => {
      const absPath = getAbs(filepath);
      const rel = relative(DEV_PLUGINS_SRC, absPath);
      const dest = resolve(PLUGINS_DEST, rel);
      ensureDir(dirname(dest));
      copyFileSync(absPath, dest);
      console.log(`[dev_plugins] + ${norm(rel)}`);
      browserSync.reload();
    }));

    devPluginWatcher.on('unlink', debouncePerFile((filepath) => {
      const absPath = getAbs(filepath);
      const rel = relative(DEV_PLUGINS_SRC, absPath);
      const dest = resolve(PLUGINS_DEST, rel);
      // Delete only if the source was really removed
      setTimeout(() => {
        if (!existsSync(absPath)) {
          try { unlinkSync(dest); } catch { /* ignore */ }
          console.log(`[dev_plugins] - ${norm(rel)}`);
          removeEmptyDirs(PLUGINS_DEST);
          browserSync.reload();
        }
      }, 300);
    }));

    const devEntries = readdirSync(DEV_PLUGINS_SRC);
    console.log(`[watch] Watching dev_plugins/ (${devEntries.length} plugin: ${devEntries.join(', ')})`);
  }

  // ── Site files outside the theme (html_wp): watch live ──
  if (LAYOUT.site) {
    const changed = new Set();
    let timer = null;
    const update = async () => {
      const paths = [...changed];
      changed.clear();
      const isScss = (p) => extname(p) === '.scss';
      const scss = paths.filter(isScss);
      if (scss.length) importsCache.clear();
      buildSiteFiles(); // copies, removes and refreshes the list of SCSS entries
      for (const p of scss) {
        if (existsSync(p) && scssTarget(p)) await buildScss(p);
      }
      const onlyStyles = paths.every((p) => isScss(p) || extname(p) === '.css');
      browserSync.reload(onlyStyles ? '*.css' : undefined);
    };
    chokidarWatch(SRC_ROOT, {
      ignored: (p) => norm(resolve(p)) === norm(SRC_THEME) || inTheme(p),
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
    }).on('all', (event, p) => {
      // One pass for a burst of events (saving several files, renaming a folder)
      changed.add(resolve(p));
      clearTimeout(timer);
      timer = setTimeout(() => update().catch((err) => console.error('[site] Error:', err.message)), 100);
    });
    console.log(`[watch] Watching src/ outside ${basename(SRC_THEME)}/ (site files)`);
  }

  // ── Workbench (workbench/): watch live ──
  if (existsSync(WORKBENCH_DIR)) {
    const wbWatcher = chokidarWatch(WORKBENCH_DIR, {
      ignoreInitial: true,
      ignored: ['**/.backup/**', '**/.git/**'],
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 30 }
    });

    const handleWorkbenchChange = debouncePerFile(async (filepath) => {
      const ext = extname(filepath).toLowerCase();
      console.log(`🔄 [workbench] ${norm(relative(ROOT, filepath))}`);

      if (ext === '.scss') {
        await buildWorkbenchScss();
        browserSync.reload('*.css');
      } else {
        syncSnippets();
        await buildWorkbench({ port });
        browserSync.reload();
      }
    }, 60);

    wbWatcher.on('change', handleWorkbenchChange);
    wbWatcher.on('add', handleWorkbenchChange);
    wbWatcher.on('unlink', handleWorkbenchChange);
    console.log('[watch] Watching workbench/ for live Showroom updates');
  }
}

// ─────────────────────────────────────────────
// Entry Point
// ─────────────────────────────────────────────
const run = isWatch ? startWatch : fullBuild;
run().catch((err) => {
  console.error('[build] Failed:', err.message);
  process.exitCode = 1;
});
