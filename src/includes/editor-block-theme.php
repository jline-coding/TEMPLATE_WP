<?php
/**
 * Block editor integration: editor script, custom table block, editor styles,
 * block category and block styles.
 */

/**
 * Return the label for the current admin language (Japanese or English).
 */
function theme_editor_label( $en, $ja ) {
	$locale = get_user_locale();
	if ( 0 === strpos( $locale, 'ja' ) ) {
		return $ja;
	}
	return $en;
}

/**
 * Translations for the editor script, keyed by the English source strings used in
 * assets/js/blockeditor-variations.js. Keep the list in step with the script.
 */
function theme_block_editor_strings() {
	$locale = get_user_locale();

	if ( 0 === strpos( $locale, 'ja' ) ) {
		return array(
			'A table needs at least one column.'                    => '表には少なくとも1列が必要です。',
			'A table needs at least one row.'                       => '表には少なくとも1行が必要です。',
			'Background color'                                      => '背景色',
			'Border color'                                          => '枠線の色',
			'Border style'                                          => '枠線の種類',
			'Border width (px)'                                     => '枠線の太さ（px）',
			'Bottom'                                                => '下',
			'Cell selection'                                        => 'セルの選択',
			'Cell style (%d)'                                       => 'セルのスタイル（%d）',
			'Cell type'                                             => 'セルの種類',
			'Center'                                                => '中央',
			'Click a cell to select it. Ctrl/⌘ + click adds cells, Shift + click selects a range.' => 'セルをクリックして選択します。Ctrl/⌘ + クリックで追加、Shift + クリックで範囲選択できます。',
			'Colors'                                                => '色',
			'Dashed'                                                => '破線',
			'Data (td)'                                             => 'データ（td）',
			'Default'                                               => 'デフォルト',
			'Delete column'                                         => '列を削除',
			'Delete row'                                            => '行を削除',
			'Dotted'                                                => '点線',
			'Double'                                                => '二重線',
			'Enter text…'                                           => 'テキストを入力…',
			'Font family'                                           => 'フォント',
			'Font weight'                                           => '文字の太さ',
			'Header (th)'                                           => '見出し（th）',
			'Insert column left'                                    => '左に列を挿入',
			'Insert column right'                                   => '右に列を挿入',
			'Insert row above'                                      => '上に行を挿入',
			'Insert row below'                                      => '下に行を挿入',
			'Justify'                                               => '両端揃え',
			'Left'                                                  => '左',
			'Line height'                                           => '行の高さ',
			'Merge cells'                                           => 'セルを結合',
			'Merge down'                                            => '下と結合',
			'Merge right'                                           => '右と結合',
			'Middle'                                                => '中央',
			'None'                                                  => 'なし',
			'Right'                                                 => '右',
			'Row %1$d, column %2$d'                                 => '%1$d行目、%2$d列目',
			'Select all'                                            => 'すべて選択',
			'Select column'                                         => '列を選択',
			'Select row'                                            => '行を選択',
			'Selected cells must form a complete rectangle to merge.' => '結合するには、選択したセルが長方形になっている必要があります。',
			'Selected cells: %d'                                    => '選択中のセル：%d',
			'Solid'                                                 => '実線',
			'Split cell'                                            => 'セルを分割',
			'Text align'                                            => '横位置',
			'Text color'                                            => '文字色',
			'There is no cell to merge with.'                       => '結合できるセルがありません。',
			'Top'                                                   => '上',
			'Vertical align'                                        => '縦位置',
		);
	}

	return array(); // English source strings are used as they are.
}

/**
 * Register the editor script and the original/table block (metadata in blocks/original-table/block.json).
 */
function theme_register_editor_blocks() {
	$script_path = get_theme_file_path( 'assets/js/blockeditor-variations.js' );
	$block_dir   = get_theme_file_path( 'blocks/original-table' );
	if ( ! file_exists( $script_path ) || ! file_exists( $block_dir . '/block.json' ) ) {
		return;
	}

	wp_register_script(
		'theme-block-editor',
		get_theme_file_uri( 'assets/js/blockeditor-variations.js' ),
		array( 'wp-blocks', 'wp-block-editor', 'wp-components', 'wp-data', 'wp-element', 'wp-i18n', 'wp-notices' ),
		(string) filemtime( $script_path ),
		array( 'in_footer' => true )
	);
	wp_localize_script( 'theme-block-editor', 'themeBlockEditor', array( 'i18n' => theme_block_editor_strings() ) );

	register_block_type(
		$block_dir,
		array( 'title' => theme_editor_label( 'Flexible Table', '表（セル結合対応）' ) )
	);
}
add_action( 'init', 'theme_register_editor_blocks' );

// Editor styles: the same stylesheet styles the editor canvas and the front end.
add_action(
	'after_setup_theme',
	function () {
		add_theme_support( 'editor-styles' );
		if ( file_exists( get_theme_file_path( 'assets/css/blockeditor.css' ) ) ) {
			add_editor_style( 'assets/css/blockeditor.css' );
		}
	}
);

// Block styles on the front end.
add_action(
	'wp_enqueue_scripts',
	function () {
		$css_path = get_theme_file_path( 'assets/css/blockeditor.css' );
		if ( ! file_exists( $css_path ) ) {
			return;
		}

		wp_enqueue_style(
			'mytheme-block-style',
			get_theme_file_uri( 'assets/css/blockeditor.css' ),
			array( 'wp-block-library' ),
			(string) filemtime( $css_path )
		);
	},
	20
);

// Block category for the theme's own blocks.
add_filter(
	'block_categories_all',
	function ( $categories ) {
		return array_merge(
			array(
				array(
					'slug'  => 'my-category-custom',
					'title' => theme_editor_label( 'Custom Blocks', 'ブロックカスタム' ),
					'icon'  => 'screenoptions',
				),
			),
			$categories
		);
	}
);

// Block styles (extra classes selectable in the editor).
add_action(
	'init',
	function () {
		register_block_style(
			'core/heading',
			array(
				'name'  => 'dot',
				'label' => theme_editor_label( 'Dot', 'ドット' ),
			)
		);

		register_block_style(
			'core/button',
			array(
				'name'  => 'style01',
				'label' => theme_editor_label( 'Style 01', 'スタイル 01' ),
			)
		);
	}
);
