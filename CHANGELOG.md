# Changelog

Generated from the release tags and the commits between them by
`bun run changelog` (`scripts/release/changelog.ts`). Do not edit by hand.

## [0.20.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.20.1) (2026-12-13)

### Fixes

- **certificates:** the platform token wins, and a failed order alerts (7e5955a2)

## [0.20.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.20.0) (2026-12-13)

### Features

- **nodes:** cancelling a waiting join withdraws its join command (7889a2f4)
- **inbox:** one notification centre for jobs, notifications and notices (b88d8337)

### Fixes

- **inbox:** workload replica alerts are not database failovers (63a9bfa6)
- **alerts:** a node back from an offline alert says so (69105a9c)
- **update-self:** a source build keeps the agent and CLI binaries it just built (21007156)

### Documentation

- **inbox:** list every view that still polls, and why (91685217)

### Other changes

- **pipelines:** e2e control planes await the job's secrets (a9e01a59)
- **pipelines:** the e2e run is mirrored as a finished pipeline activity (14e79af0)

## [0.19.46](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.46) (2026-12-13)

### Fixes

- **certificates:** a new domain's certificate retries in minutes, and a fleet waiting for it is not pulled from its balancer (41a880da)

## [0.19.45](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.45) (2026-12-12)

### Fixes

- **ha:** Check for updates also works on a control plane waiting to reclaim its own lease (7fc2dbf3)

## [0.19.44](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.44) (2026-12-12)

### Fixes

- **ha:** a control plane restarted after its own lease expired takes it back instead of refusing every write (b6d9af01)

## [0.19.43](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.43) (2026-12-10)

### Fixes

- **helper:** a promoted replica does not start read-only from a flag its base backup inherited (bec29b96)

## [0.19.42](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.42) (2026-12-10)

### Fixes

- **helper:** confirm a read-only fence or drain from later commands, not inside the script that reloaded it (4478e5d5)

## [0.19.41](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.41) (2026-12-10)

### Fixes

- **replicas:** a planned switchover keeps the old primary running while it drains (547538c6)

## [0.19.40](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.40) (2026-12-10)

### Fixes

- **replicas:** a promotion that accepted data loss is handed to the replica although the crashed holder's lease expired (2108599a)

## [0.19.39](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.39) (2026-12-10)

### Fixes

- **agent:** a promoted replica keeps serving, consumers never follow an older primary, and provider binds retry (228b4dac)

## [0.19.38](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.38) (2026-12-10)

### Fixes

- **replicas:** a promotion with accepted data loss proceeds once the crashed old primary's node goes silent (86d9ca08)

## [0.19.37](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.37) (2026-12-10)

### Fixes

- **agent:** restart yoal-dataplane onto the new build after an update (3f5f0d97)

## [0.19.36](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.36) (2026-12-10)

### Fixes

- **helper:** periodic Postgres status probes use the loopback port, not podman exec (8e3fd44a)

## [0.19.35](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.35) (2026-12-10)

### Fixes

- **replicas:** a replica link dials an install-CA primary listener with the CA leaf, not the identity pin (b424fd95)

## [0.19.34](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.34) (2026-12-10)

### Fixes

- **helper:** a timed-out command gets SIGTERM before SIGKILL, and a held pipe cannot stall the runner (8ebc45b2)

## [0.19.33](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.33) (2026-12-10)

### Fixes

- **helper:** bound the periodic database probes so a wedged podman exec cannot exhaust memory (83fc7634)

## [0.19.32](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.32) (2026-12-10)

### Fixes

- **ha:** the doctor passes dependents of a plane that is on, and counts only gateway apps with attachments (f10bf83c)

## [0.19.31](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.31) (2026-12-10)

### Fixes

- **placement:** a refused replica set names the port, runtime or placement rule that blocked each node (251ec3b6)

## [0.19.30](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.30) (2026-12-10)

### Fixes

- **ha:** worker ingresses probe their served certificate despite the joined-worker env (11c99a06)

## [0.19.29](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.29) (2026-12-10)

### Fixes

- **ha:** shared-certificate ingresses serve the delivered pair and probe it on workers (0ada52a4)

## [0.19.28](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.28) (2026-12-10)

### Fixes

- **ha:** ingress health compares the shared-certificate fleet fingerprint, not one leaf (9b687e83)

## [0.19.27](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.27) (2026-12-10)

### Fixes

- **ha:** worker dashboard relay over the overlay, keep the peer's scheme, S3 updater preflight (e90faca2)

## [0.19.26](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.26) (2026-12-10)

### Fixes

- **ha:** plain overlay listener, settings sync, lego v5, edge control role, bundled Litestream (2099c690)

## [0.19.25](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.25) (2026-12-09)

### Fixes

- **install:** load Caddy's drop-ins before restarting it (244a2c4d)

### Other changes

- **function-suite:** collect edge diagnostics (Caddy routes, release paths, caddy read access) (cfa36cf8)

## [0.19.24](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.24) (2026-12-09)

### Fixes

- **install,ci:** create Caddy's home for apt installs; move lab ports out of the ephemeral range (e9a85a6d)
- **ci:** restore packages/docs in source installs, member-rpc test types, shellcheck (a7eb1e81)

### Other changes

- HA redesign (d1d9a234)

## [0.19.21](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.21) (2026-12-07)

### Fixes

- **ai:** count moved AI servers with returning(), not the run() result (060baaa0)
- **ai:** ship catalogue models that load, and roll catalogue fixes out to running servers (d1591dd6)

## [0.19.19](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.19) (2026-12-07)

### Fixes

- **ai:** stop Python model servers with SIGINT instead of a host init binary (fa41ff86)

## [0.19.18](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.18) (2026-12-07)

### Fixes

- **ai:** roll AI server unit changes out to running servers on upgrade (43eb27aa)

## [0.19.17](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.17) (2026-12-07)

### Fixes

- **ai:** repair unreadable model caches in crash loops and stop model servers cleanly (91755b1e)

## [0.19.16](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.16) (2026-12-07)

### Features

- **ai:** log model server output, start-up failures and gateway errors (D294) (6326e826)

## [0.19.15](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.15) (2026-12-07)

### Performance

- **install,update:** parallelize installs, slim incremental artifacts, and eliminate update stalls (e642bb86)

## [0.19.14](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.14) (2026-12-07)

### Fixes

- **ai:** actually run yoal-ai-gateway on ingress nodes (250d3eac)

## [0.19.13](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.13) (2026-12-07)

### Fixes

- **ai:** publish yoal-tasks images and make model servers start in the sandbox (092bb140)

## [0.19.12](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.12) (2026-12-06)

### Other changes

- fix ai ui (c39797d4)

## [0.19.11](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.11) (2026-12-06)

### Features

- **assistant:** connect dashboard assistant to Yoal-hosted and local/LAN LLMs with model detection and auto-minted keys (69c5fcbe)
- **ai:** Phase N5 public direct access, shared CPU models, org models, full logging, MCP tools and Open WebUI template (b7566b36)

### Other changes

- drop arm64 builds and trim duplicate CI work (b7b36c72)

## [0.19.10](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.10) (2026-12-06)

### Features

- **ai:** Phase N4 detect/redact, yoal-tasks-docling, moderation policies, async jobs and upload rules (eeda580b)
- **ai:** Phase N3 BYOK providers, aliases with fallback, env.AI binding and assistant yoal provider (0a9fadf8)
- **ai:** Phase N2 AI gateway, yoal_ai_ keys, scale-to-zero, shared yoal/nsfw and usage (456b2643)
- **ai:** implement phase N1 CPU model servers, catalogue, cache, UI and CLI (e70d7e27)

### Fixes

- **ci:** pass secretsDir in helper AI unit test; untrack registry s3Mode initial value (546705da)
- **ai:** satisfy repo-wide feature, access-key, golden desired-state, org-purge and project-transfer invariants (ece1e426)

### Documentation

- **ai:** add AI inference plan and N0 CPU spike results (6f0e0215)

### Other changes

- **core:** de-flake redactor timing guard (interleaved best-of-5, 10x ratio cap) (456501d4)
- tests (af9ff846)
- update litestream, allow local smb backup targets (2a9b5ea9)

## [0.19.6](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.6) (2026-12-06)

### Other changes

- cut the suite by ~90% to the tests that carry weight (04428dd8)

## [0.19.5](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.5) (2026-12-06)

### Other changes

- optimisations (19455612)

## [0.19.4](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.4) (2026-12-06)

### Fixes

- **core:** pass required search order in log-store bench (64f37844)

### Other changes

- fix test (9737a0b9)
- cloud shell optimisation (c24fe22b)

## [0.19.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.1) (2026-12-05)

### Other changes

- optimisation work (66e5c62f)

## [0.19.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.19.0) (2026-12-01)

### Features

- **cron:** a cron service for URLs, database functions, queues, functions, apps and jobs (D282–D289) (e83bbc16)

## [0.18.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.18.1) (2026-12-01)

### Features

- **orgs:** move a project between orgs, MCP list_organizations, stuck purges (D279–D281) (6d62276d)
- **orgs:** multiple organisations: create, leave, transfer, delete, suspend, purge (D273–D278) (b0ebb7e5)

### Fixes

- **ci:** deflake the fault revert test; size the scale-to-zero wait to the agent (5fee92ee)
- **ci:** green the unit tests and the function-suite e2e lane (7360eea6)

## [0.17.8](https://github.com/KieranHolroyd/yoal/releases/tag/v0.17.8) (2026-11-29)

### Fixes

- **backups:** the monthly restore drill has never been able to run (211470b9)

## [0.17.7](https://github.com/KieranHolroyd/yoal/releases/tag/v0.17.7) (2026-11-29)

### Features

- **ha:** Litestream 0.5 from a pinned commit, on its own replica lineage (D272) (162d515a)

## [0.17.6](https://github.com/KieranHolroyd/yoal/releases/tag/v0.17.6) (2026-11-29)

### Fixes

- **agent:** backups to an S3/R2 target fail with 411 MissingContentLength (dc456aa6)

## [0.17.5](https://github.com/KieranHolroyd/yoal/releases/tag/v0.17.5) (2026-11-29)

### Fixes

- **ha:** two more Caddy refusals once the HA ingress flags are on (2a223c8f)

## [0.17.4](https://github.com/KieranHolroyd/yoal/releases/tag/v0.17.4) (2026-11-29)

### Fixes

- **update:** the canary test boot fails on every install with CONTROL_STANDBY on (cf7b1c78)

## [0.17.3](https://github.com/KieranHolroyd/yoal/releases/tag/v0.17.3) (2026-11-29)

### Fixes

- **ha:** Caddy refuses the control upstream list; PITR rewind stalls every Postgres primary (e36ee3f9)

## [0.17.2](https://github.com/KieranHolroyd/yoal/releases/tag/v0.17.2) (2026-11-28)

### Other changes

- improvements in ha (fcfbb864)

## [0.17.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.17.1) (2026-11-28)

### Fixes

- managed services on Podman 4.9, RustFS for the HA lab, yoal-pool CI (246d9c8c)

## [0.17.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.17.0) (2026-11-28)

### Other changes

- 0.17.0: disk pools, backup locations, read-replica placement, guided HA setup (e9db799d)

## [0.16.26](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.26) (2026-11-27)

### Other changes

- fix bugs (bcf44d64)

## [0.16.25](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.25) (2026-11-26)

### Other changes

- fix three CI failures (cert date bomb, restore race, redactor timing) (6f10d259)
- improve wn, adds log viewer (53237762)
- seed the entropy-detector sample so the test is deterministic (0d2e4cba)
- **f:** review fixes for the Logs Explorer (c48f694e)
- **docs:** Logs Explorer decisions D243–D254, docs as built, Wave 3 cleanup (c25d3877)
- share the analysis query between the pane and Add to dashboard (fe11ffb0)
- **r:** log alerts, the logs dashboards dataset and Explorer pivots (L5) (6cde9551)
- **c:** cost and safety — settings, quotas, rules, redaction, retention, archive (L6) (8e266c9d)
- **m:** unified yoal logs, Explorer MCP tools and assistant log queries (0c612d72)
- **x:** integration fixes for the Logs Explorer (86d8c449)
- **a:** compare, why, pattern sparklines and the analysis tabs (L4) (302c4900)
- wave 2 briefs, compare/why contracts, migration list tests include 0142 (7971efd8)
- **u:** Logs Explorer UI, /logs page and nav, every viewer swapped for LogExplorer (7679ca84)
- **i:** ClickHouse search index — yoal.logs DDL, enrichment, cursor indexer, ClickHouseLogStore + compiler (6ccc5615)
- **s:** lite store, explorer service, live-tail bus, REST and SSE (7e2ff1d1)
- **d:** Drain pattern miner, ingest redactor, S3/S5 benches (e59f795b)
- **n1:** multiline join, platform unit drain, record ingest route (a402aab5)
- **q:** log-query parser, formatter, JS predicate, features and suggest (9eaa2177)
- **n2:** edge X-Request-Id and access records, OTLP/HTTP JSON logs receiver (67adf9a3)
- **foundation:** record model, query AST, LogStore seam, SQLite adapters, migration 0142 (2336eca7)

## [0.16.23](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.23) (2026-11-25)

### Other changes

- fix db proxy issues (5ade8a17)

## [0.16.22](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.22) (2026-11-25)

### Other changes

- improve new features (b8d6cd0e)
- change feature flags (fe72baf1)

## [0.16.20](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.20) (2026-11-24)

### Fixes

- **whats-new:** public database access first shipped in 0.16.18 (68a27b5c)

### Other changes

- make publically accessible (a1babf97)

## [0.16.19](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.19) (2026-11-24)

### Fixes

- **ci:** migration lists include 0141; catalog-driven MCP gate for public access (1ac27cf6)

### Other changes

- public db proxying (e1a4cfbe)

## [0.16.17](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.17) (2026-11-24)

### Other changes

- bump build (3ec5ffef)
- fix slug bug (96905352)

## [0.16.16](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.16) (2026-11-24)

### Features

- **overlay:** mesh mode, direct node paths through NAT (D240) (8684a4c9)

## [0.16.15](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.15) (2026-11-22)

### Other changes

- fix cloud shell (222222fc)

## [0.16.14](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.14) (2026-11-22)

### Other changes

- improve cloud shell (201ac67e)
- fix cloud shell (4641d842)

## [0.16.12](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.12) (2026-11-22)

### Features

- **dashboard:** regions status card on lane A's routes (W14 lane D) (f61a122c)
- **mcp:** custom domains, builds and environment update/delete tools (de16a088)
- **mcp:** read-only database and storage HA tools, SLO tools and alert silences (1090e0e0)
- **dashboard:** Settings → High availability as a guided setup (W14 lane D) (6b633cb1)
- **install:** --profile, --zone, --roles, --object-store <kind>:// and node.sh --token-file (0f5ffc50)
- **ha:** W13 region surfaces: REST, CLI, MCP read, dashboard (dc28c5fc)
- **ha:** REST, MCP and CLI for ha init, preflight, doctor and catalogue drills (e53b8e56)
- **ha:** W13 regions in core: spread region, standby region, sync and auto-promotion inside a region, fenced region promotion (5d636e78)
- **ha:** ha init, preflight/doctor checks and the drill runner (W14, Wave 5 lane B) (d1786948)

### Fixes

- **dashboard:** the failover controller card no longer reads as database failover; apply text names this control plane; empty migrate list checked after access (57e12557)
- **ha:** W13 re-check: keep renewing draining primaries, standby never takes the runner lease, docs warn about split brain (6c92c428)
- **ha:** attachment migrate apply refuses an empty app list instead of moving every app (07be7df8)
- **dashboard:** HA guided setup review fixes, wired to lane B's routes (W14 lane D) (fff3fadb)
- **ha:** W13 review rework: live-lease gate, per-step re-check, stored break glass, renewal, standby swap, node region guard (aa224f3b)
- **ha:** installer profile block, node.sh usage, arbiter fix text (review 8, 9) (77e50617)
- **ha:** single shows the =0 lines last and keeps a provider-writing driver as a blocker (review 6) (3df2017c)
- **install:** s3:// is the platform S3 store with endpoint and region; GCS key copied (review 4, 5) (47d71205)
- **ha:** drill safety — control-plane opt-in, admin for destructive, own-org databases (review 2, 3, 7) (8bcbae26)
- **contracts:** the catalogue drill request has an includeControlNode opt-in (review 2) (cedb205c)
- **nodes:** a join token carries the roles it allows (review 1) (b12840a1)
- **contracts:** the region promotion view says whether it broke glass (d96475f9)
- **ha:** region promote moves only the region being left's databases (1eca99bb)
- **contracts:** the node join carries an optional zone and roles (Wave 5 lane B deviation) (0cfe4bbf)
- **contracts:** namespace-import node:crypto in ingress.ts so the dashboard loads in vite dev (d607cb4b)
- **contracts:** region placement applies when REGIONS is on; break-glass on region promote (2dcdbf83)

### Documentation

- **ha:** the Wave 5 report says the build fix is already on origin (27b9891b)
- **ha:** Wave 5 report (1be91113)
- **mcp:** the confirmed-tool list, tool count and feature defaults match the code (46574c28)
- **mcp:** list the Kubernetes, IAM, app-error, pipeline and registry tools (e0c6c7b5)
- **ha:** regions and DR user docs, CLI reference, OPS runbook; plan readable by platform:ha (a111513f)
- **ha:** ha init, preflight, doctor and drills; installer and node.sh flags (49e319dd)

### Other changes

- cloud shell (c98c4a77)
- **readyz:** flags only on a direct request, byte-identical with CONTROL_STANDBY off (review 10) (5b5ecd6a)
- **ha:** failing tests for the W13 review: live-lease gate, per-step re-check, renewal, standby swap, node region guard, concurrent confirms, runner nonce (f6b32fb0)
- **contracts:** stop the drill catalogue test from corrupting HA_DRILL_CATALOGUE (ca7ed1c9)

## [0.16.11](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.11) (2026-11-21)

### Features

- **blueprints:** plan and apply the HA-PLAN §8 keys with an HA section (W14) (e8bad9f8)
- **ha:** read-only previews of durability and arming for blueprint plans (6643f0a3)
- **deploy:** W14 provisioning outside the core — cloud-init, Terraform, balancer recipes (f4dfa8df)
- **ha:** Wave 5 foundation — regions, ha init, checks, drills, blueprint keys (6e1514e1)
- **ha:** W11 automatic database failover — policy, fence notice, reader (cb1d63d7)
- **ha:** W15 observability, SLOs and an external prober (bc56f2f9)

### Fixes

- **blueprints:** HA review fixes — refusals the plan missed (8ce4a875)
- **ha:** disarming clears acceptDataLoss, so arming must assert it again (8b0599fd)
- **contracts:** namespace-import node:crypto in ingress.ts so the dashboard loads in vite dev (e995890f)
- **contracts:** add the 'ha' blueprint resource kind for the plan's HA section (6227096b)
- **ha:** Wave 5 foundation review fixes (9cf7783a)
- **deploy:** overlay step, arbiter custom role, 15 s validation, honest balancer docs (34196366)
- **ha:** no upgrade restart wave; admin-only CA rotation and migrate apply; no double rotation (a23afa7b)
- **deploy:** join pins the control plane only during node.sh; stricter template checks (d78b3c9e)
- **ha:** a rollback cancels the held release's queued command; wrong-shape agent state is quarantined (38d916dd)
- **ha:** dns-failover probes read the health endpoint's one-word answer (d67e596e)
- **ha:** CA rotation under platform:ha; show nodes still on the previous CA (658ee799)
- **ha:** attachments move per project; read endpoint from deploy; operator surfaces (0c40a619)
- **core:** a release command blocked in line restarts its clock when unblocked (3ce0db63)
- **ha-lab:** the lab can turn flags on and the W4/W5 scenarios judge honestly (2e1515f8)
- **agent:** the endpoint forwarder binds only this node's bridge gateway (028f616e)
- **core:** only copy readiness is a fleet-wide desired-state version (1b2a817c)
- **core:** a deploy on top of a held release never serves it (H25) (99b8bfcd)
- **agent:** corrupt release-command state never lets a command run twice (I16) (5bbf50f2)
- **build:** add the D235 node-drill files that v0.16.10 already references (5741cfbe)
- **ha:** W11 second-review fixes F1-F8 (14ada1b7)
- **ha:** route W15 alerts and finish observability review (8f664647)
- **ha:** W11 review blockers — capability-gated fencing, real drill evidence (aabefa38)
- **ha:** make W15 prober reachable and close review blockers (8b5fc0a1)

### Documentation

- **blueprints:** make the HA comments and docs say what is checked when (1c18ae36)
- **blueprints:** high availability keys, the HA plan section, REST kind (fdf95eac)
- **ha:** admin-only rotation and migrate apply, the 409, migration 0133 (3b073094)
- **ha:** attachment endpoints, migrate attachments and CA runbooks; nightly lab turns W4/W5 flags on (b3f2eccf)
- **ha:** Wave 5 worktrees, flags and migration reservations (855ee23d)
- **ha:** Wave 4 report — code-complete, auto report-only, M4 evidence owed (dbfb1f7d)
- **ha:** W11 spec revision 4 — a fence notice waives the stream-down debounce (e54c483c)

### Other changes

- **contracts:** stop the drill catalogue test from corrupting HA_DRILL_CATALOGUE (4460e673)
- **agent:** a drain after an expired backoff does not retry every loop (ff6afc38)
- v0.16.11 (51b24358)
- v0.16.10 (8b2d1fb6)
- **ha:** model W11 revision 4 notice debounce waiver (612ae3bb)
- **ha:** model W11 revision 3 fence notice (4cc0052f)
- **ha:** model W11 automatic failover and the arming policy (2be17b49)

## [0.16.9](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.9) (2026-11-21)

### Features

- **ha:** Wave 4 foundation — failover policy, drills and SLOs (f55d2c6e)

### Fixes

- **ha:** enforce W11 drill evidence and expand refusal coverage (2ec62ac3)

### Documentation

- **ha:** W11 spec revision 4 — a fence notice waives the stream-down debounce (9a93b875)
- **ha:** W11 spec revision 3 — primary fence notice (4d66baf3)
- **ha:** Wave 4 reservations and the W11 spec (33698144)
- **ha:** Wave 3 report — code-complete, M3 evidence owed (3f5850cf)

### Other changes

- v0.16.9 (585593fe)
- **ha:** anchor the BYO expiry alerts to the certificate's own validity (364cac0e)
- **ha:** anchor the BYO expiry alerts to the certificate's own validity (abeefe8e)

## [0.16.8](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.8) (2026-11-21)

### Features

- **ha:** W10 sync set, planned switchover, rewind and durability (56bdafdb)

### Fixes

- **ha:** retry promoted hand-overs and record promotion success (006c69b3)
- **ha:** final W10 promotion and lease verification fixes (c2bca12e)
- **ha:** close the W10 verification blockers (8b9f53d6)
- **ha:** address W10 sync, switchover and rewind review (53bb3b2d)

### Documentation

- **ha:** W10 lane B hand-off (536c36c5)

### Other changes

- v0.16.8 (6ec21d4b)

## [0.16.7](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.7) (2026-11-21)

### Features

- **ha:** W10 PITR with replicas, pg_rewind re-attach and restore drill (c2703040)

### Fixes

- **ha:** gate PITR readiness on applied workloads; keep backups on the primary (48b55b71)
- **ha:** correct W10 replica stanza routing and rewind recovery (510a27f4)

### Documentation

- **ha:** W9 spec revision 2 — node-applied sync loss during a control outage (e7070d13)
- **ha:** lane C verification-review hand-off (9ebb899c)
- **ha:** lane C review-fix hand-off (531d9b74)
- **ha:** lane C hand-off for W10 PITR/rewind (58784418)

### Other changes

- **ha:** model W9 Revision 2's control-plane outage path (18619260)
- v0.16.7 (f0e58362)

## [0.16.6](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.6) (2026-11-21)

### Features

- **ha:** W9 control-plane lease, standby machine and agent epoch fencing (924a4b46)

### Fixes

- **ha:** remove the replica-evidence fallback and make stale promote a 409 (8394e9bd)
- **ha:** close W9 lane A independent-review findings (b78aad2f)
- **ha:** W9 review blockers — standby background gates, real promotion evidence, resilient ticks (f305bf26)

### Documentation

- **ha:** lane A handoff for W9 control-plane standby (505725f0)

### Other changes

- v0.16.6 (e6019f1a)

## [0.16.5](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.5) (2026-11-20)

### Features

- **ha:** W12 platform dependencies (4b58cc17)
- **ha:** build vip and webhook steering drivers (cc07f729)

### Fixes

- **ha:** W12 review — real pre-pull reserve, scoped gaps, honest registry switch (e70ece03)
- **ha:** vip and webhook review blockers (ecb3dab6)

### Documentation

- **ha:** lane D hand-off (f800c6e1)
- **ha:** record lane E commit and hand-off (f6b1dedb)
- **ha:** lane E hand-off for vip and webhook (77f3a9f2)
- **ha:** record the S10 decision and the node-level gaps it leaves (9a30248e)
- **ha:** W9 spec revision 1 — non-promotable sync-set transition (df1ea57f)

### Other changes

- v0.16.5 (96e1fedd)
- **ha:** model W9 Revision 1's non-promotable sync change (a82613bb)
- **s10:** results — Bun forwarder (with converge fix) over caddy-l4 (23e165b1)
- **ha:** model the W9 control plane and database member machines (76a5400c)
- **s10:** Lima rig for the gateway-address forwarder (Bun and caddy-l4) (858c3e8a)
- **s10:** question, pass criteria and fallback (fdd71147)

## [0.16.4](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.4) (2026-11-20)

### Features

- **ha:** Wave 3 foundation — control epoch, database members and durability (e121237f)

### Documentation

- **ha:** approve the W9 spec with the five decisions (50643fae)
- **ha:** Wave 3 reservations and the W9 spec for approval (a926121d)

### Other changes

- v0.16.4 (5ed42995)

## [0.16.3](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.3) (2026-11-20)

### Other changes

- v0.16.3 (b2c13424)

## [0.16.2](https://github.com/KieranHolroyd/yoal/releases/tag/v0.16.2) (2026-11-20)

### Features

- **ha:** W6 ingress payload — full edge on every ingress, worker listeners, activation secrets, drift (229ddac9)
- **ha:** W8 ingress health, lame duck, PROXY protocol and trusted proxies (f215f342)
- **ha:** W7 shared certificates — one lease, one sealed pair, one fingerprint (72594841)
- **ha:** W8 dns-failover driver with Cloudflare records (1b682f3e)
- **ha:** steering driver registry, conformance suite and external-lb (W8 lane D) (80c681d3)
- **ha:** Wave 2 foundation — ingress set, steering and certificate contracts (416996dd)
- **ha:** W5 runtime, drain and readiness (lane D) (05a60cf7)
- **ha:** W4 attachments everywhere — endpoint roles, gateway placement, read endpoints (c5e1b4e8)
- **ha:** attachments everywhere — endpoint gateways, pool/read endpoints, node CA (W4 lane B) (81009dc0)
- **ha:** W3 object-store backends — Azure Blob, GCS, S3 options (ddfd25da)
- **ha:** W4 agent and helper — gateway forwarder, AddHost, node CA (46c73130)
- **ha:** W5 release command, canary judge and HA levels from placement (1ee96d7f)
- **ha:** endpointTrustMode — install-ca only when the provider and every consumer can (a731f2b6)
- **ha:** resolvedSpread — per-app spread over project over cluster (efa7bac7)
- **ha:** Wave 1 foundation PR 1 — flags, contracts, migrations 0118–0120, stubs (0de2b3cf)
- **docs:** serve docs at /api/v1/docs; yoal docs follows the platform (HA-PLAN F5) (e48baf0e)

### Fixes

- **agent:** a bind change is a route change (70bf9e07)
- **ha:** post-merge review findings (0abdc853)
- **ha:** dns-failover review — never prune an unpublished name, real public address, eligible hold-down, fresh streaks (e3b2a37d)
- **ha:** driver review — working HAProxy probe, immutable settings, preflight isolation, conformance teeth, reserved port (a26a1a27)
- **ha:** W8 review — valid Caddy fields, no :80 when unasked, serialised health words, ingress-set capability (d9c2012d)
- **ha:** W6 review — drift window, activation gap, mixed-version proxy, self relay (2815e23a)
- **ha:** W7 review — :80 relay, no reload on renewal, durable removal, verified domains, ingress-only delivery, minimal lego env (4d2a2a21)
- **ha:** a copy changing status is a new desired-state version (6f5e3239)
- **ha:** external-lb refuses a drain shorter than the removal bound (34fa7612)
- **ha:** W1 review blockers and honest M1 assertions (7af9fe6f)
- **ha:** review findings — run-gated releases, safe retry, helper cancellation, gateway bind validation (b428efc9)
- **ha:** keep a read endpoint's port and URL stable across a promotion (407d0fcb)
- **ha:** a failed canary reverts pointers at once, never serving the bad canary another tick (84873fa1)
- **install:** never install, enable or restart a second Caddy (F12, second review) (7f353c02)
- **nodes:** a join token works once; a second use is a 409 that names the node (F11, second review) (53434d9d)
- **edge:** a health probe of a protected copy learns only the status of exactly its path (F7, second review) (7abd5846)
- **ha:** foundation re-check — per-upstream read trust, gate wired into desiredState, pool endpoints dropped when gated, path limits, final canary rules (418de034)
- **ha:** one unrevoked CA leaf per node and public key (2a275ee1)
- **ha:** backup-target views read store_kind; Azure/GCS rows fail closed (fb44121d)
- **ha:** read endpoints default to pinned trust, like every other endpoint (f0158323)
- **ha:** an absent rollout means today's rollout path; no invented maxUnavailable (4c5c17ab)
- **ha:** the capability gate checks the feature flag as well as the capability (c740c19d)
- **ha:** one I16 lease index over queued, running and succeeded release-command runs (8388cb9e)
- **ha:** Azure/GCS PITR repositories fail closed on agents without object-store-kinds (945993bb)
- **ha:** refuse release-phase fields on every write path while RELEASE_PHASE is off (9fa52dec)
- **nodes:** the maintenance sweep counts a new node's silence from its join (F9 review) (cdb5732b)
- **install:** replace the Caddyfile only where safe; keep the backup's mode (F12 review) (57ed37a0)
- **nodes:** a replayed join token is not a credential for its node (F11 review) (7df95166)
- **helper:** every node gets the Caddy restart drop-in (F10 review) (acd5c74e)
- **edge:** a protected copy lets an overlay health probe past the access check (F7 review) (626cfdf8)
- **install:** write the bootstrap Caddyfile when Caddy was preinstalled (F12) (1435dc77)
- **nodes:** a retried join is idempotent; a taken key is a 409 (F11) (c3624b8e)
- **install:** caddy.service restarts on failure (F10) (77255336)
- **nodes:** mark silent nodes offline on every controller tick (F9) (cba79062)
- **failover:** a re-placed copy gets its node's service endpoints (F8) (49bf08b1)
- **edge:** active health checks carry the route Host (F7) (c088b548)
- **ha:** W0 review findings (641ac60e)
- **ha:** refuse cluster keys nothing reads (HA-PLAN F6) (b2c67a76)
- **ha:** reserve 23000-23999 for read endpoints; 22000-22999 is Kubernetes (HA-PLAN F2) (8b05766e)
- **ha:** DB_AUTO_PROMOTE defaults off and needs self-fencing (HA-PLAN F1) (125a8c55)

### Documentation

- **ha:** move lane hand-offs out of the repo root, one file per wave and lane (62a5b21c)
- **ha:** W6 lane A hand-off (d4f45a0f)
- **ha:** lane C hand-off for W8 edge health (b18e30fd)
- **ha:** record the four-node M1 results and the platform bugs they found (7c24e703)
- **ha:** W7 lane B hand-off (152c0c03)
- **ha:** lane E hand-off with verified results (6287d612)
- **ha:** lane D hand-off test counts after the full run (3c082f05)
- **ha:** fold the drain-bound fix into the lane D hand-off (71ad5f75)
- **ha:** keep Wave 1 lane D hand-off beside the Wave 2 one (f461e888)
- **ha:** lane D hand-off (W8 driver contract + external-lb) (3eb1b4a8)
- **ha:** record which Wave 1 reviews ran and which are still owed (d96b4556)
- **ha:** Wave 1 report, Wave 2 reservations; regression test for live release command (ff001ff2)
- **ha:** finalise lane B hand-off (05ed9113)
- **ha:** lane D hand-back (6fe87981)
- **ha:** lane C hand-off — W5 rollout and release command (09e2c246)
- **ha:** correct the lane A hand-off commit reference (5dfc3417)
- **ha:** lane E W3 hand-back (128ddc4a)
- **ha:** Wave 0 report (e6a1cb9d)
- **ha:** Wave 1 worktree, flag and migration reservation table (b22fbbc6)
- HA-PLAN.md as audited at 83d4e469 (copy of the working-tree file, so HA lanes can read it) (5827a3bc)
- **ha:** truth pass over CLUSTERING status, OPS, ROADMAP and plan 23 (HA-PLAN F3) (cc73edc1)

### Other changes

- v0.16.2 (612ecd3c)
- v0.16.1 (7f922dd9)
- v0.16.0 (89b7e8bc)
- **ha:** golden versions after copy-status bumps (content unchanged) (c3f66946)
- **ha:** renumber the shared-certificates migration to 0124 (0123 is lane A's) (8336bee1)
- **ha:** unit tests for scenario verdicts, exit codes and reports (152c02ce)
- **ha:** one ingressNodes() helper behind every edge check (W6 opening) (7c7deb57)
- **ha:** backfill check for 0121 and lane B hand-off (7953a2c9)
- **lab:** M1 scenarios and lab rig updates (92e80fb4)
- **ha:** a late success under a partition never revives a timed-out release command (ee0a09a2)
- **ha:** cover the W4 gateway path end to end; hand-off notes (d51b2911)
- **ha:** release-phase rollout, canary, spread and pre-pull; hold copies on a first deploy (cd1cec54)
- **lane A:** gateway forwarder verbs, node CA and container endpoints (a748dbb8)
- **ha:** release-command activation payload and claim via returning (f80fe32a)
- **lane A:** forwarder gateway binds, read endpoints, install-CA trust, node CA, AddHost, endpoint guard (16d74a32)
- **lane C:** release-command scheduler, canary judge, HA level from placement (bf0b4626)
- **ha:** per-upstream heartbeat counters and image pre-pulls for the release phase (dd138b36)
- desired-state: golden fixtures cover the paths the review found unpinned (fbf5ccf8)
- desired-state: split NodeService.desiredState() into one module per concern (51ae5c99)
- desired-state: pin NodeService.desiredState() output with a golden test (7b2c49e6)
- **ha:** shared scenario library and the M1/W1 exit scenarios (c804ca84)
- **s2:** R2 half of Litestream follow lag (counting proxy, prefix-scoped) (490d94ad)
- **s9-cloud:** Hetzner Load Balancer rig and results (da42dedd)
- spike S3/S7: R2 and GCS results in SPIKES.md; R2 weak-ETag finding and identity-read prototype (230b5fc4)
- **s4-cloud:** DNS-01 on Cloudflare rig and results in SPIKES.md (95fb68bc)
- **s2:** Litestream follow results, gap/cuts/idle/walstall scenarios (fa4b24fc)
- spike S3/S7: R2 and GCS through the CAS rig (59b9361c)
- **s4-cloud:** question, pass criteria and fallback for DNS-01 on Cloudflare (7aad44e1)
- **s9-cloud:** stopped at the safety inventory; token points at the owner's production project (031e1a80)
- **s4:** certificate rig and local results in SPIKES.md (d5a3af3e)
- **s9-cloud:** question, pass criteria and fallback for the Hetzner Load Balancer (dec2620f)
- spike S7: GCS question, pass criteria and fallback before any code (3ed3b453)
- **s9:** results for HAProxy and keepalived in SPIKES.md; design, recipes and deviations in the rig README (a9579299)
- **s4:** question, pass criteria and fallback (bd8f3db5)
- never sweep loop devices by backing path (266d8431)
- **s9:** HAProxy and keepalived rig for the ingress health endpoint, lame duck, PROXY v2 and reload (1a9eff40)
- tests/lab, kill-node-b: invalid when lab-b never served, a direct-copy mode, a full partition, clean lab down (a0994824)
- pause-heartbeat reads the agent unit's env files in order (yoal.env, then agent.env) (b761612b)
- **s2:** Litestream follow rig (MinIO, primary, followers, faults, promotion, fallback) (a83147e8)
- fault verbs only in a test entry; reverts retried, applies rolled back, fills bounded (22c3ce00)
- **s2:** question, pass criteria and fallback for Litestream follow lag (f4861c4e)
- tests/ha/checker: expire lease samples, merge singleton sources per copy, count every lost row, honest not-observed (8f9e5f59)
- tests/ha/sim: store frontend skew and clock steps, holder-targeted faults, profile-derived I13 bound, lease mutants (aeb8ba9e)
- tests/lab: README, VM form definition, scenario measurements and the single-node gate test (972e3ec8)
- **s9:** question, pass criteria and fallback (59bd7564)
- spike S3: local-store results (MinIO, Garage, RustFS) in SPIKES.md (ee4675d7)
- tests/ha: HA checker with invariants I1–I7, I11–I16 and a deterministic lease simulator (12fe291a)
- tests/lab: four-node nested-container HA lab, s3lab and fault verification (W1) (2b618ff4)
- spike S8: member-driven Postgres failover spec (H21 failsafe, H22, H23) (a5ca6301)
- spike S3: store-agnostic CAS rig for local stores (MinIO, Garage, RustFS) (3c7cd874)
- HA lab fault verbs, compiled only into test builds (W1) (77893d33)
- **ha:** process app copies spread over service endpoints (HA-PLAN F4) (7d1b9aa0)
- spike S3: question, pass criteria and fallback before any code (3a7bb1de)

## [0.15.3](https://github.com/KieranHolroyd/yoal/releases/tag/v0.15.3) (2026-11-19)

### Other changes

- improvements (83d4e469)

## [0.15.2](https://github.com/KieranHolroyd/yoal/releases/tag/v0.15.2) (2026-11-15)

### Other changes

- fix disks (c1b012c7)

## [0.15.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.15.1) (2026-11-14)

### Other changes

- more betterer (450435c8)

## [0.15.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.15.0) (2026-11-14)

### Other changes

- copies without a deploy, rolling deploys, autoscaling and fleet scheduling (eefba36e)

## [0.14.10](https://github.com/KieranHolroyd/yoal/releases/tag/v0.14.10) (2026-11-12)

### Other changes

- fix build (c0395e65)
- better errors (3d5c9c23)

## [0.14.9](https://github.com/KieranHolroyd/yoal/releases/tag/v0.14.9) (2026-11-12)

### Documentation

- C1 verified on two real hosts (f30fcce7)

### Other changes

- --join lays a worker out for signed node updates (d92dcac6)

## [0.14.8](https://github.com/KieranHolroyd/yoal/releases/tag/v0.14.8) (2026-11-12)

### Other changes

- overlay firewall replaces its table and accepts replies (499be25c)

## [0.14.7](https://github.com/KieranHolroyd/yoal/releases/tag/v0.14.7) (2026-11-12)

### Other changes

- let DynamicUser process apps reach their release directory (30ea8c0d)

## [0.14.6](https://github.com/KieranHolroyd/yoal/releases/tag/v0.14.6) (2026-11-12)

### Other changes

- a missing firewall tool is exit 127, not a crash (48e9b518)

## [0.14.5](https://github.com/KieranHolroyd/yoal/releases/tag/v0.14.5) (2026-11-12)

### Other changes

- keep WireGuard files under /etc/wireguard for AppArmor (1ebbd89d)

## [0.14.4](https://github.com/KieranHolroyd/yoal/releases/tag/v0.14.4) (2026-11-12)

### Other changes

- add s3-cas to the lockfile (a4e37451)
- object-store control-plane lease client and the S3 CAS spike (24ff329c)
- default to 10.47.0.0/22, clear of Podman's ranges (f21a327c)

## [0.14.2](https://github.com/KieranHolroyd/yoal/releases/tag/v0.14.2) (2026-11-12)

### Other changes

- adopt existing nodes, route the overlay, join real workers (7613cd32)
- app errors: guided three-step onboarding (4cb12062)
- app errors: overview, bulk actions and target health (2dd0f9fd)

## [0.14.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.14.1) (2026-11-12)

### Other changes

- app errors: move to a top-level service with targets (755c4efd)

## [0.14.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.14.0) (2026-11-12)

### Other changes

- app errors: Sentry-compatible error tracking (95d82c04)
- cache Bun packages and parallelise the test suite (466a055c)

## [0.13.7](https://github.com/KieranHolroyd/yoal/releases/tag/v0.13.7) (2026-11-11)

### Other changes

- update optimisations (e9fd2508)

## [0.13.6](https://github.com/KieranHolroyd/yoal/releases/tag/v0.13.6) (2026-11-10)

### Other changes

- update onboarding, add basic (optional) analytics (6de66bb4)

## [0.13.5](https://github.com/KieranHolroyd/yoal/releases/tag/v0.13.5) (2026-11-10)

### Other changes

- add migration script (7339b58b)

## [0.13.4](https://github.com/KieranHolroyd/yoal/releases/tag/v0.13.4) (2026-11-09)

### Fixes

- **update:** stream downloads instead of Bun.write (41df1341)

### Other changes

- sentry, registry auto-setup (0817a49a)
- yoal rebrand (77a86080)

## [0.13.2](https://github.com/KieranHolroyd/yoal/releases/tag/v0.13.2) (2026-11-09)

### Documentation

- align sign-in wording with your cloud copy (14e1748d)

### Other changes

- remove Skiff branding from sign-in (250dfb1d)

## [0.13.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.13.1) (2026-11-09)

### Other changes

- remove 'sign in to skiff' wording (16eed5a5)

## [0.13.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.13.0) (2026-11-09)

### Fixes

- **ci:** regenerate bun.lock for the @skiff/identity workspace package (ce913234)

### Documentation

- record the access-key migration (D208) (5758c9d4)

### Other changes

- changes (3e8b82ab)
- identity secrets/pages, key migration, MCP filtering, pool impersonation (c8c58540)
- identity process, pool import/OTP, per-repository pipeline accounts (b10c11a4)

## [0.12.11](https://github.com/KieranHolroyd/yoal/releases/tag/v0.12.11) (2026-11-09)

### Other changes

- pool social login, storage STS, encrypted SAML, machine tokens (36b7238b)
- recreate a config export on another instance (D199) (d6d9a74d)
- simulate, pool MFA/groups, SAML SP signing, scoped revocation, docs (553fb973)

## [0.12.10](https://github.com/KieranHolroyd/yoal/releases/tag/v0.12.10) (2026-11-09)

### Other changes

- read-only config export via API, CLI and Settings (D198) (c12641da)
- federation, MCP writes, edge identities, SAML SLO, pool passkeys (0d0aa157)
- token consumers, key rotation, platform UI, decisions, pool account flows (9103fed9)
- pool attachments and edge, guest invites, IAM maintenance, cloud guides (48634070)
- step-up verification, pool engine, role-check cleanup, platform IAM, SAML (e5ed29e5)
- workload identity, ring adoption, step-up enforcement and SCIM (ebec0552)

## [0.12.9](https://github.com/KieranHolroyd/yoal/releases/tag/v0.12.9) (2026-11-08)

### Other changes

- fix? (6b091c13)
- Fix sso-service test load error in CI: consistent ./config mock shape (8160bd18)
- Fix builder check: type the legacy clone-credentials fixture (eeb4353d)
- fix tests (695fc728)
- new from git (5f548f4f)
- other git hosts (855cec51)
- unify email setup (20b72111)
- automate github webhooks when github app installed, and add deploy from github button (b207a839)

## [0.12.3](https://github.com/KieranHolroyd/yoal/releases/tag/v0.12.3) (2026-11-08)

### Other changes

- fix usage and quota page (c9f2c209)

## [0.12.2](https://github.com/KieranHolroyd/yoal/releases/tag/v0.12.2) (2026-11-08)

### Other changes

- built in sentry (8801291d)
- regroup the sidebar by topic, rename look-alike sections (99260a19)
- send sandbox verification mail through skiff-mail (D170) (3e2b372e)

## [0.12.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.12.1) (2026-11-08)

### Other changes

- SSO sign-in, auth policy, reviews, Skiff Access and user pools (db180028)

## [0.12.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.12.0) (2026-11-08)

### Other changes

- key ring and STS, SSO domains, guardrails, JIT access and platform IAM (f0f61d24)
- I2 across the core modules, and the active org (fe3deb40)
- Settings → Storage, create forms, CLI and docs for disks (D169) (056c0586)
- I2 starts, access keys and MCP reads (b0294b0f)
- disks replace volumes, pools and partition mounts (D169) (65007c91)
- named system principals, service accounts, audit actors, Access UI and CLI (fd0dc2f1)
- the REST surface for roles, bindings, groups, explain and who-can (f26dad4f)
- who-can and the permission matrix (5dcedf63)

## [0.11.11](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.11) (2026-11-08)

### Other changes

- the authorization engine and org-scope bindings (c7ca7d9f)
- permission catalog, principal v2 and role-check lint (aad8d2bf)

## [0.11.10](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.10) (2026-11-08)

### Other changes

- fix (0cd379ec)

## [0.11.9](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.9) (2026-11-08)

### Other changes

- improvements (b011c980)

## [0.11.8](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.8) (2026-11-08)

### Other changes

- fix (791a2981)
- container reg, pipelines, smb/shares setup (b938ccd7)

## [0.11.7](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.7) (2026-11-07)

### Fixes

- regroup TXT strings Bun splits into separate records (9a0eccfd)

## [0.11.6](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.6) (2026-11-07)

### Other changes

- share mounting ui (bfac294b)

## [0.11.5](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.5) (2026-11-07)

### Other changes

- refactor events (ff15a39c)

## [0.11.4](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.4) (2026-11-07)

### Other changes

- allow installing canary version from installer (cd539c88)

## [0.11.3](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.3) (2026-11-07)

### Other changes

- add a setup for me button to email (424db138)

## [0.11.2](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.2) (2026-11-07)

### Other changes

- better dns stuff (8f2ec92b)

## [0.11.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.1) (2026-11-07)

### Other changes

- fix test (63d444a8)
- too much to list, fixes a bunch of stuff, adds a lot of stuff, lots of stuff (835d6823)

## [0.11.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.11.0) (2026-11-07)

### Other changes

- Release channels: canary by default, stable by manual promotion (D128) (49d10dd6)

## [0.10.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.10.1) (2026-11-07)

### Other changes

- Managed Postgres 18 on the pgvector image (D124) (0863a0e9)

## [0.10.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.10.0) (2026-11-07)

### Other changes

- add email service, improve queues and navigation (b1346736)

## [0.9.6](https://github.com/KieranHolroyd/yoal/releases/tag/v0.9.6) (2026-11-07)

### Other changes

- fix cold starts again (6ed332bd)

## [0.9.5](https://github.com/KieranHolroyd/yoal/releases/tag/v0.9.5) (2026-11-07)

### Other changes

- fix function cold starts, fix agent build (f9daae8d)
- start work on functions in other languages, start SES-like system, remove wrangler dependency (02933442)

## [0.9.3](https://github.com/KieranHolroyd/yoal/releases/tag/v0.9.3) (2026-11-07)

### Other changes

- Agent: render workerd configs that parse (54981d42)

## [0.9.2](https://github.com/KieranHolroyd/yoal/releases/tag/v0.9.2) (2026-11-06)

### Other changes

- Helper: socket-activated services require their own socket (1a430ad3)

## [0.9.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.9.1) (2026-11-06)

### Other changes

- Helper: accept every function binding kind (fixes 503 on functions with assets) (dd68dd3f)

## [0.9.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.9.0) (2026-11-06)

### Other changes

- enable functions (a597bb1f)

## [0.8.5](https://github.com/KieranHolroyd/yoal/releases/tag/v0.8.5) (2026-11-06)

### Other changes

- adds 'serverless' functions, initial clustering/HA design, alerts, notifications etc (2e96c64f)

## [0.8.4](https://github.com/KieranHolroyd/yoal/releases/tag/v0.8.4) (2026-11-06)

### Other changes

- fix for cloudflare/proxy urls (bbec1684)

## [0.8.3](https://github.com/KieranHolroyd/yoal/releases/tag/v0.8.3) (2026-11-06)

### Other changes

- fix ssl issues on custom domains (d312e7ed)

## [0.8.2](https://github.com/KieranHolroyd/yoal/releases/tag/v0.8.2) (2026-11-06)

### Other changes

- fix domain page 500 (ffbe104a)

## [0.8.1](https://github.com/KieranHolroyd/yoal/releases/tag/v0.8.1) (2026-11-06)

### Other changes

- add caddy and other required dependencies to installer (7d11f94c)

## [0.8.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.8.0) (2026-11-06)

### Other changes

- dbms updates, better installer, assistant improvements, replace duckdb with clickhouse instance, add grafana like dashboard UI, and clickhouse management so you can build your own dashboards from the metrics collected, add better /metrics routes (38a93e62)

## [0.7.17](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.17) (2026-11-06)

### Other changes

- add node updates (bdd79252)
- add node update option (2077289e)

## [0.7.15](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.15) (2026-11-06)

### Other changes

- fixes (f231447b)

## [0.7.14](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.14) (2026-11-06)

### Documentation

- **databases:** document the studio's read-only principal (3d3b31c6)

## [0.7.13](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.13) (2026-11-06)

### Other changes

- updates (eab45953)

## [0.7.12](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.12) (2026-11-06)

### Features

- **databases:** native studio workspace UI with Monaco (plan 22) (68312256)
- **databases:** native database studio with per-engine plugins (plan 22) (3c7ad60f)

### Other changes

- updates (d5f82fc6)
- **build:** pin Bun 1.4.4 (aa360d00)

## [0.7.11](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.11) (2026-11-05)

### Features

- **databases:** add MySQL, MariaDB, MongoDB, Valkey and Redis engines (37aa1088)

## [0.7.10](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.10) (2026-11-05)

### Features

- **storage:** media previews in the object browser (db8d8765)
- **databases:** expand the Postgres extension allowlist to the stock contrib set (987de8ef)

### Fixes

- **telemetry:** keep the DuckDB lock with the primary across zero-downtime updates (278865f3)

## [0.7.9](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.9) (2026-11-05)

### Other changes

- **dashboard:** remove all gradients from the design (47ee78a3)

## [0.7.8](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.8) (2026-11-05)

### Features

- **dashboard:** full-page deploy-from-template flow with a live launch plan (d07ab84e)
- **dashboard:** Vercel-style env var editing with .env paste and import (2a6970da)

### Fixes

- **databases:** break the studio redirect loop left by a cached 308 (7daa24d5)

### Other changes

- **release:** speed up the Publish release pipeline (7bc10101)

## [0.7.7](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.7) (2026-11-05)

### Features

- **edge:** branded error pages for unknown hosts, missing pages and outages (27b4f15b)
- **storage:** drag-and-drop, multi-file and folder uploads in the object browser (c0195476)

### Fixes

- **databases:** keep the studio proxy's trailing slash so DBGate loads (827f4263)

## [0.7.6](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.6) (2026-11-05)

### Fixes

- **logs:** parse stored rows on read and recognise CLI diagnostics (ada4fd06)
- **updates:** restart the agent on update, and fix helper log cursors (06e9b518)

## [0.7.5](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.5) (2026-11-05)

### Other changes

- update update page (3b15783a)

## [0.7.4](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.4) (2026-11-05)

### Features

- **updates:** choose download or source build, and ship Caddy (ed15cb11)

### Fixes

- **ci:** install xcaddy for the runner, not the target arch (30e04bfb)

### Other changes

- changes (ce4d490d)

## [0.7.2](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.2) (2026-11-05)

### Features

- **logs:** parse common log line formats on ingestion (59e3946d)
- **runtime:** add workers, app templates and GitHub Actions runners (887f3c7d)

### Fixes

- **dashboard:** start update progress right after clicking update (7c25a7fe)

## [0.7.0](https://github.com/KieranHolroyd/yoal/releases/tag/v0.7.0) (2026-11-05)

### Features

- **dashboard:** add a Variables tab for app env vars and secrets (e3542b74)

### Documentation

- **ops:** document update recovery and the stuck-canary bootstrap (e3845a00)

## [0.6.7](https://github.com/KieranHolroyd/yoal/releases/tag/v0.6.7) (2026-11-05)

### Features

- **docker:** publish a node image and compose deployment (976f6b6c)
- **installer:** ship and start the privileged helper in releases (204a7cb5)
- **upgrade:** add preflight, sealed snapshots and readyz rollback (ca61b79d)
- **databases:** add TLS, connection UX and pool metrics (1fc6651d)
- **data:** isolate org networks and add named credentials (6182bc10)
- **storage:** bucket configuration and signed share links (d646fe6b)
- **quotas:** enforce resource limits and expose usage showback (39a410e5)
- **pitr:** add pgBackRest PITR foundation (b90e6f92)
- **volumes:** add app volumes for workloads (plan 07) (6aa061d6)
- **backups:** add configurable backup targets (b065c713)
- database container logs (228c2ef9)
- bulk service actions and storage logs (6e312ad9)
- **contracts:** add Wave 0 data-platform contracts (d92cfc00)
- **core:** add streaming object store and s3 backend (36a56343)
- restart controls for databases and storage (b8784021)
- **ops:** add feature flag registry and migration checks (f71c2000)
- **scheduler:** add durable generic task scheduler (F4) (0e39d76a)
- full managed database surface (2491fa5a)
- **storage:** control-plane object browser (D82) (b3c64786)
- **volumes:** node volumes and per-instance placement (P0) (d891cb93)
- managed databases and RustFS object storage (417d5767)
- mass operations, trash and prune (d8707366)
- **nodes:** edit node settings from the dashboard, build on any node, move node storage (5583a664)

### Fixes

- **ci:** repair the three failing checks (a1b5a8e2)
- **core:** remove duplicate databaseUpdateSchema import (da3f5203)
- **core:** remove duplicate featureEnabled import (839fd8eb)
- **flags:** default shipped data surfaces on (e081f562)
- **dashboard:** let PageHeader carry a stable tour anchor (0380c224)
- **contracts:** do not export unshipped assistant/env modules (d7d84806)
- **agent:** stream release downloads instead of Bun.write(response) (4d83371c)

### Documentation

- **build:** mark wave 1 complete and record residual gaps (e853fe98)
- **build:** mark bucket configuration merged (97ce5e0e)
- **build:** mark PITR foundation merged (21ae38ac)
- **build:** mark backup targets merged (e2b235e1)
- **build:** record wave 1 assignments and migration reservations (5a0cd29a)
- **build:** mark wave 0 foundations complete (95e50365)
- **storage:** mention restart_storage in the MCP surface (13381b4f)
- **ops:** storage gateway and upload-limit env vars (c2a97b30)

### Other changes

- update recovery (9489b07f)
- **docker:** stamp the node image with the repo version (03ddc673)
- **docker:** publish the node image on main pushes (f2bcc787)
- updates (381ee817)
- improve design (82c6b19c)
- updates (23aaa92c)
- **deps:** sync pnpm lockfile for e2e aws4fetch (429aa94e)
- **e2e:** add managed-data Podman harness for Postgres and RustFS (9642fefa)
- stuff (9a55e995)
- fix (13949c33)
- **cli:** @skiffy/skiff 0.2.0 (bcaea65e)
- **cli:** @skiffy/skiff 0.1.2 (d8c802a5)
- @skiffy/skiff (cb6bebbd)
- **cli:** skif 0.1.1 (8ca3bba6)
- updates (05415c5e)
- upgrade tsc (59d57b8c)
- better updates (8aeee2de)
- Release 0.3.0: project nav, source viewer, logs and traffic (b115a946)
- v2 (4fd8d4dd)
- add backup config and email config in ui (ab56fc4d)
- adds a bunch of stuff (5bf1bdee)
- Raise control-plane body size and memory limits for uploads (0d5b2244)
- Add in-dashboard self-update flow (27edd6a9)
- Complete dashboard design system and account flows (1c622272)
- Refine dashboard metrics and status presentation (bab26cc1)
- Polish auth and dashboard surfaces (edf04321)
- Refine audit table layout (81a157d9)
- Polish dashboard shell, account settings and updater canary (fec94cc5)
- Add semantic badge variants and document self-update (6129de24)
- Harden installer edge bootstrap and document live edge (11792706)
- Ship v1 platform, dashboard, agent, CLI and Bun installer (dde6e1d8)
- add manual Release CLI workflow (8010e97a)
- init (c4c0cf0c)
