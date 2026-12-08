/**
 * Environment check: reports a missing install or a wrong Node.js version in one
 * clear message instead of a cascade of import errors in the other test files.
 * This file only uses Node.js built-ins.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

test('Node.js version matches package.json "engines"', () => {
  const wanted = String(pkg.engines?.node || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!wanted) return;
  const [major, minor, patch] = process.versions.node.split('.').map(Number);
  const [, wMajor, wMinor, wPatch] = wanted.map(Number);
  const tooOld = major < wMajor || (major === wMajor && (minor < wMinor || (minor === wMinor && patch < wPatch)));
  assert.ok(!tooOld, `Node.js ${process.versions.node} is older than ${pkg.engines.node}. Switch Node.js (see .nvmrc), then run npm install.`);
});

test('dev dependencies are installed', () => {
  assert.ok(existsSync(resolve(root, 'node_modules')), 'node_modules is missing. Run npm install, then npm test again.');
  const require = createRequire(resolve(root, 'package.json'));
  const missing = Object.keys(pkg.devDependencies || {}).filter((name) => {
    try { require.resolve(`${name}/package.json`); return false; } catch { return !existsSync(resolve(root, 'node_modules', name)); }
  });
  assert.deepEqual(missing, [], `Missing packages: ${missing.join(', ')}. Run npm install, then npm test again.`);
});
