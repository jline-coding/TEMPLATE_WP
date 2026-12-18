# WordPress Template 

🇯🇵 [日本語](#日本語版) | 🇻🇳 [Tiếng Việt](#bản-tiếng-việt)

---

<a id="日本語版"></a>
# 日本語版 (Japanese)

## 1. 初期セットアップコマンド (deploy-config.json と Actions secrets の設定完了後にプロジェクトで1回のみ実行)
```bash
npm ci
npm run wp:download
# 特定のバージョンを指定したい場合 (例): npm run wp:download -- --version=6.5.2

npm run link
# 注意: 仮想サーバーを確認し、リンクが存在しない、または削除されている場合は、このコマンドを再実行してください。
```

## 2. 開発用コマンド (コーディング時に毎回実行)
```bash
npm start
または 
npm run dev
```

回帰テスト: `npm test`。PHP テストは PATH の `php` または `PHP_BINARY` を使用します。
GitHub のデプロイとリリースが確認するのは、サーバーに送るものだけです: ビルドが成功すること、そしてビルド後のテーマのチェック（`npm run verify:output`: テーマがない、WordPress が認識できない、`.env` や `__workbench` が含まれる場合に停止）。PHP の構文エラーなどは警告として表示するだけで、デプロイは止めません。Workbench はサーバーに送られないため、デプロイでは確認しません。
`npm run link` は既存の通常ファイル・ディレクトリを削除しません。競合する場合は `project_dir` を変更してください。

## 3. システム要件
- Node.js 24.22.1+ (`node -v`)
- npm 9+ (`npm -v`)
- Git 2.30+ (`git --version`)
- ローカルサーバー (Laragon, XAMPP など)

## 4. `deploy-config.json` の設定
```json
{
  "theme_name": "original-theme",
  "project_dir": "template_jline_wp",
  "folder_wp": "wp-bridge2026",
  "source_folder": "public",
  "build_command": "npm run wp:download && npm run build",
  "use_webp": true,
  "use_scss": true,
  "production": {
    "deploy_method": "----(zip)----(ftp)----(ssh)----",
    "server": "----YOUR_SERVER_NAME_CONFIG-----",
    "basic_auth": {
      "username": "----username-----",
      "password": "----password-----"
    }
  },
  "test": {
    "deploy_method": "----(zip)----(ftp)----(ssh)----",
    "server": "----YOUR_SERVER_NAME_CONFIG-----",
    "basic_auth": {
      "username": "----username-----",
      "password": "----password-----"
    }
  }
}
```
**設定項目の説明:**

| 設定項目 | 説明 |
|---|---|
| `theme_name` | 出力される WordPress テーマのディレクトリ名を指定します（例: `original-theme`）。 |
| `project_dir` | サーバー上に Web サイトのコードを格納するために自動生成されるターゲットのディレクトリ名です（例: `task01`, `template_jline_wp`...）。 |
| `folder_wp` | (任意) WordPress のインストール先サブディレクトリ名（例: `wp-bridge2026`, `wp`）。空文字、`false`、または未設定の場合はルート直下に配置されます（`project_dir/folder_wp`）。 |
| `source_folder` | サーバーにデプロイするビルド済みソースコードのディレクトリ名を指定します。 |
| `build_command` | GitHub Actions がデプロイを開始する前に、WordPress コアのダウンロードとビルドを自動的に実行するためのコマンドです。引数を追加して特定の WP バージョンを指定することも可能です（例: `npm run wp:download -- --version=6.5.2`）。 |
| `use_webp` | (任意) 既定 `true`: JPG/PNG を WebP に変換。`false`: 変換せずそのままコピー（テーマ内の画像パスも `.jpg`/`.png` で記述）。 |
| `use_scss` | (任意) 既定 `true`: SCSS をコンパイル。`false`: SCSS を使わず `src/assets/css/` に書いた素の CSS をそのまま出力。Workbench は SCSS 前提のため起動せず、関連テストも自動スキップ。 |
| `"production"` | クライアントの本番環境 (Production) 向けのパラメータ設定です。 |
| `"test"` | 内部テスト/ステージング環境 (Test/Staging) 向けのパラメータ設定です。 |
| `"deploy_method"` | サーバーへのデプロイ方法。`ssh` (推奨) , `ftp` , またはパッケージ出力用の `zip` の3つのオプションから選択します。 |
| `"server"` | サーバーの識別キー。この値は、GitHub の Repository または Organization で設定する Secret 名のプレフィックスと完全に一致させる必要があります。 |
| `"basic_auth"` | (オプション) サイトに Basic 認証（パスワード保護）を設定したい場合のみ使用します。設定されている場合、システムは自動的に暗号化されたパスワードを使用して `.htaccess` ファイルを生成し、アクセスを制限します。Basic 認証が不要な場合は、この `"basic_auth"` ブロック全体を削除して構いません。 |

## 5. ローカル環境ファイル (`.env`) の設定
`.env` ファイルは、開発者のローカル環境でプロジェクトを実行するために使用されます。

**設定変数の説明:**

| 変数名 | 説明 | 各環境ソフトウェアの例 |
|---|---|---|
| `PROXY_URL` | プロジェクトが稼働しているローカルサーバーの仮想 URL。BrowserSync がプロキシとして機能し、ライブリロードをサポートするために使用されます。 | **Laragon (Win)**: `my-project.test`<br>**XAMPP**: `localhost/my-project`<br>**MAMP**: `localhost:8888/my-project` |
| `WEB_ROOT` | ローカルサーバーの Web ルートディレクトリ（root）への絶対物理パス。`npm run link` コマンドでルーティングを正常に作成するために必要です。 | **Laragon (Win)**: `C:\laragon\www`<br>**XAMPP (Win)**: `C:\xampp\htdocs`<br>**XAMPP (macOS)**: `/Applications/XAMPP/xamppfiles/htdocs`<br>**XAMPP (Linux)**: `/opt/lampp/htdocs`<br>**MAMP (macOS)**: `/Applications/MAMP/htdocs` |



---

<br><br><br>

<a id="bản-tiếng-việt"></a>
# Bản Tiếng Việt

## 1. Lệnh khởi tạo (Chỉ chạy 1 lần khi cài đặt dự án sau khi setup deploy-config.json và Actions secrets)
```bash
npm ci
npm run wp:download
# Chú ý: Có thể tải phiên bản WordPress cụ thể bằng cách thêm tham số (Ví dụ: npm run wp:download -- --version=6.5.2)

npm run link
# Chú ý: Kiểm tra server ảo, nếu thư mục dự án chưa có hoặc bị xóa thì phải chạy lại lệnh này.
```

## 2. Lệnh phát triển (Chạy mỗi khi ngồi code)
```bash
npm start
hoặc 
npm run dev
```

Chạy kiểm thử: `npm test`. Các bài kiểm tra PHP dùng `php` trong PATH hoặc biến `PHP_BINARY`; nếu chưa có PHP, các bài đó sẽ được bỏ qua.
Deploy và release trên GitHub chỉ kiểm tra những gì được đẩy lên server: build phải thành công, rồi kiểm tra theme sau khi build (`npm run verify:output`: dừng khi không có theme, WordPress không nhận ra theme, hoặc có `.env`/`__workbench` trong theme). Lỗi PHP (cú pháp, `require` tới file không tồn tại) chỉ hiện cảnh báo, không chặn deploy. Workbench không được đẩy lên server nên deploy không kiểm tra nó.
`npm run link` giữ nguyên file/thư mục thật đã tồn tại. Nếu trùng đường dẫn, hãy đổi `project_dir`.

## 3. Yêu cầu hệ thống
- Node.js 24.22.1+ (`node -v`)
- npm 9+ (`npm -v`)
- Git 2.30+ (`git --version`)
- Local Server (Laragon, XAMPP, v.v...)

## 4. Setup `deploy-config.json`
```json
{
  "theme_name": "original-theme",
  "project_dir": "template_jline_wp",
  "folder_wp": "wp-bridge2026",
  "source_folder": "public",
  "build_command": "npm run wp:download && npm run build",
  "use_webp": true,
  "use_scss": true,
  "production": {
    "deploy_method": "----(zip)----(ftp)----(ssh)----",
    "server": "----YOUR_SERVER_NAME_CONFIG-----",
    "basic_auth": {
      "username": "----username-----",
      "password": "----password-----"
    }
  },
  "test": {
    "deploy_method": "----(zip)----(ftp)----(ssh)----",
    "server": "----YOUR_SERVER_NAME_CONFIG-----",
    "basic_auth": {
      "username": "----username-----",
      "password": "----password-----"
    }
  }
}
```
**Bảng Tham Số `deploy-config.json`:**

| Tên Trường Cấu Hình | Ý Nghĩa / Mục Đích Sử Dụng |
|---|---|
| `theme_name` | Tên thư mục theme WordPress sẽ được tạo ra và sử dụng cho dự án (ví dụ: `original-theme`). |
| `project_dir` | Tên thư mục đích (thư mục gốc dự án) sẽ được hệ thống khởi tạo tự động để lưu trữ toàn bộ mã nguồn website trên máy chủ đích (ví dụ: `task01`, `template_jline_wp`...). |
| `folder_wp` | (Tùy chọn) Tên thư mục con lưu trữ WordPress (ví dụ: `wp-bridge2026`, `wp`). Nếu để rỗng `""`, `false` hoặc không khai báo thì hệ thống lưu trữ trực tiếp tại thư mục gốc như cũ. Đường dẫn đích sẽ là `project_dir/folder_wp`. |
| `source_folder` | Chỉ định tên thư mục mã nguồn đã được biên dịch (build) để xuất bản lên máy chủ. |
| `build_command` | Chuỗi lệnh tự động tải cấu trúc WordPress và biên dịch tài nguyên trước khi GitHub Action tiến hành triển khai. Có thể cài đặt phiên bản WP cụ thể bằng tham số (Ví dụ: bổ sung `npm run wp:download -- --version=6.5.2`). |
| `use_webp` | (Tùy chọn) Mặc định `true`: chuyển JPG/PNG sang WebP. `false`: giữ nguyên ảnh gốc (đường dẫn ảnh trong theme cũng viết `.jpg`/`.png`). |
| `use_scss` | (Tùy chọn) Mặc định `true`: biên dịch SCSS. `false`: không dùng SCSS, viết CSS thuần trong `src/assets/css/` và được xuất nguyên vẹn. Workbench cần SCSS nên không chạy, các test liên quan tự bỏ qua. |
| `"production"` | Cấu hình thông số triển khai cho môi trường chính thức (Production) của khách hàng. |
| `"test"` | Cấu hình thông số triển khai cho môi trường kiểm thử (Test/Staging) nội bộ. |
| `"deploy_method"` | Phương thức truyền tải mã nguồn. Hỗ trợ 3 lựa chọn: `ssh` (khuyên dùng), `ftp`, hoặc `zip` (chỉ đóng gói phát hành). |
| `"server"` | Khóa định danh của máy chủ. Giá trị này phải khớp với tiền tố tên cấu hình Secret (Repository Secrets) trên GitHub Repository hoặc Organization. |
| `"basic_auth"` | (Tùy chọn) Chỉ sử dụng khi bạn muốn cài đặt xác thực cơ bản (Basic Auth - yêu cầu nhập tài khoản/mật khẩu để xem trang). Hệ thống sẽ tự động mã hoá và tạo file `.htaccess` ngăn chặn truy cập công khai. Nếu không có nhu cầu bảo vệ bằng mật khẩu, bạn có thể xóa hoàn toàn block `"basic_auth"` này khỏi file JSON. |

## 5. Setup File Môi Trường Local (.env)
File `.env` dùng để thiết lập cấu hình chạy tại máy tính của lập trình viên trong quá trình phát triển (Local).

**Bảng Tham Số Biến Môi Trường (.env):**

| Tên Biến | Ý Nghĩa / Mục Đích Sử Dụng | Ví Dụ Mặc Định Theo Local Server |
|---|---|---|
| `PROXY_URL` | URL trang web của máy chủ ảo (Local Server) mà dự án đang chạy. Định nghĩa này dùng để công cụ BrowserSync bọc proxy hỗ trợ live-reload. | **Laragon (Win)**: `my-project.test`<br>**XAMPP**: `localhost/my-project`<br>**MAMP**: `localhost:8888/my-project` |
| `WEB_ROOT` | Đường dẫn vật lý tuyệt đối kết nối đến thư mục gốc lưu trữ web của Local Server (Thư mục root). Dùng để bổ trợ việc khai thông cho lệnh `npm run link` tạo định tuyến tắt thành công. | **Laragon (Win)**: `C:\laragon\www`<br>**XAMPP (Win)**: `C:\xampp\htdocs`<br>**XAMPP (macOS)**: `/Applications/XAMPP/xamppfiles/htdocs`<br>**XAMPP (Linux)**: `/opt/lampp/htdocs`<br>**MAMP (macOS)**: `/Applications/MAMP/htdocs` |

npm run plugins:pull

