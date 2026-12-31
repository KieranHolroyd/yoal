# Yoal — Operations

Version: v1. This is the runbook for the single-VPS install: install, upgrade, recovery from a
stuck or failed update, restore, backups, monitoring, the monthly restore drill, and master-key
rotation.

Design context: [DESIGN.md](./DESIGN.md) §10–§12, [DECISIONS.md](./DECISIONS.md)
D107 (clustering and HA, [CLUSTERING.md](./CLUSTERING.md)), D25 (object store), D28
(product-grade releases) and D37 (unix socket behind Caddy).

---

## 1. Host layout

| Path | Owner / mode | Purpose |
|---|---|---|
| `/opt/yoal/current` | symlink | Active release. Atomic swap is the upgrade/rollback primitive. |
| `/opt/yoal/previous` | symlink | Last known-good release, kept until the next successful update (`yoal-update-self rollback` target). |
| `/var/lib/yoal/update/` | `yoal:yoal 0750` | Dashboard update requests (the control plane writes `request`). |
| `/var/lib/yoal-update/status.json` | `root:yoal 0640` | Updater progress/outcome, read by the dashboard. |
| `/var/lib/yoal-update/update.log` | `root:yoal 0640` | JSON Lines update log (phases, commands, build output), tailed by the dashboard. |
| `/var/lib/yoal/platform-config/` | `yoal:yoal 0750` | Dashboard settings requests (System → System backups / Notification channels, §4.3). |
| `/var/lib/yoal-config/status.json` | `root:yoal 0640` | `yoal-platform-config` progress/outcome, read by the dashboard. |
| `/etc/yoal/yoal.env.previous` | `root:yoal 0640` | The env file before the last dashboard change (automatic revert). |
| `/opt/yoal/update-state.json` | `root:root 0600` | Self-updater state: last switch + its DB snapshot, in-flight switch, commits that failed. |
| `/opt/yoal/releases/<version>/control-plane` | `root:root 0755` | SvelteKit build, bundled Bun runtime, units, scripts, migrations. |
| `/opt/yoal/releases/<version>/agent` | `root:root 0755` | `yoal-agent` compiled binary. |
| `/opt/yoal/helper/yoal-helper` | `root:root 0755` | Privileged runtime helper installed from the active release (one binary, swapped by the updater). |
| `/etc/yoal/helper.env` | `root:yoal 0640` | Helper environment (socket groups, release roots, AppArmor mode). |
| `/opt/yoal/releases/<version>/caddy/caddy` | `root:root 0755` | Caddy 2.11.8 + `caddy-dns/cloudflare`, shipped in signed releases (source builds have none). The updater copies it over the binary the running Caddy unit executes (§4.1, *Caddy is part of the release*). |
| `/usr/bin/caddy` (+ `.yoal-previous`) | `root:root 0755` | The binary the apt `caddy.service` runs. Installed by the official Caddy package; replaced by the release's Caddy on each signed update, with the previous copy kept beside it. |
| `/etc/systemd/system/caddy.service.d/yoal-admin-socket.conf` | `root:root 0644` | Installer drop-in for the packaged unit: `SupplementaryGroups=yoal` (read release artifacts) and `chmod 0660` on the admin socket after start. |
| `/etc/systemd/system/caddy.service.d/yoal-restart.conf` | `root:root 0644` | Drop-in for the packaged unit, written by the installer, release convergence and `yoal-helper` on start: restart on failure every 2 s, with no start limit. |
| `/etc/yoal/yoal.env` | `root:yoal 0640` | Runtime environment and secrets (see §2). |
| `/etc/yoal/master.key.cred` | `root:root 0400` | Master key sealed with `systemd-creds` (TPM2 + host key, or the host key alone), delivered via `LoadCredentialEncrypted=`. Opens only on this machine; the recovery kit (§6.2) is the copy that survives losing it. |
| `/etc/yoal/master.key` | `root:root 0400` | Plaintext master key, delivered via `LoadCredential=`, never sourced by shell. Only on hosts without `systemd-creds` (systemd < 250), or briefly as `master.key.pre-seal` while an upgrade seals an existing key. |
| `/etc/systemd/system/yoal-control-plane{,-standby}.service.d/yoal-master-key.conf` | `root:root 0644` | Present when the key is sealed: clears the unit's `LoadCredential=` and sets `LoadCredentialEncrypted=master-key:/etc/yoal/master.key.cred`. A drop-in so an older stage-0 updater that rewrites the unit body cannot undo it. |
| `/etc/yoal/setup-token` | `root:yoal 0640` | Single-use setup URL token. |
| `/etc/yoal/litestream.yml` | `root:yoal 0640` | R2 replication config. |
| `/etc/caddy/Caddyfile` | `root:caddy 0640` | Caddy bootstrap/wizard-managed config. |
| `/etc/caddy/cloudflare.token` | `root:caddy 0640` | DNS-01 token, read with `{file./etc/caddy/cloudflare.token}`. |
| `/etc/yoal/cloudflare.token` | `root:yoal 0640` | DNS-01 token saved from **System → Web address & HTTPS** (read by the edge agent). |
| `/var/lib/yoal` | `yoal:yoal 0751` | Data root; other-traverse lets Caddy reach its own subdirectory without listing Yoal data. |
| `/var/lib/yoal/data/yoal.db` | `yoal:yoal 0640` | SQLite (platform state). |
| `/var/lib/yoal/clickhouse` | `yoal-clickhouse:yoal-clickhouse 0750` | Hot telemetry (ClickHouse data). Not backed up; see §3.6. |
| `/opt/yoal/clickhouse/<version>/clickhouse` | `root:root 0755` | ClickHouse server binary (pinned, sha512-verified); the previous version is kept until the new one serves. |
| `/etc/yoal/clickhouse/{config,users}.xml` | `root:yoal-clickhouse 0640` | Generated ClickHouse config; rewritten on every install/update (§3.6). |
| `/var/lib/yoal/backups` | `yoal:yoal 0750` | Pre-upgrade / pre-restore snapshots. |
| `/var/lib/yoal/drill` | `yoal:yoal 0750` | Restore-drill scratch dirs + `status.json`. |
| `/var/lib/caddy` | `caddy:caddy` (package default) | Home of the packaged `caddy.service`: certificates and autosaved config under `.local/share/caddy` and `.config/caddy`. Yoal does not change its mode; the control plane never reads it. |
| `/var/lib/yoal/agent` | `yoal:yoal 0750` | Edge agent state (`node.json`) and its release cache (`releases/<sha256>/`), served by Caddy through its `yoal` supplementary group. |
| `/run/yoal` | `root:caddy 2770` (setgid) | Unix sockets only. |
| `/run/yoal/control.sock` | `0660` | Control plane (Caddy reverse-proxies to it). |
| `/run/yoal/agent.sock` | `0660` | Agent (`forward_auth` target for protected sites). |
| `/var/lib/caddy/admin.sock` | `0660` | Caddy admin API; no TCP `:2019`. |

Why the runtime directory is setgid: files created in a setgid directory inherit the
directory's group. That lets the `yoal` processes create sockets owned by
`caddy`, so Caddy can connect without joining the `yoal` group (and without being
able to read the database or `/etc/yoal`). The agent gets the same group through
`SupplementaryGroups=caddy` in its unit.

The repository copies of the units live in [`scripts/systemd/`](../scripts/systemd). The
installer extracts the versions from the release bundle, so units and binaries are
versioned together.

---

## 2. Environment reference

`/etc/yoal/yoal.env` is read by systemd (`EnvironmentFile=`), not by a shell. Values are
`KEY=value`, comments start with `#`. Quote values containing spaces. Keep it `0640
root:yoal`.

### 2.1 Core

| Variable | Default | Secret | Meaning |
|---|---|---|---|
| `NODE_ENV` | `production` | no | Must be `production` on a real install. |
| `YOAL_PLATFORM_ORIGIN` | `http://<server-ip>` without a domain | no | Canonical platform origin, e.g. `https://control.example.com` or `http://203.0.113.7`. Used for auth, MCP audience, CSRF, cookies and passkeys. Change it in **System → Web address & HTTPS** (§3.7), never by hand alone: the edge agent's `agent.env` must change with it. |
| `YOAL_CONTENT_DOMAIN` | `<ip-with-dashes>.sslip.io` without a domain | no | Wildcard content zone, e.g. `examplecloud.com`; sites are `<slug>.<domain>`. Changed with the platform origin in **System → Web address & HTTPS**; stored preview/storage hosts follow on the next boot (D105). |
| `YOAL_DATA_DIR` | `/var/lib/yoal/data` | no | SQLite database and local object store. |
| `YOAL_SETUP_TOKEN_FILE` | `/etc/yoal/setup-token` (production) | no | File containing the one-time setup token for `/setup` (D102). Must be readable by `yoal`; when it is missing or unreadable the control plane generates `$YOAL_DATA_DIR/setup-token` instead and logs the link on every boot until an owner exists. |
| `YOAL_AGENT_SOCKET` | `/run/yoal/agent.sock` | no | Agent unix socket (`forward_auth` and local control-plane calls). |
| `YOAL_CADDY_ADMIN_SOCKET` | `/var/lib/caddy/admin.sock` | no | Caddy admin unix socket. |
| `YOAL_AGENT_VERSION` | empty | no | Optional desired agent version; normally set by the control plane. |
| `YOAL_RELEASE_CHANNEL` | `stable` | no | `stable` or `edge`. Edge is reported as a preflight warning (shorter support window). |
| `YOAL_UPDATE_METHOD` | `auto` | no | Initial choice on System → Updates: `auto`, `download` or `build`. Security-sensitive hosts can default it to `build`; the CLI still accepts `--source`. |
| `YOAL_EDGE_NODE_ID` | empty | no | Node identity for single-node mode. |
| `YOAL_CONTROL_URL` | — | no | Agent only (`/etc/yoal/agent.env`): control-plane origin, `http(s)://…`. |
| `YOAL_CONTROL_SOCKET` | `/run/yoal/control.sock` on the control-plane host | no | Agent only: send control-plane requests to this unix socket instead of through Caddy (D105). Set for the edge agent by the installer and by System → Web address & HTTPS; leave unset on worker nodes. |
| `YOAL_CONTROL_LOCAL_URL` | derived from `YOAL_CONTROL_URL` when `YOAL_CONTROL_SOCKET` is set | no | Agent on a control-plane host only: this host's own `/readyz`, read each heartbeat and reported as `control` for `yoal ha control status`. Leave unset on worker nodes so they never report another node's role. |
| `YOAL_NODE_ID` | — | no | Agent only: node id from `yoal-agent join`. |
| `YOAL_NODE_TOKEN` | — | **yes** | Agent only: bearer token from the single-use join token. |
| `YOAL_CADDY_LISTEN` | `:443,:80` | no | Agent only: listeners Caddy should bind. |
| `YOAL_CADDY_ACCESS_LOG` | installer: `/var/log/caddy/yoal-access.log` | no | Agent only: Caddy JSON access log (0640, read via the `caddy` group). The agent adds it to the Caddy config, tails it at 1 s while active (backing off up to 10 s when the file's size and mtime are unchanged, and retrying every 10 s while the file is absent; D500) and aggregates it into 1-minute buckets. |
| `YOAL_CERT_PROBE_ADDR` | loopback on the TLS listen port (when TLS is on) | no | Agent only: where the agent handshakes to read served certificate expiry (every 6 h) for the cert-expiry alert; `off` disables it. |
| `YOAL_LOG_DRAIN` | `1` | no | Agent only: drain workload stdout/stderr through the helper into the control plane for the dashboard's live Logs tab. `0` disables the drain. |
| `YOAL_LOG_DRAIN_INTERVAL_MS` | `2000` | no | Agent only: how often the log drain asks the helper for new journal lines (500–60000 ms). |
| `YOAL_MCP_ALLOW_DCR` | `1` | no | Keep legacy Dynamic Client Registration alongside CIMD. |
| `YOAL_OPEN_SIGNUP` | unset | no | `1` allows open sign-up (the first user becomes platform admin). Production is invite-only (D10): the owner is created by the setup wizard, and no sign-up method works before that (D102). |
| `YOAL_DEV_PASSWORD_LOGIN` | unset | no | Development only; refused in production. Opens sign-up (including public email+password sign-up) and turns off the owner second factor for headless tests. Password sign-in itself is always on (D103). |
| `YOAL_OWNER_2FA` | `1` (`0` only in dev password mode) | no | Org owners must prove a passkey or authenticator code per session before using the dashboard/API (D10). Password, GitHub and magic-link sign-ins are single-factor. |
| `YOAL_ACME_EMAIL` | empty | no | Agent only: ACME account email. Enables TLS/DNS-01 when set. |
| `YOAL_CLOUDFLARE_API_TOKEN` | empty | **yes** | Agent only: scoped DNS token for `caddy-dns/cloudflare` (Zone.Zone read + Zone.DNS edit on the content zone). |
| `YOAL_ACME_CA` | Let's Encrypt | no | Agent only: ACME directory URL (use the staging URL while testing). |
| `YOAL_TLS` | auto | no | Agent only: `1` forces TLS, `0` disables it (dev). Defaults to enabled when `YOAL_ACME_EMAIL` is set. |
| `SOCKET_PATH` | `/run/yoal/control.sock` | no | adapter-bun unix socket (D37), set by the unit. |
| `PROTOCOL_HEADER` | `x-forwarded-proto` | no | Trust Caddy's forwarded protocol, set by the unit. |
| `HOST_HEADER` | `x-forwarded-host` | no | Trust Caddy's forwarded host, set by the unit. |
| `BODY_SIZE_LIMIT` | `520M` | no | adapter-bun request body cap, set by the unit. Its 512 KB default would reject artifact uploads with a bare 413; 520M covers the 500 MiB artifact limit, which the upload route enforces. |
| `YOAL_STORAGE_GATEWAY_PORT` | `8081` | no | Loopback port of the edge's internal S3 gateway (D82). The agent listens on `127.0.0.1:<port>`; the control plane connects there to browse bucket contents. Must match on both processes. |
| `YOAL_STORAGE_GATEWAY_URL` | — | no | Dev only: full URL of the S3 gateway, overriding `http://127.0.0.1:$YOAL_STORAGE_GATEWAY_PORT`. Use it when the control plane is not on the edge host, pointing at a node's Caddy listener (e.g. `http://192.168.0.9:8080`); that node must hold the instance or be the edge. |
| `YOAL_DATABASE_GATEWAY_PORT` | `8082` | no | Loopback port of the edge's internal database gateway (D82, D96). The agent listens on `127.0.0.1:<port>` and routes each node's `n-<label>.studio.internal` host to that node's studio front; the control plane connects there for the studio's `/databases/:name/studio/api/*` calls. Set it on the control plane only: the edge agent gets the listen address in desired state. |
| `YOAL_STUDIO_PORT` | `8083` | no | Loopback port of the agent's studio front on every node (D96). The gateway routes studio hosts to `127.0.0.1:<port>`; the front forwards to `yoal-studio.service` over `/run/yoal/studio.sock`. Set it on the control plane only: every agent gets the port in desired state. |
| `YOAL_CLOUD_SHELL_IMAGE` | `ghcr.io/kieranholroyd/yoal-cloud-shell:<this release>` | no | Image every cloud shell runs (D236, [CLOUD-SHELL.md](./CLOUD-SHELL.md)). Set it for a development build (whose version has no published image) or a mirror. Changing it restarts running shells onto the new image. |
| `YOAL_CONTAINER_CONSOLE_PORT` | `8084` | no | Loopback port of the agent's container console front on every node (D127). The internal gateway routes `n-<node>.console.internal` to it; the front checks the console token with the control plane and forwards to the helper's `/v1/containers/…` verbs. |
| `YOAL_CONTAINER_CONSOLE_PORT` | `8084` | no | Loopback port of the agent's container console front on every node. The gateway routes `n-<label>.console.internal` hosts to `127.0.0.1:<port>`; the front forwards the fixed container verbs to the helper over the helper socket. Set it on the control plane only: every agent gets the port in desired state. |
| `YOAL_STORAGE_OBJECT_MAX_BYTES` | `104857600` | no | Largest single object uploaded through the dashboard/API (100 MiB). Larger files need a presigned upload (public instances) or `yoal storage objects put`. |

### 2.2 Secrets

| Variable | Generated by | Meaning |
|---|---|---|
| `BETTER_AUTH_SECRET` | installer (48 random bytes, base64) | Better Auth signing/encryption key. Rotating it invalidates sessions. |
| `YOAL_SITE_COOKIE_SECRET` | installer (32 random bytes) | HMAC key for host-only protected-site cookies. |
| `YOAL_OBJECT_STORE_SECRET` | installer (32 random bytes) | Server-side encryption/derivation material for the object store layer. |
| `/etc/yoal/master.key.cred` (or `master.key`) | installer (32 random bytes, base64) | KEK for per-org data keys, plus the webhook secrets and certificate, signing and node CA keys listed in §11. Sealed with `systemd-creds encrypt --name=master-key` when the host has it (TPM2 without a PCR policy plus the host key `/var/lib/systemd/credential.secret`, else the host key alone), otherwise a root-only plaintext file. Either way the control plane reads it only as the `master-key` systemd credential (`YOAL_MASTER_KEY_FILE=%d/master-key`). Rotate with `yoal-rotate-master-key` (§11). |
| `R2_ACCESS_KEY_ID` | installer flag / wizard | R2 access key. |
| `R2_SECRET_ACCESS_KEY` | installer flag / wizard | R2 secret key. |

### 2.3 Cloudflare R2

| Variable | Example | Meaning |
|---|---|---|
| `R2_ACCOUNT_ID` | `abc123…` | Cloudflare account ID. |
| `R2_BUCKET` | `yoal-prod` | Bucket for SQLite, artifacts and Parquet. |
| `R2_ENDPOINT` | `https://<account>.r2.cloudflarestorage.com` | S3-compatible endpoint. Written by the installer from the account ID; Litestream requires the explicit URL. |

Object key layout in the bucket is fixed: `yoal/sqlite` (Litestream 0.3 replica, see
`litestream.yml`) or, once the release ships its own Litestream, `yoal/sqlite-v5` (0.5 lineage,
`litestream-v5.yml`, D272; the 0.3 replica stays until its 720 h retention passes),
`yoal/identity-sqlite[-v5]` (identity database), `releases/<sha256>.zip` (canonical release artifacts) and
`telemetry/day=YYYY-MM-DD/…` (cold Parquet partitions). The installer still accepts the older
`YOAL_R2_*` names as input and writes the `R2_*` names above.

R2 credentials need Object Read & Write on the bucket. Use a bucket-scoped token, not an
account-wide key. Presigned uploads use the same credentials through the control plane.

### 2.4 Restore / drill / installer

| Variable | Default | Meaning |
|---|---|---|
| `YOAL_RESTORE_DRILL_DIR` | `/var/lib/yoal/drill` | Scratch root for the monthly drill. |
| `YOAL_RESTORE_DRILL_KEEP` | `3` | Number of successful run directories kept. |
| `YOAL_DRILL_NO_QUIESCE` | `0` | `1` skips stopping services (best-effort comparison; can false-fail). |
| `YOAL_RESTORE_YES` | `0` | Non-interactive restore. `--yes` is equivalent. |
| `YOAL_HEALTH_TIMEOUT` | `60` | Seconds to wait for the control-plane socket after start/restore. |
| `YOAL_ENV_FILE` | `/etc/yoal/yoal.env` | Override for ops scripts. |
| `YOAL_LITESTREAM_CONFIG` | `/etc/yoal/litestream.yml` | Override for ops scripts. |
| `YOAL_APP_DIR` | `/opt/yoal/current/control-plane` | Bundled runtime/tools location. |
| `YOAL_BUN` | bundled Bun | Override runtime for the fingerprint/migration helpers. |
| `YOAL_VERSION` | `VERSION` of the source being installed | Installer: the version recorded for the release. Pick what is built with `YOAL_REF`. |
| `YOAL_REPO` | `KieranHolroyd/yoal` | Installer (`install.sh`): repo the source tarball is downloaded from; recorded in the release's `meta.json` so the self-updater follows the same repo. |
| `YOAL_PUBLIC_HOST` | detected (`hostname -I`) | Installer (`--public-address`): this server's IPv4 for an install without a dashboard domain. Used for `http://<ip>` and `<ip>.sslip.io`. |
| `YOAL_ALERT_WEBHOOK` | unset | `yoal-alert` (backup/drill `OnFailure=`): webhook URL; SMTP settings are reused for email. Receives `{title, message, severity, key}`, except that a Discord or Slack URL gets that service's own payload. |
| `YOAL_ALERT_DISCORD_WEBHOOK` | unset | Discord channel webhook (`https://discord.com/api/webhooks/<id>/<token>`). Alerts are sent as embeds coloured by severity, with mentions disabled. Secret. |
| `YOAL_ALERT_SLACK_WEBHOOK` | unset | Slack incoming-webhook URL, or any Slack-compatible one (Mattermost, Rocket.Chat). Only `text` is sent. Secret. |
| `YOAL_ALERT_TELEGRAM_BOT_TOKEN` / `YOAL_ALERT_TELEGRAM_CHAT_ID` | unset | Telegram bot token (from @BotFather; secret) and the chat, group (`-100…`) or `@channel` it posts to. Both are needed. |
| `YOAL_ALERT_NTFY_URL` / `YOAL_ALERT_NTFY_TOKEN` | unset | ntfy topic URL (ntfy.sh or self-hosted), published as JSON with priority 3–5 by severity. The token is optional (`tk_…`, secret) and is for protected topics. |
| `YOAL_ALERT_SMS` | unset | Comma-separated E.164 numbers (at most 5) that get alerts by SMS through Twilio. Sent only when `YOAL_TWILIO_*` is set too. Each new number is sent a test SMS before it is saved. |
| `YOAL_TWILIO_ACCOUNT_SID` / `YOAL_TWILIO_AUTH_TOKEN` / `YOAL_TWILIO_FROM` | unset | Twilio credentials for SMS alerts (System → Notification channels → SMS), checked against Twilio's account endpoint before they are saved (no message is sent). `FROM` takes a Twilio number, a Messaging Service SID (`MG…`) or an alphanumeric sender ID. Each text is folded to GSM-7 and capped at 2 segments. |
| `YOAL_VAPID_PUBLIC_KEY` / `YOAL_VAPID_PRIVATE_KEY` | generated | Web Push (VAPID, P-256, base64url) key pair for push alerts to the dashboard installed as an app (System → Notification channels → Push notifications, D108). The installer generates it, and any `yoal-update-self` run adds it to hosts that lack it; `sudo yoal-platform-config push-keys` (or **Set up push** on that page) does the same and restarts the control plane. Never rotated automatically: a new pair orphans every subscribed device. Private key is a secret. |
| `YOAL_VAPID_SUBJECT` | platform origin | Optional `mailto:` or `https:` contact sent to push services in the VAPID token. Defaults to the dashboard origin over HTTPS, else `mailto:yoal@<content domain>`. |
| `YOAL_FORCE_OS` | `0` | Installer: override the Debian 13 check. |
| `YOAL_SYSTEMD_CREDS` | `systemd-creds` | Installer, `yoal-recovery-kit`, `yoal-rotate-master-key`: the `systemd-creds` binary used to seal and read the master key (tests point it at a fake). |
| `YOAL_MASTER_KEY_PATH` | `/etc/yoal/master.key` | `yoal-recovery-kit`, `yoal-rotate-master-key`: plaintext key path; the sealed store is the same path plus `.cred`. |

> **Not yet implemented:** the installer builds from the source tarball and does not consume the
> signed release bundle, so there is no `YOAL_RELEASE_URL` / minisign / cosign verification at
> install time yet. `litestream.yml` is always rewritten by the installer.

Units also set `SOCKET_PATH=/run/yoal/control.sock`, `PROTOCOL_HEADER=x-forwarded-proto`
and `HOST_HEADER=x-forwarded-host` (D37), `BODY_SIZE_LIMIT=520M` (so artifact uploads
are not capped at adapter-bun's 512 KB default), plus
`YOAL_MASTER_KEY_FILE=%d/master-key` (the systemd credential path).

### 2.5 Feature flags

Every feature ships on and its flag is a kill switch. Each flag is read once at startup from
`YOAL_FEATURE_<NAME>` in `/etc/yoal/yoal.env`; the resolved booleans are exposed by
`GET /api/setup/status` under `features` (never the raw environment). Accepted values are
`1/true/on/yes` and `0/false/off/no`, case-insensitive. An unset **or malformed** value keeps
the default below (on). Set `0` to turn a feature off, then restart
`yoal-control-plane`, or flip it in **System → Environment → Switches** (§4.3), which writes `0`/`1` to
`yoal.env` and restarts the control plane for you (D242).

| Variable | Default | Area | Meaning |
|---|---|---|---|
| `YOAL_FEATURE_BACKUPS_RESTORE` | **on** | backups | Create, restore and delete managed database backups (shipped; the default keeps existing behaviour). Today `0` only refuses changes to the platform backup target. |
| `YOAL_FEATURE_PITR` | **on** | backups | Point-in-time recovery (WAL archiving and replay) for managed databases. |
| `YOAL_FEATURE_OBJECT_BROWSER` | **on** | storage | Browse, upload, download and delete objects in managed buckets (shipped). Today `0` only refuses storage share links and new versioning/lifecycle settings. |
| `YOAL_FEATURE_POOLER` | **on** | databases | PgBouncer sidecar and pooled connection port for a managed database (shipped). The flag is registered but nothing is gated on it yet. |
| `YOAL_FEATURE_FUNCTIONS` | **on** | workloads | Functions: Workers-compatible workloads on the pinned workerd runtime (D110). Set `0` to refuse new function projects and deploys; already-deployed functions keep serving. |
| `YOAL_FEATURE_BROKERS` | **on** | queues | Managed queue brokers (NATS with JetStream, D111, [BROKERS.md](./BROKERS.md)). Nothing runs until someone creates a broker; set `0` to hide the surfaces and refuse new brokers. |
| `YOAL_FEATURE_DB_STUDIO` | **on** | databases | Native database studio (D96): the Studio tab, `/api/v1/databases/:name/studio` and the session-only studio calls. Permission-gated (`database:console`; writes also need `database:update`). Set `0` as a kill switch: the tab and routes disappear and desired state stops listing studio sessions. |
| `YOAL_FEATURE_COMPOSE` | **on** | workloads | Level-4 compose stacks ([COMPOSE.md](./COMPOSE.md), D209): create `runtime: "compose"` projects and deploy a `docker-compose.yml` as a private container group with per-service routes. Set `0` to refuse new compose projects and deploys; already-running stacks keep serving. |
| `YOAL_FEATURE_CLOUD_SHELL` | **on** | workloads | Cloud shell (D236, [CLOUD-SHELL.md](./CLOUD-SHELL.md)): the header's Cloud shell button and drawer, `/api/v1/cloud-shell/*`, a per-person terminal container on a compute node with the CLI signed in and a 1 GiB home disk. Needs `cloudShell:use` (deployer and up) and nodes that advertise `cloud-shell` (they need `mkfs.ext4` and loop devices; growing a disk a person enlarged in their settings, D239, also needs `e2fsck` and `resize2fs` from the same e2fsprogs, and the `cloud-shell-resize` capability). Set `0` as a kill switch: the next maintenance sweep stops every shell and revokes its key; the disks stay on their nodes. |
| `YOAL_FEATURE_CONTAINER_CONSOLE` | **on** | workloads | Container console for container projects (D127): the Overview, Shell and Files sections, `/projects/:slug/container/*` and the node console fronts. Permission-gated (`container:inspect`, `container:files`, `container:exec`). Set `0` as a kill switch: the sections disappear, tokens stop activating and desired state closes every front. |
| `YOAL_FEATURE_CONTAINER_CONSOLE` | **on** | workloads | Container console for container projects: Overview (state, live stats, processes, mounts, sandbox), a read-only file browser and an interactive shell. Permission-gated (`container:inspect`, `container:files`, `container:exec`; files and shells need a signed-in person) and audited. Set `0` as a kill switch: the project sections and routes disappear and desired state stops opening every node's console front. |
| `YOAL_FEATURE_DB_TLS` | **on** | databases | TLS-only managed database connections (`sslmode=require`). |
| `YOAL_FEATURE_ORG_NETWORKS` | **on** | networking | Private per-org networks connecting workloads and databases. |
| `YOAL_FEATURE_SERVICE_ENDPOINTS` | **on** | networking | Cross-node database attachments through consumer loopback endpoints (CLUSTERING.md C2). |
| `YOAL_FEATURE_MULTI_NODE_REPLICAS` | **on** | workloads | Spread HTTP workload replicas across nodes behind a load-balanced route (CLUSTERING.md C4). |
| `YOAL_FEATURE_DB_AUTO_PROMOTE` | off | databases | Let the failover controller (with `failover.enabled`) promote a Postgres read replica when its primary's node goes silent (CLUSTERING.md §9.3). Opt-in, and ignored with a startup warning until database self-fencing (HA-PLAN H22) is active, which it is not yet: setting it today changes nothing. |
| `YOAL_FEATURE_ENDPOINTS_GATEWAY` | off | networking | HA Wave 1 (HA-PLAN H24): every attachment through a loopback endpoint, containers included (forwarder on the container gateway, `AddHost=db-<id>`), pooled and read endpoints, per-install CA. Built in Wave 1 lane B and rendered only to nodes that advertise `endpoints-gateway`; with the flag off, or on a node without the capability, every desired-state field is today's. The lab scenario is the gate before it ships on. Turning it on moves no running app: each moves on its own next deploy, or all at once with `yoal ha migrate attachments` (§3.10). |
| `YOAL_FEATURE_RELEASE_PHASE` | off | workloads | HA Wave 1 (HA-PLAN H25): release command, readiness path, drain, stop timeout, canary and per-app spread. While off, every write that sets or changes one of those fields is refused (REST, dashboard, MCP, which also stops advertising them, blueprints, config import, deploys), and none is rendered to any node; a value saved while it was on is kept but inert. Rendered only to nodes that advertise `release-phase`. Not built yet. |
| `YOAL_FEATURE_OBJECT_STORE_AZURE` | off | storage | HA Wave 1 (HA-PLAN W3, G17): Azure Blob as a backup target, PITR repository and platform store. While off, Azure targets are refused. Not built yet. |
| `YOAL_FEATURE_OBJECT_STORE_GCS` | off | storage | HA Wave 1 (HA-PLAN W3, G17): Google Cloud Storage as a backup target, PITR repository and platform store. While off, GCS targets are refused. Not built yet. |
| `YOAL_FEATURE_APP_VOLUMES` | **on** | workloads | Persistent application volumes attached to deployed workloads. |
| `YOAL_FEATURE_JOBS` | **on** | automation | Scheduled one-off and cron jobs. |
| `YOAL_FEATURE_PREVIEW_DATA` | **on** | automation | Clone database and bucket data into previews (can copy production data). |
| `YOAL_FEATURE_AGENT_DATA_WRITE` | **on** | agents | Let MCP/agent tools mutate user data instead of read-only access. |
| `YOAL_FEATURE_QUOTAS` | **on** | platform | Enforce per-org project, storage and upload quotas. Set `0` only to lift limits temporarily. |
| `YOAL_FEATURE_UPGRADE_ROLLBACK` | **on** | platform | Reserved for dashboard-triggered automatic rollback after `/readyz` fails. The CLI updater rollback path is the tested default. |
| `YOAL_FEATURE_BLUEPRINTS` | **on** | automation | Plan and apply blueprint files (`yoal.blueprint.yaml`, OPERATIONS §12), including `--prune`. |
| `YOAL_FEATURE_MEDIA` | **on** | storage | Image/video uploads, transforms and delivery. |
| `YOAL_FEATURE_LOG_INDEX` | **on** | platform | Logs Explorer search index ([LOGS.md](./LOGS.md) §4.2, D244): the cursor indexer copies the SQLite hot tail into ClickHouse `yoal.logs`. Runs only where the telemetry store is installed. Set `0` to stop indexing and send every Explorer read to lite mode (SQLite); no line is lost, and the index catches up when it is back on. |
| `YOAL_FEATURE_PLATFORM_LOGS` | **on** | platform | Ship the journald output of Yoal's own units to the admin-only `platform` log scope (D247). Read by the control plane, which then discards platform batches and tells agents to back off to a probe once a minute; an agent with `0` in its own environment stops reading too. |
| `YOAL_FEATURE_EDGE_REQUEST_LOGS` | **on** | platform | Edge request logs (D248): Caddy injects and echoes `X-Request-Id`, and the agent ships every non-2xx/3xx access line plus a sample of the rest. **Read by the agent from its own environment**: set it in each node's `/etc/yoal/yoal.env` (a worker's own file, not only the control plane's) and restart `yoal-agent`. Traffic aggregates are unaffected. |
| `YOAL_FEATURE_OTLP_LOGS` | **on** | workloads | OTLP logs (D249): the agent's loopback OTLP/HTTP JSON logs receiver and the `OTEL_*` variables apps get at the next apply. **Read by the agent from its own environment**, like `EDGE_REQUEST_LOGS`. `0` answers 404 on the receiver and stops injecting the variables. |
| `YOAL_FEATURE_DISK_POOLS` | off | storage | Disk pools ([POOLFS.md](./POOLFS.md) §7, D268): join a node's disks into one tiered `yoal-pool` filesystem, optionally replicated to other nodes, with disk and network speed tests. Opt-in. `0` hides the Pool card, refuses pool changes and leaves pools out of desired state; agents only reconcile pools when desired state lists them, so a running pool (and anything stored on it) is left alone. To stop a pool, delete it with the flag on. |

`YOAL_FEATURE_DB_CONSOLE` (the DBGate studio, D60) is retired. It is ignored if still set, and
the control plane logs a warning at startup; remove it from `yoal.env`. An unknown
`YOAL_FEATURE_*` is never an error.

Because every flag except the opt-in ones (`DB_AUTO_PROMOTE` and the HA Wave 1 flags above) is on, set `YOAL_FEATURE_PREVIEW_DATA=0`, `YOAL_FEATURE_AGENT_DATA_WRITE=0`
and `YOAL_FEATURE_BLUEPRINTS=0` on a host whose data you are not prepared to have copied, changed
or pruned. `DB_TLS` and `ORG_NETWORKS` change existing databases and workloads at the next
reconcile (TLS URLs with `sslmode=require`, per-org Podman networks). `MULTI_NODE_REPLICAS` refuses a
deploy whose replica count exceeds the eligible nodes under `node` spread. With
`SERVICE_ENDPOINTS` on, a process app attached to a database or private storage on another node
still spreads: each node holding a copy gets its own loopback endpoint (D218). A container app
with such an attachment stays on the attachment's node until cross-node container attachments
exist (HA-PLAN H24).

#### Logs Explorer on a node

The Logs Explorer ([LOGS.md](./LOGS.md)) needs nothing beyond the flags above, but a few node-side facts matter when
something is missing:

- **Platform logs.** Each agent asks the helper for the journald output of a fixed list of units (`yoal-agent`,
  `yoal-helper`, `yoal-control-plane`, `yoal-control-plane-standby`, `yoal-builder`, `caddy`, `yoal-mail`, `yoal-mail-filter`,
  `yoal-clickhouse`, `yoal-registry`, `yoal-litestream`) every 5 s and keeps a cursor per unit in its data dir, so a
  restart does not re-ship. Platform admins read them in **Logs** with a `platform:<node>` scope, or from the node's
  page; every read is audited as `logs.read_platform`. The helper owns the unit list and refuses any other name.
- **Edge access records** come from the Caddy JSON access log, so they need `YOAL_CADDY_ACCESS_LOG` in the node's
  environment (the installer sets `/var/log/caddy/yoal-access.log`). Without it there are no request records and no
  `X-Request-Id` in the log, though Caddy still injects the header. Buffered access, OTLP and AI lifecycle records ship
  on demand (D500): the flush loop parks when empty, coalesces for up to 2 s once records arrive, or flushes at once
  when a target fills a 1,000-record POST batch.
- **`<agent data dir>/logs.key`.** A 32-byte node-local secret the agent creates on first use. It keys the client-IP
  hash on access records and the per-workload OTLP ingest keys in the injected endpoint. It never leaves the node, so
  a node token rotation does not change the keys apps hold. Deleting it changes every key: apps get 401 until they
  restart with the new endpoint. If the agent cannot create it, log records are disabled
  with a warning in the agent journal.
- **`<control-plane data dir>/log-patterns.json`.** The Drain pattern miner's snapshot, written every 10 minutes and on
  graceful shutdown and restored at boot so pattern ids stay stable. It is disposable: deleting it only means new
  templates are learned again (ids are hashes of the template, so they come back the same).
- **Retention and quotas** are per org and project in **Settings → Logs** (platform defaults for platform admins):
  hot tail 3 days with ClickHouse and 7 without, search 14 days, archive off, 1,000 lines/s with a 20,000-line burst
  and 5,120 MB a day per project, edge sample 10%. Dropped lines are counted, never silent.

### 2.5.1 PITR repository

`YOAL_FEATURE_PITR` (on by default) also reads the pgBackRest repository from the control-plane environment
(see [PITR.md](./PITR.md)): `YOAL_PITR_REPO_BUCKET`, `YOAL_PITR_ACCESS_KEY_ID`,
`YOAL_PITR_SECRET_ACCESS_KEY`, optional `YOAL_PITR_REPO_ENDPOINT`, `YOAL_PITR_REPO_REGION`,
`YOAL_PITR_REPO_PREFIX` and `YOAL_PITR_REPO_FORCE_PATH_STYLE`. An incomplete set fails closed;
the credentials are handed to nodes through the authenticated activation endpoint, never through
desired state or SQLite. The endpoint must be `https://` (pgBackRest has no plain-HTTP S3 client).
Leave the flag off until `scripts/pitr-drill.sh` passes on one of the install's Linux nodes, and
publish and pin the `yoal-postgres-pitr` image first ([PITR.md](./PITR.md) §Enable it).

> **Already-shipped surfaces.** Database backups/restores, the object browser and the pooler
> shipped before their flags did, so those flags default **on** and act as kill switches. A
> release that changes such a default must call it out in the release notes/upgrade checklist;
> silently turning shipped functionality off would be a regression, not a rollout.

### 2.6 Privileged helper

`/etc/yoal/helper.env` configures `yoal-helper` (created by the installer, preserved on upgrade):

| Variable | Default | Meaning |
|---|---|---|
| `YOAL_HELPER_RELEASE_DIRS` | `/var/lib/yoal/agent/releases,/opt/yoal/releases` | Release roots probed for process workloads. |
| `YOAL_HELPER_QUADLET_DIR` | `/etc/containers/systemd` | Where `.container`/`.network` files are written for Podman's Quadlet generator. |
| `YOAL_HELPER_CONTROL_SOCKET_GROUP` | `yoal` | Group allowed to connect to the helper socket. |
| `YOAL_HELPER_WORKLOAD_SOCKET_GROUP` | `caddy` | Group for socket-activated workload sockets. |
| `YOAL_HELPER_APPARMOR_PROFILE` | `auto` | `auto` sets `apparmor=unconfined` on containers only when `kernel.apparmor_restrict_unprivileged_unconfined=1` (Ubuntu 26.04 and newer kernels stack the container profile, which denies a process signalling its own children, so Postgres cannot start). `none` keeps the runtime default; any other value is passed as the profile name. |

Project and runner containers render `UserNS=auto:size=65536`, so uid 0 inside the container is an
unprivileged host uid. Before the first one starts, the helper appends
`containers:2147483647:2147483648` to `/etc/subuid` and `/etc/subgid` unless a `containers` entry
already exists; it refuses rather than overlap another account's range. Writable volumes
(`/data`, read-write app volumes and the secret files) get `:U`, so Podman re-owns them to the
container's mapped uid on each start; read-only volumes are never re-owned. Managed databases,
object storage and brokers do not use a user namespace: their images run as fixed non-root uids
and the helper owns their data directories with those uids.

#### Database studio unit (D96)

`yoal-studio.service` runs the native database studio's query engine: the agent binary's
`studio` entrypoint (`/opt/yoal/current/agent/yoal-agent studio`) as `yoal`, in its own
cgroup (`MemoryMax=256M`, separate from the agent's 192 MB) and listening only on
`/run/yoal/studio.sock`. It holds no node token. The unit is installed by the installer and
updater but has no `[Install]` section: nothing starts it at boot, and `systemctl enable`
refuses it. The agent asks the helper to start it (`POST /v1/studio/start`) when a studio session
arrives for that node, and the process exits after 5 idle minutes. The agent fronts it on
`127.0.0.1:$YOAL_STUDIO_PORT` (default `8083`), which only the internal database gateway
reaches. An agent update runs `systemctl try-restart yoal-studio.service`, so a running studio
moves to the new binary and a stopped one stays stopped. Logs are in
`journalctl -u yoal-studio`.

**DBGate removal.** The DBGate sidecar (D60) and its pinned image are gone. A node upgraded while
a DBGate session was open can keep a `yoal-workload-<db>-console.container` Quadlet, its
container and a `console.env` under the workload runtime directory. The helper removes these
once, at start: it stops and disables each leftover unit, deletes its file, force-removes any
matching container and deletes the env file, then runs `daemon-reload` only if a unit file was
removed. It logs the database ids it cleaned up. The step is idempotent and best effort, so a
failure is logged and retried on the next helper start. The DBGate image is not deleted; remove it
with `podman image prune` if you need the space.

A helper update is installed from the active release at `/opt/yoal/helper/yoal-helper` and
restarted by the installer/updater. Existing container units are re-rendered on their next apply,
so after a helper upgrade use **Restart** on each managed service (or redeploy an app) to pick up
unit changes.

#### Container console front

Container projects' **Overview**, **Shell** and **Files** sections go through a front the agent
serves itself, with no unit: while `YOAL_FEATURE_CONTAINER_CONSOLE` is on, desired state lists a
port and the agent listens on `127.0.0.1:$YOAL_CONTAINER_CONSOLE_PORT` (default `8084`). It is
reachable only through the existing internal gateway: the edge's `YOAL_DATABASE_GATEWAY_PORT`
listener routes a node's `n-<label>.console.internal` host to that node's front (D82/D96), so there
is no new public port and nothing listens on the internet.

There is no command channel. The control plane mints a five-minute HMAC token naming one workload,
one user and the scopes that user holds, and adds it only on the gateway hop; the browser never
sees it. On first use the agent redeems that token with
`GET /api/agent/container-console` over its node bearer, which also proves the container is still
placed on that node, and then forwards a fixed set of verbs to the helper's
`/v1/containers/<workload>/…` routes over the helper socket. The helper runs shells as `podman
exec` with a PTY inside the container's namespaces; it holds at most four shells per container and
32 per node, closes one after 15 idle minutes or 8 hours, and keeps 256 KiB of output for a
reconnecting viewer. Shell opens and closes and file reads and downloads are audited
(`container.exec.*`, `container.files.*`); keystrokes, file contents and secret values are not.
Nodes advertise the `container-console` capability, and the control plane refuses a node that does
not.

### 2.7 Telemetry store (ClickHouse)

Installing the optional store (§3.6) adds any of these that are missing to `yoal.env` (passwords
are 32 random bytes, base64url); removing it deletes them again. Without them telemetry reports
"not installed". Existing values are never overwritten, so you can rotate a
password by editing it and running `sudo yoal-update-self`, which regenerates
`/etc/yoal/clickhouse/users.xml` from these values and restarts ClickHouse (§3.6).

| Variable | Default | Secret | Meaning |
|---|---|---|---|
| `YOAL_CLICKHOUSE_URL` | `http://127.0.0.1:18123` | no | ClickHouse HTTP endpoint (loopback only). |
| `YOAL_CLICKHOUSE_DATABASE` | `yoal` | no | Database the control plane creates and writes. |
| `YOAL_CLICKHOUSE_USER` | `yoal` | no | Writer: all privileges on the telemetry database only. |
| `YOAL_CLICKHOUSE_PASSWORD` | generated | yes | Writer password (stored in `users.xml` as SHA-256 only). |
| `YOAL_CLICKHOUSE_READER_USER` | `yoal_reader` | no | Read-only user for ad-hoc SQL from the dashboard. |
| `YOAL_CLICKHOUSE_READER_PASSWORD` | generated | yes | Reader password. |
| `YOAL_CLICKHOUSE_MEMORY_MB` | unset (768) | no | Memory ceiling in MiB (`max_server_memory_usage`), 256–65536. Per-query limits, the merge budget and the unit's `MemoryMax` (4/3 of it) scale with it. Set it in System → Charts & metrics → Memory, which restarts ClickHouse and reverts if it does not come back. Never written by the installer. |

### 2.8 Email (`yoal-mail`, docs/EMAIL.md)

The control plane reads one key; the MTA reads optional overrides from `/etc/yoal/mail.env` on the
mail node (the unit sets the paths). None of them is secret: DKIM keys and credential hashes reach
`yoal-mail` only from the agent, over `/run/yoal/mail.sock`, into memory.

| Variable | Where | Default | Meaning |
|---|---|---|---|
| `YOAL_MAIL_DOMAIN` | `yoal.env` | The content domain | Custom domain for `mx1.`, `mx.`, `smtp.`, `bounces.` and `_spf.` (D116). A mail domain saved in **Email → Mail server** overrides it. |
| `YOAL_FEATURE_EMAIL` | `yoal.env` | `1` | `0` hides Email and refuses sends; a running `yoal-mail` keeps draining its spool. |
| `YOAL_MAIL_LISTEN` | `mail.env` | `0.0.0.0` | Listen address for the SMTP ports. |
| `YOAL_MAIL_PORT_INBOUND` / `_SUBMISSION` / `_SUBMISSIONS` | `mail.env` | `25` / `587` / `465` | Ports; `off` disables one. Submission stays off until a certificate exists. |
| `YOAL_MAIL_IPV6` | `mail.env` | unset | `1` delivers over IPv6 too. Only with a working IPv6 PTR. |
| `YOAL_MAIL_DELIVERY_PORT` | `mail.env` | `25` | Remote MX port (tests and lab setups only). |
| `YOAL_MAIL_FILTER` | `mail.env` | `unix:/run/yoal/mail-filter/scan.sock` | Where `yoal-mail` asks rspamd: `unix:/path` or an `http://` address of another scan worker. Used while the spam filter is on (EMAIL.md §6.2). |
| `YOAL_CADDY_DATA_DIR`, `YOAL_MAIL_TLS_DIR` | helper env | unset (searches `/var/lib/caddy/.local/share/caddy` for `caddy.service` and `/var/lib/yoal/caddy/data/caddy` for `yoal-caddy.service`), `/run/yoal/mail-tls` | Where the helper copies the `smtp.` and `*.db.` certificates from (set it to pin one Caddy data dir), and where the `smtp.` copy goes. |
| `YOAL_PUBLIC_DB_TLS_DIR` | helper env | `/run/yoal/public-db-tls` | Where the helper copies `*.db.` certificates for public database access (D241). |
| `YOAL_FEATURE_DB_PUBLIC_ACCESS`, `YOAL_FEATURE_DB_PUBLIC_ANYWHERE` | control-plane env | `1`, `0` | Public database access kill switch, and whether a database may admit any address (DATABASES.md §19). |

---

## 3. Install

### 3.1 Prerequisites

- Debian 13 or Ubuntu 24.04+ on x86_64, systemd, root access. arm64 is not supported: releases
  (updater artifacts, node bundles, `yoal-pool`, the cloud shell image) are built for amd64 only, and
  the installer refuses an arm64 host.
- Ports 80/443 free. Domains are optional (§3.7); when you use them, point their DNS at this machine.
- **Caddy and Podman are installed for you** (skip with `--skip-deps` / `YOAL_SKIP_DEPS=1` if you
  manage packages yourself):
  - **Caddy**, when the host has none (no `caddy` on `PATH` and no Caddy unit; a host whose proxy
    is the release-managed `yoal-caddy.service` counts as having one): from the official Caddy apt repository
    (`dl.cloudsmith.io/public/caddy/stable`, verified by apt), then `caddy add-package
    github.com/caddy-dns/cloudflare` (built by caddyserver.com) for the wildcard HTTPS certificate,
    and `apt-mark hold caddy` so upgrades keep the module. The package's Caddyfile is kept as
    `Caddyfile.dist` and replaced with a bootstrap that puts the admin API on
    `unix//var/lib/caddy/admin.sock|0660` (never TCP); the agent pushes the real config through it.
    If the module download fails the install continues (HTTP works); HTTPS needs it later. An
    existing Caddy binary is used as is (HTTPS installs need it built with `caddy-dns/cloudflare`).
    Its Caddyfile is replaced too when the admin API is not already on a unix socket (a commented-out
    `admin unix//…` line does not count) and Caddy runs as the packaged `caddy.service`: on the
    control plane's first install, when the file is still byte-for-byte the package's own (dpkg's
    md5), or with `--replace-caddyfile`. The old file is hard-linked to `Caddyfile.dist` (or
    `Caddyfile.dist.<ms>` when that exists), so the backup keeps its mode and owner; the installer
    prints where it went, then enables and restarts `caddy.service`. Any other Caddyfile on an
    existing install is left alone with a warning, and a host whose proxy is `yoal-caddy.service`
    (a converted Skiff host) is never given a second Caddy: the installer enables or restarts
    `caddy.service` only when it is the host's Caddy unit, on the control plane and on worker joins.
  - **Podman** (agent installs only): `podman uidmap passt netavark aardvark-dns`. Managed
    Postgres and RustFS run as rootful Quadlet containers (Podman 4.4+). Project and runner
    containers get a user namespace of their own, so the helper uses `uidmap` and adds a
    `containers` range to `/etc/subuid` and `/etc/subgid` before the first app container. On
    releases that lack a package the installer installs the rest and warns.

- **Port 53 for Podman DNS.** A DNS daemon such as BIND must not listen on `0.0.0.0:53`: Podman's
  per-network DNS (aardvark-dns) binds the bridge gateway (for example `10.89.0.1:53`) and fails
  every container start with `Address already in use`. Bind only the host's real addresses in
  `named.conf.options` (`listen-on { 127.0.0.1; <public-ip>; };`) before enabling managed services.
- At least 2 GB free disk. The installer downloads Bun and builds the control plane on the host.

### 3.2 Bootstrap

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh
```

The `install.sh` bootstrap is deliberately tiny: it checks the OS (Linux), the architecture
(x86_64) and root **before anything else** (no download, no apt), then installs `curl`/`tar`/`unzip`
if needed, downloads Bun to `/opt/yoal/runtime`, downloads the repo tarball, and hands over to
`scripts/install/main.ts` (Bun). All deployment logic is in that Bun program.

**`--check` (D320)** verifies the prerequisites and changes nothing: no download, no apt, no file.
The bootstrap runs every host check even after one fails and prints one `[ok]`/`[warn]`/`[fail]`/`[skip]`
line each: `os`, `arch`, `root`, `distro` (Debian/Ubuntu; older than Debian 13 / Ubuntu 24.04 warns;
`YOAL_FORCE_OS=1` turns a failure into a warning), `systemd`, `apt` (a warning with `--skip-deps`),
`tools` (curl/tar/unzip; missing ones warn when apt-get can install them), `disk` (2 GB on `/`),
`memory` (warns under ~2 GB), `ports` (80/443 free or held by Caddy; warns without `ss`) and `network`
(`api.github.com`, and on the stable channel the same Latest-release lookup the install makes).
`YOAL_CHECK_SKIP=name,…` skips checks (CI runs it in a bare `ubuntu:24.04` container with
`systemd,network` skipped). Exit 0 when nothing failed, 1 otherwise. With `YOAL_SOURCE_DIR` and an
existing Bun at `/opt/yoal/runtime`, it also runs `main.ts --check`, which is the installer's own
preflight and DNS check (domains, Cloudflare token) followed by an exit; `main.ts --check` never
prompts and never writes.

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- --check
```

Non-interactive:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo env \
  YOAL_YES=1 \
  sh -s -- \
  --platform-host control.example.com \
  --content-domain example.com \
  --acme-email ops@example.com \
  --admin-email owner@example.com
```

Without domains (dashboard at `http://<server-ip>`, sites at `*.<ip-with-dashes>.sslip.io`, plain
HTTP; add domains and HTTPS later in **System → Web address & HTTPS**, §3.7):

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo env YOAL_YES=1 sh
```

Pass `--public-address <ipv4>` when the detected address is wrong (for example behind NAT).

The bootstrap installs the newest stable release (the GitHub release marked Latest) and writes
`YOAL_UPDATE_CHANNEL=stable`, so the host then follows the stable channel (§4.1). Pass
`--canary` (or `YOAL_CHANNEL=canary`) to build the head of `main` and follow canary instead:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- --canary
```

A re-run keeps the channel the host already follows unless one of these asks for another, and
then also rewrites the updater's remembered channel. Without a stable release the bootstrap
stops and suggests `--canary`.

Private repo: add `YOAL_GITHUB_TOKEN=…`. Pin a ref with `YOAL_REF=v1.2.3`. Use an existing
checkout with `YOAL_SOURCE_DIR=/path/to/yoal`.

### 3.3 What the Bun installer does

1. **Preflight** — OS/arch/systemd, then installs missing prerequisites (Caddy, Podman; §3.1),
   then checks Caddy + DNS module, the Caddy admin socket, disk and domains.
   Then a **DNS check** (fresh installs only): it resolves the platform host, the content apex and
   a random `*.<content domain>` name against public resolvers (`dig @1.1.1.1` when installed,
   Bun's resolver otherwise). It shows each name as resolving to this server, resolving elsewhere
   (normal behind a Cloudflare proxy), or not resolving. If records are missing, an interactive
   run offers **re-check / continue anyway / quit**, so you can wait for propagation without
   restarting. `--yes` warns and continues; `--skip-dns-check` skips it.
   When HTTPS is on, the installer then asks for a **Cloudflare DNS token** (input is not echoed)
   and writes it to `--cloudflare-token-file` (default `/etc/caddy/cloudflare.token`, `root:caddy`,
   `0640`). Sites share the wildcard certificate `*.<content domain>`, which Let's Encrypt only
   issues over DNS-01, and the Yoal Caddy build only has the Cloudflare provider, so the token is
   not optional: without it every deployed site returns Cloudflare error 525. The token is checked
   against `GET /user/tokens/verify` before anything is written; a rejected token stops the install,
   while an unreachable Cloudflare only warns. Pass `--cloudflare-token-file <path>` (or
   `YOAL_CLOUDFLARE_TOKEN_FILE`) to skip the prompt on unattended installs; a fresh HTTPS install
   with no token fails in preflight, an `--upgrade` warns so an existing host is never blocked.
2. **Users/dirs** — `yoal` user (member of `caddy`), `/opt/yoal`, `/var/lib/yoal`,
   `/etc/yoal`, `/run/yoal` (2770 root:caddy).
3. **Secrets** — generates the master key, sealed with `systemd-creds` into
   `/etc/yoal/master.key.cred` (0400) when the host has it, else `/etc/yoal/master.key` (0400),
   plus `BETTER_AUTH_SECRET`, `YOAL_SITE_COOKIE_SECRET`, `YOAL_OBJECT_STORE_SECRET`; preserves
   them on upgrade. An upgrade on a host with a plaintext key seals the same key, keeps the
   plaintext as `master.key.pre-seal` until the control plane has started with the sealed one,
   then destroys it; a failed install puts the plaintext back. `yoal-update-self` never seals
   (it only keeps the drop-ins in step with the file it finds), so an older host keeps its
   plaintext key until the installer is re-run on it.
4. **Build** — copies the repo to a new immutable release, runs `bun install --frozen-lockfile`,
   `vite build` (adapter-bun), and `bun build --compile` for the agent and the privileged helper.
5. **Activate** — atomically switches `/opt/yoal/current` to the new release and installs the
   release's helper binary at `/opt/yoal/helper/yoal-helper`.
6. **Telemetry store (optional)** — only when asked for: right after the domain questions the
   installer shows a Yes / No toggle (default **No**), or pass `--clickhouse` / `--no-clickhouse`
   (`--yes` means no). When chosen it installs and starts `yoal-clickhouse.service` (§3.6) before
   the control plane, so its `YOAL_CLICKHOUSE_*` settings are in place when it boots. A failed
   download or start prints a warning and the install carries on. `--upgrade` keeps an installed
   store current and never adds one unless `--clickhouse` is given.
7. **Services** — writes hardened units (control plane, agent, helper), fixes Caddy's admin socket
   mode (`0660`, group `caddy`), adds the `yoal` supplementary group to Caddy so it can read
   release artifacts, starts the helper, then the control plane. The drop-in only applies to a
   process systemd starts, so the installer inspects the **running** Caddy's groups (`/proc/<pid>`)
   and restarts it when they are stale — otherwise Caddy cannot read `/var/lib/yoal/agent` and
   every site answers 403 while the node looks healthy.
8. **Caddy bootstrap fix** — points the platform vhost at `unix//run/yoal/control.sock`, then the
   agent takes over the whole Caddy config (platform + content routes) via the admin API.
9. **Node enrolment** — creates the edge node (or reuses it), rotates its token, writes
   `/etc/yoal/agent.env`, bumps the desired-state watermark, and starts the agent.
   It also installs `yoal-builder.service` and the `yoal-build` account. The Builder idles until
   you give the node the Builder role (**Nodes → Edit node**). It then claims one git build at a
   time and runs it with `systemd-run` as `yoal-build`: 2 GB, 200% CPU, 10 minutes, writable
   checkout only, no access to Yoal state or the node token (D47). Workers get the same unit from
   the WireGuard guide. Builds use the toolchains on the node (Yoal's Bun is on `PATH`; install
   Node or anything else the build command needs). For private repositories set `YOAL_GIT_TOKEN`
   in `/etc/yoal/agent.env`. It is sent only to the hosts in `YOAL_GIT_TOKEN_HOSTS`
   (comma-separated, default `github.com`), as a header in the clone's environment, never in the
   remote URL, so the build can't read it from `.git/config`. This needs git 2.31 or later. SSH
   URLs use `YOAL_GIT_SSH_KEY` (a root-only deploy key file) through `GIT_SSH_COMMAND` in the
   clone's environment only; host keys are pinned by `YOAL_GIT_SSH_KNOWN_HOSTS` or recorded on
   first use in `/var/lib/yoal-builder/known_hosts`. `.git`
   directories and the build's scratch `HOME` are never included in the artifact.
   Git builds keep an isolated per-project, per-trust-level package-manager cache under
   `$YOAL_BUILD_DIR/caches` (mode `0700` root, D504): the package manager (`bun`, `pnpm`, `yarn` or
   `npm`) is chosen from the repository's lockfile, only that project and trust scope's `data/`
   directory is bind-mounted into the unit's scratch `HOME` via a single `BindPaths=` property, and
   LRU pruning caps each cache (`YOAL_BUILDER_CACHE_MAX_MB`, default 512 MiB) and the node total
   (`YOAL_BUILDER_CACHE_TOTAL_MAX_MB`, default 4096 MiB; `YOAL_BUILDER_CACHE=false` disables it).
   The same daemon runs **pipeline** jobs ([PIPELINES.md](./PIPELINES.md), D148–D153, D160–D162),
   set in `/etc/yoal/agent.env`: `YOAL_PIPELINES=false` turns them off; `YOAL_PIPELINE_MAX_JOBS`
   (default 1) is how many run at once; `YOAL_PIPELINE_LABELS` adds `runs-on` labels to the
   automatic ones (`linux`, `x64`/`arm64`, `self-hosted`, the node name, `oci-build`).
   `YOAL_PIPELINE_ISOLATION` is `auto` (default), `container` or `sandbox`. `auto` asks yoal-helper
   (`GET /v1/pipeline/capabilities`) and, when it answers with a working Podman, runs each job in a
   per-job container the helper starts (D151), otherwise in the git-build sandbox as `yoal-build`.
   Job containers, their services and the per-job BuildKit sidecar live under the Builder's build
   directory; the helper copies `buildctl` out of the pinned BuildKit image once into `tools/`, and
   BuildKit caches live in `buildkit-cache/<scope>`. The node reports which OCI runtimes it has:
   install gVisor (`runsc`, from `gvisor.tar.bz2`) and register it with Podman to offer the `gvisor`
   tier; the `microvm` tier needs a Podman-usable Kata runtime and `/dev/kvm`.
   `YOAL_PIPELINE_CONTROL_URL` is the control-plane URL as seen from inside a job container when it
   differs. Jobs heartbeat every 15 s; a job whose node stops responding for 60 s fails.
10. **Health** — waits for the public platform URL, then checks **site TLS**: it handshakes with
   the origin on `127.0.0.1:443` using a random unused label under the content domain, which only
   the wildcard certificate covers. If Caddy is not serving it within three minutes (missing or
   revoked DNS token, wrong zone, Let's Encrypt rate limit), the installer prints the cause and the
   commands to check (`journalctl -u caddy | grep tls.obtain`) and repeats the warning in the final
   summary — the install still succeeds, because rolling it back would not fix a pending
   certificate. Then, while no owner exists, it prints the one-time setup link
   (`https://<platform>/setup?token=…`, §3.5). `--admin-email` only prefills the wizard's email
   field.

The installer is idempotent; re-running builds a new release and rolls back the symlink if the
health check fails. `--dry-run` prints the plan, `--uninstall [--purge]` removes services/data.

### 3.4 Verify

```sh
systemctl status caddy yoal-control-plane yoal-agent --no-pager
curl -sS https://control.example.com/api/setup/status
curl -sS -o /dev/null -w '%{http_code}\n' https://anything.example.com/   # 200/404, never 525
ls -l /run/yoal /var/lib/caddy/admin.sock   # sockets 0660, group caddy

# The wildcard certificate must answer for any unused label under the content domain.
openssl s_client -connect 127.0.0.1:443 -servername anything.example.com </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -ext subjectAltName
# The running Caddy process (not the unit file) must have the yoal group.
grep '^Groups:' /proc/$(systemctl show caddy -p MainPID --value)/status
```

**Sites return Cloudflare error 525.** The edge reached the origin, but the origin completed no TLS
handshake for that hostname — almost always the wildcard certificate is missing. `journalctl -u
caddy | grep tls.obtain` shows the ACME order and its error. If it says *no solvers available*, or
the order fails, `/etc/caddy/cloudflare.token` is missing, empty, revoked, or lacks Zone → DNS →
Edit on the content zone. Fix the file (`root:caddy`, `0640`), then `systemctl restart
yoal-agent` (the agent rebuilds Caddy's config with the DNS-01 challenge) and watch for
`certificate obtained successfully`. Cached assets can hide this: an image can serve from
Cloudflare's cache while every HTML page returns 525.

**Sites return 403 from Caddy.** The running Caddy lacks the `yoal` supplementary group, so it
cannot read `/var/lib/yoal/agent`. `systemctl restart caddy` (the installer does this when it
detects the stale process).

Then open the setup link (§3.5) to create the owner. Create an API key in **Settings → API keys**
for `yoal`.

The installer also puts `yoal` in `/usr/local/bin`. It runs the CLI bundled with the
active release (`/opt/yoal/current/cli/yoal.js`) on Yoal's own Bun, so the host needs no Node.js
and the CLI upgrades and rolls back with the platform. Sign in with `yoal login --url
https://control.example.com`. On other machines install it from npm (`npm i -g @yoal/cli`).

### 3.5 First-run setup

A fresh install has no users, and nothing can create one except the setup wizard (D102). Password,
magic-link, GitHub and passkey sign-up are refused until it has run, so whoever finds the URL first
cannot claim the instance.

1. Open the link the installer printed: `https://<platform>/setup?token=…`. Lost it? Run
   `sudo cat /etc/yoal/setup-token` (paste it into `/setup`). When that file is missing or unreadable
   the control plane uses its own `$YOAL_DATA_DIR/setup-token` (`/var/lib/yoal/data/setup-token`);
   the installer reads the same files in the same order (`YOAL_SETUP_TOKEN_FILE`, then the data-dir
   fallback) and, when it finds neither, prints both paths and the `sudo cat` command before the
   journal (D321). Last resort: `journalctl -u yoal-control-plane | grep setup`. The control plane
   logs the full link on every boot until an owner exists. The installer then prints the CLI step:
   `npm install -g @yoal/cli && yoal login --url <platform origin>`.
2. **Check** lists what the install looks like: HTTPS, whether this browser can make a passkey
   here, email (SMTP or server log), storage and enrolled nodes. Warnings don't block setup.
3. **Account**: your name, email, a password (12+ characters, D103) and the organisation name.
   This creates the owner (platform admin and organisation owner) in one transaction and signs you
   in.
4. **Secure**: owners need a second factor on top of the password. Add a passkey, or an
   authenticator app when passkeys can't work (plain HTTP, an IP address instead of the platform
   host, or an unsupported browser). Adding the app asks for the password again.
5. **Finish**: optionally add an authenticator app as a backup to the passkey (it also issues
   backup codes), then follow the links to email, backups, members and API keys.

Setup must run on the platform origin (`YOAL_PLATFORM_ORIGIN`): sign-in cookies, CSRF checks and
passkeys are bound to it. Opening `/setup` on another host (for example the server's IP) shows a
link to the right address. Once an owner exists the token is dead: `/setup` sends visitors to
`/login`.

**Signing in later.** Use your email and password, then your passkey or authenticator code (the
login page asks for the code straight after the password when an app is set up). A passkey alone
also works on HTTPS. "Email me a sign-in link" sends a magic link; with no SMTP configured it is
written to the control-plane log (`journalctl -u yoal-control-plane | grep magic-link`). Anyone
can add or change a password under **Settings → Profile & sign-in**; changing it signs out every other
device. There is no public password sign-up: invitees accept with a magic link (or GitHub), then
set a password.

**Forgotten passwords.** "Forgot password?" on the login page (`/forgot-password`) emails a
single-use link that expires after 30 minutes. It needs SMTP: without it nothing is sent (reset
links are never written to the log) and the page tells the user to ask the operator. The request
answers the same whether or not the address has an account, and the mail is sent in the
background so timing doesn't tell either. Limits: one email a minute and five an hour per address
(in memory, reset by a restart), plus Better Auth's per-IP limits in production (3 requests a
minute; 5 uses a minute of `/api/auth/reset-password`). Setting the new password at
`/reset-password` signs out every session and voids the user's other reset links; it never signs
in, so an owner proves a second factor at the next sign-in as usual. Passkeys and the
authenticator app are untouched. Each reset is audited as `user.password_reset` in every
organisation the user belongs to.

Operators reset a password directly with `reset-password` (same effects, audited as the system),
for installs without email or a user who can't receive it:

```sh
cd /opt/yoal/current/repo/apps/control-plane
sudo -u yoal env YOAL_DATA_DIR=/var/lib/yoal/data /opt/yoal/runtime/bin/bun scripts/reset-password.ts you@example.com
```

It prompts for the new password (12+ characters), or reads the first line of stdin.

**Recovering an install whose owner can't sign in** (lost passkey, authenticator and backup codes):
add another owner straight to the database with `create-user`, then sign in as them with that
email and password and enrol a new factor. On installer-built releases the script is in the release's source copy:

```sh
cd /opt/yoal/current/repo/apps/control-plane
sudo -u yoal env YOAL_DATA_DIR=/var/lib/yoal/data /opt/yoal/runtime/bin/bun scripts/create-user.ts \
  you@example.com "Your Name" --org <org-slug> --role owner --platform-admin
```

The script prompts for the password (12+ characters).

### 3.6 Telemetry store (ClickHouse, optional)

Traffic, database and storage telemetry (48 h of 1-minute rollups, 90 d of 1-hour rollups) lives
in a small ClickHouse server on the control-plane host. Daily Parquet partitions still go to R2
(§6).

**It is optional and off by default (D101)**, because it is the heaviest piece of a Yoal host
(~240 MB download, ~750 MB on disk, 300–800 MB of RAM). Without it everything else works; traffic
charts, the database/storage stats tabs and Dashboards say the store is not installed. Ways to
add or remove it:

- **System → Charts & metrics** (platform owner): *Install ClickHouse*, *Remove* (keeps the data for a
  reinstall) or *Remove and delete data*. The control plane drops a request for the root helper
  (§4.3, action `telemetry`), which installs or removes it and restarts the control plane.
- **CLI on the server:** `sudo yoal-platform-config telemetry on`, `… telemetry off`, or
  `… telemetry off --purge`.
- **Installer:** the Yes / No prompt after the domain questions, or `--clickhouse` (§3.3).

`yoal-update-self` only maintains an installed store (version bumps, config); it never installs
one. If an installed ClickHouse is down, the dashboard says so and nothing else is affected: the
control-plane units `Wants=` it but do not require it.

| | |
|---|---|
| Unit | `yoal-clickhouse.service`, user `yoal-clickhouse` (system user, no login, no home) |
| Version | ClickHouse 26.8.34.13 LTS, the official static build, pinned with its sha512 in `scripts/systemd/clickhouse.ts` |
| Listens | HTTP on `127.0.0.1:18123` only. No native TCP (`9000` belongs to object storage), MySQL, PostgreSQL, interserver or gRPC ports |
| Files | binary `/opt/yoal/clickhouse/<version>/clickhouse`, config `/etc/yoal/clickhouse/config.xml` + `users.xml`, data `/var/lib/yoal/clickhouse` |
| Logs | stderr at `warning` level, so `journalctl -u yoal-clickhouse`. System log tables (`query_log`, `part_log`, `trace_log`, `metric_log`, `text_log`, …) are disabled |
| Memory | `max_server_memory_usage` 768 MiB by default (`YOAL_CLICKHOUSE_MEMORY_MB`) under the unit's `MemoryMax` at 4/3 of it (`1G`); writer queries 2/3 (512 MiB), reader queries and merges 1/3 (256 MiB); mark cache 64 MiB, no uncompressed cache. Past the ceiling every query and insert fails with `MEMORY_LIMIT_EXCEEDED` and the dashboard shows telemetry unavailable: raise it, or press Restart, in System → Charts & metrics |
| CPU | 2 threads per query, 20 concurrent queries, 2 merge threads; `CPUWeight=50`/`IOWeight=50` so workloads win under contention |
| Disk | The binary is about 750 MB. An upgrade needs about 1.3 GB free under `/opt/yoal` while it downloads (218 MB archive) and extracts |

**Users** (`users.xml`; there is no `default` user, and both users can only connect from
`127.0.0.1`/`::1`):

- `yoal` (writer): all privileges on database `yoal`, `SELECT` on `system.parts`, `disks`,
  `merges`, `mutations`, `metrics` and `asynchronous_metrics`, temporary tables, and nothing else.
  It cannot manage users.
- `yoal_reader` (dashboard SQL): `SELECT` on `yoal.*` only, profile `readonly` with
  `readonly=2`. It can set per-query output settings (for example
  `output_format_json_quote_64bit_integers`), but profile constraints cap
  `max_execution_time` 30 s, `max_memory_usage` 256 MiB (1/3 of the ceiling), `max_result_rows` 100 000 (results
  past that are cut off, `result_overflow_mode=break`), `max_rows_to_read` 500 M,
  `max_bytes_to_read` 20 GiB and `max_threads` 2. `readonly` cannot be changed. Reads use
  `final=1`, so ReplacingMergeTree tables are deduplicated without writing `FINAL`.

**Install and updates.** The installer runs it as its own step. On existing installs, the
release's `converge` hook (§4.1, *Host convergence*) keeps it current on every update, using the
pin and config of the release being installed (control-plane hosts only: those with
`/etc/yoal/yoal.env`). A rollback never moves it to an older pin. Each run is idempotent. It downloads the
archive only when the pinned binary is missing, verifies the sha512, and checks that the binary
runs. It then rewrites the config and unit only when they changed, restarts only on a change, and
waits up to 60 s for `/ping`. If a new version does not come up, the previous unit is put back.
Older version directories are deleted only once the new one serves. Every failure (no network,
hash mismatch, low disk, server not answering) is a warning: neither the install nor the update
fails because of it.

Because `/etc/yoal` is `0750 root:yoal`, the server never reads it: systemd passes
`config.xml` and `users.xml` in as credentials (`LoadCredential=`), and the server runs with
`--config-file=%d/config.xml`. Edit nothing in `/etc/yoal/clickhouse` by hand; the next run
overwrites it.

On a host installed before the Yoal rename, the installer and updater stop and remove the old
`skiff-clickhouse.service` before starting the new one. That service owns the same loopback port,
so leaving it running would make `/ping` answer (from the old server) while the control plane
authenticates as `yoal` against a server that only knows `skiff` — reported as
`yoal: Authentication failed`. Its data stays in `/var/lib/skiff/clickhouse`; hot telemetry is not
migrated.

A host converted by hand can leave two more things behind, and either one is a restart loop whose
only clue is the unit's journal:

- `config.xml` still points at `/var/lib/skiff/clickhouse`, which is outside the unit's
  `ReadWritePaths`, so ClickHouse dies with
  `filesystem error: in create_directories: Read-only file system ["/var/lib/skiff/clickhouse"]`.
- The store under `/var/lib/yoal/clickhouse` is still owned by `skiff-clickhouse` (or by `root`),
  so ClickHouse dies with `Permission denied` on `data/system/…` or a `store/` directory.

Any install or update, or `sudo yoal-platform-config telemetry on`, regenerates `config.xml` from
the current paths and takes ownership of the store for `yoal-clickhouse`. If the writer password in
`yoal.env` changed, the control plane has to be restarted to read it; the command above does that
once the server answers.

```sh
systemctl status yoal-clickhouse --no-pager
journalctl -u yoal-clickhouse -n 100
curl -s 127.0.0.1:18123/ping                      # Ok.

# Query as the reader (the password is in /etc/yoal/yoal.env)
P=$(sudo sed -n 's/^YOAL_CLICKHOUSE_READER_PASSWORD=//p' /etc/yoal/yoal.env)
curl -s --user "yoal_reader:$P" 'http://127.0.0.1:18123/?query=SELECT+1'

# Disk used per table needs the writer (only it may read system.parts)
W=$(sudo sed -n 's/^YOAL_CLICKHOUSE_PASSWORD=//p' /etc/yoal/yoal.env)
curl -s --user "yoal:$W" http://127.0.0.1:18123/ \
  --data-binary "SELECT table, formatReadableSize(sum(bytes_on_disk)) FROM system.parts WHERE database = 'yoal' AND active GROUP BY table"
```

**Reset.** Hot telemetry is not backed up and can be rebuilt from nothing: deleting it loses only
the last 90 days of charts (older data is in the R2 Parquet archive, if R2 is configured). The
control plane recreates its tables on the next start.

```sh
sudo systemctl stop yoal-control-plane yoal-clickhouse
sudo rm -rf /var/lib/yoal/clickhouse
sudo yoal-platform-config telemetry on        # recreates the directory and starts ClickHouse
# or, without updating: sudo install -d -m 0750 -o yoal-clickhouse -g yoal-clickhouse /var/lib/yoal/clickhouse
#   && sudo systemctl start yoal-clickhouse yoal-control-plane
```

**Local development.** `bun run dev:clickhouse` runs the same config against
`apps/control-plane/.data/clickhouse` with the dev passwords `yoal-dev` / `yoal-dev-reader`.
The dev control plane connects to it without any env vars once that directory exists, and runs
without telemetry otherwise, like a default host. It needs `clickhouse`
on `PATH` (`brew install --cask clickhouse`, or `curl https://clickhouse.com/ | sh`).
`--background` detaches (log and pid in that directory), `--stop` stops it and `--reset` deletes
the dev data.

### 3.7 Domains (System → Web address & HTTPS)

Domains are optional at install time (D105). Without them:

- the dashboard, API and MCP are at `http://<server-ip>`;
- sites are at `http://<slug>.<ip-with-dashes>.sslip.io`. [sslip.io](https://sslip.io) is a public
  wildcard DNS service that answers `anything.203-0-113-7.sslip.io` with `203.0.113.7`, so no
  records are needed. Some routers block DNS answers with private addresses ("rebinding
  protection"); on a LAN, use your own domain instead;
- everything is plain HTTP. Owners sign in with a password and an authenticator app (passkeys need
  HTTPS). Password-protected sites and share links need HTTPS and do not work yet.

**System → Web address & HTTPS** (owner-only, like §4.3) changes the dashboard address, the sites domain and
HTTPS later:

1. Create the records first: an A record for the dashboard host and a wildcard `*.<domain>` A
   record, both pointing at the server. **Check DNS** looks them up on public resolvers.
2. HTTPS needs real domains for both, a Let's Encrypt email, and a Cloudflare API token with
   **Zone → Zone → Read** and **Zone → DNS → Edit** on the sites domain (the page links to a
   pre-filled Cloudflare token form) (the wildcard certificate is issued over DNS-01).
3. **Apply** refuses a dashboard name that does not resolve (nobody could reach the dashboard
   afterwards), asks for confirmation when it resolves elsewhere (fine behind a proxy), and, when
   the dashboard address changes, requires the owner to have an authenticator app: passkeys are
   bound to the address they were made on and stop working after the move.
4. `yoal-platform-config` rewrites `yoal.env` and the edge agent's `agent.env` together, saves
   the token to `/etc/yoal/cloudflare.token`, restarts the control plane and the agent, and waits
   for the new address to answer through Caddy on this host (90 s, or 4 min with HTTPS while the
   certificate is issued). If it doesn't, both files go back and both services restart on the old
   address (`reverted`).
5. On boot the control plane rewrites stored preview and storage hostnames to the new sites domain
   and bumps desired state, so every node pulls the new routes. Custom domains are unaffected.

After a dashboard move, everyone signs in again at the new address (sessions are per host), passkeys
must be added again, and `yoal login --url <new>` / MCP clients need re-authorising. API keys keep
working. The edge agent reaches the control plane on `/run/yoal/control.sock`
(`YOAL_CONTROL_SOCKET`), so it never depends on the old or new public name while it switches.

**Worker nodes** keep the control URL they joined with. After moving the dashboard, set
`YOAL_CONTROL_URL=<new origin>` in each worker's `/etc/yoal/agent.env` and run
`sudo systemctl restart yoal-agent`.

**Recovering from a bad change** (for example DNS removed later): on the server,

```sh
sudo yoal-platform-config domains --platform-host <server-ip>             # back to http://<ip> + sslip.io
sudo yoal-platform-config domains --platform-host control.example.com --content-domain example.com \
  --acme-email ops@example.com --cloudflare-token-file /path/to/token      # or straight to HTTPS
```

It runs the same apply-and-verify-or-revert flow as the dashboard.

### 3.8 Email (Email → Mail server)

Email needs a node that can deliver mail directly (EMAIL.md §2). On the chosen node, before picking
it in Email → Mail server:

1. **Port 25 out.** On Scaleway, tick *Enable SMTP* on the instance's security group (needs a
   verified account). Check: `timeout 8 bash -c '</dev/tcp/gmail-smtp-in.l.google.com/25' && echo ok`.
2. **Ports in.** Open 25, 465 and 587 in the host and provider firewalls.
3. **Reverse DNS.** Set the PTR of the node's IPv4 to `mx1.<mail domain>` in the provider console.
   Yoal creates the A record; `dig +short -x <ip>` must answer `mx1.<mail domain>.`.
4. **Blocklists.** Check the IP at Spamhaus, and enrol it in Google Postmaster Tools and Microsoft SNDS/JMRP
   (point complaint reports at `fbl@bounces.<mail domain>`).

Then pick the node in Email → Mail server. Its agent starts `yoal-mail.service` through the helper;
Yoal publishes `mx1.`/`mx.`/`smtp.` A records, `_spf.` and the `bounces.` MX and SPF through
Cloudflare (or lists them to copy), and Caddy obtains the `smtp.` certificate, after which
submission on 587/465 comes up. `journalctl -u yoal-mail` shows the MTA; the spool is
`/var/lib/yoal/mail` and survives restarts. New orgs start in the sandbox (D119); move an org out
in Email → Mail server.

Once a domain receives mail, the agent also starts the spam filter, `yoal-mail-filter.service` (rspamd,
EMAIL.md §6.2). The first start pulls its image from Docker Hub. `journalctl -u yoal-mail-filter` shows
it, and `yoal-mail`'s journal says when it stops or starts answering; mail arrives either way.

### 3.9 HA profile and movable platform dependencies

The `ha` profile is an assertion that nothing the request path or a failover needs lives on one
node (HA-PLAN H28). It is off by default, and turning it on is refusal-first. The same data is on
**System → High availability** and `GET /api/v1/ha/profile`. `yoal ha init|preflight` (W14,
§3.11) are the guided path on top of these.

1. **External platform object store.** `YOAL_OBJECT_STORE` must not be `local`. Choose R2/S3,
   Azure Blob or GCS in **System → High availability → Store and steering** (D270, §4.3.1). The
   helper tests the new store before it writes anything, can copy every existing object across
   (on by default; nothing is deleted from the old store), and restarts the control plane. The
   store holds releases, uploads, Litestream replicas and backups; a local store loses all of
   them with the control host.
2. **Registry blobs off the node.** System → Image registry → Storage → **The platform object store**
   (or an external S3 endpoint). Blobs then live under `/zot` in the platform bucket, and the
   registry can move to another node without copying data. Azure/GCS platform stores cannot back
   zot directly; use an external S3 endpoint for the registry in that case. A managed Yoal storage
   instance (RustFS) is still one node and is refused by the `ha` preflight.
   **Existing blobs are not copied by the switch.** Images pushed before it are only in the old
   backend: re-push them (or copy the bucket) before moving the registry, and confirm a pull of an
   old digest afterwards.
3. **Agents spool telemetry to disk.** Every agent keeps buckets in a bounded spool under
   `<YOAL_DATA_DIR>/telemetry-spool` when the control plane is unreachable. The defaults are 5,000
   buckets and 32 MiB; raise them in **System → Environment → Values → Nodes** (spool buckets / spool bytes,
   §4.3.1) on nodes that must ride out long outages. Past the bound
   the oldest minutes are dropped and shaded on the traffic chart as a gap; the spool counters are
   on `/metrics` (`yoal_agent_telemetry_spool_*`). Update every agent to this release: an older
   agent has only the in-memory buffer.
4. **Identity and mail are movable.** Both stay on one node by design, but the node is a setting,
   never a hostname. System → High availability → **Identity** and **Mail** list capable nodes;
   the API is `PATCH /api/v1/ha/placement` with `{ "identityNode": "nod_…" }` or
   `{ "mailNode": "nod_…" }` (`null` clears the pin).

Moving identity, in order:

1. Join a node whose agent declares `identity` and make sure its clock is in sync.
2. Stop writes that create pool users (there is no maintenance mode; the pin changes desired state
   immediately).
3. The identity process owns one SQLite file, currently **not** replicated. Copy it (or restore its
   Litestream backup) to the target's identity data directory; the per-pool signing keys live in the
   control-plane ring, so tokens stay valid on the new node.
4. Move the pin in System → High availability (or the API above). Desired state removes
   `identity` from the old node and renders it on the new one; `auth.<content domain>` follows
   through the edge with no DNS change.
5. Confirm hosted sign-in and `/.well-known/openid-configuration` on the new node before deleting
   the old copy. This is a move with a short outage, not a live migration; per-pool replicas remain
   deferred (IAM.md §11.2).

Moving mail: choose the target in System → High availability or System → Mail server.
The target must advertise `mail` and have a public IPv4 for the PTR (OPS §3.8). The outbox is only
deleted after the mail node has spooled a message, so queued mail stays on the control plane and is
claimed by the new node; messages already in `/var/lib/yoal/mail` on the old node are not moved and
should be allowed to drain first.

### 3.10 Attachment endpoints and the install CA

With `YOAL_FEATURE_ENDPOINTS_GATEWAY=1` (and `SERVICE_ENDPOINTS`, on by default), an app reaches each
attached database through a stable loopback endpoint on its own node: `127.0.0.1:<port>` for a
process app, `db-<id>:<port>` for a container (the node's forwarder also listens on the gateway of the
organisation's container network). Primary and pooled ports come from `endpoints.portMin`–`portMax` (21000–21999), read
ports from 23000–23999. A promotion re-points the endpoint and changes no app's environment.

**Which apps use the endpoints.** Only an app whose own deploy, attach or migration ran with the
flag on and with every node holding a copy advertising `endpoints-gateway`
(`workloads.endpoints_gateway`, migration 0133). Turning the flag on, upgrading an agent, a
neighbour deploying, or a replica being added, removed or promoted never moves another app or
restarts it. Such an app has its read endpoint (`<P>_READ_URL`, pointing at the primary until a
replica serves reads) from that deploy on, so replicas coming and going change nothing in its
environment. `<P>_READ_POOL_URL` is not offered: replicas have no pooler.

**Containers on organisation networks (D522).** With `ORG_NETWORKS` on, each organisation has its own
Podman network whose subnet Podman picks, so the control plane never sends an address. It names the
networks; the node looks up their gateways, listens there, and says in its heartbeat which networks it
serves (`nodes.gateway_networks_json`). Until a network is on that list, a container next to its
database keeps the direct route (`db-<id>:5432`), and a container on another node is not started
without its gateway. When the report arrives the app restarts once with its new port; when a node says
it no longer serves the network, the app goes back the same way. A node that is silent, or whose helper
does not answer, changes nothing. An endpoint listens only on its own organisation's gateway, and the
endpoint guard (`nft list table inet yoal-endpoints`) drops these ports from every other bridge.

This needs an agent with `endpoints-gateway-networks`, helper included. Order does not matter: with an
older agent, containers use the direct route. With HA on, `yoal doctor` names compute nodes without it; an
app's own variables always show which route it has. If ufw is
active, the helper adds an allow rule per network for the endpoint ports; another firewall with a
default-drop input chain needs one by hand (container subnet to its gateway, TCP 21000–21999 and
23000–23999).

**Moving every app at once.**

```sh
yoal ha migrate attachments                       # dry run: which apps would move, and which cannot
yoal ha migrate attachments --project shop        # one app
yoal ha migrate attachments --apply               # move them now; each restarts once
```

REST: `GET /api/v1/ha/attachments/migrate` (dry run), `POST /api/v1/ha/attachments/migrate` with
`{ "apply": true, "projects": ["shop"] }`. A platform operator can run the dry run; `--apply` needs
a platform admin (the admin-only check other platform writes use, so by default a dashboard session:
an API key gets `403`). In the dashboard that is **System → High availability → Move apps to their
endpoints**: the dry run first, then type `move` to apply. An app the upgrade put on the gateway keeps exactly the variables it had,
and gains its read URL on its own next deploy. A `blocked` app names the node whose agent lacks the
gateway: update that agent (§4.1.2) and run it again. Each move is audited as
`ha.migrate-attachments`.

#### Runbook: an app cannot reach its database

1. `yoal ha attachments` (MCP `get_attachment_endpoints`, `GET /api/v1/ha/attachments`) lists, per
   app, database and node holding a copy: the mode, host and port, pooled and read ports, and the
   node the connection lands on.
   - `none`: the copy has no URL. It is a container on another node than its database without the
     gateway (the flag is off, or the app has not deployed since it was turned on). Run
     `yoal ha migrate attachments --project <app> --apply`, or redeploy it.
   - `direct`: the copy is on the database's node and connects to its port directly. Check the
     database itself (`yoal db info <name>`).
   - `endpoint` or `gateway`: the port is a listener the agent owns on that node. Continue below.
2. On the node, `ss -ltnp | grep <port>` must show `yoal-agent` on `127.0.0.1` (and, for a
   container, on the gateway address). If it is missing, `journalctl -u yoal-agent | grep -i endpoint`
   shows a bind failure (another process holds the port) or a forwarder error. `EADDRNOTAVAIL` on a
   gateway address is normal while no container of that organisation runs: Podman removes the bridge
   with its last container, and the listener retries twice a second.
3. `nc -zv 127.0.0.1 <port>` from the node. A connection that opens and closes at once means the
   upstream refused it: on the database's node, `ss -ltnp` must show the provider listener on the
   overlay address, and `wg show` a recent handshake with the consumer node.
4. A TLS error in the agent log (`unknown CA`, `certificate expired`, `bad certificate`) points at
   the install CA: `yoal ha ca` must show a live leaf for every node. A node without one asks again
   on every heartbeat; a node whose leaf was revoked (removed and re-joined) gets a new one on its
   next heartbeat.
5. After a promotion the endpoint's `version` bumps and the forwarder cuts the sessions still on the
   old primary; apps reconnect.

#### Runbook: CA rotation

The install CA signs a 90-day certificate (a leaf) for every node; nodes renew theirs at two-thirds
of its life. Endpoint mTLS between nodes trusts the CA, not individual nodes. Rotate the CA when its
key may be exposed (a leaked copy of the control plane's database together with the master key), or
before it expires (`yoal ha ca` shows the date; it is valid for 10 years). `yoal ha ca` and
`yoal ha status` show the CA only while the gateway flag is on.

1. `yoal ha ca`: note the active fingerprint, and that every node holds a live leaf.
2. **System → High availability → Install CA**, type `rotate` (or `yoal ha ca rotate`,
   `POST /api/v1/ha/ca/rotate`; a platform admin, by default from a dashboard session: an API key
   gets `403`). The dashboard keeps the button off while any node is on the previous CA. A new CA signs from now. The old one becomes `previous` and stays
   in every node's trust bundle, so no endpoint loses mTLS. Audited as `ha.ca.rotate`.
3. Each node moves to the new CA when it next renews, within 60 days. There is no command to force a
   node to renew early.
4. A second rotation is refused (`409`) while `yoal ha ca` says nodes still hold leaves the
   previous CA signed: it would drop that CA from the bundle, and those nodes would lose mTLS with
   every peer until they renew. Wait until the count is 0.

**Turning the gateway off.** Set `YOAL_FEATURE_ENDPOINTS_GATEWAY=0` and restart the control plane.
A container on another node than its database loses its URL until it is redeployed, which places it
next to the database; same-node apps return to the database's own port, which restarts each once.


### 3.11 Turning HA on and off: `ha init`, preflight, doctor, drills (W14)

The five commands of HA-PLAN §8. Every check has one shape everywhere (`HaCheck`: id, status, the
evidence, the exact fix), in the CLI, `GET /api/v1/ha/preflight`, `GET /api/v1/ha/doctor` and MCP
`get_ha_checks`.

**Install.** First machine: `install.sh --profile ha --zone <z> --object-store azure://<container>`
(or `s3://`, `gcs://`). `--profile` writes the profile's `YOAL_FEATURE_*` lines into
`/etc/yoal/yoal.env` (the same lines `yoal ha init` prints; there is no other flag store).
`--object-store` keys come only from the environment or `--object-store-credentials-file`; Azure and
GCS also write their `OBJECT_STORE_*` flag. Other machines: `node.sh --token-file <f|-> --zone <z>
--roles ingress,compute,data,control`; the zone and roles go with the join (a zone other nodes use
keeps their region).

**Turn it on.**

1. `yoal ha init --profile ha [--steering external-lb]`. Read the plan. If it lists `yoal.env` lines
   to change, put them in `yoal.env` on **every** control-plane host and restart each control plane.
   `flags-consistent` compares the hosts: each standby reports its running flags through its agent
   (local `/readyz`, socket only), and a host that does not report yet is a warning.
2. Re-run. It refuses, with every reason, until the flags match and every check the profile requires
   is `pass` or `warn`. A `skip` on a required check also refuses: an unmeasured clock, an unprobed
   arbiter or an unmeasured link is not a pass.
3. Apply (a platform admin signed in to the dashboard; an API key gets 403). One cluster-config write
   sets `ha.profile`, `ha.applied`, `steering`, `failover.enabled: true` and `replicas.spread: zone`,
   audited `ha.init`. `ha.applied` keeps each setting's value from before the first profile.

**Turn it off.** `yoal ha init --profile single`. It is refused while `ha-dependents` fails: a sync or
armed database, a gateway attachment, an enrolled control standby or a node outside region
`default`; each refusal carries its own way back. A steering driver that writes nothing at a
provider (`external-lb`) does not block it, because the same write puts `direct` back; one that does
(`vip`, `dns-failover`, `webhook`, and anything stacked) blocks until you set `direct` and withdraw
the keepalived VIP or DNS records by hand. The `=0` lines are printed only once `ha-dependents`
passes. Set them (keep any flag you had before
`ha init`; flags in env cannot tell who set them), restart, then apply: only the recorded settings
are restored.

**Checks that read state you can fix outside Yoal.**

| Check | Evidence | Fix |
|---|---|---|
| `clocks` | each heartbeat carries `x-yoal-agent-time`; skew includes transit. Warn > 2.5 s, fail > 5 s (the lease tolerance) | NTP on the node (`timedatectl set-ntp true`) |
| `overlay-links` | WireGuard handshake age (≤ 180 s) on the managed overlay; `node_links` samples (≤ 5 min) elsewhere | open UDP 51820 / the path; `yoal fleet links` |
| `arbiter-conditional-writes` | the W3 probe against the platform store, under `yoal/ha/preflight/`, cached 60 s | a store that honours `If-None-Match`/`If-Match` |
| `backups` | last `ok` backup to a non-local target within 48 h, or PITR `ok` | a backup target, then `yoal db backup <db>` |
| `headroom` | the scheduler's capacity: lose the largest node (fail), the largest zone (warn) | more capacity |

**Doctor.** `yoal doctor` = the running profile's checks (HA-only ones skipped on `single`) plus, per
node: heartbeat age, Caddy applied (`status` offline while heartbeating), desired-state drift
(> 120 s behind), agent version against the control plane's, data disk (warn 85 %, fail 95 %). Exit 1
on any fail.

**Fleet doctor (D440, D441).** Since D440 `yoal doctor` reads `GET /api/v1/doctor`, which adds to the
above: node drains (blocked fails), self-update and node update results, each node's edge report
(Caddy config verdict, last reload, Caddy's groups, served certificates; D442), certificate expiry
(warn 14 days, fail 3 days) and the control plane's ACME order results (D443), backup freshness per
database and relayed mesh pairs with their last probe error (D446). Checks are grouped by area, each
with a link to the page that shows it; the same report is the summary card on Fleet. On an install
that does not run HA, HA findings are warnings. `--json` prints the report; against an older control
plane the command falls back to the HA doctor. On a node, `yoal-helper check [--json]` (D445) is the
root-side preflight: Caddy unit and drop-in, Caddy's groups, data dir, disk, keepalived, pgBackRest
configs.

**Drills.** `yoal ha drill <scenario> --resource <id>`; `yoal ha drill catalogue` lists them. Rules:
the resource is always named; a destructive scenario needs its name typed back (`--confirm`); a
resource below the scenario's `minHaLevel`, or below its own declared level, is refused; lab-only
scenarios (fault verbs, `zone-offline`, `control-plane-failover`, `region-failover`) are refused with
the reason. `node-offline`/`ingress-offline` run the D235 drill on the named node (the typed name is
the control-node opt-in); `database-failover` runs the W11 drill on the named disposable copy;
`stale-generation-promote` passes only if a promotion at a wrong generation is refused with
`precondition_failed`; `release-readiness-fail`/`release-command-fail` are recorded `skipped` (no
fleet path yet). Every run is an `ha_drills` row (0134; a handed-off one points at its D235/W11 row
in `record_id`), audited `ha.drill`. `yoal ha drill --all --database main:main-copy --node … --yes`
runs only fleet, non-destructive, untyped scenarios against what you name, one at a time.

### 3.12 Regions and region promotion (HA-PLAN H26, W13)

`YOAL_FEATURE_REGIONS=1` (off by default; set it on every control-plane host). A region groups zones
(`nodes.region`, migration 0132; every existing node is in `default`). Rules the control plane
enforces whatever the flag says, because a stored region is geography:

- a zone is in exactly one region (`zoneRegionIssue` on every node update);
- `sync` only inside the primary's region: a cross-region `sync` replica, a `sync` durability with
  only cross-region replicas, and any sync-set change to a cross-region target are refused;
- a replica outside the primary's region is never an automatic candidate: member desired state is
  rendered per node without the W11 policy for such a node, and the controller's choice, its lease
  gate and the fence stage refuse it.

`spread: region` (cluster `replicas.spread`, project `placementSpec`, app `placement.spread`) is
placed as `zone` while the flag is off. A database's `standby_region` places an async replica there
in the same transaction as the write; clearing it keeps the replica. The `replica_lag` alert of a
standby-region replica is titled **Standby region replica lag** and states the RPO.

**Downgrade.** Once a non-default region or `spread: region` is stored, a pre-Wave-5 control plane
cannot parse the cluster config or project placement. Put the values back before downgrading.

**Steering.** With the flag on and ingress in more than one region, every driver's node set is the
active region's ingress (falling back to every other region's while the active one has none
online). The active region is the target of the last region promotion whose steering step finished,
else the edge's region. The intended R1 shape is `steering: { driver: dns-failover, stacked:
[external-lb] }`. `dns-failover` publishes node addresses, not a regional balancer's.

#### Runbook: promote a region

Prerequisites: a control-plane standby enrolled in the surviving region (§ `yoal ha control enrol`),
each database to move has a replica there (`yoal db update <db> --standby-region <region>`), and an
online ingress node there. `yoal ha region` shows all three.

**Warning: nothing stops two writable primaries across regions yet.** Until database nodes fence
themselves (W11 self-fencing), a region A cut off from B and from the arbiter keeps running: its
leases lapse (nobody renews them), the promotion goes ahead without break glass, and A's Postgres
primaries keep accepting writes from any client that still reaches them. Those writes are lost when
A's primaries are rebuilt as replicas. A lapsed lease proves only that A stopped renewing, not that
A stopped. With no database arbiter there is no database lease at all, so the lease check proves
nothing. **Stop or isolate A's database nodes (instances off, or their network cut at the provider)
before promoting, or straight after if they cannot be reached first.**

1. Decide. Region A is lost when its nodes, its control plane and its database primaries have been
   unreachable for longer than you will wait. Reads already serve from B if steering fell back.
2. Point the CLI (or a dashboard session) at the control plane **in region B** and show the plan:
   `yoal ha region promote <B>`. It lists the control-plane step (epoch), each database (its
   primary generation and replica lag: the RPO you accept), steering, any blocker, and any lease A
   still holds. Nothing is stored.
3. Confirm with the region typed back and the hash:
   `yoal ha region promote <B> --confirm <B> --plan-hash <hash> --accept-data-loss --reason "<why>"`.
   Needs a platform admin, by default a dashboard session (`POST /api/v1/ha/regions/<B>/promote`);
   audited as `ha.region.promote`. A moved generation returns 412: show the plan again.
4. If A still holds a valid control-plane or database lease (holder is not the node being promoted,
   not expired at the arbiter's clock), the promotion is refused (409). With REGIONS on, the control
   plane stops renewing a lease on behalf of a primary whose node is `offline` (a draining or pending
   node keeps its renewal), or of a database an open promotion moves, so a lost region's leases lapse
   within one TTL. A lapsed lease is not proof A is stopped (see the warning above). Wait, or, **only once A is known to be stopped**
   (instances off, or its network cut at the provider), add `--break-glass`. It is stored on the
   record (`region_promotions.break_glass`, migration 0136) and in the audit row. Each database step
   re-checks its lease at its planned generation on whichever runner reaches it, and stops the run if
   a lease went live again, unless break glass is recorded. An open sync-set change is a blocker;
   a standby replica outside the synchronous set is shown as committed-data loss.
   Node region changes are refused while a node holds database members or `spread: region` copies,
   or while a promotion is open (`--force`, admin, audited).
5. Order: this standby promotes itself (W9 CAS at the planned epoch); the record
   (`region_promotions`, `region_promotion_steps`) is written under the new epoch; each database is
   promoted through the W10 path at its planned generation, standby-region databases first, one at
   a time; then steering moves the active region. The 5 s control-plane tick advances it as each
   database finishes. Follow it with `yoal ha region` or System → High availability → Regions.
6. A promoted database's `standby_region` becomes A, so a promotion back plans it first and the
   `regions` preflight asks for a replica in A.
7. A failed step stops the run (`stage: failed`, `error: <step>: <reason>`); nothing is rolled
   back. Fix the cause, show a new plan and confirm it: databases already promoted are no longer in
   it. A crashed runner is taken over by another control plane once its 60 s runner lease expires
   (`attempt` increments); each step is idempotent at its fenced generation.
8. After: point DNS or balancers that Yoal does not drive at B's ingress (the steering step's
   message lists them for `direct`); when A returns, do not re-add it as primary. Its old database
   primaries are not stopped by Yoal and may have accepted writes B never saw: keep them stopped or
   isolated, then rebuild them as replicas (`yoal db replicas add`).

## 4. Upgrade

Re-run the bootstrap with `--upgrade` (or just re-run it; it reuses `/etc/yoal` and the data
directory). It builds a new immutable release, snapshots SQLite, swaps the `current` symlink,
restarts the services, bumps the desired-state watermark and health-checks the platform. A failed
health check restores the previous release automatically.

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo env \
  YOAL_REF=v1.2.3 sh -s -- --upgrade --yes \
  --platform-host control.example.com --content-domain example.com \
  --acme-email ops@example.com
```

The installer is the updater. On an existing install it:

1. Writes a sealed pre-upgrade bundle to `/var/lib/yoal/backups/upgrade-<UTC>-v<version>/`
   (control SQLite, `.env`, `AGENT.env`, master key and platform settings), whenever `yoal.db`
   exists (with or without `--upgrade`). Settings not given as flags are kept from the existing
   `yoal.env`.
2. Builds the new release on the host from the source tarball while the old one keeps
   serving, then atomically repoints `/opt/yoal/current` (the outgoing release becomes
   `previous`). Signature verification against the signed release bundle is not wired into the
   installer yet.
3. Rewrites the units and restarts the helper, then the control plane. Forward-only migrations
   run on control-plane start; the explicit migrator is available for restores. The dashboard and
   API are down for that restart. Caddy is not stopped: the installer only reloads it if the
   bootstrap Caddyfile changed (or restarts it once to add the `yoal` group), so sites keep
   serving.
4. Restarts the agent (and a running studio or mail unit) on the new binary.
5. Waits for `control.sock` and `/readyz`, then for the public platform URL. On failure it stops
   the control plane and agent, restores the pre-upgrade SQLite snapshot, repoints `current` at
   the previous release, starts them again, and exits non-zero. This matters because migrations
   are forward-only: code rollback alone is not enough if the schema moved.

Rollback manually if needed:

```sh
readlink -f /opt/yoal/current
sudo ln -sfn /opt/yoal/releases/<previous-version> /opt/yoal/current
sudo systemctl restart caddy yoal-control-plane yoal-agent
```

The installer does not prune release directories; the self-updater does, keeping `current` and
`previous` after each successful update. The installer keeps the last three pre-upgrade bundles
in `/var/lib/yoal/backups`; a failed upgrade's bundle stays there for inspection.

Policy: nothing updates on its own. The dashboard flags a newer version to platform admins (the
shell badge and System → Updates, which says whether it is a patch, minor or major bump), and an
admin applies it from System → Updates or with `yoal-update-self`. There is no scheduled or
automatic install, for patch releases either. Never upgrade across a database backup window
without confirming Litestream is current.

### 4.1 Self-update from GitHub

```sh
sudo yoal-update-self                     # automatic: signed release if published, else source
sudo yoal-update-self --source download   # signed release only; never builds on the host
sudo yoal-update-self --source build      # build the configured ref from source only
sudo yoal-update-self channel             # this host's release channel (canary or stable)
sudo yoal-update-self channel stable      # follow promoted releases only; remembered
sudo yoal-update-self --channel canary    # switch back and update in one go
sudo yoal-update-self check               # running vs latest version; changes nothing
sudo yoal-update-self plan                # preflight without changing anything (disk, target, migrations)
sudo yoal-update-self --dry-run           # show the release and the plan
sudo yoal-update-self status              # current / previous / last switch / recorded failures
sudo yoal-update-self rollback            # back to previous; run again to undo the rollback
sudo yoal-update-self recover             # resolve an interrupted update now (also automatic)
```

Or use **System → Updates** in the dashboard (platform owners and admins only).

After the new version is serving, platform admins get a **What’s new** notice listing every tracked
change between the version they last reviewed and the release now running. Changes that need a
decision (today the opt-in anonymous usage ping) stay pending until someone chooses Enable or Keep
it off; see [WHATS-NEW.md](./WHATS-NEW.md).

The goal is an updater that cannot leave the host broken and cannot block its own future: a bad
release, a crash mid-update, a power cut or a bug in the updater itself all end with the last
committed release serving and the next release still installable. The design and the research
behind it are in [`reports/Failsafe self update architecture.md`](../reports/Failsafe%20self%20update%20architecture.md).

**Versioning.** The platform version is the repository-root [`VERSION`](../VERSION) file, a
[semantic version](https://semver.org) such as `1.4.0` or `1.5.0-rc.1`. To ship an update, bump
it on `main`. The updater reads `VERSION` at the exact commit it would build, and installs it
only when that version is **newer by semver precedence** than the running release (so
`0.10.0 > 0.9.0` and `1.0.0-rc.2 < 1.0.0`). Commits that do not bump `VERSION` are never
installed, and it never downgrades. Use `rollback` to go back, or `--force` to rebuild or
deliberately downgrade.

Bumping is mostly automatic. `bun install` sets `core.hooksPath` to `.githooks`, and its
`pre-commit` hook (`scripts/version.ts auto`) patch-bumps `VERSION` in the first commit after a
release that changes shipped code. Later commits in the same batch keep that version. Commits that
touch only docs, tests, CI or the separately versioned CLI never bump. Minor and major bumps are
always manual: run `bun run version:minor` or `bun run version:major` in the commit that adds
the feature or breaking change, and the hook then leaves it alone. Use `bun run version:show`
to see what is released and what is pending. To skip the hook, use `git commit --no-verify` or
`YOAL_NO_VERSION_BUMP=1`. The hook compares against your local `origin/main`, so `git fetch`
before a batch. The build bakes `VERSION` in, so the dashboard always shows the version
of the code that is actually running.

The same hooks path has a `pre-push` hook that runs a GitGuardian secret scan
(`ggshield secret scan pre-push`) over the commits being pushed and blocks the push if it finds
a secret. Set it up once with `brew install ggshield` (or `pipx install ggshield`) and
`ggshield auth login`. Without ggshield installed the hook warns and lets the push through. To
skip it, use `git push --no-verify` or `YOAL_NO_SECRET_SCAN=1`. If a finding is a false
positive, `ggshield secret ignore --last-found` records it in `.gitguardian.yaml`.

**Releases are built and signed in CI, never on the host.** Every push to `main` whose `VERSION`
has no release yet runs [`.github/workflows/publish.yml`](../.github/workflows/publish.yml):
a gate on CI's "Test and type-check" job for the same commit (the tests are not run twice), one
linux/amd64 build (Yoal ships no arm64 builds), the stage-0 updater compiled
with `bun build --compile`, Caddy built with `caddy-dns/cloudflare`, and the release's own canary
hook run as the `yoal` user under the production systemd sandbox
([`scripts/release/ci-canary.sh`](../scripts/release/ci-canary.sh)).
Only then is `manifest.json` written and signed with Ed25519
([`scripts/release/manifest.ts`](../scripts/release/manifest.ts); the workflow refuses to
publish a signature the updater would not accept) and the GitHub release `v<VERSION>` created
with `yoal-<version>-linux-<arch>.tar.gz`, `manifest.json`, `manifest.json.sig` and
`yoal-recover.sh`. The signing key is the `YOAL_RELEASE_SIGNING_KEY` repository secret; its
public half is compiled into the updater ([`signing.ts`](../scripts/update-self/signing.ts)),
and extra trusted keys can be dropped into `/etc/yoal/updater/keys/*.pub` for rotation.

The tarball carries only what a host runs: the built control plane, the compiled agent, CLI,
helper and stage-0 updater, Caddy, the release hooks and host command scripts, the migrations,
and the production dependency tree. The docs site, the usage collector, spikes, examples, tests,
the source of compiled apps and every source map stay in CI. Compiled binaries are minified;
the docs renderers and Monaco are build-time dependencies (Vite inlines them into the
control-plane build), so the production install never contains them. Peer trees are omitted from
that install for the same reason — the peers it would materialise (Svelte, Vite, TypeScript,
drizzle-kit) are build tooling. The canary boots the pruned tree, so CI validates exactly what a
host receives.

The updater installs the newest non-draft `v<semver>` release **on the host's channel** (below)
whose manifest verifies, after checking the artifact's size and sha256 against it. It lists the
newest 100 releases, so a stable release stays in view behind up to 99 canaries. Network,
signature and checksum problems never mark a release bad; they are retried.

**Release channels (D128).** No update server is involved: GitHub Releases is the channel feed.

| Channel | Installs | How a release gets there |
|---|---|---|
| `canary` (default) | Every release: GitHub prereleases and full releases | Automatic. `publish.yml` publishes each `VERSION` bump on `main` as a signed **prerelease**. |
| `stable` | Full releases only | Manual. Run **Actions → Promote to stable** ([`promote.yml`](../.github/workflows/promote.yml)), or `gh workflow run promote.yml [-f version=0.7.4]`. |

Promotion ([`scripts/release/promote.ts`](../scripts/release/promote.ts)) takes the newest signed
canary, or the version you name. It downloads that release's manifest and verifies it against
the keys compiled into the updater, then flips the release to a full one marked Latest. Nothing
is rebuilt or re-signed, so stable hosts run exactly the bits canary hosts ran. It refuses a
release that is already stable or unsigned, and one not newer than the current stable unless
`allow_older` is ticked (stable hosts would never install it). `dry_run` only reports. The job
summary lists the canaries that stable hosts will skip. To pull a bad canary before canary
hosts take it, delete the release or turn it into a draft; promotion never sees drafts.

A host's channel lives in `/var/lib/yoal-update/channel` (`root:yoal 0640`), written only by the
updater. `--channel <name>` on `update`, `yoal-update-self channel <name>`, or the choice on
**System → Updates** changes it, and the choice is remembered. Until a host chooses,
`YOAL_UPDATE_CHANNEL` (in `yoal.env`; the installer writes `stable`, or `canary` with
`--canary`) is the default, and without that, `canary`. `check`,
`plan` and `status` show the channel. Two rules keep a switch safe:

- **No downgrade.** A canary host on 0.7.5 that switches to a stable at 0.7.3 keeps 0.7.5. It
  installs the next stable release newer than 0.7.5. The updater logs this, and the dashboard
  says so before you confirm. To go back down on purpose, use `rollback`, or
  `update --channel stable --force` (forward-only migrations may not undo cleanly).
- **Source builds follow the channel.** On `stable`, `--source build` (and `auto` when no signed
  stable release exists) builds the newest stable *tag*, never the head of `main`. A host that
  builds from source cannot skip the promotion step. On `canary` it builds the tracked branch as
  before. `--ref` still builds exactly what you name.

The signed manifest's `channel` field is legacy and ignored. Updaters older than D128 ignore
prereleases, so until the first promotion they see nothing new. **Bootstrap:** after the first
channel-aware release is published, promote it once (`gh workflow run promote.yml`). Older hosts
update to it, their stage-0 becomes channel-aware, and from then on they follow `canary` unless
told otherwise. Worker nodes (D99) need nothing: they install the control plane's own version by
tag, prerelease or not.

**Choose how to install.** The dashboard (System → Updates) and the CLI expose the same choice,
so a host can avoid running prebuilt binaries if that matters to it:

| Method | CLI | What it trusts | Trade-off |
|---|---|---|---|
| Automatic (default) | `--source auto` | The signed release when one exists, otherwise the source ref | No choice needed; follows the published channel |
| Download signed release | `--source download` (alias `artifact`) | The Ed25519-signed manifest, the artifact's SHA-256 and the release key compiled into the updater | Fast; nothing is compiled on the host. Needs a published release. |
| Build from source | `--source build` (alias `source`, or `--ref <ref>`) | GitHub and the exact commit/ref it checks out; no CI binary is executed | Slower and needs disk/CPU; useful when you do not want to trust a prebuilt artifact |

`YOAL_UPDATE_SOURCE` sets the CLI default. The dashboard writes the choice to an allowlisted
sidecar next to the update request (`request.mode`); the root updater consumes and deletes it,
with `--source` taking precedence. A request from an older control plane has no sidecar and
falls back to `auto`, which is also why the *first* update after this change still uses the
installed updater's old default: the new choice applies from the following run and from the
first CLI invocation. With `--source download`, a missing signed release is an error rather
than a silent fallback to a source build.

**Caddy is part of the release.** CI builds the pinned Caddy (`CADDY_VERSION` in
[`publish.yml`](../.github/workflows/publish.yml)) with `caddy-dns/cloudflare` and puts it at
`caddy/caddy` in the release tarball. At commit the updater validates it (`caddy version` and
`caddy list-modules`), installs it at the binary path the running unit executes, and restarts
that unit. On an installed host that is the packaged `caddy.service` running `/usr/bin/caddy`; it
keeps its config and admin socket, and the old binary is saved as
`<path>.yoal-previous` and restored if the restart or the post-update health checks fail. A
host running `yoal-caddy.service` already resolves `/opt/yoal/current/caddy/caddy`, so only
the restart is needed. On the first update to a Caddy-bearing release the updater adds the same
binary to `previous`, so a later rollback stays bootable. The release's Caddy is skipped when
`caddy/caddy` is absent (an older artifact or a source ref that predates it). If the unit executes
a package-managed path such as `/usr/bin/caddy`, the updater replaces that file (keeping
`.yoal-previous`); a distro package upgrade can overwrite it, and the next Yoal update puts the
release build back. The repository's hardened `yoal-caddy.service` (§10) runs
`/opt/yoal/current/caddy/caddy` directly and avoids that, but neither the installer nor the
updater installs it; an installed host runs the packaged `caddy.service`. As with the install
method, the updater that *installs* this feature predates it, so Caddy is managed from the
following run onward.

**From the dashboard.** The control plane is unprivileged and sandboxed, so it cannot update or
restart itself. The button drops `/var/lib/yoal/update/request`. A root path unit
(`yoal-update-self.path`) notices it and starts `yoal-update-self.service`, which deletes the
request and runs `yoal-update-self update --trigger dashboard`. The updater treats the request
purely as a trigger: it re-checks GitHub itself and never reads the request file. The chosen
install method and release channel are the exceptions, carried in the allowlisted `request.mode`
and `request.channel` sidecars. The page previews either channel (`?channel=stable`); requesting
an update with a channel other than the host's switches the host to it, even when nothing is
newer (the run records the channel and stays put). Progress goes to
`/var/lib/yoal-update/status.json` (`root:yoal 0640`), which the page polls, and the same run
appends a JSON Lines log to `/var/lib/yoal-update/update.log` (`root:yoal 0640`). The page
tails it into **Live log**. Every request is recorded in the audit log as `platform.update`.
Logs: the page, `/var/lib/yoal-update/update.log`, and `journalctl -u yoal-update-self`.

**The update, step by step** (source: [`scripts/update-self/`](../scripts/update-self)):

1. **Stage beside the running release.** The signed artifact is downloaded, verified and
   unpacked into `/opt/yoal/releases/<UTC>-<sha12>` (or built there from source). Nothing that
   serves is touched; a failed stage leaves no trace.
2. **Canary, judged by the release itself.** Stage-0 hands the new release an empty scratch
   directory and runs *that release's* hook,
   [`scripts/release/hooks.ts canary`](../scripts/release/hooks.ts), with its own Bun. The hook
   lays out the data dir (directories first, then ownership), takes a `VACUUM INTO` copy of the
   live database, and boots the release as a transient unit with the production user and
   sandbox, its own socket and no outbound side effects (SMTP, alerts, R2 and backups stripped;
   `YOAL_STANDBY=1`). It must pass `/api/setup/status`, `/login` and `/readyz`, stay up 3 s
   more, and report a verdict whose reason is the failing `/readyz` check or the crash line from
   its journal. Because the data-layout knowledge ships *in the release*, a bug in it can only
   fail the release that contains it; the next release brings its own fixed copy. (This is the
   lesson of 2026-11-05, when a bug in the installed updater's canary rejected every new
   release.) Releases from before hooks existed use stage-0's bundled copy of the same canary.
3. **Cut over with zero downtime.** The incoming release starts as
   `yoal-control-plane-standby.service` on `/run/yoal/control-standby.sock` while the primary
   keeps serving. Once it is healthy on its own socket, `/run/yoal/control.sock` (a symlink
   that Caddy, the agent, the CLI and every script use) is renamed to point at it: one atomic
   rename, new connections follow, open ones finish on the old process.
4. **Bake (opt-in).** With `--bake <seconds>` the new release serves real traffic for that long,
   probed every second through `control.sock`; the default is no wait, a single probe before
   commit. If it stops, crash-restarts or stops answering, `control.sock` is pointed back at the
   untouched primary and the standby stops: a code-only revert, no restart, no database restore,
   no lost writes.
5. **Commit.** `previous` → old release, `current` → new release, then the primary restarts on
   it while the standby keeps serving (`control.sock` is re-pointed at the standby between stop
   and start, so even a primary that unlinks the path on shutdown drops nothing). When the
   primary answers, `control.sock` points back at it, the standby drains and stops, the helper
   restarts, and the live checks of the old design run once more (health, `/readyz`, 10 s from
   the primary taking over without crash-restarts — the helper, Caddy and agent restarts happen
   inside that window, so they add no waiting — and the public URL if it answered before).
6. **Keep or revert.** On success, releases other than `current` and `previous` are pruned, as
   are superseded snapshots, and the release's own stage-0 updater is qualified (below).

**Host convergence: the release installs everything outside itself.** A release directory only
holds code. The units, the helper binary, host commands, workerd and the telemetry store live
outside it, and the release that changes them must be the one that installs them. Stage-0 is the
*previous* release's updater, so it cannot render them: its templates are one release behind.
Each release therefore ships two more hooks in
[`scripts/release/hooks.ts`](../scripts/release/hooks.ts)
([`converge.ts`](../scripts/release/converge.ts)), run with the release's own Bun:

- `prepare`, after staging and before the canary: additive `yoal.env` defaults the release needs
  to boot (today the Web Push key pair), and the release's Bun (*Bun follows the release* below).
  The running release keeps serving with them.
- `converge`, after `current` moves and before the primary, helper and agent restart on the new
  release: the control-plane, standby and guard units, the dashboard update and platform-config
  triggers, `/usr/local/sbin/yoal-update-self`, the studio unit, the helper binary, unit and env,
  and, on hosts with an agent, `yoal-agent.service`, the builder and storage units, the
  `yoal-builder`/`yoal-storage` links and the pinned workerd. Then the `yoal` CLI and
  `yoal-restore`/`-drill`/`-alert`/`-recovery-kit` commands, the backup units (refreshed only
  where the installer added them; Litestream restarts if its unit changed) and an installed
  ClickHouse. On an update (not a rollback) it also upgrades the apt packages Yoal installed (*System
  packages* below). Each step is idempotent and only writes what differs.

**Bun follows the release (D528).** Every Yoal service runs on the host's Bun,
`/opt/yoal/runtime/bin/bun`: the control plane, the agent and the helper (both are Bun scripts),
host commands and Bun process apps. Each release pins one version (`BUN_PINNED_VERSION` in
[`scripts/install/bun.ts`](../scripts/install/bun.ts), the same as CI builds with). Its `prepare`
hook downloads it from Bun's GitHub releases, checks it against the digest pinned there, installs it
as `/opt/yoal/runtime/versions/<version>/bun` and points the release's `runtime/bun` at it, so the
canary and the standby boot the new release on its new Bun before it serves. Older releases are
pinned to the Bun they run today, and `runtime/bin/bun` becomes a link to
`/opt/yoal/current/runtime/bun`. Nothing running changes until `current` moves; then the control
plane, helper and agent restart on the new Bun and the update checks their health, and a revert or
rollback moves Bun back with the code. The first update to a release with this step adopts the Bun
`install.sh` put there as `versions/<its version>`. Older versions stay on disk. Other services that
run the agent script (mail, identity, the builder, Bun process apps) use the new Bun from their
next restart. Rolling back to a release from before D528 keeps the newer Bun.

**System packages (D528).** Podman and its network stack (`podman`, `uidmap`, `passt`, `netavark`,
`aardvark-dns`, `nftables`), the storage tools (`fio`, `nfs-common`, `cifs-utils`) and
`wireguard-tools` come from the host's apt sources. Each update upgrades the ones that are
installed to the newest version those sources offer, at most once a day
([`scripts/install/system-packages.ts`](../scripts/install/system-packages.ts)): `--only-upgrade`, so
nothing is added or removed, held packages stay held, and changed config files are kept. Set
`YOAL_AUTO_UPGRADE_PACKAGES=0` in the environment to turn it off. Caddy and Litestream are not apt
packages here: each release ships its own build.

Every update run also converges the release that is serving before it looks for a newer one, so
drift is repaired and an up-to-date host still picks up a missed change. A rollback or revert runs
the *target* release's `converge` with `--mode rollback`, which puts its own units back but never
moves ClickHouse to an older pin. A failed step is a warning in the log and never fails the
update. Stage-0's built-in helper install is the fallback when the hook fails or the release
predates it (its `protocol` hook does not list `converge`). Those releases also get stage-0's ClickHouse upkeep. The
first update to a release with the hook is driven by an older stage-0 that knows nothing about
it, so that release's host side converges on the next `yoal-update-self` run or **Update** click,
even one that finds nothing newer. To converge by hand:

```sh
sudo /opt/yoal/current/runtime/bun /opt/yoal/current/repo/scripts/release/hooks.ts converge \
  --release "$(readlink -f /opt/yoal/current)"
```

**Releases with migrations are fenced.** Two releases may share the SQLite file only if the old
one understands the schema. When the new release ships migrations the database has not applied,
the old release is stopped first (a few seconds of downtime, as before), a sealed upgrade bundle
is written to `/var/lib/yoal/backups/upgrade-<UTC>-v<version>/`, and only then does the new
release start and migrate. Any failure before commit restores that bundle's database (Litestream
is paused so it starts a clean generation) and restarts the old release. Code-only releases
always get the zero-downtime path. `--no-zero-downtime` forces the old stop/swap/start behaviour.

Exactly one process owns background work. The standby (and the canary) run with
`YOAL_STANDBY=1`, which skips the maintenance loop and the resumption of interrupted mass
operations; the primary keeps them throughout.

**Failures are attributed, not just recorded.** A release is marked bad only when its own hook
returns a well-formed failing verdict, or it fails while serving (standby health or bake). It is
then skipped until `--force`, and only by the same updater build: a verdict is stamped with the
updater identity (`yoal-update-self --version`), so installing a fixed updater automatically
retries releases an older one blamed. A hook that crashes, times out or gives no verdict, an
interrupted update and a release that served fine on the standby but not on the primary are
`inconclusive` and always retried. If two *different* releases fail at the same step for the same
reason, neither is blamed (`suspect`) and the log says the updater or host is the likely cause.
`status` lists every verdict with its cause.

**Stage-0 updater.** `/usr/local/sbin/yoal-update-self` runs
`/usr/local/lib/yoal-updater/current/yoal-updated`, a self-contained compiled binary that does
not use any release's Bun or `node_modules`. If it is missing or does not answer `--version`,
the wrapper falls back to the TypeScript updater in `current`, then `previous`
(`YOAL_UPDATER=source` forces that). Each release carries its own `updater/yoal-updated`.
After the release commits, never in the same transaction, that binary is installed side by side,
must pass `yoal-updated self-test` (state readable, release keys trusted, the active release's
hooks callable), and only then becomes `current`; a candidate that fails is discarded.

**Crashes, reboots and power cuts.** `yoal-update-guard.service` runs at boot before the control
plane and Litestream. If an update was in flight and not committed, it restores the committed
pointers (and, for a fenced update, the pre-update database), removes the standby link and
records the attempt as `inconclusive`. It touches only files, so it can never wait on the units it
precedes. The standby unit is never enabled, so a reboot always comes up on `current`, and the
primary's pre-start creates `control.sock` → `control-primary.sock`. Without a reboot, the next
`yoal-update-self` invocation finishes or reverts the interrupted switch. The updater's own unit
ignores SIGINT/SIGTERM/SIGHUP while a switch is in flight.

**When nothing else works: `yoal-recover`.** A break-glass script published with every
platform release, independent of the updater. It never touches the database. The full procedure
is in [§4.1.1](#411-recovering-a-stuck-or-failed-update).

**Rollback and the database.** Every switch records the database exactly as the outgoing
release left it. `rollback` takes a fresh snapshot, then swaps `current` and `previous`:

- no flag: allowed only when the previous release knows every applied migration;
- `--restore-db`: also restore the snapshot from the switch (writes since then are lost, but
  the pre-rollback snapshot makes this undoable: `rollback --restore-db` again goes forward);
- `--keep-db`: run the old code against the newer schema (fine for purely additive migrations).

Exit codes: `0` updated or nothing to do, `1` nothing changed or rolled back (old release
serving), `2` the old release did not come back healthy (look at
`journalctl -u yoal-control-plane` now). Units and host commands come from the same templates
as the installer ([`scripts/systemd/`](../scripts/systemd), [`scripts/install/commands.ts`](../scripts/install/commands.ts)),
written by the release's `converge` hook (*Host convergence* above), so `install.sh --upgrade` is
only needed for what the installer alone does: OS packages, users, Caddy's admin-socket drop-in
and turning backups on. Private repositories need `YOAL_GITHUB_TOKEN`
or `/etc/yoal/github.token` (`0600`).

### 4.1.1 Recovering a stuck or failed update

The updater is designed to fail back to a serving release, so most incidents need nothing but
a look at what it recorded. Start there, never by moving symlinks:

```sh
sudo yoal-update-self status              # current/previous, in-flight switch, recorded verdicts
sudo yoal-update-self check               # running vs newest release; changes nothing
sudo yoal-update-self version             # which updater build is judging releases
sudo journalctl -u yoal-update-self -n 200 --no-pager
sudo tail -n 50 /var/lib/yoal-update/update.log   # JSON Lines: phases, commands, build output
cat /var/lib/yoal-update/status.json              # exactly what the dashboard is showing
```

| What you see | What it means | What to do |
|---|---|---|
| Dashboard stuck on **Test boot** (`phase: "canary"`) with no new log output | The updater process died or was killed mid-canary; `status.json` still holds the last phase it wrote. The running release is untouched and serving. | `sudo systemctl stop yoal-update-self`, then `sudo yoal-update-self recover`, then update again. |
| `status` prints `interrupted update` | A switch started and did not commit (crash, reboot, power cut). | `sudo yoal-update-self recover`. The boot guard also does this automatically, filesystem-only, before the control plane starts. |
| The release is listed under `failed` | Its own canary returned a failing verdict, or it failed while serving. This updater build skips it until `--force`. | Fix the release, or `sudo yoal-update-self update --force` to retry it. `yoal-recover clear-verdicts` forgets *all* verdicts, not just one. |
| The new release never took traffic and the old one is still serving | The updater reverted automatically (canary, standby or bake). | Read the reason in `status` and the journal. Nothing else is required; the next release is still installable. |
| Exit code `2`, neither release healthy | Recovery itself failed. This is the only case that needs a human immediately. | `journalctl -u yoal-control-plane -n 200`, then `yoal-recover status` and `yoal-recover use previous` (below). |
| `yoal-update-self` missing, segfaulting or answering `--version` with garbage | Stage-0 is broken. The wrapper should already fall back to the TypeScript updater in `current`. | `yoal-recover install-updater`, or `yoal-recover source-updater update`. |

**The one-time `--no-canary` bootstrap (installs older than 0.6.7).** The 0.6.1-era installed
updater ran its canary from the host, and that canary laid out `data/objects` as root *after*
the chown, so every candidate failed `/readyz` with `objects not writable` and was recorded as
bad. Releases from 0.6.7 onward ship the canary inside the release itself, so this failure mode
cannot recur; but the old installed updater must be replaced first. Do that with exactly one run
that skips the host canary:

```sh
sudo yoal-update-self plan --no-canary     # confirm the target release and preflight
sudo yoal-update-self update --no-canary   # one time only
```

`--no-canary` skips only the isolated test boot. The preflight, sealed database snapshot,
stop/swap, live health check and automatic rollback still run, so this is the old stop-and-swap
path with a few seconds of downtime. Add `--force` only if `plan`/`status` says the target
commit is already listed under `failed`. Do not use the dashboard's **Update** button for this
run: it invokes the updater with no flags and will hang on the same canary. Once the run
completes, the new release's own updater is in `current`, and later updates need no flags and
are zero-downtime.

**Interrupted switches.** `yoal-update-guard.service` runs at boot, before the control plane and
Litestream, and restores the committed pointers if an update was in flight (for a fenced update
it also restores the pre-update database) and records the attempt as `inconclusive`. It only
touches files, so it can never wait on the units it precedes. The standby unit is never enabled,
so a reboot always comes up on `current`. Without a reboot, the next `yoal-update-self`
invocation finishes or reverts the switch. A switch in progress ignores SIGINT, SIGTERM and
SIGHUP; do not kill it deliberately. A SIGKILL during the canary or bake phase leaves the last
committed release serving, because nothing was committed yet, but run `yoal-update-self
recover` afterwards to clear the in-flight marker.

**One-click rollback (D450).** System → Updates → **Roll back to v&lt;previous&gt;** does the
same from the dashboard: it is step-up gated and audited, holds a fleet rollout before its next
wave, and asks the agent on the control-plane host to have its helper start
`yoal-update-self rollback --trigger dashboard` with `--keep-db` (default) or `--restore-db` in a
transient unit (`yoal-control-rollback-<time>`). The page and the notification centre follow the
updater's status like an update; the dashboard is down for a few seconds while it switches. The
button needs an agent with `control-rollback` on that host (this release or newer) and a previous
release whose version is known; otherwise the command below is shown instead. With more than one
control-plane host only the host whose agent runs it rolls back; run the command on the others.

**Rollback is the first remedy, and it is reversible.** `sudo yoal-update-self rollback` swaps
`current`/`previous`; run it again to undo. Without a flag it refuses when the previous release
does not understand the applied schema. `--restore-db` also restores the database to the moment
the current release was activated (writes since then are lost, but the pre-rollback snapshot
makes a second `rollback --restore-db` go forward again); `--keep-db` runs old code against the
newer schema. Real data recovery is separate: `/opt/yoal/current/repo/scripts/restore.sh` and
[§5](#5-restore).

**`yoal-recover` reference.** Download it from a platform release and run it as root:

```sh
curl -fsSL https://github.com/KieranHolroyd/yoal/releases/latest/download/yoal-recover.sh \
  | sudo sh -s -- status
```

`/releases/latest` is GitHub's newest release, which can be a CLI release (`cli-v*`) rather than
a platform release; when that happens this URL returns **404** even though the asset exists on
the platform tag. Pin the platform tag instead:

```sh
curl -fsSL https://github.com/KieranHolroyd/yoal/releases/download/v<VERSION>/yoal-recover.sh \
  | sudo sh -s -- status
```

Replace `<VERSION>` with the running version (`cat /opt/yoal/current/repo/VERSION`) or the
newest platform release from `gh release list --repo KieranHolroyd/yoal`. The same file is
attached to every platform release and can be downloaded from the release page.

| Command | Effect |
|---|---|
| `status` | Read-only: `current`/`previous`/`standby` targets, where `control.sock` points, the stage-0 updater, releases on disk, interrupted-update marker, unit states. Run this first. |
| `use <release\|previous>` | Points `current` at a complete release already on disk (sets `previous` to the outgoing one), removes the standby link and any `inProgress` marker, then restarts the control plane. Refuses an incomplete release. |
| `clear-verdicts` | Wipes `failedCommits` in `/opt/yoal/update-state.json`, so previously rejected releases are retried. Prefer `update --force` for one release; use this only when the updater itself was at fault. |
| `install-updater [vX.Y.Z]` | Downloads a platform release's `manifest.json`/`.sig`, verifies them against the running release's trusted keys, checks the artifact's sha256, runs `self-test`, and installs that binary as stage-0. Defaults to the newest signed release. |
| `source-updater ARGS...` | Runs the TypeScript updater from `current` with `ARGS`, bypassing stage-0 (for example `source-updater update --no-canary`). |

It never touches the database. `install-updater` fails loudly if the active release has no
signing keys or the manifest does not verify; it will not install an unsigned or unverified
updater.

**Last resort: repointing by hand.** Prefer `yoal-recover use`. If the script cannot run, a
release is a directory under `/opt/yoal/releases/<UTC>-<sha12>`; `current` and `previous` are
symlinks to it, and `control.sock` is a symlink to `control-primary.sock` or
`control-standby.sock`. Repoint `current` atomically (write a temporary symlink, then
`mv -Tf`), stop the standby unit, restart `yoal-control-plane`, and check `/readyz`. Never edit
`update-state.json` while an update is in flight; run `yoal-update-self recover` first.

**Recording the incident.** `update.log` (JSON Lines) and `status.json` are the primary record;
the updater's identity (`yoal-update-self version`) matters because verdicts are stamped with
it, so a fixed updater retries releases an older one blamed. The dashboard's **System →
Updates** page shows the same status and live log, and each request is in the audit log as
`platform.update`.

### 4.1.2 Updating worker nodes

The control plane's own host (and its agent) updates with `yoal-update-self` (§4.1). Every
other node updates from the dashboard (D99):

1. **Nodes**: a node whose agent is older than the control plane shows **`<version>` available**
   on its card. Choose **Update node** (on the card or in the `…` menu) and confirm.
2. On its next desired-state pull the agent asks `yoal-helper` to install that version. The
   helper downloads the signed `manifest.json` for `v<version>` from GitHub, verifies the
   signature with the release keys built into it, downloads
   `yoal-node-<version>-linux-<arch>.tar.gz`, checks its size and sha256, and replaces
   `/opt/yoal/current/agent/yoal-agent` and `/opt/yoal/helper/yoal-helper`. It then restarts
   `yoal-agent` and `yoal-helper`, plus `yoal-builder` and `yoal-studio` if they are running.
3. The card shows **updating to `<version>`** until the agent's heartbeat reports the new version,
   usually within a minute or two. A failure (no signed release, a bad checksum, no outbound
   HTTPS to GitHub, no helper) shows its reason on the card; **Retry update** tries again.

Requirements on the node: `yoal-helper` running as root, outbound HTTPS to `github.com` and
`objects.githubusercontent.com`, and an agent new enough to update itself. The helper refuses a
downgrade and refuses a control-plane host (`/opt/yoal/current` is a release symlink there).
Sites and workloads keep running; the node shows offline only while its agent restarts.

A node update replaces only the two binaries. Unlike a control-plane update (§4.1, *Host
convergence*), it does not rewrite the worker's systemd units (agent, builder, storage, studio,
helper) or install a new workerd pin. A release that changes those needs the worker's setup
re-run by hand until the helper learns to converge.

**Bun and system packages on workers (D528).** Once the new agent confirms its heartbeat (or at
the next helper start when no update is pending), the helper moves the node's
`/opt/yoal/runtime/bin/bun` forward to the Bun it was built with: it downloads and checks it like a
control-plane host, keeps the old one in `/opt/yoal/runtime/versions/`, points the link at the new
one and restarts `yoal-agent` (and `yoal-builder`/`yoal-studio` when they run), then itself. It
never downgrades, waits while an update is unconfirmed so the rollback guard only ever undoes the
binaries, and retries a failed download no sooner than six hours later. Then it upgrades the
installed apt packages, at most once a day (*System packages* in §4.1). To put the old Bun back:
`sudo ln -sfn /opt/yoal/runtime/versions/<old>/bun /opt/yoal/runtime/bin/bun && sudo systemctl
restart yoal-agent yoal-helper` (a later helper start moves it forward again).

**Updating many nodes: rollouts (D217).** **Nodes → Update fleet** (or `yoal nodes rollout start`)
updates every node behind the control plane in waves, checked one after another
([CLUSTERING.md](./CLUSTERING.md) §3.11). Pick a strategy: **Availability** (default: a canary, then
waves that never take every ingress node, every copy of a replicated app or a database's whole
replica set down together), **Rolling** (one node, or `--batch N`, at a time) or **Parallel**
(everything at once). Options: **Drain first** moves movable workloads off each wave before it
updates; **Soak** (default 60 s) is how long a wave must stay healthy before the next; **Max
failures** (default 0) is how many nodes may fail before the rollout pauses. A paused rollout shows
the failing node's reason; **Retry failed** runs them again, **Skip failed** continues without
them, **Cancel** stops. To keep the fleet in step without clicking, turn on **System → Server networking →
Node updates → Update nodes after the control plane updates**.

```sh
yoal nodes rollout plan --strategy availability       # preview the waves; changes nothing
yoal nodes rollout start --strategy rolling --drain --wait
yoal nodes rollout status
yoal nodes rollout resume <id> [--skip-failed]
```

**Automatic rollback.** A node updated by a helper that has the guard (`node-update-guard`) restores
its previous binaries by itself if the new agent has not had a heartbeat accepted within 10 minutes
of the swap; its card then says it rolled back and why. To check or disarm a pending guard on the
host: `systemctl list-timers yoal-node-update-guard.timer`, and
`/var/lib/yoal-helper/node-update-{guard,rollback}.json`. The first update *to* a release with the
guard is unguarded, because the old helper performs it.

**Rolling back a node by hand.** The previous binaries are kept next to the new ones:

```sh
sudo install -m 0755 /opt/yoal/current/agent/yoal-agent.previous /opt/yoal/current/agent/yoal-agent
sudo install -m 0755 /opt/yoal/helper/yoal-helper.previous /opt/yoal/helper/yoal-helper
sudo systemctl restart yoal-helper yoal-agent
```

**First update of an older agent.** An agent from before dashboard updates says so on its card
("update it by hand once"). Install the node bundle by hand once; later updates work from the
dashboard. Set `V` to the control plane's version and `ARCH` to `amd64` (the only architecture
releases are built for):

```sh
sudo bash -euo pipefail <<'SCRIPT'
V=0.0.0 ARCH=amd64 REPO=KieranHolroyd/yoal
cd "$(mktemp -d)"
curl -fsSLO "https://github.com/$REPO/releases/download/v$V/manifest.json"
curl -fsSLO "https://github.com/$REPO/releases/download/v$V/yoal-node-$V-linux-$ARCH.tar.gz"
grep -q "$(sha256sum "yoal-node-$V-linux-$ARCH.tar.gz" | cut -d' ' -f1)" manifest.json \
  || { echo "checksum does not match manifest.json" >&2; exit 1; }
tar -xzf "yoal-node-$V-linux-$ARCH.tar.gz"
install -m 0755 yoal-agent /opt/yoal/current/agent/yoal-agent
install -m 0755 yoal-helper /opt/yoal/helper/yoal-helper
systemctl restart yoal-helper yoal-agent
SCRIPT
```

This checks the bundle against `manifest.json` only; the dashboard path also verifies the
manifest's signature. Workers joined with `scripts/dev/join-linux-worker.sh` can instead rebuild
from `/opt/yoal/src`. Run neither on the control-plane host: use `yoal-update-self` there.

### 4.1.3 Converting a pre-rebrand Skiff host

Hosts installed before the Yoal rename keep their state under `/opt/skiff`, `/etc/skiff`,
`/var/lib/skiff`, the `skiff-*` units and the `skiff` user. The current release looks for the
Yoal names, so such a host cannot update in place until its state is renamed. The converter does
that once, without rebuilding or re-signing anything:

```sh
# 1. See what would change; nothing is touched.
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/scripts/migrate/skiff-to-yoal.sh \
  | sudo sh -s -- --dry-run

# 2. Convert the host. It stops the old services and writes a backup + rollback manifest.
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/scripts/migrate/skiff-to-yoal.sh \
  | sudo sh -s -- --apply --yes

# 3. Build and activate the current release on the converted host.
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh \
  | sudo env YOAL_YES=1 sh -s -- --upgrade

# If the host follows the canary channel, add --canary after --upgrade.
```

What the converter rewrites:

- directories (`/opt`, `/etc`, `/var/lib`, `/run`, `/srv`, `/usr/lib`) and the SQLite filename
  (`skiff.db` → `yoal.db`, including its WAL/SHM files and the `skiff_migrations` ledger);
- system users/groups (`skiff`, `skiff-build`, `skiff-clickhouse`, `skiff-caddy`) and the
  `yoal-caddy` group the release-managed Caddy unit needs;
- every `skiff-*` unit, drop-in, `.wants` link, Quadlet and workload unit, including the
  `skiff-workload-*` / `skiff-workloads.slice` names;
- `SKIFF_*` env keys, paths in values, `meta.json`, update state and Caddy's bootstrap/autosave
  config;
- ClickHouse's `metadata/skiff*` and `data/skiff` directories and the `skiff` user/database in its
  generated XML.

It deliberately does **not** start the platform: services are stopped so the rebuild in step 3
runs against quiescent state. A pre-migration copy of `/etc/skiff`, the databases, Caddy and the
unit files is kept under `/var/backups/yoal-skiff-<timestamp>`. To undo a conversion before
running the installer:

```sh
sudo bun /path/to/skiff-to-yoal.ts --rollback /var/backups/yoal-skiff-<timestamp>/manifest.json
```

Run the same conversion on **every** host that was installed under Skiff, including worker nodes;
the dashboard node updater cannot fix a worker that still has `skiff-*` units. A worker has no
control-plane database: after conversion install the current `yoal-agent`/`yoal-helper` for that
node and start `yoal-agent`; do not run `install.sh --upgrade` on a worker. Use `--prefer legacy`
or `--prefer current` when a failed upgrade left both `skiff.db` and `yoal.db` set up; by default
the converter stops rather than choose.

### 4.2 Uninstall

```sh
sudo yoal-uninstall                 # remove binaries/units; keep data + config
sudo yoal-uninstall --purge --yes   # remove local state too (R2 is never touched)
```

`yoal-uninstall` (`scripts/uninstall.sh`) stops, disables and removes every Yoal unit: the
control plane and its standby slot, the update guard and `yoal-update-self.{path,service}`, the
agent, helper, builder, studio, storage, mail, Litestream, restore drill, alert and
platform-config units, and ClickHouse, with their drop-ins (including the master key drop-ins).
It removes the operator commands in `/usr/local/{bin,sbin}` (`yoal`, `yoal-update-self`,
`yoal-platform-config`, `yoal-restore`, `yoal-restore-drill`, `yoal-alert`,
`yoal-recovery-kit`, `yoal-rotate-master-key`, `yoal-uninstall`) and `/opt/yoal`.

The default keeps `/var/lib/yoal`, `/etc/yoal` (including the master key, sealed or not) and
`/etc/caddy/Caddyfile` so a reinstall can reuse the database and master key. The ClickHouse data
(`/var/lib/yoal/clickhouse`) and binary (`/opt/yoal/clickhouse`) also stay unless you purge.
`--purge` also removes the system users (`yoal`, `yoal-build`, `yoal-clickhouse`, `caddy`),
puts back the Caddyfile Yoal replaced (`Caddyfile.dist`, or `Caddyfile.pre-yoal` when the
installer only patched an existing one) and reloads Caddy, and destroys the master key, so export a recovery kit (§6.2) first if the R2 backups should stay
restorable. Containers and units the helper rendered for workloads are not removed; delete the
apps first. Backups and releases in R2 survive both modes by design.

**Retiring a worker node.** Move or delete what it hosts (projects placed on it, app workloads,
databases, storage instances, app volumes). Apps move from the project's **Details → Move**, and
databases and storage instances from **Settings/Resources → Move**, which takes their attached
apps along (D97). Storage moves empty (objects are not copied), and app volumes cannot move yet.
Then use **Nodes → ⋯ → Remove node** (or
`DELETE /api/v1/nodes/:id`). The token is revoked immediately, disk registrations go, and any
build it had claimed is requeued for another Builder. The edge node cannot be removed. Removal
does not touch the machine: run `sudo yoal-uninstall` there (or `docker compose down -v` for the
container node), otherwise the agent keeps serving its last config and logs `Unknown node token`.

**Changing the edge node.** **Nodes → ⋯ → Make this the edge** (or `POST /api/v1/nodes/:id/edge`)
hands the role to another online node (D98); the old edge becomes a worker and keeps its apps and
databases (give it a public address first if it hosts any). Yoal only swaps the roles. If the new
edge is a different machine: point DNS for the platform and content domains at it, give its
`agent.env` the edge settings (`YOAL_TLS`, ACME/Cloudflare, `YOAL_PLATFORM_HOST` and an upstream
that reaches the control plane), restart its agent, and only then retire the old edge.

### 4.2.1 Moving node storage to another disk

**Nodes → Edit node → Storage** sets where a node keeps its release cache and agent state (what
Caddy serves sites from) and its build scratch. Leave a field blank for the default
(`/var/lib/yoal/agent`, `/var/lib/yoal-builder`). The change reaches the agent in desired state,
and the agent asks `yoal-storage.path` to apply it. The root `yoal-storage.service` re-reads the
paths from the control plane, checks them, and then:

1. waits if a build is running (the node card says so; it retries every minute);
2. for the data directory: stops the agent (and with it the Builder), runs `cp -a` into the new
   directory, re-points `sites/` links, sets `YOAL_DATA_DIR` in `/etc/yoal/agent.env`, adds
   `ReadWritePaths=` in `yoal-agent.service.d/yoal-storage.conf`, and starts the agent. Caddy
   keeps serving the old copy until the agent re-applies its config; the old copy is deleted about
   20 s after the agent is back. If the agent does not stay up, everything is put back;
3. for the build directory: writes `yoal-builder.service.d/yoal-storage.conf` and restarts an
   idle Builder. Nothing is copied.

Prepare the target first: mount the disk (add it to `/etc/fstab` so it survives a reboot), and make
sure every parent directory can be traversed by the `yoal` user. The target must be empty or new.
Paths under `/etc`, `/usr`, `/home`, `/tmp`, `/run`, `/opt/yoal`, the control-plane data and bare
mount roots such as `/mnt` are refused. Use `/mnt/data/yoal` rather than `/mnt/data`.

The result is in `/etc/yoal/storage.json` and on the node card; details are in
`journalctl -u yoal-storage`. The control plane's own data (`/var/lib/yoal/data`, database,
objects and backups) is not moved by this; stop the services and relocate it by hand.

### 4.2.2 Migration safety and rollback protocol

Migrations are **forward-only and append-only**. The schema is the only state that a code
rollback cannot undo, so these rules are enforced before merge and repeated here for operators.

**Rules for a migration**

1. One migration file per feature/Task, named `NNNN_short_description.sql` with the next unused
   four-digit prefix (`0015_...`). The prefix stream must stay sequential with no duplicates or
   gaps.
2. Additive only: `CREATE TABLE`/`CREATE INDEX`, or `ALTER TABLE … ADD COLUMN` (with a safe
   default when the column is `NOT NULL`). Do not `DROP TABLE`, `DROP COLUMN`, rename a column,
   or `ALTER COLUMN … TYPE`. Those need a separate, reviewed encode/backfill/swap migration plan.
3. Never edit, rename or delete a migration that has shipped. Fix a bad migration with a new,
   higher-numbered file. Editing history makes a restored snapshot and a rolled-back release
   disagree about what has run.
4. Do not put secrets, environment-specific values or large data backfills in a migration.
5. A migration that changes data must be idempotent or guarded, because the migrator records
   the file only after it succeeds.

The repository check is:

```sh
bun run check:migrations
# or, in CI: YOAL_MIGRATION_BASE_REF=<base-sha> bun scripts/check-migrations.ts
```

It fails on a non-sequential/duplicate prefix or on a modified/renamed/deleted existing
migration. It prints `DROP TABLE`, `DROP COLUMN` and `ALTER COLUMN TYPE` for manual review; run
with `--strict` to make those fail. CI runs it as its own step on every PR and push.

A destructive migration that passed review is listed, with its decision, in
`REVIEWED_DESTRUCTIVE_MIGRATIONS` (`scripts/check-migrations.ts`); its statements print as notes
and `--strict` does not fail on them. The only one so far is
`0033_drop_database_console.sql` (D96), which drops the retired DBGate `console_*` columns from
`databases`. A release that has applied it cannot be rolled back with `--keep-db` to a release
that still reads those columns; restore the pre-update snapshot instead.

**Pre-update snapshot**

The installer and self-updater write a sealed bundle before running migrations
(`/var/lib/yoal/backups/upgrade-<UTC>-v<version>/`, §4.2.4). Before a manual migration or a
hand-run restore, take the same three things:

| State | What to keep | Why |
|---|---|---|
| Control DB | `sqlite3 /var/lib/yoal/data/yoal.db ".backup '/var/lib/yoal/backups/pre-migrate-<UTC>.db'"` | The only undo for a bad schema change. |
| Config + keys | `/etc/yoal/yoal.env` (`BETTER_AUTH_SECRET`, `YOAL_*`) and `/etc/yoal/master.key` (the APP_KEY used to seal org secrets), offline encrypted | A restored DB is unreadable without the same master key; sessions/tokens need the same auth secret. |
| Managed data | R2 object versioning/Litestream, managed database backups, volume snapshots | The control DB does **not** contain user database rows, bucket objects, volumes or release artifacts. |

The app-level backup/restore surfaces (System → System backups, `yoal-restore`) cover the control
DB. They do not replace an infrastructure snapshot of managed data, and they never touch R2.

**Rollback a bad migration**

1. Stop `yoal-control-plane` and `yoal-litestream`.
2. If the migration already applied and the new release is healthy enough to serve, prefer a
   **forward fix**: write the next-numbered corrective migration, review it, deploy. This keeps
   history intact and is always the first choice for additive changes.
3. If you must go back, restore the pre-migration control DB snapshot, then start the previous
   release (`yoal-update-self rollback --restore-db`, or the manual symlink + restart in §4).
   Never delete rows from `yoal_migrations` or edit the SQL file to force a re-run.
4. Restore `.env`/`master.key` from the same point in time. A snapshot restored under a different
   master key will not decrypt database credentials, storage keys or other sealed secrets.
5. Managed data is **not** restored automatically. Recover R2 from versioning/Litestream, managed
   databases from their own backups, and volumes from their own snapshots deliberately, after
   checking which writes would be lost. The restore command restores the control DB only;
   nothing in this protocol makes a destructive data restore happen on its own.
6. Record the incident and the snapshot names in the audit/ops log. A schema downgrade without a
   snapshot is not a supported rollback path.

### 4.2.3 Readiness (`/readyz`)

`GET /readyz` is the public health document used by the updater and by load balancers. It never
contains secrets:

```json
{
  "ok": true,
  "status": "ok",
  "version": "1.4.0",
  "schema": { "latest": "0017_scheduler.sql", "expected": "0017_scheduler.sql", "applied": 17, "pending": [] },
  "agent": { "desiredVersion": "1.4.0", "nodes": [{ "id": "nod_…", "name": "edge", "version": "1.4.0" }] },
  "dataDirs": [{ "name": "data", "path": "/var/lib/yoal/data", "exists": true, "writable": true }],
  "disk": { "freeBytes": 18446744073, "requiredBytes": 2097152, "headroom": true },
  "backupTarget": { "kind": "r2", "reachable": true, "checkedAt": "…" },
  "helper": { "version": "1.4.0" }
}
```

It answers **200** while the control plane can serve. It answers **503** when the database or
schema is not usable, a data directory is missing, or migrations the running release ships are
pending; that is the signal the self-updater uses before it keeps a new release. An unreachable
backup target or low disk is reported as `degraded` but does not take a serving platform down
(upgrades are refused instead).

```sh
curl -fsS --unix-socket /run/yoal/control.sock http://localhost/readyz | jq
```

### 4.2.4 Upgrade preflight and sealed snapshots

`UpgradeService.preflight()` (and `sudo yoal-update-self plan`, or **System → Updates**) refuses
an upgrade when it cannot be undone:

| Check | Refusal |
|---|---|
| Backup target | unreachable: fix System → System backups / `YOAL_OBJECT_STORE` / `R2_*` first |
| Disk | less than **2×** the control DB size free for the snapshot |
| Data dirs | `data`, `objects` or `backups` missing or not writable |
| Migrations | a destructive `DROP TABLE` / `DROP COLUMN` / `ALTER COLUMN TYPE` without explicit approval, or an applied migration the target does not ship (a downgrade) |
| PostgreSQL | any managed database major-version change; use `yoal db upgrade` |
| Release | target older than the running version (`--force` turns this into a warning) |

Before the release switch the updater writes a sealed bundle under
`/var/lib/yoal/backups/upgrade-<UTC>-v<version>/`:

```
manifest.json          # versions, migration ids, sha256 per file, pinned flag
db/control.db          # VACUUM INTO snapshot of the control SQLite
config/yoal.env       # 0600/0400, includes APP_KEY/master key
config/agent.env
config/master.key      # hosts with a plaintext key
config/master.key.cred # hosts with a sealed key (opens only on this machine)
config/platform-settings.json
```

The directory is `0700` and every file is `0600` (the master key is `0400`); only root can read it.
`sudo yoal-update-self status` lists the retained bundles and `sudo cp -a` is the download path;
the dashboard shows the count it can inspect. The pre-update bundle is **pinned until the next
successful upgrade**, and the last three successful bundles are retained. A failed update keeps
its bundle for inspection.

Restoring a bundle is always a human decision:

```sh
sudo systemctl stop yoal-control-plane
sudo cp /var/lib/yoal/backups/upgrade-…/db/control.db /var/lib/yoal/data/yoal.db
sudo chown yoal:yoal /var/lib/yoal/data/yoal.db
# Only from the same point in time, and only if the master key changed (rotated since):
sudo cp /var/lib/yoal/backups/upgrade-…/config/master.key.cred /etc/yoal/master.key.cred   # or master.key
sudo systemctl start yoal-control-plane
```

Managed database rows, buckets, app volumes and release artifacts are **not** in this bundle and
are never restored automatically.

The self-updater runs: `preflight → sealed snapshot → release switch → /readyz + health smoke →
automatic control-plane rollback`. The automatic rollback covers the release symlink, the control
SQLite and the services. It does **not** restore `.env`/APP_KEY or any managed data; those remain
manual so a bad update cannot silently rewind user data. `YOAL_FEATURE_UPGRADE_ROLLBACK` is
reserved for the dashboard control; the CLI path is the tested default.

### 4.2.5 Postgres major upgrades

Changing `databases.version` across majors (for example 16 → 17) is refused by
`PATCH /api/v1/databases/:name`. The error points at the wizard:

```sh
yoal db upgrade main --to 17 --plan     # backup, disk, extensions, pg_upgrade/dump-restore plan
yoal db upgrade main --to 17 --apply    # queues a pinned backup + returns the same runbook
```

`--apply` does **not** switch the data directory. It queues a pinned logical backup and records
the plan. Follow the printed steps on the node:

1. stop attached consumers (the plan lists them);
2. wait for the pinned backup to reach `ok`;
3. run `pg_upgrade --check` inside the target image, or `pg_dump --format=custom` and verify a
   restore into a scratch instance of the new major;
4. start the new major against a **new** data directory (or restore the dump) and verify row counts
   and extensions;
5. attach one non-production consumer as a canary before production;
6. keep the old data directory until the canary passes. Re-point the old directory to roll back.

The helper image is the official `postgres:<major>-alpine`; `pg_upgrade` availability varies by
image, so dump/restore is the supported fallback with planned downtime. Never point a new major at
a data directory written by an older major, and never let an image tag change perform the switch.

### 4.3 Platform settings from the dashboard

**System → System backups** (R2 credentials, turning Litestream and the monthly restore drill on and off,
running a drill, downloading a database snapshot), **System → Notification channels** (SMTP for
sign-in links, invites and email alerts, plus the alert webhook and alert email address) and
**System → Assistant** (the optional in-dashboard chat's OpenAI-compatible endpoint) and
**System → Environment → Switches** (every on/off setting in `yoal.env` as a toggle: each `YOAL_FEATURE_*` flag
from §2.5 plus `YOAL_OWNER_2FA`, `YOAL_OPEN_SIGNUP` and `YOAL_MCP_ALLOW_DCR`, D242) change
`/etc/yoal/yoal.env` without SSH. **System → Web address & HTTPS** (§3.7) also rewrites the edge agent's
`/etc/yoal/agent.env` and restarts the agent, and verifies the new address before keeping it. **System → Charts & metrics** installs or removes the optional
ClickHouse store (§3.6) the same way; installing takes a few minutes (a ~240 MB download).
**System → High availability → Turn on** (D257) queues the same `system` request as System →
Environment → Switches, for the `YOAL_FEATURE_*` flags the chosen HA profile still needs, and is refused while
that would turn `CONTROL_STANDBY` on before the arbiter works.

These tabs are **owner-only**: you must be a platform admin (§6.2 of DESIGN, the admin-plugin role)
*and* the owner of the org you're signed in to, in your own dashboard session. Org admins, platform
admins who are not owners, API keys and MCP tokens get 403. On a single-user install that is the
bootstrap user.

It works like the update button. The control plane can't write `/etc/yoal`, so:

1. The dashboard validates the form and *tests it for real* before queueing anything: R2 credentials
   must write, read and delete a probe object (`yoal/healthcheck/…`); SMTP must send a test email to
   you; a new webhook must accept a test alert.
2. It writes `/var/lib/yoal/platform-config/request.json` (`0600 yoal`). The audit log records the
   request as `platform.config` / `platform.backups` / `platform.restoreDrill` / `platform.pushKeys` with key names only,
   never values.
3. `yoal-platform-config.path` (root) starts `yoal-platform-config.service`, which runs
   `yoal-platform-config apply-request`. The helper claims the request (no symlinks or FIFOs,
   regular files only, at most 64 KiB, deleted once read) and validates it again with the same rules
   (`packages/contracts/src/platform-config.ts`). Only these keys can ever be written:
   `R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_ENDPOINT`,
   `YOAL_SMTP_HOST/PORT/USER/PASSWORD/FROM/SECURE`, `YOAL_TWILIO_ACCOUNT_SID/AUTH_TOKEN/FROM`,
   `YOAL_ALERT_WEBHOOK YOAL_ALERT_EMAIL YOAL_ALERT_SMS`,
   `YOAL_ALERT_DISCORD_WEBHOOK YOAL_ALERT_SLACK_WEBHOOK YOAL_ALERT_TELEGRAM_BOT_TOKEN/CHAT_ID YOAL_ALERT_NTFY_URL/TOKEN`, and
   (System → Assistant, optional) `YOAL_ASSISTANT_PROVIDER/BASE_URL/MODEL/API_KEY`, and
   (System → Environment → Switches) the toggle list in `packages/contracts/src/system-settings.ts`, whose values
   must be exactly `0` or `1`, and the System → Environment → Values and object-store keys of §4.3.1. A toggle moved back to its default is removed from the file rather
   than pinned. Values are pattern-checked (single line; nothing that could change the meaning of
   `litestream.yml`, which expands `${VAR}` before parsing).
4. It saves the old file as `yoal.env.previous`, writes the new one (`root:yoal 0640`), and
   restarts the control plane. If the control plane is not healthy within 60 s, it restores
   `yoal.env.previous`, restarts again and reports `reverted`.
   A `push-keys` request (System → Notification channels → **Set up push**, D108) writes nothing but a
   missing `YOAL_VAPID_PUBLIC_KEY`/`YOAL_VAPID_PRIVATE_KEY` pair, generated by the helper itself;
   an existing valid pair is never replaced.
5. Saving R2 credentials also turns backups on. If `/usr/local/bin/litestream` is missing, the helper
   installs Litestream v0.3.13 from GitHub, checked against a **pinned sha256** (amd64/arm64;
   `scripts/platform-config/helper.ts`). It then writes `litestream.yml` (only when missing or
   still on the old `YOAL_R2_*` names; operator edits are kept, with a `.bak`), installs the backup
   units, the `yoal-restore` / `yoal-restore-drill` / `yoal-alert` commands and `sqlite3`, enables
   Litestream and the drill timer, and checks that Litestream stays running.
   This works whether or not `YOAL_OBJECT_STORE` is `r2`. When artifacts do live in R2, the
   dashboard refuses to remove the credentials or change the bucket.

Progress is in `/var/lib/yoal-config/status.json` (`root:yoal 0640`). The page polls it through the
restart. The Platform backups page reads the replica state from the Litestream that `yoal-litestream.service`
runs (its `ExecStart`, as `restore.sh` does): on the 0.5 lineage `litestream ltx -json` (level 0,
else the level-9 snapshots) against `litestream status -json`, so an idle database whose replica
holds its last transaction is current; on 0.3 `litestream generations`. A running process with
nothing in R2 shows as failing. The answer is cached: pages get the last one at once and a stale
one is refreshed in the background, so only the first read and **Refresh** wait on R2. The drill
result comes from
`/var/lib/yoal/drill/status.json`, and unit states over `systemctl show`.

The installer creates the wrapper and units, and so does any `sudo yoal-update-self` run (e.g.
`sudo yoal-update-self check`), which is how existing hosts get these tabs. The same operations
work from the shell:

```sh
sudo yoal-platform-config backups on    # or off
sudo yoal-platform-config drill
sudo yoal-platform-config push-keys   # Web Push keys, if this host has none
sudo yoal-platform-config status
journalctl -u yoal-platform-config
```

On a development server (`bun run dev`, no installed release) the same forms work, with the same
owner gate and the same tests before saving, but there is no root helper. Values are saved to
`<YOAL_DATA_DIR>/platform-settings.json` (`.data/`, gitignored, `0600`). `config.ts` loads that file
over the shell environment at startup, so restart the dev server to apply. Litestream and the
restore drill only run on an installed server.

### 4.3.1 Every other setting from the dashboard (D270)

Every `yoal.env` and `agent.env` value an operator might change has a dashboard home. The rest
are bootstrap or plumbing values that only the installer writes (listed at the end).

| Where | What it writes |
|---|---|
| **System → Environment → Values** | `yoal.env`, through the same helper and revert as §4.3. **Sign-in:** `GITHUB_CLIENT_ID/SECRET`, `GITLAB_CLIENT_ID/SECRET/ISSUER` (each id and secret pair is saved together or not at all), `YOAL_SSO_DEFAULT_ROLE`. **Certificates:** `YOAL_ACME_CA`, `YOAL_CLOUDFLARE_ZONE_ID/NAME`. **Platform:** `YOAL_EDGE_NODE_ID`, `YOAL_STORAGE_OBJECT_MAX_BYTES`, `YOAL_CLOUD_SHELL_IMAGE`, `YOAL_VAPID_SUBJECT`, `YOAL_REPO`, `YOAL_RELEASE_CHANNEL`. **High availability:** `YOAL_CONTROL_ADDRESSES` (`nodeId=url`, comma-separated). Registry: `packages/contracts/src/platform-settings.ts`. |
| **System → Environment → Switches** | The 0/1 toggles (§4.3), now also `YOAL_STEP_UP`, `YOAL_ASSISTANT_DISABLED` and `YOAL_DB_MEMBER_SELF_FENCING`. |
| **System → High availability → Store and steering** | The platform object store: `YOAL_OBJECT_STORE` with `R2_*` (plus `R2_REGION`, `R2_PATH_STYLE`), `YOAL_AZURE_*` or `YOAL_GCS_*`. A GCS key is uploaded as a file; the helper writes it to `/etc/yoal/gcs-credentials.json` (`root:yoal 0640`) and sets `YOAL_GCS_CREDENTIALS_FILE`. The VIP, webhook and DNS-failover steering settings are kept in the database (`ha:steering_*`, secrets sealed), so a change takes effect without a restart. The `YOAL_VIP_*`, `YOAL_STEERING_WEBHOOK_*` and `YOAL_DNS_FAILOVER_*` env values still work. They are shown as "from the environment" until the first save from the dashboard. |
| **System → Environment → Values → Nodes** | Each node's `agent.env` (below). |

**Switching the object store** (`object-store` request): the helper first opens the new store in a
child process and writes, reads and deletes a probe object. With **Copy existing objects** (the
default), it then copies every object that is missing or has a different size. It never deletes
anything from either store. Then it writes `yoal.env` and restarts the control plane, with the
usual 60 s revert. After the restart it runs a second copy pass, for anything written during the
switch. A dev server refuses the switch (409), because it has no helper.

**Standby control planes follow the primary.** The primary records the dashboard-managed part of
its `yoal.env` in the database, sealed (`platform:env`, with the GCS key file and the
`controlConfigDigest`). Database replication carries the record to each standby. Once a minute,
a standby compares the record with its own file. If they differ, it queues a `sync` request: the
helper writes only those keys and restarts the standby, with the same revert. The standby records
each digest it tries in `<YOAL_DATA_DIR>/platform-env-sync.json`, so a failed record is not
retried in a restart loop. The next change on the primary is tried again. Promotion evidence
compares the recorded digest, so after a dashboard change a standby is not reported as drifted.

**Node settings (`agent.env`).** System → Environment → Values → Nodes holds a fleet default and per-node
overrides, sealed in the settings table (`node-env:fleet`, `node-env:node:<id>`):

- Agent: `YOAL_CADDY_LISTEN`, `YOAL_CERT_PROBE_ADDR`, `YOAL_LOG_DRAIN(_INTERVAL_MS)`,
  `YOAL_TELEMETRY_SPOOL_BYTES/BUCKETS`, `YOAL_WORKLOAD_HEALTH_TIMEOUT_MS`, `YOAL_ACCESS_CACHE_MS`.
- Builds: `YOAL_BUILDER_TIMEOUT_SECONDS/MEMORY_MAX/CPU_QUOTA/POLL_MS/IDLE_POLL_MS`,
  `YOAL_GIT_TOKEN(_HOSTS)`, and `YOAL_GIT_SSH_KEY` / `YOAL_GIT_SSH_KNOWN_HOSTS`. The last two are
  written as files: `/etc/yoal/git-ssh-key` and `/etc/yoal/git-known-hosts`.
- Pipelines: `YOAL_PIPELINES`, `YOAL_PIPELINE_MAX_JOBS/POLL_MS/LABELS/ISOLATION/RUNNER_NAME/CONTROL_URL`.

The agent-read flags from System → Environment → Switches (`YOAL_FEATURE_PLATFORM_LOGS`, `EDGE_REQUEST_LOGS`,
`OTLP_LOGS`, `PITR`) are copied to every node automatically.

Desired state carries only a digest (`nodeEnv`). It is sent only to agents that declare the
`node-env` capability, and only once something has been set. When the digest changes, the agent
fetches `/api/agent/node-env` and passes the values to its helper's `/v1/agent-env`. The helper
validates each key again with its own rules, refuses `"`, `\`, `$`, backticks and newlines, and
writes only the keys it manages, keeping the file's owner and mode. Then it restarts the builder
and the agent. If the agent is not active 30 s later, the helper puts the previous file back.
The node reports `applied`, `reverted`, `rejected` or `unchanged` in its heartbeat, and the card
shows that report. Like the standby sync, a digest is tried once. An agent from before this
release ignores the digest, so its `agent.env` stays as it is.

**Env-only by design.** These values are never offered in the dashboard:

- Secrets the dashboard depends on: the master key, `BETTER_AUTH_SECRET`,
  `YOAL_SITE_COOKIE_SECRET`, `YOAL_OBJECT_STORE_SECRET` (rotate the master key with §11), and the
  setup token.
- Identity and plumbing: `YOAL_DATA_DIR`, sockets and loopback ports (`SOCKET_PATH`,
  `YOAL_*_SOCKET`, `YOAL_*_PORT`), `YOAL_NODE_ID/TOKEN`, `YOAL_CONTROL_URL`, and the
  `CONTROL_STANDBY` role, which `yoal ha` sets.
- Values with their own flows: the platform origin and content domain (System → Web address & HTTPS, §3.7),
  the ACME email and Cloudflare token (System → Web address & HTTPS), and R2 backups (System → System backups).
- Development-only switches: `YOAL_DEV_*`, `YOAL_STORAGE_GATEWAY_URL`.

---

## 5. Restore

### 5.1 When to use it

- SQLite corruption or an accidental destructive migration.
- Rebuilding a lost VPS (with the same release, environment and recovery kit).

Agents and Caddy keep serving the last desired state during a control-plane restore, so
static sites stay up. Restores do not reinstall Caddy/the agent or re-key WireGuard; see
§5.4 for a fresh VPS.

### 5.2 Same-host restore

```sh
sudo yoal-restore --yes
# or select a named replica from litestream.yml
sudo yoal-restore --yes --from offsite
```

Steps performed:

1. Stops `yoal-control-plane` and `yoal-litestream` (agents/Caddy remain up).
2. Snapshots the current database to `/var/lib/yoal/backups/pre-restore-<UTC>.db`.
3. Runs `litestream restore -config /etc/yoal/litestream.yml -o <tmp> <db>` to fetch the
   latest snapshot plus WAL frames from R2.
4. Runs `PRAGMA integrity_check`; refuses to swap in a corrupt file.
5. Atomically moves the restored file into place and removes stale `-wal`/`-shm`.
6. Runs the bundled forward-only migrator as `yoal` (`tools/yoal-migrate.ts`).
7. Starts the control plane, waits for `/run/yoal/control.sock`, then starts Litestream.
8. On health failure, restores the pre-restore snapshot automatically and exits non-zero.

Check afterwards:

```sh
systemctl status yoal-control-plane yoal-litestream --no-pager
journalctl -u yoal-control-plane -n 100 --no-pager
curl -sS --unix-socket /run/yoal/control.sock http://localhost/ -o /dev/null -w '%{http_code}\n'
```

### 5.3 Fresh-VPS disaster recovery (target < 15 min)

1. Provision Debian 13 at the same address or update DNS.
2. Run the installer with the **same version** as the lost host.
3. Copy the recovery kit to the new host (skip the export prompt at the end of the install).
   - The master key must be the original or existing secrets cannot decrypt.
   - `BETTER_AUTH_SECRET` comes back with the env file if the kit included it; if it is
     regenerated instead, every session and MCP token is invalidated.
4. Install Litestream (`/usr/local/bin/litestream`).
5. Run `yoal-restore --yes --recovery-kit <kit.age>`. It decrypts the kit (asking for the
   passphrase), installs the original `master.key` and, if included, `yoal.env` with the R2
   credentials, then restores the database. Without a kit, put both files in place by hand
   first (`systemctl stop yoal-control-plane`) and run `yoal-restore --yes`.
6. Re-issue certificates: Caddy obtains them automatically via DNS-01 on first start;
   confirm the Cloudflare token is in `/etc/caddy/cloudflare.token`.
7. Re-key WireGuard (control plane + homelab); the homelab dials out and agents reconcile.
8. Run the verification in §5.2 and the checks in §7.

### 5.4 What restore does not do

- It does not restore release artifacts; R2 is canonical and agents cache them.
- It does not restore hot ClickHouse telemetry (by design); cold Parquet remains in R2.
- It does not restore Caddy certificate files; they are re-issued.
- It does not touch R2; backups are never deleted by restore or uninstall.

---

## 6. Backup policy

| Data | Mechanism | Frequency / retention | RPO |
|---|---|---|---|
| SQLite | Litestream → R2 (`yoal-litestream.service`) | WAL sync ~1 s; snapshot every 24 h; 30-day retention | ≤ ~1 s |
| Release artifacts | Canonical in R2 (`releases/<sha256>.zip`, §2.3) | Lifecycle per project; last 10 + pinned in DB | n/a |
| Telemetry | Daily Parquet partitions in R2 (`telemetry/day=YYYY-MM-DD/…`, §2.3) | 48 h 1-minute + 90 d 1-hour in ClickHouse (not backed up, §3.6); Parquet long-lived | 24 h |
| Master key | Recovery kit: `age`-encrypted with a passphrase, shown once at install | Offline; re-export on rotation | n/a |
| Config/secrets | Offline encrypted copy of `/etc/yoal/yoal.env` + recovery kit | On change | n/a |
| Caddy config/token | `/etc/caddy/Caddyfile`, Cloudflare token | On change | n/a |

Notes:

- Enable R2 object versioning and a lifecycle rule for the SQLite prefix. Litestream
  retention (`720h`) is a floor; versioning protects against a bad snapshot.
- Keep the recovery kit and the env copy in different places. Losing the master key means
  losing every encrypted secret, even if the database restores.
- Verify the bucket is not in a different jurisdiction/lifecycle that expires objects
  early. R2 has no egress fees, so there is no reason to shorten retention aggressively.
- The restore drill (§8) is the only proof that the backup is usable. A green Litestream
  process is not evidence.

### 6.1 Installing Litestream

Releases from D272 on ship their own Litestream 0.5 (`<release>/litestream/litestream`, built in
CI from a pinned upstream commit and checked against a pinned sha256), and nothing has to be
installed. A host running such a release replicates on the **0.5 lineage**:

| | 0.3 lineage (before) | 0.5 lineage (D272) |
|---|---|---|
| Binary | `/usr/local/bin/litestream` | `/opt/yoal/current/litestream/litestream` |
| Config | `/etc/yoal/litestream.yml`, `litestream-identity.yml` | `/etc/yoal/litestream-v5.yml`, `litestream-identity-v5.yml` |
| Replica | `yoal/sqlite/`, `yoal/identity-sqlite/` | `yoal/sqlite-v5/`, `yoal/identity-sqlite-v5/` |
| State | `<db dir>/.<db>-litestream` | `<db dir>/.<db>-litestream-v5` |

The update that first ships the binary moves the host over: converge writes the 0.5 configs, points
`yoal-litestream` (and `yoal-litestream-identity`, which it now also refreshes and starts) at them
and restarts it; the first 0.5 snapshot is a full copy. 0.5 cannot read a 0.3 replica, so the old
one is left in place until its 720 h retention passes, and a restore older than the move reads it
with the 0.3 binary. **Which lineage is live is the unit's `ExecStart`** (`systemctl cat
yoal-litestream`); `yoal-restore` and the drill read it from there. A rollback to a release without
the binary renders the 0.3 units again and that lineage resumes; nothing of the 0.3 setup is
removed. The 0.5 configs start with a `# Managed by Yoal` line: while it is there an update replaces
the file; delete it to keep local edits.

Before D272, the release workflow did not compile Litestream. On such a release, install the
upstream binary at `/usr/local/bin/litestream` (see <https://litestream.io/install/>), verify its
checksum, then enable replication:

```sh
sudo systemctl enable --now yoal-litestream.service
sudo systemctl enable --now yoal-restore-drill.timer
sudo journalctl -u yoal-litestream -n 50 --no-pager
```

With R2 configured, the installer always writes `/etc/yoal/litestream.yml`, the Litestream
and restore-drill units, `yoal-alert@.service`, and the `yoal-restore` /
`yoal-restore-drill` / `yoal-alert` commands. It enables the units only when `litestream`
is on `PATH`; otherwise it warns and leaves them disabled, so nothing crash-loops at boot.
Only the binary has to be installed by hand, or let **System → System backups** (§4.3) install the
pinned Litestream release and enable everything when you save the R2 credentials.

### 6.2 Recovery kit

`yoal-recovery-kit` (`scripts/recovery-kit.ts`) writes a standard armored **age** file in
passphrase mode, so stock `age -d` can also open it. The kit holds the master key, its
fingerprint (first 16 hex of its sha256) and, with `--include-env`, `yoal.env`.

```sh
sudo yoal-recovery-kit export --include-env     # /root/yoal-recovery-kit-<host>-<date>.age, 0600
sudo yoal-recovery-kit verify <file>            # decrypts in memory, compares the fingerprint
sudo yoal-recovery-kit import <file> [--restore-env] [--force]
```

- The installer offers an export at the end of a fresh interactive install.
- An empty passphrase generates one and prints it once; typed passphrases need 12+ characters.
  `--passphrase-file` (or `YOAL_RECOVERY_PASSPHRASE_FILE`) for automation.
- Copy the kit off the server, then delete it there (`shred -u`). Keep the passphrase apart
  from the file. Re-export after every master-key rotation (§11).
- `import` refuses to replace a different master key without `--force` and keeps any replaced
  file as `*.pre-recovery-<UTC>`.
- A sealed key (`master.key.cred`) is read with `systemd-creds decrypt`, so `export` and
  `verify` must run as root on the host that sealed it. `import` writes into the store the host
  uses: on a sealed host it seals the kit's key again with this machine's TPM2/host key; on a
  host with no key yet it writes `master.key`, which the next installer run seals. A sealed key
  that no longer opens (rebuilt machine, TPM cleared, `/var/lib/systemd/credential.secret`
  lost) counts as different: `import --force` replaces it.
- The sealed file is useless off its machine. That is the point, and it is why the kit, not a
  copy of `/etc/yoal`, is the backup of the master key.

---

## 7. Monitoring and alerts

### 7.1 Signals

- Control plane and agent expose Prometheus `/metrics` (the control plane also serves
  `/metrics/<area>`, docs/METRICS.md). There is no OTLP export.
- `journalctl -u yoal-control-plane|yoal-agent|caddy|yoal-litestream`.
- Workload stdout/stderr is drained to the dashboard's Logs tab (7-day retention, 500k-row ceiling)
  and `yoal logs <project>` reads the same ordered events. Raw Caddy access logs stay on the node.
- The drill writes `/var/lib/yoal/drill/status.json` (`ok`, timestamp, reason).
- `systemd-analyze security <unit>` for sandbox drift.
- Litestream: check R2 object age under `yoal/sqlite` (the newest WAL segment
  should be seconds old). A running process with no recent objects is a silent failure.

### 7.2 Default alerts (DESIGN §8)

| Condition | Severity | First response |
|---|---|---|
| Node offline > 2 min | page | Check WireGuard, agent unit, control-plane connectivity. |
| Disk > 85% | warn | Find release cache growth / logs; GC old deployments. |
| Certificate expiring < 14 d (critical < 3 d) | warn | Check Cloudflare token and DNS-01; `caddy reload`. |
| 5xx spike after promote (≥ 20 requests, ≥ 5% 5xx and ≥ 2× the pre-promote rate, within 30 min) | page | Roll back the production pointer; inspect the release. |
| Failed backup or restore drill | page | Run §5.2 / §8.3; do not assume the backup is good. |
| Litestream restart loop | warn | Check R2 credentials/endpoint and bucket permissions. |

Wire email (SES SMTP), a generic webhook (Home Assistant, anything that takes JSON) and/or the chat
channels (Discord, Slack, Telegram, ntfy; System → Notification channels → Chat & push channels) through the
`Notifier` interface (`packages/core/src/notify.ts`, `notify-chat.ts`). Each chat channel is sent a test
alert before it is saved, and every request times out after 10 s so a dead endpoint cannot stall the
maintenance loop. `yoal-restore-drill.service` and `yoal-litestream.service` ship with
`OnFailure=yoal-alert@%n.service`, which sends the alert through `YOAL_ALERT_WEBHOOK`, the chat channels and/or
SMTP directly (it works with the control plane down) and includes the drill's
`status.json` reason. System → System backups shows the latest drill result and unit states.

Each built-in alert can be turned off, routed to particular channels and given its own threshold
on Alerts → System alerts (thresholds above are the defaults). Beyond these built-in alerts, org owners can define **metric alert rules** over the ClickHouse
telemetry (site down, error rate, latency, database/storage down, traffic stopped) on the Alerts
page; they use the same notifiers and show in one history with the system alerts. See
[ALERTS.md](./ALERTS.md).

Quick checks:

```sh
systemctl list-timers 'yoal-*'
journalctl -u yoal-restore-drill -n 100 --no-pager
cat /var/lib/yoal/drill/status.json
journalctl -u yoal-litestream -n 100 --no-pager
```

### 7.3 Health probes of copies on other nodes (security note)

An app spread over several nodes with a `healthPath` is probed by every ingress every
`replicas.healthIntervalSeconds`: a copy on another node is reached through that node's Caddy,
with the route's own `Host` and no session cookie. On a protected route (`platform`, `password`,
a policy; preview routes are `platform` by default) the node holding the copy answers such a probe
before its access check when all of these hold: the method is `GET` or `HEAD`; the cleaned path is
exactly the app's `healthPath` (case-sensitive, no wildcard); and the connection's own peer address
(Caddy `remote_ip`; `X-Forwarded-For` and other headers are never consulted) is inside the managed
overlay CIDR. Caddy's matchers compare a cleaned path, so `//healthz`, `/./healthz`,
`/admin/../healthz`, `%2F` and `%2e%2e` spellings and `/healthz?x=1` all match. None of them
reaches the app as sent: the request is rewritten to exactly `healthPath` with an empty query, and
only the app's status code comes back, with an empty body and none of the app's headers.

**What is exposed:** whether this app's health path is up or down (its status code), and only to
fleet nodes: anything that can open a connection from an overlay address, which includes every
process app and container on any node, since they send from the node's overlay address. No
path, query, body or header of the app is readable this way; everything else on the route needs
a session. The probe's request headers and method (`GET` or `HEAD`) do reach the app, so a health
path should not change its status based on them.

A health path that is not a plain literal (it contains `*`, `%`, `{`, `?` or a space) gets no
exemption.

**Known gap: bring-your-own networks.** A node with `network_mode: external` has no overlay CIDR,
and its desired state does not list the ingress addresses that probe it (no peers, and only an
ingress carries `upstreams`). Its protected copies are never exempt, so the ingress marks them
unhealthy and sends them no traffic: a protected app spread over an external-network fleet serves
only from a copy on the ingress itself, if it has one. Public apps are unaffected. Closing this needs the ingress
addresses in desired state, which is not built.

---

## 8. Restore drill

The timer runs `yoal-restore-drill.service` on the 1st of each month at 04:17 with up to
30 minutes of jitter (`Persistent=true`). It is enabled by the installer only once R2 is
configured.

### 8.1 Procedure

1. Quiesce: stop `yoal-litestream` and `yoal-control-plane`. Agents/Caddy keep serving.
2. `litestream restore` the latest snapshot + WAL frames into
   `/var/lib/yoal/drill/run-<UTC>/restored.db`.
3. `PRAGMA integrity_check`.
4. Fingerprint both databases: table list, row counts, and a SHA-256 over every row ordered
   by primary key (`scripts/yoal-db-fingerprint.ts`).
5. Compare the two JSON documents byte-for-byte. Any difference is a failure.
6. Restart services, verify the control plane socket, then prune old successful runs
   (keep `YOAL_RESTORE_DRILL_KEEP`, default 3). Failed runs are kept for inspection.

Manual run:

```sh
sudo yoal-restore-drill
sudo journalctl -u yoal-restore-drill -n 100 --no-pager
```

### 8.2 Why the brief stop

Comparing a live WAL while writes are in flight produces false mismatches. Stopping
Litestream lets it flush its final frames; stopping the control plane removes new writes.
The window is seconds and sites continue to serve cached state. If a zero-downtime check
is required, `YOAL_DRILL_NO_QUIESCE=1` compares best-effort but may fail spuriously.

### 8.3 Failure handling

A non-zero exit means the backup is not currently restorable or not identical. Do not
ignore it:

1. Read `status.json` and the retained run directory (`restored.json`, `live.json`, logs).
2. Check R2 reachability, credentials, bucket lifecycle/versioning and Litestream logs.
3. Run a manual restore into a scratch directory and inspect table differences.
4. If the live DB is corrupt but R2 is good, run `yoal-restore --yes`.
5. If both are bad, use the newest pre-upgrade/pre-restore snapshot in
   `/var/lib/yoal/backups` and open a postmortem; adjust retention.

The drill never deletes the live database. Its only production side effect is the brief
service stop and a scratch directory under `/var/lib/yoal/drill`.

---

## 9. Single point of failure (today)

Until the HA work in [CLUSTERING.md](./CLUSTERING.md) ships (D107), a one-VPS install has no
automatic ingress failover, no second control plane, and no replicated SQLite beyond Litestream.

Consequences today:

- **VPS lost** → control plane, Caddy ingress and edge-placed sites are down. Homelab
  nodes keep their cached state but have no public ingress. Recovery is the §5.3 runbook,
  targeting under 15 minutes.
- **Control plane crash** → dashboard/API/MCP down; agents keep serving the last desired
  state and systemd restarts the app.
- **R2 unreachable** → new deploys/uploads fail; existing sites are unaffected.
- **Homelab offline** → homelab-placed projects return a branded 503 after health checks;
  edge-placed projects keep serving.

Keep DNS TTLs low enough that repointing the A/AAAA records to a replacement VPS is
minutes, not hours. Multi-ingress (DNS failover, Cloudflare Load Balancing or Tunnel), a
control-plane standby and database replicas are planned in CLUSTERING.md §6–§9 (ROADMAP,
"Clustering & HA").

---

## 10. systemd sandboxing rationale

| Directive | Why |
|---|---|
| `ProtectSystem=strict` | `/usr`, `/boot`, `/etc`, `/opt` become read-only. The only writable paths are explicit `ReadWritePaths=`; a compromised Bun process cannot persist in `/usr` or edit its own units. |
| `ReadWritePaths=` | Least-privilege allowlist: control plane and agent `/var/lib/yoal` + `/run/yoal`; ClickHouse only `/var/lib/yoal/clickhouse`; Litestream `/var/lib/yoal`; drill `/var/lib/yoal` + `/run/yoal`; `yoal-caddy.service` (when adopted) only `/var/lib/yoal/caddy` + `/run/yoal`. |
| `NoNewPrivileges=yes` | No setuid escalation from a compromised service. v1 needs no runtime root (D26). |
| `PrivateTmp=yes` | Private `/tmp` and `/var/tmp`, so services cannot signal or poison each other through shared temp files. The drill's scratch lives under `/var/lib/yoal`, not `/tmp`. |
| `PrivateDevices=yes` | No raw device access. Caddy binds 80/443 with `CAP_NET_BIND_SERVICE`, not root. |
| `ProtectHome=yes` | Home directories are empty/inaccessible. |
| `ProtectKernel*`, `ProtectClock`, `ProtectHostname`, `ProtectControlGroups` | Blocks kernel module loading, sysctl changes, clock/hostname tampering and cgroup escapes. |
| `RestrictAddressFamilies=` | Control plane: `AF_UNIX AF_INET AF_INET6` (R2/SES/Cloudflare). `yoal-caddy.service`: same. Agent: adds `AF_NETLINK` for interface stats. No packet sockets. |
| `RestrictNamespaces=yes` | No unprivileged namespace creation. |
| `RestrictSUIDSGID=yes` | Files created by the service cannot gain setuid/setgid bits. |
| `LockPersonality=yes`, `SystemCallArchitectures=native` | No 32-bit ABI or personality switching. |
| `SystemCallFilter=@system-service + io_uring` | Removes privileged/mount/obsolete syscalls. Bun needs the io_uring syscalls on some kernels; they are explicitly allowed. If a future Bun release adds a syscall, add it here rather than dropping the filter. |
| `MemoryMax=` | Control plane 1 GB (room to buffer a full 500 MiB artifact upload), agent 192 MB, ClickHouse 1 GB by default, 4/3 of `YOAL_CLICKHOUSE_MEMORY_MB` (its own `max_server_memory_usage` stops it at 768 MiB first), Litestream 256 MB, drill 1 GB, `yoal-caddy.service` 256 MB. Bounds a runaway Bun/ClickHouse process on a 4 GB VPS. |
| `TasksMax=`, `LimitNOFILE=` | Prevents fork/descriptor exhaustion. |
| `LoadCredentialEncrypted=master-key:…` / `LoadCredential=master-key:…` | The master key is placed in the service's credential directory (`%d`), not the environment, and is not readable by other services. When it is sealed (`/etc/yoal/master.key.cred`, §1), systemd decrypts it with the TPM2/host key only into that directory, so no plaintext copy exists on disk; the `yoal-master-key.conf` drop-in clears the unit body's `LoadCredential=` line (an empty assignment resets the list) and adds the encrypted one. Without `systemd-creds`, `/etc/yoal/master.key` stays `0400 root`. ClickHouse gets its `config.xml`/`users.xml` with `LoadCredential=`, so `yoal-clickhouse` never needs to traverse `/etc/yoal`. |
| `CapabilityBoundingSet=` (empty) | Control plane, agent, ClickHouse, Litestream and drill have no capabilities (ClickHouse logs that it lacks `CAP_SYS_NICE`/`CAP_IPC_LOCK`/`CAP_NET_ADMIN`; it works without them). `yoal-caddy.service` keeps only `CAP_NET_BIND_SERVICE`. |
| `yoal-builder.service` | Root, because only root can start a transient unit as another user. It keeps only `CAP_CHOWN`/`CAP_DAC_*`/`CAP_FOWNER` (hand a checkout and its isolated cache `data/` dir to `yoal-build`, then read and delete them). Each build unit runs as `yoal-build` with `NoNewPrivileges`, `ProtectSystem=strict`, `ReadWritePaths=` its checkout, at most one `BindPaths=` mount for its own project/trust/package-manager cache `data/` directory inside scratch `HOME` (D504; `$YOAL_BUILD_DIR/caches` stays `0700 root` so builds cannot traverse sibling caches), `InaccessiblePaths=` for `/etc/yoal`, `/var/lib/yoal`, `/run/yoal`, `/srv/yoal` and `/run/yoal-workloads`, no capabilities, and `TasksMax=1024`. The build gets only `HOME`, `PATH`, `CI` and the single package-manager cache env var, never the daemon's environment. |
| `ProtectProc=invisible` (control plane, ClickHouse) | Hides other processes. `ProcSubset=pid` is deliberately not set because Bun and ClickHouse read `/proc/cpuinfo` and `/proc/meminfo`; the agent also needs `/proc` for node metrics. |
| Setgid `/run/yoal` | The alternative to a root socket helper: socket ownership is controlled by directory group inheritance, and no service joins another's primary group. |

**Caddy runs as the packaged `caddy.service`.** The installer installs Caddy from the official apt
repository and keeps the package's unit and its sandboxing, adding only two drop-ins:
`yoal-admin-socket.conf` (`SupplementaryGroups=yoal`, `chmod 0660` on the admin socket) and
`yoal-restart.conf` (`Restart=on-failure`, `RestartSec=2`, `StartLimitIntervalSec=0`, because the
package's unit has no `Restart=` and a crashed Caddy would take every site on the node down).
Existing hosts get `yoal-restart.conf` without a reinstall: a control-plane host from release
convergence at its next `yoal-update-self`, and every node (workers included, which update through
the helper's `node/update` and never run convergence) from `yoal-helper`, which writes it on each
start when `caddy.service` is installed and runs `systemctl daemon-reload`. Neither restarts Caddy
to apply it.
Caddy's admin API is never on TCP `:2019` (D7): the bootstrap Caddyfile puts it at
`/var/lib/caddy/admin.sock` (mode `0660`, group `caddy`) and the agent is the only consumer
(`YOAL_CADDY_ADMIN_SOCKET`, detected by the installer and written into the agent unit).

`scripts/systemd/yoal-caddy.service`, with the hand-maintained `yoal-agent.service` and
`yoal-control-plane.service` beside it, is a hardened alternative that no installer or updater
writes: Caddy as `caddy` in group `yoal-caddy`, the release's own binary
(`/opt/yoal/current/caddy/caddy`), data under `/var/lib/yoal/caddy`, the admin socket at
`/run/yoal/caddy-admin.sock`, config `/etc/caddy/yoal.Caddyfile`, and the directives in the
table above. Its group, runtime-directory ownership, Caddyfile and admin socket all differ from an
installed host, so adopting it is a manual migration this runbook does not cover. The updater
prefers `yoal-caddy.service` when it exists; the installer-generated units use the `caddy` group.

Review drift with:

```sh
systemd-analyze security yoal-control-plane.service
systemd-analyze security yoal-agent.service
systemd-analyze security yoal-builder.service
systemd-analyze security yoal-clickhouse.service
systemd-analyze security caddy.service
```

---

## 11. Master key rotation

The master key is a key-encryption key (KEK). It does **not** encrypt deployment data
directly: each org has a data key (DEK), and the master key wraps those DEKs. It also seals a
few platform values itself. `SEALED_STORES` in `scripts/rotate-master-key.ts` lists every one,
and rotation re-wraps all of them (D489):

| Table and column | What it holds |
|---|---|
| `org_keys.wrapped_key` | Each org's data key. Every secret, database, storage, broker, email and backup-target credential is sealed with a data key, so none of those change. |
| `git_sources.webhook_secret` | Git webhook secrets for project builds |
| `pipeline_repositories.webhook_secret` | Pipeline webhook secrets |
| `ingress_certificates.key_sealed` | TLS private keys (ACME and uploaded) |
| `signing_keys.private_sealed` | Token signing keys (OIDC, user pools, registry and the rest of the ring) |
| `node_ca.key_sealed` | The node CA private key |
| `settings` row `pipelines.oidc.signing_key` | The legacy pipeline OIDC key, published until old tokens expire |

Rotation therefore re-wraps a small number of values; it does not re-encrypt any secret or
release. Replacing the key file with a new random one **without re-wrapping** makes every
existing secret undecryptable: never do that by hand, use `yoal-rotate-master-key`. Before
D489 the command re-wrapped only the first two rows of the table: a host rotated with an
older build has unreadable certificate, signing, node CA and pipeline webhook values, and the
dry run below names them. Restore the previous key from its recovery kit (§6.2), then rotate
again with the current build.

### 11.1 Prepare

1. Confirm the latest Litestream snapshot is current and a drill has passed recently.
2. Make sure you have a recovery kit for the **current** key (`sudo yoal-recovery-kit verify
   <kit>`, §6.2). Older Litestream snapshots and pre-update bundles stay on the old key, and that
   kit is how you open them later.
3. Check the key opens everything, without changing anything:

   ```sh
   sudo yoal-rotate-master-key --dry-run
   ```

   It prints how many values each store holds and the plan. It refuses, naming the table and
   row, if any value does not open with the current key.

The control plane stops for a few seconds during the rotation; sites keep serving. The
command refuses to run while a self-update (`yoal-update-self.service`) is running.

### 11.2 Rotate

```sh
sudo yoal-rotate-master-key          # asks for confirmation (type "rotate"); --yes skips it
```

`scripts/rotate-master-key.ts` works on whichever store the host uses (sealed
`master.key.cred` or plaintext `master.key`, §1) and keeps it, in this order:

1. Proves the current key unwraps every row, and refuses otherwise.
2. Snapshots the database to `/var/lib/yoal/backups/pre-key-rotation-<UTC>.db` (0600, still on
   the old key).
3. Generates the new key and stages it as `<store>.new` (sealed with `systemd-creds` when the
   live key is), then reads it back.
4. Stops both control-plane slots, since they hold the old key in memory.
5. Re-wraps in one SQLite transaction, which re-opens every row with the new key before it
   commits. The same transaction writes the audit entry `platform.master_key_rotate` (actor
   `system`, `yoal-rotate-master-key`): one platform row with the counts per store, and one row
   in each org's audit log whose data key was re-wrapped. A rollback writes
   `platform.master_key_rotate_rollback`.
6. Copies the live key to `<store>.old` and renames the staged key over the live one.
7. Starts the control plane, waits for `/readyz` (`YOAL_HEALTH_TIMEOUT`, default 90 s), reads
   the key back the way the unit does and unwraps every row again.
8. Destroys `<store>.old` only then. If step 6 or 7 fails, the database is re-wrapped back,
   the old key is put back and the control plane restarted on it.

Every crash point leaves a key on disk that opens the database. Running the command again
finishes a rotation whose transaction committed (the staged key opens the database), or
discards a staged key that never committed. If neither key opens the database it stops and
points here: restore the key from the recovery kit (§6.2) or the snapshot from step 2.

No `daemon-reload` is needed: the unit reads the credential at start.

### 11.3 Verify and re-export

1. Open the dashboard and confirm an existing secret-backed deployment still activates.
2. Re-export the recovery kit now; the old kit no longer matches this host:
   `sudo yoal-recovery-kit export --include-env`.
3. Keep the previous kit (it holds the old key) until Litestream snapshots, the
   `pre-key-rotation-*.db` snapshot and pre-update bundles from before the rotation have aged
   out.
4. Expect the values derived from the key (HMAC or HKDF, never stored) to change:
   - storage instances with bucket event rules get a new notification token and restart once on
     the next reconcile;
   - open container-console sessions must reconnect;
   - workloads that pull from the built-in registry get a new pull password with their next
     activation, so redeploy before deleting a cached image on a node;
   - a GitHub App install or manifest flow that was open during the rotation fails its state
     check: start it again;
   - the log redaction fingerprints are rebuilt at start (nothing to do).
5. A warm standby (docs/CLUSTERING.md) still holds the old key, and promotion refuses because
   the fingerprint no longer matches. Enrol it again from the primary
   (`yoal ha control enrol <node>`, then `yoal ha control enrol --open … --code …` on the
   standby) before relying on it.
6. The audit log shows `platform.master_key_rotate`; check it is there.

Rotating `BETTER_AUTH_SECRET` (sessions) or `YOAL_SITE_COOKIE_SECRET` (protected-site
cookies) is independent: replace the value in `/etc/yoal/yoal.env`, restart the control
plane (and agent for the site-cookie secret), and expect existing sessions/cookies to be
invalidated. Rotate R2 keys in Cloudflare, update the env file, then restart Litestream and
the control plane.

---

## 12. Troubleshooting

| Symptom | Check | Fix |
|---|---|---|
| Control plane won't start | `journalctl -u yoal-control-plane -n 100` | Usually missing `YOAL_PLATFORM_ORIGIN`/`BETTER_AUTH_SECRET` in the env file, or the master key missing. A sealed key that no longer opens (`Failed to decrypt` in the journal, after a rebuild or TPM clear) needs `yoal-recovery-kit import <kit> --force` (§6.2). |
| Caddy can't reach the control plane | `ls -l /run/yoal`, `namei -l /run/yoal/control.sock` | `/run/yoal` must be `2770 root:caddy`; control plane needs `SupplementaryGroups=caddy`. |
| Agent can't use Caddy admin | `ls -l /var/lib/caddy/admin.sock` | Socket must be `0660` and group `caddy`; agent needs that supplementary group. Never expose `:2019` as a workaround. |
| Litestream exits immediately | `journalctl -u yoal-litestream` | Missing/incorrect `R2_*` in `yoal.env` (an old `litestream.yml` may still use `YOAL_R2_*`); `R2_ENDPOINT` must be the R2 S3 URL, region `auto`. |
| Telemetry unavailable | `systemctl status yoal-clickhouse`, `curl -s 127.0.0.1:18123/ping`, `journalctl -u yoal-clickhouse -n 100`, and on a renamed host `systemctl status skiff-clickhouse` | Re-run `sudo yoal-platform-config telemetry on` (it repairs and restarts ClickHouse and prints why it could not). Not installed at all is normal: install it from System → Charts & metrics. `Authentication failed` in the control-plane log means `users.xml` and `yoal.env` disagree, or a pre-rename `skiff-clickhouse.service` still owns port 18123; the same command regenerates `users.xml` and retires the old unit. `Read-only file system` or `Permission denied` in the unit log means a hand-converted host still points the config at, or leaves the store owned by, the old names — the same command fixes both (§3.6). |
| Restore says "no snapshots" | R2 prefix/lifecycle, credentials | The replica path is `yoal/sqlite` in `/etc/yoal/litestream.yml`; confirm objects exist there; run a drill. |
| Update stuck at **Test boot** / canary | `yoal-update-self status`, `journalctl -u yoal-update-self -n 200` | Stop the unit, `yoal-update-self recover`, retry. Installs older than 0.6.7 need one `update --no-canary` bootstrap: [§4.1.1](#411-recovering-a-stuck-or-failed-update). |
| `yoal-recover.sh` download returns 404 | `gh release list --repo KieranHolroyd/yoal` | `/releases/latest` can resolve to a CLI release; pin the platform tag instead: [§4.1.1](#411-recovering-a-stuck-or-failed-update). |
| Restore fails health check | Journal + `status` | The pre-restore snapshot was restored automatically; inspect the release/migrations. |
| Drill fails with table differences | `diff` of `live.json` / `restored.json` | R2 lag, wrong bucket, or writes during a no-quiesce run. Re-run with quiescing. |
| App cannot reach its database (gateway on) | `yoal ha attachments`, `ss -ltnp` on the node | §3.10 runbook: mode `none` means redeploy or `yoal ha migrate attachments`; a TLS error means the install CA (`yoal ha ca`). |
| Disk > 85% | `du -sh /opt/yoal/releases /var/lib/yoal/* /var/log` | GC releases, rotate journald, prune drill runs/backups. |
| `systemd-analyze security` score regressed | Unit diff | Reinstall the release units; local drop-ins may weaken sandboxing. |

Emergency access: SSH is key-only; on the edge prefer SSH over WireGuard and keep a
key-only break-glass path. Do not open the Caddy admin API or the control plane to the
internet while debugging.

---

## 13. Assumptions in this delivery

- The systemd units are checked in at `scripts/systemd/` (the release bundle ships them as
  `systemd/`); the installer is the only writer of `/etc/systemd/system/yoal-*.service`.
- The release bundle includes the matching Bun runtime, a production-only hoisted
  `node_modules` tree (adapter-bun externalises dependencies), migrations, ops scripts,
  `litestream.yml` and units, so a `curl | sh` install is self-contained. ClickHouse is not
  in the bundle: the installer/updater downloads the pinned official build from GitHub (§3.6).
- Litestream is installed separately (`/usr/local/bin/litestream`); the installer detects
  it and enables replication only when R2 is configured. It is not compiled by the release
  workflow.
- Bun `1.4.4`, Caddy `2.11.8` and `caddy-dns/cloudflare` `v0.2.4` are pinned in the release
  workflow. Bump them together and re-run the drill.
- Master-key rotation is the host command `yoal-rotate-master-key` (§11), not a `yoal` or API
  surface: it needs root, stops the control plane, and works on the key file directly. The
  master key is sealed with `systemd-creds` on systemd 250+ (Debian 13 ships 257); on a TPM2 host
  without a PCR policy, so firmware and Secure Boot updates cannot lock the control plane out.
  The setup wizard
  (DESIGN §12) is implemented for the owner account and instance checks (§3.5, D102); domains,
  Cloudflare, R2 and SMTP are still configured by the installer and Settings.
- `BETTER_AUTH_SECRET` can be regenerated on a fresh-VPS restore at the cost of invalidating
  sessions; the master key cannot, so the recovery kit and an encrypted env copy are part of
  the backup policy.
