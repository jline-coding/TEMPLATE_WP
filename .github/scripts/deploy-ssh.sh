#!/bin/bash
set -e

# ─────────────────────────────────────────────
# 🚀 WordPress deploy over SSH / rsync
# First deploy: zip + scp + unzip. Later deploys: rsync of the theme and plugins.
# Server-side data is preserved: Mailform Pro runtime data, plugins not managed by
# this repository, and .htaccess rules outside the deploy-managed sections.
# ─────────────────────────────────────────────

ENVIRONMENT=${DEPLOY_ENV:-test}

echo ""
echo "╔══════════════════════════════════════════════╗"
printf "║   🚀 WP DEPLOY SSH [ %-23s ] ║\n" "$(echo "$ENVIRONMENT" | tr 'a-z' 'A-Z')"
echo "╚══════════════════════════════════════════════╝"
echo ""

if [ ! -f "deploy-config.json" ]; then
    echo "❌ ERROR: deploy-config.json not found"
    exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Settings of the site being deployed. With "sites" in deploy-config.json, DEPLOY_SITE names it and
# project_dir / source_folder already include its path ("my-project/recruit", "public/recruit").
SITE_CONFIG=/tmp/_site_config.json
node "$SCRIPT_DIR/../../scripts/site-config.js" resolve > "$SITE_CONFIG"
[ -n "${DEPLOY_SITE:-}" ] && echo "🌐 Site: $DEPLOY_SITE"

PROJECT_DIR=$(jq -r ".${ENVIRONMENT}.project_dir // .project_dir // empty" "$SITE_CONFIG")
SOURCE_FOLDER=$(jq -r 'if .source_folder and .source_folder != "" then .source_folder else "public" end' "$SITE_CONFIG")
FOLDER_WP=$(jq -r '
  (."'"${ENVIRONMENT}"'".folder_wp // .folder_wp // empty) |
  if . == null or . == false or . == "" or . == "false" then "" else . end
' "$SITE_CONFIG" | sed -e 's/^[ \t\/]*//' -e 's/[ \t\/]*$//')
BASIC_AUTH_USER=$(jq -r ".${ENVIRONMENT}.basic_auth.username // empty" "$SITE_CONFIG")
BASIC_AUTH_PASS=$(jq -r ".${ENVIRONMENT}.basic_auth.password // empty" "$SITE_CONFIG")
# Optional: "standard" (default) or "suexec" Mailform Pro permissions.
MFP_MODE=$(jq -r ".${ENVIRONMENT}.mailformpro_permissions // .mailformpro_permissions // \"standard\"" "$SITE_CONFIG")
# DEPLOY_DRY_RUN=true lists what would change on the server without writing anything.
DRY_RUN=false
[ "${DEPLOY_DRY_RUN:-false}" = "true" ] && DRY_RUN=true
MFP_TOOL="$SCRIPT_DIR/mailformpro.cjs"
HTACCESS_TOOL="$SCRIPT_DIR/htaccess-merge.cjs"

if [ -z "$PROJECT_DIR" ]; then
    echo "❌ ERROR: project_dir is not configured"
    exit 1
fi

if [[ ! "$PROJECT_DIR" =~ ^[a-zA-Z0-9_-]+(/[a-zA-Z0-9_-]+)*$ ]]; then
    echo "❌ ERROR: invalid project_dir name"
    exit 1
fi

if [ -n "$FOLDER_WP" ] && [[ "$FOLDER_WP" =~ [^a-zA-Z0-9_-] ]]; then
    echo "❌ ERROR: invalid folder_wp name"
    exit 1
fi

if [ -n "$FOLDER_WP" ]; then
    SOURCE_WP_DIR="$SOURCE_FOLDER/$FOLDER_WP"
else
    SOURCE_WP_DIR="$SOURCE_FOLDER"
fi

# "site_mode": "html_wp" → src/<folder_wp>_theme/ is the theme, the rest of src/ goes next to WordPress.
# "wp" (default) → src/ is the theme and nothing below changes. Wrong settings stop here.
LAYOUT_TOOL="$SCRIPT_DIR/../../scripts/site-layout.js"
SITE_MODE=$(DEPLOY_ENV="$ENVIRONMENT" node "$LAYOUT_TOOL" mode)

THEME_NAME=$(jq -r 'if .theme_name and .theme_name != "" then .theme_name else "original-theme" end' "$SITE_CONFIG")
echo "🎨 Local theme: $THEME_NAME (deployed to: $PROJECT_DIR)"

# The theme must have been built for this project.
if [ -d "$SOURCE_WP_DIR/wp-content/themes/$THEME_NAME" ]; then
    echo "✅ Theme build found: $THEME_NAME"
else
    echo "❌ ERROR: theme [$THEME_NAME] not found in $SOURCE_WP_DIR/wp-content/themes/"
    echo "   Available themes:"
    ls -la "$SOURCE_WP_DIR/wp-content/themes/" 2>/dev/null || echo "   (folder does not exist)"
    exit 1
fi

# ── Credentials (Node.js parses a multiline private_key safely) ──
if [ -z "$SERVER_SECRET_JSON" ]; then
    echo "❌ ERROR: SERVER_SECRET_JSON is not set (GitHub secret)."
    exit 1
fi

node -e '
const fs = require("fs");
const raw = process.env.SERVER_SECRET_JSON;
let config;
try {
    config = JSON.parse(raw);
} catch (e1) {
    // GitHub secrets keep real line breaks inside private_key: escape them so the JSON parses.
    try {
        const fixed = raw.replace(
            /("private_key"\s*:\s*")([\s\S]*?)("\s*[,}])/,
            (_, pre, val, post) => pre + val.replace(/\r?\n/g, "\\n") + post
        );
        config = JSON.parse(fixed);
    } catch (e2) {
        console.error("❌ Invalid JSON in the server secret:", e2.message);
        process.exit(1);
    }
}

// Write the settings to a temporary file that Bash sources.
const q = (v) => String(v || "").replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
const lines = [
    "SSH_HOST=\"" + q(config.host) + "\"",
    "SSH_USER=\"" + q(config.user) + "\"",
    "SSH_PORT=\"" + q(config.ssh_port || 22) + "\"",
    "TARGET_DIR_BASE=\"" + q(config.ftp_dir) + "\"",
    "FTP_GIT=\"" + q(config.ftp_git) + "\"",
    "ROOT_PATH=\"" + q(config.root_path) + "\"",
];
fs.writeFileSync("/tmp/_ssh_config.sh", lines.join("\n") + "\n");

// Write the private key to its own file (OpenSSH format).
const key = (config.private_key || "").trimEnd() + "\n";
fs.writeFileSync("/tmp/deploy_rsa", key, { mode: 0o600 });

// Optional host key pinning: "known_hosts" in the server secret, or the SSH_KNOWN_HOSTS secret.
const knownHosts = String(config.known_hosts || process.env.SSH_KNOWN_HOSTS || "").trim();
if (knownHosts) fs.writeFileSync("/tmp/_known_hosts", knownHosts + "\n", { mode: 0o600 });
' || { echo "❌ ERROR: cannot parse SERVER_SECRET_JSON"; exit 1; }

source /tmp/_ssh_config.sh
rm -f /tmp/_ssh_config.sh
TARGET_DIR="$TARGET_DIR_BASE/$PROJECT_DIR"
if [ -n "$FOLDER_WP" ]; then
    TARGET_WP_DIR="$TARGET_DIR/$FOLDER_WP"
else
    TARGET_WP_DIR="$TARGET_DIR"
fi

if [ -z "$SSH_HOST" ] || [ -z "$SSH_USER" ] || [ ! -s /tmp/deploy_rsa ]; then
    echo "❌ ERROR: SSH host/user/private_key missing from the server secret."
    exit 1
fi

# SSH key
export SSH_KEY_FILE="/tmp/deploy_rsa"
chmod 600 "$SSH_KEY_FILE"

if [ -s /tmp/_known_hosts ]; then
    HOST_KEY_OPTS="-o StrictHostKeyChecking=yes -o UserKnownHostsFile=/tmp/_known_hosts"
    echo "🔑 Host key: verified against the configured known_hosts."
else
    HOST_KEY_OPTS="-o StrictHostKeyChecking=no"
    echo "⚠️ WARNING: no known_hosts configured, so the server host key is not verified."
    echo "   Add \"known_hosts\" to the server secret (or an SSH_KNOWN_HOSTS secret) to enable verification."
fi

SSH_CMD="ssh $HOST_KEY_OPTS -p $SSH_PORT -i $SSH_KEY_FILE $SSH_USER@$SSH_HOST"
SCP_CMD="scp $HOST_KEY_OPTS -P $SSH_PORT -i $SSH_KEY_FILE"
RSYNC_SSH="ssh $HOST_KEY_OPTS -p $SSH_PORT -i $SSH_KEY_FILE"
RSYNC_DRY=()
[ "$DRY_RUN" = true ] && RSYNC_DRY=(--dry-run --itemize-changes)
# Mailform Pro runtime data on the server is never deleted or overwritten by a deploy
# (excluded paths are also protected from --delete).
RSYNC_DATA_EXCLUDES=(--exclude='mailformpro/data/' --exclude='iplogs/*.dat.cgi')
# Runtime folders some plugins write into (captcha images, caches, logs) are kept on the server.
# Anchored ("/cache/") so only the plugin's own top-level folder matches, never code such as
# vendor/psr/cache. Plain excludes (not "P" protect rules): an excluded folder is neither uploaded
# nor deleted by --delete, and older server rsync (3.1.x) rejects a file list containing names its
# protect rules match ("rejecting excluded file-list name", protocol incompatibility, code 2).
RSYNC_PLUGIN_PROTECT=(--exclude='/tmp/' --exclude='/cache/' --exclude='/logs/' --exclude='/uploads/' --exclude='/backups/')

# CGI scripts with CRLF line endings fail on the server (500). Normalise the build output.
CONVERTED=$(node "$MFP_TOOL" normalize "$SOURCE_FOLDER" | wc -l)
if [ "$CONVERTED" -gt 0 ]; then echo "🔧 Converted $CONVERTED CGI/Perl file(s) to LF line endings."; fi

# Remote meta folder
if [ -n "$FTP_GIT" ]; then
    REMOTE_META_DIR="$FTP_GIT/.deploy/$PROJECT_DIR"
else
    REMOTE_META_DIR="$TARGET_DIR/.deploy"
fi

echo ""
echo "📋 SSH pipeline:"
echo "   • Server: $SSH_HOST:$SSH_PORT"
echo "   • Target (root): $TARGET_DIR"
if [ -n "$FOLDER_WP" ]; then
    echo "   • WordPress folder: $TARGET_WP_DIR ($PROJECT_DIR/$FOLDER_WP)"
fi
echo "   • Meta folder: $REMOTE_META_DIR"
[ "$DRY_RUN" = true ] && echo "   • DRY RUN: nothing is written to the server"

IS_FIRST_DEPLOY=false

# 🛡️ Ownership lock: never deploy over a folder that belongs to another repository.
echo "🔗 Checking the server..."
TARGET_CHECK=0
$SSH_CMD "[ -d \"$TARGET_DIR\" ]" || TARGET_CHECK=$?
if [ "$TARGET_CHECK" -gt 1 ]; then
    # 255 = the connection failed. Never treat that as "the folder does not exist".
    echo "❌ ABORTED: could not check [$TARGET_DIR] on the server (ssh exit code $TARGET_CHECK). Nothing was changed."
    exit 1
fi
if [ "$TARGET_CHECK" -eq 0 ]; then
    LOCK_CONTENT=$($SSH_CMD "cat \"$REMOTE_META_DIR/.repo_lock\" 2>/dev/null || cat \"$TARGET_DIR/.deploy/.repo_lock\" 2>/dev/null || true")

    if [ -z "$LOCK_CONTENT" ]; then
        echo "❌ ABORTED: [$TARGET_DIR] already exists on the server but has no .repo_lock."
        echo "   👉 It may belong to another project. Check the server before deploying."
        exit 1
    fi

    EXPECTED_LOCK="$GITHUB_REPO:$ENVIRONMENT"
    if [ "$LOCK_CONTENT" != "$EXPECTED_LOCK" ] && [ "$LOCK_CONTENT" != "$GITHUB_REPO" ]; then
        echo "❌ ABORTED: [$PROJECT_DIR] belongs to [$LOCK_CONTENT], this deploy is [$EXPECTED_LOCK]. Nothing was overwritten."
        exit 1
    fi
    echo "✅ .repo_lock matches."
else
    echo "ℹ️ Target folder does not exist yet: first deploy."
    IS_FIRST_DEPLOY=true
fi

# html_wp: index.php at the site root will load $FOLDER_WP/, so WordPress must already be there.
# Stops before anything is written when the folder was renamed or the first upload was interrupted.
if [ "$SITE_MODE" = html_wp ] && [ "$IS_FIRST_DEPLOY" = false ] && ! $SSH_CMD "[ -f \"$TARGET_WP_DIR/wp-load.php\" ]"; then
    echo "❌ ABORTED: WordPress was not found in [$TARGET_WP_DIR]. Nothing was changed."
    echo "   👉 If \"folder_wp\" was changed, use the name of the WordPress folder on the server."
    echo "   👉 If the first upload was interrupted, remove [$TARGET_DIR] on the server and deploy again."
    exit 1
fi

if [ "$DRY_RUN" = true ] && [ "$IS_FIRST_DEPLOY" = true ]; then
    echo "ℹ️ DRY RUN: the first deploy would upload the whole $SOURCE_FOLDER folder. Nothing was written."
    rm -f "$SSH_KEY_FILE" /tmp/_known_hosts
    exit 0
fi

# ==========================================
# MODE 1: FIRST DEPLOY (zip + scp + unzip on the server)
# ==========================================
if [ "$IS_FIRST_DEPLOY" = true ]; then
    echo ""
    echo "━━━ FIRST DEPLOY: zip, upload and extract on the server ━━━"

    # Drop cached themes (keep only THEME_NAME and the default twenty* themes).
    THEMES_DIR="$SOURCE_WP_DIR/wp-content/themes"
    if [ -d "$THEMES_DIR" ]; then
        for dir in "$THEMES_DIR"/*/; do
            [ ! -d "$dir" ] && continue
            dname=$(basename "$dir")
            case "$dname" in twenty*|"$THEME_NAME") continue ;; esac
            echo "🧹 Removing cached theme: $dname"
            rm -rf "$dir"
        done
    fi

    echo "📦 1. Zipping the public folder..."
    ( cd "$SOURCE_FOLDER" && zip -r /tmp/_deploy.zip . -x ".*" > /dev/null )

    echo "🔒 2. Creating the target folder and the repository lock..."
    $SSH_CMD "mkdir -p \"$TARGET_DIR\" \"$REMOTE_META_DIR\""
    echo "$GITHUB_REPO:$ENVIRONMENT" > /tmp/.repo_lock
    $SCP_CMD /tmp/.repo_lock "$SSH_USER@$SSH_HOST:$REMOTE_META_DIR/.repo_lock"

    echo "⬆️ 3. Uploading the zip..."
    $SCP_CMD /tmp/_deploy.zip "$SSH_USER@$SSH_HOST:$TARGET_DIR/_deploy.zip"

    echo "🔨 4. Extracting on the server..."
    $SSH_CMD "cd \"$TARGET_DIR\" && unzip -o _deploy.zip > /dev/null && rm _deploy.zip"
    echo "✅ First upload complete."

# ==========================================
# MODE 2: INCREMENTAL DEPLOY (rsync)
# ==========================================
else
    echo ""
    echo "━━━ INCREMENTAL DEPLOY: rsync changed files ━━━"

    LOCAL_THEME="$SOURCE_WP_DIR/wp-content/themes/$THEME_NAME/"
    REMOTE_THEME="$TARGET_WP_DIR/wp-content/themes/$THEME_NAME/"

    if [ ! -d "$LOCAL_THEME" ]; then
         echo "❌ ERROR: local theme folder ($LOCAL_THEME) does not exist. The build may have failed."
         exit 1
    fi

    echo "⬆️ Rsync --delete: [$THEME_NAME] → server (Mailform Pro data is preserved)..."
    [ "$DRY_RUN" = true ] || $SSH_CMD "mkdir -p \"$REMOTE_THEME\""
    # --delete applies inside the theme only. WordPress core is never touched.
    rsync -avz --delete "${RSYNC_DRY[@]}" "${RSYNC_DATA_EXCLUDES[@]}" -e "$RSYNC_SSH" "$LOCAL_THEME" "$SSH_USER@$SSH_HOST:$REMOTE_THEME"
    # Seed Mailform Pro data files that do not exist on the server yet (form added later).
    rsync -avz --ignore-existing "${RSYNC_DRY[@]}" --include='*/' --include='mailformpro/data/***' --include='iplogs/*.dat.cgi' --exclude='*' \
        -e "$RSYNC_SSH" "$LOCAL_THEME" "$SSH_USER@$SSH_HOST:$REMOTE_THEME"
    echo "✅ Theme rsync complete."

    # ── Plugins: each plugin managed by this repository is mirrored with --delete inside its own
    #    folder. Plugins that exist only on the server are never touched.
    LOCAL_PLUGINS="$SOURCE_WP_DIR/wp-content/plugins/"
    REMOTE_PLUGINS="$TARGET_WP_DIR/wp-content/plugins/"

    # Only the plugins in plugins/ and dev_plugins/. The build folder also holds the ones shipped with
    # WordPress (Akismet), which must not replace a newer version on the server.
    node "$SCRIPT_DIR/../../scripts/site-plugins.js" > /tmp/_plugins
    mapfile -t MANAGED_PLUGINS < /tmp/_plugins
    rm -f /tmp/_plugins
    if [ "${#MANAGED_PLUGINS[@]}" -gt 0 ]; then
        [ "$DRY_RUN" = true ] || $SSH_CMD "mkdir -p \"$REMOTE_PLUGINS\""
        echo "⬆️ Rsync ${#MANAGED_PLUGINS[@]} plugin(s) → server (plugins that exist only on the server are kept)..."
        for name in "${MANAGED_PLUGINS[@]}"; do
            plugin="$LOCAL_PLUGINS$name"
            if [ ! -e "$plugin" ]; then
                echo "   ⚠️ $name was not built: skipped"
            elif [ -d "$plugin" ]; then
                rsync -avz --delete "${RSYNC_DRY[@]}" "${RSYNC_PLUGIN_PROTECT[@]}" -e "$RSYNC_SSH" "$plugin/" "$SSH_USER@$SSH_HOST:$REMOTE_PLUGINS$name/"
            else
                rsync -avz "${RSYNC_DRY[@]}" -e "$RSYNC_SSH" "$plugin" "$SSH_USER@$SSH_HOST:$REMOTE_PLUGINS$name"
            fi
        done
        echo "✅ Plugin rsync complete."
    fi

    # ── html_wp: built files outside WordPress. New and changed files only (compared by content).
    #    Nothing is deleted on the server, and permissions of existing files are kept.
    if [ "$SITE_MODE" = html_wp ]; then
        echo "⬆️ Rsync site files outside WordPress → $TARGET_DIR (never deleted on the server)..."
        DEPLOY_ENV="$ENVIRONMENT" node "$LAYOUT_TOOL" list0 > /tmp/_site_files
        if [ -s /tmp/_site_files ]; then
            rsync -vzc "${RSYNC_DRY[@]}" --from0 --files-from=/tmp/_site_files -e "$RSYNC_SSH" "$SOURCE_FOLDER/" "$SSH_USER@$SSH_HOST:$TARGET_DIR/"
        fi
        rm -f /tmp/_site_files
        echo "✅ Site files rsync complete."
    fi
fi

if [ "$DRY_RUN" = true ]; then
    echo ""
    echo "ℹ️ DRY RUN finished: the lists above show what would change. Nothing was written."
    rm -f "$SSH_KEY_FILE" /tmp/_known_hosts
    exit 0
fi

# ==========================================
# ROOT BRIDGE FILES (index.php and .htaccess with optional Basic Auth)
# ==========================================
echo ""
echo "📝 Syncing root bridge files (index.php and .htaccess)..."

# 1. Root index.php (WordPress bridge)
if [ -f "$SOURCE_FOLDER/index.php" ]; then
    $SCP_CMD "$SOURCE_FOLDER/index.php" "$SSH_USER@$SSH_HOST:$TARGET_DIR/index.php"
    $SSH_CMD "chmod 644 \"$TARGET_DIR/index.php\""
    echo "✅ Root index.php synced to $TARGET_DIR/index.php"
fi

# 2. Root .htaccess: only the J-Line (Basic Auth) and WordPress sections are replaced.
#    Rules added on the server (SiteGuard, redirects, cache) are kept.
printf '%s\n' "# BEGIN WordPress" "<IfModule mod_rewrite.c>" "RewriteEngine On" \
    "RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]" "RewriteRule ^index\\.php$ - [L]" \
    "RewriteCond %{REQUEST_FILENAME} !-f" "RewriteCond %{REQUEST_FILENAME} !-d" "RewriteRule . index.php [L]" \
    "</IfModule>" "# END WordPress" > /tmp/_wp_rules
: > /tmp/_auth_block

if [ -n "$BASIC_AUTH_USER" ] && [ -n "$BASIC_AUTH_PASS" ]; then
    echo "🔐 Configuring Basic Auth ($BASIC_AUTH_USER)..."
    # Credentials are passed through the environment, never inside the script text.
    BA_USER="$BASIC_AUTH_USER" BA_PASS="$BASIC_AUTH_PASS" node -e "const fs=require('fs'); const crypt=require('apache-crypt'); fs.writeFileSync('/tmp/.htpasswd', process.env.BA_USER + ':' + crypt(process.env.BA_PASS) + '\n');"
    $SCP_CMD /tmp/.htpasswd "$SSH_USER@$SSH_HOST:$TARGET_DIR/.htpasswd"
    $SSH_CMD "chmod 644 \"$TARGET_DIR/.htpasswd\""
    rm -f /tmp/.htpasswd

    # Resolve the absolute TARGET_DIR path on the server.
    REMOTE_ABS_TARGET=$($SSH_CMD "cd \"$TARGET_DIR\" 2>/dev/null && pwd")
    if [ -n "$REMOTE_ABS_TARGET" ]; then
        AUTH_FILE_PATH="$REMOTE_ABS_TARGET/.htpasswd"
    elif [ -n "$ROOT_PATH" ]; then
        BASE_CLEAN="${TARGET_DIR_BASE#/}"
        DOCROOT_SUB=$(echo "$BASE_CLEAN" | sed -E 's/^(public_html|httpdocs|htdocs|public|www|html|web)\/?//I')
        if [ -n "$DOCROOT_SUB" ] && [[ "$ROOT_PATH" != *"$DOCROOT_SUB"* ]]; then
            AUTH_FILE_PATH="$ROOT_PATH/$DOCROOT_SUB/$PROJECT_DIR/.htpasswd"
        else
            AUTH_FILE_PATH="$ROOT_PATH/$PROJECT_DIR/.htpasswd"
        fi
    else
        AUTH_FILE_PATH="$TARGET_DIR/.htpasswd"
    fi

    printf '%s\n' "AuthType Basic" "AuthName \"Restricted Area\"" "AuthUserFile $AUTH_FILE_PATH" "Require valid-user" > /tmp/_auth_block
fi

$SSH_CMD "cat \"$TARGET_DIR/.htaccess\" 2>/dev/null || true" > /tmp/_server_htaccess_old
node "$HTACCESS_TOOL" /tmp/_server_htaccess_old /tmp/_auth_block /tmp/_wp_rules > /tmp/_server_htaccess
if cmp -s /tmp/_server_htaccess_old /tmp/_server_htaccess; then
    echo "✅ Root .htaccess already up to date."
else
    $SCP_CMD /tmp/_server_htaccess "$SSH_USER@$SSH_HOST:$TARGET_DIR/.htaccess"
    $SSH_CMD "chmod 644 \"$TARGET_DIR/.htaccess\""
    echo "✅ Root .htaccess updated (server rules outside the managed sections were kept)."
fi
rm -f /tmp/_server_htaccess /tmp/_server_htaccess_old /tmp/_auth_block /tmp/_wp_rules


# ==========================================
# HTML_WP: the structure on the server
# ==========================================
if [ "$SITE_MODE" = html_wp ]; then
    echo ""
    echo "🔎 Checking the structure on the server..."
    for file in "index.php" ".htaccess" "$FOLDER_WP/wp-load.php" "$FOLDER_WP/wp-content/themes/$THEME_NAME/style.css"; do
        if $SSH_CMD "[ -f \"$TARGET_DIR/$file\" ]"; then
            echo "   ✅ $PROJECT_DIR/$file"
        else
            echo "   ❌ $PROJECT_DIR/$file is missing"
            DEPLOY_FAILED=1
        fi
    done
fi

# ==========================================
# MAILFORM PRO (CGI): permissions and interpreter check
# ==========================================
echo ""
echo "--- Mailform Pro permissions (mode: $MFP_MODE) ---"
LOCAL_THEME_DIR="$SOURCE_WP_DIR/wp-content/themes/$THEME_NAME"
REMOTE_THEME_DIR="$TARGET_WP_DIR/wp-content/themes/$THEME_NAME"
node "$MFP_TOOL" plan "$LOCAL_THEME_DIR" "$MFP_MODE" > /tmp/_mfp_plan
if [ -s /tmp/_mfp_plan ]; then
    # Apply the plan on the server, then read the modes back and compare.
    awk -v base="$REMOTE_THEME_DIR" '{ printf "chmod %s \"%s/%s\"\n", $1, base, substr($0, index($0, " ") + 1) }' /tmp/_mfp_plan > /tmp/_mfp_chmod.sh
    awk -v base="$REMOTE_THEME_DIR" '{ printf "stat -c \"%%a %%n\" \"%s/%s\"\n", base, substr($0, index($0, " ") + 1) }' /tmp/_mfp_plan > /tmp/_mfp_stat.sh
    $SSH_CMD "sh -s" < /tmp/_mfp_chmod.sh || true
    $SSH_CMD "sh -s" < /tmp/_mfp_stat.sh > /tmp/_mfp_actual 2>/dev/null || true
    declare -A ACTUAL_MODE=()
    while read -r actual_mode actual_path; do
        ACTUAL_MODE["$actual_path"]="$actual_mode"
    done < /tmp/_mfp_actual
    MISMATCH=0
    while read -r mode rel; do
        actual="${ACTUAL_MODE["$REMOTE_THEME_DIR/$rel"]}"
        if [ "$actual" != "$mode" ]; then
            echo "   ❌ $rel: expected $mode, found ${actual:-missing}"
            MISMATCH=$((MISMATCH + 1))
        fi
    done < /tmp/_mfp_plan
    TOTAL=$(wc -l < /tmp/_mfp_plan)
    if [ "$MISMATCH" -gt 0 ]; then
        echo "❌ Mailform Pro permissions: $MISMATCH of $TOTAL path(s) differ. Fix them on the server, or set mailformpro_permissions in deploy-config.json."
        DEPLOY_FAILED=1
    else
        echo "✅ Mailform Pro permissions verified ($TOTAL paths)."
    fi
    # The CGI interpreter named on the first line must exist on the server.
    node "$MFP_TOOL" interpreters "$LOCAL_THEME_DIR" | while read -r interpreter rel; do
        if $SSH_CMD "[ -x \"$interpreter\" ]" < /dev/null; then
            echo "✅ $rel: interpreter $interpreter found."
        else
            echo "⚠️ WARNING: $rel starts with #!$interpreter, which does not exist on the server (the form will answer 500)."
        fi
    done
    rm -f /tmp/_mfp_chmod.sh /tmp/_mfp_stat.sh /tmp/_mfp_actual
else
    echo "ℹ️ Mailform Pro is not used in this theme."
fi
rm -f /tmp/_mfp_plan
echo ""

# Record the deployed commit for the next deploy.
COMMIT_SHA=$(git rev-parse HEAD)
echo "$COMMIT_SHA" > /tmp/.last_deploy_sha
$SSH_CMD "mkdir -p \"$REMOTE_META_DIR\""
$SCP_CMD /tmp/.last_deploy_sha "$SSH_USER@$SSH_HOST:$REMOTE_META_DIR/.last_deploy_sha"
echo "📌 Deployed commit: ${COMMIT_SHA:0:7}"

rm -f "$SSH_KEY_FILE" /tmp/_known_hosts
echo "🔌 SSH session closed."
if [ "${DEPLOY_FAILED:-0}" = 1 ]; then exit 1; fi
