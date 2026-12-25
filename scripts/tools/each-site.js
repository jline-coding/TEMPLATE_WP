/**
 * each-site.js — runs a command once per site of deploy-config.json ("sites").
 *
 * Imported first by the commands below. Without "sites", or when DEPLOY_SITE / --site=<name>
 * picks a site, the command simply continues. Otherwise it is started again for every site,
 * one after another, and stops at the first failure. With --watch all sites run together:
 * the first one owns the dev server, the others ask it to reload the browser.
 */
import { spawn, spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { listSites, readConfig, selectSite } from '../site-config.js';
import { findFreePort } from './free-port.js';

const PER_SITE = new Set(['build.js', 'clean.js', 'download-wp.js', 'plugins-pull.js', 'verify-output.js']);
const SCRIPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = resolve(process.argv[1] || '');

function runOneByOne(sites, args) {
  // The WordPress archive is downloaded once and shared by the sites.
  const zipDir = mkdtempSync(join(tmpdir(), 'wp-zip-'));
  let status = 0;
  try {
    for (const site of sites) {
      console.log(`\n━━━ Site ${site.name}: ${site.source}/ → /${site.path} ━━━`);
      const result = spawnSync(process.execPath, [...process.execArgv, script, ...args], {
        stdio: 'inherit', env: { ...process.env, DEPLOY_SITE: site.name, WP_ZIP_DIR: zipDir },
      });
      status = result.status ?? 1;
      if (status !== 0) {
        console.error(`❌ ${basename(script)} failed for the site "${site.name}".`);
        break;
      }
    }
  } finally {
    rmSync(zipDir, { recursive: true, force: true });
  }
  return status;
}

async function watchTogether(sites, args) {
  const port = await findFreePort();
  process.on('SIGINT', () => {}); // Ctrl+C reaches the children too: wait for them
  return new Promise((done) => {
    const children = sites.map((site, index) => spawn(process.execPath, [...process.execArgv, script, ...args], {
      // The IPC channel ends a child when this process disappears, so none is left running.
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, DEPLOY_SITE: site.name, DEV_PORT: String(port), DEV_SERVER: index === 0 ? 'on' : 'off' },
    }));
    // The port the dev server really uses: the other sites send their reloads there.
    children[0].on('message', (message) => {
      if (!message.devPort) return; // `node --watch` (npm run dev:tools) sends messages of its own
      for (const other of children.slice(1)) if (other.connected) other.send(message);
    });
    for (const child of children) {
      child.once('exit', (code) => {
        for (const other of children) if (other !== child) other.kill();
        done(code ?? 0);
      });
    }
  });
}

if (dirname(script) === SCRIPTS_DIR && PER_SITE.has(basename(script))) {
  const siteArg = process.argv.find((arg) => arg.startsWith('--site='));
  if (siteArg) process.env.DEPLOY_SITE = siteArg.slice('--site='.length);
  let sites;
  try {
    const config = readConfig();
    sites = listSites(config);
    selectSite(config, process.env.DEPLOY_SITE); // reports an unknown name
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
  if (sites.length && !process.env.DEPLOY_SITE) {
    const args = process.argv.slice(2);
    process.exit(args.includes('--watch') ? await watchTogether(sites, args) : runOneByOne(sites, args));
  }
}
