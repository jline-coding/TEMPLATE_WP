/**
 * plugins-pull.js — Sync plugins FROM WordPress runtime BACK to source
 *
 * Scans public/wp-content/plugins/ and compares it with plugins/ (git source).
 * Lists new/changed plugins and lets you choose which to pull.
 *
 * Usage:
 *   npm run plugins:pull          → Interactive mode (asks which plugins)
 *   npm run plugins:pull -- --all → Pull all new/changed plugins
 *   npm run plugins:pull -- --dry → Scan only, no copy
 */

import { resolve, dirname, relative, join } from 'path';
import { fileURLToPath } from 'url';
import {
  readFileSync, existsSync, readdirSync, statSync,
  mkdirSync, copyFileSync, rmSync,
} from 'fs';
import { createHash } from 'crypto';
import { createInterface } from 'readline';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

// ─────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────
function resolveSourceFolder() {
  try {
    const config = JSON.parse(readFileSync(resolve(ROOT, 'deploy-config.json'), 'utf8'));
    if (config.source_folder && config.source_folder.trim() !== '') {
      return config.source_folder.trim();
    }
  } catch { /* fallback */ }
  return 'public';
}

function resolveFolderWp() {
  try {
    const config = JSON.parse(readFileSync(resolve(ROOT, 'deploy-config.json'), 'utf8'));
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

const SOURCE_FOLDER = resolveSourceFolder();
const FOLDER_WP = resolveFolderWp();
const PLUGINS_SRC = resolve(ROOT, 'plugins');
const DEV_PLUGINS_SRC = resolve(ROOT, 'dev_plugins');
const PLUGINS_WP = FOLDER_WP
  ? resolve(ROOT, SOURCE_FOLDER, FOLDER_WP, 'wp-content', 'plugins')
  : resolve(ROOT, SOURCE_FOLDER, 'wp-content', 'plugins');

const FLAG_ALL = process.argv.includes('--all');
const FLAG_DRY = process.argv.includes('--dry');

// ─────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────
const norm = (p) => p.replace(/\\/g, '/');

function walkSync(dir) {
  const results = [];
  if (!existsSync(dir)) return results;
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSync(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

function fileHash(filePath) {
  try {
    const content = readFileSync(filePath);
    return createHash('md5').update(content).digest('hex');
  } catch {
    return null;
  }
}

function getPluginEntries(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).map(e => ({
    name: e.name,
    isDir: e.isDirectory(),
    path: join(dir, e.name),
  }));
}

/**
 * Compare a WP plugin with its source copy in detail.
 * Returns the lists of added/modified/deleted files.
 */
function comparePlugin(wpPath, srcPath) {
  const isWpDir = existsSync(wpPath) && statSync(wpPath).isDirectory();
  const isSrcDir = existsSync(srcPath) && statSync(srcPath).isDirectory();

  // Single file (e.g. hello.php)
  if (!isWpDir && !isSrcDir) {
    const h1 = fileHash(wpPath);
    const h2 = fileHash(srcPath);
    if (h1 && h2 && h1 !== h2) {
      return { added: [], modified: [norm(relative(dirname(wpPath), wpPath))], deleted: [], unchanged: [] };
    }
    return { added: [], modified: [], deleted: [], unchanged: [norm(relative(dirname(wpPath), wpPath))] };
  }

  const wpFiles = walkSync(wpPath).map(f => ({ rel: norm(relative(wpPath, f)), path: f }));
  const srcFiles = walkSync(srcPath).map(f => ({ rel: norm(relative(srcPath, f)), path: f }));
  const wpMap = new Map(wpFiles.map(f => [f.rel, f]));
  const srcMap = new Map(srcFiles.map(f => [f.rel, f]));

  const added = [];
  const modified = [];
  const deleted = [];
  const unchanged = [];

  for (const [rel, wpFile] of wpMap) {
    if (!srcMap.has(rel)) {
      added.push(rel);
    } else {
      const h1 = fileHash(wpFile.path);
      const h2 = fileHash(srcMap.get(rel).path);
      if (h1 !== h2) {
        modified.push(rel);
      } else {
        unchanged.push(rel);
      }
    }
  }

  for (const [rel] of srcMap) {
    if (!wpMap.has(rel)) {
      deleted.push(rel);
    }
  }

  return { added, modified, deleted, unchanged };
}

function copyRecursive(src, dest) {
  if (!existsSync(src)) return 0;
  const stat = statSync(src);
  if (stat.isFile()) {
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    return 1;
  }

  let count = 0;
  const files = walkSync(src);
  for (const file of files) {
    const rel = relative(src, file);
    const destFile = join(dest, rel);
    mkdirSync(dirname(destFile), { recursive: true });
    copyFileSync(file, destFile);
    count++;
  }
  return count;
}

function ask(rl, question) {
  return new Promise(resolve => rl.question(question, resolve));
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function getDirSize(dirPath) {
  let total = 0;
  for (const f of walkSync(dirPath)) {
    try { total += statSync(f).size; } catch { /* ignore */ }
  }
  return total;
}

// ─────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────
async function main() {
  console.log('');
  console.log('╔══════════════════════════════════════════════╗');
  console.log('║      📦 Plugin Pull (WP → Source)            ║');
  console.log('╚══════════════════════════════════════════════╝');
  console.log('');
  console.log(`  WP runtime : ${norm(relative(ROOT, PLUGINS_WP))}/`);
  console.log(`  Source     : ${norm(relative(ROOT, PLUGINS_SRC))}/`);
  if (FLAG_DRY) console.log('  Mode       : 🔍 Dry run (scan only, no copy)');
  if (FLAG_ALL) console.log('  Mode       : ⚡ Auto pull all');
  console.log('');

  // ── Validate ──
  if (!existsSync(PLUGINS_WP)) {
    console.log(`❌ WP plugins directory does not exist: ${PLUGINS_WP}`);
    console.log('   Run "npm run wp:download && npm run build" first.\n');
    process.exit(1);
  }

  // ── Scan & Compare ──
  const wpEntries = getPluginEntries(PLUGINS_WP);
  const srcEntries = getPluginEntries(PLUGINS_SRC);
  const srcNames = new Set(srcEntries.map(e => e.name));
  const wpNames = new Set(wpEntries.map(e => e.name));

  // Dev plugins (excluded from pull)
  const devPluginNames = new Set(
    existsSync(DEV_PLUGINS_SRC)
      ? getPluginEntries(DEV_PLUGINS_SRC).map(e => e.name)
      : []
  );

  const newPlugins = [];
  const changedPlugins = [];
  const unchangedPlugins = [];
  const skippedDevPlugins = [];

  console.log('🔍 Scanning and comparing plugins...\n');

  for (const wpEntry of wpEntries) {
    // Skip plugins that belong to dev_plugins/
    if (devPluginNames.has(wpEntry.name)) {
      skippedDevPlugins.push(wpEntry.name);
      continue;
    }

    if (srcNames.has(wpEntry.name)) {
      // Plugin exists in both places → compare in detail
      const srcPath = join(PLUGINS_SRC, wpEntry.name);
      const diff = comparePlugin(wpEntry.path, srcPath);

      if (diff.added.length > 0 || diff.modified.length > 0 || diff.deleted.length > 0) {
        changedPlugins.push({ name: wpEntry.name, isDir: wpEntry.isDir, diff });
      } else {
        unchangedPlugins.push(wpEntry.name);
      }
    } else {
      // New plugin (in WP but not yet in source)
      const fileCount = wpEntry.isDir ? walkSync(wpEntry.path).length : 1;
      const size = wpEntry.isDir ? getDirSize(wpEntry.path) : statSync(wpEntry.path).size;
      newPlugins.push({ name: wpEntry.name, isDir: wpEntry.isDir, fileCount, size });
    }
  }

  // Plugin only in source, not in WP
  const deletedPlugins = srcEntries.filter(e => !wpNames.has(e.name)).map(e => e.name);

  // ── Display Results ──
  if (newPlugins.length > 0) {
    console.log('  ✚ New (in WP, not yet in plugins/):');
    newPlugins.forEach((p, i) => {
      const label = p.isDir ? `${p.fileCount} files, ${formatSize(p.size)}` : formatSize(p.size);
      console.log(`    ${i + 1}. ${p.name}${p.isDir ? '/' : ''}  (${label})`);
    });
    console.log('');
  }

  if (changedPlugins.length > 0) {
    console.log('  ↻ Changed (WP differs from plugins/ source):');
    changedPlugins.forEach((p, i) => {
      const d = p.diff;
      const parts = [];
      if (d.added.length) parts.push(`+${d.added.length} new`);
      if (d.modified.length) parts.push(`~${d.modified.length} modified`);
      if (d.deleted.length) parts.push(`-${d.deleted.length} deleted`);
      console.log(`    ${newPlugins.length + i + 1}. ${p.name}${p.isDir ? '/' : ''}  (${parts.join(', ')})`);
    });
    console.log('');
  }

  if (unchangedPlugins.length > 0) {
    console.log(`  ✓ In sync (${unchangedPlugins.length} unchanged plugins):`);
    console.log(`    ${unchangedPlugins.join(', ')}`);
    console.log('');
  }

  if (skippedDevPlugins.length > 0) {
    console.log(`  🔧 Dev plugins (managed in dev_plugins/, skipped):`);
    console.log(`    ${skippedDevPlugins.join(', ')}`);
    console.log('');
  }

  if (deletedPlugins.length > 0) {
    console.log('  ⚠ Only in plugins/ (not in WP):');
    console.log(`    ${deletedPlugins.join(', ')}`);
    console.log('');
  }

  // ── Nothing to pull ──
  const pullable = [...newPlugins, ...changedPlugins];
  if (pullable.length === 0) {
    console.log('✅ All plugins are in sync. Nothing to pull.\n');
    process.exit(0);
  }

  if (FLAG_DRY) {
    console.log(`🔍 Dry run complete. ${pullable.length} plugins can be pulled.\n`);
    process.exit(0);
  }

  // ── Select plugins to pull ──
  let selected;

  if (FLAG_ALL) {
    selected = pullable;
    console.log(`⚡ Auto pull ${selected.length} plugin...\n`);
  } else {
    console.log('─────────────────────────────────────────────');
    console.log(`📋 ${pullable.length} plugins can be pulled into plugins/:\n`);
    pullable.forEach((p, i) => {
      const isNew = i < newPlugins.length;
      const label = isNew ? '✚ New' : '↻ Modified';
      console.log(`  ${i + 1}. [${label}] ${p.name}`);
    });
    console.log('');

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await ask(rl, '  Enter numbers to select (e.g. 1,3 | all | skip): ');
    rl.close();

    const trimmed = (answer || '').trim().toLowerCase();

    if (!trimmed || trimmed === 'skip' || trimmed === 's') {
      console.log('\n⏭ Skipped. No plugins pulled.\n');
      process.exit(0);
    }

    if (trimmed === 'all' || trimmed === 'a') {
      selected = pullable;
    } else {
      const indices = trimmed
        .split(/[,\s]+/)
        .map(s => parseInt(s, 10) - 1)
        .filter(i => i >= 0 && i < pullable.length);

      if (indices.length === 0) {
        console.log('\n⚠ No valid plugin selected.\n');
        process.exit(0);
      }

      // Remove duplicates
      selected = [...new Set(indices)].map(i => pullable[i]);
    }
  }

  // ── Execute pull ──
  console.log('');
  mkdirSync(PLUGINS_SRC, { recursive: true });

  let totalFiles = 0;

  for (const plugin of selected) {
    const wpPath = join(PLUGINS_WP, plugin.name);
    const srcPath = join(PLUGINS_SRC, plugin.name);
    const isNew = newPlugins.some(p => p.name === plugin.name);

    // Delete the old source before copying (removes stale files)
    if (existsSync(srcPath)) {
      rmSync(srcPath, { recursive: true, force: true });
    }

    const count = copyRecursive(wpPath, srcPath);
    totalFiles += count;

    console.log(`  ${isNew ? '✚' : '↻'} ${plugin.name} → plugins/${plugin.name}  (${count} file${count > 1 ? 's' : ''})`);
  }

  console.log(`\n✅ Pulled ${selected.length} plugins (${totalFiles} files) into plugins/`);
  console.log('   → Review and commit to git.\n');
}

main().catch(err => {
  console.error('\n❌ Error:', err.message);
  process.exit(1);
});
