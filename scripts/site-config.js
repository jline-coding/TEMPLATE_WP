/**
 * site-config.js — reads deploy-config.json: one WordPress site, or several with "sites".
 *
 * Without "sites" the file is used as it is (one site, src/ → public/ → <project_dir>/).
 *
 * With "sites" every entry is its own WordPress (own core, database, theme and plugins).
 * The key is the URL path of the site, and the same path is used everywhere:
 *
 *   "/"         src/          → public/          → <project_dir>/           name: main
 *   "/recruit"  src/recruit/  → public/recruit/  → <project_dir>/recruit/   name: recruit
 *
 * Settings outside "sites" are shared; a site overrides them, also inside "production"/"test".
 * "source" moves the source of a site to another folder in src/. A "project_dir" written inside
 * a site is the exact folder on the server (nothing is appended).
 * Plugins: see site-plugins.js (plugins/x/ for every site, plugins/<name>/x/ for one site).
 *
 * The commands run for every site (tools/each-site.js). DEPLOY_SITE or --site=<name> picks one.
 *
 * Usage: node scripts/site-config.js names [name]   Site names as a JSON array (for GitHub Actions)
 *        node scripts/site-config.js resolve        Settings of the site in DEPLOY_SITE as JSON
 */
import { existsSync, readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_FILE = 'deploy-config.json';
const ENVIRONMENTS = ['production', 'test'];
/** Name of the site at "/", and of the only site when there is no "sites". */
const MAIN = 'main';
const WP_CORE = ['wp-admin', 'wp-content', 'wp-includes'];

const join = (...parts) => parts.filter(Boolean).join('/');
const isInside = (child, parent) => child !== parent && (parent === '' || child.startsWith(`${parent}/`));

/** "/lp/2026/" → "lp/2026". Letters, numbers, "-" and "_" only, so a path never leaves its folder. */
function cleanPath(value, label) {
  const path = String(value).trim().replace(/^\/+|\/+$/g, '');
  if (path && !/^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/.test(path)) {
    throw new Error(`Invalid ${label} in ${CONFIG_FILE}: ${JSON.stringify(value)}. Use letters, numbers, "-" and "_", for example "/recruit".`);
  }
  return path;
}

/**
 * The entries of "sites", parents before the sites inside them. [] without "sites".
 * Throws when two sites would share or overwrite each other's files.
 * @returns {{ name: string, path: string, source: string, values: object }[]}
 */
export function listSites(config) {
  if (config.sites === undefined || config.sites === null) return [];
  if (typeof config.sites !== 'object' || Array.isArray(config.sites) || !Object.keys(config.sites).length) {
    throw new Error(`"sites" in ${CONFIG_FILE} must list at least one site, for example "sites": { "/": { ... }, "/recruit": { ... } }.`);
  }
  const sites = Object.entries(config.sites).map(([key, values]) => {
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error(`"sites" → "${key}" in ${CONFIG_FILE} must be an object.`);
    if (values.source_folder !== undefined) throw new Error(`"source_folder" is shared by all sites: write it outside "sites", not in "${key}".`);
    const path = cleanPath(key, 'site path');
    const source = values.source ? cleanPath(values.source, '"source"') : join('src', path);
    if (source !== 'src' && !isInside(source, 'src')) throw new Error(`"source" of the site "${key}" must be a folder in src/, not "${source}".`);
    return { name: path.replace(/\//g, '-') || MAIN, path, source, values };
  });
  const depth = ({ path }) => (path ? path.split('/').length : 0);
  sites.sort((a, b) => depth(a) - depth(b));

  for (const a of sites) {
    const settings = { ...config, ...a.values };
    const wpFolder = typeof settings.folder_wp === 'string' ? settings.folder_wp.trim().replace(/^\/+|\/+$/g, '') : '';
    for (const b of sites) {
      if (a === b) continue;
      if (a.name === b.name || a.path.toLowerCase() === b.path.toLowerCase()) throw new Error(`Two sites have the same name "${a.name}" in ${CONFIG_FILE}.`);
      if (a.source === b.source) throw new Error(`The sites "/${a.path}" and "/${b.path}" both use ${a.source}/.`);
      if (settings.site_mode !== 'html_wp' && isInside(b.source, a.source)) {
        throw new Error(`The site "/${b.path}" (${b.source}/) is inside the theme of "/${a.path}" (${a.source}/ is the theme with "site_mode": "wp"). `
          + `Move that theme to its own folder and name it with "source", for example "source": "src/${a.name}", or use "site_mode": "html_wp".`);
      }
      const wp = join(a.path, wpFolder);
      if ((wpFolder && b.path === wp) || WP_CORE.some((dir) => b.path === join(wp, dir) || isInside(b.path, join(wp, dir)))) {
        throw new Error(`The site "/${b.path}" is the WordPress folder of "/${a.path}". Use another path or "folder_wp".`);
      }
    }
  }
  return sites;
}

/**
 * The settings of one site in the single-site form every script understands.
 * "site" is only present with "sites": { name, path, source, exclude, others }.
 * @param {string} [name] Site name. Empty = the first site.
 */
export function selectSite(config, name = '') {
  const sites = listSites(config);
  if (!sites.length) {
    if (name && name !== MAIN) throw new Error(`Unknown site "${name}": ${CONFIG_FILE} has no "sites".`);
    return config;
  }
  const site = name ? sites.find((entry) => entry.name === name) : sites[0];
  if (!site) throw new Error(`Unknown site "${name}". Sites in ${CONFIG_FILE}: ${sites.map((entry) => entry.name).join(', ')}.`);

  const { sites: _all, ...shared } = config;
  const { source: _source, ...values } = site.values;
  const merged = { ...shared, ...values };
  const inProject = (dir) => (dir ? join(dir, site.path) : dir);
  merged.source_folder = join(String(shared.source_folder || '').trim() || 'public', site.path);
  merged.project_dir = values.project_dir || inProject(shared.project_dir);
  for (const env of ENVIRONMENTS) {
    if (!shared[env] && !values[env]) continue;
    merged[env] = { ...shared[env], ...values[env] };
    const dir = values[env]?.project_dir || values.project_dir || inProject(shared[env]?.project_dir);
    if (dir) merged[env].project_dir = dir;
  }

  // Folders of the other sites, seen from this one: never part of its static files.
  const exclude = new Set();
  for (const other of sites) {
    if (other === site) continue;
    if (isInside(other.source, site.source)) exclude.add(other.source.slice(site.source.length + 1));
    if (isInside(other.path, site.path)) exclude.add(site.path ? other.path.slice(site.path.length + 1) : other.path);
  }
  const others = sites.filter((other) => other !== site).map((other) => other.name);
  merged.site = { name: site.name, path: site.path, source: site.source, exclude: [...exclude].sort(), others };
  return merged;
}

/** deploy-config.json as written. {} (defaults) when there is no file; a syntax error is reported. */
export function readConfig(root = ROOT) {
  const file = resolve(root, CONFIG_FILE);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${CONFIG_FILE} is not valid JSON: ${err.message}`);
  }
}

/** Settings of the site in DEPLOY_SITE (the first site when it is not set). */
export function currentConfig(root = ROOT) {
  return selectSite(readConfig(root), process.env.DEPLOY_SITE);
}

/** Same for a deploy: with "sites", never guess which site is meant. */
export function deployConfig(root = ROOT) {
  const config = readConfig(root);
  if (listSites(config).length && !process.env.DEPLOY_SITE) throw new Error(`Set DEPLOY_SITE: ${CONFIG_FILE} has several sites.`);
  return selectSite(config, process.env.DEPLOY_SITE);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, name] = process.argv.slice(2);
    if (command === 'names') {
      const config = readConfig();
      if (name && name !== 'all') selectSite(config, name); // reports an unknown name
      const names = listSites(config).map((site) => site.name);
      process.stdout.write(JSON.stringify(name && name !== 'all' ? [name] : names.length ? names : [MAIN]));
    } else if (command === 'resolve') {
      process.stdout.write(`${JSON.stringify(deployConfig(), null, 2)}\n`);
    } else {
      throw new Error('Usage: node scripts/site-config.js names [name] | resolve');
    }
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exitCode = 1;
  }
}
