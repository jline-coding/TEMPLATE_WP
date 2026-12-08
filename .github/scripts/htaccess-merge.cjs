#!/usr/bin/env node
/**
 * Merges the deploy-managed rules into an existing .htaccess without touching other rules
 * (security plugins such as SiteGuard, redirects, cache rules added on the server).
 *
 * Usage: node htaccess-merge.cjs <existing .htaccess or -> <auth block file or -> <WordPress rules file or ->
 *
 * Managed sections, replaced on every deploy:
 *   # BEGIN J-Line ... # END J-Line          Basic Auth (omitted when no auth is configured)
 *   # BEGIN WordPress ... # END WordPress    WordPress rewrite rules (same markers WordPress uses)
 * The legacy "# === Basic Auth === ... # ==================" block written by older deploys is
 * replaced by the J-Line section. Everything else is kept in its original order.
 */
const fs = require('fs');

const readArg = (file) => (!file || file === '-' || !fs.existsSync(file) ? '' : fs.readFileSync(file, 'utf8'));

function stripBlock(text, begin, end) {
  const lines = text.split('\n');
  const kept = [];
  let inside = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inside && trimmed === begin) { inside = true; continue; }
    if (inside) { if (trimmed === end) inside = false; continue; }
    kept.push(line);
  }
  return kept.join('\n');
}

function mergeHtaccess(existing, auth, wordpress) {
  let rest = existing.replace(/\r\n?/g, '\n');
  rest = stripBlock(rest, '# BEGIN J-Line', '# END J-Line');
  rest = stripBlock(rest, '# === Basic Auth ===', '# ==================');
  if (wordpress.trim()) rest = stripBlock(rest, '# BEGIN WordPress', '# END WordPress');
  rest = rest.replace(/\n{3,}/g, '\n\n').trim();

  const parts = [];
  if (auth.trim()) parts.push(['# BEGIN J-Line', auth.trim(), '# END J-Line'].join('\n'));
  if (rest) parts.push(rest);
  if (wordpress.trim()) parts.push(wordpress.trim());
  return parts.join('\n\n') + '\n';
}

module.exports = { mergeHtaccess };

if (require.main === module) {
  const [existing, auth, wordpress] = process.argv.slice(2);
  process.stdout.write(mergeHtaccess(readArg(existing), readArg(auth), readArg(wordpress)));
}
