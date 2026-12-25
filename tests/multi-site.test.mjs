// "sites" in deploy-config.json: several WordPress sites in one repository, each with its own core, theme and plugins.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import AdmZip from 'adm-zip';
import { listSites, selectSite } from '../scripts/site-config.js';
import { changedSiteFiles } from '../scripts/site-layout.js';
import { listPlugins, managedPlugins, pluginTarget, unknownPluginFolders } from '../scripts/site-plugins.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = {
  project_dir: 'demo_web', source_folder: 'public', use_webp: false, use_scss: false,
  sites: {
    '/word': { theme_name: 'child', site_mode: 'wp', folder_wp: '' },
    '/': { theme_name: 'corp', site_mode: 'html_wp', folder_wp: 'wp' },
    '/recruit': { theme_name: 'rec', site_mode: 'html_wp', folder_wp: 'wp' },
  },
  production: { deploy_method: 'zip', server: '' },
  test: { deploy_method: 'ssh', server: 'SRV', basic_auth: { username: 'u', password: 'p' } },
};
const plugin = (name) => `<?php /* Plugin Name: ${name} */`;
const css = (name, extra = '') => `/*\n Theme Name: ${name}\n${extra}*/`;

function project(t, config = CONFIG) {
  const dir = fs.mkdtempSync(path.join(root, '.template-test-'));
  const cleanup = [];
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const write = (file, content = 'x') => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  };
  fs.cpSync(path.join(root, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  write('package.json', '{"type":"module"}');
  write('deploy-config.json', JSON.stringify(config));
  write('src/wp_theme/style.css', css('Corp'));
  write('src/wp_theme/index.php', '<?php // corp');
  write('src/about.html', 'corp about');
  write('src/recruit/wp_theme/style.css', css('Recruit'));
  write('src/recruit/wp_theme/index.php', '<?php // recruit');
  write('src/recruit/index.php', 'replaced by the bridge');
  write('src/recruit/career.html', 'career');
  write('src/word/style.css', css('Word', ' Template: twentyseventeen\n'));
  write('src/word/index.php', '<?php // word');
  const env = (site = '') => ({ ...process.env, DEPLOY_ENV: '', DEPLOY_SITE: site, WP_ZIP_DIR: '' });
  const run = (file, args = [], { site, node = [] } = {}) => spawnSync(process.execPath, [...node, path.join(dir, 'scripts', file), ...args], {
    cwd: dir, encoding: 'utf8', timeout: 30000, env: env(site),
  });
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  const has = (file) => fs.existsSync(path.join(dir, file));
  const read = (file) => (has(file) ? fs.readFileSync(path.join(dir, file), 'utf8') : '');
  const files = (sub) => fs.readdirSync(path.join(dir, sub), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort();
  return { dir, cleanup, write, env, run, ok, has, read, files };
}

test('a site takes the shared settings, its own ones, and its path in every folder', () => {
  assert.deepEqual(listSites(CONFIG).map((s) => s.name), ['main', 'word', 'recruit'], 'parents first');
  const main = selectSite(CONFIG, 'main');
  assert.deepEqual([main.source_folder, main.project_dir, main.theme_name], ['public', 'demo_web', 'corp']);
  assert.deepEqual(main.site, { name: 'main', path: '', source: 'src', exclude: ['recruit', 'word'], others: ['word', 'recruit'] });
  const recruit = selectSite(CONFIG, 'recruit');
  assert.deepEqual([recruit.source_folder, recruit.project_dir, recruit.site.source], ['public/recruit', 'demo_web/recruit', 'src/recruit']);
  assert.deepEqual(recruit.test, CONFIG.test);
  assert.equal(recruit.sites, undefined);

  // Another server, folder or password for one site; a deeper path; the shared folder per environment
  const custom = selectSite({
    ...CONFIG,
    production: { deploy_method: 'ssh', server: 'A', project_dir: 'public_html' },
    sites: { ...CONFIG.sites, '/lp/2026/': { folder_wp: 'wp', wp_version: '6.7.1', test: { server: 'B', project_dir: 'own', basic_auth: null } } },
  }, 'lp-2026');
  assert.deepEqual(custom.test, { deploy_method: 'ssh', server: 'B', project_dir: 'own', basic_auth: null });
  assert.deepEqual([custom.production.project_dir, custom.project_dir, custom.wp_version], ['public_html/lp/2026', 'demo_web/lp/2026', '6.7.1']);

  // One site, as before
  const single = { theme_name: 'x', project_dir: 'y' };
  assert.equal(selectSite(single), single);
  assert.equal(selectSite(single, 'main'), single);
  assert.throws(() => selectSite(single, 'recruit'), /has no "sites"/);
  assert.throws(() => selectSite(CONFIG, 'blog'), /Unknown site "blog".*main, word, recruit/);
});

test('sites that would overwrite or expose each other are refused', () => {
  const check = (sites) => () => listSites({ ...CONFIG, sites });
  const html = { site_mode: 'html_wp', folder_wp: 'wp' };
  assert.throws(check({}), /at least one site/);
  assert.throws(check([]), /at least one site/);
  for (const key of ['/../x', '/a b', '/a//b']) assert.throws(check({ [key]: html }), /Invalid site path/, key);
  assert.throws(check({ '/': html, '/wp': html }), /is the WordPress folder of "\/"/);
  assert.throws(check({ '/': { ...html, source: 'src/top', folder_wp: 'x' }, '/x': { source: 'src/y' } }), /is the WordPress folder/);
  assert.throws(check({ '/': { folder_wp: '', source: 'src/top' }, '/wp-content/lp': html }), /is the WordPress folder/);
  assert.throws(check({ '/a/b': html, '/a-b': html }), /same name/);
  assert.throws(check({ '/Lp': html, '/lp': html }), /same name/);
  assert.throws(check({ '/a': { ...html, source: 'src/x' }, '/b': { ...html, source: 'src/x' } }), /both use src\/x/);
  assert.throws(check({ '/a': { ...html, source: '../x' } }), /Invalid "source"/);
  assert.throws(check({ '/a': { ...html, source_folder: 'dist' } }), /"source_folder" is shared/);
  assert.throws(check({ '/a': { ...html, source: 'plugins' } }), /must be a folder in src/);
  // WordPress directly at "/" keeps its theme in its own folder
  assert.throws(check({ '/': { folder_wp: '' }, '/recruit': html }), /inside the theme of "\/"/);
  assert.equal(listSites({ sites: { '/': { folder_wp: '', source: 'src/main' }, '/recruit': html } }).length, 2);
});

test('every command runs for every site, and no theme source becomes public', (t) => {
  const f = project(t);
  f.write('plugins/index.php', '<?php // silence');
  f.write('plugins/fields/fields.php', plugin('fields'));
  f.write('plugins/recruit/forms/forms.php', '<?php // recruit only');
  f.write('plugins/closed/forms/forms.php', '<?php // the site "closed" was removed');
  for (const folder of ['wp', 'recruit/wp', 'word']) {
    f.write(`public/${folder}/wp-blog-header.php`, '<?php // core');
    f.write(`public/${folder}/wp-config.php`, `<?php // database of ${folder}`);
  }
  const output = f.ok('build.js');
  assert.match(output, /Site main: src\/ → \/ [\s\S]*Site word: src\/word\/ → \/word [\s\S]*Site recruit: src\/recruit\/ → \/recruit /);
  assert.deepEqual(f.files('public').filter((file) => !/wp-(blog-header|config)\.php$/.test(file)), [
    'public/.htaccess', 'public/.site-files.json', 'public/about.html', 'public/index.php',
    'public/recruit/.htaccess', 'public/recruit/.site-files.json', 'public/recruit/career.html', 'public/recruit/index.php',
    'public/recruit/wp/wp-content/plugins/fields/fields.php', 'public/recruit/wp/wp-content/plugins/forms/forms.php', 'public/recruit/wp/wp-content/plugins/index.php',
    'public/recruit/wp/wp-content/themes/rec/index.php', 'public/recruit/wp/wp-content/themes/rec/style.css',
    'public/word/.htaccess',
    'public/word/wp-content/plugins/fields/fields.php', 'public/word/wp-content/plugins/index.php',
    'public/word/wp-content/themes/child/index.php', 'public/word/wp-content/themes/child/style.css',
    'public/wp/wp-content/plugins/fields/fields.php', 'public/wp/wp-content/plugins/index.php',
    'public/wp/wp-content/themes/corp/index.php', 'public/wp/wp-content/themes/corp/style.css',
  ]);
  assert.match(output, /plugins\/closed\/ is not used/);
  assert.match(f.read('public/recruit/index.php'), /__DIR__ \. '\/wp\/wp-blog-header\.php'/);
  assert.match(f.read('public/word/.htaccess'), /BEGIN WordPress/);
  assert.equal(f.read('public/recruit/wp/wp-config.php'), '<?php // database of recruit/wp');
  assert.match(f.ok('verify-output.js'), /theme "corp"[\s\S]*parent theme "twentyseventeen" is not in the build[\s\S]*theme "child"[\s\S]*theme "rec"/);
  assert.equal(f.ok('site-config.js', ['names']), '["main","word","recruit"]');
  assert.equal(f.ok('site-config.js', ['names', 'recruit']), '["recruit"]');
  assert.equal(f.run('site-config.js', ['resolve']).status, 1, 'a deploy never guesses the site');
  assert.equal(f.ok('site-layout.js', ['list'], { site: 'recruit' }), 'career.html\n');
  assert.equal(f.ok('site-layout.js', ['list'], { site: 'main' }), 'about.html\n');

  // One site only
  f.write('src/about.html', 'corp about v2');
  f.write('src/recruit/career.html', 'career v2');
  const one = f.ok('build.js', ['--site=recruit']);
  assert.doesNotMatch(one, /Site main/);
  assert.equal(f.read('public/recruit/career.html'), 'career v2');
  assert.equal(f.read('public/about.html'), 'corp about');
  f.ok('clean.js', ['--site=recruit']);
  assert(!f.has('public/recruit/wp/wp-content/themes/rec') && f.has('public/wp/wp-content/themes/corp'));
  assert.match(f.run('build.js', ['--site=nope']).stderr, /Unknown site "nope"/);

  // One link for all sites
  f.write('www/keep.txt');
  const link = f.ok('link.js', [`--www=${path.join(f.dir, 'www')}`]);
  for (const folder of ['wp', 'recruit/wp', 'word']) assert.match(link, new RegExp(`/${folder}/wp-admin/`));
  assert.equal(fs.realpathSync(path.join(f.dir, 'www/demo_web')), fs.realpathSync(path.join(f.dir, 'public')));
  fs.unlinkSync(path.join(f.dir, 'www/demo_web'));
});

test('a plugin is shared by all sites, or belongs to one site and wins there', (t) => {
  const f = project(t);
  const site = (name) => selectSite(CONFIG, name);
  const names = (name) => managedPlugins(site(name), f.dir);
  f.write('plugins/fields/fields.php', plugin('fields 2'));
  f.write('plugins/fields/new-in-2.php');
  f.write('plugins/fields/.DS_Store');
  f.write('plugins/.gitkeep');
  f.write('plugins/hello.php');
  f.write('plugins/typo/readme.txt');
  f.write('dev_plugins/tool/tool.php', plugin('tool'));
  f.write('dev_plugins/word/editor/editor.php', plugin('editor'));
  assert.deepEqual(names('main'), ['fields', 'hello.php', 'tool']);
  assert.deepEqual(names('word'), ['editor', 'fields', 'hello.php', 'tool']);
  assert.deepEqual(unknownPluginFolders(site('main'), 'plugins', f.dir), ['plugins/typo']);
  // Without "sites" the folder is used as it is
  assert.deepEqual(listPlugins({}, 'plugins', f.dir).map((p) => p.name), ['fields', 'hello.php', 'typo']);
  assert.equal(pluginTarget({}, 'plugins', 'word/a.php', f.dir), 'word/a.php');
  assert.equal(f.ok('site-plugins.js', [], { site: 'word' }), 'editor\nfields\nhello.php\ntool\n');

  // The older version of one site replaces the shared one there, also when its files have an older date
  f.ok('build.js', ['--site=recruit']);
  const out = 'public/recruit/wp/wp-content/plugins';
  assert.equal(f.read(`${out}/fields/fields.php`), plugin('fields 2'));
  f.write(`${out}/installed-by-hand/a.php`);
  f.write('plugins/recruit/fields/fields.php', plugin('fields 1'));
  fs.utimesSync(path.join(f.dir, 'plugins/recruit/fields/fields.php'), 1e9, 1e9);
  assert.deepEqual(listPlugins(site('recruit'), 'plugins', f.dir).map((p) => p.source), ['plugins/hello.php', 'plugins/recruit/fields']);
  assert.equal(pluginTarget(site('recruit'), 'plugins', 'recruit/fields/fields.php', f.dir), 'fields/fields.php');
  assert.equal(pluginTarget(site('recruit'), 'plugins', 'fields/fields.php', f.dir), null, 'its own copy is used');
  assert.equal(pluginTarget(site('main'), 'plugins', 'recruit/fields/fields.php', f.dir), null, 'another site');
  assert.equal(pluginTarget(site('main'), 'plugins', 'fields/fields.php', f.dir), 'fields/fields.php');
  f.ok('build.js', ['--site=recruit']);
  assert.equal(f.read(`${out}/fields/fields.php`), plugin('fields 1'));
  assert(!f.has(`${out}/fields/new-in-2.php`) && f.has(`${out}/installed-by-hand/a.php`));
  fs.rmSync(path.join(f.dir, 'plugins/recruit'), { recursive: true });
  f.ok('build.js', ['--site=recruit']);
  assert.equal(f.read(`${out}/fields/fields.php`), plugin('fields 2'), 'back to the shared version');

  // plugins:pull never changes the other sites: an update goes into the folder of its site
  f.write(`${out}/fields/fields.php`, plugin('fields 3'));
  assert.match(f.ok('plugins-pull.js', ['--all', '--site=recruit']), /fields → plugins\/recruit\/fields/);
  assert.equal(f.read('plugins/recruit/fields/fields.php'), plugin('fields 3'));
  assert.equal(f.read('plugins/fields/fields.php'), plugin('fields 2'));
  assert(!f.has('plugins/recruit/hello.php') && !f.has('plugins/recruit/tool'), 'shared and dev plugins are not copied');
});

test('a theme without a site, a missing source and broken JSON stop the build', (t) => {
  const f = project(t);
  f.write('src/campaign/wp_theme/style.css', css('Campaign'));
  f.write('src/campaign/wp_theme/functions.php', '<?php // secret');
  const result = f.run('build.js');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /src\/campaign\/wp_theme\/ is a WordPress theme, but no site/);
  assert.doesNotMatch(result.stdout, /Site word/, 'stops at the first failure');
  assert(!f.has('public/campaign'));
  fs.rmSync(path.join(f.dir, 'src/campaign'), { recursive: true });
  fs.renameSync(path.join(f.dir, 'src/word'), path.join(f.dir, 'word'));
  assert.match(f.run('build.js').stderr, /site "word" needs its source in src\/word\//);
  f.write('deploy-config.json', '{ "sites": { "/": {} }, }');
  assert.match(f.run('build.js').stderr, /not valid JSON/);
});

test('WordPress is downloaded once, installed per site, and a child theme gets its parent', (t) => {
  const f = project(t);
  const core = new AdmZip();
  core.addFile('wordpress/wp-config-sample.php', Buffer.from('<?php'));
  core.addFile('wordpress/wp-blog-header.php', Buffer.from('<?php'));
  core.addFile('wordpress/wp-content/themes/twentyfixture/style.css', Buffer.from('x'));
  const parent = new AdmZip();
  parent.addFile('twentyseventeen/style.css', Buffer.from('parent'));
  f.write('https.mjs', `import https from 'node:https'; import { Readable } from 'node:stream'; import { EventEmitter } from 'node:events'; import { syncBuiltinESMExports } from 'node:module';
const wait=setTimeout;globalThis.setTimeout=(fn,ms,...a)=>wait(fn,ms>999?1:ms,...a);let lost=true;
https.get=(o,cb)=>{console.log('GET '+o.hostname+o.path);queueMicrotask(()=>{
if(lost){lost=false;const res=new Readable({read(){this.destroy(new Error('read ECONNRESET'));}});res.statusCode=200;res.headers={};return cb(res);}
const sha=o.path.endsWith('.sha1');const body=o.path.includes('/theme/')?'${parent.toBuffer().toString('base64')}':'${core.toBuffer().toString('base64')}';
const res=Readable.from([Buffer.from(body,'base64')]);res.statusCode=sha?404:200;res.headers={};cb(res);});return new EventEmitter();};syncBuiltinESMExports();`);
  const node = ['--import', pathToFileURL(path.join(f.dir, 'https.mjs')).href];
  const output = f.ok('download-wp.js', [], { node });
  assert.match(output, /Attempt 1 failed \(read ECONNRESET\)/);
  assert.equal(output.match(/GET ja\.wordpress\.org\/latest-ja\.zip$/gm).length, 2, 'the lost connection, then once for all sites');
  assert.equal(output.match(/GET downloads\.wordpress\.org\/theme\/twentyseventeen\.zip$/gm).length, 2, 'every process loses its first connection');
  for (const folder of ['wp', 'recruit/wp', 'word']) assert(f.has(`public/${folder}/wp-blog-header.php`), folder);
  assert.equal(f.read('public/word/wp-content/themes/twentyseventeen/style.css'), 'parent');
  assert(!f.has('public/wp/wp-content/themes/twentyseventeen'));
  assert(!f.has('latest-ja.zip') && !f.has('.wp_temp'));
  assert.doesNotMatch(f.ok('download-wp.js', [], { node }), /GET /, 'installed sites are skipped');
});

test('changed files are found per site, everything when the sites changed', (t) => {
  const f = project(t);
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=none', ...args], { cwd: f.dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = () => { git('add', 'deploy-config.json', 'src'); git('commit', '-qm', 'x'); return git('rev-parse', 'HEAD'); };
  const changed = (site, sha) => changedSiteFiles(selectSite(CONFIG, site), sha, { root: f.dir, env: '', useScss: false });
  git('init', '-q');
  f.write('deploy-config.json', JSON.stringify({ ...CONFIG, sites: { '/': CONFIG.sites['/'] } }));
  const oneSite = commit();
  f.write('deploy-config.json', JSON.stringify(CONFIG));
  const first = commit();
  f.write('src/recruit/career.html', 'new');
  commit();
  assert.deepEqual(changed('recruit', first), ['career.html']);
  assert.deepEqual(changed('main', first), []);
  assert.equal(changed('recruit', oneSite), null);
  assert.equal(changed('main', oneSite), null);
});

test('the dev server port skips a port that another project uses on any localhost address', async (t) => {
  const { findFreePort } = await import(pathToFileURL(path.join(root, 'scripts/tools/free-port.js')).href);
  for (const host of ['127.0.0.1', '::1', 'localhost']) {
    const other = http.createServer();
    const listening = await new Promise((resolve) => {
      other.once('error', () => resolve(false));
      other.listen(0, host, () => resolve(true));
    });
    if (!listening) continue; // a computer without IPv6
    t.after(() => other.close());
    assert.notEqual(await findFreePort(other.address().port), other.address().port, host);
  }
});

test('npm start watches every site behind one dev server and leaves nothing running', { timeout: 90000 }, async (t) => {
  const f = project(t);
  f.write('dev_plugins/tool/tool.php', plugin('tool'));
  const server = http.createServer((req, res) => res.end(`proxied ${req.url}`));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  f.cleanup.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  // Another program takes the chosen port just before the dev server starts: reloads must still arrive.
  f.write('preload.mjs', `import bs from 'browser-sync';
import { createServer } from 'net';
const create=bs.create.bind(bs);
bs.create=(...args)=>{const i=create(...args);const init=i.init.bind(i);i.emitter.on('browser:reload',()=>console.log('TEST_RELOAD'));
i.init=(o)=>{const start=()=>init({...o,open:false,online:false},(e,b)=>console.log('TEST_READY '+(b.options.get('port')!==o.port)));
const other=createServer().once('error',start).listen(o.port,'127.0.0.1',start);other.unref();};return i;};`);
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(f.dir, 'preload.mjs')).href, path.join(f.dir, 'scripts/build.js'), '--watch', `--proxy=http://127.0.0.1:${server.address().port}`], {
    cwd: f.dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: f.env(),
  });
  let log = '';
  child.stdout.on('data', (b) => { log += b; });
  child.stderr.on('data', (b) => { log += b; });
  const closed = new Promise((resolve) => child.once('close', resolve)); // also waits for the pipes the sites share
  f.cleanup.push(async () => { child.kill(); await closed; });
  const until = async (fn, label) => {
    for (const end = Date.now() + 25000; Date.now() < end;) {
      if (fn()) return;
      assert.equal(child.exitCode, null, log);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`Timeout: ${label}\n${log.slice(-2500)}`);
  };
  await until(() => /TEST_READY/.test(log) && (log.match(/Watching src\/(recruit\/)?\s?outside/g) || []).length === 2 && f.has('public/word/wp-content/themes/child/index.php'), 'startup');
  await new Promise((resolve) => setTimeout(resolve, 500)); // the theme watchers have no "ready" message
  assert.deepEqual(log.match(/TEST_READY \w+/g), ['TEST_READY true'], 'one dev server, on another port');
  const reloads = () => (log.match(/TEST_RELOAD/g) || []).length;

  let before = reloads();
  f.write('src/recruit/career.html', 'edited');
  await until(() => f.read('public/recruit/career.html') === 'edited' && reloads() > before, 'HTML of a nested site');
  before = reloads();
  f.write('src/word/index.php', '<?php // edited');
  await until(() => f.read('public/word/wp-content/themes/child/index.php') === '<?php // edited' && reloads() > before, 'theme of a nested site');
  f.write('src/about.html', 'edited');
  await until(() => f.read('public/about.html') === 'edited', 'HTML of the main site');
  f.write('dev_plugins/tool/tool.php', plugin('tool 2'));
  await until(() => ['wp', 'recruit/wp', 'word'].every((wp) => f.read(`public/${wp}/wp-content/plugins/tool/tool.php`) === plugin('tool 2')), 'shared dev plugin in every site');
  assert(!f.has('public/recruit/wp_theme') && !f.has('public/wp/wp-content/themes/corp/recruit'));

  child.kill(); // Windows ends only this process: the sites must notice and stop by themselves
  const stopped = await Promise.race([closed.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 10000))]);
  assert(stopped, 'a site kept running after npm start was stopped');
});
