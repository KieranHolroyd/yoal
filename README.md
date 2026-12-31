<p align="center">
  <img src="apps/control-plane/src/lib/assets/favicon.svg" width="112" height="112" alt="Yoal logo: an orange sail above a white hull on a navy tile">
</p>

<h1 align="center">Yoal</h1>

<p align="center">
  <b>Your own little cloud. Ship sites to your domain from a CLI, a dashboard, or your AI agent.</b>
</p>

<p align="center">
  Yoal is a lightweight, self-hosted deploy platform for one VPS and a few nodes. Deploy static sites,
  get a preview URL for every deployment, then promote or roll back instantly. It comes with an
  operations dashboard, and AI agents can drive it as a first-class client over MCP.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-f0743a?style=flat-square"></a>
  <a href="https://github.com/KieranHolroyd/yoal/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/KieranHolroyd/yoal/ci.yml?branch=main&style=flat-square&label=CI"></a>
  <a href="https://www.npmjs.com/package/@yoal/cli"><img alt="npm: @yoal/cli" src="https://img.shields.io/npm/v/@yoal/cli?style=flat-square&label=yoal%20CLI&color=1b2235"></a>
  <img alt="Built with Bun" src="https://img.shields.io/badge/built%20with-Bun-1b2235?style=flat-square&logo=bun&logoColor=white">
  <img alt="Agent-drivable over MCP" src="https://img.shields.io/badge/agents-MCP%20%2B%20OAuth%202.1-f0743a?style=flat-square">
  <img alt="Status: early development" src="https://img.shields.io/badge/status-early%20development-1b2235?style=flat-square">
</p>

<p align="center">
  <a href="#why-yoal">Why Yoal</a> ·
  <a href="#what-works-today">What works</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#for-agents-mcp">For agents</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#security-model">Security</a> ·
  <a href="#development">Development</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="#license">License</a>
</p>

<br>

> **"Deploy `./dist` as `launch-page`, and give me a share link that expires on Friday."**
>
> Your agent calls `deploy_site`, then `create_share_link`. You get a preview URL, a link that
> expires on Friday, and an audit-log entry recording who did it and how.

> [!NOTE]
> **Yoal is newly open source and still early.** The v1 static platform is feature-complete apart from
> a few release items. v2 (process apps, containers, git builds, custom domains, named
> environments) has its backend in place, and installer and release wiring are still in progress.
> Expect rough edges and breaking changes before 1.0. Issues and PRs are welcome.

## Why Yoal

- **Yours.** One Debian/Ubuntu VPS, your domain, your object store. No per-seat pricing, no
  vendor lock-in, and if the control plane goes down, your sites keep serving.
- **Small.** Bun, SQLite and Caddy (plus an optional small ClickHouse for telemetry). There's no Kubernetes, no Docker requirement and no
  external database, so the whole platform fits on a small VPS.
- **Immutable by default.** Every deploy is a content-addressed release with its own preview URL.
  Promote and rollback only move a pointer and swap a symlink, so they finish almost instantly
  and can't half-apply.
- **Agent-native.** A full MCP server with OAuth 2.1 (CIMD and DCR, PKCE, consent with permission
  subsets, scope step-up) and human confirmation before destructive actions. Your agent can do
  exactly what its token allows and nothing more.
- **One brain, five surfaces.** The dashboard, optional in-dashboard assistant, REST API, MCP
  server and `yoal` CLI all call the same service layer, so no surface can do more than another
  and every action is audited the same way.
- **Operable.** Prometheus metrics, a Logs Explorer, traffic and error telemetry, alerts (email,
  webhook, chat, SMS and push) and a notification inbox, Litestream backups to R2, a monthly
  restore drill, a recovery kit, and self-update with rollback from the dashboard.

## What works today

| | |
|---|---|
| **Deploy** | Inline uploads (≤ 5 MB) or presigned R2 uploads; `_redirects`, `_headers` and `yoal.json` compiled to Caddy routes; precompressed `br`/`gzip`; SPA mode; preview URLs; promote, rollback and retention GC |
| **Access** | Public, password-protected or platform-login sites via `forward_auth`; share links with limits and instant revocation |
| **Accounts** | Email + password, passkeys, GitHub, magic links, TOTP 2FA (owners must prove a passkey or TOTP each session), first-run setup wizard, orgs, member invites, roles, API keys |
| **Fleet** | Node agents with desired-state reconciliation, an on-disk release cache and heartbeats; wildcard TLS via DNS-01; a branded 503 with `Retry-After` when a node is down |
| **Observe** | Dashboard for fleet, projects, deployments, traffic, errors, logs and the audit log; a top-level Errors service with Sentry-compatible app error tracking (auto-linked projects or off-platform targets, issues, stacks, resolve/ignore, DSN and one-line browser snippet); `/metrics` on the control plane and agents; optional ClickHouse telemetry with custom dashboards; alerts for offline nodes, disk, certs, backups and 5xx spikes after a promote, plus metric alert rules, sent by email, webhook, Discord, Slack, Telegram, ntfy, SMS or Web Push |
| **Recover** | Litestream → R2, scripted restore, monthly drill, age-encrypted recovery kit, atomic release switch with automatic rollback |
| **Managed services** | Postgres 16–18 databases (MySQL, MariaDB, MongoDB, Valkey, Redis and ClickHouse too, with lifecycle, credential rotation and the studio) and RustFS S3-compatible object storage as tier-3 containers: attachments with scoped credentials, Railway-style env suggestions from `.env`/code, one-click linking, usage charts, soft delete and restore, human-only credential reveal, scheduled/verified backups and restore-to-new, PgBouncer pooling, an extension allowlist with slow queries, a native database studio with a data grid and query editor for every engine (read-only by default, write mode with `database:update`), and staged credential rotation ([DATABASES.md](./docs/DATABASES.md), [OBJECT-STORAGE.md](./docs/OBJECT-STORAGE.md)) |
| **Functions** | Workers-compatible functions on a pinned workerd runtime, bundled by Yoal (no Wrangler needed), with cron triggers and `yoal wrangler dev` for local runs ([FUNCTIONS.md](./docs/FUNCTIONS.md)) |
| **Git & pipelines** | Deploy from GitHub (via Yoal's GitHub App), GitLab, Gitea or Forgejo; a preview for every pull request; workflows in GitHub Actions syntax on builder nodes; a built-in container registry with deploy on push, OIDC trusts, mirrors and signatures ([PIPELINES.md](./docs/PIPELINES.md), [REGISTRY.md](./docs/REGISTRY.md), [FORGES.md](./docs/FORGES.md)) |
| **Cron & jobs** | Cron schedules that call URLs, database functions, queues, functions, apps and jobs; scheduled one-off and recurring jobs with concurrency and timeout limits ([CRON.md](./docs/CRON.md)) |
| **Logs** | A Logs Explorer over app output, builds, jobs, pipelines, databases, storage, brokers, clusters and edge requests: one query language, live tail, patterns, Compare and Why?, OTLP/HTTP ingest and drains ([LOGS.md](./docs/LOGS.md)) |
| **AI** | One OpenAI-compatible gateway for CPU model servers (embeddings, OCR, moderation, speech, chat) and external providers, with scoped keys, budgets, aliases and usage ([AI.md](./docs/AI.md)) |
| **Queues & email** | Managed NATS JetStream brokers with queues, peek/send/redrive/purge and event rules ([BROKERS.md](./docs/BROKERS.md)); outbound email from verified domains through Yoal's own MTA, with DKIM, suppressions and activity ([EMAIL.md](./docs/EMAIL.md)) |
| **Assistant** | Optional in-dashboard chat over the same MCP tools, one agent with every tool, click-to-confirm destructive actions, and a guided tour that navigates and spotlights elements ([ASSISTANT.md](./docs/ASSISTANT.md)) |
| **Cloud shell** | A browser terminal per person with the `yoal` CLI signed in and a persistent home disk ([CLOUD-SHELL.md](./docs/CLOUD-SHELL.md)) |
| **v2 preview** | Sandboxed systemd process apps, Podman Quadlet containers, Compose stacks, git builds on a builder node, custom domains with TXT verification, named environments, per-node workload budgets |
| **Kubernetes preview** | Managed k3s tenant clusters on nodes with the optional component, with routes, backups and pod logs ([KUBERNETES.md](./docs/KUBERNETES.md)) |
| **HA (opt-in)** | Behind one switch and hidden on single-server installs: a warm control-plane standby, Postgres replicas with failover, shared certificates, node drain and failover drills. Failover is manual by default ([CLUSTERING.md](./docs/CLUSTERING.md)) |

## Quick start

Not sure which setup fits? [Choose your setup](packages/docs/content/getting-started/choose-your-setup.md)
compares a server with a domain, a server reached by its IP address and the Terraform modules in
[`deploy/`](deploy/README.md), with the installer flags for each. Runnable apps for each runtime are in
[`examples/`](examples/README.md).

### 1. Install the platform on a server

You need a Debian or Ubuntu server on x86_64 and root access. The installer installs everything
else itself, including Caddy and Podman. To check the server first without changing anything, add
`--check` (`… | sudo sh -s -- --check`).

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh
```

That installs the newest stable release, and the server then updates only to promoted stable
releases. To run the latest build instead, install from canary, which gets every release:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- --canary
```

You can switch later with `sudo yoal-update-self channel stable|canary`.

`install.sh` only fetches Bun and the repository. Everything else is in
[`scripts/install/main.ts`](scripts/install/main.ts): preflight checks, users and directories,
secrets, build, the atomic release switch, systemd units, Caddy hand-off, edge-node enrollment,
a health check, and rollback if anything fails. Pass `--dry-run` to see the plan, `--upgrade` to
update, or `--help` for every option.

The full runbook (host layout, environment, backups, restore, key rotation) is in
[`docs/OPS.md`](docs/OPS.md).

### 2. Create the owner account and sign in

The installer ends by printing a one-time setup link, `https://control.example.com/setup?token=…`.

1. Open it and create the owner account: your name, email, a password and a passkey or
   authenticator app. Lost the link? Run `sudo cat /etc/yoal/setup-token` on the server and open
   `/setup?token=<token>`.
2. Sign the CLI in from your own machine. It opens your browser so you can approve it:

```sh
npm install -g @yoal/cli                        # or: bun add -g / npx @yoal/cli
yoal login --url https://control.example.com    # or http://<server-ip> without a domain
```

### 3. Deploy from your terminal

```sh
yoal deploy ./dist                              # zip, upload, promote
# Functions: a project with wrangler.jsonc is bundled by Yoal's own pinned bundler
yoal deploy .                                   # no Wrangler install needed to deploy
yoal wrangler dev                               # local Workers runtime, same as production
yoal status my-site
yoal rollback my-site                           # production back one deployment
```

For CI, skip the browser and use an API key: `YOAL_URL=… YOAL_TOKEN=yoal_… yoal deploy ./dist --json`.
See the [CLI README](apps/cli/README.md) for every command, profiles and JSON output.

### 4. Connect your agent

Point any MCP client that supports remote servers at `https://control.example.com/mcp`. For example,
in Claude Code:

```sh
claude mcp add --transport http yoal https://control.example.com/mcp
```

The client finds the authorization server on its own, so you approve it on a consent screen and
choose which permissions it gets.

## For agents (MCP)

Each MCP tool is a thin wrapper over the same `packages/core` call the dashboard uses. Tools carry
read-only, destructive and idempotent annotations. Deletes need a human to confirm through MCP
elicitation, and clients that don't support elicitation get a dashboard hand-off instead.

| Area | Tools |
|---|---|
| Identity & docs | `whoami` · `search_docs` · `read_docs` |
| Projects | `list_projects` · `get_project` · `create_project` · `update_project` · `delete_project` · `delete_projects` · `restore_projects` · `get_operation` · `get_task` · `cancel_task` |
| Deploy | `deploy_site` · `deploy_files` · `create_upload` · `finalize_upload` |
| Releases | `list_deployments` · `get_deployment` · `promote_deployment` · `rollback` · `list_builds` · `get_build` · `cancel_build` |
| Git & pipelines | `list_github_repositories` · `deploy_from_github` · `list_git_repositories` · `deploy_from_git` · `list_pipeline_runs` · `get_pipeline_run` · `check_workflows` · `dispatch_workflow` · `rerun_pipeline_run` · `cancel_pipeline_run` |
| Environments | `list_environments` · `create_environment` · `update_environment` · `delete_environment` · `deploy_to_environment` |
| Project secrets | `list_secrets` · `set_secret` · `delete_secret` |
| Previews, hooks & variables | `list_pull_request_previews` · `get_preview_settings` · `set_preview_settings` · `remove_pull_request_preview` · `list_deploy_hooks` · `create_deploy_hook` · `rotate_deploy_hook` · `revoke_deploy_hook` · `get_environment_variables` · `set_environment_variables` · `test_health` · `preview_deployment_change` |
| Custom domains | `list_domains` · `add_domain` · `check_domain` · `remove_domain` |
| Workloads & functions | `get_workload` · `get_function` · `invoke_function` · `run_function_cron` · `set_workload` · `get_scaling` · `scale_project` · `set_autoscaling` · `get_node_capacity` |
| Volumes | `list_volumes` · `create_volume` · `attach_volume` · `detach_volume` · `list_volume_snapshots` · `snapshot_volume` · `restore_volume` |
| Jobs (while the feature is on) | `list_jobs` · `create_job` · `update_job` · `pause_job` · `run_job` · `run_command` · `get_job_runs` · `get_job_run` · `cancel_job_run` · `delete_job` |
| Cron (while the feature is on) | `list_cron_schedules` · `get_cron_schedule` · `preview_cron_schedule` · `get_cron_runs` · `create_cron_schedule` · `update_cron_schedule` · `pause_cron_schedule` · `resume_cron_schedule` · `run_cron_schedule` · `delete_cron_schedule` |
| Containers (while the feature is on) | `inspect_container` · `list_container_files` · `read_container_file` · `restart_container` |
| Registry | `list_images` · `image_tags` · `preview_image_retention` |
| Databases & backups | `list_databases` · `get_database` · `get_database_logs` · `get_database_public_access` · `create_database` · `list_database_backups` · `list_backup_targets` · `create_backup_target` · `test_backup_target` · `get_backup_locations` · `set_backup_target_default` · `backup_database` · `restore_database` · `set_database_backup_policy` · `get_database_pitr` · `set_database_pitr` · `backup_database_pitr` · `restore_database_to_time` · `backup_all_databases` · `update_database` · `restart_database` · `list_database_replicas` · `get_database_failover` · `plan_database_upgrade` · `create_database_replica` · `delete_database_replica` · `rotate_database_credentials` · `list_database_credentials` · `create_database_credential` · `rotate_database_credential` · `revoke_database_credential` · `attach_database` · `detach_database` · `delete_database` |
| Brokers & queues | `list_brokers` · `get_broker` · `get_broker_logs` · `get_broker_metrics` · `get_broker_queues` · `create_queue` · `send_queue_message` · `peek_queue_messages` · `redrive_queue` · `get_node_task` · `create_broker` · `update_broker` · `restart_broker` · `attach_broker` · `detach_broker` |
| Event rules | `list_event_rules` · `get_event_rule` · `create_event_rule` · `update_event_rule` · `test_event_rule` · `list_event_deliveries` · `delete_event_rule` |
| Storage | `list_storage` · `get_storage` · `list_objects` · `presign_object` · `create_object_folder` · `create_storage` · `create_bucket` · `get_bucket_config` · `update_bucket_config` · `attach_storage` · `detach_storage` · `delete_storage` · `get_storage_logs` · `list_storage_replicas` · `restart_storage` · `list_storage_keys` · `create_storage_key` · `revoke_storage_key` |
| Kubernetes (while the feature is on) | `list_k8s_clusters` · `get_k8s_cluster` · `create_k8s_cluster` · `update_k8s_cluster` · `add_k8s_route` · `attach_to_k8s_cluster` · `generate_k8s_config` · `apply_k8s_config` · `k8s_pod_logs` · `backup_k8s_cluster` · `list_k8s_backups` · `restore_k8s_backup` · `delete_k8s_cluster` |
| Access | `set_access` · `create_share_link` · `list_share_links` · `revoke_share_link` · `list_site_sessions` · `revoke_site_session` · `sign_out_all_visitors` |
| Identity & IAM | `list_roles` · `explain_access` · `who_can` · `simulate_access` · `bind_role` · `unbind_role` · `request_access` · `list_service_accounts` · `create_service_account` · `list_federation_trusts` |
| Observe | `get_status` · `get_metrics` · `get_logs` · `query_logs` · `get_log_patterns` · `get_log_context` · `compare_logs` · `explain_log_spike` · `get_audit_log` · `list_log_drains` · `create_log_drain` · `test_log_drain` · `delete_log_drain` |
| Dashboards | `describe_telemetry` · `query_telemetry` · `list_dashboards` · `get_dashboard` · `create_dashboard` · `add_dashboard_panels` · `update_dashboard_panel` · `remove_dashboard_panels` · `update_dashboard` · `delete_dashboard` |
| Alerts | `list_alerts` · `get_alert_rule` · `create_alert_rule` · `update_alert_rule` · `silence_alerts` · `list_alert_silences` · `remove_alert_silence` · `acknowledge_alert` · `get_alert_history` · `delete_alert_rule` |
| SLOs (while the feature is on) | `list_slos` · `evaluate_slos` · `set_slo` · `delete_slo` |
| App errors | `list_app_errors` · `get_app_error` · `update_app_errors` |
| Email (while the feature is on) | `get_email_status` · `list_email_domains` · `get_email_domain` · `create_email_domain` · `check_email_domain` · `send_email` · `list_email_messages` · `get_email_message` · `list_email_suppressions` · `remove_email_suppression` · `list_email_addresses` · `add_email_address` · `remove_email_address` · `set_email_receiving` · `list_email_routes` · `create_email_route` · `update_email_route` · `delete_email_route` · `list_received_emails` · `get_received_email` · `get_received_email_attachment` · `mark_received_emails` |
| Blueprints (while the feature is on) | `plan_stack` · `apply_stack` |
| AI (while the feature is on) | `list_ai_models` · `list_ai_servers` · `get_ai_server` · `create_ai_server` · `restart_ai_server` · `attach_ai_server` · `detach_ai_server` · `list_ai_aliases` · `get_ai_usage` |
| Platform | `restart_services` · `list_nodes` · `list_organizations` · `get_ha_status` · `get_ha_init_plan` · `get_ha_checks` · `list_ha_drills` · `get_attachment_endpoints` · `get_fleet` · `get_node_links` · `get_usage` · `get_quotas` |

A token's effective permissions are always **its scopes ∩ the user's current role**. Demote someone
and every token they've issued narrows straight away. Every tool call is recorded in the audit log
as `mcp.<tool>`, including calls denied for missing scope.

### In-dashboard assistant (optional)

If you want help *inside* the dashboard, an owner can point Yoal at an OpenAI-compatible endpoint
(OpenAI, OpenRouter, vLLM, LM Studio or a local Ollama; OpenRouter gets a searchable, tool-capable model picker) in **System → Assistant**. The chat panel
uses the same MCP tool catalog, so it can answer questions about the current page and the whole
platform in one pass. Its `guide_user` tool
can move you to the right page and spotlight the element it is talking about.

Nothing is enabled until it is configured. Destructive calls are held for an explicit Confirm in
the chat and executed only with a signed, target-bound approval; chat tool calls are audited as
`assistant.<tool>`. Setup, limits and the event protocol are in [ASSISTANT.md](./docs/ASSISTANT.md).

## Architecture

```
Internet ──► Caddy (TLS, wildcard cert via DNS-01)
                │  *.contentDomain
                │        ├─ edge-placed sites: file_server from /releases/<sha>
                │        └─ worker-placed sites and apps: reverse_proxy over WireGuard → worker's Caddy :8080
                │             → files or loopback app (503 + Retry-After if the worker is down)
                │  control.platformDomain
                ▼
          control plane (Bun, unix socket behind Caddy)
            dashboard · REST · MCP (OAuth 2.1) · Better Auth
            SQLite (state) · ClickHouse (telemetry) · R2 (artifacts)
                ▲
                │ desired-state long-poll + heartbeats (node token)
          node agent ──► Caddy admin API (unix socket only)
```

A worker-placed site or app is proxied twice. The edge Caddy forwards the request over WireGuard to
the worker's Caddy on `:8080`, and that Caddy serves the release's files itself for a static site
or proxies a process/container app to its socket or `127.0.0.1:<port>`.

Yoal is a Bun monorepo:

| Package | What it is |
|---|---|
| [`apps/control-plane`](apps/control-plane) | SvelteKit app: dashboard, REST API, MCP server, auth, SQLite + ClickHouse |
| [`apps/agent`](apps/agent) | Node agent: desired-state reconciliation, Caddy admin API, release cache, `forward_auth` |
| [`apps/cli`](apps/cli) | `yoal`: login, deploy, status, promote, rollback, logs ([npm](https://www.npmjs.com/package/@yoal/cli)) |
| [`apps/helper`](apps/helper) | Privileged runtime helper: renders systemd units and drives workloads over a root-only socket |
| [`apps/builder`](apps/builder) | Git build worker: runs builds in a transient `systemd-run` unit and uploads the artifact |
| [`packages/contracts`](packages/contracts) | Zod schemas, RBAC permissions, slugs, the REST and agent protocols |
| [`packages/core`](packages/core) | The single service layer every surface calls: RBAC, deploys, access, audit |
| [`packages/db`](packages/db) | Drizzle schema and forward-only SQL migrations, embedded at build time |
| [`packages/site-config`](packages/site-config) | `_redirects` / `_headers` / `yoal.json` parsing and Caddy route compilation |
| [`packages/docs`](packages/docs) | User documentation (Markdown), its renderer and the agents' search index; shown in the dashboard at `/docs` |
| [`apps/docs`](apps/docs) | The same docs as a standalone static site, deployable anywhere (including Yoal) |
| [`apps/site`](apps/site) | The public front page: one static page, deployable anywhere (including Yoal) |

User documentation (how to use and run Yoal) lives in [`packages/docs/content`](packages/docs/content): read it in the dashboard under **Docs**, run `bun run docs:dev`, or ask your agent, which can search it with `search_docs`.

The design docs are the source of truth. Start with [`docs/DESIGN.md`](docs/DESIGN.md), then the
numbered decision log in [`docs/DECISIONS.md`](docs/DECISIONS.md).

## Security model

- **One service layer.** Every surface goes through `packages/core`, so no surface can do more
  than another.
- **Tokens narrow with roles.** Effective permissions are always scopes ∩ the user's current role.
- **Two domains.** The platform and deployed content should live on separate registrable domains,
  so platform session cookies never reach content hosts. Protected sites use a stateless HMAC
  host-only cookie that the local agent verifies.
- **Deployed content is untrusted.** Strict Origin/CSRF checks, `__Host-` cookies and reserved
  slugs.
- **Least privilege.** Caddy's admin API listens only on a unix socket, and the control plane and
  agent run unprivileged. Secrets use envelope encryption under a master key sealed with
  `systemd-creds` (TPM2 plus the host key where available), so it only opens on its own machine;
  an offline recovery kit is the way back, `yoal-rotate-master-key` replaces it in place, and
  secrets can't be read back through the API.

Found a vulnerability? Please report it privately through
[GitHub security advisories](https://github.com/KieranHolroyd/yoal/security/advisories/new)
rather than in a public issue.

## Configuration

The full environment reference is in [`docs/OPS.md`](docs/OPS.md). The control plane needs at least:

```sh
YOAL_PLATFORM_ORIGIN=https://control.example.com
YOAL_CONTENT_DOMAIN=example.com
BETTER_AUTH_SECRET=<32+ random bytes>
YOAL_DATA_DIR=/var/lib/yoal/data
YOAL_MASTER_KEY=<base64 32 bytes, or YOAL_MASTER_KEY_FILE>
YOAL_OBJECT_STORE=local|r2          # R2_* credentials when r2

# Optional: the in-dashboard assistant (System → Assistant does the same thing)
YOAL_ASSISTANT_BASE_URL=https://api.openai.com/v1
YOAL_ASSISTANT_MODEL=gpt-4.1-mini
YOAL_ASSISTANT_API_KEY=sk-...
```

## Development

You need Bun ≥ 1.4, a Caddy binary for the agent, optionally ClickHouse for telemetry and
dashboards (`brew install --cask clickhouse`), and optionally Docker or R2.

```sh
bun install

# telemetry store on 127.0.0.1:18123 (the dev control plane finds it without env vars;
# telemetry tests use it too). Stop with --stop.
bun run dev:clickhouse --background

# control plane, with dev password sign-in (without the flag, a fresh .data opens the
# setup wizard: the server logs the /setup?token=… link on start)
cd apps/control-plane
YOAL_DEV_PASSWORD_LOGIN=1 YOAL_DATA_DIR=.data bun run dev

# CLI, pointed at the dev server
YOAL_URL=http://localhost:5173 YOAL_TOKEN=yoal_... bun apps/cli/src/main.ts status

# agent (needs a Caddy admin socket)
YOAL_CONTROL_URL=http://localhost:5173 \
YOAL_NODE_ID=nod_... YOAL_NODE_TOKEN=... \
YOAL_DATA_DIR=/tmp/yoal-agent bun apps/agent/src/main.ts
```

Create an API key in the dashboard (Settings → API keys). In development you don't need Caddy to
view deployed sites: the dev server answers `<slug>.localhost:5173` and
`<slug>--<env>.localhost:5173` straight from the local object store, so dashboard preview links
open the real files.

> [!TIP]
> TypeScript 7 (the native compiler) type-checks the Bun packages and scripts. The SvelteKit app
> stays on TypeScript 6 for now because `svelte-check` and `typescript-eslint` still need the
> classic compiler API. Both versions are installed side by side.

### Tests

```sh
bun test             # unit + integration: core, site-config, contracts, agent, CLI, telemetry
bun run test:parallel # the same suite in four worker processes (~2–3× faster)
bun run test:changed  # only the test files affected by uncommitted changes
bun run check         # type-check every package
```

End-to-end: `bun run test:e2e:control-plane` starts a throwaway dev server with a fresh data dir,
runs the REST suite (auth, deploys, promote/rollback, nodes, share links, audit) and the MCP OAuth
suite (CIMD/DCR, PKCE, consent, scope step-up, elicitation), then stops it. `bun run verify` runs
everything CI's test job does. [tests/README.md](tests/README.md) lists every test lane and what it
needs.

[`examples/v2-stress`](examples/v2-stress) is a deployable v2 app plus scripts that stress-test a live
workload: secrets, `/data`, env, health checks, resource limits, SSE, load, environments, git builds,
domains and the agent's activation protocol.

### Versioning

`VERSION` holds the platform version. A pre-commit hook bumps the patch number, and minor or major
releases use `bun run version:minor` / `bun run version:major`. [`CHANGELOG.md`](CHANGELOG.md) is
generated from the release tags and the commits between them: `bun run changelog` rewrites it.

### Secret scanning

A pre-push hook scans outgoing commits with GitGuardian. Install it with `brew install ggshield`,
then run `ggshield auth login` once. See [`docs/OPS.md`](docs/OPS.md) for the skip switches.

## Roadmap

The full checklist is in [`docs/ROADMAP.md`](docs/ROADMAP.md). The headlines:

- **Next for v1:** installer verifies the signed release bundle, a browser setup wizard, and an
  in-process self-updater.
- **v2:** process apps and containers in installer and release builds, env and secrets UI, git
  builds with GitHub webhooks, custom domains with Cloudflare auto-records, pluggable object
  stores (Garage, MinIO, replication).
- **Clustering & HA:** the opt-in standby, replicas and drills are in; next are verified
  automatic failover, hardware-aware placement, zones, shared drives and multi-ingress by default
  ([`docs/CLUSTERING.md`](docs/CLUSTERING.md)).
- **Later:** custom roles UI, templates and scaffolding for agents.

Competitive research and the proposed build order are in
[`docs/FEATURE-RESEARCH.md`](docs/FEATURE-RESEARCH.md).

## Contributing

Bug reports, ideas and pull requests are welcome in
[issues](https://github.com/KieranHolroyd/yoal/issues). Before you start on a larger change, read
[`docs/DESIGN.md`](docs/DESIGN.md) and [`docs/DECISIONS.md`](docs/DECISIONS.md) and open an issue
first. Many trade-offs are already settled there, along with the options that were considered and
rejected. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, `bun run verify` (run it before you
open a PR), the migration and VERSION rules, decision-log rules and which test lanes need what.

## License

Yoal is released under the [MIT License](LICENSE).
Copyright © 2026 Kieran Holroyd.
