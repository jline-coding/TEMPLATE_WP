/**
 * site-layout.js — "site_mode" in deploy-config.json: what src/ contains.
 *
 * "site_mode": "wp" (default)          src/ is the WordPress theme. Nothing changes.
 *
 * "site_mode": "html_wp"               A site with HTML pages and WordPress in "folder_wp".
 *   With "folder_wp": "wp":
 *   src/wp_theme/                      → public/wp/wp-content/themes/<theme_name>/
 *   src/about.html, css/, images/ ...  → public/about.html, css/, images/ ...
 *   src/scss/x.scss, src/a/scss/x.scss → public/css/x.css, public/a/css/x.css
 *   generated                          → public/index.php, public/.htaccess (wp-bridge.js)
 * The theme folder is always <folder_wp>_theme. When it does not exist the build stops, so
 * that a wrong name never points the site at an empty WordPress.
 *
 * With "sites" (site-config.js) the same rules apply inside the source folder of each site,
 * and the folders of the other sites are left out.
 *
 * The build, the SSH and FTP deploys and the release all use the lists made here, so a file
 * is either handled everywhere or nowhere. Deploys add and update the files outside
 * WordPress and never delete them on the server.
 *
 * Usage: node scripts/site-layout.js mode | folder_wp | theme_source
 *        ("mode" prints wp or html_wp)
 *        node scripts/site-layout.js list    Built files outside WordPress, one per line
 *        node scripts/site-layout.js list0   Same, separated by NUL (for rsync --from0)
 */
import { execFileSync } from 'child_process';
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync,
  unlinkSync, utimesSync, writeFileSync,
} from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { currentConfig, selectSite } from './site-config.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = 'src';
const MODES = ['wp', 'html_wp'];
// Theme source and its copies (wp_theme, wp_theme_old, "wp_theme - Copy"): never published at the top level.
const THEME_FOLDER = /_theme([^a-z0-9]|$)/i;

/** Files written by the last build, so that a file removed from src/ also leaves public/. */
const MANIFEST = '.site-files.json';

// Names at the top level of the site that belong to the bridge, the Workbench or a deploy.
const RESERVED_ROOT = new Set(['index.php', '__workbench', '_deploy.zip', '_extract.php']);
// Never published, at any depth: secrets, logs, OS files, database dumps, archives, design and SCSS sources.
const PRIVATE_FILE = /^(\.env.*|\.git.*|\.ds_store|thumbs\.db|desktop\.ini|id_rsa.*|id_ed25519.*|wp-config\.php|.*\.(log|sql|bak|zip|rar|7z|tar|gz|psd|ai|xd|fig|sass|scss))$/i;

/** "folder_wp" from deploy-config.json ('' = WordPress at the site root or an invalid name). */
function configuredFolderWp(config, env) {
  const raw = env && config[env] && config[env].folder_wp !== undefined ? config[env].folder_wp : config.folder_wp;
  if (raw === undefined || raw === null || raw === false || raw === 'false') return '';
  const name = String(raw).trim().replace(/^[/\\]+|[/\\]+$/g, '');
  return /^[a-zA-Z0-9_-]+$/.test(name) ? name : '';
}

const topFolders = (dir) => (existsSync(dir)
  ? readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  : []);

/**
 * @returns {{ site: boolean, themeSource: string, folderWp: string }}
 *   site: true for "html_wp". themeSource: 'src' or 'src/<folder_wp>_theme'.
 *   With "sites" also source (the site's folder, instead of src) and exclude (other sites in it).
 *   Throws when the settings and the folders in src/ do not match.
 */
export function resolveSiteLayout(config, { root = ROOT, env = process.env.DEPLOY_ENV } = {}) {
  const mode = config.site_mode === undefined || config.site_mode === null || config.site_mode === '' ? 'wp' : config.site_mode;
  if (!MODES.includes(mode)) {
    throw new Error(`Invalid "site_mode" in deploy-config.json: ${JSON.stringify(mode)}. Use "wp" (src/ is the theme) or "html_wp" (HTML pages in src/, theme in src/<folder_wp>_theme/).`);
  }
  const folderWp = configuredFolderWp(config, env);
  const folder = `${folderWp}_theme`;
  const src = config.site ? config.site.source : SRC;
  const siteOnly = config.site ? { source: src, exclude: config.site.exclude } : {};
  if (config.site && !existsSync(join(root, src))) {
    throw new Error(`The site "${config.site.name}" needs its source in ${src}/, which does not exist.`);
  }
  const folders = topFolders(join(root, src));

  if (mode === 'wp') {
    if (folderWp && folders.includes(folder)) {
      throw new Error(`${src}/${folder}/ exists, but "site_mode" is "wp" (${src}/ is the theme). Set "site_mode": "html_wp" in deploy-config.json, or remove that folder.`);
    }
    return { site: false, themeSource: src, folderWp, ...siteOnly };
  }
  if (!folderWp) {
    throw new Error('"site_mode": "html_wp" needs "folder_wp" in deploy-config.json, for example "wp" (letters, numbers, "-" and "_").');
  }
  if (!folders.includes(folder)) { // exact name, also on Windows
    const found = folders.filter((name) => THEME_FOLDER.test(name));
    throw new Error(`"folder_wp": "${folderWp}" needs the theme in ${src}/${folder}/, which does not exist${found.length ? ` (found: ${found.join(', ')})` : ''}. `
      + 'Rename the folder or "folder_wp". On a live site, keep the name of the existing WordPress folder.');
  }
  return { site: true, themeSource: `${src}/${folder}`, folderWp, ...siteOnly };
}

/** "use_scss" from deploy-config.json: on unless it is false. */
export const usesScss = (config) => String(config.use_scss ?? '').trim().toLowerCase() !== 'false';

/** Same, for command line scripts: reads deploy-config.json and stops with a clear message. */
export function loadSiteLayout() {
  try {
    return resolveSiteLayout(currentConfig());
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
}

/** a/scss/b/x.scss → { scssDir: 'a/scss', css: 'a/css/b/x.css' }, or null outside a scss folder. */
export function siteScssTarget(rel) {
  const parts = rel.split('/');
  const at = parts.indexOf('scss');
  if (at === -1 || at === parts.length - 1 || !/\.scss$/i.test(rel)) return null;
  const out = [...parts.slice(0, at), 'css', ...parts.slice(at + 1)].join('/');
  return { scssDir: parts.slice(0, at + 1).join('/'), css: out.replace(/\.scss$/i, '.css') };
}

function isPublished(rel, folderWp) {
  const parts = rel.split('/');
  const top = parts[0].toLowerCase();
  if (top.startsWith('.') || RESERVED_ROOT.has(top) || top === folderWp.toLowerCase()) return false;
  return !parts.some((part) => PRIVATE_FILE.test(part));
}

/** A theme among the static files would publish its PHP source: it needs its own entry in "sites". */
function refuseTheme(dir, name) {
  const style = join(dir, 'style.css');
  if (existsSync(style) && /^[ \t/*#@]*Theme Name\s*:/im.test(readFileSync(style, 'utf8').slice(0, 8192))) {
    throw new Error(`${name}/ is a WordPress theme, but no site in deploy-config.json uses it. Add its site to "sites", or move the folder out of src/.`);
  }
}

/**
 * The part of the site outside WordPress. All paths are relative ("css/top.css").
 *   files     copied as they are from src/
 *   compiled  { scss, css } entries compiled from a scss folder
 *   outputs   everything that ends up in public/ (files + compiled CSS)
 *   replaced  plain CSS files left out because an SCSS file compiles to the same name
 *   skipped   left out: bridge files, the WordPress folder, private files, SCSS that is not compiled
 * Symbolic links are not followed.
 */
export function listSiteFiles(layout, { root = ROOT, useScss = true } = {}) {
  const lists = { files: [], compiled: [], outputs: [], replaced: [], skipped: [] };
  if (!layout.site) return lists;
  const source = layout.source || SRC;
  const otherSites = new Set(layout.exclude);
  (function walk(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix + entry.name;
      if (entry.isDirectory()) {
        if (`${source}/${rel}` === layout.themeSource || otherSites.has(rel)) continue;
        const isThemeCopy = !prefix && THEME_FOLDER.test(entry.name);
        if (!isThemeCopy && isPublished(rel, layout.folderWp)) {
          refuseTheme(join(dir, entry.name), `${source}/${rel}`);
          walk(join(dir, entry.name), `${rel}/`);
        } else lists.skipped.push(`${rel}/`);
        continue;
      }
      const target = useScss && entry.isFile() ? siteScssTarget(rel) : null;
      if (target) {
        if (!entry.name.startsWith('_')) lists.compiled.push({ scss: rel, css: target.css });
      } else if (entry.isFile() && isPublished(rel, layout.folderWp)) {
        lists.files.push(rel);
      } else {
        lists.skipped.push(rel);
      }
    }
  })(join(root, source), '');
  const css = new Set(lists.compiled.map((entry) => entry.css));
  lists.replaced = lists.files.filter((rel) => css.has(rel)).sort();
  lists.files = lists.files.filter((rel) => !css.has(rel)).sort();
  lists.outputs = [...lists.files, ...css].sort();
  lists.skipped.sort();
  return lists;
}

function readManifest(outDir) {
  try {
    const list = JSON.parse(readFileSync(join(outDir, MANIFEST), 'utf8'));
    return Array.isArray(list) ? list.filter((rel) => typeof rel === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Copies the files outside WordPress into the built site and removes the ones an earlier build
 * wrote that are gone from src/. Other files in the built site are never touched.
 * SCSS is compiled by build.js.
 */
export function syncSiteFiles(layout, { root = ROOT, outDir, useScss = true, log = console.log } = {}) {
  const previous = readManifest(outDir);
  const lists = listSiteFiles(layout, { root, useScss });
  if (!layout.site && previous.length === 0) return { ...lists, copied: 0, removed: 0 };
  let copied = 0;
  let removed = 0;

  // Removed first: a file may have become a folder, or only changed its letter case.
  const current = new Set(lists.outputs);
  for (const rel of previous) {
    if (current.has(rel) || rel.split(/[/\\]/).includes('..') || !isPublished(rel, layout.folderWp)) continue;
    try {
      unlinkSync(join(outDir, rel));
      removed++;
    } catch { /* already gone */ }
    if (rel.endsWith('.css') && !current.has(`${rel}.map`)) {
      try { unlinkSync(join(outDir, `${rel}.map`)); } catch { /* no source map */ }
    }
    for (let dir = dirname(rel); dir !== '.'; dir = dirname(dir)) {
      try { rmdirSync(join(outDir, dir)); } catch { break; } // not empty
    }
  }

  for (const rel of lists.files) {
    const src = join(root, layout.source || SRC, rel);
    const dest = join(outDir, rel);
    const from = statSync(src);
    const to = existsSync(dest) ? statSync(dest) : null;
    if (to && to.size === from.size && Math.abs(to.mtimeMs - from.mtimeMs) < 2) continue;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    utimesSync(dest, from.atime, from.mtime); // same date = unchanged at the next build
    copied++;
  }

  const manifest = join(outDir, MANIFEST);
  if (layout.site) {
    if (JSON.stringify(previous) !== JSON.stringify(lists.outputs)) writeFileSync(manifest, JSON.stringify(lists.outputs), 'utf8');
  } else {
    unlinkSync(manifest);
  }

  log(layout.site
    ? `[site] ✓ ${lists.files.length} file(s) outside WordPress, ${copied} copied, ${removed} removed`
    : `[site] src/ is a theme: removed ${removed} file(s) written by an earlier site build`);
  return { ...lists, copied, removed };
}

/** Messages worth showing once per build. */
export function siteWarnings({ outputs, replaced, skipped }) {
  const messages = [];
  if (skipped.length) messages.push(`Not published from src/ (WordPress, private or source files): ${skipped.join(', ')}`);
  if (replaced.length) messages.push(`Compiled from SCSS instead of copied from src/: ${replaced.join(', ')}`);
  const home = outputs.find((rel) => /^index\.html?$/i.test(rel));
  if (home) messages.push(`src/${home} may be shown instead of the WordPress front page (the server picks between ${home} and index.php).`);
  return messages;
}

/** Problems that must stop a deploy: the built site does not have the expected structure. */
export function checkBuiltSite(layout, { root = ROOT, outDir, useScss = true } = {}) {
  if (!layout.site) return [];
  const errors = [];
  const wp = layout.folderWp;
  const bridge = join(outDir, 'index.php');
  if (!existsSync(bridge) || !readFileSync(bridge, 'utf8').includes(`/${wp}/wp-blog-header.php`)) {
    errors.push(`index.php at the site root does not load WordPress from ${wp}/.`);
  }
  if (!existsSync(join(outDir, wp, 'wp-blog-header.php'))) {
    errors.push(`WordPress is missing in ${wp}/. Run npm run wp:download.`);
  }
  const missing = listSiteFiles(layout, { root, useScss }).outputs.filter((rel) => !existsSync(join(outDir, rel)));
  if (missing.length) {
    errors.push(`${missing.length} file(s) outside WordPress were not built: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', ...' : ''}`);
  }
  for (const name of topFolders(outDir)) {
    if (THEME_FOLDER.test(name)) errors.push(`The theme source must not be public: ${name}/`);
  }
  return errors;
}

/**
 * Built files to upload since a deployed commit, or null when that is unknown
 * (no earlier deploy, or src/ was laid out differently then): upload everything.
 * Compiled CSS is always included: one partial can change many files.
 */
export function changedSiteFiles(config, lastSha, { root = ROOT, env = process.env.DEPLOY_ENV, useScss = true } = {}) {
  const layout = resolveSiteLayout(config, { root, env });
  if (!layout.site) return [];
  const source = layout.source || SRC;
  if (!/^[0-9a-f]{7,40}$/.test(lastSha || '')) return null;
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  try {
    const before = selectSite(JSON.parse(git('show', `${lastSha}:deploy-config.json`)), config.site?.name);
    const hadTheme = git('ls-tree', '-d', '--name-only', '-z', lastSha, `${source}/`).split('\0').includes(layout.themeSource);
    const place = ({ site }) => JSON.stringify(site && [site.path, site.source, site.exclude]);
    if (place(before) !== place(config)) return null; // moved, or a site inside this one was added or removed
    if (!hadTheme || before.site_mode !== config.site_mode || usesScss(before) !== usesScss(config)) return null;
    const changed = new Set(git('diff', '--name-only', '-z', '--no-renames', lastSha, 'HEAD', '--', `${source}/`).split('\0'));
    const { files, compiled } = listSiteFiles(layout, { root, useScss });
    return [...files.filter((rel) => changed.has(`${source}/${rel}`)), ...compiled.map((entry) => entry.css)].sort();
  } catch {
    return null;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  const layout = loadSiteLayout();
  const outputs = () => listSiteFiles(layout, { useScss: usesScss(currentConfig()) }).outputs;
  if (command === 'mode') process.stdout.write(layout.site ? 'html_wp' : 'wp');
  else if (command === 'folder_wp') process.stdout.write(layout.folderWp);
  else if (command === 'theme_source') process.stdout.write(layout.themeSource);
  else if (command === 'list') process.stdout.write(outputs().map((rel) => `${rel}\n`).join(''));
  else if (command === 'list0') process.stdout.write(outputs().map((rel) => `${rel}\0`).join(''));
  else {
    console.error('Usage: node scripts/site-layout.js mode|folder_wp|theme_source|list|list0');
    process.exitCode = 1;
  }
}
