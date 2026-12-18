// Build output check that runs before every deploy and release (scripts/verify-output.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveOutputPaths, verifyOutput } from '../scripts/verify-output.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const php = process.env.PHP_BINARY || 'php';
const hasPhp = spawnSync(php, ['-n', '-v'], { encoding: 'utf8' }).status === 0;

function site(t, config = { source_folder: 'public', folder_wp: 'wp', theme_name: 'demo' }) {
  const dir = fs.mkdtempSync(path.join(root, '.template-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const paths = resolveOutputPaths(config, dir);
  const write = (base, file, content = 'x') => {
    fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    fs.writeFileSync(path.join(base, file), content);
  };
  const theme = (file, content) => write(paths.themeDir, file, content);
  const plugin = (file, content) => write(paths.pluginsDir, file, content);
  theme('style.css', '/*\nTheme Name: Demo\n*/');
  theme('index.php', '<?php get_header();');
  theme('assets/css/common.css', 'body{}');
  return { paths, theme, plugin };
}

test('resolves the theme folder with and without a WordPress subfolder', () => {
  const base = path.resolve('/project');
  assert.equal(resolveOutputPaths({ folder_wp: 'wp', theme_name: 't' }, base).themeDir, path.join(base, 'public/wp/wp-content/themes/t'));
  assert.equal(resolveOutputPaths({ folder_wp: false, source_folder: 'out' }, base).themeDir, path.join(base, 'out/wp-content/themes/original-theme'));
});

test('passes a complete theme', (t) => {
  const { paths } = site(t);
  const { errors, warnings } = verifyOutput(paths);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings.filter((w) => !w.startsWith('PHP CLI')), []);
});

test('fails when the theme is missing or WordPress would not recognise it', (t) => {
  const { paths, theme } = site(t);
  assert.match(verifyOutput({ ...paths, themeDir: paths.themeDir + '-missing' }).errors[0], /was not built/);
  theme('style.css', '/* no header */');
  fs.rmSync(path.join(paths.themeDir, 'index.php'));
  assert.deepEqual(verifyOutput(paths).errors, [
    'style.css has no "Theme Name:" header: WordPress will not recognise the theme.',
    'index.php is missing: WordPress requires it in every theme.',
  ]);
});

test('fails when secrets or tooling are in the theme or plugins', (t) => {
  const { paths, theme, plugin } = site(t);
  theme('.env', 'PASS=1');
  theme('__workbench/index.html');
  theme('node_modules/x/index.js');
  plugin('demo/.env.local');
  plugin('demo/certs/cacert.pem'); // shipped by real plugins: allowed
  const { errors } = verifyOutput(paths);
  assert.deepEqual(errors.sort(), [
    'Must not be deployed: theme/__workbench/',
    'Must not be deployed: theme/node_modules/',
    'Secret file must not be deployed: plugins/demo/.env.local',
    'Secret file must not be deployed: theme/.env',
  ]);
});

test('only warns for source files outside vendor and for empty CSS or JS', (t) => {
  const { paths, theme } = site(t);
  theme('assets/scss/_x.scss');
  theme('assets/vendor/slick/slick.scss');
  theme('assets/js/empty.js', '');
  const { errors, warnings } = verifyOutput(paths);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings.filter((w) => !w.startsWith('PHP CLI')).sort(), [
    'Empty file in the theme: assets/js/empty.js',
    'Source file in the theme: assets/scss/_x.scss',
  ]);
});

test('reports a PHP syntax error as a warning, never as a deploy-blocking error', { skip: !hasPhp && 'PHP CLI is not available (set PHP_BINARY to run this test)' }, (t) => {
  const { paths, theme } = site(t);
  theme('functions.php', '<?php function broken( {');
  const { errors, warnings } = verifyOutput(paths);
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^PHP syntax error in theme\/functions\.php \(with the CI PHP version\)/);
});

test('reports require/include of a missing file as warnings only', (t) => {
  const { paths, theme } = site(t);
  theme('includes/shortcode.php', '<?php');
  theme('functions.php', `<?php
require_once( get_template_directory() . '/includes/shortcode.php' );
require_once( get_template_directory() . '/includes/removed.php' );
require __DIR__ . '/includes/also-removed.php';
include_once get_stylesheet_directory() . "/includes/optional.php";
require_once( get_template_directory() . '/includes/' . $name . '.php' );
// require_once( get_template_directory() . '/includes/commented-out.php' );
/* require get_template_directory() . '/includes/block-comment.php'; */`);
  const { errors, warnings } = verifyOutput(paths);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings.filter((w) => !w.startsWith('PHP CLI')), [
    'theme/functions.php requires a missing file: /includes/removed.php (fatal error on the server)',
    'theme/functions.php requires a missing file: /includes/also-removed.php (fatal error on the server)',
    'theme/functions.php includes a missing file: /includes/optional.php',
  ]);
});

test('skips the PHP syntax check with a warning when PHP is not installed', (t) => {
  const { paths } = site(t);
  const { errors, warnings } = verifyOutput(paths, { php: 'php-does-not-exist-xyz' });
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, ['PHP CLI is not available: the theme PHP syntax check was skipped (set PHP_BINARY to enable it).']);
});
