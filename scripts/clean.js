/**
 * clean.js — Remove the theme output from public folder (keeps WP core intact)
 */
import './tools/each-site.js'; // first: with "sites", runs this command for every site
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, rmSync } from 'fs';
import { currentConfig } from './site-config.js';
import { loadSiteLayout } from './site-layout.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

// Read theme_name from deploy-config.json (sync with build.js)
function resolveProjectName() {
  const config = currentConfig();
  return (config.theme_name && config.theme_name.trim()) || 'original-theme';
}
// Read source_folder from deploy-config.json
function resolveSourceFolder() {
  const config = currentConfig();
  return (config.source_folder && config.source_folder.trim()) || 'public';
}

const PROJECT_NAME = resolveProjectName();
const SOURCE_FOLDER_NAME = resolveSourceFolder();
const FOLDER_WP = loadSiteLayout().folderWp;
const THEME_DIR = FOLDER_WP
  ? resolve(ROOT, SOURCE_FOLDER_NAME, FOLDER_WP, 'wp-content', 'themes', PROJECT_NAME)
  : resolve(ROOT, SOURCE_FOLDER_NAME, 'wp-content', 'themes', PROJECT_NAME);

console.log('╔══════════════════════════════════════╗');
console.log('║         Clean Theme Output           ║');
console.log('╚══════════════════════════════════════╝\n');

if (existsSync(THEME_DIR)) {
  rmSync(THEME_DIR, { recursive: true, force: true });
  console.log(`✓ Removed theme directory: ${THEME_DIR}\n`);
} else {
  console.log(`✓ Theme directory does not exist, nothing to clean.\n`);
}
