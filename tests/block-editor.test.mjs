import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(root, 'src/assets/js/blockeditor-variations.js');
const phpPath = path.join(root, 'src/includes/editor-block-theme.php');
const blockJsonPath = path.join(root, 'src/blocks/original-table/block.json');

// The custom table block is optional: projects that prune it skip these tests.
const hasBlockEditor = [scriptPath, phpPath, blockJsonPath].every((file) => fs.existsSync(file));
const blockTest = hasBlockEditor
  ? test
  : (name) => test(name, { skip: 'custom table block is not used in this project' }, () => {});

// Minimal stand-in for the WordPress editor globals the script uses.
function loadBlock({ selection } = {}) {
  const registered = {};
  const notices = [];
  const updates = [];
  let selectionState = selection;
  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
  const Content = ({ value }) => ({ raw: value });
  const RichText = Object.assign(function RichText() {}, { Content });
  const blockProps = (props = {}) => ({ ...props, className: ['wp-block-original-table', props.className].filter(Boolean).join(' ') });
  const wp = {
    blocks: {
      registerBlockType: (name, settings) => { registered[name] = settings; },
      createBlock: (name, attributes) => ({ name, attributes }),
    },
    element: {
      createElement: h,
      Fragment: 'Fragment',
      useState: (initial) => [selectionState ?? initial, (value) => { selectionState = value; }],
      useRef: (initial) => ({ current: initial }),
    },
    blockEditor: {
      useBlockProps: Object.assign(blockProps, { save: blockProps }),
      useSettings: () => [[{ name: 'Noto Sans JP', slug: 'noto', fontFamily: '"Noto Sans JP", sans-serif' }]],
      RichText,
      InspectorControls: 'InspectorControls',
      BlockControls: 'BlockControls',
      PanelColorSettings: 'PanelColorSettings',
      FontSizePicker: 'FontSizePicker',
    },
    components: {
      PanelBody: 'PanelBody', Button: 'Button', ToolbarGroup: 'ToolbarGroup', ToolbarButton: 'ToolbarButton',
      SelectControl: 'SelectControl', RangeControl: 'RangeControl', TextControl: 'TextControl',
    },
    i18n: {
      __: (text) => text,
      sprintf: (format, ...args) => format.replace(/%(\d+\$)?d/g, (m, pos) => String(pos ? args[parseInt(pos, 10) - 1] : args.shift())),
    },
    data: { dispatch: () => ({ createNotice: (...args) => notices.push(args) }) },
  };
  vm.runInNewContext(fs.readFileSync(scriptPath, 'utf8'), { window: { wp }, String, Object, Array, Math, Map, parseInt });
  const settings = registered['original/table'];
  assert(settings, 'original/table is registered');
  const edit = (rows) => settings.edit({ attributes: { rows }, setAttributes: (attrs) => updates.push(attrs.rows), isSelected: true });
  return { settings, edit, notices, updates, get selection() { return selectionState; } };
}

function render(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (Array.isArray(node)) return node.map(render).join('');
  if (typeof node !== 'object') return String(node);
  if ('raw' in node) return node.raw;
  if (typeof node.type === 'function') return render(node.type(node.props));
  const attrs = Object.entries(node.props)
    .filter(([key, value]) => key !== 'key' && value !== undefined && typeof value !== 'function')
    .map(([key, value]) => {
      const name = { className: 'class', rowSpan: 'rowspan', colSpan: 'colspan' }[key] || key;
      const text = typeof value === 'object'
        ? Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}:${v}`).join(';')
        : value;
      return ` ${name}="${text}"`;
    }).join('');
  return `<${node.type}${attrs}>${render(node.children)}</${node.type}>`;
}

function find(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) { const hit = find(child, predicate); if (hit) return hit; }
    return null;
  }
  if (predicate(node)) return node;
  return find(node.children, predicate);
}

const cell = (content, extra = {}) => ({ content, tag: 'td', rowspan: 1, colspan: 1, style: {}, ...extra });
const plain = (value) => JSON.parse(JSON.stringify(value));
const shape = (rows) => plain(rows).map((row) => row.cells.map((c) => `${c.content || '_'}${c.rowspan > 1 ? 'r' + c.rowspan : ''}${c.colspan > 1 ? 'c' + c.colspan : ''}`).join(' '));
const click = (tree, label) => {
  const button = find(tree, (n) => n.props && n.props.label === label) || find(tree, (n) => n.type === 'Button' && n.children.includes(label));
  assert(button, `control "${label}" is rendered`);
  button.props.onClick();
};

// A at (0,0) spans two rows.
const spanned = () => [
  { cells: [cell('A', { rowspan: 2 }), cell('B'), cell('C')] },
  { cells: [cell('E'), cell('F')] },
  { cells: [cell('G'), cell('H'), cell('I')] },
];

blockTest('save renders a figure with spans, header scope and allowed styles only', () => {
  const { settings } = loadBlock();
  const html = render(settings.save({ attributes: { rows: [
    { cells: [cell('Head', { tag: 'th', colspan: 2, style: { textAlign: 'center', position: 'fixed' } })] },
    { cells: [cell('x', { style: { borderColor: '#f00' } }), cell('y')] },
  ] } }));
  assert.equal(html,
    '<figure class="wp-block-original-table wp-block-table"><table class="wp-block-original-table__table"><tbody>' +
    '<tr><th class="wp-block-original-table__cell" colspan="2" scope="col" style="text-align:center">Head</th></tr>' +
    '<tr><td class="wp-block-original-table__cell" style="border:1px solid #f00">x</td><td class="wp-block-original-table__cell">y</td></tr>' +
    '</tbody></table></figure>');
});

blockTest('the first version still validates and migrates to normalized rows', () => {
  const { settings } = loadBlock();
  const [v1] = settings.deprecated;
  const html = render(v1.save({ attributes: { rows: v1.attributes.rows.default } }));
  assert.match(html, /^<table class="wp-block-original-table wp-block-table"><tbody><tr><td style="">Cell 1<\/td>/);
  const migrated = v1.migrate({ rows: [{ cells: [cell('a', { colspan: 2 })] }, { cells: [cell('b')] }] });
  assert.deepEqual(shape(migrated.rows), ['ac2', 'b _']);
});

blockTest('inserting a row inside a rowspan extends the spanning cell', () => {
  const block = loadBlock({ selection: ['0:1'] });
  click(block.edit(spanned()), 'Insert row below');
  assert.deepEqual(shape(block.updates.at(-1)), ['Ar3 B C', '_ _', 'E F', 'G H I']);
});

blockTest('deleting the top row of a rowspan keeps the cell and its content', () => {
  const block = loadBlock({ selection: ['0:1'] });
  click(block.edit(spanned()), 'Delete row');
  assert.deepEqual(shape(block.updates.at(-1)), ['A E F', 'G H I']);
});

blockTest('inserting a column inside a colspan widens the cell', () => {
  const block = loadBlock({ selection: ['1:0'] });
  click(block.edit([
    { cells: [cell('A', { colspan: 2 }), cell('B')] },
    { cells: [cell('C'), cell('D'), cell('E')] },
  ]), 'Insert column right');
  assert.deepEqual(shape(block.updates.at(-1)), ['Ac3 B', 'C _ D E']);
});

blockTest('merging a rectangle combines content; a non-rectangle is refused with a notice', () => {
  const ok = loadBlock({ selection: ['1:1', '1:2', '2:1', '2:2'] });
  click(ok.edit(spanned()), 'Merge cells');
  assert.deepEqual(shape(ok.updates.at(-1)), ['Ar2 B C', 'E<br>F<br>H<br>Ir2c2', 'G']);
  assert.deepEqual(plain(ok.selection), ['1:1']);

  const bad = loadBlock({ selection: ['0:0', '0:1'] });
  click(bad.edit(spanned()), 'Merge cells');
  assert.equal(bad.updates.length, 0);
  assert.equal(bad.notices.length, 1);
});

blockTest('splitting a merged cell restores single cells', () => {
  const block = loadBlock({ selection: ['0:0'] });
  click(block.edit(spanned()), 'Split cell');
  assert.deepEqual(shape(block.updates.at(-1)), ['A B C', '_ E F', 'G H I']);
});

blockTest('a stale selection (after undo) renders without crashing', () => {
  const block = loadBlock({ selection: ['9:9'] });
  const tree = block.edit(spanned());
  assert.equal(find(tree, (n) => n.type === 'BlockControls'), null);
});

blockTest('core/table converts in both directions', () => {
  const { settings } = loadBlock();
  const toCustom = settings.transforms.from[0].transform({
    head: [{ cells: [{ content: 'H', tag: 'th', colspan: '2' }] }],
    body: [{ cells: [{ content: 'a', tag: 'td', align: 'right' }, { content: 'b', tag: 'td' }] }],
  });
  assert.deepEqual(shape(toCustom.attributes.rows), ['Hc2', 'a b']);
  const toCore = settings.transforms.to[0].transform(toCustom.attributes);
  assert.deepEqual(plain(toCore.attributes.body[0].cells[0]), { content: 'H', tag: 'th', colspan: '2' });
  assert.equal(toCore.attributes.body[1].cells[0].align, 'right');
});

blockTest('block.json, PHP registration and translations stay in step with the script', () => {
  const meta = JSON.parse(fs.readFileSync(blockJsonPath, 'utf8'));
  const php = fs.readFileSync(phpPath, 'utf8');
  assert.equal(meta.apiVersion, 3);
  assert.equal(meta.name, 'original/table');
  assert(php.includes(`'${meta.editorScript}'`), 'editorScript handle is registered in PHP');
  assert(php.includes(`'slug'  => '${meta.category}'`), 'block category is registered in PHP');

  const strings = [...new Set([...fs.readFileSync(scriptPath, 'utf8').matchAll(/__\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]))];
  const [ja] = php.split(/0 === strpos\( \$locale, 'ja' \) \) \{\s*return array\(/).slice(1);
  for (const text of strings) {
    const key = `'${text}'`;
    assert(ja.includes(key), `Japanese translation for ${key}`);
  }
});
