# Yoal: improvement review, 2026-12-15

Twelve research agents each reviewed one area of the repo (plus a competitor scan of Coolify, Dokploy, CapRover, Railway, Render, Fly.io, Vercel, Netlify, Supabase and Heroku). The headline claims were then spot-checked against the code. Items marked *(inferred)* were not confirmed end to end. Effort: S = hours, M = days, L = a week or more.

---

## 1. Top 12, ranked by value for effort

| # | Improvement | Area | Effort |
|---|---|---|---|
| 1 | **PR preview environments.** Build `<project>-pr-<n>` on `pull_request`, comment the URL on the PR, tear down on close. The App already receives the events. | Deploy | L |
| 2 | **Guided first run.** Add a "Get started" checklist on Overview (node → project → domain → first deploy → 2FA), and a "deploy your first site" item in the setup Next steps. | Dashboard / setup | M |
| 3 | **Automatic backup verification.** Restore the latest dump into a scratch DB every week, set `lastVerifiedAt`, and alert on failure. Today "Verified restore: Never" until someone restores by hand. | Data | M |
| 4 | **Uptime checks and a public status page.** Both are deferred in `docs/ALERTS.md:209-212`. Serve the status page as a static release so it survives control-plane loss. | Observability | M |
| 5 | **Permission-denied messages that say what to do.** A 403 should name the permission in plain words, the roles that grant it, and the user's current role. | IAM | S |
| 6 | **Fix the arm64 contradiction.** `install.sh:62` refuses arm64, but `quickstart.md:12` and `installation.md:13` say arm64 is supported. | Install / docs | S |
| 7 | **Turn step-up auth on by default** once the dialog is tested. It only runs when `YOAL_STEP_UP=1` (`packages/core/src/iam/step-up.ts`). | Security | S |
| 8 | **Show the 5xx `errorId` in the CLI.** The server returns `errorId` (`apps/control-plane/src/lib/server/api.ts:65`), but the CLI drops it. | CLI | S |
| 9 | **Fleet "doctor".** Combine HA checks, drain state, `update-self status`, cert expiry, `caddy validate` and heartbeats into one card plus `yoal doctor --json`. | Fleet | M |
| 10 | **One-click platform rollback.** Run `yoal-update-self rollback` through the node agent with step-up. Today the UI only shows a command to copy. | Fleet | M |
| 11 | **Framework detection beyond JS.** Pick the package manager from the lockfile, and add Dockerfile, compose, Python, Go, Ruby and Rust detection. When nothing matches, ask instead of assuming a static site. | Deploy | M |
| 12 | **Repo hygiene.** Delete `oom` (0 B) and `speech.wav` (16 B), move the `LANE-*-HANDOFF.md` files into `docs/build-plan/`, drop the stale pnpm lock and workspace files, and add `CONTRIBUTING.md`. | Codebase | S |

---

## 2. At least one improvement per component

### Install, setup and docs
- **install.sh:** Run the preflight checks before any download, and fix the arm64 docs (#6). Effort S.
- **Installer finish:** When the setup link is missing, print `sudo cat /etc/yoal/setup-token` instead of grepping journalctl (`scripts/install/main.ts:2291`). Effort S.
- **Terraform / cloud-init:** Add a prerequisites list (Terraform ≥ 1.9, provider credentials, a Cloudflare token) and a separate Hetzner walkthrough. Add a `terraform output` that tails the provisioning log while the machine waits for its token. Effort S.
- **README:** The quick start says "with Caddy installed", but the installer installs Caddy and Podman itself (`README.md:91`). Add an "open the setup link → create the owner → `yoal login`" step. Effort S.
- **/setup:** Next steps (`setup/+page.svelte:566-586`) never mentions deploying, and the warnings give menu paths instead of links. Effort S.
- **Docs content:** Add a troubleshooting row for "no stable release found". Effort S.
- **In-dashboard docs:** Keep `?q=` when `/docs` redirects *(inferred)*. Effort S.
- **examples/:** Add an `examples/README.md` index, a Vite static example (the most common first deploy), and runnable Next.js standalone and Go binary examples. Effort S–M.
- **Release notes:** There is no `CHANGELOG.md`, and `WHATS-NEW.md` is a design note. Generate the changelog from tags and link it from the update notice. Effort S.

### CLI, MCP, API, contracts, bindings
- **CLI secrets on argv:** `login --token` and `environments --password` end up in shell history. Add `--token-stdin` and `--password-stdin`, as `registry credentials add` already has. Effort S.
- **CLI discovery:** Add `yoal completion zsh|bash|fish` generated from the commands table, and a "did you mean" hint for unknown commands. There are about 70 aliases. Effort M.
- **CLI parity:** App secret values can only be set from the dashboard or REST. Add `yoal secret set|list|rm --project` and the MCP tools `set_secret` and `list_secrets`. Effort S.
- **MCP:** About 246 tools sit in one 8,062-line `mcp.ts`. State the merge and replace behaviour in each tool description (`set_workload` replaces the env map). Group tools into toolsets and filter `tools/list` by the caller's grants. Effort M.
- **REST:** Most list endpoints take only `?limit`, but MCP logs returns `nextCursor`. Error bodies come in 4+ shapes. Standardise on `{items, nextCursor}` and `{error:{code,message,details,requestId}}`. Effort M.
- **Contracts:** Add an `apiErrorSchema` used by both the server and the CLI. Effort S.
- **function-bindings:** The bindings are JS only. Generate `bindings.d.ts` from the contracts, add `yoal function init`, and add a `check` script (nothing type-checks this package today). Effort M.

### Dashboard shell and UX
- **Nav:** 23 top-level items. Fold Updates, High availability, Platform overview, Kubernetes and User pools into Platform or a "More" group, and let pins carry the daily ones. Effort M.
- **Page titles:** Derive `<title>` from the breadcrumbs. Six settings pages fall back to "Yoal · Operations". Effort S.
- **Palette:** Add a `?` shortcuts overlay built from one registry, and show a "retry" row when resource search fails. Effort S.
- **Overview:** Add the onboarding checklist (#2). Batch the per-project reads: the overview load does three reads per project for up to 40 projects. Effort M.
- **Projects:** Show the slug rule as the user types. Add Undo to the trash toast (`canUndo` already exists). Effort S.
- **Create flow:** There are four ways to create a project (`/new`, a dialog, `/new/github`, the palette). Make `/new` the single full-page flow. Effort M.
- **Settings:** Replace the two native `confirm()` calls (`settings/system/+page.svelte:162` and the storage objects page) with `askConfirm`. Effort S.
- **Platform:** Show when the last check passed, so an old "all clear" can be told apart from a fresh one. Effort S.
- **Notifications:** Add Undo after "Mark all read". Effort S.
- **Auth pages:** Use one title pattern ("Sign in · Yoal"), and give the login TOTP field `maxlength` as `two-factor` already does. Effort S.
- **Shared components:** `--muted-foreground` on `--muted` is about 4.4:1, under the AA threshold. Darken it, then move the custom empty states onto `EmptyState`. Effort S.
- **PWA:** Add manifest `shortcuts` and an offline fallback page for navigations. Effort S.

### Deploying code
- **Projects / rollback:** The rollback dialog doesn't say which deployment you'll land on. Show its shortId, commit and date. Allow rolling back to any retained deployment, not only the previous one. Effort S.
- **Health checks:** The UI only sets a health path. The contract already has `readinessPath`, and the timeout is node-wide. Add readiness, timeout and interval fields plus a "Test now" button. Effort M.
- **Deploy hooks:** Add a tokenised `POST /api/hooks/deploy/<token>` for CI and CMS rebuilds. Effort S–M.
- **Functions:** Zip upload is the only source. Add "from repository + build command" using the git import path. Effort M–L.
- **Builder:** No dependency cache for git builds (a new `mkdtemp` each time). Add a per-project cache keyed on the lockfile hash, never shared across projects. Build Dockerfiles straight from git into the built-in registry. Effort M / L.
- **Pipelines:** Workflow lint only runs from the CLI. Add "Check workflows" to the repo settings page. Effort S.
- **Registry:** Retention is count-based only. Add `keepDays` and `keepPattern` (for example, `pr-*` after 14 days) and preview what a prune will delete. Effort M.
- **GitHub / forges:** `pull_request` events only reach pipelines. Add PR previews (#1) and a PR comment with the URL. Effort L / S.
- **Cron:** Mature. Check whether the failing-alert threshold can be set per schedule *(inferred)*. Effort S.
- **Compose:** Repo import doesn't detect `compose.yaml`. Detect it and pre-select the compose runtime. Report unsupported keys, as CapRover does. Effort S.
- **Env / secrets:** Env vars are project-wide, so staging and preview can't override a value. Add per-environment overrides. Effort M–L.
- **Domains:** Check that every DNS record value can be copied in one step *(inferred)*. Effort S.

### Data services
- **Databases:** Add a "Connect" tab with psql, URI, `.env` and Bun/Node/Python snippets. One-click attach already exists, so link to it from there. Effort S.
- **Studio:** Add CSV/JSON export, per-database query history, an EXPLAIN plan viewer, then saved queries. Effort S–M.
- **Storage:** The dashboard rejects large files with "use the CLI or a presigned upload", but `storageObjects.presign` exists. Use it from the upload queue. Effort S.
- **Volumes:** Check for "New volume from snapshot" *(inferred)*. Effort S.
- **Backups / PITR:** Add weekly automatic restore verification (#3), and show "verified N days ago" in the database list. Effort M.
- **Brokers:** Add a per-stream backlog alert ("pending above N for M minutes"). Today the only alert is the platform JetStream budget. Effort M.
- **Email:** Add a deliverability card per domain (SPF, DKIM, DMARC, PTR, MX, each with its fix) and a staged DMARC ramp. Effort S–M.
- **User pools:** The hosted login has a `theme` but no editor. Add a Branding dialog with a live preview. Effort M.

### Observability
- **Logs:** Add a trace waterfall for one `trace_id` (the column and index exist) and "pin saved query to dashboard". Effort M / S.
- **Dashboards:** Add expiring snapshot links for incident channels. Add templates for App errors and Nodes. Effort M / S.
- **Alerts:** Recurring maintenance windows (silences are one-off today). Suggest three default rules on a project's first deploy (5xx rate, p95, traffic stopped). Notification channels per org, not only per platform. Effort M / S / M.
- **Errors:** Add an assignee, link releases to deployments, and add an error-spike or regression alert (today only "new issue" alerts). Effort M.
- **Audit:** Add NDJSON/CSV export that pages through the cursor, and an actor filter. Effort S.
- **Notifications:** Add quiet hours and a daily digest. Effort M.
- **Traffic:** Fall back to `log_records` when ClickHouse isn't installed, so small installs get traffic charts. Effort M.
- **Usage / tracker:** Optionally add a cookieless pageview beacon to `e.js` for Plausible-style site analytics. Effort L.

### Fleet, HA and updates
- **Agent:** `offlineDrillLoop` wakes every 1 s even when no drill runs (`apps/agent/src/main.ts:2094`), and telemetry polls every 1 s. Back off when idle. This ties in with the idle-CPU work. Effort S.
- **Helper:** Add a read-only `check` subcommand built on its existing probes. Effort M.
- **Fleet / nodes:** Add node labels and taints with placement selectors. Add a per-node ingress-cert column and `caddy validate` / last-reload status on the heartbeat. Effort L / S.
- **Topology:** Show HA roles (control primary, standby, arbiter, DB primaries) and mark recent failovers. Today it has no HA terms at all. Effort M.
- **Enrolment:** Non-edge join commands contain a literal `<tunnel-ip>:<port>` placeholder, and the token goes on argv. Fill in the address and pass the token on stdin. Effort S.
- **Self-update:** One-click rollback (#10). Effort M.
- **HA:** The pre-apply checks exist. Add a post-apply smoke test (reconcile pass, update-self status, standby heartbeat) with one-click revert of the flags. This is the failure mode hit on 2026-11-29. Effort M.
- **Overlay mesh:** Show the last probe error when a pair falls back to the hub *(inferred)*. Effort S.
- **Drain:** Add a node maintenance mode: no new placements, no alerts, rollout waves paused. Effort S–M.

### AI, assistant, cloud shell, flows
- **Gateway:** RPM, TPM and budget counters are in-memory per process, so HA multiplies the limits. Make them shared. Add an opt-in exact-match response cache. Effort M.
- **Models:** Warn about CPU speed in the model picker, since CPU-only is the tested path. Effort S.
- **Keys / policies:** Notify at 80% of budget. Today the first signal is the hard stop at 100%. Effort S.
- **Playground:** Stream output (the gateway supports it), compare models side by side, and save prompts. Effort M.
- **Usage:** Add spend-versus-budget bars and a 30-day trend for each key. Effort S.
- **Assistant:** Add `get_flow_run` and a confirm-gated `cancel_flow`, so "why is my DB move stuck?" gets an answer. Effort S.
- **Cloud shell:** Show the idle stop time in the greeting, and add file upload and download *(inferred gap)*. Effort S.
- **Flows:** There's no dashboard UI at all. Add a read-only Runs page with a step timeline, plus cancel and retry. Effort M.
- **Task images:** `YOAL_CPU_THREADS=4` is hard-coded. Derive it from the CPU claim. Effort S.

### Kubernetes, capacity, pooled FS
- **Kubernetes:** Placement failures show only `eligible.reasons[0]` (`packages/core/src/kubernetes.ts:738`). Show the reason for every node. Run a removed-API scan before minor upgrades. Effort S / M.
- **Quotas:** Errors give used and limit but not how much the request needs or what to free. Effort S.
- **Capacity:** There's no "room left on my fleet" page. Ship a read-only page on `workloads.capacity()` before the ledger. Effort M.
- **Scaling:** Single-replica process apps can already idle-stop (D121). Autoscaled sets (`min ≥ 1`) and containers can't scale to zero. Extend idle stop, with graceful WebSocket close. Effort L.
- **yoal-pool:** A full resync looks like ordinary lag. Expose `resyncing` and the remaining work in the status, and show "Rebuilding from primary". Effort S–M.
- **Disks UI:** Add a pool-level health line (healthy / degraded / rebuilding / draining). Effort S.

### Identity and security
- **Auth:** Set explicit rate limits for sign-in, magic-link and TOTP verify, and log when they trip *(defaults are inferred)*. Effort S.
- **SSO:** Map IdP or SCIM groups to roles automatically *(inferred gap)*. Effort M.
- **Members:** Keep expired invitations visible with Resend. Revoke a member's sessions on removal or demotion *(inferred)*. Effort S.
- **IAM:** Add actionable 403s (#5). Fix `TODO(I2)` in `packages/core/src/secrets.ts:140` so project-only members can list their own secrets. Effort S / M.
- **API keys:** CLI-login keys have full owner rights and never expire. Default them to a scoped 90-day preset. The per-key limit is 100k requests a day. Effort S–M.
- **Step-up:** Turn it on by default (#7), and fix the stale "no verification UI" comment in `iam/service.ts`. Effort S.
- **Connected apps:** Add an org policy to block or cap MCP OAuth grants, and show when each grant was last used. Effort M.
- **Secrets:** There's no path to rotate the master key. Add a rewrap command with a dry run, an audit entry and a runbook. Effort M.
- **Share links:** Default expiry to 7 days, with an explicit "never" option. Effort S.

### Codebase and contributor experience
- **Root:** See #12. Effort S.
- **Tooling:** eslint and prettier only run in `apps/control-plane`. Make lint a root check. Add `bun run verify` (check + unit tests + migrations + scripts tsc). Effort S–M.
- **Migrations (0001–0150, tidy):** In CI, apply them all to a fresh DB and diff the result against `schema.ts`. Effort S.
- **Unit tests:** Add `bunfig.toml` so `bun test` skips `tests/e2e/**`. Publish a coverage report. ai-gateway, identity, mail and usage have 1–2 test files each. Effort S.
- **E2E / CI:** Only 2 of 7 `ci.yml` jobs have `timeout-minutes`. Move the start/wait/teardown of the control plane into a `test:e2e` script. Use `$RUNNER_TEMP` instead of `/tmp` on the self-hosted lab runner. Effort S.
- **Large files:** Split `mcp.ts` (8,062 lines) by domain. Split `agent/main.ts` (3,140) and `core/workloads.ts` (3,017) next. Effort M–L.
- **Docs:** Add a `docs/README.md` index that marks each doc as current, shipped or historical. Archive the HA-WAVE reports. Add `tests/README.md` with a table of test lanes. Effort S.

---

## 3. Big gaps, and how to fill them

**A. PR preview environments (+ DB branching).** Railway, Render, Vercel, Coolify and Supabase have them. `docs/GITHUB.md:140` lists them as not built.
1. On `pull_request` opened or synchronize, create or reuse the environment `<slug>-pr-<n>` and build it with the existing preview path.
2. Post one PR comment with the URL and keep updating it, plus a check run. Mirror this for GitLab merge requests.
3. On close, tear down the environment and its deployments. Auto-pause after inactivity using idle stop.
4. Fork PRs follow the existing pipeline trust tiers.
5. Later: restore-to-new from PITR into a per-PR database, capped by quota.

**B. Guided first run.** Every entry point assumes you already know the next step.
1. Add a "Choose your setup" docs page (VPS + domain / VPS by IP / Terraform) and link it at the top of the README.
2. Add an installer `--check` that verifies prerequisites before it changes anything.
3. Add a "Deploy your first site" step to setup.
4. Add a server-derived onboarding checklist on Overview, dismissable per user.
5. Add a CI smoke test of `install.sh --dry-run`.

**C. Uptime checks and a public status page.**
1. Add an `uptime` rule kind (URL, interval, expected status, timeout).
2. Run the probes from the control plane or a chosen node, and store results in `check_results`.
3. Feed failures into `alert_events` and the existing notifiers.
4. Serve `status.<domain>` as a static release, so the page survives control-plane loss.
5. Add a per-component visibility setting.

**D. Continuously proven backups.** Add a `verify` job type that restores into a scratch DB every week, writes `lastVerifiedAt`, alerts on failure, and shows the age in the list. Keep the monthly platform drill as a backstop.

**E. Ops "single pane".** Add the fleet doctor, one-click rollback, node maintenance mode and HA roles on the topology page. Together these answer "is my fleet healthy, and what do I do now?"

**F. API contract and OpenAPI.** Give errors and pagination one envelope in `packages/contracts`. Then build a route registry, generate `/api/openapi.json` (failing CI on drift), and generate a TS client for the CLI. That unblocks plan 18, the Terraform provider.

**G. Actionable access control.** Add a permission label map, put the granting roles and the user's own role in the 403, and add a "Request access" button that notifies an admin (build on IAM I22). Turn step-up on, default CLI keys to a scoped preset, and add master-key rotation.

**H. Capacity ledger decisions.** `docs/CAPACITY.md` is "nothing built", and Q1–Q10 have recommendations but no DECISIONS rows. Ratify Q2 (per-pool grants), Q3 (no overcommit of guarantees) and Q6 (how disk is enforced) first. Then build the shadow ledger, then the read-only Capacity page, and only then enforcement.

**I. Flows are invisible.** The engine is durable and tested, but there's no UI. Add a Runs page with a step timeline, assistant tools, and a "Start" list of flow kinds.

**Deliberate non-goals (not recommended):** a 300-template marketplace (D92 / FEATURE-RESEARCH chose a few curated plans), billing (only relevant for hosted resale), and a mobile app.

---

## 4. What Yoal already does better than most competitors
Immutable content-addressed releases with pointer-swap rollback. Pull-based agents that keep serving when the control plane is down. MCP auth as scopes ∩ current role, with audit. Managed Postgres-family databases with PITR, studio, brokers and its own MTA in one box. A full operator suite (logs, metrics, alerts/SLOs, errors, cron, pipelines, registry) in a single control plane.

## 5. Verification notes
Confirmed in code: arm64 contradiction, PR previews not built, `reasons[0]`, `TODO(I2)`, `YOAL_STEP_UP` default off, CLI ignores `errorId`, stray root files, `lastVerifiedAt` only set by manual restores, agent 1 s drill loop, no flows UI.
Corrected: one agent said there was no scale-to-zero at all. Single-replica process apps already idle-stop (D121). The gap is autoscaled sets and containers.
