# Notification centre: activities, notifications and notices

Decisions D307–D314. Built 2026-12-13.

Before this, Yoal told people things in a dozen unrelated ways: toasts that vanished after four
seconds, four stacked banners above every page (What's new, storage setup, shared-domain mode, an
org suspended), an "Update available" badge in the header and a dot on Settings, a 1-second poller
and a hand-rolled state machine on Settings → Updates, a progress card under every platform
settings page, a floating progress card for mass actions, and alert emails as the only record that
a backup had failed. None of it survived a page change, none of it reached someone who was not
looking, and "what is Yoal doing right now?" had no answer.

The notification centre replaces all of that with three things and one place to see them:

| Thing | What it is | Stored? | Example |
|---|---|---|---|
| **Activity** (`act_…`) | A job: something running or finished, with progress | yes, mirrored from the owning service | a build, a mass delete, a database move, a Yoal update |
| **Notification** (`ntf_…`) | Something that happened, addressed to an audience | yes, one row per message, per-person receipts | "Backup of `orders` failed", "Yoal updated to v0.20.0" |
| **Notice** | A standing condition that holds until it clears | no, computed per request | "Yoal 0.20.0 is available", "This organisation is suspended" |

"Jobs" already means project cron jobs, so the job record is called an *activity*.

What it borrows and where it goes further than the clouds' versions:

- AWS's notification centre and Azure's bell both separate long-running operations from messages;
  so does this. Unlike either, the bell shows *running* work live (progress bars, steps, an ETA
  from previous runs of the same kind), and work that runs in the browser (uploads, exports) sits
  beside server work in one list.
- Follow anything ("notify me when done"), and everything you start is followed by default, so you
  hear when it ends even after closing the tab: in app, as a desktop notification from a background
  tab, by Web Push or by email, per topic and channel, with quiet hours.
- One failure is one notification for everyone who can act on it, not one per person per channel,
  and repeats fold into one line with a count.
- Toasts are still toasts, but every one lands in the bell's "This session" list, so a message that
  disappeared can be read again.
- Notices are computed, never stored: they disappear the moment the condition clears, and a person
  who hides one sees it again only when it changes (a newer release).

## 1. Shape

```
domain services ──track/update──▶ ActivityService ─┐
EventService, AlertService,                         ├──▶ InboxBus ──▶ /api/v1/inbox/stream (SSE) ──▶ dashboard store
IAM governance, host ticks ──publish──▶ NotificationService ─┘                                        (bell, banner, pages, toasts)
notice providers ──computed per principal──▶ NoticeService
                                         NotificationService ──▶ InboxDelivery (Web Push, email)
```

Code: `packages/core/src/inbox/` (`activities.ts`, `notifications.ts`, `notices.ts`, `bus.ts`,
`index.ts` for `InboxService`), contracts in `packages/contracts/src/inbox.ts`, tables in migration
`0156_inbox.sql`, the control-plane half in `apps/control-plane/src/lib/server/inbox.ts`, the
dashboard in `apps/control-plane/src/lib/inbox/`.

## 2. Activities

### 2.1 The record

An activity mirrors one unit of work owned by another service. The owning service stays the source
of truth (an operation row, a flow, a build row, the updater's status file); the activity is a
read model that every surface can show the same way. Fields (`ActivityView`): source and source id,
kind, title, status, visibility, message, item progress (`done/total/failed`), ordered steps,
subject (`{ kind, id, label }`), actor, an `href` to where the source shows it in full,
`cancellable`, `hasLog`, error, timestamps, `etaAt`, and `following` for the reader.

Statuses: `queued`, `running`, `waiting` (needs a decision, e.g. a planned operation), then
terminal `succeeded`, `partial`, `failed`, `cancelled`.

### 2.2 Rules (D308)

- `(source, source_id)` is unique; `track()` upserts. Mirroring never throws into the owning
  service: a failure is logged and the domain operation carries on.
- A late update never reopens a finished activity, so a slow event cannot resurrect a job.
- Visibility is `org` (members of the org who can see the subject), `platform` (platform admins:
  updates, node updates, platform prune) or `private` (the actor only).
- The ETA is the progress rate when items are counted, else the median duration of the last ten
  finished runs of the same kind.
- A sweep fails anything not updated for 6 hours (`notify: never`, so nobody is woken for it) and
  deletes finished activities older than the operation history policy (`operationHistoryDays`).

### 2.3 Finishing (who hears about it)

When an activity reaches a terminal status:

- Followers get `activity.succeeded` or `activity.failed` (user-addressed). The actor follows
  their own work unless they turned off "Follow jobs I start".
- A source can also **broadcast** the finish to an org audience: builds broadcast failures as
  `deployment.failed` to members holding `build:read`. The actor is excluded from the broadcast
  and still gets their follower notification; other followers are skipped because the broadcast
  already reached them.
- `notify: 'never'` suppresses both (dropped plans, stale sweeps).

### 2.4 Source handlers

`registerSource(source, { cancel, log, refresh })` lets the generic API stop work, read its log and
re-read domain state (before `?wait` and at boot). Stop is offered only when `cancellable` is true
and the handler's `cancel` runs with the caller's principal, so the owning service's own
permission check decides.

### 2.5 Sources wired today

| Source | Owner | Notes |
|---|---|---|
| `operation` | `OperationService` (mass actions, prune, blueprints) | progress per item; `planned` maps to `waiting`; cancellable |
| `flow` | flows engine (database moves, failovers, storage moves, node rollouts) | steps from the flow definition; cancellable |
| `build` | `BuildService` | queued → building → result; failure broadcast as `deployment.failed`; cancellable |
| `node-update` | `NodeService.scheduleUpdate` (operator-requested, D99) | settled from the heartbeat; rollout nodes are covered by the rollout's flow |
| `node-drain` | `NodeDrainService` (D271, D315) | one per drain (`<nodeId>:<started>`): items left as progress and steps, `waiting` when only blocked items remain; succeeded once the node is clear, cancelled on resume or removal; refreshed on every failover tick |
| `pipeline` | `PipelineEngine.mirrorRun` | one per run attempt (`<runId>:<attempt>`); jobs as steps and progress; waiting while a job awaits approval; failure broadcast as `pipeline.failed`; cancellable |
| `backup` | `DatabaseService.createBackup`, `tickBackups` | every backup: queued → dumping → result. A manual one is followed by the person who asked; a scheduled one has a system actor, so its success tells nobody and its failure notifies the org as `backup.failed` (§3.5) |
| `restore` | `DatabaseService.restoreBackup` | restore into a new database (`<databaseId>:<backupId>`); failure broadcast as `backup.failed`. A move's restore belongs to its flow |
| `drill` | `NodeDrillService` (D235), `DatabaseFailoverPolicyService.drill` | node offline drills (running while dark, the offline mark and the return as messages, stoppable) and database failover drills (finish with time to writable and lost commits). Catalogue runs reuse these two records |
| `node-join` | `NodeService.createJoinToken` / `join` / first heartbeat | per join token: waiting for the command → enrolled → succeeded on the first heartbeat; failed when the token expires unused (maintenance sweep). Cancel while waiting withdraws the command (`revokeJoinToken`, audited as `node.join_token_revoke`) |
| `kubernetes` | `KubernetesService` | per node component request (`kcr_…`): queued → running when handed to the node → result; a newer request cancels an unanswered one; failed after 30 min without an answer (a late result still settles it). Tenant cluster starts (create, restore) finish when the cluster runs or fails; restarts finish when every machine re-fetched its activation and reported running, or fail after 20 min |
| `disk` | `DiskService` | adding and removing a disk on a node, and disk speed tests |
| `pool` | `PoolService` | creating, updating (settings, upgrade, membership: `update:<poolId>:<generation>`, members on the generation as progress) and removing a disk pool; draining a disk out of it; pool speed tests. A create or update not running on every member within 30 min fails without changing the pool |
| `self-update` | control-plane host (§5.1) | mirrored from the updater's status file; log = updater log |
| `platform-config` | control-plane host (§5.2) | mirrored from the root helper's status file |

`deployment`, `drill`, `database`, `cloud-shell` and `system` are reserved sources.

An update that changes nothing but `updated_at` (a mirror re-reporting the same state on every
tick) is written but not published, so condition mirrors such as drains do not wake every tab.

The Activity page filters by status, kind, "started by me" and project (D436: jobs whose subject is that project,
such as builds and deploys; `?project=<id>`).

### 2.6 Pages that follow work

Pages that show state a job changes refresh on that job's activity events instead of polling:
`inbox.refreshOn(match, refresh)` calls `refresh` (debounced) whenever a matching activity changes,
and returns an unsubscribe for an `$effect` (D315):

- the nodes page and Platform → Updates' fleet section: `node-update`, `node-drain`, `node-join`
  and `node.rollout`;
- Platform → Disks and Network shares: `disk` and `pool`; Platform → Kubernetes component: `kubernetes`;
- the HA page's drill panels: `drill`; its machine setup: `node-join`;
- the pipelines list and a repository's runs: `pipeline`;
- Platform → Updates' run detail (phase, log): `self-update`. The host mirrors the updater's status
  file into the activity every 2 s while it runs; when the control plane restarts mid-update, the
  stream's reconnect snapshot re-sends the activity, which re-reads the detail.

What still polls, and why:

- live state rather than a job: the HA status, regions and setup-plan cards, the alerts pages and
  the sidebar's firing-alert badge, the overview's resource summary, a project's container panel,
  logs and scaling panel (copies starting, autoscaling), and custom dashboards' chosen auto-refresh;
- log tails, which are not activity events: a pipeline run's page and an activity's detail page;
- a pipeline trigger while it resolves (cloning to read the workflows): it may end with no run, so
  there is no `pipeline` activity to wait for; the poll stops when it settles;
- error tracking's setup, which re-reads every few seconds (up to 15 minutes) until the first event
  arrives;
- the database studio, which waits a few seconds for its read-only account while a session opens.

Cron and job runs are not mirrored: a schedule can fire every minute and would bury the activity
list. Their failures notify as `cron.failed`.

### 2.7 Pages

`/activity` lists everything the caller can see with filters (status, kind, "started by me") as
query parameters, kept live by the stream. `/activity/:id` shows progress, steps, details, the
source's log (polled every 2 s while running), Stop and "Notify me when done".

## 3. Notifications

### 3.1 Audiences, not fan-out (D309)

A notification is one row addressed to an audience:

- `{ type: 'user', userId }`
- `{ type: 'org', orgId, permission? }`: members of the org; with a permission, only holders
- `{ type: 'platform', capability? }`: platform admins; with a capability, only holders

Who can see a row is decided when it is read, from the reader's current membership and
permissions, so someone who loses access stops seeing org messages without any cleanup. Per-person
state (read, archived, snoozed until) lives in `notification_receipts`. The actor who caused a
message is never notified about it unless `notifyActor`.

### 3.2 Grouping

A notification with a `groupKey` that repeats for the same audience inside the group window (6
hours) bumps `count` and `updated_at` instead of inserting, and clears the read receipts of people
who had read it, so it comes back as unread once rather than as twenty lines.

### 3.3 Topics

A topic is what a person subscribes to (`notificationTopics` in contracts): `activity.succeeded`,
`activity.failed`, `deployment.failed`, `deployment.promoted`, `pipeline.failed`, `cron.failed`,
`backup.failed`, `database.failover`, `alert.firing`, `error.assigned` (D434), `alert.resolved`, `update.available`,
`update.finished`, `node.status`, `ai.budget` (an AI key reached 80% or 100% of a budget, docs/AI.md §7.5,
D461), `access.request` (required), `org.status` (required), `system`.
Adding a topic needs no migration; an unknown stored topic is shown with the `system` defaults.

### 3.4 Channels and preferences (D310)

Channels are `inApp`, `push` (Web Push to the person's registered devices) and `email` (the
platform mail transport, D238). Each topic has channel defaults; a person overrides them per topic
at Settings → Notification preferences (`/settings/notification-preferences`). Required topics keep `inApp` on whatever is sent. Quiet hours hold
push and email (they still land in the bell); critical severity always goes through. "Desktop
notifications" shows a system notification from an open dashboard tab when it is in the
background. Channels the install cannot deliver (no VAPID keys, no mail route, no email on the
account) are shown disabled.

**Quiet hours and the daily digest (D437).** Quiet hours are two `HH:MM` times in an IANA time zone
the person picks (default: the browser's); the server refuses unknown zones. Inside them push is
skipped and email is *held*: each held notification is queued in `notification_digest_queue`
(reason `quiet`), and the first maintenance tick after the quiet hours end sends one email listing
the held items that are still unread and not archived. Critical severity is never held. The
optional **daily digest** (`digest: { enabled, hour, timezone }` in the preferences) collects
notifications whose topic reaches the person in the bell but by neither push nor email
(`topicInDigest`): they are queued with reason `digest`, and at the first tick on or after `hour`
local time (once per local date, tracked in `notification_digest_state`) one email lists the still
unread ones. An empty digest sends nothing. Both use the platform mail path (D238) through the
same `InboxDelivery.email` hook as live email; a person without an email address gets neither, and
turning the digest off drops what was queued for it. Queued rows older than 7 days, or whose
notification is gone, are swept. Lists stop at 50 lines.

### 3.5 Who publishes

- `EventService` emitters, the existing seam every domain event already passes through: production
  promotions and rollbacks (`deployment.promoted`), backup failures (`backup.failed`), alert rules
  firing and resolving (`alert.*`), cron runs failing for good, a schedule pausing and recovering
  (`cron.failed`).
- `AlertService.deliverSystem`: built-in system alerts go to platform admins, routed to
  `node.status` (node offline and back online), `database.failover` (only a database primary's
  failover, `failover:database:`) or `alert.*` (everything else, workload replica placement included).
- IAM governance: access requests to their approvers, decisions to the requester, review starts
  and overdue reviews to the reviewer (`access.request`), alongside the existing emails.
- Activity finishes (§2.3) and the control-plane host: `update.available` once per new release,
  `update.finished` when a run ends.
- AI usage ingest: `ai.budget` once per key, budget, period and threshold (80% and 100%) to the org's
  `ai:read` holders (D461).

### 3.6 Pages

The bell's Inbox tab shows notifications grouped by day. `/notifications` is the full history with
filters (inbox, unread, archived, all; topic; severity), select-all and bulk read, unread, snooze
and archive, and older pages. **Mark all read** (bell and page) shows Undo for about 5 seconds
(D372): `POST /notifications/read` answers with `newlyRead`, the ids it took from unread to read
(snoozed ones left out), and Undo marks exactly those unread.

## 4. Notices (D311)

A notice provider is a function of the principal that returns a `NoticeView` or null. Nothing is
stored except a person's dismissal (`notice:<id>` in receipts, with the version they dismissed).
Notices today:

| Notice | Shown to | Severity | Presentation |
|---|---|---|---|
| `org-status` | members of a suspended or deleting org | critical | banner |
| `storage-onboarding` | holders of `platform:storage` until storage is set up or skipped | warning | inbox |
| `whats-new` | platform admins with unreviewed changes | warning if a change needs a decision, else info | inbox; `count` drives the user menu's What's new badge |
| `shared-domain` | everyone, in shared-domain mode | warning | inbox, not dismissible (D19: the warning is persistent) |
| `update-available` | holders of `platform:updates` | info | inbox, dismissible per version |
| `update-approval` | holders of `platform:updates` when the updater stopped for destructive migrations | warning | inbox, not dismissible |
| `alerts-recommended` | people who can create alert rules, while a live project has an unanswered recommended-alerts offer ([ALERTS.md](./ALERTS.md) §8, D421) | info | inbox, dismissible per set of projects; hidden on `/alerts`, which shows the offer itself |
| `usage-reporting-failing` | platform admins who own the organisation they are in, once the daily usage report has failed three days in a row ([USAGE-ANALYTICS.md](./USAGE-ANALYTICS.md), D527) | warning | inbox, dismissible per streak; clears on the next success |

`presentation: 'banner'` is reserved for conditions that change how the whole dashboard behaves;
those show in the one banner strip above every page as well as in the bell (`hideOn` lists pages
that resolve them). Everything else is a card in the bell's "Needs attention" section. Warning and
critical notices count toward the bell's badge; info notices do not. A dismissible notice hides
until its `version` changes. Notices are recomputed when a provider signals a change and at least
every minute on the stream.

The Settings sidebar's Updates hint and the Settings overview's update card read the same
`update-available` / `update-approval` notices, and show a pulsing "Updating" dot while a
self-update activity runs, so there is one source for every "update" marker.

## 5. The control-plane half

### 5.1 Yoal updates (D314)

Updates run in root helpers that write status files and restart the control plane mid-run, so they
cannot call core directly. The host mirrors them:

- `requestUpdate` stores a run record (`inbox.self_update_run` in `settings`: source id, request
  time, actor, target) and immediately tracks a queued `self-update` activity.
- A tick re-reads the status file every 2 s while something is running, else every 30 s, and once
  at boot (only on the primary). The status file describes the previous run until the updater
  picks the request up, so it counts as this run's only once it was written after the request.
- A run that nothing reports on for 2 minutes fails with "The updater never started" and the
  systemd units to check.
- A run started outside the dashboard (the CLI, an automatic update) gets its own activity.
- When the activity finishes, `update.finished` goes to holders of `platform:updates` (except the
  actor, who gets their follower notification), and the update notices are recomputed.
- Platform → Updates follows the activity for the run's lifecycle (start, end, "never started")
  and reads `/settings/updates/status` only for the detail it draws (phase, method, log), every
  2 s while a run is in flight. The stream survives the control plane restarting (EventSource
  reconnects), and the page says it is reconnecting meanwhile.

### 5.2 Platform settings

`submitConfigRequest` tracks a queued `platform-config` activity with the request id; the same tick
moves it through Queued → Apply → Install → Restart from the helper's status file. The progress
card on each settings page reads that activity (progress bar, steps, a Details link) and reloads
the page's data once it ends; the person who asked is notified even if they left.

## 6. The stream (D312)

`GET /api/v1/inbox/stream` is one Server-Sent Events connection per dashboard tab:

- `snapshot` on connect (unread count, the newest notifications, notices, running and recent
  activities), then `activity`, `notification` (with the new unread count), `receipts` (the
  reader's own read/archive/snooze changes from another tab) and `notices`.
- Each event is checked against the reader's visibility before it is sent; activity events are
  coalesced to at most one per activity per 250 ms.
- A heartbeat every 15 s keeps proxies from closing it.
- After three failed connections the client polls `GET /api/v1/inbox` and retries the stream: every
  3 s and after 10 s while any activity runs (a Yoal update restarting the control plane), every
  20 s and after a minute otherwise.

## 7. Retention

- Finished activities: `operationHistoryDays` (Platform → Retention & defaults); stale running
  activities fail after 6 hours.
- Notifications and their receipts: 30 days.
- Notice dismissals: until the notice's version changes.
- Held quiet-hours email and digest entries (D437): until sent, or 7 days.
- The maintenance sweep runs both.

An org purge deletes its activities and notifications (and their followers and receipts) with the
org's other rows; preferences belong to the person and stay.

## 8. Dashboard

### 8.1 The bell and the panel

The bell sits at the right of the header. Its badge counts unread notifications plus warning and
critical notices (red when any notice is critical); a spinning ring means work is running. Opening
it shows a side panel with two tabs:

- **Inbox**: "Needs attention" (notices), notifications by day with quick read, snooze (1 h, 4 h,
  tomorrow morning, next week) and archive, then "This session" (§8.3).
- **Activity**: "Running now" (server jobs and browser jobs together, with progress, steps, follow
  and stop) and "Recently finished".

The footer links to `/notifications` or `/activity` and shows whether updates arrive live or by
polling.

### 8.2 Banner strip

`AttentionBanner` is the only banner area: banner-presentation notices, server-rendered on first
paint from the layout's streamed `notices` and kept live by the stream afterwards.

### 8.3 Toasts (D313)

Every toast goes through `#lib/inbox/toast.js`, which has svelte-sonner's API. Each success,
error, warning, info or message toast is also recorded in the tab's session log (sessionStorage,
50 entries), shown under "This session". Clipboard confirmations and calls with `{ record: false }`
are not recorded. `toast.activity(id)` follows a server activity with one live toast that turns
into its result, with a Details action. Mass actions show one live toast per operation that the
result replaces, in place of the old floating progress card.

### 8.4 Browser jobs

`inbox.startLocal({ title, total?, cancel?, href? })` returns a handle (`update`, `succeed`,
`fail`, `cancelled`) for work that runs in the browser. Storage uploads and Logs Explorer exports
use it, so they show in the Activity tab and their result is kept in the session log. They are not
stored on the server and do not outlive the tab.

## 9. API

See [API.md](./API.md) "Notification centre". Not exposed over MCP yet: an agent can already wait
on its own work through the operations and flows endpoints, and the inbox is a person's view.
