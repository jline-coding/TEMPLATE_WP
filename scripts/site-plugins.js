/**
 * site-plugins.js — which plugins in plugins/ and dev_plugins/ belong to a site.
 *
 * Without "sites" in deploy-config.json: everything in the folder.
 * With "sites":
 *   plugins/advanced-custom-fields/     used by every site
 *   plugins/recruit/contact-form-7/     used by the site "recruit" only, and preferred there
 *                                       over the same plugin directly in plugins/
 * dev_plugins/ works the same way.
 *
 * The build copies these plugins and the SSH and FTP deploys upload them. Other plugins on the
 * server (installed in the admin screen, or shipped with WordPress) are never touched.
 *
 * Usage: node scripts/site-plugins.js     Plugins of the site in DEPLOY_SITE, one per line
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { currentConfig } from './site-config.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FOLDERS = ['plugins', 'dev_plugins'];

const entries = (root, folder) => (existsSync(join(root, folder))
  ? readdirSync(join(root, folder)).filter((name) => !name.startsWith('.')).map((name) => ({ name, source: `${folder}/${name}` }))
  : []);

/** A single file (index.php, hello.php), or a folder with a PHP file that has a "Plugin Name:" header. */
function isPlugin(path) {
  if (!statSync(path).isDirectory()) return true;
  return readdirSync(path).some((name) => /\.php$/i.test(name) && statSync(join(path, name)).isFile()
    && /Plugin Name\s*:/i.test(readFileSync(join(path, name), 'utf8').slice(0, 8192)));
}

/** The folder where plugins of this site only are kept. */
export const ownPluginFolder = (config, folder) => (config.site ? `${folder}/${config.site.name}` : folder);

/**
 * The plugins of one site from "plugins" or "dev_plugins".
 * @returns {{ name: string, source: string }[]} source is relative to the project.
 */
export function listPlugins(config, folder, root = ROOT) {
  const own = entries(root, ownPluginFolder(config, folder));
  if (!config.site) return own;
  const taken = new Set([config.site.name, ...config.site.others, ...own.map((plugin) => plugin.name)]);
  return [...entries(root, folder).filter(({ name, source }) => !taken.has(name) && isPlugin(join(root, source))), ...own];
}

/** Folders that are neither a plugin nor named after a site: a typo, or a site that was removed. */
export function unknownPluginFolders(config, folder, root = ROOT) {
  if (!config.site) return [];
  const sites = new Set([config.site.name, ...config.site.others]);
  return entries(root, folder).filter(({ name, source }) => !sites.has(name) && !isPlugin(join(root, source))).map(({ source }) => source);
}

/**
 * Where a file of plugins/ or dev_plugins/ goes in wp-content/plugins/ of this site
 * ("recruit/forms/a.php" → "forms/a.php"), or null when the site does not use it.
 */
export function pluginTarget(config, folder, file, root = ROOT) {
  if (!config.site) return file;
  const [top, ...rest] = file.split('/');
  if (top === config.site.name) return rest.join('/') || null;
  if (config.site.others.includes(top) || existsSync(join(root, folder, config.site.name, top))) return null;
  return file;
}

/** Names of all plugins this repository manages for the site. */
export const managedPlugins = (config, root = ROOT) => [
  ...new Set(FOLDERS.flatMap((folder) => listPlugins(config, folder, root).map((plugin) => plugin.name))),
].sort();

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(managedPlugins(currentConfig()).map((name) => `${name}\n`).join(''));
}
