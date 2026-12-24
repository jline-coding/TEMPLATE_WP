/**
 * Project health checks for the Workbench.
 *
 * These tests read the project's own workbench/ and src/ and adapt to them:
 * every registered component is checked, and optional features (inview, web fonts)
 * are only checked when the project uses them. Template tooling is covered by the
 * fixture-based tests in workbench.test.mjs and template-regressions.test.mjs.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import nodeTest from 'node:test';
import { fileURLToPath } from 'node:url';
import * as sass from 'sass-embedded';

const root = fileURLToPath(new URL('..', import.meta.url));

// Build into a disposable folder so a running dev server keeps serving its own Workbench.
const outDir = mkdtempSync(join(root, '.wb-out-'));
process.env.WORKBENCH_OUT_DIR = relative(root, outDir);
nodeTest.after(() => rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const { WORKBENCH_DIR, WORKBENCH_LAYOUT_DIR, WORKBENCH_OUT_DIR, USE_WORKBENCH } = await import('../scripts/tools/config.js');

// The Workbench is built from SCSS. With "use_scss": false in deploy-config.json the project
// does not use it, and it is off with "site_mode": "html_wp": these checks are skipped.
const test = USE_WORKBENCH
  ? nodeTest
  : (name) => nodeTest(name, { skip: 'the Workbench is not used in this project ("use_scss": false or "site_mode": "html_wp")' }, () => {});
const { buildWorkbench, cleanWorkbench } = await import('../scripts/builders/workbench.js');
const { getRegistry } = await import('../scripts/tools/component-service.js');

const registry = getRegistry();
const siteHeader = ['src/header.php', 'src/layouts/_default.ejs'].map((p) => resolve(root, p)).find(existsSync);
const siteFontLinks = siteHeader
  ? readFileSync(siteHeader, 'utf8').match(/<link\b[^>]*?(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net|adobe)[^>]*?>/gi) || []
  : [];
const hasInview = existsSync(resolve(WORKBENCH_DIR, 'scss/inview.scss')) && (
  existsSync(resolve(root, 'src/assets/scss/component/_inview.scss')) ||
  existsSync(resolve(WORKBENCH_DIR, 'scss/component/_inview.scss'))
);

// Build once. When the build fails, the first test reports why and the others skip.
let build;
function buildOnce() {
  build ??= buildWorkbench({ force: true, port: 6868 }).then(() => null, (err) => err);
  return build;
}
async function needsBuild(t) {
  const err = await buildOnce();
  if (err) t.skip('the Workbench build failed (see "Workbench Showroom builds" above)');
  return !err;
}
const read = (name) => readFileSync(resolve(WORKBENCH_OUT_DIR, name), 'utf8');

test('Workbench Showroom builds for this project and loads no missing files', async () => {
  const err = await buildOnce();
  if (err) assert.fail(`Workbench build failed. Fix the file named below, then run npm test again.\n${err.message}`);
  for (const name of ['index.html', 'workbench.css', 'catalog.css', 'catalog.js']) {
    assert.ok(existsSync(resolve(WORKBENCH_OUT_DIR, name)), `Workbench output is missing ${name}`);
  }
  const html = read('index.html');
  assert.match(html, /<!DOCTYPE html>/i);
  assert.match(html, /class="cs-sidebar"/);
  assert.match(html, /id="cs-filter-input"/);
  assert.doesNotMatch(html, /components\.js/, 'component scripts load one file each');

  const pages = [html];
  if (existsSync(resolve(WORKBENCH_OUT_DIR, 'inview.html'))) pages.push(read('inview.html'));
  for (const page of pages) {
    for (const [, url] of page.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="(\.{1,2}\/[^"?#]+)/g)) {
      const file = url.startsWith('../assets/')
        ? resolve(root, 'src/assets', url.slice('../assets/'.length))
        : resolve(WORKBENCH_OUT_DIR, url.slice(2));
      assert.ok(existsSync(file), `Workbench page loads a missing file: ${url}`);
    }
  }
});

test('site CSS and component scripts load only inside the preview frames', async (t) => {
  if (!(await needsBuild(t))) return;
  const html = read('index.html');
  const frameHead = html.match(/<template id="cs-frame-head"[^>]*>([\s\S]*?)<\/template>/);
  if (!frameHead) return t.skip('this Workbench catalog has no preview frames');
  assert.match(frameHead[1], /\.\/workbench\.css/);
  const pageOnly = html.replace(frameHead[0], '');
  assert.doesNotMatch(pageOnly, /\.\/workbench\.css/);
  assert.doesNotMatch(pageOnly, /<script[^>]+src="\.\/js\//);
  assert.match(pageOnly, /\.\/catalog\.js/);
});

test('every Workbench component is listed in the Showroom', async (t) => {
  if (!(await needsBuild(t))) return;
  const html = read('index.html');
  for (const item of registry) {
    assert.ok(html.includes(`id="sec-${item.name}"`), `Component "${item.name}" (workbench/components/${item.ejsFile}) is missing from the Showroom`);
  }
});

test('every Workbench component stylesheet compiles on its own', async (t) => {
  const items = registry.filter((item) => item.scssFile);
  if (items.length === 0) return t.skip('no component stylesheets in workbench/scss');
  for (const item of items) {
    const name = item.scssFile.replace(/^_/, '').replace(/\.scss$/, '');
    const folder = existsSync(resolve(WORKBENCH_LAYOUT_DIR, item.scssFile)) ? 'layout' : 'component';
    await t.test(`${folder}/${item.scssFile}`, async () => {
      try {
        await sass.compileStringAsync(`@use "scss/${folder}/${name}";\n`, { loadPaths: [WORKBENCH_DIR], style: 'compressed' });
      } catch (err) {
        assert.fail(`workbench/scss/${folder}/${item.scssFile} does not compile:\n${err.message}`);
      }
    });
  }
});

test('the Workbench loads the same web fonts as the site', async (t) => {
  if (siteFontLinks.length === 0) return t.skip('the site header declares no web-font <link>');
  if (!(await needsBuild(t))) return;
  const html = read('index.html');
  for (const link of siteFontLinks) {
    const href = link.match(/href="([^"]+)"/)?.[1];
    if (href) assert.ok(html.includes(href), `Workbench does not load the site font ${href}`);
  }
});

test('the inview Showroom builds when the project uses inview', async (t) => {
  if (!hasInview) return t.skip('inview is not used in this project');
  if (!(await needsBuild(t))) return;
  assert.ok(existsSync(resolve(WORKBENCH_OUT_DIR, 'inview.html')), 'inview.html should be generated');
  assert.match(read('inview.css'), /\.c-inview/);
});

test('cleanWorkbench removes the Workbench output', async (t) => {
  if (!(await needsBuild(t))) return;
  cleanWorkbench();
  assert.equal(existsSync(WORKBENCH_OUT_DIR), false, 'cleanWorkbench() must remove the Workbench output completely');
});
