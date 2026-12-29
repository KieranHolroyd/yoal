# Usage analytics

Yoal can send a small, anonymous usage ping to help us understand how the platform is actually
used — which features people turn on, which runtimes and engines they choose, and which parts are
never touched — so the next piece of work goes where it is useful. It is **off by default** and only
ever runs because a platform owner turned it on.

The collector, the protocol and this document all live in this repository. An operator can read
exactly what leaves their server and, if they prefer, run the collector themselves.

- Wire format: [`packages/contracts/src/usage-analytics.ts`](../packages/contracts/src/usage-analytics.ts)
- Collector: [`apps/usage`](../apps/usage)
- Sender: [`packages/core/src/usage-analytics.ts`](../packages/core/src/usage-analytics.ts)
- Page openings: [`packages/core/src/page-openings.ts`](../packages/core/src/page-openings.ts)
- Decisions: [D211](./DECISIONS.md) (the ping), [D526](./DECISIONS.md) (the collector accepts any
  well-formed counter), [D527](./DECISIONS.md) (page openings)

## Consent

There are three ways to opt in, and all write the same setting:

1. **The setup wizard**, on the last step. A checkbox labelled "Send anonymous usage data", with a
   link to Settings, is unticked. Saving the step records the choice.
2. **System → Usage reporting**, for anyone who skipped it or wants to change their mind.
3. **What's new**, for an install updated from a release before D211, which asks once.

Either way the page shows the exact JSON body of the next ping before it is sent, built from the
install's current state. Turning the setting off stops sending immediately; the next maintenance
sweep is a settings read and nothing else. Only a user who can administer the platform
(`platform:settings`) can change it, and the change is audited as `usage.analytics.update`.

**Page openings need a yes of their own (D527).** Every opt-in above names them, so turning
reporting on answers for both. An install that was already on when the release with D527 arrived
agreed to a report without them: it keeps sending exactly that until a platform owner answers the
question on System → Usage reporting. Saving the page again is not an answer. The choice can be
changed there at any time (audited as `usage.analytics.pages`), and a no survives turning reporting
off and on again.

## What is sent

One ping a day at most. Every field is a fixed count, an enum or a random id:

| Field | Example | Meaning |
|---|---|---|
| `v` | `1` | Protocol version. |
| `id` | `usage9f2…` | Random per-ping id, so a retried POST is stored once. |
| `installId` | `4f1c…` (32 hex) | Random 128-bit id generated on this install when it is first enabled. Not derived from anything. |
| `sentAt` | `2026-11-10T12:00:00.000Z` | When the sender built the ping. |
| `version` | `0.4.2` | The Yoal release. |
| `os`, `arch` | `linux`, `x64` | Platform family, not a kernel or hostname. |
| `metrics` | `{ "projects": 4, … }` | Counts from the table below. |
| `features` | `["FUNCTIONS", "EMAIL"]` | Feature flags that are switched on. |
| `capabilities` | `["telemetryStore", "email"]` | Optional services that are actually configured. |
| `pages` | `{ "logs": { "opens30d": 12, "days30d": 5 } }` | Optional: how often each dashboard page was opened, below. |

The sender's lists are fixed: every key comes from the contract in
`packages/contracts/src/usage-analytics.ts`, and there is no string field other than the version,
the OS family and the protocol-level enums. The metric keys:

| Key | Counts |
|---|---|
| `orgs`, `users`, `members` | Organisations, platform user accounts, memberships. |
| `nodes`, `nodesOnline` | Registered nodes and nodes currently online. |
| `projects`, `projectsStatic`, `projectsProcess`, `projectsContainer` | Live projects by runtime. |
| `deployments`, `deploymentsActive`, `deployments30d` | Deployments, active ones, and those created in the last 30 days. |
| `databases`, `databaseEngines` | Live databases and how many distinct engines are in use. |
| `storageInstances`, `brokers`, `volumes` | Object storage, queue brokers and app volumes. |
| `functions`, `pipelines`, `registryRepositories` | Functions, pipeline repositories and registry repositories. |
| `emailDomains`, `ssoProviders`, `userPools` | Email domains, SSO providers and user pools. |
| `domains`, `shareLinks`, `accessKeys` | Custom domains, live share links and access keys. |

Features are the `YOAL_FEATURE_*` flags that are on. Capabilities are the opt-in services that are
configured: `telemetryStore`, `email`, `backups`, `githubApp`, `sentry`, `logDrains`, `sso`,
`userPools`, `registry`.

`pages` lists the dashboard pages opened at least once in the last 30 days, each with the number of
openings (`opens30d`) and the number of different days (`days30d`), for the whole install. The keys
are a fixed list (`usagePageKeys`), never an address or a name. They are rolling totals, so a missed
report loses nothing. The field is absent while page openings are not shared or not counted. `{}`
means shared, and nothing was opened.

A representative body:

```json
{
  "v": 1,
  "id": "usage4c0f9d2e7b1a8e5f6d3c2b1a0f9e8d7c",
  "installId": "4f1c9a2b7d3e8f6a0c5b9d4e2f1a7c3b",
  "sentAt": "2026-11-10T12:00:00.000Z",
  "version": "0.4.2",
  "os": "linux",
  "arch": "x64",
  "metrics": {
    "orgs": 1, "users": 3, "members": 4, "nodes": 1, "nodesOnline": 1,
    "projects": 6, "projectsStatic": 4, "projectsProcess": 1, "projectsContainer": 1,
    "deployments": 41, "deploymentsActive": 6, "deployments30d": 7,
    "databases": 2, "databaseEngines": 1, "storageInstances": 0, "brokers": 0,
    "volumes": 1, "functions": 0, "pipelines": 1, "registryRepositories": 0,
    "emailDomains": 1, "ssoProviders": 0, "userPools": 0, "domains": 3,
    "shareLinks": 0, "accessKeys": 2
  },
  "features": ["FUNCTIONS", "EMAIL", "BACKUPS_RESTORE"],
  "capabilities": ["telemetryStore", "email"],
  "pages": {
    "overview": { "opens30d": 61, "days30d": 19 },
    "project": { "opens30d": 44, "days30d": 15 },
    "settings.members": { "opens30d": 2, "days30d": 1 }
  }
}
```

## What is never sent

The sender builds every ping through the strict `usagePingSchema`, so a field added by mistake
never leaves the install. That schema, and the code that fills it, are what guarantee the contents
of a ping from Yoal. The payload has no room for any of these:

- hostnames, IP addresses, domain names, node names or labels;
- user, organisation, project, database, storage, broker or pipeline names and ids;
- file paths, environment variable names or values, secret names or values;
- request logs, visits to your sites, visitor addresses or cookies;
- who opened a dashboard page, in which organisation, which project or database it was, or when;
- email addresses, billing details or licence keys;
- anything derived from the server's identity: the `installId` is random bytes.

The collector does not store the client address. Rate limiting keys in memory only and the key is
discarded within a minute.

## Page openings (D527)

Yoal can count how often each dashboard page is opened, and shows
it to platform admins under System → Usage reporting → **Pages opened**: openings and days per
page over 30 days, and the menu entries nobody opened. **Counting is off by default,
like the report.** It runs while the report shares page openings, and stops when reporting is turned
off. The switch there overrides that either way: on counts for this install alone, off counts and
sends nothing. A later yes to sharing lifts an earlier off. **Clear counts** deletes them.

- **What counts.** One opening when a signed-in person arrives at a page, by a link, the back
  button or a full load. Not: hover preloads, data refreshes, form actions, a tab sitting open,
  reloading, a page that answered with an error, or moving between a page's own tabs. A tab with a
  key of its own (Audit log under Activity) and another project's page do count.
- **Which page.** `apps/control-plane/src/routes/(dashboard)/_lib/nav/page-openings.ts` maps a
  route to a key through the two menu registries' stable ids, so renaming or regrouping a menu entry
  keeps its count. A page on no menu and not listed there (Cloud shell, What's new) is not counted.
  A test fails when a menu entry has no key. To add one, add it to `usagePageKeys`. The
  collector accepts keys it does not know (D526); redeploying it only adds the page to its "nobody
  opened" list.
- **What is stored.** `page_openings` (migration 0177): UTC day, page key, number. No user,
  organisation, address or time of day. Days older than the 30-day window are deleted.
- **What it costs.** The browser sends the key once per opening. The server adds it up in memory,
  and the 60-second maintenance sweep writes the batch in one statement, or does nothing when there
  is none. A restart writes what is left; a crash loses at most the last minute.
- **HA.** Only a confirmed primary runs the sweep, and hooks refuse writes on a standby, so a
  standby never counts or writes.

## Lifecycle

- Enabling generates `installId` once (`randomBytes(16)` as 32 hex characters) and stores it in the
  `settings` table under `usage.analytics`. It reaches the network only inside a ping.
- The first ping is sent within a minute of enabling, so "on" is observable. After that the
  maintenance loop (`MaintenanceService.run`, every 60 s) sends at most one a day.
- A failed ping records the reason on the settings page (an HTTP status or a short transport error)
  and is retried on the next day's tick — never in a loop. A collector outage costs one day.
- After three failed days in a row, platform admins get the `usage-reporting-failing` notice in the
  bell, with the last error (D527). Several tries on one day count as one day. The next successful
  ping, or turning reporting off, clears it.
- Disabling stops sending, clears the scheduled time and the recorded error, and keeps the id so a
  later opt-in does not look like a new install.
- The ping has a 10-second timeout, and the send is fire-and-forget from maintenance: a slow or
  unreachable collector cannot hold the loop open.
- Successful sends and setting changes are audit rows (`usage.analytics.send`,
  `usage.analytics.update`). The audit entry never contains the payload or the install id.

## Endpoint

The default is `https://yoal-analytics-engine.kierancloud.dev/api/v1/ping`.

- `YOAL_USAGE_ANALYTICS_ENDPOINT` on the control plane pins another endpoint and wins over the
  dashboard field. Use it when a host should never talk to the default collector.
- System → Usage reporting can set a different endpoint for one install without editing files.
- An endpoint must be an absolute `http(s)` URL with no credentials. `http://` is accepted so a
  collector on a private network works; the page warns that it is unencrypted.

Pointing every install at your own collector is supported and does not need a code change: run
`apps/usage` and set the variable or the dashboard field.

## The collector

`apps/usage` is a single Bun process with one SQLite file. It receives the pings and serves an
operator dashboard over them. It is deployed as a normal Yoal project, so the same source that
receives our pings can be run on your own install.

| Route | Purpose |
|---|---|
| `POST /api/v1/ping` | Read by shape and store. `202` accepted (also for a duplicate id, and when some fields were left out), `400` malformed identity field (`{ error, field }`), `413` too large, `415` not JSON, `429` rate-limited, `405` wrong method. |
| `GET /healthz` | `{ ok, version }`. |
| `GET /` | The operator dashboard (sign-in page when signed out). |
| `GET /api/v1` | What the service is and where the docs are, as JSON. |
| `GET /api/v1/stats?days=30` | Aggregate stats as JSON, for scripts. Needs `Authorization: Bearer <YOAL_USAGE_ADMIN_TOKEN>` or a dashboard session with a second factor. |
| `GET /api/v1/overview`, `/api/v1/installs` | The dashboard's data. A dashboard session with a second factor only. |
| `/api/auth/*` | Better Auth (sign-in, two-factor, passkeys, account admin). |

### What the collector accepts (D526)

The collector does not copy the sender's schema. Until December 2026 it did, and because releases
never redeploy it, its bundle knew only the feature flags of mid-November: from 19 November every
ping from a newer install was refused whole for carrying `AI`, `CRON`, `KUBERNETES`, `REGIONS` or
`STEERING`. Now it checks shape and bounds, never membership, so a new flag, capability, metric,
page or whole new group is stored and shown with no collector change:

- **Identity fields** (`v`, `id`, `installId`, `sentAt`) must be well formed or the ping is refused.
  Any integer `v` from 1 is read. A malformed `version`, `os` or `arch` becomes `unknown`/`other`.
- **Every other top-level field is a group** in one of three shapes: a list of names (`features`),
  a map of name to count (`metrics`), or a map of name to a small flat map of counts (`pages`).
  A field in any other shape, such as a string, is dropped.
- **Names** are 1–48 characters of letters, digits, `.`, `-` and `_`, starting with a letter or
  digit, and not an IPv4 address or a long hex id. **Counts** are integers from 0 to 1,000,000,000.
- Bad entries are dropped one by one and never fail the rest of the ping. The log line for the
  ping names the fields and counts what was left out, never a value.
- **Caps:** 24 groups and 200 entries per group in a ping (8 counts per record), a 32 KiB body; at
  most 48 groups and 400 names per group in the collector's catalogue. Names the contract defines
  are always accepted, and catalogue entries not seen for the retention window are pruned.

Flexible is not leaky: no string value is ever stored, only names, and a name is a short slug. A
slug can still spell something (a hostname fits the pattern), so the guarantee about contents is
the sender's fixed lists, not the collector. Against a junk sender, the caps bound what one can
add, and the dashboard marks names the contract does not define: "new" for a newer release's name,
"one install" when only one of several reporting installs sends it.

### Storage

`installs` is one row per anonymous install (first/last seen, version, OS, arch, ping count).
`pings` holds each accepted ping as `{ identity…, groups: { name: { kind, … } } }`, unique by ping
id. `counter_groups` and `counter_names` are the catalogue of every group and name that has
arrived; the stats view is driven by it. Raw pings are kept for `YOAL_USAGE_RETENTION_DAYS`
(default 400); installs are kept so totals survive pruning. Stored pings from before D526 are
rewritten into groups once, at the first start of 0.3.0 (`PRAGMA user_version = 1`).

The stats view aggregates each install's latest ping in the window. A list group shows each name's
share of the installs that sent the group; a numbers group shows installs reporting, total, median
and average per name. Installs whose latest ping lacks a group are "not reporting" for it, never
zero. `GET /api/v1/stats` and `/api/v1/overview` carry every group in `groups`, page openings in
`pages` (`reporting`, `opened[]` with installs, total opens and median days, and `unopened`, the
contract's page keys nobody opened), and the older `metrics`, `features` and `capabilities` shapes
for scripts.

Limits: a 32 KiB body cap before parsing, 60 requests a minute per client address, and no CORS
header (no browser should post here). The listener is loopback-only behind Caddy.

### The dashboard

Operators sign in with Better Auth (the same version as the control plane):

- **Email and password, no public sign-up.** The first account is created on `/setup` with a
  setup token. The collector writes that token to its log at boot while no account exists, or uses
  `YOAL_USAGE_SETUP_TOKEN`. Setup closes once an account exists. Admins add everyone else from
  **Users**.
- **A second factor is required to see any data**: an authenticator app (TOTP, with backup codes)
  or a passkey. Until you enrol one, a signed-in person sees only **Account**. The server enforces
  this on every data route, and on the admin routes too.
- **Roles:** an admin manages accounts; a viewer reads the dashboard.
- **Sessions** last 7 days and can be listed and revoked from **Account**. Cookies are `__Host-`
  and Secure over HTTPS. Credential endpoints have tight rate limits (5 sign-ins a minute per
  address).
- The Better Auth secret is generated on first boot and stored in the data directory (0600), unless
  `YOAL_USAGE_AUTH_SECRET` is set. A restart or redeploy never signs anyone out.

The dashboard shows active and new installs per day, versions, OS and architecture, feature and
service adoption, the most opened pages, platform-size metrics, and any other group that has
arrived. Every figure comes from each install's latest ping in the chosen window. **Pages** ranks
dashboard pages by the share of reporting installs that opened them and lists the pages nobody
opens, which is what to merge, move or drop from the menus. **Installs** lists installs by last
seen. Only a 12-character prefix of each random id is shown.

### Running it yourself

```sh
bun install
YOAL_USAGE_DATA_DIR=.data/usage bun run --cwd apps/usage dev
```

Then set `YOAL_USAGE_ANALYTICS_ENDPOINT=http://127.0.0.1:8790/api/v1/ping` (or the dashboard field)
on the installs you want to report there. See [`apps/usage/README.md`](../apps/usage/README.md) for
every variable and the deployment shape on Yoal.

## Verifying it

- **System → Usage reporting → Send one ping now** sends a single ping and reports the result.
- The raw JSON panel on the same page is the body that would be sent; it is built live from the
  database.
- The audit log records each send, and the collector's dashboard (or `GET /api/v1/stats` with the
  admin token) shows the install appearing.
