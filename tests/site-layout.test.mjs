// "site_mode" in deploy-config.json: "wp" (src/ is the theme) or "html_wp" (HTML site, theme in src/<folder_wp>_theme/).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { changedSiteFiles, resolveSiteLayout, siteScssTarget } from '../scripts/site-layout.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NORMAL = { source_folder: 'public', theme_name: 'demo', project_dir: 'recruit', folder_wp: 'wp' };
const CONFIG = { ...NORMAL, site_mode: 'html_wp' };
const THEME_CSS = '/*\nTheme Name: Demo\n*/';
sharp.cache(false);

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
  const configure = (values) => write('deploy-config.json', JSON.stringify(values));
  fs.cpSync(path.join(root, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  write('package.json', '{"type":"module"}');
  write('public/wp/wp-config.php', '<?php // local database settings');
  write('public/wp/wp-blog-header.php', '<?php // core');
  configure(config);
  const run = (file, ...args) => spawnSync(process.execPath, [path.join(dir, 'scripts', file), ...args], {
    cwd: dir, encoding: 'utf8', timeout: 30000, env: { ...process.env, DEPLOY_ENV: '' },
  });
  const build = () => {
    const result = run('build.js');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  const out = (file) => path.join(dir, 'public', file);
  const has = (file) => fs.existsSync(out(file));
  const read = (file) => (has(file) ? fs.readFileSync(out(file), 'utf8') : '');
  const remove = (file) => fs.rmSync(path.join(dir, file), { recursive: true });
  return { dir, cleanup, write, configure, run, build, out, has, read, remove };
}

function site(t, config) {
  const f = project(t, config);
  f.write('src/wp_theme/style.css', THEME_CSS);
  f.write('src/wp_theme/index.php', '<?php // theme');
  return f;
}
const THEME = 'wp/wp-content/themes/demo/';

test('site_mode decides what src/ is, and settings that do not match the folders are refused', (t) => {
  const f = project(t);
  const layout = (config, env = '') => resolveSiteLayout(config, { root: f.dir, env });
  const theme = { site: false, themeSource: 'src', folderWp: 'wp' };
  f.write('src/dark_theme/colors.php');
  for (const site_mode of ['wp', undefined, null, '']) assert.deepEqual(layout({ ...NORMAL, site_mode }), theme);
  assert.deepEqual(layout({ ...NORMAL, folder_wp: false }), { ...theme, folderWp: '' });
  assert.throws(() => layout(CONFIG), /needs the theme in src\/wp_theme\/, which does not exist \(found: dark_theme\)/);

  f.write('src/wp_theme/style.css', THEME_CSS);
  assert.deepEqual(layout(CONFIG), { site: true, themeSource: 'src/wp_theme', folderWp: 'wp' });
  assert.throws(() => layout(NORMAL), /src\/wp_theme\/ exists, but "site_mode" is "wp"/, 'the switch was forgotten');
  for (const folder_wp of [undefined, false, '', '../wp']) assert.throws(() => layout({ ...CONFIG, folder_wp }), /needs "folder_wp"/);
  for (const folder_wp of ['blog', 'WP']) assert.throws(() => layout({ ...CONFIG, folder_wp }), /which does not exist/);
  assert.throws(() => layout({ ...CONFIG, test: { folder_wp: 'blog' } }, 'test'), /src\/blog_theme\//);
  for (const site_mode of ['html', 'HTML_WP', true, 1]) assert.throws(() => layout({ ...CONFIG, site_mode }), /Invalid "site_mode"/);
});

test('a scss folder compiles to the css folder next to it', () => {
  assert.deepEqual(siteScssTarget('scss/top.scss'), { scssDir: 'scss', css: 'css/top.css' });
  assert.deepEqual(siteScssTarget('assets/scss/page/a.scss'), { scssDir: 'assets/scss', css: 'assets/css/page/a.css' });
  for (const rel of ['css/top.scss', 'scss', 'scss/readme.txt']) assert.equal(siteScssTarget(rel), null);
});

test('"site_mode": "wp" builds src/ as a theme, exactly as before', (t) => {
  const f = project(t, NORMAL);
  f.write('src/style.css', THEME_CSS);
  f.write('src/index.php', '<?php // theme');
  f.write('src/about.html', 'part of the theme');
  f.write('src/dark_theme/colors.php', '<?php');
  f.write('src/assets/scss/common.scss', '.a { color: red; }');
  assert.doesNotMatch(f.build(), /\[site\]|site_mode/);
  assert.deepEqual(fs.readdirSync(f.out('')).sort(), ['.htaccess', 'index.php', 'wp']);
  assert(f.has(`${THEME}about.html`) && f.has(`${THEME}dark_theme/colors.php`));
  assert.match(f.read(`${THEME}assets/css/common.css`), /\.a \{/);
  assert.equal(f.run('site-layout.js', 'mode').stdout, 'wp');
  assert.equal(f.run('site-layout.js', 'list').stdout, '');
});

test('"html_wp" builds every file type into the right place', async (t) => {
  const f = site(t);
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
  // Theme
  f.write('src/wp_theme/functions.php', '<?php // functions');
  f.write('src/wp_theme/js/app.js', 'theme()');
  f.write('src/wp_theme/css/plain.css', '.theme-plain{}');
  f.write('src/wp_theme/images/logo.png', png);
  f.write('src/wp_theme/assets/images/photo.png', png);
  f.write('src/wp_theme/assets/scss/_vars.scss', '$c: #123456;');
  f.write('src/wp_theme/assets/scss/common.scss', '@use "vars"; .theme { color: vars.$c; }');
  // Around WordPress
  f.write('src/about.html', '<h1>about</h1>');
  f.write('src/talk/index.html', 'talk');
  f.write('src/form/send.php', '<?php // form');
  f.write('src/js/common.js', 'site()');
  f.write('src/css/plain.css', '.site-plain{}');
  f.write('src/images/日本語 画像.png', png);
  f.write('src/scss/_vars.scss', '$c: #abcdef;');
  f.write('src/scss/page/top.scss', '@use "vars"; .site { color: vars.$c; display: flex; }');
  f.write('src/assets/scss/work.scss', '.work { a { color: red; } }');
  f.write('src/assets/css/work.css', 'OLD PLAIN CSS');
  // Never published
  f.write('src/index.php', 'WRONG');
  f.write('src/.htaccess', 'WRONG');
  f.write('src/wp/wp-config.php', 'WRONG');
  f.write('src/wp_theme_old/style.css', 'WRONG');
  for (const file of ['debug.log', 'talk/.env', 'backup/db.sql', 'form/wp-config.php', 'css/loose.scss', 'images/top.psd']) f.write(`src/${file}`, 'WRONG');
  const output = f.build();

  assert.equal(f.read(`${THEME}functions.php`), '<?php // functions');
  assert.equal(f.read(`${THEME}js/app.js`), 'theme()');
  assert.equal(f.read(`${THEME}css/plain.css`), '.theme-plain{}');
  assert.match(f.read(`${THEME}assets/css/common.css`), /\.theme \{\s+color: #123456;/);
  assert(f.has(`${THEME}images/logo.png`) && f.has(`${THEME}assets/images/photo.webp`));

  assert.equal(f.read('about.html'), '<h1>about</h1>');
  assert.equal(f.read('form/send.php'), '<?php // form');
  assert.equal(f.read('css/plain.css'), '.site-plain{}');
  assert.match(f.read('css/page/top.css'), /\.site \{\s+color: #abcdef;/);
  assert.match(f.read('assets/css/work.css'), /\.work a \{/);
  assert.deepEqual(fs.readFileSync(f.out('images/日本語 画像.png')), png, 'images keep the name used in the HTML');

  assert.match(f.read('index.php'), /\/wp\/wp-blog-header\.php/);
  assert.match(f.read('.htaccess'), /BEGIN WordPress/);
  assert.equal(f.read('wp/wp-config.php'), '<?php // local database settings');
  const published = ['about.html', 'assets/css/work.css', 'css/page/top.css', 'css/plain.css', 'form/send.php', 'images/日本語 画像.png', 'js/common.js', 'talk/index.html'];
  const found = [];
  (function walk(dir, prefix) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!prefix && e.name === 'wp') continue;
      if (e.isDirectory()) walk(path.join(dir, e.name), `${prefix}${e.name}/`); else found.push(prefix + e.name);
    }
  })(f.out(''), '');
  assert.deepEqual(found.sort(), ['.htaccess', '.site-files.json', 'index.php', ...published].sort());
  assert.deepEqual(f.run('site-layout.js', 'list0').stdout.split('\0').filter(Boolean), published);
  assert.match(output, /Not published from src\/.*\.htaccess, .*debug\.log.*index\.php.*wp\/, wp_theme_old\//);
  assert.match(output, /Compiled from SCSS instead of copied from src\/: assets\/css\/work\.css/);

  const check = f.run('verify-output.js');
  assert.equal(check.status, 0, check.stdout + check.stderr);
  fs.rmSync(f.out('talk'), { recursive: true });
  fs.rmSync(f.out('wp/wp-blog-header.php'));
  f.write('public/index.php', '<?php // something else');
  const broken = f.run('verify-output.js');
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /does not load WordPress from wp\/[\s\S]*WordPress is missing in wp\/[\s\S]*talk\/index\.html/);
});

test('a broken SCSS file outside the theme stops the build', (t) => {
  const f = site(t);
  f.write('src/scss/top.scss', '.broken { color: ; @@@ }');
  const result = f.run('build.js');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Error compiling/);
});

test('"use_scss": false copies plain CSS and never publishes SCSS', (t) => {
  const f = site(t, { ...CONFIG, use_scss: false });
  f.write('src/css/top.css', '.plain{}');
  f.write('src/scss/top.scss', '.scss{}');
  f.build();
  assert.equal(f.read('css/top.css'), '.plain{}');
  assert(!f.has('scss'));
});

test('rebuilds follow the source and keep files they did not write', (t) => {
  const f = site(t);
  f.write('src/about.html', 'v1');
  f.write('src/old/deep/page.html');
  f.write('src/scss/top.scss', '.a{b:c}');
  f.build();
  assert.match(f.build(), / 2 file\(s\) outside WordPress, 0 copied, 0 removed/);
  f.write('public/by-hand.html', 'keep');
  f.write('src/about.html', 'v2'); // same size
  f.remove('src/old');
  f.write('src/old', 'now a file');
  f.remove('src/scss');
  f.build();
  assert.equal(f.read('about.html'), 'v2');
  assert.equal(f.read('old'), 'now a file');
  assert.equal(f.read('by-hand.html'), 'keep');
  assert(!f.has('css'), 'CSS of a deleted SCSS file is removed');

  // An edited list never deletes outside the built site, the bridge or WordPress.
  f.write('public/.site-files.json', JSON.stringify(['../src/about.html', 'wp/wp-config.php', 'index.php', '.htaccess', 7]));
  f.build();
  assert(fs.existsSync(path.join(f.dir, 'src/about.html')));
  assert(f.has('wp/wp-config.php') && f.has('index.php') && f.has('.htaccess'));
});

test('a renamed theme folder or a changed setting stops every command before WordPress moves', (t) => {
  const f = site(t);
  f.write('src/about.html');
  f.build();
  f.configure({ ...CONFIG, folder_wp: 'blog' });
  assert.match(f.run('build.js').stderr, /needs the theme in src\/blog_theme\//);
  f.configure(CONFIG);
  fs.renameSync(path.join(f.dir, 'src/wp_theme'), path.join(f.dir, 'src/blog_theme'));
  for (const file of ['build.js', 'clean.js', 'download-wp.js', 'link.js', 'verify-output.js']) {
    const result = f.run(file);
    assert.equal(result.status, 1, file);
    assert.match(result.stderr, /needs the theme in src\/wp_theme\/.*found: blog_theme/, file);
  }
  assert(!f.has('blog'));
  assert.match(f.read('index.php'), /\/wp\/wp-blog-header\.php/);
});

test('changed files are found since the last deploy, everything when it is unknown', (t) => {
  const f = project(t);
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=none', ...args], { cwd: f.dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = () => { git('add', 'deploy-config.json', 'src'); git('commit', '-qm', 'x'); return git('rev-parse', 'HEAD'); };
  const changed = (sha, config = CONFIG) => changedSiteFiles(config, sha, { root: f.dir, env: '' });
  git('init', '-q');
  f.configure(NORMAL);
  f.write('src/style.css', THEME_CSS);
  const asTheme = commit();
  f.configure(CONFIG);
  f.remove('src/style.css');
  f.write('src/wp_theme/style.css', THEME_CSS);
  f.write('src/scss/top.scss', '.a{b:c}');
  for (const [name, text] of [['same', 'x'], ['edit', '1'], ['gone', 'y'], ['before', 'renamed content']]) f.write(`src/${name}.html`, text);
  const first = commit();
  f.write('src/edit.html', '2');
  f.write('src/新規.html');
  f.write('src/wp_theme/functions.php', '<?php'); // theme: deployed separately
  f.remove('src/gone.html');
  fs.renameSync(path.join(f.dir, 'src/before.html'), path.join(f.dir, 'src/after.html'));
  commit();
  assert.deepEqual(changed(first), ['after.html', 'css/top.css', 'edit.html', '新規.html']);
  assert.equal(changed(''), null, 'no earlier deploy');
  assert.equal(changed('HEAD~1'), null, 'not a recorded commit');
  assert.equal(changed(asTheme), null, 'src/ was a theme at the last deploy');
  assert.equal(changed(first, { ...CONFIG, use_scss: false }), null, 'CSS is produced differently now');
  assert.equal(changed('0'.repeat(40)), null, 'unknown commit');
});

test('dev mode updates every file type in the theme and around WordPress', { timeout: 60000 }, async (t) => {
  const f = site(t);
  f.write('src/about.html', 'v1');
  f.write('src/assets/css/common.css', '.site{}');
  f.write('src/wp_theme/assets/css/common.css', '.theme{}');
  f.write('src/scss/_vars.scss', '$c: red;');
  f.write('src/scss/top.scss', '@use "vars"; .top { color: vars.$c; }');
  const server = http.createServer((req, res) => res.end(`proxied ${req.url}`));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  f.cleanup.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  // Own port: other test files may start a dev server at the same time.
  const port = await new Promise((resolve) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); });
  });
  f.write('preload.mjs', `import bs from 'browser-sync';
const create=bs.create.bind(bs);
bs.create=(...args)=>{const instance=create(...args);const init=instance.init.bind(instance);
instance.init=(opts)=>init({...opts,port:${port},open:false,online:false,listen:'127.0.0.1'},()=>console.log('TEST_READY'));return instance;};`);
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(f.dir, 'preload.mjs')).href, path.join(f.dir, 'scripts/build.js'), '--watch', `--proxy=http://127.0.0.1:${server.address().port}`], {
    cwd: f.dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, DEPLOY_ENV: '' },
  });
  let log = '';
  child.stdout.on('data', (b) => { log += b; });
  child.stderr.on('data', (b) => { log += b; });
  f.cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve)); child.kill(); await exited;
    }
  });
  const until = async (fn, label) => {
    for (const end = Date.now() + 12000; Date.now() < end;) {
      if (fn()) return;
      assert.equal(child.exitCode, null, log);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`Timeout: ${label}\n${log.slice(-2500)}`);
  };
  await until(() => /TEST_READY/.test(log) && /Watching src\/ outside/.test(log), 'startup');
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/assets/css/common.css`)).text(), 'proxied /assets/css/common.css',
    'the site\'s /assets/ is served by the site, not replaced by the theme\'s file');
  assert.match(f.read('css/top.css'), /color: red/);

  // Around WordPress: change, add, delete
  f.write('src/about.html', 'v2 changed'); await until(() => f.read('about.html') === 'v2 changed', 'HTML change');
  f.write('src/form/send.php', '<?php // new'); await until(() => f.read('form/send.php') === '<?php // new', 'PHP in a new folder');
  f.write('src/js/app.js', 'one()'); await until(() => f.read('js/app.js') === 'one()', 'JS add');
  f.write('src/assets/css/common.css', '.site2{}'); await until(() => f.read('assets/css/common.css') === '.site2{}', 'CSS change');
  f.write('src/scss/_vars.scss', '$c: blue;'); await until(() => /color: blue/.test(f.read('css/top.css')), 'SCSS partial');
  f.write('src/scss/top.scss', '.bad { @@@ }'); await until(() => /Error compiling/.test(log), 'SCSS error is reported');
  f.write('src/scss/top.scss', '.fixed { color: green; }'); await until(() => /\.fixed/.test(f.read('css/top.css')), 'SCSS recovery');
  f.write('src/scss/new.scss', '.new { a: b; }'); await until(() => /\.new/.test(f.read('css/new.css')), 'SCSS add');
  f.remove('src/scss/new.scss'); await until(() => !f.has('css/new.css') && !f.has('css/new.css.map'), 'SCSS delete');
  f.remove('src/form'); await until(() => !f.has('form'), 'folder delete');

  // Theme
  f.write('src/wp_theme/page.php', '<?php // page'); await until(() => f.read(`${THEME}page.php`) === '<?php // page', 'theme PHP');
  f.write('src/wp_theme/js/app.js', 'theme()'); await until(() => f.read(`${THEME}js/app.js`) === 'theme()', 'theme JS');
  f.write('src/wp_theme/assets/scss/common.scss', '.theme-scss { a: b; }'); await until(() => /\.theme-scss/.test(f.read(`${THEME}assets/css/common.css`)), 'theme SCSS');
  assert.equal(f.read('js/app.js'), 'one()', 'the theme never writes over the site');
  assert(!f.has('wp_theme') && !f.has('page.php'));
  assert.equal(f.read('wp/wp-config.php'), '<?php // local database settings');
});
