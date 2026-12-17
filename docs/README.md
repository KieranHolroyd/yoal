# Yoal docs index

`docs/` is the source of truth for how Yoal works and why. Decisions live in
[DECISIONS.md](./DECISIONS.md); everything else here explains, plans or records them. How to work
on the repository is in [CONTRIBUTING.md](../CONTRIBUTING.md); the test lanes are in
[tests/README.md](../tests/README.md). The user-facing manual is `packages/docs/content`, served by
`apps/docs`.

Every `docs/*.md` file has one line below (`scripts/docs-index.test.ts` fails when one is missing
or a listed file is gone; D494). Status:

- **current**: a living reference, runbook or plan. Keep it true as the code changes.
- **shipped**: describes a built feature. The status line at the top of the file says what is not
  built yet.
- **historical**: a point-in-time record (research, spike results, a finished build plan). Read it
  for context; don't update it to match the code.

## Foundations

| File | Status | What it is |
|---|---|---|
| [DESIGN.md](./DESIGN.md) | current | The agreed product and system design (grilling session 2026-11-03). |
| [DECISIONS.md](./DECISIONS.md) | current | The decision log: one row per decision in force. IDs are never renumbered. |
| [ROADMAP.md](./ROADMAP.md) | current | What comes next, and pointers to the execution plans. |
| [API.md](./API.md) | current | REST API v1 reference: authentication, scopes, endpoints. |
| [OPS.md](./OPS.md) | current | Operator runbook for a single-VPS install: install, upgrade, recovery, backups, restore drills. |
| [IDLE-COST.md](./IDLE-COST.md) | current | Where an idle node spends CPU (measured on prod 2026-12-17), the cost model per hot path, and the optimisation order. |
| [TESTING.md](./TESTING.md) | current | The managed-data container lane and the function-suite node lane in detail. |
| [SPIKES.md](./SPIKES.md) | historical | v0 spike results (2026-11-03): runtimes, Caddy, Podman, memory figures. |
| [EDGE.md](./EDGE.md) | historical | The public edge VPS as configured on 2026-11-03. |
| [V2-BACKEND.md](./V2-BACKEND.md) | historical | The v2 backend build plan; all four workstreams landed. |
| [V2-UI.md](./V2-UI.md) | historical | The v2 dashboard guide for v1 operators (navigation since redesigned, D317). |
| [FEATURE-RESEARCH.md](./FEATURE-RESEARCH.md) | historical | Research behind "close the deploy loop before arming agents". |
| [ARCHITECTURE-RESEARCH.md](./ARCHITECTURE-RESEARCH.md) | current | What open-source PaaS teach Yoal's internals; phase A (flows) built, phases B–F proposed. |

## Running workloads

| File | Status | What it is |
|---|---|---|
| [COMPOSE.md](./COMPOSE.md) | shipped | The four deploy levels, up to Compose stacks. |
| [FUNCTIONS.md](./FUNCTIONS.md) | shipped | Workers-compatible functions on workerd (D110). |
| [RUNNERS.md](./RUNNERS.md) | shipped | Workers (no route, no port) and GitHub Actions runners. |
| [SCHEDULER.md](./SCHEDULER.md) | shipped | The durable scheduler primitive other features build on. |
| [CRON.md](./CRON.md) | shipped | The cron service (D282–D289). |
| [FLOWS.md](./FLOWS.md) | shipped | Durable multi-step changes (D167). |
| [OPERATIONS.md](./OPERATIONS.md) | shipped | Mass actions, trash and prune. |
| [SCALING.md](./SCALING.md) | shipped | Horizontal scaling (D218–D224). |
| [KUBERNETES.md](./KUBERNETES.md) | shipped | Managed k3s tenant clusters (K0–K6). |
| [PIPELINES.md](./PIPELINES.md) | shipped | GitHub-Actions-shaped pipelines on Builder nodes. |
| [REGISTRY.md](./REGISTRY.md) | shipped | The container registry (zot). |
| [GITHUB.md](./GITHUB.md) | shipped | The GitHub App: deploy from GitHub, auto pipelines. |
| [FORGES.md](./FORGES.md) | shipped | GitLab, Gitea and Forgejo connections. |
| [AI.md](./AI.md) | shipped | Model servers, the inference gateway, reading and moderation. |
| [CLOUD-SHELL.md](./CLOUD-SHELL.md) | shipped | Per-person cloud shell containers (D236). |
| [ASSISTANT.md](./ASSISTANT.md) | shipped | The optional dashboard assistant. |

## Data and storage

| File | Status | What it is |
|---|---|---|
| [DATABASES.md](./DATABASES.md) | shipped | Managed databases. |
| [PITR.md](./PITR.md) | shipped | Point-in-time recovery. |
| [BACKUPS.md](./BACKUPS.md) | shipped | Backup targets and per-service, per-resource backup locations. |
| [BROKERS.md](./BROKERS.md) | shipped | Managed queue brokers. |
| [OBJECT-STORAGE.md](./OBJECT-STORAGE.md) | shipped | Managed object storage on RustFS. |
| [STORAGE.md](./STORAGE.md) | shipped | Disks and default storage (D169). |
| [VOLUMES.md](./VOLUMES.md) | shipped | App volumes with size quotas. |
| [POOLFS.md](./POOLFS.md) | shipped | The pooled filesystem `crates/yoal-pool` (P1, P2a, P4 built). |
| [CAPACITY.md](./CAPACITY.md) | current | Plan: mapping hardware to projects (claims, pools, grants). Not built. |
| [QUOTAS.md](./QUOTAS.md) | shipped | Quotas, usage and showback (no billing). |

## Clustering and high availability

| File | Status | What it is |
|---|---|---|
| [CLUSTERING.md](./CLUSTERING.md) | current | The clustering and HA direction (D107). |
| [HA-PLAN.md](./HA-PLAN.md) | current | The HA execution plan from 0.15 to production HA. |
| [HA-PLANES.md](./HA-PLANES.md) | shipped | The three-plane HA design (phases 1–5 live-verified). |
| [HA-FAST.md](./HA-FAST.md) | shipped | Faster failover, setup, standby takeover and runtime cost. |
| [HA-CONTROL-STANDBY.md](./HA-CONTROL-STANDBY.md) | current | Operator runbook for the control-plane standby. |
| [HA-DB-FAILOVER.md](./HA-DB-FAILOVER.md) | shipped | Automatic database failover (W11), off by default. |
| [HA-REMOVAL.md](./HA-REMOVAL.md) | historical | Parked plan to remove HA; HA mode (D519) was chosen instead. |

## Identity, access and organisations

| File | Status | What it is |
|---|---|---|
| [IAM.md](./IAM.md) | shipped | Identity and access management. |
| [STEP-UP.md](./STEP-UP.md) | shipped | Step-up verification ("Please verify it's you"). |
| [CLOUD-IDENTITY.md](./CLOUD-IDENTITY.md) | shipped | Workload identity federation and token exchange. |
| [ORGANISATIONS.md](./ORGANISATIONS.md) | shipped | Multiple organisations: lifecycle, suspension, transfer. |

## Observability and messaging

| File | Status | What it is |
|---|---|---|
| [LOGS.md](./LOGS.md) | shipped | The Logs Explorer. |
| [METRICS.md](./METRICS.md) | shipped | The Prometheus `/metrics` endpoint. |
| [ALERTS.md](./ALERTS.md) | shipped | System alerts and alert rules. |
| [EVENTS.md](./EVENTS.md) | shipped | Event rules: platform events into a queue, consumed by a function (D122). |
| [NOTIFICATIONS.md](./NOTIFICATIONS.md) | shipped | The notification centre: activities, notifications, notices. |
| [APP-ERRORS.md](./APP-ERRORS.md) | shipped | The Sentry-compatible app error tracker. |
| [SERVER-ERRORS.md](./SERVER-ERRORS.md) | shipped | The control plane's own error tracker (D171). |
| [EMAIL.md](./EMAIL.md) | shipped | The self-hosted mail service (E1 outbound). |
| [USAGE-ANALYTICS.md](./USAGE-ANALYTICS.md) | shipped | The opt-in anonymous usage ping. |
| [WHATS-NEW.md](./WHATS-NEW.md) | shipped | Post-update onboarding for platform admins (D212). |

## Folders

| Folder | What it holds |
|---|---|
| [build-plan/](./build-plan/README.md) | Execution plans for parallel build waves: the data-platform plans in `plans/`, HA specs (`W9-*`, `W11-*`), `CONTROL-STANDBY-BUILD.md`, `LOGS-WAVES.md`. |
| [build-plan/archive/](./build-plan/archive/) | Historical: the finished HA wave plans and reports (`HA-WAVE-0` … `HA-WAVE-5`). |
| [build-plan/handoffs/](./build-plan/handoffs/README.md) | Historical: what each build lane reported when it handed back, one file per wave and lane. |
| [rig/](./rig/haproxy/README.md) | The HAProxy recipe for the `external-lb` steering driver. |
