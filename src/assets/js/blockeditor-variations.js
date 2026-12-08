/**
 * Block editor extensions for the theme.
 *
 * original/table: a table block with merged cells, multi-cell selection and per-cell styles.
 * Block metadata (attributes, supports, category) lives in blocks/original-table/block.json and
 * is registered in PHP; this file adds the editor UI, save output, transforms and the
 * deprecation that keeps tables saved by the first version of the block valid.
 *
 * Table model: `rows[].cells[]` with rowspan/colspan, as stored in the block attributes.
 * Every operation expands the rows into a rectangular grid where each slot points to the
 * cell covering it, edits the grid, and writes it back. Spans are always recomputed from the
 * grid, so inserting or deleting rows and columns never leaves a broken table.
 */
(function (wp) {
    'use strict';

    if (!wp || !wp.blocks || !wp.blockEditor) return;

    const { registerBlockType, createBlock } = wp.blocks;
    const { createElement: el, Fragment, useState, useRef } = wp.element;
    const { useBlockProps, RichText, InspectorControls, BlockControls, PanelColorSettings, FontSizePicker } = wp.blockEditor;
    const { PanelBody, Button, ToolbarGroup, ToolbarButton, SelectControl, RangeControl, TextControl } = wp.components;
    const { __: wpTranslate, sprintf } = wp.i18n;

    // Translations come from PHP (themeBlockEditor.i18n) so no .mo/.json files are needed.
    const STRINGS = (window.themeBlockEditor && window.themeBlockEditor.i18n) || {};
    const __ = (text) => STRINGS[text] || wpTranslate(text, 'mytheme');

    const BLOCK_NAME = 'original/table';
    const CLASS_TABLE = 'wp-block-original-table__table';
    const CLASS_CELL = 'wp-block-original-table__cell';
    const STYLE_KEYS = ['color', 'backgroundColor', 'textAlign', 'verticalAlign', 'fontFamily', 'fontWeight', 'fontSize', 'lineHeight'];
    const BORDER_KEYS = ['borderWidth', 'borderStyle', 'borderColor'];
    const SELECTED_CELL_STYLE = { boxShadow: 'inset 0 0 0 2px var(--wp-admin-theme-color, #3858e9)' };
    const CONTROL_PROPS = { __next40pxDefaultSize: true, __nextHasNoMarginBottom: true };

    // ================== GRID MATH ==================

    const emptyCell = (tag) => ({ content: '', tag: tag === 'th' ? 'th' : 'td', style: {} });
    const cellKey = (r, c) => r + ':' + c;

    /** Expand stored rows into a rectangular grid of shared cell objects. */
    function toGrid(rows) {
        const source = Array.isArray(rows) && rows.length ? rows : [{ cells: [] }];
        const grid = source.map(() => []);
        source.forEach((row, r) => {
            let col = 0;
            ((row && row.cells) || []).forEach((stored) => {
                while (grid[r][col]) col++;
                const cell = {
                    content: typeof stored.content === 'string' ? stored.content : String(stored.content || ''),
                    tag: stored.tag === 'th' ? 'th' : 'td',
                    style: Object.assign({}, stored.style || {}),
                };
                const rowspan = Math.min(Math.max(1, parseInt(stored.rowspan, 10) || 1), source.length - r);
                const colspan = Math.max(1, parseInt(stored.colspan, 10) || 1);
                for (let i = 0; i < rowspan; i++) {
                    for (let j = 0; j < colspan; j++) {
                        if (!grid[r + i][col + j]) grid[r + i][col + j] = cell;
                    }
                }
                col += colspan;
            });
        });
        const width = Math.max(1, ...grid.map((row) => row.length));
        grid.forEach((row) => {
            for (let c = 0; c < width; c++) {
                if (!row[c]) row[c] = emptyCell();
            }
        });
        return grid;
    }

    /** List every cell once, at its top-left slot, with its spans. Row-major order. */
    function listCells(grid) {
        const entries = [];
        grid.forEach((row, r) => {
            row.forEach((cell, c) => {
                if ((r > 0 && grid[r - 1][c] === cell) || (c > 0 && row[c - 1] === cell)) return;
                let cs = 1;
                while (row[c + cs] === cell) cs++;
                let rs = 1;
                while (grid[r + rs] && grid[r + rs][c] === cell) rs++;
                entries.push({ cell, r, c, rs, cs });
            });
        });
        return entries;
    }

    /** Group listed cells by the row of their top-left slot. */
    function cellsByRow(grid) {
        const rows = grid.map(() => []);
        listCells(grid).forEach((entry) => rows[entry.r].push(entry));
        return rows;
    }

    /** Write a grid back to the stored rows format. */
    function fromGrid(grid) {
        return cellsByRow(grid).map((entries) => ({
            cells: entries.map(({ cell, rs, cs }) => ({
                content: cell.content,
                tag: cell.tag,
                rowspan: rs,
                colspan: cs,
                style: cell.style,
            })),
        }));
    }

    const boundsOf = (entries) => ({
        top: Math.min(...entries.map((e) => e.r)),
        bottom: Math.max(...entries.map((e) => e.r + e.rs - 1)),
        left: Math.min(...entries.map((e) => e.c)),
        right: Math.max(...entries.map((e) => e.c + e.cs - 1)),
    });

    const intersects = (e, b) => e.r <= b.bottom && e.r + e.rs - 1 >= b.top && e.c <= b.right && e.c + e.cs - 1 >= b.left;

    /** Tag for a new cell placed between two neighbours (keeps header rows/columns as th). */
    function neighbourTag(before, after) {
        if (before && after) return before.tag === after.tag ? before.tag : 'td';
        return (before || after || {}).tag || 'td';
    }

    function insertRow(grid, at) {
        const width = grid[0].length;
        const row = [];
        for (let c = 0; c < width; c++) {
            const above = grid[at - 1] && grid[at - 1][c];
            const below = grid[at] && grid[at][c];
            // A cell spanning across the insertion point grows instead of being cut.
            row[c] = above && above === below ? above : emptyCell(neighbourTag(above, below));
        }
        grid.splice(at, 0, row);
    }

    function insertColumn(grid, at) {
        grid.forEach((row) => {
            const left = row[at - 1];
            const right = row[at];
            row.splice(at, 0, left && left === right ? left : emptyCell(neighbourTag(left, right)));
        });
    }

    /** Merge the given cells into one. Returns the merged entry key, or an error message. */
    function mergeEntries(grid, selected) {
        const bounds = boundsOf(selected);
        const covered = listCells(grid).filter((e) => intersects(e, bounds));
        const inside = covered.every((e) => e.r >= bounds.top && e.r + e.rs - 1 <= bounds.bottom && e.c >= bounds.left && e.c + e.cs - 1 <= bounds.right);
        if (!inside || covered.length !== selected.length) {
            return { error: __('Selected cells must form a complete rectangle to merge.') };
        }
        const target = covered[0].cell;
        target.content = covered.map((e) => e.cell.content).filter(Boolean).join('<br>');
        for (let r = bounds.top; r <= bounds.bottom; r++) {
            for (let c = bounds.left; c <= bounds.right; c++) grid[r][c] = target;
        }
        return { key: cellKey(bounds.top, bounds.left) };
    }

    function splitEntry(grid, entry) {
        for (let i = 0; i < entry.rs; i++) {
            for (let j = 0; j < entry.cs; j++) {
                if (i || j) grid[entry.r + i][entry.c + j] = emptyCell(entry.cell.tag);
            }
        }
    }

    // ================== OUTPUT HELPERS ==================

    /** Inline style for a cell: allowed keys only, borders as one shorthand. */
    function cellStyle(style) {
        const source = style || {};
        const out = {};
        STYLE_KEYS.forEach((key) => {
            if (source[key] !== undefined && source[key] !== null && source[key] !== '') out[key] = source[key];
        });
        if (BORDER_KEYS.some((key) => source[key])) {
            out.border = (source.borderWidth || '1px') + ' ' + (source.borderStyle || 'solid') + ' ' + (source.borderColor || 'currentColor');
        }
        return Object.keys(out).length ? out : undefined;
    }

    /** Header cells in the first row describe columns; in the first column they describe rows. */
    function scopeOf(entry) {
        if (entry.cell.tag !== 'th') return undefined;
        if (entry.r === 0) return 'col';
        if (entry.c === 0) return 'row';
        return undefined;
    }

    function cellAttributes(entry, extraStyle) {
        const style = cellStyle(entry.cell.style);
        return {
            key: entry.c,
            className: CLASS_CELL,
            rowSpan: entry.rs > 1 ? entry.rs : undefined,
            colSpan: entry.cs > 1 ? entry.cs : undefined,
            scope: scopeOf(entry),
            style: extraStyle ? Object.assign({}, style, extraStyle) : style,
        };
    }

    function notify(message) {
        if (wp.data && wp.data.dispatch('core/notices')) {
            wp.data.dispatch('core/notices').createNotice('warning', message, { type: 'snackbar', id: 'original-table-notice' });
        }
    }

    /** Read a theme setting with the WordPress 6.5+ API and fall back to the older one. */
    function useThemeSetting(path) {
        if (typeof wp.blockEditor.useSettings === 'function') return wp.blockEditor.useSettings(path)[0];
        return wp.blockEditor.useSetting ? wp.blockEditor.useSetting(path) : undefined;
    }

    /** Settings may arrive as a list or keyed by origin (custom / theme / default). */
    function settingList(value) {
        if (Array.isArray(value)) return value;
        if (!value) return [];
        return [].concat(value.custom || [], value.theme || [], value.default || []);
    }

    const toPx = (value) => (value === undefined || value === null || value === '' ? undefined : value + 'px');
    const fromPx = (value) => (value ? parseInt(value, 10) : undefined);

    // ================== EDIT ==================

    function TableEdit(props) {
        const { attributes, setAttributes, isSelected } = props;
        const [selection, setSelection] = useState([]);
        const pointerSelecting = useRef(false);
        const blockProps = useBlockProps({ className: 'wp-block-table' });
        const fontFamilies = settingList(useThemeSetting('typography.fontFamilies'));

        const grid = toGrid(attributes.rows);
        const rowsOfCells = cellsByRow(grid);
        const entries = [].concat(...rowsOfCells);
        const byKey = new Map(entries.map((e) => [cellKey(e.r, e.c), e]));
        // Keys can go stale after undo or an external change; keep only cells that still exist.
        const selected = isSelected ? selection.map((key) => byKey.get(key)).filter(Boolean) : [];
        const single = selected.length === 1 ? selected[0] : null;

        const commit = (nextSelection) => {
            setAttributes({ rows: fromGrid(grid) });
            if (nextSelection) setSelection(nextSelection);
        };

        const pickCell = (entry, event) => {
            const key = cellKey(entry.r, entry.c);
            if (event.shiftKey && selected.length) {
                const bounds = boundsOf([selected[0], entry]);
                const range = entries.filter((e) => intersects(e, bounds)).map((e) => cellKey(e.r, e.c));
                setSelection([cellKey(selected[0].r, selected[0].c)].concat(range.filter((k) => k !== cellKey(selected[0].r, selected[0].c))));
            } else if (event.ctrlKey || event.metaKey) {
                const keys = selected.map((e) => cellKey(e.r, e.c));
                setSelection(keys.includes(key) ? keys.filter((k) => k !== key) : keys.concat(key));
            } else if (!(single && cellKey(single.r, single.c) === key)) {
                setSelection([key]);
            }
        };

        // ---------- Structure operations ----------
        const addRow = (below) => {
            if (!single) return;
            insertRow(grid, below ? single.r + single.rs : single.r);
            commit([]);
        };

        const addColumn = (right) => {
            if (!single) return;
            insertColumn(grid, right ? single.c + single.cs : single.c);
            commit([]);
        };

        const deleteRows = () => {
            if (!selected.length) return;
            const { top, bottom } = boundsOf(selected);
            if (bottom - top + 1 >= grid.length) return notify(__('A table needs at least one row.'));
            grid.splice(top, bottom - top + 1);
            commit([]);
        };

        const deleteColumns = () => {
            if (!selected.length) return;
            const { left, right } = boundsOf(selected);
            if (right - left + 1 >= grid[0].length) return notify(__('A table needs at least one column.'));
            grid.forEach((row) => row.splice(left, right - left + 1));
            commit([]);
        };

        const mergeWithNeighbour = (direction) => {
            if (!single) return;
            const r = direction === 'down' ? single.r + single.rs : single.r;
            const c = direction === 'right' ? single.c + single.cs : single.c;
            const neighbour = grid[r] && grid[r][c] ? entries.find((e) => e.cell === grid[r][c]) : null;
            if (!neighbour) return notify(__('There is no cell to merge with.'));
            const result = mergeEntries(grid, [single, neighbour]);
            if (result.error) return notify(result.error);
            commit([result.key]);
        };

        const mergeSelected = () => {
            if (selected.length < 2) return;
            const result = mergeEntries(grid, selected);
            if (result.error) return notify(result.error);
            commit([result.key]);
        };

        const splitSelected = () => {
            if (!single || (single.rs === 1 && single.cs === 1)) return;
            splitEntry(grid, single);
            commit([cellKey(single.r, single.c)]);
        };

        // ---------- Selection shortcuts ----------
        const selectBand = (axis) => {
            if (!single) return;
            const bounds = axis === 'row'
                ? { top: single.r, bottom: single.r + single.rs - 1, left: 0, right: grid[0].length - 1 }
                : { top: 0, bottom: grid.length - 1, left: single.c, right: single.c + single.cs - 1 };
            setSelection(entries.filter((e) => intersects(e, bounds)).map((e) => cellKey(e.r, e.c)));
        };
        const selectAll = () => setSelection(entries.map((e) => cellKey(e.r, e.c)));

        // ---------- Cell content and style ----------
        const updateContent = (entry, value) => {
            entry.cell.content = typeof value === 'string' ? value : String(value);
            commit();
        };

        const updateCells = (patch) => {
            selected.forEach((entry) => {
                Object.keys(patch).forEach((key) => {
                    const value = patch[key];
                    if (key === 'tag') {
                        entry.cell.tag = value === 'th' ? 'th' : 'td';
                        return;
                    }
                    const style = Object.assign({}, entry.cell.style);
                    if (value === undefined || value === null || value === '') delete style[key];
                    else style[key] = value;
                    entry.cell.style = style;
                });
            });
            commit();
        };

        // ---------- Toolbar ----------
        const isMerged = !!single && (single.rs > 1 || single.cs > 1);
        const toolbar = selected.length ? el(BlockControls, { group: 'other' },
            el(ToolbarGroup, {},
                single && el(ToolbarButton, { icon: 'table-row-before', label: __('Insert row above'), onClick: () => addRow(false) }),
                single && el(ToolbarButton, { icon: 'table-row-after', label: __('Insert row below'), onClick: () => addRow(true) }),
                single && el(ToolbarButton, { icon: 'table-col-before', label: __('Insert column left'), onClick: () => addColumn(false) }),
                single && el(ToolbarButton, { icon: 'table-col-after', label: __('Insert column right'), onClick: () => addColumn(true) }),
                el(ToolbarButton, { icon: 'table-row-delete', label: __('Delete row'), onClick: deleteRows }),
                el(ToolbarButton, { icon: 'table-col-delete', label: __('Delete column'), onClick: deleteColumns })
            ),
            (selected.length > 1 || isMerged) && el(ToolbarGroup, {},
                selected.length > 1 && el(ToolbarButton, { icon: 'editor-contract', label: __('Merge cells'), onClick: mergeSelected }),
                isMerged && el(ToolbarButton, { icon: 'editor-expand', label: __('Split cell'), onClick: splitSelected })
            )
        ) : null;

        // ---------- Inspector ----------
        const first = selected[0] ? selected[0].cell : { tag: 'td', style: {} };
        const active = first.style || {};
        const buttonRow = { display: 'flex', flexWrap: 'wrap', gap: '8px' };
        const controlStack = { display: 'grid', gap: '16px' };

        const selectionPanel = el(PanelBody, { title: __('Cell selection'), initialOpen: true },
            el('p', {}, selected.length
                ? sprintf(__('Selected cells: %d'), selected.length)
                : __('Click a cell to select it. Ctrl/⌘ + click adds cells, Shift + click selects a range.')),
            selected.length > 0 && el('div', { style: buttonRow },
                single && el(Button, { variant: 'secondary', size: 'compact', onClick: () => selectBand('row') }, __('Select row')),
                single && el(Button, { variant: 'secondary', size: 'compact', onClick: () => selectBand('column') }, __('Select column')),
                el(Button, { variant: 'secondary', size: 'compact', onClick: selectAll }, __('Select all')),
                single && el(Button, { variant: 'secondary', size: 'compact', onClick: () => mergeWithNeighbour('right') }, __('Merge right')),
                single && el(Button, { variant: 'secondary', size: 'compact', onClick: () => mergeWithNeighbour('down') }, __('Merge down')),
                selected.length > 1 && el(Button, { variant: 'primary', size: 'compact', onClick: mergeSelected }, __('Merge cells')),
                isMerged && el(Button, { variant: 'secondary', size: 'compact', isDestructive: true, onClick: splitSelected }, __('Split cell'))
            )
        );

        const stylePanels = selected.length ? el(Fragment, {},
            el(PanelBody, { title: sprintf(__('Cell style (%d)'), selected.length), initialOpen: true },
                el('div', { style: controlStack },
                    el(SelectControl, Object.assign({}, CONTROL_PROPS, {
                        label: __('Cell type'),
                        value: first.tag,
                        options: [
                            { label: __('Data (td)'), value: 'td' },
                            { label: __('Header (th)'), value: 'th' },
                        ],
                        onChange: (value) => updateCells({ tag: value }),
                    })),
                    el(SelectControl, Object.assign({}, CONTROL_PROPS, {
                        label: __('Text align'),
                        value: active.textAlign || '',
                        options: [
                            { label: __('Default'), value: '' },
                            { label: __('Left'), value: 'left' },
                            { label: __('Center'), value: 'center' },
                            { label: __('Right'), value: 'right' },
                            { label: __('Justify'), value: 'justify' },
                        ],
                        onChange: (value) => updateCells({ textAlign: value }),
                    })),
                    el(SelectControl, Object.assign({}, CONTROL_PROPS, {
                        label: __('Vertical align'),
                        value: active.verticalAlign || '',
                        options: [
                            { label: __('Default'), value: '' },
                            { label: __('Top'), value: 'top' },
                            { label: __('Middle'), value: 'middle' },
                            { label: __('Bottom'), value: 'bottom' },
                        ],
                        onChange: (value) => updateCells({ verticalAlign: value }),
                    })),
                    el(SelectControl, Object.assign({}, CONTROL_PROPS, {
                        label: __('Font family'),
                        value: active.fontFamily || '',
                        options: [{ label: __('Default'), value: '' }].concat(
                            fontFamilies.map((family) => ({ label: family.name || family.slug, value: family.fontFamily }))
                        ),
                        onChange: (value) => updateCells({ fontFamily: value }),
                    })),
                    el(SelectControl, Object.assign({}, CONTROL_PROPS, {
                        label: __('Font weight'),
                        value: active.fontWeight || '',
                        options: [{ label: __('Default'), value: '' }].concat(
                            [100, 200, 300, 400, 500, 600, 700, 800, 900].map((weight) => ({ label: String(weight), value: String(weight) }))
                        ),
                        onChange: (value) => updateCells({ fontWeight: value }),
                    })),
                    el(FontSizePicker, {
                        __next40pxDefaultSize: true,
                        value: active.fontSize,
                        onChange: (value) => updateCells({ fontSize: value }),
                        withReset: true,
                    }),
                    el(TextControl, Object.assign({}, CONTROL_PROPS, {
                        label: __('Line height'),
                        type: 'number',
                        min: 0,
                        step: 0.1,
                        value: active.lineHeight || '',
                        onChange: (value) => updateCells({ lineHeight: /^\d*\.?\d+$/.test(value) ? value : '' }),
                    })),
                    el(RangeControl, Object.assign({}, CONTROL_PROPS, {
                        label: __('Border width (px)'),
                        min: 0,
                        max: 10,
                        allowReset: true,
                        value: fromPx(active.borderWidth),
                        onChange: (value) => updateCells({ borderWidth: toPx(value) }),
                    })),
                    el(SelectControl, Object.assign({}, CONTROL_PROPS, {
                        label: __('Border style'),
                        value: active.borderStyle || '',
                        options: [
                            { label: __('Default'), value: '' },
                            { label: __('Solid'), value: 'solid' },
                            { label: __('Dashed'), value: 'dashed' },
                            { label: __('Dotted'), value: 'dotted' },
                            { label: __('Double'), value: 'double' },
                            { label: __('None'), value: 'none' },
                        ],
                        onChange: (value) => updateCells({ borderStyle: value }),
                    }))
                )
            ),
            el(PanelColorSettings, {
                title: __('Colors'),
                initialOpen: false,
                colorSettings: [
                    { label: __('Text color'), value: active.color, onChange: (value) => updateCells({ color: value }) },
                    { label: __('Background color'), value: active.backgroundColor, onChange: (value) => updateCells({ backgroundColor: value }) },
                    { label: __('Border color'), value: active.borderColor, onChange: (value) => updateCells({ borderColor: value }) },
                ],
            })
        ) : null;

        // ---------- Table ----------
        const table = el('table', { className: CLASS_TABLE },
            el('tbody', {},
                rowsOfCells.map((rowEntries, r) => el('tr', { key: r },
                    rowEntries.map((entry) => {
                        const key = cellKey(entry.r, entry.c);
                        const isCellSelected = selected.some((e) => e === entry);
                        return el(entry.cell.tag, Object.assign(cellAttributes(entry, isCellSelected ? SELECTED_CELL_STYLE : null), {
                            key,
                            onMouseDown: (event) => {
                                pointerSelecting.current = true;
                                pickCell(entry, event);
                            },
                            onMouseUp: () => {
                                pointerSelecting.current = false;
                            },
                            // Keyboard users select a cell by moving focus into it.
                            onFocus: () => {
                                if (pointerSelecting.current || isCellSelected) return;
                                setSelection([key]);
                            },
                        }),
                            el(RichText, {
                                tagName: 'div',
                                value: entry.cell.content,
                                onChange: (value) => updateContent(entry, value),
                                placeholder: __('Enter text…'),
                                'aria-label': sprintf(__('Row %1$d, column %2$d'), entry.r + 1, entry.c + 1),
                            })
                        );
                    })
                ))
            )
        );

        return el(Fragment, {},
            toolbar,
            el(InspectorControls, {}, selectionPanel, stylePanels),
            el('figure', blockProps, table)
        );
    }

    // ================== SAVE ==================

    function TableSave({ attributes }) {
        const grid = toGrid(attributes.rows);
        return el('figure', useBlockProps.save({ className: 'wp-block-table' }),
            el('table', { className: CLASS_TABLE },
                el('tbody', {},
                    cellsByRow(grid).map((rowEntries, r) => el('tr', { key: r },
                        rowEntries.map((entry) => el(entry.cell.tag, cellAttributes(entry),
                            el(RichText.Content, { value: entry.cell.content })
                        ))
                    ))
                )
            )
        );
    }

    // ================== DEPRECATIONS ==================

    // Version 1: <table> root, inline border shorthand, default cells with sample text.
    // The save function is kept exactly as it was so existing posts still validate and migrate.
    const deprecatedV1 = {
        attributes: {
            rows: {
                type: 'array',
                default: [
                    { cells: [{ content: 'Cell 1', tag: 'td', rowspan: 1, colspan: 1, style: {} }, { content: 'Cell 2', tag: 'td', rowspan: 1, colspan: 1, style: {} }] },
                    { cells: [{ content: 'Cell 3', tag: 'td', rowspan: 1, colspan: 1, style: {} }, { content: 'Cell 4', tag: 'td', rowspan: 1, colspan: 1, style: {} }] },
                ],
            },
        },
        supports: {},
        save: function (props) {
            const { attributes } = props;
            return el('table', { className: 'wp-block-original-table wp-block-table' },
                el('tbody', {},
                    attributes.rows.map((row, r) =>
                        el('tr', { key: r },
                            row.cells.map((cell, c) =>
                                el(cell.tag || 'td', {
                                    key: c,
                                    rowSpan: cell.rowspan > 1 ? cell.rowspan : undefined,
                                    colSpan: cell.colspan > 1 ? cell.colspan : undefined,
                                    style: {
                                        ...(cell.style || {}),
                                        border: (cell.style && (cell.style.borderWidth || cell.style.borderColor)) ? `${cell.style.borderWidth || '1px'} ${cell.style.borderStyle || 'solid'} ${cell.style.borderColor || '#ccc'}` : undefined,
                                    },
                                },
                                    el(RichText.Content, { value: cell.content })
                                )
                            )
                        )
                    )
                )
            );
        },
        migrate: (attributes) => Object.assign({}, attributes, { rows: fromGrid(toGrid(attributes.rows)) }),
    };

    // ================== TRANSFORMS ==================

    const CORE_TABLE_SECTIONS = ['head', 'body', 'foot'];

    const transforms = {
        from: [{
            type: 'block',
            blocks: ['core/table'],
            isMatch: (attributes) => CORE_TABLE_SECTIONS.some((section) => (attributes[section] || []).length),
            transform: (attributes) => createBlock(BLOCK_NAME, {
                rows: fromGrid(toGrid([].concat(...CORE_TABLE_SECTIONS.map((section) => (attributes[section] || []).map((row) => ({
                    cells: (row.cells || []).map((cell) => ({
                        content: String(cell.content === undefined || cell.content === null ? '' : cell.content),
                        tag: cell.tag === 'th' ? 'th' : 'td',
                        rowspan: cell.rowspan,
                        colspan: cell.colspan,
                        style: cell.align ? { textAlign: cell.align } : {},
                    })),
                })))))),
            }),
        }],
        to: [{
            type: 'block',
            blocks: ['core/table'],
            transform: (attributes) => createBlock('core/table', {
                body: fromGrid(toGrid(attributes.rows)).map((row) => ({
                    cells: row.cells.map((cell) => {
                        const out = { content: cell.content, tag: cell.tag };
                        if (cell.colspan > 1) out.colspan = String(cell.colspan);
                        if (cell.rowspan > 1) out.rowspan = String(cell.rowspan);
                        if (['left', 'center', 'right'].includes(cell.style && cell.style.textAlign)) out.align = cell.style.textAlign;
                        return out;
                    }),
                })),
            }),
        }],
    };

    registerBlockType(BLOCK_NAME, {
        icon: 'grid-view',
        edit: TableEdit,
        save: TableSave,
        transforms,
        deprecated: [deprecatedV1],
    });

})(window.wp);
