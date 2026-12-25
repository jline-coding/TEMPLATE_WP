/**
 * scripts/verify-output.js
 * Checks the built theme (and plugins) right before a deploy or release.
 * Paths come from deploy-config.json: source_folder, folder_wp, theme_name.
 *
 * Errors (block the deploy) are limited to the built output being missing or unsafe:
 *   - the theme folder is missing, or WordPress would not recognise it (style.css header, index.php)
 *   - secrets or tooling are inside the theme: .env files, SSH keys, __workbench, node_modules, .git
 *   - .env files or SSH keys inside the plugins folder
 *   - with "site_mode": "html_wp": index.php, WordPress or a page is not where it must be
 * Everything else is a warning (printed, never blocking). PHP code is the developer's own
 * responsibility, so PHP findings never block a deploy:
 *   - PHP syntax errors (checked with the PHP CLI when available), require/include of a missing file
 *   - a child theme ("Template:" in style.css) whose parent theme is not in the built WordPress
 *   - no stylesheet in the theme, empty CSS or JS files, source files (.scss, .ejs, .map) outside vendor/
 *
 * Usage: node scripts/verify-output.js
 */
import './tools/each-site.js'; // first: with "sites", runs this command for every site
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { spawnSync } from 'child_process';
import { dirname, extname, join, relative, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { currentConfig } from './site-config.js';
import { checkBuiltSite, loadSiteLayout } from './site-layout.js';
import { USE_SCSS } from './tools/config.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const FORBIDDEN_DIRS = new Set(['__workbench', 'node_modules', '.git']);
const SECRET_FILE = /^(\.env(\..*)?|id_rsa.*|id_ed25519.*)$/i;
const SOURCE_EXTS = new Set(['.scss', '.sass', '.ejs', '.map']);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push({ path: full, dir: true });
      walk(full, out);
    } else if (entry.isFile()) {
      out.push({ path: full, dir: false });
    }
  }
  return out;
}

/** Where the build writes the theme and plugins, from deploy-config.json. */
export function resolveOutputPaths(config, root = ROOT) {
  const source = config.source_folder || 'public';
  const folderWp = typeof config.folder_wp === 'string' ? config.folder_wp.trim() : '';
  const theme = (config.theme_name || '').trim() || 'original-theme';
  const wpDir = resolve(root, source, folderWp);
  return {
    theme,
    themeDir: join(wpDir, 'wp-content', 'themes', theme),
    pluginsDir: join(wpDir, 'wp-content', 'plugins'),
  };
}

/** Folder name of the parent theme ("Template:" in style.css), or '' when it is not a child theme. */
export function parentTheme(themeDir) {
  const style = join(themeDir, 'style.css');
  if (!existsSync(style)) return '';
  return readFileSync(style, 'utf8').slice(0, 8192).match(/^[ \t/*#@]*Template\s*:[ \t]*([a-zA-Z0-9_-]+)[ \t*/]*$/im)?.[1] || '';
}

function findPhp(php) {
  return spawnSync(php, ['-n', '-v'], { encoding: 'utf8' }).status === 0;
}

export function verifyOutput({ themeDir, pluginsDir, theme }, { php = process.env.PHP_BINARY || 'php' } = {}) {
  const errors = [];
  const warnings = [];
  const label = (base, p) => relative(base, p).split(sep).join('/');

  if (!existsSync(themeDir) || !statSync(themeDir).isDirectory()) {
    errors.push(`The theme "${theme}" was not built: ${themeDir} does not exist.`);
    return { errors, warnings };
  }

  const styleCss = join(themeDir, 'style.css');
  if (!existsSync(styleCss)) errors.push('style.css is missing: WordPress will not recognise the theme.');
  else if (!/^[ \t\/*#@]*Theme Name\s*:/im.test(readFileSync(styleCss, 'utf8').slice(0, 8192))) {
    errors.push('style.css has no "Theme Name:" header: WordPress will not recognise the theme.');
  }
  const parent = parentTheme(themeDir);
  if (parent && !existsSync(join(dirname(themeDir), parent, 'style.css'))) {
    warnings.push(`The parent theme "${parent}" is not in the build: it must already be installed on the server.`);
  }
  if (!existsSync(join(themeDir, 'index.php'))) errors.push('index.php is missing: WordPress requires it in every theme.');

  const entries = walk(themeDir);
  const phpFiles = [];
  let hasCss = false;
  for (const { path, dir } of entries) {
    const rel = label(themeDir, path);
    const parts = rel.split('/');
    const name = parts[parts.length - 1];
    if (dir) {
      if (FORBIDDEN_DIRS.has(name)) errors.push(`Must not be deployed: theme/${rel}/`);
      continue;
    }
    if (parts.some((p) => FORBIDDEN_DIRS.has(p))) continue; // already reported with its folder
    if (SECRET_FILE.test(name)) errors.push(`Secret file must not be deployed: theme/${rel}`);
    const ext = extname(name).toLowerCase();
    if (ext === '.php') phpFiles.push(path);
    if (ext === '.css') hasCss = true;
    if (SOURCE_EXTS.has(ext) && !parts.includes('vendor')) warnings.push(`Source file in the theme: ${rel}`);
    if ((ext === '.css' || ext === '.js') && statSync(path).size === 0) warnings.push(`Empty file in the theme: ${rel}`);
  }
  if (!hasCss) warnings.push('The theme has no stylesheet.');

  if (existsSync(pluginsDir)) {
    for (const { path, dir } of walk(pluginsDir)) {
      if (dir) continue;
      const name = path.split(sep).pop();
      if (SECRET_FILE.test(name)) errors.push(`Secret file must not be deployed: plugins/${label(pluginsDir, path)}`);
    }
  }

  // require/include of a fixed path inside the theme (warning only: PHP is the developer's call).
  // Paths built from variables are not checked.
  const INCLUDE = /\b(require|include)(?:_once)?\s*\(?\s*(get_template_directory\s*\(\s*\)|get_stylesheet_directory\s*\(\s*\)|__DIR__|dirname\s*\(\s*__FILE__\s*\))\s*\.\s*(['"])([^'"$]+)\3/g;
  for (const file of phpFiles) {
    const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*(?:\/\/|#).*$/gm, '');
    for (const [, kind, base, , target] of code.matchAll(INCLUDE)) {
      const from = /^(?:__DIR__|dirname)/.test(base) ? dirname(file) : themeDir;
      if (existsSync(join(from, target))) continue;
      warnings.push(`theme/${label(themeDir, file)} ${kind}s a missing file: ${target}${kind === 'require' ? ' (fatal error on the server)' : ''}`);
    }
  }

  if (phpFiles.length) {
    if (!findPhp(php)) {
      warnings.push('PHP CLI is not available: the theme PHP syntax check was skipped (set PHP_BINARY to enable it).');
    } else {
      for (const file of phpFiles) {
        const lint = spawnSync(php, ['-n', '-l', file], { encoding: 'utf8' });
        if (lint.status !== 0) {
          const detail = (lint.stdout + lint.stderr).split(/\r?\n/).find((l) => /error/i.test(l)) || 'syntax error';
          warnings.push(`PHP syntax error in theme/${label(themeDir, file)} (with the CI PHP version): ${detail.trim()}`);
        }
      }
    }
  }

  return { errors, warnings };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = currentConfig();
  const layout = loadSiteLayout();
  const paths = resolveOutputPaths({ ...config, folder_wp: layout.folderWp });
  const { errors, warnings } = verifyOutput(paths);
  errors.push(...checkBuiltSite(layout, { outDir: resolve(ROOT, config.source_folder || 'public'), useScss: USE_SCSS }));
  const inCi = process.env.GITHUB_ACTIONS === 'true';
  for (const w of warnings) console.log(inCi ? `::warning::${w}` : `⚠️  ${w}`);
  for (const e of errors) console.log(inCi ? `::error::${e}` : `❌ ${e}`);
  if (errors.length) {
    console.log(`\n❌ Build output check failed (${errors.length} error(s)). Nothing was deployed.`);
    process.exit(1);
  }
  console.log(`✅ Build output check passed: theme "${paths.theme}"${warnings.length ? ` (${warnings.length} warning(s))` : ''}`);
}
