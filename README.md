# 凪NAGI蛙蛙的大池塘 — Haven Production Server Code Backup

Secret-free backup of the live production server code, custom Nagi Pond UI, Discord OIDC auth bridge, PWA assets, and reverse-proxy configuration running on `arm` (`source.zanes2006.top` / `chat.zanes2006.top`).

- **Snapshot Date**: 2026-12-31
- **Haven Base Image**: `ghcr.io/ancsemi/haven@sha256:2eee43f460e3ebdb9de310e49c102b87505ed7cc57f25e86d3d9ffdc74fef47e` (v4.31.1)
- **Active frontend release** `0c2380102c7fabaf9a00`
- **Live Domains**: `https://source.zanes2006.top`, `https://chat.zanes2006.top`

## Directory Layout

| Path | Server Location | Purpose |
| --- | --- | --- |
| `haven/` | `/opt/haven/` | `compose.yaml`, custom Discord/Ferry/login patches, `nagi-ui/` theme/JS/assets, `ferry-sticker-png/`, and active release overlay source files (`production-repair-*`, `sso-password-settings-*`, `sync-perf-*`, `launch-deps-ws-8.23.1/package*.json`). |
| `haven/releases/pond-mobile-v1/` | `/opt/haven/releases/pond-mobile-v1/` | WebP preview module, storage invalidation, media loader, mobile keyboard handling and preview tests. |
| `pwa/` | `/var/www/haven-assets/pwa/` | `manifest.webmanifest` and multi-size `favicon.ico` served directly by Caddy. |
| `haven-discord-auth/` | `/opt/haven-discord-auth/` | Discord OIDC authentication bridge (`compose.yaml`, `server.js`, `issuer.js`, `discord-avatar.js`). |
| `ops/` | `/etc/caddy/Caddyfile`, `/etc/systemd/system/haven-offsite-backup.*`, `/usr/local/sbin/haven-{offsite-backup,drive-upload,azure-upload}` | Caddy reverse proxy config (with HSTS & PWA routes) and daily encrypted dual-cloud (Google Drive + Azure Blob) offsite backup scripts and systemd units. |

## Intentionally Omitted (Server-Only Secrets & Runtime Data)

These files are **never** stored in Git and must be recreated or restored from encrypted offsite backups during disaster recovery:

- `/etc/haven-drive/rclone.conf` & `/etc/haven-azure/rclone.conf` (offsite backup OAuth/SAS credentials)
- `/etc/haven-backup/recipient.pem` (public CMS encryption cert; matching private key `haven-backup-key.pem` is stored strictly offline)
- `/opt/haven-discord-auth/oidc.env` (OIDC client secret & Discord OAuth secrets)
- `/opt/haven-discord-auth/issuer-runtime/` (OIDC RSA signing key)
- `/opt/haven/registration-token`
- `/opt/haven/translate.env` (Cloudflare Worker URL & `HAVEN_TRANSLATE_SECRET` shared bearer token)
- `/etc/caddy/haven-discord-edge-matcher.caddy` (edge proxy shared-secret header matcher)
- Docker volume `haven_data` (`/data/haven.db`, user uploads, stickers) — backed up daily via `haven-offsite-backup.timer`
- Compiled frontend bundles (`/var/www/haven-assets/assets/` & `frontend-assets/assets/`) — regenerated deterministically by `build-frontend.py`
- Vendored `node_modules` overlays under `/opt/haven/releases/launch-deps-ws-8.23.1/` — installed from `package-lock.json`
- Platform-specific dependencies in `haven/releases/pond-mobile-v1/pond-preview/node_modules/`

## Restoring the preview module on arm

On a fresh restore, install the locked native dependencies on the target architecture before starting Haven. Run this in the restored tree or an isolated staging copy. Running `npm ci` in the live mounted directory would replace the running service's dependencies.

```bash
cd /opt/haven
image=$(docker compose config --images | head -n 1)
docker run --rm --user 0:0 --entrypoint sh \
  -v "$PWD/releases/pond-mobile-v1/pond-preview:/preview" -w /preview "$image" \
  -ec 'npm ci --ignore-scripts --include=optional --no-audit --no-fund && node -p "require(\"sharp\").versions.sharp"'
```

The expected encoder version is `0.35.6`. The process serves originals if the encoder is unavailable. The 32 MiB preview cache is in memory and needs no backup. The original media and Discord attachment records remain unchanged.

Run `node --test test/pondPreview.test.js` in an isolated copy of the merged app with the overlay test copied to `/app/test/`. Check a permitted static image with `?nagi_preview=960`, verify the unmodified original at the original URL and confirm an anonymous private preview request returns 404.

## Rolling back the lounge-404 forum update

The forum release adds image and video covers, two-column cards, local autosave and an author filter to the forum named `lounge-404`. It reuses the saved gallery preference and the forum draft store. The builder now also reads `app-forum.js`, `app-threads.js` and `app-drafts.js` in the same `public/js/modules/` tree as the two overrides below. Keep all five alongside the builder. The mounted theme CSS and media module are still included.

On arm, `bash /opt/haven/backups/pond-forum-v1MpV9sd/deploy.sh rollback` checks the current release and the previous assets, restores the six previous sources and both HTML pages from `before/`, and verifies health and version `e4273ed2feb6f1a39440`. It leaves Haven running. Keep the previous static assets available for open PWA sessions. Neither deployment nor rollback changes Ferry, database records or uploaded media.

## Rolling back the mobile viewer and typing update

This frontend release adds mobile viewer gestures and original-image saving, reduces composer layout work and handles IME composition. The build reads `public/js/modules/app-composer.js` and `public/js/modules/app-image-zoom.js` relative to `build-frontend.py` in the production repair release. Restore both files alongside the builder when rebuilding from the base image. The theme and `pond-mobile-v1` media module remain in their mounted locations.

On arm, `bash /opt/haven/backups/pond-view-SdTvyXrs/deploy.sh rollback` checks the current sources, pages and old assets, restores the six previous source files and HTML from `before/`, and verifies health and version `58be2f99df7ff10db2ff`. It keeps Haven running and leaves the database, uploads and Discord bridge untouched. Retain the immutable assets for open PWA sessions. Roll back in reverse release order.

## Rolling back the 2026-12-28 touch gestures

The second mobile release changes only `nagi-ui/nagi-pond.css` and `releases/pond-mobile-v1/public/js/modules/app-mobile.js`. The latter handles the touch gestures and builds a sheet from the message's existing controls. The former keeps the dialog and swipe indicator outside the feed layout. No Ferry, storage or database changes are involved.

The arm backup in `/opt/haven/backups/pond-touch-tlCEB0dx/before/` contains the exact previous files and pages. To revert only this release, run `bash /opt/haven/backups/pond-touch-tlCEB0dx/deploy.sh rollback` on arm. It checks the active sources and pages, restores release `c4f0a4d9b27dd30cf66f` without restarting Haven and checks the resulting health and asset version. Keep both immutable asset directories available for open PWA sessions.

## Rolling back the first 2026-12-28 mobile release

The host retains `/opt/haven/backups/pond-mobile-TZzKn3pr/before/` and both versions of the static assets. For this release only, `bash /opt/haven/backups/pond-mobile-TZzKn3pr/deploy.sh rollback` on arm restores the previous overlays, Compose configuration and HTML, recreates the Haven service and checks health and bundle `50247b4e68ce42843a0b`. This leaves the database and uploads in place. Check for intervening changes first.

## Live `server_settings` Highlights

- `automod_link_mode = 'off'`
- `automod_link_min_account_hours = '0'`
- `automod_preview_allowlist_only = 'false'`
- `update_banner_admin_only = 'true'`
- Server-side `/api/plugins` & `/plugins/*` exclude `*Layout.plugin.js`

## Rebuilding Frontend Assets on Server

```bash
TMP=$(mktemp -d)
docker cp haven-haven-1:/app/public "$TMP/public"
(cd "$TMP" && python3 /opt/haven/releases/production-repair-075d30f23b8d0afe6395/build-frontend.py /opt/haven/releases/production-repair-075d30f23b8d0afe6395/frontend-assets)
rm -rf "$TMP"
```

> Note: Single-file Docker bind mounts (`app.html`, `login-index.html`, `nagi-pond.css`, `nagi-pond.js`, `server.js`) must be overwritten in-place to preserve file inodes, or restart the container (`docker compose up -d --force-recreate`).

## Disaster Recovery & Upstream Base Image Archive

Daily encrypted archives (`haven-YYYYMMDDTHHMMSSZ.tar.gz.cms`) are uploaded to both **Google Drive** (auto-pruned to latest 7) and **Azure Blob** (`davidshi/nagi`, auto-pruned at 30 days via Lifecycle Management matching prefix `nagi/haven-`). Each archive contains `data/` (`haven.db` + `uploads/`), `hostfs/` (including `/opt/haven/compose.yaml`, `translate.env`, `registration-token`, `/opt/haven-discord-auth/`, `/etc/caddy/`, `/var/www/haven-assets/pwa/`, and active frontend assets), and `restore-manifest.json`.

To protect against upstream repository or GHCR deletion (`ghcr.io/ancsemi/haven`), a permanent copy of the exact pinned base image (`haven-v4.31.1-arm64-2eee43f460e3.tar.zst`) and unmodified base `/app` source (`haven-v4.31.1-base-app-src.tar.zst`) is stored in Azure Blob under `nagi/images/` (not matched by the `nagi/haven-` lifecycle deletion rule).

```bash
# 1. Decrypt latest archive using the offline private key
openssl cms -decrypt -binary -inform DER \
  -in haven-YYYYMMDDTHHMMSSZ.tar.gz.cms \
  -inkey haven-backup-key.pem -recip haven-backup-cert.pem \
  -out backup.tar.gz
mkdir -p /tmp/restore && tar -xzf backup.tar.gz -C /tmp/restore

# 2. (If ghcr.io/ancsemi/haven is unavailable) Load archived arm64 base image
zstd -dc haven-v4.31.1-arm64-2eee43f460e3.tar.zst | docker load

# 3. Restore host files, Caddy asset mirror, and Docker volume
cp -a /tmp/restore/hostfs/. /
mkdir -p /var/www/haven-assets/assets
cp -a /opt/haven/releases/production-repair-075d30f23b8d0afe6395/frontend-assets/assets/. /var/www/haven-assets/assets/
docker volume create haven_haven_data
docker run --rm -v haven_haven_data:/data -v /tmp/restore/data:/backup:ro alpine sh -c 'cp -a /backup/. /data/'

# 4. Start services & reload Caddy
(cd /opt/haven-discord-auth && docker compose up -d)
(cd /opt/haven && docker compose up -d)
systemctl reload caddy
```
