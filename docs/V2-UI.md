# Yoal v2 — Dashboard guide

For operators who know the v1 dashboard: where v2 appears ([V2-BACKEND.md](./V2-BACKEND.md)), the
multi-screen flows, and deliberate limits. Rationale: [DESIGN.md](./DESIGN.md), [DECISIONS.md](./DECISIONS.md).

| Surface  | Route              | Purpose                                                                    |
| -------- | ------------------ | -------------------------------------------------------------------------- |
| Projects | `/projects`        | Create by runtime + placement; production state                            |
| Project  | `/projects/<slug>` | Deployments, Environments, Builds, Domains, Runtime, Share links, Settings |
| New      | `/new`, `/new/<id>` | The one way to create a project (D371): Git, templates, blank runtimes     |
| Servers  | `/nodes`           | Platform-admin fleet: slice capacity, draining, Builder role               |

## Projects list

`New project` opens `/new` (D371). Its blank-runtime tiles open the quick `New project` dialog
(`/projects?new=1&runtime=<r>`, still a working deep link), which takes name, optional slug, **runtime** (`static` / `process` / `container`),
**placement** (`edge` / `auto` / node) and production + preview access (defaults `public` /
`platform`). Runtime is only an intent: nothing deploys and no workload starts until the first
deploy. Node choices come from capacity, so they are complete only for platform admins; others
choose `edge` or `auto`. `auto` resolves once at deploy time and is recorded on the deployment, so a
running app never moves by itself. The table shows runtime icon, placement and `Live` / `Not
deployed`.

The slug field states its rule (3–40 lowercase letters, digits and single hyphens, starting and
ending with a letter or digit) and checks it as you type with the server's own `checkSlug` (D374).
Moving a project to the trash shows **Undo** on its toast when you could restore it (D372).

## Overview: Get started

A new organisation's Overview opens with one **Get started** card (D370) instead of three empty
states. Required steps: bring a node online, create a project, deploy for the first time, add a
custom domain, and (owners) protect the owner account with a second factor. Optional, for the
people who configure the install: set up email and back up the platform off the server. Each
step's button opens the page that does it with its dialog open (`/nodes?new=1`, `/new`,
`/projects/<slug>?tab=domains&new=1`, Settings). Steps the viewer cannot see are left out. The card
hides when the required steps are done, or when dismissed (×, with Undo); the dismissal is kept
per person in their preferences. The rules live in `onboardingChecklist` (`@yoal/core`).

## New from a template

`/new` is the single full-page create flow (D371): the Projects page, the Overview and the
command palette all link here. It lists Deploy from Git, the first-party templates (plan 21) and
the three blank runtimes, which open the `New project` dialog with that runtime chosen. `/new/<template>` is generated entirely from the
template's definition in `@yoal/contracts`: its `groups` become numbered sections, and field hints
(`options[].description`, `unit`, `presets`, `accept`, `fixed`, `replaces`, `suggest`) pick the
control. A new catalog entry needs no dashboard change.

- The **launch plan** rail runs the template's own `build` on every change, so it shows exactly
  what the server will create: project and slug, workload (copies, per-copy memory and CPU, total
  reservation), secret names (new ones with the slug suffix; existing ones checked against the
  organisation's secrets) and the first deployment. Runner templates add the `runs-on:` line.
- Section ticks and the "things to do" count come from the same validation. Errors show once a
  field is left or the form is submitted; submitting with problems jumps to the first one.
- **Placement** is a card per choice. Platform admins see each node's slice with the new
  reservation drawn on it, a fit verdict, and where `auto` would land right now (the real choice is
  still made at deploy time).
- A credential can be pasted or swapped for an existing secret; pasted values are never echoed
  back on a failed submit, and the **Same thing over the API** snippet leaves them out.
- `⌘↵` / `Ctrl ↵` submits. Old `/projects?template=<id>` links redirect to `/new/<id>`.

## Dashboard navigation

The sidebar, the breadcrumbs, the command palette and pins all read two registries (D317):
`routes/(dashboard)/_lib/nav/main-nav.ts` for the main navigation and
`routes/(dashboard)/settings/_lib/sections.ts` for every Settings and System section. Each entry
has a stable id, so a pin or an assistant tour target (`nav.<id>`) survives a rename.

### Main sidebar

Top to bottom: the organisation switcher (moved here from the page header), the **Jump to…**
button, then the groups. Each group answers one question.

| Group           | Question it answers    | Entries                                                                                        |
| --------------- | ---------------------- | ---------------------------------------------------------------------------------------------- |
| (unlabelled)    |                        | Home                                                                                           |
| Pinned          |                        | The person's own pinned sections and resources; hidden while empty                             |
| Apps            | What am I running?     | Projects, Deployments (tab: Pipelines), Functions, Scheduled jobs, Container images, Kubernetes |
| Data & services | What does it use?      | Databases, Storage, Queues, Email, AI, App users                                               |
| Monitoring      | How is it doing?       | Logs, Errors, Alerts, Dashboards, Activity (tabs: Jobs, Runs, Audit log)                       |
| System          | What does it run on?   | Servers (tabs below), Updates, System settings                                                 |
| (footer)        |                        | Settings, Docs                                                                                 |

No group holds more than six entries, and none is folded away (D525 removed the **More** group). An
entry appears only when its feature is on and the viewer holds its permission or platform
capability; a group with nothing left is hidden. Each System entry opens the System pane.

Settings and Docs sit side by side in the sidebar's footer, above the account menu. They are
outside the list that scrolls and stay there in every pane, so both are one click away from
anywhere, a project or a database included. Settings is marked current only in the Settings pane:
most System sections have `/settings/…` URLs and are not Settings.

### Naming (D525)

1. Say what the person will find, in everyday words: Servers, not Fleet; Scheduled jobs, not Cron.
   A technical term is fine when it is what people call the thing (Kubernetes, API keys).
2. One subject, one entry. Two pages about the same subject are tabs of one entry, not neighbours
   with similar names. A page that serves two audiences or two subjects is split.
3. No two entries in the same menu share a name, and no entry is called after our architecture.
4. A rename keeps the id, the URL and the old name in `keywords`. `palette-index.test.ts` lists
   every former name with the page it must still find.

The dashboard says **server** where the CLI, API, logs and these docs say **node**, and **System**
where code, permissions and role names say **platform**.

The list is denser than the sidebar primitives' defaults: 28px rows and tighter groups
(`lib/nav/rhythm.ts`, shared by the main navigation and every pane so a swap does not shift the
rows). An owner's full navigation is some twenty entries in four groups; at the default spacing
everything after Errors fell below the fold of a 900px-tall window, Settings included. The list
has no scrollbar, so a fade at its top or bottom edge says it continues, and a pane that opens on
an entry below the fold scrolls it into view.

The tab title comes from the breadcrumbs, deepest first and ending in "Yoal" (`shop · Projects ·
Yoal`); a page that sets its own `<title>` keeps it, and every title follows the same pattern
(D361). The breadcrumbs keep to one line: each crumb truncates with its full name as a tooltip,
the current page keeps the most room, and below `md` the crumbs between the first and the last
fold into "…".

A pane's first row leads back. A resource's pane names its list ("Projects"); a pane that leads
to the organisation's home names the organisation, as the breadcrumbs do. It used to say
"Overview", which read as a second copy of the pane's own first entry in System and Alerts.

### Settings and System

Configuration is split by scope into two panes (D317). Each takes over the sidebar the way a
project does. In both, a section in **bold** has tabs.

**Settings** is about you and the organisation you are signed in to.

| Group        | Sections                                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| You          | Profile & sign-in, Notifications, API keys, Connected apps                                                                                                    |
| Organisation | **General** (General, Export), **People & access** (Members, Roles, Requests & reviews, Service accounts, Single sign-on), Site access, Usage & limits           |
| Connections  | **GitHub & Git** (GitHub, GitLab & others), Registry logins                                                                                                   |
| Data         | Backup locations, **Logs** (Retention & rules, Forwarding), Clean-up                                                                                          |

**System** is about this install, for the people who run it.

| Group             | Sections                                                                                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (unlabelled)      | Overview                                                                                                                                                                     |
| Servers           | **Servers** (All servers, Capacity, Usage history, Connections, Outage impact), Updates, High availability, Kubernetes add-on                                                |
| Storage & backups | **Disks & shares** (Disks, Network shares), System backups, Retention & defaults                                                                                             |
| Features          | Web address & HTTPS, Notification channels, Mail server (opens Email → Mail server), Image registry, Assistant, **Charts & metrics** (Charts, Metrics export)                |
| People            | Organisations, System admins                                                                                                                                                 |
| Advanced          | Server networking, **Environment** (Values, Switches), Usage reporting                                                                                                       |

A section page has one heading, `SettingsHeader`: the area as a one-word eyebrow ("System"), the
name of its sidebar entry as the page title, its summary, and the page's actions. When the entry has
tabs the header draws them, from the registry and limited to what the viewer may open; the summary is
the open tab's own. The tab title in the browser comes from the breadcrumbs, so section pages set
none. System → Overview is headed "System" under the install's hostname. It says when it last
finished its checks ("Checked 4 min ago", with **Check again**), so a stale "Nothing needs
attention" is visible (D375).

The section a URL belongs to chooses the pane, not its path: most System sections keep their
`/settings/<name>` URLs, and `/nodes`, `/capacity`, `/resources`, `/fleet` and `/topology` open the
System pane too. The longest matching path wins, so `/settings/access/requests` is not Roles.
Visibility is per section, so a member who does not run the install sees no System sections.

### Where a new page goes

1. A page you watch or act on repeatedly is a destination in the main navigation or in an area,
   not a setting.
2. A page that configures one area lives in that area's pane, in a **System** group there when
   it is operator-only (Alerts and Email already do this).
3. Anything else goes by scope: Account (you), Settings (the organisation) or System (the
   install).

### Jump to and pins

**Jump to…** (`⌘K` / `Ctrl+K`) opens a command palette over every page, section and resource, and
keeps a list of recent destinations, which leaves out the page you are on. Two tools had the key first and keep it while they are in
use: the Logs Explorer (its saved queries, [LOGS.md](./LOGS.md) §7.3) and the database Studio (its
tree filter). They register in `lib/nav/shortcut-owners.ts` and the palette stands aside while one
of them claims the key; the sidebar button opens it there. An open palette always closes on the
key.

A person pins sections and resources to the **Pinned** group. Pins are kept in a cookie
(`yoal_nav_pins`, at most 12), so they belong to the browser, not the account, and the server
draws them on first paint. A section pin is the registry id only. A resource pin records its
organisation and is drawn only there, because the same address in another organisation is a
different resource. A section that is already a main-navigation entry (Servers, Updates)
offers no pin.

A failed resource load shows a **Resources unavailable** row with **Retry** at the foot of the
palette; pages, sections and actions keep working meanwhile (D362).

### Keyboard shortcuts

Every shortcut is listed once, in `lib/nav/shortcut-owners.ts` (`SHORTCUT_GROUPS`), grouped by
where it works: everywhere (`⌘K` Jump to, `?` this list, `⌘B` sidebar, `⌘I` assistant, `Ctrl+\``
cloud shell), inside Jump to…, Errors (`/`, `j`/`k`, `x`, `o`, `r`, `i`, `u`), Environment switches
(`/`, `⌘S`), the Logs Explorer and the database Studio. `?` opens an overlay drawing that list, the
current page's groups first; the account menu opens it too. Like `⌘K`, `?` can be claimed by a tool
in use: the Logs Explorer keeps it for its own help sheet. A component that adds or changes a key
changes its row in the registry (D362).

The browser's own `confirm`, `alert` and `prompt` are not used anywhere in the dashboard, and
eslint rejects them: ask with `askConfirm`, or `confirmLeave` from a `beforeNavigate` guard
(D363).

The panes and the palette read who is looking from the dashboard layout's data, never from the
page's: a page may return a `can` of its own (a project and System admins do), which says nothing
about which sections the viewer may open.

### Moved URLs

| Page                                | URL                                  | Old URL (redirects, query kept)       |
| ----------------------------------- | ------------------------------------ | ------------------------------------- |
| System → Overview                   | `/platform`                          | new                                   |
| App users                           | `/user-pools`                        | `/settings/identity`                  |
| Settings → Notifications            | `/settings/notification-preferences` | `/notifications/preferences`          |
| Alerts → SLOs                       | `/alerts/slo`                        | `/settings/slo`                       |
| Errors → Server errors              | `/errors/platform`                   | `/settings/errors` (and issue pages)  |

The audit log keeps `/audit` and is a tab of Activity (`/activity`).

D525 changed no address. It added three, for pages split out of another:

| New page                                         | URL                                 | Was part of                        |
| ------------------------------------------------ | ----------------------------------- | ---------------------------------- |
| System → Image registry                          | `/settings/platform-registry`       | `/settings/registry`               |
| Settings → People & access → Requests & reviews  | `/settings/access/requests`         | `/settings/access`                 |
| Settings → People & access → Service accounts    | `/settings/access/service-accounts` | `/settings/access`                 |

Rebalancing moved from `/fleet` (now Connections) to `/capacity`.

## Project navigation

Header shows runtime and placement badges. Opening a project swaps the dashboard sidebar for the
project's own sections, sliding the main navigation out (the same takeover Settings, System, Alerts, and
every database, storage, queue, function and deployment page use; **Back** at its top slides the
main navigation back): **Monitor** (Traffic, Logs), **Ship** (Deployments, Environments, Builds,
Source) and **Configure** (Domains, Data, Variables, Runtime, Share links, Settings). A container
project replaces the Monitor group with **Container** (Overview, Logs, Shell, Files), and each
console section appears only with its permission. Every section is deep-linkable with `?tab=`,
switches in place without a reload, and quiet counters show section size. A deployment page drills
one level deeper, with its own sections and **Back** to the project. The primary **Deploy** action
accepts a `.zip` of an already-built artifact (contents of the output directory,
not the folder) and deploys it to a chosen environment, with an optional message and
promote-on-success. It is subject to the same 500 MB / 20,000 files / 25 MB per-file limits as the
CLI. For repositories, use **Builds** instead.

### Environments

`production` is built in at `<slug>.<contentDomain>`; every other environment answers on
`<slug>--<env>.<contentDomain>` (D44).

- `New environment`: name, optional slug, access (`public` / `password` / `platform`).
- Each card shows host, access and its current deployment pointer.
- `Promote` moves that environment's pointer to an existing **active** deployment. Code and config
  move together; non-production pointers never touch the production pointer.
- `Roll back` returns to the previously promoted deployment. Edit (name/access) and delete exist for
  non-production environments only; delete requires the environment to be empty first.
- **v2 runs one workload per project.** For process/container projects only the latest deployment is
  active: deploying to any environment switches the running app, and every environment host and
  preview URL proxies to it. Environment pointers do not run separate copies; promoting to
  production moves the workload back to that release.

### Deployment page

Each deployment has its own page at `/projects/<slug>/deployments/<id>` (a short id redirects to the
full one), laid out like a database: header, facts, actions and `?tab=` sections. Open it from the
short id in a project's **Deployments** table, **View details** in its row menu, or the org-wide
**Deployments** list.

- **Overview**: status, release size and file count, resources (or static) and age; the hosts
  serving it (each environment whose pointer names it, plus the permanent preview URL); the git
  build that produced it; the runtime spec snapshot; who created it and when it was activated and
  last promoted; and the config snapshot's variable and secret **names** (never values), redirects
  and header rules.
- **Metrics**: traffic from the telemetry store for one host at a time, either an environment host
  it serves or its preview host. An environment host serves whichever deployment its pointer
  names, so a range can include traffic from before the promote. Custom domains are not counted.
- **Logs**: the live log panel scoped to this deployment's runtime output and its build log. The
  build toggle is disabled for uploads that did not come from git.
- **Files**: the Source viewer pinned to this release.
- Actions: open preview, **Promote** (active, non-production only), copy URL or id, pin/unpin, and
  delete (not offered for production; deleting returns to the project).

### Builds

- **Git source**: repository, branch, root dir, build command, output dir, `enabled` toggle and an
  optional webhook secret (≥16 chars; unsigned GitHub deliveries are rejected). Private repos need a
  Builder-side deploy key; there is no per-project credential in the UI.
- Webhook URL: `https://<platform>/api/webhooks/github/<slug>` (copy button). Use the same secret in
  GitHub.
- `Build now` builds the configured branch or an explicit branch/tag/commit; “promote to production
  on success” is ticked by default.
- Rows show status, ref, commit, start, duration; open a log dialog or cancel while `queued` /
  `building`. One job per Builder, 15-minute abandoned-claim requeue, 10-minute build cap.

### Source

`Source` is a read-only IDE for a deployment's immutable release artifact. It uses the manifest in
SQLite as the file index and lazily extracts individual entries from the stored zip, so browsing
does not unpack the whole artifact or write anything to disk.

- Pick any deployment from the release picker; production is selected by default. The header shows
  the release SHA, file count and artifact size.
- The explorer has collapsible folders and a path filter. `⌘P` / `Ctrl P` quick-opens a file and
  `⌘B` / `Ctrl B` toggles the explorer.
- Monaco opens each file in a tab and keeps per-file cursor and scroll state. Syntax highlighting
  covers the common web languages; word wrap, minimap and sticky scroll are in the toolbar.
- Raster images get a zoomable preview. SVG is shown as XML and everything else as text; files over
  2 MB and non-previewable binaries offer a download instead.
- **Download .zip** returns the original artifact and **Open site** opens the deployment URL.

Reading source requires `deployment:read`; there is no write path. File responses are
`text/plain` (or an image type only for raster previews) with `nosniff` and a sandbox CSP, so
deployed content can never execute on the platform origin.

### Domains

- `Add domain`: hostname (apex or subdomain, no scheme/port/path) and an optional “create `www` and
  redirect to the apex”.
- Unverified domains show two records with copy buttons: the **TXT** proof, and the traffic target —
  **A** when the content domain is an IP, otherwise **CNAME** to `<slug>.<contentDomain>`.
- `Check DNS` verifies **on demand** (the UI never polls); verified domains route to production and
  Caddy issues a certificate on the first request. `lastError` is shown as a warning.
- **Custom domains serve the production route.** Environment hosts are separate; per-environment
  domains are not part of v2.
- Removing stops serving and cleans up Yoal-created records; certificates are left to expire. The
  `www` choice is fixed at attach time — remove and re-add to change it.

### Runtime

Static projects show a “Static project” empty state — there is no workload. Process/container
projects show the runtime card (node, upstream, memory/CPU, deployment, memory reservation against
the node slice), the specification and node capacity (platform admins). Environment variables and
secrets live on their own **Variables** tab.

`Configure` edits the spec; saved values apply on the **next deploy**, never hot-reloaded. `Reset`
stops the workload and clears the spec but keeps deployments and releases.

| Field              | Applies to | Notes                                                                  |
| ------------------ | ---------- | ---------------------------------------------------------------------- |
| `engine`           | process    | `bun` (default) or `node`, the pinned Node.js LTS (D125)               |
| `command`          | process    | argv split on whitespace — no shell; defaults to `bun run start`, or the package.json `start` script for Node |
| `image`            | container  | OCI reference, pulled by the root helper; the container runs in its own user namespace |
| `port`             | both       | listen port; Caddy proxies to it locally                               |
| `healthPath`       | both       | probed before the agent reports ready                                  |
| `memoryMb`         | both       | admission unit and `MemoryMax` (32–8192)                               |
| `cpus`             | both       | CPU quota (0.1–8), not a hard pin                                      |
| `socketActivation` | process    | pass the socket via `LISTEN_FDS` (default on)                          |
| `env`              | both       | plain, readable `NAME=value` pairs                                     |
| `secrets`          | both       | write-only refs, delivered as env var or file; optional pinned version |
| `data.sizeMb`      | both       | optional persistent directory at `/data`                               |

### Container console

Container projects (only) get **Overview**, **Files** and **Shell** in a **Container** group
beside Logs. They act on the running container, not on a release, and each is gated by its own
permission (`container:inspect`, `container:files`, `container:exec`; Restart also needs
`project:update`) and hidden when `YOAL_FEATURE_CONTAINER_CONSOLE` is off.

- **Overview** is the live container: state, image and digest, node, unit and restart count, last
  exit, CPU/memory/network/disk rates, the process table, configuration (environment variable
  names only; values stay on the node), ports, mounts and sandbox flags. A browsable mount opens
  Files at that path; **Restart** re-applies the unit, which stops and starts the container.
- **Files** is a read-only browser of the image root and browsable mounts. Symlinks resolve inside
  the container, text previews stop at 1 MiB (binary and larger files offer only a download),
  listings stop at 2,000 entries, and secret/tmpfs mounts are never browsable.
- **Shell** is an interactive terminal with a replica, shell (`auto`, bash, sh, ash) and user
  (`default` or container `root`; capabilities stay dropped). It survives a tab switch and reload,
  and closes after 15 idle minutes, 8 hours, a restart, or **Close**.

The browser never holds a node credential: the control plane mints a five-minute token for one
workload and user, adds it on the internal gateway hop, and the node's agent redeems it with its
own node token. Files and shells are human surfaces, so API keys and MCP clients cannot use them
even when granted the permission. Shell opens/closes and file reads/downloads are audited; contents
and keystrokes are not (the D82/D96 token-and-gateway pattern).

### Settings

Name, slug (30-day redirect from the old address), placement, and separate production/preview
access. Placement changes are next-deploy changes too.

### Variables

Modelled on Vercel's and Cloudflare's environment variable screens. One sorted list of everything
the app's environment gets at start-up: **plaintext** variables, **secrets** (encrypted, write-only)
and **linked** variables injected by attached databases and storage (read-only, linking to their
source). Edits are a local draft (`_components/variables-draft.ts`, unit-tested); the footer counts
added, edited and removed rows, and `Save and restart` (or ⌘S/Ctrl+S) writes them in one
`saveVariables` action (`core.workloads.setVariables`): new secret values first, then the spec's
`env` and `secrets`. The whole save is validated before anything is written, so a refused save
leaves no secret versions.

- **Add form**: rows of Key, Value and Type (Plaintext or Secret), with `Add another` and "mark all
  as plaintext/secret". Pasting `.env` text into a Key field spreads it over rows. `Import .env`, or
  dropping a file anywhere on the card, does the same. Each row says what adding it will do
  (overwrite, replace a plain variable with a secret or the reverse, override a linked value) before
  it joins the list. Rows still in the form are added when you save.
- **List**: search; filter by type with counts; plaintext values are masked until revealed, per row
  or with `Show values`; copy a value. Each row's menu has Edit (also on double-click), Copy as
  KEY=value, Convert to secret, Revert changes and Remove. Rows show Added, Edited or Removed until
  saved. Removed rows stay struck through with `Undo`. Select rows to copy them as `.env` or remove
  them together.
- **Secrets**: editing one replaces its value (a new version on save), switches delivery between a
  variable and a `_FILE` path, or pins a version.
- **Edit as .env** shows the plaintext variables as `.env` text (`parseEnvFile`/`formatEnvFile` in
  `@yoal/contracts`: `export`, comments, quotes and multi-line values; no `${VAR}` expansion).
  Names left out of the text are removed. Secrets and linked variables are untouched.
- **Export**: copy or download the draft as `.env`. Secrets cannot be read back, so they appear as
  `# NAME=` comments.
- Inline errors block the save: an invalid or duplicate name, a plain variable that a secret also
  sets (`NAME`, or `NAME_FILE` for file delivery), a reference to a missing secret or version. A plain
  variable that overrides a linked one is a warning.
- Suggestions from `.env` files and code go into the add form so you can fill in values first.
  `Link` attaches a managed service the code expects.
- The **Secrets** card lists what the project can reference, marks the ones in use, offers `Use` for
  the others and `Delete` for this project's own.

## Secrets lifecycle

Secret names are `UPPER_SNAKE_CASE`. Reusing a name adds a version **within its scope**: this
project's `FOO` and the organisation's `FOO` are versioned separately. A reference resolves to the
project's own secret first, then the organisation's; another project's secrets are never visible or
delivered (D88). References use `env` or `file` delivery (a `0400` file exposed through
`NAME_FILE`) and may pin a version. Values never enter desired state; the agent fetches them
just-in-time at activation. The version each reference resolves to is part of the activation
fingerprint, so a new value (or deleting the latest version) restarts the apps that use it; it is
never hot-swapped into a running process.

## Node capacity and the Builder role

`/nodes` is platform-admin only. Cards show status, mode, agent version, heartbeat, host stats and
the **workload slice** bar (`reserved / slice` MB, free MB, workload count). Actions: drain/resume
(no new placements, existing workloads keep serving), copy node ID, rotate token, toggle **Builder**.

A Builder badge means the node claims git builds, one at a time; removing it leaves queued builds
waiting for another Builder. Admission runs at **deploy time**: `reserved + memoryMb ≤
sliceMemoryMb`, counting `pending/starting/running`; a refusal names the free budget, and `auto`
prefers the worker with the most free budget, then the edge. Capacity (`GET /api/v1/nodes/capacity`)
is shown to platform admins only.

## Status vocabulary

One mapping (`apps/control-plane/src/lib/status.ts`) colours every badge; `online`, `running` and
`building` also get the animated live dot.

| Tone             | Statuses                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ |
| success          | `active`, `online`, `ok`, `verified`, `succeeded`, `running`                                                             |
| info / warning   | `pending`, `queued`, `starting` / `building`, `draining`, `used up`, `unverified`                                        |
| danger / neutral | `failed`, `error`, `denied`, `offline`, `revoked` / `expired`, `inactive`, `disabled`, `deleted`, `cancelled`, `stopped` |

Workload status: `pending → starting → running`, plus `failed` / `stopped`. Domain status:
`pending → verified → active`, or `failed`. Brand tone marks `production`.

## End-to-end flows

**Process app.** `/projects` → `New project` with runtime `process` and a placement → project
**Runtime** → `Configure` (command, port, health path, memory) → **Variables** (plain, secrets) → deploy from CLI,
MCP or REST (`yoal deploy ./dist --project <slug>`) → confirm node, upstream and reservation on the
Runtime card. **Container app:** same, but set the `image` before the first deploy.

**Git → build → environment.** **Builds** → `Connect repository` (repo, branch, root, command,
output, webhook secret) and paste the webhook into GitHub → `Build now` or push to the branch → watch
the row / open the log → the artifact becomes a normal release and deployment. If “promote on
success” was ticked the production pointer moves; otherwise **Environments** → `Promote` points
staging (or production) at that active deployment.

**Custom domain.** **Domains** → `Add domain` → add the TXT and A/CNAME records (Cloudflare
auto-records handle this when a token and zone are configured) → `Check DNS` → verified domains
serve the production deployment and get a certificate on the first request.

**Zip deploy from the dashboard.** Project header → `Deploy` → choose the `.zip`, environment,
optional message and promote → the deployment appears on the **Deployments** tab and can be promoted
or rolled back like any other deploy.

## Deliberate limits

- **DNS verification is manual.** No background re-check or scheduled drift scan; press `Check DNS`
  after changing records.
- **Environment hosts are `<slug>--<env>.<contentDomain>`** (single label, covered by the wildcard
  certificate). No per-environment custom domains.
- **Secret values are write-only** — create, rotate and reference, never read back.
- **Dashboard deploys are `.zip` uploads** of a built artifact; there is no folder picker or
  presigned/multipart upload UI yet.
- **Static projects have no workload** and cannot configure a runtime.
- **One workload per project.** For process/container projects only the latest deployment is active
  (a production promote or rollback re-points the workload); per-preview runtimes are deferred.
- **Builds run only on a Builder node** (one at a time, 10-minute cap), and **spec/placement edits
  apply on the next deploy** — settings never restart or move a running workload.
