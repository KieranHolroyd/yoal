# Optimisation candidates: details (2026-12-17)

Full problem, fix and skeptic note for each ID in `optimisation-candidates-2026-12-17.md`, in rank order.

#### O001 — Pause dashboard auto-refresh while the tab is hidden
`apps/control-plane/src/routes/(dashboard)/dashboards/[id]/+page.svelte:161` · polling · per-tick · impact high (finder said high) · effort S · confirmed

- **Problem:** The refresh setInterval runs refreshNow every 5s to 1h with no document.hidden check. refreshNow invalidates every ['observability','query'] key, so every panel re-runs its ClickHouse query even when the tab is in the background. Left open in a background tab, a dashboard costs a full set of queries on each tick.
- **Fix:** Skip refreshNow when document.hidden, and refresh once on visibilitychange when the tab becomes visible again. Alternatively use TanStack refetchInterval with the default refetchIntervalInBackground=false.
- **Verifier:** dashboards/[id]/+page.svelte:161-164 sets a plain setInterval calling refreshNow with no document.hidden check. refreshNow (line 146-151) invalidates every ['observability','query'] key, so each panel's ClickHouse query re-runs in background tabs. The fix is valid: skip when hidden and refresh on visibilitychange.

#### O002 — Stop re-summarising every operation on each SSE progress tick
`packages/core/src/operations/service.ts:385` · polling · per-tick · impact medium (finder said high) · effort S · confirmed

- **Problem:** events() polls every 250 ms per open stream. Each tick calls this.view(row), which runs summarize(): a GROUP BY over all operation_items plus a query that fetches flags_json for every ok item and JSON.parses it. The fingerprint is then built from that summary, so the full aggregation runs 4x/s per viewer for the whole life of a running prune.
- **Fix:** Build the fingerprint from the operations row counters (status, phase, total, done, failed) and call summarize() only when that changes or a progress event is due. Better, wake the stream from the item-write path with SignalWaiter (waiter.ts) instead of polling.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/operations/service.ts:385 calls this.view(row) each 250 ms tick, and view() runs summarize() (GROUP BY plus JSON.parse of every ok flags_json) while the operation is non-terminal, so the claim holds; impact is medium because it only runs per open stream during an active operation. The proposed row-counter fingerprint would miss status-only changes such as skipped counts that appear in summary.statuses, so the fingerprint needs care.
- **Also reported (cp-api-m-z):** Stop recomputing the operation summary on every SSE poll tick (`packages/core/src/operations/service.ts:385`)
- **Also reported (xc-timers):** Stop re-aggregating every operation's items 4 times a second per open stream (`packages/core/src/operations/service.ts:385`)

#### O003 — Stop the studio's 2-second invalidateAll poll from re-running every load on the page
`apps/control-plane/src/lib/studio/shell/PreparingAccess.svelte:40` · polling · per-tick · impact medium (finder said medium) · effort S · confirmed

- **Problem:** While principalState is 'preparing', a 2 s setInterval calls invalidateAll(), which re-runs every layout and page load. Each of those passes through the full hooks.server.ts pipeline (session, policy, second-factor queries). The 45 s stall timer at line 41 only sets a flag and never stops or slows the poll, so it can run indefinitely.
- **Fix:** Poll only the one endpoint that reports principal readiness, or invalidate only the relevant dependency. Back off the interval (for example to 2 s, then 10 s) and clear the timer once stalled.
- **Verifier:** PreparingAccess.svelte:40 runs setInterval(invalidateAll, 2000) while principalState is 'preparing', and the 45 s stall timer at line 41 only sets a flag. invalidateAll re-runs every load and the hooks pipeline. The poll stops only when the state changes or the component unmounts, so it runs indefinitely if the node stays offline. Impact is bounded to the preparing state.
- **Also reported (cp-components):** Stop the 2 s invalidateAll poll when the access stall timer fires (`apps/control-plane/src/lib/studio/shell/PreparingAccess.svelte:40`)
- **Also reported (cp-client-polling):** Stop re-running the whole studio page load every 2 s while access is preparing (`apps/control-plane/src/lib/studio/shell/PreparingAccess.svelte:40`)

#### O004 — Replace the 4 s invalidateAll loop on HA verification with a targeted refresh
`apps/control-plane/src/routes/(dashboard)/settings/high-availability/_PostApplyCheck.svelte:47` · polling · per-tick · impact medium (finder said high) · effort S · confirmed

- **Problem:** While a verification run is 'running' this timer calls invalidateAll() every 4 s, which re-runs the HA page load (high-availability/+page.server.ts:42-67: core.failover.status, a full core.databases.list, setupMachines, balancerTargets, steering driver probes). The same page already polls /api/v1/ha/status every 10 s (+page.svelte:73), so failover status is fetched twice.
- **Fix:** Drop the invalidateAll timer; refetch only the verification record (or let the existing ha-status query carry it) and add a backoff so the full page load is not repeated.
- **Verifier:** The 4 s invalidateAll at _PostApplyCheck.svelte:47 is real, and the HA load does call core.failover.status and core.databases.list (+page.server.ts:46-48). The ha-status TanStack poll at +page.svelte:73 (10 s) is real, so failover status is fetched twice. The 'steering driver probes' detail is unsupported: line 63 only resolves a driver. The verification window is short, so medium rather than high.
- **Also reported (cp-dash-settings):** High-availability verification polls the whole HA load every 4 s (`apps/control-plane/src/routes/(dashboard)/settings/high-availability/_PostApplyCheck.svelte:47`)
- **Also reported (core-ha-backup):** Poll the HA page with invalidateAll every 4 s during a verification (`apps/control-plane/src/routes/(dashboard)/settings/high-availability/_PostApplyCheck.svelte:47`)

#### O005 — Stop reloading the updates page load every 5 s during a rollback
`apps/control-plane/src/routes/(dashboard)/settings/updates/+page.svelte:107` · polling · per-tick · impact medium (finder said medium) · effort S · confirmed

- **Problem:** While a rollback is 'requested' or 'started' this 5 s timer calls invalidateAll(), which re-runs the updates load (settings/updates/+page.server.ts:25-60), including core.upgrades.preflight (packages/core/src/upgrades.ts:93-120: control-DB size, disk stats, data-dir checks, migration list) and listSnapshotBundles filesystem reads. The rollback can take a long time while it waits for the control node's agent.
- **Fix:** Use inbox.refreshOn on the self-update activity (already used elsewhere on this codebase) or poll only the rollback status endpoint at 15-30 s; do not re-run preflight and snapshot listing on each tick.
- **Verifier:** The 5 s invalidateAll at updates/+page.svelte:107 is real and re-runs preflight (+page.server.ts:39) and listSnapshotBundles (:43) on every tick. Each load also makes three latestVersion calls (:32-36), which are probably cached but not checked. The claimed line and function ranges match.
- **Also reported (cp-dash-settings):** Updates page re-runs its whole load every 5 s during a rollback (`apps/control-plane/src/routes/(dashboard)/settings/updates/+page.svelte:107`)
- **Also reported (cp-build-bundle):** Replace invalidateAll() polling in three more pages with targeted refetches (`apps/control-plane/src/routes/(dashboard)/settings/updates/+page.svelte:107`)

#### O006 — Container panel polls the gateway inspect every 3 s with zero staleness
`apps/control-plane/src/routes/(dashboard)/projects/[slug]/_components/ContainerPanel.svelte:67` · polling · per-tick · impact medium (finder said medium) · effort S · confirmed

- **Problem:** The container-inspect query refetches every 3 s with staleTime: 0, and each call crosses the gateway to the node (container/[...op]/+server.ts -> handleContainerConsole). Rates are derived from two consecutive samples, so the cadence sets the cost, not the freshness.
- **Fix:** Raise refetchInterval to 10 s (or 5 s), keep a non-zero staleTime, and let the query pause while the panel's tab is not active.
- **Verifier:** The 3 s refetchInterval and staleTime 0 are at ContainerPanel.svelte:67-68 and each call crosses the gateway. The 'pause when hidden' half of the fix is already the default: TanStack query-core only refetches on an interval when refetchIntervalInBackground is set or focus is held (queryObserver.js:294), and this query does not set it.
- **Also reported (cp-build-bundle):** Poll the container inspect endpoint only while the container is transitioning (`apps/control-plane/src/routes/(dashboard)/projects/[slug]/_components/ContainerPanel.svelte:67`)
- **Also reported (cp-dash-main):** Lower the 3s container-inspect poll or pause it while the state is unchanged (`apps/control-plane/src/routes/(dashboard)/projects/[slug]/_components/ContainerPanel.svelte:67`)

#### O007 — Long-poll the agent event lease instead of POSTing every 2 s
`apps/agent/src/event-publisher.ts:39` · polling · per-tick · impact medium (finder said medium) · effort S · confirmed

- **Problem:** When a node has brokers, run() calls lease() and then sleeps IDLE_POLL_MS = 2 s (line 96) whenever the lease is empty. Every idle node therefore sends a POST /api/agent/events/lease about 0.5 times a second. The control plane answers at once (apps/control-plane/src/routes/api/agent/[...path]/+server.ts:151-155, core events.ts:474) and never waits, although tasks/lease in the same router already long-polls with waitForPending (same file, lines 168-170).
- **Fix:** Accept a ?wait= parameter on events/lease and wait on a per-node pending waiter, the same way tasks/lease does, so the agent sends one request that holds until a delivery arrives or the wait times out.
- **Verifier:** EventPublisher.run (event-publisher.ts:39, 96) sleeps IDLE_POLL_MS=2 s when the lease is empty, and control-plane events/lease (+server.ts:151-155) returns at once via core.events.lease (events.ts:474) with no wait, unlike tasks/lease at lines 165-170. The request is one cheap indexed query and IDLE-COST measures it at 0.5/s, so medium is the upper bound. Corrected by hand: only runs on nodes that host a local broker (cachedBrokers.size > 0).
- **Also reported (xc-sqlite):** Stop the idle event-publisher from polling events/lease every 2 seconds (`apps/agent/src/event-publisher.ts:39`)
- **Also reported (agent-a-m):** Stop polling the event lease every 2 s without a wait; long-poll it like the other lease loops (`apps/agent/src/event-publisher.ts:167`)

#### O008 — Read only identity pools in identity/secrets instead of full desired state
`apps/control-plane/src/routes/api/agent/[...path]/+server.ts:339` · cpu · per-tick · impact medium (finder said medium) · effort S · confirmed

- **Problem:** identity/secrets calls core.nodes.desiredState(token), which composes the whole desired-state document (routes, ingress, releases, database and k8s backup tasks, endpoints) just to read state.identity. Its two SQL queries (lines ~344-368) also read the clients and oauth providers of every identity pool on the platform and filter to the node's pools in JS. The agent calls this about once a minute per node (packages/identity-bridge refreshSecrets, apps/agent/src/identity-bridge.ts:246).
- **Fix:** Add a narrow accessor such as core.identity.poolsFor(node) that builds only the identity projection, and push the wanted pool ids into both SQL queries (WHERE p.id IN (...)) instead of filtering after SELECT.
- **Verifier:** identity/secrets at +server.ts:336-339 calls core.nodes.desiredState(token) before its SQL, and both client and provider queries (lines 23-53) read every identity pool and filter to wanted pools in JS. The fix is sound but must reuse the identity node selection in nodes.ts:1734-1744 (identity is non-null only on the one identity node) and can build on identityDesiredForNode in identity-desired.ts, which already projects pools.
- **Also reported (core-desired):** Replace the full-fleet identity desired-state build with a direct check (`apps/control-plane/src/routes/api/agent/[...path]/+server.ts:339`)

#### O009 — Skip the inbox fallback poll while the tab is hidden
`apps/control-plane/src/lib/inbox/store.svelte.ts:227` · polling · per-tick · impact medium (finder said medium) · effort S · confirmed

- **Problem:** When the SSE stream fails three times, #poll() falls back to refresh() every 20 s, or every 3 s while work runs. #schedulePoll's timer (lines 227-237) checks only this.state and never document.hidden. Background tabs therefore keep fetching the full /api/v1/inbox snapshot (notifications, activities, notices) indefinitely. #onVisible already refreshes when the tab returns to the foreground.
- **Fix:** In the timer callback, skip refresh() when document.visibilityState !== 'visible' and reschedule the timer, or stop the poll on hidden and let #onVisible restart it.
- **Verifier:** store.svelte.ts #schedulePoll (about lines 227-237) never checks document.hidden, so the fallback keeps fetching /api/v1/inbox in background tabs after three SSE failures; #onVisible (line 154) already refreshes on return.
- **Also reported (cp-client-polling):** Stop the inbox fallback poll from running while the tab is hidden (`apps/control-plane/src/lib/inbox/store.svelte.ts:227`)

#### O010 — Batch the pool unit probes and cache failed-pool logs in pool status
`apps/helper/src/pools.ts:831` · spawn · per-tick · impact medium (finder said high) · effort S · confirmed

- **Problem:** The agent's poolLoop calls poolStatus every 10 s (storage-loops.ts:48-57). status() loops over pools sequentially and spawns `systemctl is-active` per pool (statusOf, ~line 850; isActive at 946-948). An inactive pool also spawns `systemctl is-failed` and, when failed, `journalctl -n 5` (lastLog at 954-959) on every 10 s tick, so a broken pool costs three spawns per tick forever.
- **Fix:** Read ActiveState for all pool units in one `systemctl show -p ActiveState,Id u1 u2 …` spawn, the same way unitStatuses() does for workloads. Run the per-pool daemon `status` calls with Promise.all. Cache lastLog per unit and refresh it only when the unit's ActiveState or NRestarts changes.
- **Verifier:** apps/helper/src/pools.ts:831-840 walks pool ids sequentially and statusOf (850-870) runs isActive every call, plus isFailed and a journalctl lastLog (954-959) for each failed pool, with no caching. The agent's poolLoop (storage-loops.ts:48-57) triggers this every 10 s, but only when pools are configured, and the IDLE-COST doc does not cover pools. Cost scales with the pool count; the batched ActiveState read and cached lastLog are valid fixes.
- **Also reported (helper):** Poll pool status in parallel and batch the is-active checks (`apps/helper/src/pools.ts:833`)

#### O011 — Stop loading every node row with all JSON columns on each failover tick
`packages/core/src/failover-service.ts:364` · db-query · per-heartbeat · impact medium (finder said high) · effort S · confirmed

- **Problem:** #nodeFacts runs on the lease holder every renew tick (default 5 s, contracts/cluster-config.ts:62). It does SELECT * FROM nodes (including wg_status_json, volume_inventory_json, hardware_json, stats_json, storage_status_json) and calls this.ctx.nodes.view(row) per node (line 365). view() without a certificate argument does one extra node_certificates query per node and builds the full NodeView (parses hardware, stats, storage, wireguard, taints, maintenance), but only view.roles is used.
- **Fix:** Select only the columns the NodeFact needs (id, name, zone, status, mode, lastHeartbeatAt, createdAt, rolesJson, canBuild, roles inputs) and call rolesFor(row) from nodes.ts:1887 instead of nodes.view(row).
- **Verifier:** failover-service.ts:364-366 does SELECT * over nodes and calls this.ctx.nodes.view(row) with no certificate argument, so view() runs one node_certificates query per node (nodes.ts:192-200) and parses all the JSON, though only view.roles is used. Runs on the lease holder each 5 s tick (and from status()). Fix is valid since rolesFor(row) needs only rolesJson, mode and canBuild; on prod with 2 nodes the absolute cost is small.
- **Also reported (core-desired):** Batch the node certificate lookup in failover node facts (`packages/core/src/failover-service.ts:365`)

#### O012 — Skip the object-store lease read for steady-state primaries in reconcilePromotions
`packages/core/src/database-member-service.ts:592` · storage-disk · per-tick · impact medium (finder said high) · effort S · confirmed

- **Problem:** Every maintenance tick (60 s) reconcilePromotions reads the arbiter lease object (#readLease, an object-store GET) for every database that has a fresh primary report, before checking whether anything changed. In steady state the report matches the row (same generation, same node), so the result is apply-then-continue at line 639 and the GET was wasted. This is one remote request per database per minute, always.
- **Fix:** Short-circuit before line 592: if report.generation === database.primaryGeneration and report.node_id === database.nodeId, continue (no alert or state change is possible in that case). Only call #readLease when the generation or primary differs.
- **Verifier:** reconcilePromotions (database-member-service.ts:547-592) calls #readLease before any check, but at equal generation and same node reconcilePromotionReport returns apply with no alerts and evidence is only used when generation differs, so the GET is wasted; the short-circuit goes after the line 591 `generation < primaryGeneration` check. It runs every 60 s from maintenance.ts:167 via tick() (not 5 s), ungated by flags, so one GET per DB with a fresh primary report per minute, which is medium rather than high.

#### O013 — Quota egress sums full hourly series instead of one sum(bytes)
`packages/core/src/usage.ts:388` · db-query · per-tick · impact medium (finder said high) · effort S · confirmed

- **Problem:** queryEgress (usage.ts:388-405) calls telemetry.query({interval:'1h'}) over 30 days, which returns one row per hour x host x project (up to ~720 x hosts x projects rows) just so sumBytes can add them in JS. maintenance.ts:835-846 quotaAlerts calls usage.orgUsage for every org with a quota each 60 s tick, and the 60 s egress cache (usage.ts:39, 379-384) expires at roughly the same cadence, so nearly every tick re-runs this heavy read per org.
- **Fix:** Add a telemetry method (near telemetry.ts:897) that runs the same traffic_1h UNION traffic_1m source (#sourceFor) with a single SELECT sum(bytes) and no GROUP BY, and use it in queryEgress. Also give the alert sweep a longer egress TTL (for example 5-10 min) since a 30-day sum changes slowly.
- **Verifier:** queryEgress (usage.ts:388-405) pulls every hour x host x project row over 30 days just to sum bytes in JS, and maintenance quotaAlerts (maintenance.ts:843) hits it per org each 60 s tick, so the 60 s cache (usage.ts:39, 379-384) mostly misses. The proposed sum(bytes) method cuts result volume and JS work, but ClickHouse still scans the same traffic_1h/traffic_1m union, so high is overstated.

#### O014 — Stop re-sending and re-writing cached hardware and disk inventory on every heartbeat
`apps/agent/src/hardware.ts:19` · network · per-heartbeat · impact medium (finder said medium) · effort S · confirmed

- **Problem:** HardwareCollector.collect() returns the cached block on every call (line 20 only refreshes it hourly, otherwise it returns this.cached), and agent/heartbeat.ts:209 sends it in every 10 s body. volumeInventoryForHeartbeat (agent/heartbeat.ts:327-329) does the same for the 60 s volume inventory, sent at heartbeat.ts:252. The control plane then zod-parses and JSON.stringifies hardware (nodes.ts:797 via hardwarePatch, nodes.ts:1965-1971), which also bumps hardware_at every beat, and disks.applyInventory (disks.ts:749-759) rewrites disk_inventory_json and walks every disk row on every beat.
- **Fix:** Send hardware and volumes only when their collectedAt or inventory changed since the last acknowledged beat, plus on the first beat or after a failed one. On the control plane, skip the hardware and inventory write when the incoming collectedAt equals the stored one.
- **Verifier:** Agent resends the cached hardware block every beat (apps/agent/src/agent/heartbeat.ts:77 and :209; hardware.ts:20 returns the cache). It also resends the cached volume inventory every beat (heartbeat.ts:131 and :252, cache at :327-329). The control plane rewrites hardware_at on every beat via hardwarePatch (packages/core/src/nodes.ts:797, which always sets hardwareAt: now). applyInventory runs every beat (nodes.ts:893) and updates the nodes row plus an unconditional UPDATE of every ready disk row (packages/core/src/disks.ts ~775-790). Skipping unchanged sends is safe, because hardwarePatch returns {} when the field is absent. Omitting volumes means applyInventory does not run, so missing-mount detection must still get a beat after any change or failure.

#### O015 — Upsert workload usage for every running workload on every heartbeat
`packages/core/src/scaling-service.ts:102` · db-query · per-heartbeat · impact medium (finder said medium) · effort S · confirmed

- **Problem:** applyUsage runs one SELECT and then one insert…on-conflict-update into workload_usage per running workload on every heartbeat (about 10 s per node, called from nodes.ts:823). The CPU rate is already computed over elapsed time and smoothing uses USAGE_FRESH_MS = 90 s, so per-beat writes add idle WAL that Litestream then syncs (the model in docs/IDLE-COST.md section 2).
- **Fix:** Persist usage at most once per 60 s per copy, skipping the upsert when sampledAt is recent, or batch all samples into one multi-row upsert. The rate and smoothing math still works from the older sample.
- **Verifier:** applyUsage (packages/core/src/scaling-service.ts:102) does one batched SELECT with inArray per beat, then one insert...onConflictDoUpdate per sampled wld_ copy, called from nodes.ts:823 on every beat. The per-beat writes are the WAL source described in IDLE-COST section 2 and are not in H1-H7. Throttling is workable because the rate uses the stored cpuNanos and sampledAt as its baseline. Two caveats: peaks between writes are lost, and the 90 s USAGE_FRESH_MS reset means a 60 s throttle needs margin for late heartbeats.

#### O016 — Build steering node snapshots from narrow column lists, not full rows with nodes.view
`packages/core/src/ingress-service.ts:309` · db-query · per-tick · impact medium (finder said medium) · effort S · confirmed

- **Problem:** snapshot() runs select().from(nodes).all() with every column, including the wide JSON blobs (stats, hardware, wg status, edge status, storage), then calls this.ctx.nodes.view(row) for each row. view() runs a nodeCertificates query per node and parses all the JSON, only to read roles and capabilities. The same pattern is in dns-failover/core.ts:83-96 (ingressNodes, which also does a full nodes scan on each call). The VIP driver reaches snapshot() through context.nodes() three times per tick (desired at vip/driver.ts:196, observe at 303, preflight), and dns-failover calls ingressNodes about three times per tick.
- **Fix:** Select only id, name, zone, region, status, roles, capabilities, addresses, wgEndpoint and heartbeat columns, filter by inArray(ids) in SQL, and use rolesFor/capabilities directly instead of nodes.view(row). Also pass the already-fetched ingress id set through rather than calling ingressSet.nodes() again.
- **Verifier:** snapshot() at ingress-service.ts:309 does a full select().from(nodes).all() and calls nodes.view(row) per row, and view() runs a nodeCertificates query when no certificate is passed (nodes.ts:194-200). The dns-failover ingressNodes at steering/dns-failover/core.ts:81-96 has the same full scan; the '~3 calls per tick' count was not verified.

#### O017 — Prune expired pool sessions, codes, tokens and invites
`packages/core/src/maintenance.ts:699` · storage-disk · per-heartbeat · impact medium (finder said medium) · effort S · confirmed

- **Problem:** cleanupRows (maintenance.ts:695-705) only calls pruneLockouts. Nothing deletes expired rows from user_pool_sessions, user_pool_codes, user_pool_email_tokens or user_pool_invites, even though user_pool_sessions_expiry_idx exists for exactly this. These tables grow without bound on a small box, which adds WAL and Litestream replication volume and slows the user-scoped scans in deleteUser and endImpersonation.
- **Fix:** In cleanupRows, add batched DELETEs such as DELETE FROM user_pool_sessions WHERE expires_at < ? (and the same for codes, email_tokens and invites, using their expiry columns), with a retention margin. The existing expiry index covers the sessions case.
- **Verifier:** cleanupRows (maintenance.ts:697-706) only calls pruneLockouts, and nothing else prunes user_pool_sessions, codes, email_tokens or invites. The sessions expiry index exists (migration 0097 line 48), but codes, email_tokens and invites have no expires_at-leading index, so the batched deletes need new indexes or chunked scans. The claim that deleteUser is slowed is overstated, since user_pool_sessions_user_idx (pool_id, user_id, expires_at) already covers it.

#### O018 — Replace the full-table NOT IN scan of pod logs that runs every minute
`packages/core/src/kubernetes.ts:2435` · db-query · per-tick · impact medium (finder said medium) · effort S · confirmed

- **Problem:** pruneLogs runs from maintenance every 60 s. Its last statement, DELETE FROM k8s_pod_logs WHERE cluster_id NOT IN (SELECT id FROM k8s_clusters), has no range predicate, so it scans every pod-log row each minute. The cleanup is needed only because applyPurged (1464-1470) does not delete k8s_pod_logs rows when it removes a purged cluster. Pod logs are the largest table in this module.
- **Fix:** Add a k8sPodLogs delete for the cluster inside the applyPurged transaction (next to the k8sLogEvents delete), then drop the per-minute NOT IN scan. The per-cluster retention DELETEs at 2432-2434 can stay.
- **Verifier:** pruneLogs (kubernetes.ts:2435) runs a DELETE ... WHERE cluster_id NOT IN (SELECT id FROM k8s_clusters) every minute from maintenance.ts:204, with no range predicate, so it scans all k8s_pod_logs rows. applyPurged (1464-1470) deletes k8sLogEvents but not k8sPodLogs, so orphans are real. Cost scales with pod-log row count, which is runtime data.

#### O019 — Back off idle Builder pipeline claim polling
`apps/builder/src/pipeline/loop.ts:97` · polling · per-tick · impact medium (finder said high) · effort S · confirmed

- **Problem:** When a claim returns null, the builder sleeps only pipelinePollMs (default 3 s, apps/builder/src/config.ts:315), so every builder node with the role on sends a claim request about 20 times a minute even with nothing queued. Each claim runs recoverExpiredLeases (two queries), a transaction, and a queued-jobs scan in packages/core/src/pipeline-engine.ts:1290-1296 and 1331-1345. This is the 3 s pipelines row of docs/IDLE-COST.md section 4, which the H1-H7 plan does not cover.
- **Fix:** After an empty claim, sleep config.idlePollMs (30 s) instead of pipelinePollMs, and reset to the fast interval only after a claim succeeds or a wake signal arrives. Longer term, have the control plane wake held claims in-process when a trigger or job is queued.
- **Verifier:** apps/builder/src/pipeline/loop.ts:97-99 sleeps pipelinePollMs (3 s, config.ts:315) after a null claim, and pipeline-engine.ts claim() runs recoverExpiredLeases first (about line 1288). The cost is real but only on builder nodes with the role on; docs/IDLE-COST.md section 4 measured pipelines/claim at only 2 requests per 30 s across two nodes, which suggests the role was off during that measurement, so 'high' overstates it.

#### O020 — Stop loading full views of every org resource on each alert rule evaluation
`packages/core/src/alerts.ts:1428` · db-query · per-tick · impact medium (finder said high) · effort S · confirmed

- **Problem:** #evaluate calls this.#names(row.org_id) unconditionally. #names runs projects.list, databases.list, storage.list and brokers.list, which build full views (databases.list runs loadViewBatch with several batch queries, disk summaries and replica lookups). The result is only needed when a series disappears, a state changes or a notification is sent, but it is rebuilt for every rule on every interval in steady state.
- **Fix:** Make names lazy (compute on first use inside the gone-check, #labelNames or #notify), or replace #names with lightweight SELECT id, name queries scoped to the org. Cache it per evaluateDue pass so several rules in one tick share it.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/alerts.ts:1428 calls this.#names(row.org_id) unconditionally in #evaluate, which builds full lists via projects/databases/storage/brokers.list on every due rule; it is only needed for the gone-check or notify/label paths, and per-rule intervals bound the rate, so medium rather than high.

#### O021 — Batch the per-key policy lookup in desiredForNode (N+1 query)
`packages/core/src/ai/gateway.ts:1110` · db-query · per-heartbeat · impact medium (finder said high) · effort S · confirmed

- **Problem:** desiredForNode calls this.products.effectivePolicyForKey once per key inside the rawKeys loop. Each call (products.ts:190-196) re-runs SELECT on ai_policies for the whole org, ordered by updatedAt, and then filters in JS. With K keys that is K identical-shape queries per ingress desired-state build.
- **Fix:** Load ai_policies once per build (one query over the orgs that have keys, or all rows), group by orgId, and pass the pre-grouped rows into a pure effectivePolicy(chain) helper so the per-key step does no DB work.
- **Verifier:** gateway.ts:1110 calls products.effectivePolicyForKey per key with a limit row, and products.ts:190-196 re-runs the full org ai_policies SELECT each time. The waste is real but scales with keys times desired-state pulls (nodes.ts:1701, long-poll driven, not literally per heartbeat), and the policy table is small, so high is overstated.

#### O022 — Aggregate month usage in SQL instead of materialising every hourly row
`packages/core/src/ai/gateway.ts:1079` · db-query · per-heartbeat · impact medium (finder said high) · effort S · confirmed

- **Problem:** desiredForNode selects every aiUsageHourly row (all columns, all orgs) since the start of the month and sums them in JS. The row count grows with keys x routes x tasks x hours, and it runs on every ingress desired-state pull. keyBudgetUsage (gateway.ts:770-777) already does the same job with SQL GROUP BY.
- **Fix:** Replace the select with SELECT key_id, SUM(input_tokens+output_tokens) AS month_tokens, SUM(CASE WHEN hour >= ? THEN ... END) AS day_tokens, SUM(CASE WHEN hour >= ? THEN requests END) AS day_reqs FROM ai_usage_hourly WHERE hour >= ? AND key_id != '' GROUP BY key_id, matching the notifyAiBudgets query in ai/limits.ts:91-98.
- **Verifier:** gateway.ts:1079-1085 loads every aiUsageHourly row since month start across all orgs and sums in JS on each ingress desired-state build. The proposed SQL GROUP BY with key_id != '' matches the existing keyBudgetUsage and limits.ts queries and is semantically equivalent; the PK (hour, org_id, ...) already serves the range scan, so the saving is row materialisation, not index work. Impact depends on row count, which is modest on prod.

#### O023 — Skip the control_state and nodes writes on the primary when nothing changed
`packages/core/src/control-plane-service.ts:629` · db-query · per-heartbeat · impact medium (finder said medium) · effort S · confirmed

- **Problem:** With HA on, #record runs every 10 s on the primary (ControlStandby timer, line 173-175). It always runs UPDATE nodes SET ha_epoch, updated_at (line 638) and an upsert into control_state (line 640 onward). Both rewrite the same values, with only updatedAt changing. Each idle write becomes WAL that Litestream then syncs, which is the multiplier the idle-cost doc describes.
- **Fix:** Keep the last recorded {role, epoch, holder, leaseExpiresAt, canPromote, lag} and skip both writes unless it changed. If the lease expiry must be refreshed, write at most once a minute.
- **Verifier:** #runTick calls #record every 10 s, and on the primary #record unconditionally runs the nodes UPDATE (control-plane-service.ts:638) and the control_state upsert with no change guard. Commit 2cac0379 did not touch control-plane-service.ts, so this is not already fixed.

#### O024 — Stop rewriting unchanged disk rows and the inventory JSON on every heartbeat
`packages/core/src/disks.ts:749` · db-query · per-heartbeat · impact medium (finder said medium) · effort S · confirmed

- **Problem:** applyInventory runs on every node heartbeat, about every 10 s per node (nodes.ts:893). It always rewrites nodes.disk_inventory_json (line 759), which is a full JSON.stringify of the inventory. For each disk row it issues an UPDATE that sets statsAt and updatedAt to now (line 784 onward), even when size, free bytes, fsType and sourceKey are unchanged. That is one WAL write per disk per heartbeat while idle.
- **Fix:** Compare the serialised inventory with the stored string and skip the nodes update when equal. Update a disk row only when status, sourceKey, sizeBytes, freeBytes, fsType or tier actually changed. Throttle the freeBytes-only refresh to about once a minute.
- **Verifier:** applyInventory (disks.ts:749) runs on every heartbeat that carries volumes: volumeInventoryForHeartbeat returns the cached inventory each beat (apps/agent/src/agent/heartbeat.ts:252, 322-335). It re-stringifies the JSON (disks.ts:759) and issues an unconditional per-disk UPDATE that sets statsAt and updatedAt. Per-disk rows are few per node, so the real cost is WAL volume rather than CPU.

#### O025 — Stop recomputing the 1-hour fleet trend on every 10s overview poll
`apps/control-plane/src/routes/(dashboard)/overview/resources/+server.ts:20` · polling · per-tick · impact medium (finder said medium) · effort S · confirmed

- **Problem:** Each open overview tab polls this endpoint every 10s (overview/+page.svelte:131-149). Every poll calls lastHourTrend (overview/trend.server.ts:19-23), which runs a fresh 60-bucket nodeResources.history query and re-lists nodes. The trend only changes once a minute, so about 5 of every 6 polls repeat identical work.
- **Fix:** Memoise lastHourTrend by its minute bucket (floor(now/60s)) with a short TTL, or drop the trend from the 10s poll and return it only on page load and once a minute.
- **Verifier:** overview/resources/+server.ts:20 calls lastHourTrend on every request, which runs a 60-bucket nodeResources.history query (trend.server.ts:19-23). The client poll is gated on document.hidden (overview/+page.svelte:131-149), so only visible tabs pay, every 10s. Memoising by floor(now/60s) would remove about 5 of every 6 history reads.

#### O026 — Replace the 4-second invalidateAll poll with a narrow reload or status endpoint
`apps/control-plane/src/routes/(dashboard)/errors/_lib/Setup.svelte:113` · polling · per-heartbeat · impact medium (finder said high) · effort S · confirmed

- **Problem:** While a target waits for its first event, invalidateAll() every 4 s for up to 15 minutes reruns every layout and page load on the errors page (service view, unlinked projects, nav hints) even though only the connected flag changes.
- **Fix:** Poll a small status endpoint that returns just the target's connected state, or invalidate a dedicated dependency key, and back the interval off to 10 to 15 s.
- **Verifier:** errors/_lib/Setup.svelte:113-117 is the 4 s setInterval that calls invalidateAll() while a target is unconnected, for up to 15 min and only while the tab is visible. invalidateAll reruns the dashboard layout and errors/+page.server.ts (service view, navHints). The waste is confined to the waiting window on the errors page, not every page load. A status endpoint or a dedicated dependency key would fix it.

#### O027 — Stop invalidateAll() every 5 s from re-running the whole project page load
`apps/control-plane/src/routes/(dashboard)/projects/[slug]/_components/ScalingPanel.svelte:100` · polling · per-tick · impact medium (finder said high) · effort S · confirmed

- **Problem:** While autoscaling is enabled and the Scaling tab is open, a 5 s interval calls invalidateAll(). That reruns every load in the page: the layout load and the project page load in +page.server.ts (line 124 onward). That load does about 15 synchronous core queries, metrics.trafficForProject (a telemetry report), capacity, and a runnerPool GitHub call for runner projects, so each tick costs far more than the panel needs.
- **Fix:** Scope the refresh to scaling data only: add a dedicated depends() key to the scaling part of the load and call invalidate() on that key, or fetch scaling status with a TanStack query at refetchInterval 15-30 s. Keep the visibility guard.
- **Verifier:** ScalingPanel.svelte:99-101 runs invalidateAll() every 5 s while visible and (unsettled or policy.enabled); the page load does trafficForProject (+page.server.ts:153) and runnerPool (:189), so the full reload is real, but it only happens with the Scaling tab open and autoscaling on.

#### O028 — Skip the unconditional heat.json rewrite and fsync every mover pass
`crates/yoal-pool/src/pool.rs:1168` · storage-disk · per-heartbeat · impact medium (finder said high) · effort S · confirmed

- **Problem:** run_mover() ends with save_heat() (pool.rs:802), and main.rs:291 calls it every tiering interval (default 60s) when tiering is disabled. Each call serializes the whole Heat map (up to 1,000,000 entries, each with up to 16 hit timestamps) to JSON, writes it, fsyncs the file and its parent dir, even when no file was opened since the last save. On an idle box this is a periodic full-size write plus two fsyncs for nothing.
- **Fix:** Keep a heat generation counter bumped in record_open/mark_moved, remember the last saved generation, and skip save_heat when unchanged. Optionally save less often (e.g. 5 min) and keep the shutdown save at main.rs:307.
- **Verifier:** run_mover ends with save_heat() at pool.rs:802, save_heat is at pool.rs:1168 and does serde_json plus write_sync (sync_all and parent fsync) every call; main.rs:291 calls save_heat every interval when tiering is disabled, and main.rs:307 is the shutdown save. Cost scales with heat map size (up to 1M entries), so it is medium on a box with few opens; not in docs/IDLE-COST.md, so not already fixed.

#### O029 — Remove the full-table SUM(bytes) scan from every SQLite cache write
`apps/ai-gateway/src/cache.ts:526` · db-query · per-request · impact medium (finder said medium) · effort S · confirmed

- **Problem:** SqliteResponseCacheStore.set runs SELECT SUM(bytes) FROM ai_response_cache on every cache-miss write, inside the transaction, before the response is returned. This scans the whole table each time. The table holds up to the byte cap, so it grows to many rows.
- **Fix:** Keep the running total in memory (initialised once at open from one SUM), update it on insert/delete/evict, and only run the eviction loop when the in-memory total exceeds maxBytes. Keep the SQL SUM only for start-up.
- **Verifier:** cache.ts:526 runs SELECT SUM(bytes) over the whole ai_response_cache table inside the write transaction on every set, and this store is wired in apps/ai-gateway/src/process.ts:78 when a cache path is configured. Table size is bounded by the 64 MiB default cap, so the scan grows with entry count; a maintained in-memory total with one startup SUM is a valid fix.
- **Also reported (xc-memory):** SQLite response cache does a full SUM scan on every write and writes on every hit (`apps/ai-gateway/src/cache.ts:527`)
- **Also reported (xc-sqlite):** Replace the full-table SUM(bytes) on every AI response-cache write (`apps/ai-gateway/src/cache.ts:527`)

#### O030 — Do not copy and scan the whole in-memory cache on every put at capacity
`apps/ai-gateway/src/cache.ts:381` · cpu · per-request · impact medium (finder said medium) · effort S · confirmed

- **Problem:** putInMemory calls purgeExpired whenever the cache is full. purgeExpired (lines 398-402) copies the entire Map with [...this.entries] and scans every entry. So each cache write at capacity is O(entries) with an array allocation, and this happens on every miss-store. invalidateAlias (line 351) has the same copy-and-scan pattern.
- **Fix:** Iterate the Map directly (JS allows deleting the current key while iterating), or keep an expiry-ordered structure so purge only touches expired entries. Evict only what is needed for the incoming entry, and do not run a full purge on every put.
- **Verifier:** cache.ts:381-383 calls purgeExpired whenever the in-memory cache is full, and purgeExpired (cache.ts:398-402) copies the whole Map with [...this.entries] and scans it. With the default maxEntries of 10,000 (cache.ts:19), every miss-store at steady state does an O(10k) copy and scan. invalidateAlias (cache.ts:351) has the same pattern but is an infrequent admin path.
- **Also reported (xc-memory):** Response cache purges the whole map on each put once full (`apps/ai-gateway/src/cache.ts:399`)

#### O031 — Rate limiter scans every bucket per request once over 10k keys
`apps/usage/src/http.ts:63` · cpu · per-request · impact medium (finder said high) · effort S · confirmed

- **Problem:** Above 10,000 buckets, take() runs a full Map scan on every call, and that removes only expired buckets. Keys come from x-forwarded-for, which is trusted by default, so a flood of distinct spoofed addresses keeps all buckets live and every request pays an O(n) scan.
- **Fix:** Evict in batches on a timer or when size crosses the cap, use an LRU or sliding bucket with a hard size bound, and stop scanning on every call.
- **Verifier:** apps/usage/src/http.ts:63-70 runs a full Map scan on every take() once size exceeds 10,000 and deletes only expired buckets; clientAddress trusts x-forwarded-for by default (config.ts:74), so the scan cost needs a flood of distinct spoofed addresses (about 10k per 60 s window), which is an attack condition rather than normal idle load.
- **Also reported (small-apps):** Same O(n) sweep in the usage RateLimiter (`apps/usage/src/http.ts:62`)

#### O032 — Check body size after full read on public usage ingest
`apps/usage/src/http.ts:111` · memory · per-request · impact medium (finder said high) · effort S · confirmed

- **Problem:** readBody only enforces the limit from content-length, then calls request.arrayBuffer() to buffer the whole body and checks byteLength afterwards. A chunked request with no content-length is fully buffered before the 413, on an unauthenticated endpoint.
- **Fix:** Read request.body through a reader that aborts once the running total passes the limit (the pattern readBodyCapped in apps/ai-gateway/src/translate.ts:215 already uses), instead of arrayBuffer() followed by a length check.
- **Verifier:** apps/usage/src/http.ts:107-113 checks only the declared content-length, then calls request.arrayBuffer() and checks byteLength afterwards, so a chunked unauthenticated POST is fully buffered (up to the server's body cap) before the 413; the endpoint runs after a rate limiter keyed on spoofable x-forwarded-for, which is trusted by default (config.ts:74).

#### O033 — Facet summaries run three ClickHouse collects one after another
`packages/core/src/log-store/clickhouse-store.ts:235` · db-query · per-request · impact medium (finder said medium) · effort S · confirmed

- **Problem:** fields() awaits three collect() calls in sequence (lines 235, 243, 250). Each collect runs two queries through Promise.all, so a facet request waits for six ClickHouse round trips in three serial stages. The sidebar re-runs this on every query or time change (fieldsQuery keyed on q and bounds).
- **Fix:** Start all three collects together with Promise.all, collecting each group's summaries into its own array and concatenating them in the original builtin, attribute, resource order so the output stays the same. Alternatively, merge the facet queries per kind into one UNION ALL.
- **Verifier:** clickhouse-store.ts fields() awaits three collect() calls in sequence (lines 235, 243, 250), and each collect runs its two #run calls via Promise.all (line ~215). Both summaries and sparkline arrays are shared through a single `summaries` array, so a parallel version needs per-group arrays concatenated in builtin, attribute, resource order to keep output stable, as the claim says.

#### O034 — Stop nodeAppPortClaims scanning every workload and replica row on each call
`packages/core/src/host-ports.ts:90` · db-query · per-request · impact medium (finder said high) · effort S · confirmed

- **Problem:** nodeAppPortClaims loads every live workload joined to projects (lines 90-95) and every workload_replicas row with no WHERE (line 97), then filters in JS for the one node. It runs once per candidate node through hostBlocker -> nodePortConflict, so a single candidate pass over N nodes repeats the full-table scan N times, and balanceSnapshot repeats it per workload.
- **Fix:** Push the node filter into SQL: workloads where node_id = ? OR moving_from_node_id = ? OR id IN (replicas where node_id = ?), and replicas where node_id = ?. Only the rows that can claim a port on this node are then read.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/host-ports.ts:90-97 loads every live workload and every workload_replicas row with no node filter, and nodePortConflict calls it once per candidate node; the SQL pushdown is behaviour-preserving (workloads_node_idx exists), but the heavy callers are the flag-gated pre-pull path, balanceSnapshot and admin deploy/scale, so medium not high.

#### O035 — Skip the member-sync and version SQL on every permission check when the compiled-grant cache can answer
`packages/core/src/iam/service.ts:197` · db-query · per-request · impact medium (finder said high) · effort S · confirmed

- **Problem:** compiledFor() runs ensureMemberBinding() (a SELECT 1 on iam_bindings) and version() (a SELECT on iam_state) on every can()/require() before it reaches the #cache lookup at line 209. For a guest or a member whose base role is not in `roles`, ensureMemberBindingFor (lines 1134-1165) returns false without caching, so it also runs a SELECT on `member` every call. A dashboard page can make dozens of checks, so this is 2-4 uncached SQLite round-trips per check.
- **Fix:** Cache the member-sync result per (orgId, userId) against iamVersion, including the negative result for guests and unbound roles, and clear it in touch(). Alternatively, run ensureMemberBinding only on a cache miss, and cache version() per org with the same invalidation that touch() already performs.
- **Verifier:** Code matches: compiledFor() calls ensureMemberBinding (service.ts:197) and version() (line 198) on every call before the #cache lookup at line 209. The SQL is in-process SQLite via bun:sqlite, so these are cheap indexed statements (iam_bindings_principal_idx exists), not network round-trips; the 'round-trip' framing overstates the cost. Guests and unbound roles do re-run the member SELECT (line 1139-1165) every call, as claimed.

#### O036 — Cache issuer JWKS instead of fetching it on every STS token exchange
`packages/core/src/iam/sts.ts:388` · network · per-request · impact medium (finder said medium) · effort S · confirmed

- **Problem:** fetchJwks() is called from verifySubject() for every external subject token (for example each CI OIDC exchange). It makes one or two outbound HTTPS requests per exchange (jwks.json, then discovery, then jwks_uri on fallback) through tryJson() at line 415. Nothing caches the result, and the file has no cache or TTL.
- **Fix:** Keep a per-issuer cache with a TTL of around 5-10 minutes. Refetch only when the token's kid is missing from the cached set, and keep the existing JWKS_TIMEOUT_MS behaviour.
- **Verifier:** sts.ts:320 calls fetchJwks from verifySubject for each external subject token; fetchJwks (388-405) makes the jwks.json request and then the discovery and jwks_uri fallbacks through tryJson (415). The file contains no cache or TTL at all.

#### O037 — Cache the imported CryptoKey and verify the signature once per workload or STS token
`packages/core/src/iam/token-consumers.ts:104` · cpu · per-request · impact medium (finder said medium) · effort S · confirmed

- **Problem:** verifyYoalToken() loops over kind x audience and calls signingKeys.verify() on each attempt. Each call re-parses the JWT, runs byKid, and calls crypto.subtle.importKey on the same public JWK (keys.ts:541-547) plus a full ECDSA verify. A token whose audience is the second one in the list pays the whole signature cost twice. Each bearer call that carries a workload or STS token pays this.
- **Fix:** Verify the signature once per kid and then check the audience and claims against the already-verified payload. Cache the CryptoKey per kid in memory, since public JWKs for a kid are immutable.
- **Verifier:** token-consumers.ts:104-120 loops kind x audience. For an STS token whose audience is platformOrigin (second entry), the first sts attempt does importKey plus full ECDSA verify before assertClaims rejects the audience, then the second attempt repeats it. The workload attempt fails at byKid before importKey, so the double cost only hits STS tokens with the second audience, as the claim's wording suggests.

#### O038 — Drop single-column indexes that are leftmost prefixes of wider ones
`packages/db/migrations/0001_init.sql:193` · db-index · per-request · impact medium (finder said medium) · effort S · confirmed

- **Problem:** Several non-unique indexes duplicate the leftmost prefix of a later index on the same table, so every INSERT or UPDATE of a changed indexed column maintains both. Examples: audit_org_idx (org_id) is covered by audit_org_created_idx (org_id, created_at DESC, id DESC) from 0171; deployments_project_idx (0001_init.sql:131, schema.ts:1379) is covered by deployments_project_created_idx; builds_project_idx (0003_v2_backend.sql:98, schema.ts:2242) is covered by builds_project_created_idx. audit_log gets an insert on every mutation, and deployments and builds are written on every deploy.
- **Fix:** Add a migration that DROP INDEX IF EXISTS audit_org_idx, deployments_project_idx and builds_project_idx, and remove the matching index() entries in schema.ts (2514, 1379, 2242), keeping schema-parity green. Re-check EXPLAIN QUERY PLAN for the project and org list queries after the change.
- **Verifier:** audit_org_idx (0001_init.sql:193, schema.ts:2514), deployments_project_idx (0001_init.sql:131, schema.ts:1379) and builds_project_idx (0003_v2_backend.sql:98, schema.ts:2242) are each leftmost prefixes of the composite indexes added in 0171 (audit_org_created_idx, deployments_project_created_idx, builds_project_created_idx), and no migration drops them.

#### O039 — Stop re-copying the NATS read buffer on every frame
`packages/function-bindings/src/nats.js:391` · cpu · per-request · impact medium (finder said medium) · effort S · confirmed

- **Problem:** drain() does this.buffer.slice(start + total + 2) after every MSG frame (line 392), and again for every control line (line 402). Each slice copies the whole remaining buffer, so a network chunk holding N frames costs O(N x chunk size) of copying. A 64 KB chunk with ~500 small JetStream messages copies roughly 16 MB to deliver 32 KB of payload. read() at line 363 also concat()s every chunk onto the buffer.
- **Fix:** Track a read offset inside drain() and use subarray() views for frame bodies and the remainder; compact the buffer once per drain() call. Accumulate chunks in an array and concat only when a frame's total length is known.
- **Verifier:** nats.js:391-392 and 402 really do Uint8Array.slice (a copy) per frame and per control line, so a burst chunk costs O(frames x remaining bytes); steady-state chunks hold one frame, so the cost is only real for backlog bursts, and subarray plus one compaction per drain() is a safe fix.

#### O040 — Filter shadowed directory entries before lstat in list_dir
`crates/yoal-pool/src/sys.rs:220` · io · per-request · impact medium (finder said medium) · effort S · confirmed

- **Problem:** sys::read_dir lstats every entry of each branch's directory before the union in Pool::list_dir (pool.rs:541-551) checks seen.contains_key. An entry that a faster branch already provides still gets opened and stat'd on every branch. opendir (fs.rs:1175-1179) does this for every ls, so the cost is branches x entries x 3 syscalls, with some of it thrown away.
- **Fix:** Iterate names first (readdir gives the name and d_type) and skip names already in `seen` before any stat. Stat only winning entries with fstatat (see the lstat finding). Read_dir can take a filter closure or return names only, with stat done by list_dir.
- **Verifier:** sys.rs:197-220 read_dir calls lstat on every entry before returning; list_dir (pool.rs:535-555) only checks seen.contains_key and the TMP_PREFIX skip after the stat, so shadowed and tmp entries are stat'd on every branch. Winning entries still need metadata, so only the shadowed-entry stats are avoidable.

#### O041 — Filter the per-pull workload scan in SQL instead of loading the whole table
`packages/core/src/desired-state/routes.ts:117` · db-query · per-page-load · impact medium (finder said medium) · effort S · confirmed

- **Problem:** Every desired-state pull runs select().from(workloads).all() with all columns, including specJson, and filters in JS to the rows for this node. context.ts:73-76 scans the same table again with three columns. Both are fleet-wide on every node pull.
- **Fix:** Add a WHERE clause (nodeId = ? OR movingFromNodeId = ? OR projectId IN holdsCopy projects) and select only the columns needed. Or derive the route map from the workloadPlacements rows already loaded in context.ts.
- **Verifier:** routes.ts ~lines 111-117 load the whole workloads table with .all() and filter in JS (row.nodeId === node.id || movingFromNodeId || holdsCopy(projectId)), and context.ts:73-76 scans it again with three columns. Both run on every node pull. The fix needs care because holdsCopy is a JS predicate, so the SQL WHERE must take its project list as input.
- **Also reported (core-desired):** Scope the active-deployments query to the projects this node serves (`packages/core/src/desired-state/routes.ts:133`)

#### O042 — Keep flow_runs list queries on the org index
`packages/core/src/flows/service.ts:423` · db-index · per-page-load · impact medium (finder said medium) · effort S · confirmed

- **Problem:** list() filters with (org_id = ? OR (org_id IS NULL AND ? = 1) OR ? = 1). The bind-parameter branches are not indexable, so the OR forces a full scan of flow_runs and a sort on created_at, and the org index flow_runs_org_idx (org_id, created_at) from migration 0079 is never used.
- **Fix:** Build the WHERE clause in TypeScript: for non-admins use only org_id = ?, for admin all-orgs use no org clause, and for admin own-org use org_id = ? OR org_id IS NULL. Then the ORDER BY created_at DESC LIMIT can use flow_runs_org_idx.
- **Verifier:** flows/service.ts:423-431 uses (org_id = ? OR (org_id IS NULL AND ? = 1) OR ? = 1), which prevents use of flow_runs_org_idx (migration 0079:40), so every flow list page scans and sorts flow_runs; the rewrite in TypeScript as described is valid.
- **Also reported (db-schema):** Index flow_runs by finished_at for the retention prune (`packages/core/src/flows/service.ts:403`)

#### O043 — Replace unbounded window scan of all org pipeline runs in listRepositories
`packages/core/src/pipelines.ts:170` · db-index · per-page-load · impact medium (finder said high) · effort S · confirmed

- **Problem:** listRepositories runs a ROW_NUMBER() window over every pipeline_runs row of the org (WHERE org_id = ?, no LIMIT). No index covers org_id on pipeline_runs (0071_pipelines.sql has only repo, status, and concurrency indexes), so this is a table scan plus a sort on every /pipelines page load and every GET of the repositories REST route.
- **Fix:** Fetch the latest run per repository with a per-repo lookup that uses pipeline_runs_repo_created_idx, for example SELECT ... WHERE repository_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1 for each repo, or GROUP BY repository_id with MAX(created_at) joined back. Alternatively add an index on pipeline_runs(org_id, repository_id, created_at).
- **Verifier:** pipelines.ts:170-180 runs ROW_NUMBER() over every pipeline_runs row for the org with no LIMIT. The only index on that table is (repository_id, created_at) per 0071_pipelines.sql:77, and no org_id index exists, so WHERE org_id = ? is a full scan plus a window sort. It runs on /pipelines page loads (pipelines/+page.server.ts:27) and GET /repositories (route line 43), and in config-export.ts:100. Cost scales with run history, which is unknown, so medium.
- **Also reported (core-pipelines):** Replace the org-wide window query behind listRepositories (`packages/core/src/pipelines.ts:172`)

#### O044 — Stop the settings layout re-running the uncached backup check on every invalidateAll
`apps/control-plane/src/routes/(dashboard)/settings/_lib/hints.server.ts:14` · spawn · per-page-load · impact medium (finder said high) · effort S · confirmed

- **Problem:** The settings layout calls navHints(..., { fresh: true }) (+layout.server.ts:10), which bypasses the 15 s reuse in platformBackups (lines 15-16). Each run calls backupHealth(), which spawns `systemctl show` for three units (platform-config.ts:531-536, 3 s exec). Layout loads re-run on every invalidateAll, including the 4 s and 5 s polls listed in the next two findings, so the systemd spawn repeats every few seconds while those pages are open.
- **Fix:** Use the cached hints in the layout and pass fresh only from the actions that change backup config (e.g. return a flag or invalidate a narrow key after the save). Alternatively, have the layout use a dependency key so polling pages do not re-run it.
- **Verifier:** hints.server.ts:14-17 and +layout.server.ts:10 confirm fresh:true bypasses the 15 s reuse, so every invalidateAll re-runs backupHealth's systemctl show; the cost is bounded to the windows where polling pages are open, not every node or request.
- **Also reported (xc-spawn):** Skip the backup check's systemctl show on every settings navigation (`apps/control-plane/src/routes/(dashboard)/settings/_lib/hints.server.ts:17`)

#### O045 — Sort each duration list once per group, not twice per quantile
`packages/core/src/traffic-from-logs.ts:69` · cpu · per-page-load · impact medium (finder said medium) · effort S · confirmed

- **Problem:** weightedPercentile() copies and sorts its values on every call, and totals() (line 93) calls it twice, for p50 and p95. totals() runs for the overall group, each series bucket, and each host and project in breakdown() (line 106). Each row is pushed into the overall group and into a group for its bucket, host and project, so up to 200k entries are sorted about eight times per traffic request.
- **Fix:** Sort each group's durations once and compute both quantiles from that single sorted array, or keep a fixed-bucket duration histogram per group so percentiles need no sort.
- **Verifier:** weightedPercentile (traffic-from-logs.ts:69-79) copies and sorts on every call, and totals() calls it twice for the overall group, each bucket, and each host and project in breakdown(). That is about 8 sorts across up to 200k rows per traffic request.

#### O046 — Cache the GitHub runner pool listing
`packages/core/src/github-runners.ts:120` · cost · per-page-load · impact medium (finder said medium) · effort S · confirmed

- **Problem:** pool() mints an installation token (accessToken, around line 245) and makes an uncached GitHub GET of /actions/runners on every read. runnerPool in workloads/spec.ts:130-137 calls it directly. Each project page load that shows runners therefore costs a GitHub API round trip and rate-limit budget.
- **Fix:** Cache the remote runner list per project for about 15-30 s, the same pattern as installationRepositories and REPOSITORY_CACHE_MS, and invalidate it on deregister or replica replacement.
- **Verifier:** github-runners.ts:120-150 pool() issues an uncached GET /actions/runners on every call, and workloads/spec.ts:130-137 calls it directly; the installation token itself is already cached in github-app.ts installationToken (tokens map), so only the GitHub GET and its rate-limit cost are unmitigated, and the proposed 15-30 s cache is reasonable.

#### O047 — Map ids to names with narrow queries, not full project, database, storage and broker lists
`packages/core/src/alerts.ts:515` · db-query · per-page-load · impact medium (finder said medium) · effort S · confirmed

- **Problem:** #names(orgId) calls the full list() methods of projects, databases, storage and brokers under a system principal. Each list builds IAM-scoped, mapped views, and the result is only an id-to-name map. It runs on every alerts overview (line 707), rule detail (line 678), and the rule preview and evaluation paths (lines 1323 and 1428).
- **Fix:** Replace it with SELECT id, name FROM <table> WHERE org_id = ? AND deleted_at IS NULL for each of the four tables, or memoise the map per org and invalidate it on rename.
- **Verifier:** #names (alerts.ts:515) calls the full list() of projects, databases, storage and brokers. It is used by overview (707), rule detail (678), preview (1323) and, beyond what the claim says, by #evaluate (1428), which runs per due rule from evaluateDue on a 20 s tick (hooks.server.ts:201). The four tables all have org_id, so narrow id/name SELECTs are feasible, but #names swallows errors into empty maps and that behaviour must be kept.

#### O048 — Backup check spawns systemctl with no shared reuse across callers
`apps/control-plane/src/lib/server/platform-config.ts:531` · spawn · per-page-load · impact medium (finder said medium) · effort S · confirmed

- **Problem:** backupHealth() always calls unitStates() (an exec of `systemctl show` with a 3 s timeout, lines 354-365) and then replication(). The only reuse is the 15 s hint cache in hints.server.ts, which fresh: true bypasses. Each call therefore costs one systemd spawn plus, when Litestream is enabled, a cached replication refresh.
- **Fix:** Cache the unitStates result for 5-10 s inside platform-config.ts, next to replicationCache, so fresh callers and hint callers share one systemctl spawn. Keep fresh only for the post-save check.
- **Verifier:** platform-config.ts:531-536 always calls unitStates() with no cache, and the backups/+page.server.ts:27 caller also reaches backupHealth() directly, so a short unitStates cache next to replicationCache would help that page too.

#### O049 — Avoid building the full storage overview on every Nodes page load
`apps/control-plane/src/routes/(dashboard)/nodes/+page.server.ts:34` · db-query · per-page-load · impact medium (finder said medium) · effort S · confirmed

- **Problem:** Per-node disk lists are taken from core.disks.overview(), which runs expireProfiles (a write), loads all disk rows, storage defaults, onboarding state and a view batch (packages/core/src/disks.ts:103-126), but only node.disks is used. The same load also calls capacity (line 25).
- **Fix:** Add a DiskService method that returns disks grouped by node from allRows() with no tier, default or onboarding work, and call that here.
- **Verifier:** nodes/+page.server.ts:34 calls core.disks.overview(principal).nodes, and disks.ts overview (around lines 103-126) starts with expireProfiles(), a write, then loads allRows, onboarding, defaults and a view batch, of which only node.disks is used. The waste is real on every nodes-page load. Before the fix is written, check that the per-node DiskView fields do not depend on that view batch.

#### O050 — Count unread notifications in SQL instead of loading up to 3017 rows
`packages/core/src/inbox/notifications.ts:353` · db-query · per-heartbeat · impact medium (finder said high) · effort M · confirmed

- **Problem:** unreadCount() calls #candidates(…, 999), which pages SELECT n.* (full rows, payloads included) in batches of 3017 and filters visibility in JS just to take .length. It runs for every open inbox SSE stream on each notification or receipts event (control-plane api/v1/inbox/stream/+server.ts:79 and :87) and after every receipt mutation (notifications.ts:342, 434, 453).
- **Fix:** Replace it with SELECT COUNT(*) using the same audience predicate and the unread filter, with visibility expressed in SQL (audience_type/id match plus audience_permission IN the granted permission set). Alternatively cache the count per user and invalidate it from the bus.
- **Verifier:** unreadCount() at packages/core/src/inbox/notifications.ts:353-355 does pull full rows through #candidates (3017-row pages, notifications.ts:278-300), and it runs per notification or receipts SSE event per open stream (control-plane stream +server.ts:79 and :87), not per heartbeat; the 60 s timer only calls notices. Retention (maintenance sweep) bounds row counts. A SQL COUNT needs the platform audience (iam.allows/canView, notifications.ts:257-260) and the own-actor exclusion kept in SQL or in an equivalent check.
- **Also reported (cp-api-a-l):** Count unread notifications with SQL instead of loading up to 3,017 rows (`packages/core/src/inbox/notifications.ts:355`)

#### O051 — Stop cron sweep from full-scanning cron_runs every minute
`packages/core/src/cron-service.ts:673` · db-index · per-tick · impact medium (finder said medium) · effort M · confirmed

- **Problem:** maintenance.ts:225 calls cron.sweep() every 60 s. That runs `SELECT schedule_id FROM cron_runs WHERE status NOT IN (ACTIVE) GROUP BY schedule_id HAVING COUNT(*) > ?`, a full scan and group over all run history. A NOT IN on status cannot use the (status, run_at) index, and the orphan pass `DELETE FROM cron_runs WHERE NOT EXISTS (...)` (just above) is another full table scan each sweep. The existing H5 guard only skips them when the table is empty.
- **Fix:** Keep a per-schedule run count or a cheap over-cap flag updated on insert and finish, so the sweep only visits schedules over runsKept. Delete orphans when a schedule is deleted (ON DELETE CASCADE or an explicit DELETE in the schedule delete path) instead of scanning every minute.
- **Verifier:** cron-service.ts sweep() runs the NOT EXISTS orphan DELETE and the GROUP BY schedule_id HAVING COUNT(*) query over all cron_runs every 60 s (maintenance.ts:225), and the only guard is the empty-table check at its top, so these full scans happen on every tick, though the table is trimmed to runsKept per schedule.
- **Also reported (core-alerts-errors-cron):** Stop the once-a-minute cron sweep from full-scanning cron_runs (`packages/core/src/cron-service.ts:668`)

#### O052 — Slow or narrow the fleet page refresh, which reruns the full HA doctor
`apps/control-plane/src/routes/(dashboard)/fleet/+page.svelte:83` · polling · per-heartbeat · impact medium (finder said medium) · effort M · confirmed

- **Problem:** The fleet page re-invalidates every 20 s when idle (3 s while any unit is moving), and each run calls core.fleetDoctor.report, which calls haDoctor.doctor (packages/core/src/ha-doctor.ts:217-230) with several SQLite scans per node plus PRAGMA table_info (ha-doctor.ts:367-394), certificate expiries and drain reports. The fleet/+page.server.ts:15 call repeats this even when nothing changed.
- **Fix:** Poll only while a unit is actually moving, let idle refreshes run at 60 s or be manual, and cache the doctor report for a few seconds keyed by a cluster-change marker.
- **Verifier:** fleet/+page.svelte (around line 83) re-invalidates 'yoal:fleet' every 20 s idle and 3 s while a unit is moving, only when the tab is visible. fleet/+page.server.ts:15 calls fleetDoctor.report, which calls haDoctor.doctor; that path reaches #checks (ha-doctor.ts:453) and #dependentChecks (ha-doctor.ts:325) and then haDependents (ha-doctor.ts:360), with SQLite scans and PRAGMA table_info(workloads) at line 371. There is no cache in fleet-doctor.ts, so the claim holds.
- **Also reported (core-nodes):** Fleet page reruns the full HA doctor every 20 s and re-reads nodes three times per run (`apps/control-plane/src/routes/(dashboard)/fleet/+page.svelte:90`)

#### O053 — Send incremental activity log output instead of re-fetching up to 2000 lines every 2 s
`apps/control-plane/src/routes/(dashboard)/activity/[id]/+page.svelte:40` · network · per-tick · impact medium (finder said medium) · effort M · confirmed

- **Problem:** While an activity is non-terminal, loadLog re-fetches the whole log every 2 s (lines 40-52). The server (packages/core/src/inbox/activities.ts:483-490) re-reads the source log and returns up to logLinesMax=2000 lines with no cursor, so most of each response is unchanged text.
- **Fix:** Add an after-offset or cursor parameter to the log endpoint and fetch only new lines, or lengthen the interval to 5-10 s and return 304 when the line count is unchanged.
- **Verifier:** activity/[id]/+page.svelte:40-52 re-fetches the log every 2 s while the activity is non-terminal. The server (activities.ts:483-490, plus the log route) returns up to inboxLimits.logLinesMax=2000 lines (packages/contracts/src/inbox.ts:48) with no cursor, so the full text is resent each tick. The waste only happens while an activity is running with its detail page open.
- **Also reported (cp-client-polling):** Log viewer re-fetches the full log on every activity update, not just every 2 s (`apps/control-plane/src/routes/(dashboard)/activity/[id]/+page.svelte:41`)

#### O054 — Batch consumer-discovery polls and reuse mTLS connections instead of a new TLS handshake per member every 1.5 s
`apps/agent/src/dataplane.ts:291` · network · per-tick · impact medium (finder said medium) · effort M · confirmed

- **Problem:** startDiscoveryLoop runs tickDiscovery every 1.5 s whenever a node has consumerDiscovery entries (a DB with 2+ members behind a consumer endpoint). Each tick calls pollConsumerDiscovery (member-rpc.ts:517-560), which opens a fresh mTLS socket for every member of every consumer DB (mtlsMemberRequest, member-rpc.ts:277-287, sends Connection: close at :333), so each tick costs members x DBs TLS handshakes even when nothing changed.
- **Fix:** Keep one persistent mTLS connection per peer (or reuse via an agent pool) and lengthen the interval to 3-5 s, or skip peers whose last answer is fresher than the interval. Failover re-point latency stays within a few seconds, and the handshake rate drops by roughly 3x.
- **Verifier:** dataplane.ts:291 runs tickDiscovery every 1.5 s, and pollConsumerDiscovery (member-rpc.ts:517-560) opens a new mTLS socket per member with Connection: close (member-rpc.ts:333) on every tick, with no skip for unchanged answers. The D305 busy guard only stops overlapping ticks; it does not reduce handshake volume. Only nodes with consumer DBs of 2+ members are affected.
- **Also reported (xc-timers):** Stop opening a new mTLS handshake per member every 1.5 s in consumer discovery (`apps/agent/src/dataplane.ts:282`)

#### O055 — Stop re-serialising every conversation to localStorage every 400 ms while streaming
`apps/control-plane/src/lib/assistant/assistant.svelte.ts:217` · cpu · per-tick · impact medium (finder said high) · effort M · confirmed

- **Problem:** persist() is called from handle() on every SSE event and flush() then does $state.snapshot plus JSON.stringify of up to 40 conversations x 200 messages (the whole history) and a synchronous localStorage.setItem, roughly every 400 ms for the entire length of a streamed reply. Near the 5 MB quota this also re-runs the stringify on up to 6 retries.
- **Fix:** While a run is streaming, persist only the active conversation (or cache each conversation's serialised JSON keyed by updatedAt and reuse it). Write the full set once on run.finished, pagehide and send, instead of every 400 ms.
- **Verifier:** handle() ends with this.persist() on every SSE event (assistant.svelte.ts:553), and the 400 ms throttle timer calls flush(), which runs $state.snapshot plus JSON.stringify over up to 40 conversations x 200 messages and a localStorage.setItem. Re-serialising the whole history roughly every 400 ms for the length of a stream is real, and the quota-retry loop re-runs the stringify. Fix is sound: persist only the active conversation while streaming, or cache per-conversation JSON keyed by updatedAt.

#### O056 — Stop re-listing Cloudflare records on every steering tick
`packages/core/src/steering/dns-failover/driver.ts:375` · network · per-tick · impact medium (finder said high) · effort M · confirmed

- **Problem:** On the lease holder every controller tick (renewSeconds, default 5 s) apply() runs #reconcile, which calls provider.listRecords(name) for each managed name (3 names: apex, wildcard, platform host) even when nothing changed. Then ingress-service.ts:279-280 calls driver.observe() right after apply, and observe() (driver.ts:169-176) lists the same names again. That is about 6 Cloudflare GET /dns_records per 5 s, roughly 4,300 per hour, while the fleet is idle.
- **Fix:** Reuse the observation: have the apply branch return the listing it already fetched (or skip observe() for apply-capable drivers). Also cache each name's listing for about 60 s and invalidate it on any write, or re-list only when state.records changes or a failure is pending.
- **Verifier:** Duplicate listings are real but the mechanism is wrong: ingress-service.ts:277-280 never calls apply(). It only calls observe() for apply-capable drivers, and apply() runs in the separate failover tick (failover-service.ts:288, :660). Each cycle therefore does about 3 apply listRecords plus 3 observe listRecords, and the fix must be a cross-tick cache or a shared listing, not 'return the listing from apply'. Impact is gated on steering.driver being dns-failover, so medium, not high.

#### O057 — Stop rebuilding the overlay graph and re-parsing every node's wg status per consumer
`packages/core/src/overlay-mesh-service.ts:157` · cpu · per-heartbeat · impact medium (finder said medium) · effort M · confirmed

- **Problem:** overlayGraph() (nodes.ts:1648-1660) runs overlayNodes(), a full nodes row scan that parses capabilities for each row, and in mesh mode also reports(), which scans all nodes and JSON.parses every wg_status_json blob (overlay-mesh-service.ts:157-176). It is called once per agent desired-state build (nodes.ts:1866), once per heartbeat that carries link samples (link-service.ts:188), and once per pair inside the link-test loop (link-service.ts:335-338), which is N squared full scans on each test start.
- **Fix:** Hoist the overlayGraph() call out of the loop at link-service.ts:335. Memoise reports() and overlayGraph() for the current heartbeat or state version, so each heartbeat and desired-state build parses the status blobs once.
- **Verifier:** The loop at link-service.ts:336 does call overlayGraph() once per queued pair inside the for-loop, but that only runs on user-started link tests, so it is low. The 'per heartbeat' claim is wrong: link-service.ts:188 is in view(), the link-map read. The per-node wireguard build in nodes.ts:1866 does rebuild overlayGraph per agent desired-state, and overlayNodes is a full scan in hub mode too; reports() JSON-parsing only applies in mesh mode.

#### O058 — Batch per-instance lookups in storage desiredForNode
`packages/core/src/storage-instances.ts:1338` · db-query · per-heartbeat · impact medium (finder said high) · effort M · confirmed

- **Problem:** desiredForNode loops over every instance on the node and, per instance, runs a bucket SELECT (line 1345), watchedBuckets (line 1348, a full event_rules scan), liveAttachmentsOf and liveKeysOf (lines 1351-1352), and peerUsersFor (line 1357, which runs a full storage_replication scan and sourceBuckets per link). That is O(instances x (rules + links)) queries rebuilt on every desired-state pull.
- **Fix:** Fetch buckets for all instance ids with one inArray query, compute watched buckets once as a Map keyed by storageId, and compute activeLinks once per call, grouping peer users by peer id. Pass those maps into the loop.
- **Verifier:** storage-instances.ts:1338-1357 does run per-instance bucket SELECT, watchedBuckets, liveAttachmentsOf and peerUsersFor inside the loop, once per desired-state build (desired-state/releases.ts:63). Not in IDLE-COST H1-H7. Cost scales with storage instances on the node, which is small on prod, so it is not a per-node hot path.

#### O059 — Stop re-running activeLinks per instance and per link
`packages/core/src/storage-replication-service.ts:303` · db-query · per-heartbeat · impact medium (finder said high) · effort M · confirmed

- **Problem:** activeLinks scans all storage_replication rows and, per row, calls instance() twice (lines 314-315, each a separate SELECT) and isEdge (line 395, another SELECT on nodes, possibly twice per link). peerUsersFor (line 179) and peerSecretsFor call it again for every instance on the node, so the cost is roughly instances x links x 4 queries.
- **Fix:** Load storage_replication joined to storage_instances (both ends) and the node modes in one query, and build the result once per desired-state build. Have peerUsersFor and peerSecretsFor read that precomputed list, or group it by peer id.
- **Verifier:** storage-replication-service.ts:303-327 activeLinks scans all storage_replication rows, calls instance() twice per row (each a PK SELECT) and isEdge up to twice more (line ~395 plus workloads.edgeNode). peerUsersFor (179) and peerSecretsFor (191) each re-run it per instance, called from storage-instances.ts:1357 and 1502. Precomputing once per build is a valid fix. Scales with links times instances, which is small on prod.

#### O060 — Stop rewriting every alert instance and rule row on each evaluation
`packages/core/src/alerts.ts:1519` · db-query · per-tick · impact medium (finder said medium) · effort M · confirmed

- **Problem:** Every evaluation of a rule runs DELETE FROM alert_instances WHERE rule_id = ?, re-INSERTs every kept instance, and then UPDATEs alert_rules, inside one transaction. This happens even when no state changed and nothing was notified, so each rule writes to the WAL on every interval. Idle WAL is what Litestream then syncs and compacts (the H2 mechanism in IDLE-COST.md).
- **Fix:** Diff next against existing and upsert only instances whose state, value, notified fields or activity changed. Keep lastEvaluatedAt on alert_rules only, or skip the per-instance write when nothing but the timestamp moved.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/alerts.ts:1520 runs DELETE FROM alert_instances and re-INSERTs every kept instance on every evaluation, and the alert_rules UPDATE at about line 1546 also always runs, so the rule row is written each interval regardless; advanceInstance (line 159) also bumps lastEvaluatedAt on every instance, so a naive diff would still need the timestamp excluded.

#### O061 — Avoid re-parsing the whole assistant reply Markdown on every streamed token
`apps/control-plane/src/lib/assistant/Markdown.svelte:20` · frontend-render · per-tick · impact medium (finder said high) · effort M · confirmed

- **Problem:** const blocks = $derived(parseMarkdown(source)) re-parses the full message string on every text.delta, so a reply of N chunks costs O(N x length) parse work and rebuilds every block's DOM even when only the last paragraph changed.
- **Fix:** While streaming, throttle the parse to requestAnimationFrame or about 100 ms, or parse only the trailing open block and memoise closed blocks by their source text. Do a full parse once streaming ends.
- **Verifier:** Markdown.svelte:20 is $derived(parseMarkdown(source)), and ChatMessage passes message.content, which grows on every text.delta, so each token re-parses the whole reply. The claim overstates the DOM cost: the blocks loop is keyed by index (Markdown.svelte:64), so Svelte patches existing nodes rather than rebuilding them. The cost is the O(length) parse per token plus prop diffing. Throttling the parse while streaming is a valid fix.

#### O062 — Back off the 700ms SQLite poll in the runtime log stream when idle
`apps/control-plane/src/routes/(dashboard)/projects/[slug]/logs/stream/+server.ts:113` · polling · per-tick · impact medium (finder said medium) · effort M · confirmed

- **Problem:** Each open log tab runs a loop that queries log_events every FLUSH_MS=700ms (line 6, query at 114-118, sleep at 149) for as long as the tab stays open. Most ticks return no rows, and build streams also run buildStatus() on every tick. That is about 1.4 SQLite queries per second per tab, all for no data.
- **Fix:** Back off when a poll returns nothing (for example 700ms, growing to 2-3s, and resetting on the next event), or wake the loop on a notify signal from the log writer instead of polling.
- **Verifier:** stream/+server.ts:113-150 runs core.logs.query every 700ms (FLUSH_MS, line 6) with no backoff, and calls buildStatus each tick for build streams. Nothing in packages/core/src/logs*.ts signals new rows, and the H5 waiters in IDLE-COST.md do not cover log_events, so this is not already fixed.

#### O063 — Skip full source and target listings in replication passes when nothing changed
`apps/agent/src/storage-replicator.ts:665` · io · per-tick · impact medium (finder said medium) · effort M · confirmed

- **Problem:** Every pass (once per link intervalSeconds) re-walks both the source and target bucket listings in full via listAll (max-keys pages, storage-replicator.ts:122-135) and compares them key by key, even when no object changed since the last completed pass. The cost scales with object count times the number of links.
- **Fix:** Record a cheap per-bucket fingerprint after each completed pass (object count and bytes from dataUsage, or the newest last-modified seen) and skip syncBucket when both sides match it. Keep the full walk for the periodic re-assert.
- **Verifier:** pass() (storage-replicator.ts:566-600) calls syncBucket for every bucket on every interval-driven pass, and syncBucket (line 665-666) opens listAll on both sides in full, with no unchanged-since-last-pass check. The listAll helper is at line 804; the 122-135 citation is S3ReplicaStore.listObjects. Caveat for the fix: a count-and-bytes fingerprint would miss same-size overwrites, so a fingerprint needs newest lastModified or an equivalent signal.

#### O064 — Only walk the fast tier for demotion candidates when demotion can happen
`crates/yoal-pool/src/pool.rs:711` · io · per-tick · impact medium (finder said medium) · effort M · confirmed

- **Problem:** plan() recursively walks every file on every fast-tier branch (walk_all, one lstat per entry) on every mover pass (every 60s), before heat::plan decides anything. fast_files is only read by the demotion step, which runs only when fast-tier fill is above fast_high_watermark (heat.rs:184-185). On a box below the watermark the full-tree walk is wasted metadata I/O and CPU.
- **Fix:** Compute fast_fill from branch_states() (a statvfs per branch, cheap) first, and only run the fast-tier walk when fill > fast_high_watermark. Promotion uses only the tracked/bulk_hot path.
- **Verifier:** plan() at pool.rs:709-718 walks every fast-tier branch with walk_files (which wraps walk_all, one read_dir lstat per entry, recursing into dirs) before heat::plan; fast_files is consumed only in the demotion block of heat.rs (step 1, gated on fill > fast_high_watermark at heat.rs:~184). Fill can be computed from branch_states() first; the fast walk is wasted below the watermark.

#### O065 — Build the overlay graph from a narrow node select, not SELECT * on every desired-state pull and heartbeat
`packages/core/src/nodes.ts:1666` · db-query · per-heartbeat · impact medium (finder said high) · effort M · confirmed

- **Problem:** overlayNodes() does db.select().from(nodes).all() (all columns, including the large JSON blobs) and parses capabilitiesJson three times per node. overlayGraph() calls it unconditionally, and it runs for every desiredState() pull of every non-external node (nodes.ts:1866, which fires once per node per state change, so N x N full scans), for every heartbeat that carries link samples (link-service.ts:99 via nodes.ts:901, about every 10 s per node), and in mesh mode also reads and JSON-parses every node's wg_status_json via reports() (nodes.ts:1652).
- **Fix:** Narrow the select to the 13 fields the OverlayNode mapping uses and parse capabilities once per row. Memoise overlayGraph() per stateVersion() (invalidated by the same bump that changes nodes) so one desired-state generation builds it once, not once per node.
- **Verifier:** nodes.ts:1665-1686 overlayNodes() does select().from(nodes).all() and calls capabilities(row.capabilitiesJson) three times per row; overlayGraph() is called per non-external node inside desiredState() (nodes.ts:1866), from link-service.ts:99 on each heartbeat with link samples, and mesh mode reads all wg_status_json via overlay-mesh-service.ts:157. Narrowing the select is safe. Memoising per stateVersion() needs care: mesh observed endpoints change on heartbeats without a stateVersion bump, so a per-version cache would serve stale observedEndpoint values.

#### O066 — Cap or throttle the per-minute full object listing used as storage usage fallback
`apps/agent/src/storage-stats.ts:221` · io · per-heartbeat · impact medium (finder said medium) · effort S · plausible

- **Problem:** sampleOne runs every STORAGE_STATS_INTERVAL_MS (60 s, line 19) for each running instance. When the RustFS scanner snapshot is not complete, readUsage pages through every bucket with listObjects, sequentially, up to LIST_PAGE_CAP=10 pages of 1000 keys (storage-admin.ts:358), so it can issue around 10k-object listings per bucket every minute just to count bytes.
- **Fix:** Prefer the scanner snapshot and skip the listing fallback except on every Nth sample (the snapshotEvery cadence already exists), or reuse the last listing's per-bucket totals until the next scan. Lowering LIST_PAGE_CAP for the per-minute path is a simple first step.
- **Verifier:** The fallback listing is real: sample() runs once per target every 60 s (storage-stats.ts:96-119, not per heartbeat), and readUsage (storage-stats.ts:197-233) pages every bucket with up to LIST_PAGE_CAP=10 pages each when usage_snapshot_complete is not true. LIST_PAGE_CAP is defined at storage-stats.ts:24, not storage-admin.ts:358. snapshotEvery only gates the snapshot push, not the listing, so it does not already throttle the listing. The cost only applies while the scanner snapshot is incomplete, so its size depends on runtime data.

#### O067 — Scope enumeration on every log read, with per-row IAM checks
`packages/core/src/log-explorer.ts:199` · db-query · per-request · impact medium (finder said high) · effort M · confirmed

- **Problem:** resolveBoundary() (line 297) calls readableScopes() on every read: search, histogram, fields, context, openTail (lines 506, 601, 623). readableScopes() runs six unbounded org-wide SELECTs (projects, databases, storage_instances, brokers, k8s_clusters, pipeline_repositories), calls this.ctx.iam.can() once per row (lines 200 and 222), runs the AI-server query, and builds a names map. The live explorer hits this every 15s per tab plus every facet or search change, even when the request already names its scopes.
- **Fix:** When `requested` is non-empty, only check those scopes with iam.can instead of enumerating the whole org. Otherwise use iam.filterAllowed per resource table (it compiles grants once) and cache the readable list per principal and permission set for a few seconds, keyed on an IAM/resource version.
- **Verifier:** resolveBoundary() (log-explorer.ts:297) always calls readableScopes() before honouring `requested`, which runs the six org-wide SELECTs plus per-row iam.can (lines ~200, ~222) and readableAiScopes, on search, histogram, fields, context, openTail and anyRecordBoundary. Impact is medium rather than high because the per-read cost scales with the org's resource count, not with traffic. The suggested fix has a security caveat: when `requested` is non-empty, the scope ids must still be checked to belong to principal.orgId (readableScopes gets that from its org_id filter), and iam.can alone does not enforce that.

#### O068 — Assistant turn rebuilds the whole MCP tool catalog, including per-tool zod schemas and closures
`apps/control-plane/src/lib/server/mcp.ts:187` · cpu · per-request · impact medium (finder said medium) · effort M · confirmed

- **Problem:** assistantTools() calls visibleTools(), which calls yoalToolDefinitions(), which runs buildServer() to re-register all ~260 tools (every domain register function, zod schemas, audit wrappers). This runs once per chat turn (orchestrator.ts:97) and again for every confirmation (orchestrator.ts:324, runConfirmed), just to look up one tool name. The result depends only on principal grants, not the turn.
- **Fix:** Memoise the visible catalog per visibilityCacheKey(principal) (already computed for MCP) and reuse it across turns and confirmations. Make runConfirmed look the tool up from the cached catalog instead of rebuilding it.
- **Verifier:** assistantTools() calls visibleTools() (tools.ts:73), which calls yoalToolDefinitions() and therefore buildServer() with a capturing sink (mcp.ts:187-190). That registers all domain tools and their zod schemas on every call. It runs at each turn (orchestrator.ts:97) and in runConfirmed (orchestrator.ts:324). The visibilityCacheKey at mcp.ts:195 already captures the inputs that determine visibility, so memoising the visible catalog under that key is sound. The closures capture the principal, which the key covers.

#### O069 — Stop buffering whole object uploads in memory before the size check
`apps/control-plane/src/routes/api/v1/storage/[name]/objects/item/+server.ts:109` · memory · per-request · impact medium (finder said medium) · effort M · confirmed

- **Problem:** PUT reads the full request body with arrayBuffer() and only then compares byteLength to the limit. The default limit is 100 MB (storage-objects.ts:101), and an upload without a Content-Length header skips the early check at line 102-108. Each concurrent upload can hold up to the full limit in RAM, and core.storageObjects.upload then passes the same buffer to putObject.
- **Fix:** Reject requests that lack a Content-Length (or whose declared length is over the cap) before reading. Stream event.request.body through to the S3 client with a known length instead of materialising a Uint8Array, so memory stays bounded.
- **Verifier:** storage/[name]/objects/item/+server.ts:109 buffers the full body with arrayBuffer() before the byteLength check at line 110. The Content-Length pre-check at lines 102-108 only rejects declared sizes over the cap, and an honest declared size under the cap is still buffered in full, so peak RAM is up to the 100 MB limit per concurrent upload. The suggested fix of rejecting missing Content-Length would break chunked clients, and streaming to the S3 client changes the storageObjects.upload signature (storage-objects.ts:189, 526 use putObject with buffers), so it is not a drop-in change.

#### O070 — Batch analytics data points instead of one sink fetch each
`packages/function-bindings/src/analytics.js:77` · network · per-request · impact medium (finder said medium) · effort M · confirmed

- **Problem:** writeDataPoint() issues one env.sink.fetch() per call. A Worker that records several data points per request makes that many service-binding HTTP round trips, each with its own JSON.stringify and request object.
- **Fix:** Queue events in a per-isolate array and flush them in one POST on a microtask or short timer (or via ctx.waitUntil). The sink already accepts batches for tail, so the same shape would work.
- **Verifier:** analytics.js:77 does one env.sink.fetch('http://analytics/event') per writeDataPoint, and sink.ts /event accepts exactly one event per POST (only /tail takes batches), so batching needs a new or changed sink route, not just a client change.

#### O071 — lstat costs three syscalls where one fstatat would do
`crates/yoal-pool/src/sys.rs:65` · io · per-request · impact medium (finder said medium) · effort M · confirmed

- **Problem:** sys::lstat opens an O_PATH fd with openat, calls File::metadata (fstat/statx), then closes the fd: three syscalls per call. It sits under Pool::locate and locate_all, which run on nearly every lookup, getattr, create (plus ensure_parent per path component), and per directory entry in read_dir. Each branch probed costs this much.
- **Fix:** Use fstatat(dir, rel, AT_SYMLINK_NOFOLLOW) or statx(dir, rel, AT_SYMLINK_NOFOLLOW | AT_STATX_SYNC_AS_STAT) directly, one syscall, with no fd. Std's Metadata has no public constructor from a raw stat, so return a small own Stat type (or convert from libc::stat) and adapt the callers.
- **Verifier:** sys.rs:65-74 lstat does openat(O_PATH|O_NOFOLLOW), then File::metadata (fstat/statx), then close: three syscalls. Used by locate/locate_all and per entry in read_dir, so the saving is real; the fix needs a custom Stat type since std Metadata has no raw constructor and many callers (file_info, move_names, list_dir) take fs::Metadata.

#### O072 — Same read-then-check body pattern in agent sinks and gateway
`apps/ai-gateway/src/server.ts:685` · memory · per-request · impact medium (finder said high) · effort M · confirmed

- **Problem:** The gateway buffers the full body with arrayBuffer() and only then compares it to maxRequestBytes; the audio path (line 2156) does the same. The agent has the same shape in analytics-sink.ts:166 (request.text() then byteLength check), console-front.ts:326 (boundedBytes) and otlp-logs.ts:495. Only a content-length pre-check guards these, so chunked uploads reach full buffering.
- **Fix:** Add one shared capped body reader that stops reading at the limit and use it in all of these handlers, so the size check happens while reading rather than after.
- **Verifier:** Same read-then-check pattern is present: ai-gateway/src/server.ts:685-686 (arrayBuffer then byteLength) and :2156-2157 (audio), agent analytics-sink.ts readJsonBody (request.text then Buffer.byteLength), console-front.ts:326-329 boundedBytes, and otlp-logs.ts:495-500. Gateway callers are authenticated and each handler has a content-length pre-check, so impact is medium rather than high.

#### O073 — Direct proxy buffers the full request body before forwarding it
`apps/ai-gateway/src/server.ts:1300` · memory · per-request · impact medium (finder said medium) · effort M · confirmed

- **Problem:** For direct (dedicated-server) requests, the whole request body is read with arrayBuffer() before the upstream fetch, and the upstream response is then passed through as a stream. The size check happens only on the content-length header, so large or chunked uploads sit fully in memory before they are forwarded.
- **Fix:** Forward req.body as a stream (the upstream fetch accepts a ReadableStream body in Bun), with a byte cap enforced while streaming.
- **Verifier:** apps/ai-gateway/src/server.ts:1264-1266 has a content-length pre-check, then line ~1300 does new Uint8Array(await req.arrayBuffer()) before the upstream fetch on the direct (dedicated-server) path, and the path does not inspect the body, so forwarding req.body as a stream with a running byte cap is a safe change.

#### O074 — Check whether log_records_org_seq_idx is used before paying for it on every log line
`packages/db/src/schema.ts:4060` · db-index · per-request · impact medium (finder said medium) · effort S · plausible

- **Problem:** Every log line inserted into log_records (log-record-ingest.ts:410) updates four secondary indexes plus the rowid table. log_records_org_seq_idx (org_id, seq) looks unused: the SQLite log-store reads by rowid (`u.seq > ?` in sqlite-store.ts:539, logs.ts:126), and the org queries use log_records_org_ts_idx (org_id, ts DESC, seq DESC). I found no query in packages/core that filters by org_id and seq together.
- **Fix:** Run EXPLAIN QUERY PLAN for the log-explorer and traffic queries on a representative DB. If org_seq is not chosen, drop log_records_org_seq_idx with a migration and remove it from schema.ts (line 4060). This is the highest-volume write path in the schema.
- **Verifier:** log_records_org_seq_idx (schema.ts:4060, 0142_logs_explorer.sql:30) is maintained on every log_records insert at log-record-ingest.ts:410, and the reads I found either use the (scope_kind, scope_id, seq) or (org_id, ts, seq) indexes or walk seq without org_id (logs.ts:126), so it looks unused, but the planner could still choose it for org-scoped seq cursors and an EXPLAIN QUERY PLAN run is needed before dropping it; also the cited sqlite-store.ts:539 path did not match, the equivalent read is logs.ts:126.

#### O075 — Scope the access-traffic query by org so the org/ts index can serve it
`packages/core/src/traffic-from-logs.ts:149` · db-index · per-page-load · impact medium (finder said medium) · effort M · confirmed

- **Problem:** The query filters on source, scope_kind, ts and project_id IN json_each, then ORDER BY ts DESC LIMIT 200000, and it has no org_id predicate. The only index it can use is log_records_ts_idx (schema.ts:4061), which spans every org's log lines in the window. There is no project_id index. The query then JSON-extracts five fields from up to 200k rows and returns them to JS. Callers in metrics.ts:114, 147 and 171 already know the org.
- **Fix:** Add org_id = ? to the WHERE clause, passing orgId through the query options, so log_records_org_ts_idx (schema.ts:4062) serves both the range and the ordering. Verify the plan with EXPLAIN QUERY PLAN. Consider doing the bucket and status aggregation in SQL with GROUP BY instead of shipping 200k rows to JS.
- **Verifier:** The query at traffic-from-logs.ts:149-165 has no org_id predicate and filters on source, scope_kind, ts and project_id. log_records_org_ts_idx (schema.ts:4062, migration 0171) exists and the callers in metrics.ts:114, 147 and 171 already pass orgId. Adding org_id to AccessTrafficQuery is a real change to the options.
- **Also reported (xc-sqlite):** Cache the access-log traffic aggregate instead of rescanning up to 200k rows per request (`packages/core/src/traffic-from-logs.ts:149`)

#### O076 — Compute per-target error stats in one grouped query instead of one per target
`packages/core/src/app-errors.ts:1999` · db-query · per-page-load · impact medium (finder said medium) · effort M · confirmed

- **Problem:** serviceView() calls #targetView() for every accessible target. Each call runs a project lookup, #activeKey, a stats query with four subqueries (COUNT, a 24 h hourly JOIN, MAX and MIN over all of the project's issues), a 7-day daily hourly JOIN and #usageFor. That is about five queries per target per /errors load, and serviceView also re-runs the same aggregates across all projects.
- **Fix:** Load stats, daily buckets and usage for all targets in one GROUP BY project_id query each (and the projects names in one batch), then pass them into #targetView. Derive events24h from the hourly array instead of querying it again.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/app-errors.ts:894 maps #targetView over every accessible target, and each call at lines 1990-2050 runs a project lookup, #activeKey, the four-subquery stats query, the 7-day daily query and #usageFor; this is per /errors page load, so medium is the ceiling.

#### O077 — Share AI route and insight lists instead of reloading them per page
`apps/control-plane/src/routes/(dashboard)/ai/_lib/area.server.ts:167` · db-query · per-page-load · impact medium (finder said medium) · effort M · confirmed

- **Problem:** Each AI page load repeats overlapping reads. The layout (ai/+layout.server.ts:13-21) lists servers, keys, providers and aliases just to count them. The playground load calls routeChoices (area.server.ts:85-89), which lists shared models, servers, aliases, providers and models again, and then loadAiFlowInsights (lines 167-173) lists servers, shared models, 100 jobs, all upload rules, 50 upload runs and a 7-day log search. Servers and providers are read two or three times per navigation.
- **Fix:** Load the shared lists once per request in the layout and pass them down, or use COUNT queries for the layout counts. Load jobs and upload runs only on the overview and automation pages, and skip the playground's routeChoices/insights duplication.
- **Verifier:** The duplication is real. ai/+layout.server.ts:13-21 lists servers, keys, providers and aliases just to count them. playground/+page.server.ts:8-9 then calls routeChoices (area.server.ts:85-89, which lists shared models, servers, aliases, providers and models again) and loadAiFlowInsights (area.server.ts:167-173, which lists servers, shared models, 100 jobs, rules and 50 runs). Layout counts could use COUNT queries, but the playground's second read of servers and providers is the clearest saving.

#### O078 — Batch per-function traffic into one ClickHouse query on the Functions list
`apps/control-plane/src/routes/(dashboard)/functions/+page.server.ts:140` · db-query · per-page-load · impact medium (finder said high) · effort M · confirmed

- **Problem:** The list load fans out one trafficForProject call per function (up to METRICS_LIMIT=50, line 33), each running its own telemetry.report over 24 hourly buckets (packages/core/src/metrics.ts:103-118). A page load with 50 functions issues 50 separate ClickHouse queries.
- **Fix:** Issue a single grouped telemetry query keyed by projectId for all listed projects over the same window and split the result per slug, or cache the per-project summaries for ~60 s since the window is hourly.
- **Verifier:** functions/+page.server.ts:139-141 does call core.metrics.trafficForProject once per listed function inside a Promise.all, capped at 50 and streamed as a promise, so it does not block the list render. Each call runs its own telemetry.report (metrics.ts:103-118). The waste is real, but its size depends on the function count, which is usually small on this box; batching into one grouped query is the right fix.

#### O079 — Lazy-load or replace the decorative @tanstack/charts sparkline in StatStrip
`apps/control-plane/src/routes/(dashboard)/dashboards/_lib/viz/Sparkline.svelte:3` · frontend-bundle · per-page-load · impact medium (finder said high) · effort M · confirmed

- **Problem:** Sparkline.svelte statically imports @tanstack/charts and its subpaths (lines 3-6). StatStrip.svelte imports that Sparkline on line 3, and 16 route files import StatStrip, including overview/+page.svelte and errors, functions, ai and resources. Every one of those routes therefore pulls the full charts library into its initial chunk, even when no stat has a trend. The same library is also imported statically by lib/components/yoal/MetricChart.svelte (5 routes). The sparkline is aria-hidden and has no interaction, so it is a simple SVG path.
- **Fix:** Render the sparkline as an inline SVG polyline/area path computed from values (about 30 lines, no dependency). If the charts library must stay, load it with a dynamic import inside an {#await} block, mounted only when a trend exists.
- **Verifier:** Sparkline.svelte lines 3-6 statically import @tanstack/charts, and StatStrip.svelte:3 imports that Sparkline, so each route using StatStrip pulls the library into its chunk. The cost is client-side bundle download and parse, not server idle CPU or RAM, so it is medium rather than high.

#### O080 — Stop notice providers running on every layout navigation and every SSE tick
`apps/control-plane/src/routes/(dashboard)/+layout.server.ts:72` · cpu · per-page-load · impact medium (finder said medium) · effort M · confirmed

- **Problem:** The dashboard layout load calls core.inbox.notices.forPrincipal() (line 72) on every navigation and every invalidateAll. forPrincipal runs every registered provider (packages/core/src/inbox/notices.ts:31-41), including alerts-recommended, which recomputes recommendations, and update-available. The inbox SSE route (api/v1/inbox/stream/+server.ts:100) also calls sendNotices() every 60 s per open tab. Each provider call is repeated, and the results barely change between calls.
- **Fix:** Cache forPrincipal results per principal for 10-30 s (or per notices version), invalidated by the existing notices bus event. Alternatively, have the layout stop awaiting notices and let the inbox stream deliver them.
- **Verifier:** +layout.server.ts:72 calls forPrincipal on every navigation, and inbox/stream/+server.ts:7 sets NOTICE_REFRESH_MS to 60 s per open stream. The claim that the layout awaits it is wrong: the promise is returned unawaited in the load data, so it streams and does not block navigation. Provider cost (alerts-recommended) is not verified.

#### O081 — Memoise cluster-wide placement maps in each desired-state build
`packages/core/src/desired-state/context.ts:73` · db-query · per-page-load · impact medium (finder said medium) · effort M · confirmed

- **Problem:** Every DesiredStateContext constructor scans the whole workloads table (line 73-76) and the whole workload_replicas table (line 93-96, ordered by replica_index) and rebuilds the maps. desiredState() runs once per node per state version, so with N nodes each change repeats two full cluster-wide scans N times, although the results do not depend on the node.
- **Fix:** Build the placement and replica maps once per stateVersion() (memoise on the nodes service or the context owner) and pass them to each node's build. Only the per-node parts need recomputing.
- **Verifier:** context.ts builds workloadPlacements from SELECT * FROM workloads (around line 73-76) and the replica loop over workload_replicas ordered by replica_index (around 93-96), neither filtered by node, and the result does not depend on the node. Memoising per stateVersion() must also cover replica status changes, because readyNodesByProject depends on replica.status and appliedVersion, which may not bump the version.

#### O082 — Add an (org_id, created_at) index for pipeline_runs
`packages/core/src/pipelines.ts:966` · db-index · per-page-load · impact medium (finder said high) · effort S · plausible

- **Problem:** recentRuns filters pipeline_runs by org_id and orders by created_at DESC with LIMIT, but no index covers that pair (schema.ts:3315-3318), so SQLite scans and sorts the whole runs table on each overview load. Migration 0170 added the equivalent index for pipeline_triggers and this table was missed.
- **Fix:** Add a migration with CREATE INDEX pipeline_runs_org_created_idx ON pipeline_runs (org_id, created_at) and the matching index() in packages/db/src/schema.ts near line 3315.
- **Verifier:** pipelines.ts:966-980 filters by org_id and orders by created_at DESC LIMIT, and schema.ts:3315-3318 and migrations 0071 have no index covering org_id; migration 0170 added an index only for pipeline_triggers. The full sort cost scales with total runs, so the benefit depends on table size.

#### O083 — Narrow the journal follower instead of tailing the whole host journal
`apps/helper/src/journal-tail.ts:297` · cpu · per-tick · impact medium (finder said medium) · effort M · plausible

- **Problem:** The long-lived follower is `journalctl --follow --output=json` with no unit match. journalctl therefore formats every entry on the host (kernel, sshd, caddy, clickhouse and so on) to JSON and pipes it into the helper, which then discards most lines in line() (indexOf checks). The cost scales with the host's log volume, not with Yoal's units.
- **Fix:** Pass match arguments for the workload and platform unit patterns (journalctl -u accepts globs, and the COREDUMP_UNIT and OBJECT_SYSTEMD_UNIT cases need their own matches). Measure journalctl CPU before and after with idle-profile.sh, since matches are ORed within a field and ANDed across fields.
- **Verifier:** journal-tail.ts:295-302 spawns `journalctl --follow` with no unit match, so every host entry is formatted to JSON and filtered in line() (line 393 prefix check). The waste is real, but the fix is not a safe drop-in: streams are registered per requested unit (systemd.ts:3827-3830, workload units are dynamic), and journalctl -u globs may only match units present at startup, which I could not verify here. Impact depends on host log volume.

#### O084 — Build a fresh McpServer and re-register all tools on every MCP HTTP request
`apps/control-plane/src/lib/server/mcp.ts:225` · cpu · per-request · impact medium (finder said medium) · effort L · confirmed

- **Problem:** mcpHandler is stateless, so the factory calls buildServer() (new McpServer plus registration of every domain module's tools, schemas and closures) for every HTTP request, including each tools/call, not just tools/list. The visible-name set is cached but the server build is not.
- **Fix:** Cache the built McpServer (or its tool registration) per visibilityCacheKey and toolsets string, with the same 1,000-entry bound used by visibilityCache. Alternatively, register tools once with a principal taken from the call context.
- **Verifier:** mcpHandler's factory (mcp.ts:225-229) runs buildServer() per request, so every tools/call also pays the full ~260-tool registration, not only tools/list. The visible-name set is cached (visibleToolNames) but the server build is not. Caching the whole McpServer instance is riskier than the note implies, since a stateless transport may not tolerate reconnecting a shared server. Caching the registration per visibilityCacheKey plus toolsets is the safer form of the fix.

#### O085 — Avoid the second full copy when assembling the CLI zip
`apps/cli/src/zip.ts:352` · memory · per-deploy · impact medium (finder said high) · effort S · confirmed

- **Problem:** buildZip keeps every header and payload as a separate Buffer in chunks, then Buffer.concat copies the whole archive again. Peak memory is about twice the archive size (up to roughly 1 GB for a 500 MiB site) on top of the raw file bytes held by readEntries.
- **Fix:** Compute the total size first (as the builder's zip.ts does at its Buffer.allocUnsafe step), allocate one buffer, and write headers and payloads into it directly.
- **Verifier:** buildZip (apps/cli/src/zip.ts:255-352) pushes header and payload Buffers into chunks and then Buffer.concat copies the whole archive, so peak memory is about 2x the compressed archive on top of the raw readEntries bytes. The 500 MiB artifactBytes limit is confirmed in packages/contracts/src/model.ts:4. Impact is on the CLI user's machine.

#### O086 — Pin CPU-only PyTorch for the docling image
`docker/yoal-tasks-docling/requirements.txt:2` · storage-disk · per-deploy · impact medium (finder said medium) · effort S · confirmed

- **Problem:** docling pulls torch from PyPI, which on linux/amd64 resolves the CUDA wheels and nvidia-* runtime packages. That adds several GB to an image that runs on CPU only (`cpu_threads`, no device selection), and it is pulled and stored on a small box.
- **Fix:** Install torch and torchvision first from https://download.pytorch.org/whl/cpu in the Dockerfile (line 17), then install requirements.txt so the resolver keeps the CPU build. Verify the resulting image size before and after.
- **Verifier:** docker/yoal-tasks-docling/requirements.txt pins docling==2.34.0 with no torch pin and the Dockerfile (line 17) has no CPU index, so torch is pulled transitively from PyPI with its CUDA deps; this is real image-size and disk waste on a small box, and the proposed CPU-wheel pre-install at line 17 is a sound fix.

#### O087 — Replace the 1s mail queue poll with a timer armed to nextDueAt
`packages/mail/src/queue.ts:63` · polling · per-tick · impact low (finder said medium) · effort S · confirmed

- **Problem:** DeliveryQueue.start() (armed from packages/mail/src/server.ts:105 at 1000 ms) runs tick() every second, and each tick executes spool.due() even when the spool is empty. Spool.nextDueAt() (packages/mail/src/spool.ts:284) already exists but nothing calls it, so the idle mail node wakes about 86,400 times a day.
- **Fix:** Arm a setTimeout for spool.nextDueAt() minus now, clamped to a minimum, and rely on the existing kick() calls on accept and on delivery completion to wake the queue early.
- **Verifier:** DeliveryQueue.start(1000) runs tick() every second (packages/mail/src/queue.ts:63-65, server.ts:105), and tick() runs spool.due() before any early return on an empty spool (queue.ts ~line 83). Spool.nextDueAt() (spool.ts:284) has no callers in packages or apps source. However, the premise that delivery completion kicks the queue is wrong: the run().finally() at queue.ts ~110 only updates inFlight/groups and does not call kick(). Also, shaper budget refill (shaping.ts:90) can make recipients due without any timer change, so a nextDueAt timer alone would miss them unless budget-skipped work re-arms the timer.
- **Also reported (xc-timers):** Sleep until the next due mail instead of querying the spool every second (`packages/mail/src/queue.ts:61`)
- **Also reported (xc-memory):** Mail MX cache keeps expired domains forever (`packages/mail/src/queue.ts:48`)

#### O088 — Scope the image pre-pull eligibility check to the one node, not the whole fleet
`packages/core/src/workloads/desired.ts:250` · db-query · per-request · impact medium (finder said high) · effort M · plausible

- **Problem:** For every single-copy app that is not on the pulling node, each desired-state request calls copyCandidates(...).find(node.id === nodeId). That rebuilds the full fleet candidate set (candidates.ts:37 -> capacity.ts candidates(), about 15 aggregate queries plus a nodes scan) and runs hostBlocker against every node, so cost is apps x nodes x full-fleet recompute per node pull. Gated by the RELEASE_PHASE flag and the agent capability (nodes.ts:1859).
- **Fix:** Check only the pulling node: read its own node row and run hostBlocker/placement checks for nodeId directly. Alternatively compute the fleet candidates and port claims once per imagePrePullsForNode call and reuse them across apps.
- **Verifier:** The fleet-wide copyCandidates call at /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/workloads/desired.ts:250 is real (copyCandidateSet calls candidates() and hostBlocker per matching node), but it only runs when RELEASE_PHASE is on (default false in contracts/src/features.ts:274), so impact is high only if prod enables it; a naive per-node check would drop the placement, taint and gateway checks in copyCandidateSet, so the fix must reuse that logic.

#### O089 — Batch the fleet-wide scan in imagePrePullsForNode instead of redoing it per poll
`packages/core/src/workloads/desired.ts:212` · db-query · per-request · impact medium (finder said medium) · effort M · plausible

- **Problem:** Every desired-state pull loads all active workloads and projects fleet-wide (lines 212-217). For each app it then parses specJson and runs copyPlacements, which is one workload_replicas SELECT (copies.ts:65), before it checks whether the app can touch this node at all (line 227). Most apps are irrelevant to a given node, so this is O(all apps) per pull for little result.
- **Fix:** Narrow the SQL to workloads that are rolling or have a copy or node on this node. Compute the single-copy failover-reserve set once per flag/config version and reuse it across pulls, not rebuild it per poll.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/workloads/desired.ts:212-227 does load all active workloads and projects and runs copyPlacements per app, but imagePrePullsForNode returns [] before any query unless RELEASE_PHASE is on (default false), and the runtime/image filter runs before copyPlacements, so the claim's ordering is slightly off.

#### O090 — Look up each reported workload with its own SELECT on every heartbeat
`packages/core/src/workloads/heartbeat.ts:19` · db-query · per-heartbeat · impact low (finder said low) · effort S · confirmed

- **Problem:** applyHeartbeat runs a primary-key SELECT inside the loop over aggregateReplicaReports for each workload this node reports. That is about 10 single-row queries per node per beat on prod, and the node filter is applied after the read instead of in the query.
- **Fix:** Run one select of workloads where nodeId = ? (workloads_node_idx already exists) before the loop, build a Map by id, and look up from it.
- **Verifier:** The primary-key SELECT is at packages/core/src/workloads/heartbeat.ts:19, inside the loop over aggregateReplicaReports, and the node filter runs after the read. The workloads_node_idx index exists (packages/db/src/schema.ts:1574 and migration 0003). The fix is behaviour-preserving. On prod it is about 10 single-row reads per node per beat, so impact is low.
- **Also reported (core-workloads):** Batch the per-workload lookups in applyHeartbeat (`packages/core/src/workloads/heartbeat.ts:18`)

#### O091 — Hoist per-workload node scan out of replicaCopies run-lease check
`packages/core/src/workloads/moves.ts:157` · db-query · per-tick · impact low (finder said medium) · effort S · confirmed

- **Problem:** replicaCopies() runs on every failover tick (failover-service.ts:437, default renewSeconds 5). For each single-copy worker with ingress none (moves.ts:90) it calls runLeaseSeconds, which re-selects the whole nodes table and calls nodes.view() on every node (moves.ts:157), then moveBlocker, which runs several more queries. That is an N+1 per 5 s tick, scaling with workloads times nodes, whenever workerRunLeases is on.
- **Fix:** Compute the compute-node list once per replicaCopies call (it already does at line 63) and pass it into runLeaseSeconds, or memoise runLeaseSeconds per tick. Better, cache the replicaCopies result against a generation counter bumped by workload, deployment and node writes.
- **Verifier:** The node scan is at moves.ts:157 and runs once per ingress-none single worker, but only after the cheap flag and capability checks and moveBlocker pass. The whole path is opt-in (workerRunLeases defaults to false in cluster-config.ts:127), so 'medium' overstates it; the per-call computeNodes list at moves.ts:63 already exists to reuse.
- **Also reported (core-workloads):** Avoid a fleet-wide node scan per worker in runLeaseSeconds (`packages/core/src/workloads/moves.ts:157`)

#### O092 — Run the 100ms elapsed-time ticker only on the element that shows time
`apps/control-plane/src/routes/(dashboard)/ai/playground/+page.svelte:274` · frontend-render · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** While any run is active, a 100ms setInterval writes the page-wide $state `now` (line 271-276). Three template spots read it (about lines 1113, 1188 and 1219), and the surrounding 1477-line component re-evaluates them 10 times a second even though only a seconds-level counter is shown.
- **Fix:** Move the elapsed-time display into a small child component with its own 250-500ms timer, or tick at 500ms. Keep the 100ms timer out of the parent's reactive graph.
- **Verifier:** playground/+page.svelte:271-276 runs a 100ms timer that writes $state now while anyRunning, and the template reads it at lines 1113, 1188 and 1219. The code is real, but the claim overstates the cost: Svelte 5 updates only the expressions that read now, not the whole 1477-line component. The practical cost is three text expressions at 10 Hz during active runs, so impact is low.
- **Also reported (cp-build-bundle):** Lower the 100 ms ticker that re-renders the AI playground while a run is active (`apps/control-plane/src/routes/(dashboard)/ai/playground/+page.svelte:274`)

#### O093 — Stop the notification centre's 1 Hz clock while the sheet is closed
`apps/control-plane/src/lib/inbox/NotificationCenter.svelte:32` · polling · per-tick · impact low (finder said medium) · effort S · confirmed

- **Problem:** NotificationCenter is mounted in (dashboard)/+layout.svelte, so useNow(1000) (now.svelte.ts:9) runs a 1 Hz setInterval that writes $state on every dashboard page, even with the sheet closed. Its only consumers are notification rows and session timestamps, and ago() in format.ts:137-147 changes at minute granularity, so 1 s resolution is wasted there. When the sheet is open, each tick also invalidates the groups $derived (line 36-39) and re-renders every NotificationRow via now={now.value} (line 171).
- **Fix:** Use useNow(30_000) or a tick that only runs while inbox.open is true. The 1 s clock is only needed for the Activity tab's elapsed timers, which ActivityRow already computes.
- **Verifier:** useNow(1000) at NotificationCenter.svelte:32 does write $state every second on every dashboard page. The Sheet is portalled by bits-ui and its content is not mounted when closed, so NotificationRow and the groups derived are not recomputed while closed. The suggested useNow(30_000) would break the sheet's running elapsed timers, which pass now={now.value} at lines 242-248, so the fix must gate the tick on inbox.open or move it into the elapsed components.
- **Also reported (cp-client-polling):** Global one-second clock ticks in the always-mounted notification sheet (`apps/control-plane/src/lib/inbox/NotificationCenter.svelte:32`)

#### O094 — Probe running functions by watchdog less often, or skip probes that systemd already vouches for
`apps/agent/src/function-scheduler.ts:339` · polling · per-tick · impact low (finder said medium) · effort S · confirmed

- **Problem:** The scheduler loop runs every min(watchdog 5 s, cron 10 s) = 5 s (lines 66, 154). runWatchdog (lines 326-345) sends an HTTP health probe into every running function host, and for workerd hosts the request runs user-level handler code. With F running functions that is F/5 requests per second even when the functions are healthy and idle.
- **Fix:** Use a 15-30 s watchdog interval for healthy functions, or probe only after systemd reports a state change or the heartbeat's failed status. Accept the longer restart detection (3 misses x interval) and record the trade-off.
- **Verifier:** function-scheduler.ts:154 sets loopIntervalMs to min(5 s, 10 s), and tick() calls runWatchdog at :216 with no interval gate, so every running host gets a probe each 5 s. The probe (runtime.ts:1197-1235) is a local unix-socket GET on the user-configured healthPath, so for workerd it may reach user code, but the per-host cost is small. Backing off to 15-30 s is a valid trade-off.
- **Also reported (core-desired):** Probe running functions less often in the watchdog (`apps/agent/src/function-scheduler.ts:339`)

#### O095 — Read the mount table once instead of spawning mountpoint per share or disk
`apps/helper/src/shares.ts:96` · spawn · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** shares.status() runs Promise.all over up to 100 ids, and each isMounted() (shares.ts:180-181) forks `mountpoint -q`. The agent calls this every 15 s (shareMountLoop) for every desired share. disks.ts:112-113 does the same for each disk. That is one fork per share or disk per round, and up to 100 concurrent forks on one call. shares.ts already reads /proc/self/mounts in isSealed().
- **Fix:** Read this.mountsFile once per status() call, parse the targets into a Set, and answer isMounted from that set. Keep mountpoint only for the unmount-verification path.
- **Verifier:** shares.ts:96-98 Promise.all over ids (server.ts caps at 100) and isMounted at shares.ts:180-182 forks `mountpoint -q`; disks.ts:112-114 has the same fork. isSealed already reads /proc/self/mounts, so one table read would replace the forks. Forks run only per desired share/disk per agent round, and that cadence was not verified, so impact stays low.
- **Also reported (xc-spawn):** Stop spawning mountpoint once per share and disk every 15 s (`apps/helper/src/shares.ts:96`)

#### O096 — Replace the per-row status lookup in tickPitr with one grouped query
`packages/core/src/databases.ts:2781` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** tickPitr (line 2776) loads every enabled PITR row, then for each row runs a separate query for the latest 'status' task, and a separate select of the database when that status is due. This is N+1 on every 60 s maintenance tick. The index on (database_id, created_at) exists but is not used for a single pass.
- **Fix:** Before the loop, run one query SELECT database_id, MAX(created_at) FROM database_pitr_tasks WHERE action='status' GROUP BY database_id (or a join), and build a Map. Load due databases with an inArray batch.
- **Verifier:** tickPitr (databases.ts:2776-2800) does one indexed lastStatus query per enabled PITR row each 60 s maintenance tick (the (database_id, created_at) index exists, schema.ts:2844), and the database select only runs when the 15 min PITR_STATUS_INTERVAL_MS is due; the whole function returns early when the PITR flag is off, so cost scales with PITR-enabled databases only.

#### O097 — Stop the reconcilePromotions status scan from loading stale rows and copying arrays
`packages/core/src/database-member-service.ts:556` · cpu · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** reconcilePromotions selects every primary row in database_member_status and filters observed_at < fresh in JS (lines 547-559). The grouping on line 559 rebuilds the array with a spread for each row, which is quadratic in the number of reports per database. The table holds rows for every member of every database, and it is read every 60 s.
- **Fix:** Add AND observed_at >= ? to the SQL (fresh is computed before the query), and push into the per-database array instead of spreading it.
- **Verifier:** The quadratic spread at line 559 is real, but the SELECT at line 549-553 filters role = 'primary' (it does not load every member row as claimed), and reports per database are bounded by the node count, so the cost is negligible; moving the observed_at filter into SQL needs `fresh` computed before the query (currently line 555).

#### O098 — Quota-alert rollup re-counts with uniqExact before every rollup
`packages/core/src/telemetry.ts:1320` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** rollupHourly (telemetry.ts:1319-1322) runs SELECT uniqExact(host, toStartOfHour(bucket)) over the traffic_1m window, with FINAL from READ_SETTINGS, before every rollup. It runs about six times an hour (hour-close and 5-minute grace ticks) plus the 6-hourly full roll. The count only feeds the returned number, which maintenance reports as rolledUp.
- **Fix:** Replace the uniqExact count with a cheap existence check (SELECT 1 ... LIMIT 1) and gate the traffic rollup on it, or derive the count from the insert result. The rollup SQL itself is unchanged.
- **Verifier:** rollupHourly (telemetry.ts:1320-1322) runs uniqExact over traffic_1m with READ_SETTINGS final:1 (line 304-305) before the rollup, which is an extra FINAL pass over the ~48 h window. The proposed existence check would almost always find rows, so it would rarely skip the rollup, and it changes the rolledUp count that maintenance reports (maintenance.ts:387).

#### O099 — Prune runs a FINAL count before every DELETE on eight tables
`packages/core/src/telemetry.ts:1350` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** prune() (telemetry.ts:1350-1361) runs SELECT count() with FINAL on each table before a synchronous lightweight DELETE. Because each 10-minute window crosses the retention cutoff, count is almost always greater than zero, so the count scan is pure overhead on top of the delete, repeated for eight tables.
- **Fix:** Run the DELETE directly (a no-op when nothing matches) and drop the pre-count, or compute the pruned number from system.part_log or the delete's own result. Keep lightweight_deletes_sync only where it is needed.
- **Verifier:** prune() (telemetry.ts:1350-1361) runs a FINAL count (READ_SETTINGS final:1 applies) before each lightweight DELETE on eight tables, and the DELETE is gated on count > 0. Dropping the pre-count saves one of two scans, but the DELETE still scans, and the returned pruned numbers that maintenance reports would need a new source.

#### O100 — Every 60 s tick re-parses every node's stats JSON
`packages/core/src/maintenance.ts:293` · cpu · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** Each maintenance tick selects stats_json for all nodes (maintenance.ts:290-292) and calls JSON.parse on each full stats blob, only to read disk usage and cert expiry. The blobs change only when a heartbeat changes them.
- **Fix:** Keep a Map of nodeId to last-seen stats_json string and skip parsing when the string is unchanged, or pull disk and cert fields at heartbeat ingest and store them in columns that the tick can read cheaply.
- **Verifier:** maintenance.ts:290-300 selects stats_json for all nodes each tick and JSON.parses each one, only for disk and cert fields. A string-equality skip rarely hits, because heartbeats rewrite stats_json on each beat and the tick is about once a minute. The gain is small.

#### O101 — Live explorer refetches histogram every 15s by moving the query key
`apps/control-plane/src/lib/logs/LogExplorer.svelte:330` · polling · per-tick · impact low (finder said medium) · effort S · confirmed

- **Problem:** While tailing a relative window, a 15s setInterval sets tickAt (line 330). liveBounds (line 239) depends on tickAt, and histogramInput (lines 288-296) uses liveBounds.to, so the histogram query key changes every 15s. Each open live tab sends a fresh histogram query, usually a ClickHouse GROUP BY, even when the histogram bucket is wider than 15s and the bars would not visibly change.
- **Fix:** Align liveBounds.to to the histogram bucket interval (for example Math.ceil(tickAt / intervalMs) * intervalMs, with intervalMs derived from span / 60), so the key only changes once per bucket. Alternatively, slide the window only at bucket boundaries.
- **Verifier:** LogExplorer.svelte:330 sets tickAt every 15s, liveBounds (239) uses it, and histogramInput (281-285) keys the histogram query on liveBounds.to, so the key moves every tick while live in stream mode. The claim that the bars would not visibly change is overstated: the window slides and new log lines arrive each tick, so the histogram content does change. Aligning liveBounds.to to a bucket boundary is a valid way to cut redundant histogram queries per open tab.

#### O102 — Drain delivery re-reads heads and names on every round
`packages/core/src/log-drains.ts:513` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** #readBatch() calls #heads() (lines 513-517, three MAX(seq) queries) on every round. #deliver() runs up to BATCHES_PER_TICK (10) rounds per drain, and deliverDue() runs every few seconds on the primary. Each round also runs #projectSlugs and #serviceNames queries. For a drain with a backlog, that is about 30 extra queries per tick, and the head values rarely change between rounds within a tick.
- **Fix:** Compute heads once per #deliver() call and pass them into #readBatch, or cache them for the tick. Cache project and service names per drain for the duration of the tick.
- **Verifier:** #heads() is defined at log-drains.ts:513 but is called from #readBatch at line 520, and #deliver (443-460) calls #readBatch once per round, up to BATCHES_PER_TICK=10. Heads are read even on an idle drain, so there are 3 MAX(seq) queries per round. #projectSlugs and #serviceNames only run when rows are returned. The 'about 30 extra queries' figure applies only under backlog. Caching heads per tick is safe: rows arriving mid-tick are just picked up on the next tick.

#### O103 — Pattern miner snapshot is written every 10 minutes even when unchanged
`packages/core/src/log-pattern-snapshots.ts:35` · io · per-heartbeat · impact low (finder said low) · effort S · confirmed

- **Problem:** saveLogPatternSnapshot() (lines 35-42) JSON-serialises the whole DrainMiner state and rewrites the file through a temp file and rename. attachLogPatternMiner() (line 72) calls it from setInterval every 10 minutes, whether or not the miner has learned anything since the last save. On an idle box that is a full write of the template tree for nothing.
- **Fix:** Keep a cheap change counter on DrainMiner (incremented when a template is created or updated) and skip the write when it has not moved since the last save. Keep the forced save on shutdown.
- **Verifier:** saveLogPatternSnapshot (log-pattern-snapshots.ts:35) skips only when templates === 0, and attachLogPatternMiner's 10-minute setInterval (line 72) rewrites the full snapshot via temp file and rename whether or not anything changed. The file header comment says it saves 'only once the miner has learnt something', which the code does not do. A change counter bumped where DrainMiner sets `changed` (log-patterns.ts ~441-452) would fix it, with the shutdown save kept.

#### O104 — Indexer tick recomputes lag with an extra query per source
`packages/core/src/log-indexer.ts:440` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** tick() runs every few seconds. Each pass calls #cursorRow per source (a SELECT) and then #computeLag() (lines 440-455), which issues another SELECT per source with a seq > ? ORDER BY seq LIMIT 1 lookup on the telemetry table. When the cursor has not moved, the lag is already known, so each idle tick does about 2 queries per source for no new information.
- **Fix:** Recompute lag only when a batch was indexed or at most every 30-60s, and reuse the cursor row already read in tick() rather than re-selecting it in #computeLag.
- **Verifier:** tick() calls #cursorRow per source (log-indexer.ts:173), and #computeLag (line 432) re-selects each source's cursor row and then runs a seq > ? LIMIT 1 probe, every tick in its finally block. Reusing the cursor row is valid. The premise that lag is 'already known' while the cursor is unchanged is wrong: lag = now - ts of the next unindexed row, so it grows with wall-clock time even when the cursor is fixed. Recomputing only on batch progress or every 30-60s would make lagMs and the banner stale. Also the probe table is the SQLite log source, not the telemetry table.

#### O105 — List the AI model cache directory and stat each entry on every heartbeat
`apps/agent/src/ai-cache.ts:200` · io · per-heartbeat · impact low (finder said low) · effort S · confirmed

- **Problem:** listEntries() does readdir of the cache root and an fs.stat per cached model on every 10 s heartbeat (heartbeat.ts:115). The marker cache avoids re-reading JSON but not the directory listing or the stats, and the model cache changes only on pulls and prunes.
- **Fix:** Cache the listEntries() result for about 60 s and invalidate it on pull and prune, or return the last value between those events.
- **Verifier:** listEntries (apps/agent/src/ai-cache.ts:200) does readdir plus one fs.stat per cached model, and heartbeat.ts:115 calls it unconditionally every beat. The marker cache removes the readFile and JSON parse but not the listing or the stats. pruneLru (:245) also calls listEntries, so any cache must be invalidated there as well as on pull.

#### O106 — Fetch VIP helper status once per node per tick, in parallel
`packages/core/src/steering/vip/driver.ts:196` · polling · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** desired() awaits control.status(node.id) for each ingress node in a sequential loop (line 196-200), and observe() repeats the same sequential round trips (lines 303-307). Because ingress-service.ts:283-288 runs desired() and then observe() on every controller tick, each tick makes 2N helper-socket round trips in series.
- **Fix:** Run the status calls with Promise.all across nodes. Have observe() reuse the statuses that desired() fetched in the same tick instead of asking the helper again.
- **Verifier:** desired() (vip/driver.ts:196-200) and observe() (303-307) both await control.status per ingress node sequentially, and the VIP driver has no apply(), so ingress-service.ts:283-288 runs both every tick. Ingress node counts are small, so the saving is modest.

#### O107 — Compute the ingress-set membership with one query, not one per node
`packages/core/src/ingress-service.ts:56` · db-query · per-tick · impact low (finder said medium) · effort S · confirmed

- **Problem:** With INGRESS_SET on, nodes() runs this.capable(node.id) inside its filter (line 56), and capable() issues its own SELECT per ingress-role node. nodes() is called from desired-state rendering (desired-state/context.ts:65), from isIngress (nodes.ts:1540, log-record-ingest.ts:273), from ingress snapshots, and from the AI and database public-access endpoint code, so each call costs a full nodes scan plus N extra queries.
- **Fix:** Add capabilitiesJson to the select on line 47 and compute capable from the same row set. Drop the capable() round trip inside the filter.
- **Verifier:** nodes() calls this.capable(node.id) inside its filter (ingress-service.ts:56), and capable() issues its own SELECT (line 66-67), so there is one extra query per ingress-role node. It only runs when the INGRESS_SET flag is on and the select at line 47 can add capabilitiesJson.

#### O108 — Stop loading every live certificate PEM just to compute the fleet fingerprint
`packages/core/src/certificates/service.ts:122` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** fingerprint() calls liveRows() (lines 555-572), which selects certPem for every live certificate, and only uses host and fingerprint. fingerprint() runs on every ingress desired-state build (desired-state/ingress.ts:153), so every ingress poll reads the PEM text of all certificates. sweep() (line 468) does the same every 60 s.
- **Fix:** Add a narrow query that selects only host, fingerprint, source, notAfter and reissueRequestedAt for the fingerprint and the sweep, or cache the fingerprint and invalidate it when a certificate is stored or revoked.
- **Verifier:** fingerprint() (certificates/service.ts:122-125) goes through liveRows() (555-572), which selects certPem for every live certificate, and the fingerprint only uses host and fingerprint. It is called from desired-state/ingress.ts:153, and sweep() uses liveRows() too. Certificate counts are small, so impact is low.

#### O109 — Stop loading every user on each dashboard load
`packages/core/src/user-pool-engine.ts:2512` · db-query · per-page-load · impact medium (finder said high) · effort M · plausible

- **Problem:** listUsers has no LIMIT or pagination. It runs SELECT * and maps every row through userView, which calls parseMetadata on each. The dashboard loader calls it for every pool the user can manage (+page.server.ts:64), so a large pool is fully serialised on every page load even though the page may show only a few rows.
- **Fix:** Paginate listUsers (LIMIT/OFFSET or keyset on created_at) and have the page fetch the first page plus a count. Select only the columns the list view needs, and parse metadata lazily when a user is opened.
- **Verifier:** listUsers (user-pool-engine.ts:2512-2519) has no LIMIT and maps every row through userView, and the loader calls it per pool (+page.server.ts:64). Whether this matters depends on pool size, which I cannot check. Pagination is not a drop-in fix: +page.svelte:723 uses the full user list for the add-to-group dropdown and :786 for the users list, so both need redesign.

#### O110 — Stop re-querying every cluster's machines in routesForNode on each node poll
`packages/core/src/kubernetes.ts:1504` · db-query · per-heartbeat · impact low (finder said medium) · effort S · confirmed

- **Problem:** routesForNode runs on every desired-state poll of every node. It loads all live clusters and the whole k8s_routes table (1491-1497), then calls this.liveMachines(cluster.id) once per live cluster (1504-1506) before the `if (!local && !isEdge) continue;` check at 1508. Non-edge nodes therefore issue one machines query per cluster in the fleet on every poll, most of which are discarded.
- **Fix:** Fetch all live machines (removedAt IS NULL, role='server') in one query, group by clusterId in memory, and move the locality check ahead of the per-cluster work. Scope the k8s_routes read to live cluster ids, or join it.
- **Verifier:** routesForNode (kubernetes.ts:1501-1506) does call liveMachines once per live cluster before the `!local && !isEdge` check, so non-edge nodes pay one machines query per cluster per poll. Real but scales with the number of k8s clusters, which is small on this box.

#### O111 — Skip the settings read for every machine report on each heartbeat
`packages/core/src/kubernetes.ts:1416` · db-query · per-heartbeat · impact low (finder said low) · effort S · confirmed

- **Problem:** applyHeartbeat calls machineById once per report (1413), a SELECT per machine on each node heartbeat. It then calls noteRestartReport (1971-1974) for every report, which runs a settings SELECT and JSON parse for `kubernetes.restart.<clusterId>` even when no restart is in progress, which is the normal case.
- **Fix:** Load the node's machines once with one query keyed by id. Read the restart progress once per cluster touched in the heartbeat, or skip the setting read when the machine's status and restarts are unchanged.
- **Verifier:** applyHeartbeat (1409-1427) does machineById per report, and noteRestartReport (1971-1972) does a settings SELECT per report. The suggested alternative of skipping the restart read when status and restarts are unchanged is unsafe: confirmation at 1974-1980 needs a running report after activation even when the stored status is already running. Reading once per cluster touched is the safe option.

#### O112 — Batch the expired-snapshot lookups in backupTick
`packages/core/src/kubernetes.ts:1819` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** backupTick scans all k8s_backups rows with expires_at <= now each minute, and expires_at has no index (only cluster_id+created_at and status exist, per migration 0117). For each expired backup it then loads every 'ok' backup of that cluster with .all() and sorts in JS just to find the newest one (1822-1827).
- **Fix:** Compute the newest ok backup per cluster once before the loop (a single query, or ORDER BY created_at DESC LIMIT 1), and add an index on k8s_backups(expires_at).
- **Verifier:** backupTick (kubernetes.ts:1819) selects expired backups with no index on expires_at (migration 0117 only has cluster_idx and status_idx), and lines 1821-1827 load every ok backup of the cluster to find the newest one for each expired row. Small tables make this minor.

#### O113 — Use a prefix-indexed lookup in expireActivities
`packages/core/src/kubernetes.ts:2008` · db-index · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** expireActivities runs every minute and selects settings with LIKE 'kubernetes.component.request.%' OR LIKE 'kubernetes.restart.%'. Without COLLATE NOCASE on the key, SQLite cannot use an index for these LIKE patterns, so the whole settings table is scanned each tick, and every row's value is JSON-parsed.
- **Fix:** Use a range predicate, key >= 'kubernetes.component.request.' AND key < 'kubernetes.component.request/', or two range queries, so the primary-key index is used. Apply the JSON parse only to matched rows.
- **Verifier:** The query at kubernetes.ts:2010 uses LIKE on settings.key, whose text primary key has default BINARY collation and no case_sensitive_like pragma was found, so the PK index is not used for LIKE. The claim that every row's value is JSON-parsed is wrong: the SQL filters first and parseJson runs only on matched rows. The settings table is small.

#### O114 — Reduce repeated per-cluster reads in rolloutTick
`packages/core/src/kubernetes.ts:2069` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** rolloutTick loads all live clusters every minute. For each cluster it re-fetches the same row with clusterById twice (2073-2074), and advanceRollout and advanceHa each call liveMachines again. Most clusters are idle, so this is roughly 4 queries per cluster per minute for no change.
- **Fix:** Pass the already-loaded row to advanceRollout and advanceHa, or reload once after patchAndSupport changes it. Skip clusters that have no upgrade in progress and no lagging machines before the liveMachines query.
- **Verifier:** rolloutTick (kubernetes.ts:2069-2074) does clusterById twice and advanceRollout calls liveMachines (2122). advanceHa returns on datastore !== 'etcd' before its liveMachines call (2246-2247), so non-etcd clusters cost about 3 queries per minute, not 4. A skip for clusters without lagging machines cannot be decided without reading machines, so the suggested skip needs a different signal.

#### O115 — Compute the flow stream fingerprint before building the view
`packages/core/src/flows/service.ts:490` · polling · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** Each open events() stream wakes every second (changed(id, 1000), line 503), runs requireRow (a SELECT), and then calls this.view(row) before comparing the fingerprint, so the view is built even when nothing changed. wait() (around line 474) has the same 1 s SELECT loop.
- **Fix:** Compare updated_at, status and step from the raw row first and build the view only on change. Rely on the in-process notify to wake streams and keep the DB poll as a longer fallback, for example 5 s for cross-process changes.
- **Verifier:** flows/service.ts:482-503 builds this.view(row) before the fingerprint check in events() and polls changed(id, 1000) with a requireRow SELECT each tick; wait() (lines 467-479) does not build a view per tick, so only the events() half applies to the view-building claim.

#### O116 — Avoid the full event_rules scan in watchedBuckets
`packages/core/src/events.ts:454` · db-index · per-heartbeat · impact low (finder said medium) · effort S · confirmed

- **Problem:** watchedBuckets runs SELECT filter_json FROM event_rules WHERE source = 'storage' AND enabled = 1 with no org_id, so the event_rules_org_source_idx index (migration 0049) cannot serve it. It also JSON-parses every rule on each call, and storage-instances.ts calls it once per instance (lines 1348 and 1503).
- **Fix:** Compute a storageId to bucket Set map from one query for the whole node, and reuse it in desiredForNode. Alternatively add an index on event_rules(source, enabled) and store storageId as a column instead of inside filter_json.
- **Verifier:** events.ts:454-470 runs the unscoped SELECT filter_json FROM event_rules WHERE source='storage' AND enabled=1 and JSON-parses every row per call. The org_source index (migration 0049, (org_id, source)) cannot serve it. Called per instance at storage-instances.ts:1348 and 1503, plus ai.products.watchedBuckets per call. Real, but rule and instance counts are small.

#### O117 — Filter storage alert candidates in SQL
`packages/core/src/storage-instances.ts:1720` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** alertCandidates loads every live instance's full row with .all() and computes the usage ratio in JS. storageAlerts in maintenance.ts (line 755) calls it on each maintenance pass, even though only instances above the threshold are needed.
- **Fix:** Push the threshold into SQL as usedBytes >= threshold * storageMb * 1048576 and select only the id, name and ratio columns. Keep the full row only for the few instances that match.
- **Verifier:** storage-instances.ts:1720-1729 loads every non-deleted instance with usedBytes set and filters the ratio in JS. maintenance.ts:755 calls it from the maintenance pass (about every 60 s per IDLE-COST H3). The SQL pushdown is valid and the table is small, so the saving is tiny.

#### O118 — Cache the shares mount diff in linkPending
`packages/core/src/shares.ts:474` · db-query · per-heartbeat · impact low (finder said low) · effort S · confirmed

- **Problem:** applyNodeReport (line 430) runs linkPending on every node heartbeat. It runs a join over the node's mounts, loads the rows, and filters diskName/diskId in JS, all to find usually zero pending mounts. Also, applyNodeReport loads every mount row of the node (lines 437-443) even when the heartbeat reports nothing that changed.
- **Fix:** Filter in SQL with status = 'mounted' AND disk_name IS NOT NULL AND disk_id IS NULL, and skip the query entirely when the heartbeat has no share reports and no mounts are pending. Cache the set of nodes with pending links, if needed.
- **Verifier:** shares.ts:430-468: the mount-row load (437-443) is gated on reports?.length, not on whether anything changed, so the claim is slightly overstated. linkPending (474-486) runs on every applyNodeReport and filters diskName/diskId in JS after a join, as described. Only a few mount rows per node, so the saving is minor.

#### O119 — Make wait() stop re-summarising the operation every 250 ms
`packages/core/src/operations/service.ts:421` · polling · per-tick · impact low (finder said medium) · effort S · confirmed

- **Problem:** wait() loops every POLL_MS (250 ms) and calls this.get(), which builds the full view including summarize() (GROUP BY plus JSON.parse of every flag row). Each MCP or script waiter does this several times a second while the operation runs.
- **Fix:** Check only the row counters and status in the loop, and build the full view once at the end. Use the running promise or a SignalWaiter notify from the item-write path instead of sleep polling.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/operations/service.ts:421 wait() calls this.get() (which calls view and summarize) every loop iteration; the waste is real but only for MCP/script waiters during a running operation, so impact is low.

#### O120 — Replace the per-group last-error N+1 in cron failing()
`packages/core/src/cron-service.ts:719` · db-query · per-heartbeat · impact low (finder said low) · effort S · confirmed

- **Problem:** failing() runs one query for the failing schedules and then one extra query per failing schedule to fetch its last error. maintenance.ts:800 calls it from cronAlerts every sweep (about once a minute), so the cost grows with the number of failing schedules.
- **Fix:** Fetch the last error for all failing schedules in one query, for example a window function or a correlated subquery joined on the schedule ids, instead of one query per schedule.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/cron-service.ts:719 failing() issues one extra query per failing schedule for lastError, called from maintenance.ts cronAlerts each sweep; it only costs anything when schedules are failing, so low.

#### O121 — Stop loading every node row to count online edge gateways
`packages/core/src/ai/gateway.ts:949` · db-query · per-heartbeat · impact low (finder said medium) · effort S · confirmed

- **Problem:** desiredForNode selects all columns of all nodes (including capabilities and other JSON blobs) and builds nodesById from them, then filters for online edge nodes. liveGatewayCount (gateway.ts:741) does the same full select. Both run on every desired-state pull, and the node table is platform-wide.
- **Fix:** Select only id, name, status, mode, privateAddress (the columns actually read) for nodesById, or use a WHERE status='online' AND mode='edge' query for liveIngressCount and reuse that result.
- **Verifier:** gateway.ts:949 does a full select of all nodes (all columns, including capabilities JSON) on every ingress desired-state build, and liveGatewayCount repeats the scan; node count is small, so the saving is small but the fix is safe.

#### O122 — Add an index for the per-heartbeat expireProfiles scan
`packages/core/src/disks.ts:1277` · db-index · per-heartbeat · impact low (finder said low) · effort S · confirmed

- **Problem:** profileTasksForNode calls expireProfiles on every heartbeat of every node (line 734). expireProfiles runs a SELECT and then an UPDATE, both filtered on status IN (queued, running), created_at < cutoff and finished_at IS NULL. The only status index is volume_profiles_node_status_idx, which leads with node_id and is not used by these filters, so each call scans disk_profiles. The SELECT is also redundant with the UPDATE: it exists only to collect ids for #finish.
- **Fix:** Add an index on disk_profiles(status, created_at). Alternatively, skip the scan unless a cheap in-memory marker says a profile is outstanding, and merge the SELECT and UPDATE into one pass.
- **Verifier:** Correction: the table is volume_profiles (schema.ts:862-885), not disk_profiles. The per-heartbeat claim is loose: expireProfiles runs from profileTasksForNode (disks.ts:734), which is called from the desired-state builder (desired-state/releases.ts:115), not from the heartbeat itself. No status/created_at index exists; the SELECT only collects ids for #finish, so the redundancy point holds.

#### O123 — Rebuild the node-name map once per tick instead of per pool and per helper
`packages/core/src/pools.ts:825` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** Each failover tick calls pools.alerts (line 686), failoverTick (line 835, inside the per-pool loop) and expireRollouts (line 1372). Each one re-selects the whole nodes table to build an id-to-name map, and failoverTick repeats that for every pool. alerts() also reloads rows and members per pool. With DISK_POOLS on this is several redundant scans per 5 s tick.
- **Fix:** Build the names map once per tick, and pass it, or the nodes rows, into alerts, failoverTick and expireRollouts. Hoist the failoverTick names map out of the pool loop.
- **Verifier:** The node-name maps are at pools.ts:686 (alerts), 835 (inside the per-pool loop of failoverTick, only for pools with a pending target) and 1372 (expireRollouts). A fourth identical map at line 750 is not mentioned. The nodes table has only a few rows, so the saving is negligible at prod's size.

#### O124 — Cache enrolment and migration checks in the standby evidence path
`packages/core/src/control-plane-service.ts:508` · io · per-heartbeat · impact low (finder said low) · effort S · confirmed

- **Problem:** #evidence runs on every 10 s standby tick (control-standby.ts:249). For an unenrolled host, `this.#enrolment ?? readControlEnrolment` re-reads the enrolment file every time, because a null result is never cached (line 508). #migrationsApplied (line 569) also reads every yoal_migrations id on each call, and the config and master-key digests are recomputed each time.
- **Fix:** Cache the negative enrolment read with a short TTL, or re-read only after an enrolment change. Cache migrationsApplied once it returns true, since migrations do not un-apply within a process. Compute the master-key and config fingerprints once at start.
- **Verifier:** #evidence (control-plane-service.ts:508) re-reads the enrolment file on every standby tick whenever the cached value is null, so it is a missing-file read on an unenrolled host. #migrationsApplied (line 569) reads a small table each call. Caching migrationsApplied once true and the fingerprints at start is valid, but the cost is trivial.

#### O125 — Replace the 2s whole-list build poll with a single-build status read
`apps/control-plane/src/routes/(dashboard)/projects/[slug]/_components/ProjectLogs.svelte:94` · network · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** While a build is active, the project-build-status query refetches GET /builds?limit=20 every 2s (lines 81-94) and then picks out one build id client-side. Each tick moves 20 build rows over the wire to read one status field.
- **Fix:** Add or use a single-build GET endpoint, or drop the poll and take the status from the already-open log stream's status event. Otherwise lengthen the interval to 5s.
- **Verifier:** ProjectLogs.svelte:81-94 polls GET /builds?limit=20 every 2s while a build is active and then selects one id client-side. The poll is limited to active builds. The log stream (stream/+server.ts) already emits a status event for build sources, so dropping the poll or using that event would work, but the saving is small.

#### O126 — Virtualise DataTable body rows or cap them
`apps/control-plane/src/lib/components/yoal/DataTable.svelte:205` · frontend-render · per-page-load · impact medium (finder said high) · effort M · plausible

- **Problem:** The body renders every visible row with {#each visible as row (row.id)} and no virtualiser, even though @tanstack/svelte-virtual is already a dependency (used in JsonDocumentList). DataTable backs about 30 list pages (projects, deployments, email activity, runs, registry), so a list with thousands of rows creates thousands of DOM rows and cells on each filter or sort change.
- **Fix:** Render visible rows through createVirtualizer, as StudioGrid and JsonDocumentList already do, or add a 'show more' cap above a row-count threshold.
- **Verifier:** DataTable.svelte:205 does render every row in visible with no virtualizer (createVirtualizer is used in StudioGrid, JsonDocumentList, LogStream and JobSteps but not here), and 29 files use <DataTable>. Whether it matters depends on server-side paging of each list, which was not checked, so high impact is overstated for lists that are already capped.

#### O127 — Tick only running rows on the /activity list
`apps/control-plane/src/routes/(dashboard)/activity/+page.svelte:24` · frontend-render · per-tick · impact low (finder said medium) · effort S · confirmed

- **Problem:** useNow(1000) passes now={now.value} to every ActivityRow (line 150), so every row in the list re-derives its summary and time text each second. ActivityRow uses now for finished rows only in ago(finishedAt, now) (ActivityRow.svelte:129-131), which changes once a minute, and activitySummary only needs now for running rows' ETA. Finished rows re-render for no visible change.
- **Fix:** Give the 1 s tick only to running rows (for example a small RunningElapsed child with its own useNow), or set the page clock to 30 s and let running rows tick separately.
- **Verifier:** activity/+page.svelte:24 and :150 pass the 1 Hz now to every ActivityRow, and ActivityRow.svelte:129-131 uses now for finished rows only through ago(), which changes at minute granularity. The list is server-paged (data.next, 'Older' button), so the row count is bounded and the cost is small.

#### O128 — Coalesce the sidebar scroll-edge MutationObserver
`apps/control-plane/src/routes/(dashboard)/+layout.svelte:111` · frontend-render · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** scrollEdges observes the sidebar subtree for childList mutations and calls update() on each one. update() reads scrollTop, clientHeight and scrollHeight, which forces a synchronous layout, and runs for every badge, pin or count change in the nav. The result is a layout read per DOM mutation batch, even when the edges have not changed.
- **Fix:** Coalesce update() with requestAnimationFrame, and observe only when the nav's item list changes (for example on the groups prop), not the whole subtree.
- **Verifier:** The scrollEdges MutationObserver at +layout.svelte:111 uses childList with subtree, so it fires on inserted or removed nodes only. Count or text changes such as badges do not fire it, so the claim that every badge change triggers it is overstated. The update is a layout read per batch and is cheap.

#### O129 — Avoid rebuilding the whole pinned-page list on every DataTable visibility change
`apps/control-plane/src/lib/components/yoal/DataTable.svelte:150` · frontend-render · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** The $effect maps every visible row into a new array and calls onrows on each change of visible (lines 150-153). projects/+page.svelte:455-458 then assigns ordered and anchor, which re-runs the parent's derived work even when the order is unchanged, including while typing in the search box.
- **Fix:** Compare row ids with the previous emission and call onrows only when the order changes, or let the parent derive the order from search and sort state directly.
- **Verifier:** DataTable.svelte:150-153 calls onrows with a new array on every change of visible, and projects/+page.svelte:455-458 assigns ordered = next, which re-derives the parent's selectable and related state. The anchor = null assignment is a no-op when already null, so the real cost is the new array identity, and the cost is small.

#### O130 — Pull-request preview list polls every 3 s while any preview is active
`apps/control-plane/src/routes/(dashboard)/projects/[slug]/_components/PullRequestsPanel.svelte:43` · polling · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** While any preview is queued or building (builds can run for minutes), listPreviews is refetched every 3 s. Build status changes slowly, so most ticks return no change.
- **Fix:** Use 10 s while building and 30 s otherwise, or refresh on a build-activity event via inbox.refreshOn instead of polling.
- **Verifier:** The refetchInterval of 3 s while any preview is queued or building is at PullRequestsPanel.svelte:43, with 30 s otherwise. The claim is accurate, and the cost is one small list read per tick.

#### O131 — Gate the HA status 10 s refetch on an active controller
`apps/control-plane/src/routes/(dashboard)/settings/high-availability/+page.svelte:73` · polling · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** The HA page polls /api/v1/ha/status every 10 s whenever the page is open, regardless of whether a failover or controller is running. The sibling _StatusCards.svelte (line 28) already gates its interval on active, so the two pages disagree.
- **Fix:** Reuse the function form of refetchInterval from _StatusCards.svelte, returning 10 s only while the controller is active and false otherwise.
- **Verifier:** high-availability/+page.svelte:73 polls /api/v1/ha/status every 10 s unconditionally. The sibling _StatusCards.svelte:28 does not turn polling off: it uses 5 s when active and 30 s otherwise, so the suggested pattern should be adjusted to match.

#### O132 — Back off the identity health poll when the unit is healthy
`apps/agent/src/identity-bridge.ts:140` · polling · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** loop() calls tick() every 3 s forever on the identity node (intervalMs default at line 140). Each tick does a loopback GET /health to yoal-identity and a Zod parse of the response (health(), line 219-227), even when the unit is steady, running and on the right generation.
- **Fix:** Poll every 3 s only while starting or unhealthy, and every 10-15 s once the unit reports ready and its generation matches.
- **Verifier:** identity-bridge.ts:140 defaults the loop to 3000 ms, and tick() calls this.health() (GET /health) on every pass with no back-off when the unit is ready and on the right generation (:160-175, health() at :219-227). refreshSecrets is already throttled to 60 s by secretsIntervalMs, so the health GET is the only unthrottled part.

#### O133 — Back off the gateway bind retry instead of retrying every 2 s forever
`apps/agent/src/endpoints.ts:240` · polling · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** scheduleRetry() (lines 238-247) re-runs bindConsumer and listenProvider for every entry every BIND_RETRY_MS = 2 s, and the gateway bind is retried on each failure. On a node where the Podman bridge never comes up, this repeats listen attempts indefinitely, with the same fixed cadence.
- **Fix:** Use exponential backoff (2 s, doubling, capped at about 60 s) that resets on a successful bind, and retry only the entries that failed, not every consumer and provider.
- **Verifier:** BIND_RETRY_MS = 2_000 (endpoints.ts:87) is a fixed retry from scheduleRetry (:238-247), triggered only when a non-loopback listen fails. The claim slightly overstates the cost: bindConsumer skips addresses already in entry.servers (:218), so re-running it for bound consumers is a cheap no-op and the real repeated work is listen attempts on the failing addresses. Exponential back-off is still a valid fix.

#### O134 — Refresh only the starting cloud shells in the 350 ms watcher, not every workload
`apps/agent/src/agent/workloads.ts:88` · polling · per-tick · impact low (finder said medium) · effort S · confirmed

- **Problem:** watchStartingCloudShells calls this.workloads.refreshReports() every 350 ms for up to 20 s. refreshReports (runtime.ts:292) builds ids from all of this.reports.keys() and issues a statusBatch to systemd for every workload on the node, even though the loop only cares about the desired cloud shells.
- **Fix:** Give refreshReports an optional id subset (the desiredShells ids) and pass it from the watcher, so each 350 ms tick queries only the shells being watched.
- **Verifier:** watcher (workloads.ts:88) calls refreshReports() with no subset, and refreshReports (runtime.ts:291) builds ids from all this.reports keys. It already uses one statusBatch helper call, so the cost is one systemctl show over all units per 350 ms tick, bounded to the 20 s window while cloud shells start. That makes it rare and not per-tick idle cost; the subset fix is still valid because the per-id assignment logic in refreshReports is independent per id.

#### O135 — Stop the 10 s pool loop from issuing a helper round trip when nothing changed
`apps/agent/src/pools.ts:97` · polling · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** On any node with pools, poolLoop (agent/storage-loops.ts:48-58) calls reconcile every 10 s. When the apply is not due, reconcile sends helper.poolStatus over the root-helper IPC just to refresh status that the heartbeat already reads. Also, JSON.stringify(pools) reruns whenever the desired-state object identity changes.
- **Fix:** Fold pool status refresh into the heartbeat cadence (refresh only when a heartbeat is about to be sent), or lengthen the status-only poll to the heartbeat interval. Cache the status key by generation instead of re-serialising pools.
- **Verifier:** pools.ts:97 issues helper.poolStatus every 10 s from poolLoop whenever pools are non-empty and apply is not due. The JSON.stringify part is already cached by object identity (lastPoolsRef/lastPoolsKey, pools.ts:85-93), so the re-serialisation claim is only true when the array identity changes, not on every tick.

#### O136 — Re-check storage-admin global listings only when desired state changed or the full re-assert is due
`apps/agent/src/storage-admin.ts:702` · io · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** Every 60 s (STORAGE_RECONCILE_INTERVAL_MS) reconcileOne issues three unconditional admin calls per running instance: listBuckets (line 702), listUsers (line 944) and listCannedPolicies (line 988). This happens even when bucket and user signatures are cached and the FULL_REASSERT_MS window has not passed.
- **Fix:** Skip the three list calls when the cached signatures match and the last full reassert is recent. Keep them on the 15-minute full re-assert path, or on a change to desired state.
- **Verifier:** reconcileOne (storage-admin.ts:696-737) calls listBuckets (line 702) unconditionally on each 60 s reconcile pass, and reconcileUsers (line 939-) calls listUsers (944) and listCannedPolicies (988) with no signature gate. Only the per-user add is gated by cached signatures. The fix is sound if the full reassert and desired-state changes keep extras removal timely, since the detach path is driven by desired state.

#### O137 — Quarantine or ack spool segments that fail to parse
`apps/agent/src/telemetry-spool.ts:178` · io · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** take() skips a segment whose JSON fails to parse (#readSegment returns null, line 178 continues) but leaves it in this.segments. It is never acked, so every flush (about every 60 s) re-reads and re-parses that file, and it keeps counting toward report().queued until the size cap evicts it.
- **Fix:** In take(), remove a segment that fails to parse (or move it to a quarantine name) and drop it from this.segments, so a corrupt file is read at most once.
- **Verifier:** take() (telemetry-spool.ts:171-183) continues past a segment whose #readSegment returns null (line 178) and never removes it from this.segments, so the corrupt file is re-read on every flush and still counts in report().queued. Segment writes use temp-plus-rename, so corrupt files are rare, and #enforce eventually evicts the oldest segment, which bounds the waste.

#### O138 — Cache per-workload manifest and TLS marker lookups across status polls
`apps/helper/src/systemd.ts:1406` · storage-disk · per-heartbeat · impact low (finder said low) · effort S · confirmed

- **Problem:** statusBatch() calls readComposeManifest() for every id (ENOENT for every non-compose workload, at systemd.ts:1406-1408), and tls.ts:77-87 readDatabaseTlsState() does an exists() and a readFile() for each db_ id. The agent polls /v1/workloads/status on every heartbeat, so these filesystem reads repeat for every workload each time, although the answers change only on apply or remove.
- **Fix:** Keep an in-memory map of compose service lists and TLS state per workload id. Invalidate it in apply and remove, or let the status path use it only after a miss.
- **Verifier:** systemd.ts:3688 readComposeManifest per id and systemd.ts:3716 readDatabaseTlsState per db_ id are both in statusBatch. The H4 batching (IDLE-COST.md) already removed the systemctl spawns, so only a few stat/readFile syscalls per workload remain, which is cheap. Caching is valid but the gain is small.

#### O139 — Recompute decayed scores inside the cold-file sort comparator
`crates/yoal-pool/src/heat.rs:185` · cpu · per-tick · impact low (finder said medium) · effort S · confirmed

- **Problem:** heat::plan sorts the demotion candidates with a comparator that calls heat.score() twice per comparison. Each call does a HashMap lookup plus a powf. With a large fast tier (tens of thousands of files) and the fast tier above the high watermark, that is roughly n log n comparisons times two lookups and two powf, on every 60s mover pass.
- **Fix:** Precompute (rel, score, mtime) once per candidate into a Vec, then sort_by_key or sort_unstable_by on the cached f64 (use total_cmp). Lookups go from O(n log n) to O(n).
- **Verifier:** heat.rs:186-190 comparator calls heat.score() twice per comparison (HashMap lookup plus powf), and the sort only runs inside the fill > fast_high_watermark branch, so it is conditional. Line is 186, not 185; precomputing keys is a correct and safe fix.

#### O140 — Replace the fixed 500ms mover wakeup with a wait for the next real deadline
`crates/yoal-pool/src/main.rs:276` · cpu · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** The mover thread wakes every 500 ms forever, even on an idle pool with tiering every 60s and drains off. That is 2 wakeups per second of pure polling just to count ticks in waited/drain_waited. Each wakeup is tiny, but it keeps the process from idling on a box where idle CPU matters.
- **Fix:** Compute the next due time (min of the next tiering pass and the next drain pass, the drain pass only when draining()) and sleep or wait on a Condvar/channel with that timeout. Stop waking when draining() is false and tiering is far off, and use the stop flag as the wakeup for shutdown.
- **Verifier:** The mover loop at main.rs:277 sleeps 500 ms and wakes forever, including when not draining and tiering is far off; the cited line is 277, not 276. Each wakeup is tiny (two counter increments and a draining() check over branches), so impact is low; a condvar or deadline wait is a valid change but must keep the drain_every cadence and the stop-flag shutdown.

#### O141 — Replace seven separate 5 s control-plane timers with one dispatcher or idle short-circuits
`apps/control-plane/src/hooks.server.ts:216` · polling · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** hooks.server.ts registers about seven independent 5 s setInterval ticks (cron, flows, node drills, database members, failover drills, regions, log indexer, lines 216-301). Each one runs its own SQL pass even when nothing is due. Cron alone does fireDue, recover, two settleWaiting selects and startDue on every tick (packages/core/src/cron-service.ts:637-649, 981-988, 1014) on a box where most schedules never fire.
- **Fix:** Use one 5 s dispatcher that runs the ticks in sequence, and let each tick skip its queries when an in-memory next-due timestamp (the minimum next_run_at, the earliest lease expiry) is still in the future.
- **Verifier:** hooks.server.ts registers about eight 5 s setIntervals (cron 5 s tick at about 216-227, log drains, log indexer, flows, node drills, members, failover drills, regions) and cron.tick (cron-service.ts:637-649) runs fireDue, recover, settleWaiting (981-988) and startDue on each tick. Each is a small indexed query on an idle box. The in-memory next-due fix must handle schedule edits and multi-control-plane claims, and docs/IDLE-COST.md H5 already short-circuits cron.sweep, not the tick.

#### O142 — Replace the 2 s stat of the gateway state file with a file watch
`apps/ai-gateway/src/process.ts:129` · io · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** reloadTimer runs reload() every 2 s (line 129). reload() does a statSync on the state file (lines 101-103) and returns when the mtime is unchanged. It is a small cost, but it is a syscall and a timer wakeup every two seconds forever on a daemon that already has a SIGHUP path for explicit reloads.
- **Fix:** Use fs.watch on the state file's directory with a debounce, or stretch the poll to 10-15 s, since SIGHUP already forces an immediate reload.
- **Verifier:** setInterval(reload, 2_000) (process.ts:129) calls statSync on the state file (101-103) and returns when mtime is unchanged. SIGHUP already forces reload (lines 121-125). The cost is a stat syscall every 2 s, so low impact.

#### O143 — Read the compose manifest per workload on every status batch
`apps/helper/src/systemd.ts:3685` · storage-disk · per-heartbeat · impact low (finder said low) · effort S · confirmed

- **Problem:** statusBatch() calls readComposeManifest(id) for every workload id (line 3688), which reads a JSON file from disk (line 1405-1407). This runs on every heartbeat (runtime.ts refreshReports) and on the function scheduler's status reads. For the common non-compose workload the read fails with ENOENT, so the file-system round trip is wasted each time. A db_ workload also re-reads its TLS state file (3716).
- **Fix:** Record compose-or-not in the desired-state workload record the agent already sends, or memoize readComposeManifest by path and mtime in a Map that apply/remove invalidates. Non-compose workloads would then cost zero I/O.
- **Verifier:** systemd.ts:3688 calls readComposeManifest for every id in statusBatch, and it reads compose.json at 1405-1407 with ENOENT for non-compose workloads. That is a file read, not a spawn, and statusBatch runs on each heartbeat through runtime.ts:295. A memoized or recorded compose flag is a valid fix. The db_ TLS read at 3716 is confirmed too.

#### O144 — Reuse the identical podman inspect in the service health wait loop
`apps/builder/src/pipeline/executor.ts:330` · spawn · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** waitHealthy() polls every 2 s. For services without a healthCmd, it spawns `podman container inspect` for ok (line 331), then runs the identical command again as `running` (line 337) when not ok. With a healthCmd, it spawns `podman healthcheck run` plus an inspect each iteration. The duplicate is a second podman fork-exec per 2 s for the whole start-up window.
- **Fix:** Compute ok from the same inspect result, or drop the second check when hasHealthCmd is false. For healthCmd, reuse the inspect result when the healthcheck fails, rather than spawning another inspect.
- **Verifier:** executor.ts:330-340 runs a second identical podman container inspect when ok is false, so each 2 s poll during startup spawns two inspects. With a healthCmd there is one inspect per unhealthy poll, not a duplicate. The window is limited to start-up, and reusing the inspect for the healthCmd branch is not identical to the current check, so that part of the fix needs care.

#### O145 — Avoid the full-table nodes scan per draining node inside each drain tick
`packages/core/src/node-drain.ts:183` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** #evaluateDatabases runs once per draining node inside the failover tick (line 87-88) and does SELECT * FROM nodes to build nodesById each time. With D draining nodes that is D full scans per tick (every 5 s), each loading all JSON columns of every node.
- **Fix:** Build nodesById once per tick in tick() and pass it into #evaluateDatabases, and narrow the select to the columns the drain logic reads (id, name, status, region).
- **Verifier:** node-drain.ts:183 runs SELECT * FROM nodes inside #evaluateDatabases, which is called once per draining node in tick() (line 87-88). tick() returns early when no nodes are draining (line 77-80), so the cost is only paid during drains. Hoisting nodesById into tick() is valid.

#### O146 — Batch the events/ack and events/lease writes in one transaction
`packages/core/src/events.ts:495` · db-query · per-tick · impact low (finder said low) · effort S · confirmed

- **Problem:** ack() loops over up to 200 results, running a SELECT and then an UPDATE per result as separate autocommit statements (lines 495-514), and the route (routes/api/agent/[...path]/+server.ts:157-161) does not wrap it in a transaction. lease() likewise runs one UPDATE per leased row (line 485-490) outside a transaction and re-prepares the statement each call. Each autocommit is a separate WAL commit.
- **Fix:** Wrap ack() and lease() bodies in ctx.sqlite.transaction(...) so one call is one commit, and fold the per-result SELECT into one IN (...) query before the loop.
- **Verifier:** events.ts:474-485 lease() issues one UPDATE per leased row outside a transaction, and ack() (495-514) issues a SELECT and then an UPDATE per result as separate autocommits. Correction: ack()'s SELECT uses ctx.sqlite.query(), which bun:sqlite caches, so only lease()'s per-call prepare() is a real re-prepare. Wrapping both in a transaction is still valid, and the route's ack path is one request, so the transaction is safe.

#### O147 — Make the request-log overflow path O(1) per record
`apps/ai-gateway/src/request-log.ts:88` · cpu · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** Once the buffer is over maxBuffered (5,000, e.g. while the control plane is unreachable), every record() call loops over all buffers to find the fullest one, then calls records.shift() on a 5,000-element array. That is O(buffers) plus an O(n) memmove per incoming request, on the hot request path.
- **Fix:** Evict in bulk: when over the cap, drop back to 90% of maxBuffered in one pass, or track the fullest buffer incrementally. Use an index-based ring buffer instead of shift() so each eviction is O(1).
- **Verifier:** request-log.ts:88-100 does the fullest-buffer scan and records.shift() on every record() while over maxBuffered (5,000). This only happens while the buffer is backed up, for example when the control plane is unreachable, so it is not steady-state request-path cost. Bulk eviction or a ring buffer is a valid fix.
- **Also reported (xc-memory):** Request log scans every buffer and shifts arrays once over the cap (`apps/ai-gateway/src/request-log.ts:88`)

#### O148 — Stop copying the whole object body on every storage upload
`apps/cli/src/api.ts:3641` · memory · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** uploadObject passes body.slice().buffer, which duplicates the entire file in memory before the PUT. The caller in commands/storage-objects.ts:150 already holds the file as a Uint8Array.
- **Fix:** Pass body directly when it covers its whole ArrayBuffer (byteOffset 0 and byteLength equal to buffer.byteLength), or stream the file from disk with a file or stream body instead of readFile.
- **Verifier:** uploadObject at apps/cli/src/api.ts:3641 does body.slice().buffer, which copies the whole file. The caller at commands/storage-objects.ts:150 also does new Uint8Array(await readFile(file)), which copies a second time, so the fix should cover both. This is a one-off CLI command, not a hot path.
- **Also reported (cli-builder):** Stream storage object download and upload instead of buffering (`apps/cli/src/api.ts:3624`)

#### O149 — Bound the identity rate limiter's sweep cost
`apps/identity/src/http.ts:314` · cpu · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** allowAttempt() walks all of `attempts` (up to 10k keys) on every call once the map is over MAX_TRACKED_KEYS, because the sweep at lines 322-325 deletes only expired entries. During a flood of distinct keys (each login, OTP, signup and reset call passes a new address-scoped key) every request scans about 10k entries and nothing gets evicted.
- **Fix:** Evict from the head of the Map instead. Insertion order is last-touched order, so delete stale entries from the front until a live one is reached, or run the full sweep at most once per windowMs.
- **Verifier:** http.ts:324-326 full-sweeps once size exceeds 10k, deleting only expired entries, so under a flood of live distinct keys every call scans the map; head-eviction is valid because the Map is re-inserted on touch, but the reject branch (line 318) does not move the key, so the ordering invariant is only approximate.
- **Also reported (xc-memory):** Identity rate-limit map has no hard cap and rescans per call (`apps/identity/src/http.ts:324`)

#### O150 — Stop writing last-used on every API-key request
`packages/core/src/access-keys.ts:416` · storage-disk · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** verify() calls #touch() (lines 576-586) on every successful key use. #touch always issues an UPDATE access_keys with a WHERE last_used_at <= now-60s guard. SQLite still takes the write lock for a statement that matches zero rows, so each API request contends for the single writer. Sibling code avoids this by checking in JS first: access-policies.ts:415 and scim.ts:252.
- **Fix:** Read last_used_at (or keep a small in-memory map of keyId to last touch time) and only issue the UPDATE when the 60s interval has passed, as access-policies.ts:415 already does.
- **Verifier:** Corrected by hand: #touch already has a WHERE last_used_at <= now - TOUCH_INTERVAL_MS guard, so it writes no row on most requests; only the statement itself remains.

#### O151 — Metrics render cache scans the whole map on every miss once above 1000 entries
`packages/core/src/metrics-export.ts:165` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** #cached (metrics-export.ts:165) runs a full-map loop on every cache insert whenever size exceeds 1000. If all entries are still fresh the loop evicts nothing but still walks all 1000+ entries on each miss, so the cost is repeated per render for many orgs.
- **Fix:** Sweep expired entries on a timer or on a bounded interval (for example, at most once per cacheSeconds), or use an LRU with a fixed max size so no full scan is needed on the request path.
- **Verifier:** #cached (metrics-export.ts:165) walks the whole map on every insert once size exceeds 1000, and the loop evicts nothing when entries are fresh. The walk is bounded at about 1000 in-memory entries, so the cost is microseconds next to a render, and a periodic sweep is a cleanliness fix more than a measurable one.

#### O152 — Overview and resources polls list nodes twice per request
`apps/control-plane/src/routes/(dashboard)/overview/trend.server.ts:19` · db-query · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** The overview polls /overview/resources every 10 s (overview/+page.svelte:123). That route calls core.nodes.list (overview/resources/+server.ts:15), which builds full NodeViews with a certificate query and JSON parses. lastHourTrend then calls nodeResources.history (trend.server.ts:19), which calls this.ctx.nodes.list(principal) again (node-resources.ts:143). The resources page does the same (resources/+page.server.ts:29 and :33) every 30 s when live. Each poll therefore lists nodes and runs the certificate query twice.
- **Fix:** Let history() accept the already-listed nodes (or just id, name, status and cpus) from the caller, and have each route list nodes once and pass them down.
- **Verifier:** The overview resources route calls core.nodes.list (overview/resources/+server.ts:15), then lastHourTrend calls nodeResources.history (trend.server.ts:19), which calls this.ctx.nodes.list again (node-resources.ts:143). The resources page does the same double listing (+page.server.ts:29 and history at :33). The certificate-query detail was not verified. The fix is a signature change only and keeps behaviour.

#### O153 — Index replica rows by workload instead of filtering the whole list per workload
`packages/core/src/workloads/moves.ts:431` · cpu · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** balanceSnapshot loops over every active workload and runs replicaRows.filter(row => row.workloadId === workload.id) (line 431), which is O(workloads x replicas) over the full replica table. Line 429 also runs canHost (and so the port-claims scan in finding 2) for every workload against every candidate node.
- **Fix:** Group replicaRows into a Map keyed by workloadId once before the loop. Compute port claims per node once per snapshot rather than per workload.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/workloads/moves.ts:431 filters the full workload_replicas table per workload when MULTI_NODE_REPLICAS (default true) is on, but balanceSnapshot is only reached from the HA doctor preflight, rebalance preview/apply and the autoRebalance tick gated by an interval, so it is not per request; a Map grouped by workloadId is a safe fix.

#### O154 — Look up only the scaled app's node names in #result
`packages/core/src/scaling-service.ts:594` · db-query · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** #result loads the whole nodes table to map ids to names on every scale call, even when the result touches one or two nodes.
- **Fix:** Build the name map with inArray on the node ids that appear in added and removed.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/scaling-service.ts:594 loads the whole nodes table on each scale result, which happens only after an explicit scale action (line 224), so the waste is small and rare.

#### O155 — Avoid building explain chains and scanning every candidate grant on the hot allow path
`packages/contracts/src/iam/authorize.ts:214` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** authorize() pushes a GrantEvaluation object for every candidate grant into `chain` (lines 214-240) even when the first grant allows, and it always walks the whole list. It also runs the guardrail loop after that. can(), require() and filterAllowed() call this for each item, and only explain() and simulate() use the chain.
- **Fix:** Return on the first allowing grant (after guardrails) when no explain is requested, and build the chain only when a flag asks for it. Keep the explain output unchanged.
- **Verifier:** authorize.ts:214-240 pushes a GrantEvaluation for every candidate and never breaks on allow. The guardrail loop must still run after any allow (it beats allows), so an early return has to sit after that check. Decision.chain is consumed by explain/simulate and the CLI and MCP paths (apps/cli iam.ts:791, control-plane mcp/iam.ts:129), while can() and require() only read .allow.

#### O156 — Avoid a full rate-limit map scan on every call once it is large
`packages/core/src/user-pool-engine.ts:3563` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** Once requestWindow exceeds 10,000 keys and most entries are still inside the window, the sweep at lines 3563-3565 runs on every call and scans the whole map. Each entry also runs times.every(...), so the cost is O(keys × timestamps) per request, and it is worst during a sign-in or reset flood, when the cap is most likely to be hit.
- **Fix:** Sweep at most once per window (track a lastSweep timestamp), or evict the oldest keys by insertion order, which the Map already keeps, and stop at the first entry that is still fresh.
- **Verifier:** allowRequest (user-pool-engine.ts:3550-3567) runs the sweep whenever size exceeds 10,000 and iterates every key with times.every on each call. The Map is re-ordered by last successful push (delete plus set), so stopping at the first fresh entry is valid. Cost is real only during a flood of distinct keys.

#### O157 — Stop full-map expiry sweeps on every challenge issue
`packages/core/src/user-pool-engine.ts:4097` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** issuePasskeyChallenge (4097), issueOAuthState (3098) and issueMfaChallenge (4010-4011) each scan the whole Map on every issue to drop expired entries, then loop again to enforce the cap. That is O(n) per issuance with n up to 10,000. TTLs are fixed, so insertion order matches expiry order.
- **Fix:** Because insertion order is expiry order, sweep from the front of the Map and stop at the first unexpired entry, or run the sweep on a timer instead of on each issue. Keep the existing cap-eviction loop as it is.
- **Verifier:** issueOAuthState (user-pool-engine.ts:3096-3100), issueMfaChallenge (:4015-4018, not 4010-4011) and issuePasskeyChallenge (:4093-4097) each sweep the whole Map on every issue. TTLs are fixed for OAuth and MFA, and the passkey callers (:1800, :1902) do not pass expiresAt, so insertion order matches expiry order. At the 10,000 cap this is about 10k cheap iterations per issuance, which is low.

#### O158 — Load suppression state for the envelope in one query, not one query per recipient
`packages/core/src/email.ts:1391` · db-query · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** authorizeSend() receives isSuppressed as a callback (line 1483), and isSuppressed() (lines 1391-1401) issues a separate SELECT for every envelope recipient. sendBatch() (around line 1575-1590 region, see sendBatch) repeats this for each message, so one API call with many recipients makes many round trips to SQLite.
- **Fix:** Before authorizeSend, run a single SELECT address, expires_at FROM email_suppressions WHERE org_id IN (?, '*') AND address IN (…envelope) and pass a Set lookup as the callback.
- **Verifier:** isSuppressed() (email.ts:1391-1401) runs one PK-indexed SELECT per unique recipient because authorizeSend calls the callback in its loop (packages/contracts/src/email.ts:356). The loop is inside send() (email.ts:1479-1483) which sendBatch (email.ts:1563) calls per message; the cited 1575-1590 range is the sendBatch loop body, not the lookup. Recipients are capped at EMAIL_MAX_RECIPIENTS = 50, so the waste is small.

#### O159 — Batch preference lookups for org-wide notification fan-out
`packages/core/src/inbox/notifications.ts:559` · db-query · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** #deliver() calls preferences(person.userId) for each recipient. preferences() (lines 458-468) runs a SELECT, JSON.parse, and a zod safeParse per call. An org-audience notification can reach up to 500 members (MAX_RECIPIENTS, line 69), so one publish costs up to 500 queries and 500 schema parses.
- **Fix:** Load preferences for all recipients in one query (WHERE user_id IN (…)) before the loop, and optionally keep a small parsed-prefs cache invalidated when notification_preferences is written.
- **Verifier:** #deliver() (notifications.ts:553-559) calls preferences() per recipient, and recipients() is capped at MAX_RECIPIENTS = 500 (notifications.ts:69, 526, 538). The cost is only paid on notification publish, and typical orgs are far smaller than 500, so the impact is low except for large org-wide audiences. The batched load is a valid fix.

#### O160 — Avoid loading every email suppression row in stateForNode
`packages/core/src/email.ts:2187` · db-query · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** stateForNode() selects the entire email_suppressions table with no WHERE, filters expired rows in JS, then re-filters the array once per org (line 2220: suppressions.filter per orgId), which is O(orgs x suppressions). It runs each time the mail node pulls state.
- **Fix:** Push the expiry predicate into SQL (expires_at IS NULL OR expires_at > ?) and group suppressions by org_id in one pass with a Map.
- **Verifier:** stateForNode() (email.ts:2187) does select the whole email_suppressions table and filters per org (2220). But it runs only from the agent's email/state route (control-plane agent route), which the mail bridge calls only when the mail generation is behind (apps/agent/src/mail-bridge.ts:123 then pushState at :161), not on every pull. The path is rare, so the impact is low. Pushing expiry into SQL and grouping in one pass are valid.

#### O161 — Remove the non-indexable lower() filter on the recipient search
`packages/core/src/email.ts:1616` · db-index · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** The ?recipient= filter in listMessages applies lower(address) = ? to email_recipients. The index email_recipients_address_idx (org_id, address) cannot serve a lower() expression, so each filtered list scans every recipient row in the org.
- **Fix:** Store the address normalized at insert time (it is already normalized for suppressions) and compare on the plain column so the (org_id, address) index is used.
- **Verifier:** listMessages applies lower(address) = ? on email_recipients (email.ts:1616) and email_recipients_address_idx is on (org_id, address) (migration 0050), so the index is not usable for the lower() predicate. The suggested fix is not drop-in: recipient rows store the address as given (email.ts:1555 with authorizeSend's parsed.address, not lowercased), so normalising at insert changes the message-log display and needs a backfill. Only suppressions are normalised at insert (email.ts:1659-1663). A NOCASE collation on the index or a separate normalised column would avoid the behaviour change.

#### O162 — Compute reserved memory per node in SQL instead of loading all clusters and machines
`packages/core/src/kubernetes.ts:1533` · db-query · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** reservedByNode loads every non-deleted cluster into a Map and then every non-removed machine row into JS, and sums memory in memory. It is called on every capacity overview and placement pass (workloads/capacity.ts:225-233 and capacity-overview.ts:59), so the cost grows with machines × clusters for a single per-node sum.
- **Fix:** Use one grouped SQL query: SELECT m.node_id, SUM(c.memory_mb) FROM k8s_machines m JOIN k8s_clusters c ON c.id = m.cluster_id WHERE m.removed_at IS NULL AND c.deleted_at IS NULL AND c.status IN (...) GROUP BY m.node_id.
- **Verifier:** reservedByNode (kubernetes.ts:1533-1549) loads all live clusters and all non-removed machines into JS, and it is called from capacity-overview.ts:59 and workloads/capacity.ts:233. The proposed grouped SQL is valid but must keep the ACTIVE status filter (pending, starting, running, degraded), which the suggested IN (...) placeholder covers.

#### O163 — Stop components() from scanning all nodes and settings for a single-node response
`packages/core/src/kubernetes.ts:291` · db-query · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** requestComponent returns this.components(principal).find(...), which builds the view for every node. components() scans all machines, all nodes, and runs three settings queries plus two JSON parses per node (214-245). Settings are read by exact key, so the work is O(nodes) for a one-node answer.
- **Fix:** Build the view for the single node (factor the per-node mapping out of components() into a helper that takes a node row). Keep the full list for the admin page only.
- **Verifier:** requestComponent returns this.components(principal).find(...) at kubernetes.ts:291, and components() does per-node settings reads and JSON parses. This is only reached from the rare platform-admin install/remove POST, so the cost is trivial. The heavier per-request caller is kubernetesAreaVisible (lib/server/kubernetes.ts:53) for platform admins, which the claim does not mention.

#### O164 — Batch forge connection lookups in identity() for push fan-out
`packages/core/src/pipelines.ts:609` · db-query · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** repositoriesFor loads every pipeline repository of the org and calls git.identity per row. For non-GitHub URLs, forges/router.ts:51-58 calls forges.connectionFor (forges/service.ts:319), which runs rows(orgId), a full forge_connections SELECT (service.ts:155-157), for each candidate. A push webhook therefore issues N+1 queries, and the same happens for every row in the other identity loops.
- **Fix:** Load the org's forge connections once per webhook and match identities against that list, the way forges/service.ts linkResolver (line 340) already does, or compare the URL's identity to a precomputed map.
- **Verifier:** pipelines.ts:609-616 calls git.identity per row, and forges/router.ts:51-58 calls forges.connectionFor (service.ts:319) which runs rows(orgId) (service.ts:155) for non-GitHub URLs only; GitHub URLs return before the DB lookup, and the pipeline repository count per org is small, so this is a per-push N+1 of minor size.

#### O165 — Memoise the stored GitHub App config
`packages/core/src/github-app.ts:194` · db-query · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** stored() selects the settings row and JSON.parses the whole App config (including the sealed private key) on every call. configured() (line 227) and installationsFor (around line 578) call it on each repository link lookup. Those lookups are uncached per row at pipelines.ts:361, forges/router.ts:68, builds.ts:1095 and 1100, and pipeline-engine.ts:1458 (offersGithubToken, once per job).
- **Fix:** Cache the parsed StoredApp in memory and invalidate it in save() (line ~205). Or drop the configured() check in installationsFor, since orgInstallations already returns empty when nothing is linked.
- **Verifier:** github-app.ts:194-202 stored() selects and JSON-parses the settings row on every call, and installationsFor (line 593-594) calls configured() first, so the claim is accurate; the settings row is a single PK lookup, so the per-call cost is small.

#### O166 — Limit the cache lookup to one row per prefix in SQL
`packages/core/src/pipeline-engine.ts:1753` · db-query · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** lookupCache loads every ready pipeline_caches row for each scope (no LIMIT, full rows), sorts them in JavaScript, and then scans them for the exact key and each restore prefix. That is run for each cache step.
- **Fix:** Query by key with LIMIT 1 and, for restoreKeys, query each prefix with ORDER BY created_at DESC LIMIT 1 using the (repository_id, scope, key, version) index.
- **Verifier:** pipeline-engine.ts:1753-1790 loads all ready pipeline_caches rows per scope, sorts in JS, and then scans for key and prefixes; the existing pipeline_caches_key_idx (repository_id, scope, key, version) in schema.ts:3436 would serve an exact-key lookup, and the row count per repository is typically small, so the win is modest.

#### O167 — Avoid reparsing every workload spec in imagesInUse
`packages/core/src/registry.ts:1600` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** imagesInUse scans every workload's spec_json for the org (or all orgs when null) and JSON.parses each one. retentionPreview (line 1650) calls it once per repository, so previewing retention for N repositories parses the workload set N times. The prune path behaves the same way.
- **Fix:** Compute the Map once per prune or preview pass and reuse it per repository. Or query only the image field with json_extract in SQL and cache the result for a few seconds.
- **Verifier:** registry.ts:1600-1622 imagesInUse parses every workload spec_json for the org (or all orgs) per call, and retentionPreview (1642-1650) calls it once per repository. It is operator-triggered, not on any heartbeat or idle path. I only verified the preview caller, not the prune path. The Map-once fix is valid.

#### O168 — Remove the per-envelope Buffer copy in the Sentry ingest path
`packages/core/src/app-errors.ts:515` · memory · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** parseSentryEnvelope() calls Buffer.from(body), which copies the whole body (up to 1 MiB) on every envelope. ingest() also copies the store-endpoint body again with Buffer.from(input.body) before JSON.parse. Each accepted error event therefore allocates a full copy of its payload before any parsing.
- **Fix:** Wrap the view without copying: Buffer.from(body.buffer, body.byteOffset, body.byteLength). Parse the store payload from that view directly.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/app-errors.ts:515 Buffer.from(body) copies a Uint8Array, and line 1597 copies the store body again with Buffer.from(input.body); a Buffer.from(body.buffer, body.byteOffset, body.byteLength) view is safe because the parser only reads, and the cost is per accepted event of up to 1 MiB, so low.

#### O169 — Hash the API key once per request instead of twice
`apps/ai-gateway/src/auth.ts:69` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** authenticate() computes createHash('sha256') over the same token twice on every IAM-key request, once as hex (line 69) and once as base64url (line 70), and then does a lookup in both maps. Each request therefore pays two digest computations and two string encodings.
- **Fix:** Compute the digest once as a Buffer, derive the hex and base64url strings from it, and look up the base64url map only when the hex lookup misses (or only for hashScheme 'better-auth' keys).
- **Verifier:** auth.ts:69-71 computes two SHA-256 digests for every non-JWT token and does two map lookups. The b64url map is populated only for better-auth keys (auth.ts:39), so computing the base64url digest only on a hex miss is safe. Cost is microseconds per request.

#### O170 — Remove the other leftmost-prefix duplicate indexes
`packages/db/src/schema.ts:1953` · db-index · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** More single-column indexes are covered by a wider index on the same table: storage_instances_node_idx (schema.ts:1953) by storage_instances_node_port_idx (node_id, host_port); brokers_node_idx (schema.ts:2069) by brokers_node_port_idx (node_id, host_port); k8s_clusters_node_idx by k8s_clusters_node_api_port_idx; sso_providers_org_idx by sso_providers_org_issuer_idx; storage_keys_storage_idx by storage_keys_name_idx (storage_id, name). Each adds write cost to the heartbeat-adjacent and provisioning writes for no read benefit.
- **Fix:** Drop these redundant indexes in one migration and mirror the change in schema.ts. Before dropping, confirm with EXPLAIN QUERY PLAN that the wider indexes serve the same lookups.
- **Verifier:** All five wider indexes exist as UNIQUE indexes (storage_instances_node_port_idx, brokers_node_port_idx, k8s_clusters_node_api_port_idx, sso_providers_org_issuer_idx, storage_keys_name_idx) and cover the single-column indexes named at schema.ts:1953, 2069, 3588, sso_providers_org_idx and storage_keys_storage_idx, so the duplicates are redundant write cost.

#### O171 — Skip the owner second-factor lookup once the session already proved a factor
`apps/control-plane/src/hooks.server.ts:476` · db-query · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** For every owner or require-2FA request, `userHasSecondFactor` runs two SELECTs (user.twoFactorEnabled and a passkey count) before `secondFactorState` is called, even when `session.secondFactor` is already set. `secondFactorState` returns 'satisfied' on a set sessionFactor without reading hasFactor, so in steady state these two queries are wasted on every dashboard request.
- **Fix:** Evaluate hasFactor lazily: return early when `session.session.secondFactor` is set, or pass a thunk into secondFactorState so userHasSecondFactor only runs when sessionFactor is empty. The same reorder applies to userIsOwner in lib/server/auth.ts:411 and 469, which runs before the sessionFactor check.
- **Verifier:** hooks.server.ts:476 evaluates userHasSecondFactor eagerly, but it is one statement with two scalar subqueries (not two SELECTs) and runs only when requiresSecondFactor is true (owners or require_2fa orgs). secondFactorState returns 'satisfied' on a set sessionFactor without reading hasFactor, so the reorder is behaviour-neutral. The same applies to userIsOwner at auth.ts:411 and 469, which runs before the sessionFactor check; that is one membership lookup.

#### O172 — Cache org auth policy reads, which currently run a SELECT * and three JSON parses on every call
`packages/core/src/iam/auth-policy.ts:406` · db-query · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** AuthPolicyService.forOrg does `SELECT *` on org_auth_policies and rowToPolicy (line 374) JSON-parses three columns on every call, with no cache. A single authenticated request reaches it at least twice (hooks.server.ts:438, and per membership in sso-enforcement.ts:84, plus isBreakGlassOwner at :53). Policy changes only on explicit writes.
- **Fix:** Add a per-process cache keyed by orgId with a short TTL, as org-lifecycle.ts:85-93 already does for org status, and invalidate it in update() (auth-policy.ts:424). Optionally prepare the statement once.
- **Verifier:** packages/core/src/iam/auth-policy.ts forOrg (around line 406) runs SELECT * with no cache, and rowToPolicy parses three small JSON columns on each call. There are about 17 forOrg call sites. The org-lifecycle.ts status cache is a valid precedent. The cost is in-process bun:sqlite work on a single-row primary-key read, so the impact is small, not medium.

#### O173 — Pre-check Content-Length in readBoundedText so small bodies take a single-copy path
`apps/control-plane/src/lib/server/bounded-body.ts:7` · memory · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** readBoundedText streams every chunk into an array, concatenates into a second Uint8Array, then decodes, which is two copies of the whole body. The kubernetes-ingest route (routes/api/v1/kubernetes-ingest/[clusterId]/+server.ts:16) runs it on every log batch, up to 8 MB each. prober-report.ts:36-37 already does a Content-Length pre-check that this helper lacks.
- **Fix:** When Content-Length is present and within the limit, call request.text() directly (one copy), and keep the chunked loop only for unknown-length bodies. Pre-reject a declared length over the limit before reading.
- **Verifier:** bounded-body.ts:7-29 does hold chunks plus a concatenated copy plus a TextDecoder pass, and kubernetes-ingest runs it on up to 8 MB batches. prober-report.ts:36-37 does pre-check Content-Length, but still calls readBoundedText. The proposed fix (request.text() when Content-Length fits) would drop the byte cap for absent or lying Content-Length, which the helper's own comment says must stay enforced. A safe fix is to preallocate a buffer of the declared size and write chunks into it while still enforcing the running total, which is one copy.

#### O174 — Fold principal's membership and platform-admin lookups into one query
`apps/control-plane/src/lib/server/principal.ts:71` · db-query · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** principalFromSession calls membershipRoleIn (for activeOrganizationId) and then isPlatformAdminUser (a separate `SELECT role FROM user`). Both read rows that are already hot, so each authenticated request makes two separate round-trips to get what one join could return.
- **Fix:** Use one query that joins user and member on (userId, organizationId) and returns the member role and the user's admin flag together. Pass the result into buildPrincipal.
- **Verifier:** principal.ts:71 calls isPlatformAdminUser (packages/core/src/orgs.ts:155, a separate SELECT role FROM user) after membershipRoleIn, as described. Both are in-process primary-key reads. A join only helps the activeOrganizationId path, since membershipFrom also has the orgId and resolveMembership paths. isPlatformAdminUser is also called at principal.ts:220 and :271, which the fix would need to cover.

#### O175 — Cache provider JSON Schema per tool instead of re-converting on every tool-list change
`apps/control-plane/src/lib/server/assistant/tools.ts:185` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** providerTools() runs z.toJSONSchema for every offered tool. It is called at the start of each turn (orchestrator.ts:118) and again each time a deferred-tool search changes the offered set (orchestrator.ts:129), so one turn that loads tools several times re-converts the whole loaded catalog each time.
- **Fix:** Memoise the converted ProviderTool per AssistantTool object (a WeakMap keyed by the tool, or a JSON schema field computed once in assistantTools()). Then providerTools() only maps cached entries.
- **Verifier:** providerTools() (tools.ts:185) runs jsonSchema(z.toJSONSchema) for every offered tool. It is called at turn start (orchestrator.ts:118) and again when toolbox.version changes (orchestrator.ts:129). Per-tool memoisation is valid and cheap. The bigger per-turn cost is the catalog rebuild in [2], which this fix does not address.

#### O176 — Filter active flow runs in SQL instead of reading 200 rows and dropping terminal ones in memory
`apps/control-plane/src/lib/server/assistant/flow-tools.ts:310` · db-query · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** For status 'active' the list tool asks core.flows.list for limit 200 and then drops terminal runs in JS (.filter then .slice(0, limit)). Most finished history is read and thrown away on each call.
- **Fix:** Add a non-terminal status filter (or a status IN (...) list) to the flows list query, so the database returns at most `limit` active rows, then drop the in-memory filter.
- **Verifier:** flow-tools.ts:316-319 reads limit 200 for active and filters terminal runs in JS. core.flows.list (flows/service.ts:423) accepts only a single-value status equality, so a non-terminal filter needs a small service change, not just a SQL tweak. ORDER BY created_at DESC means the 200 rows can be mostly terminal. The fix is valid but requires touching packages/core.

#### O177 — Build an org-wide project Set on every telemetry metrics query
`apps/control-plane/src/lib/server/mcp/observability.ts:64` · db-query · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** Each metrics call loads every project in the org (includeDeleted: true) to build a Set used to filter telemetry points, even when the caller passed a single project, so the cost grows with the org's project count on every call.
- **Fix:** Pass the org scope into core.ctx.telemetry.query (or filter by project id with a single membership check) instead of materialising the whole project list. When `project` is set, only that project's id needs checking.
- **Verifier:** observability.ts:64-65 builds orgProjects from core.projects.list(includeDeleted: true) on every get_metrics call, even when project is set. When project is given, projectId already restricts the query and requireRow has checked membership, so the Set check is redundant and can be skipped. The no-project case still needs an org scope, and telemetry.query takes no org parameter, so the suggestion to pass org scope into telemetry.query needs a service change.

#### O178 — Stop rescanning the whole cloud-shell transcript with a regex on every SSE chunk
`apps/control-plane/src/lib/server/assistant/cloud-shell-tool.ts:213` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** Each SSE data block runs end.test(transcript) over the whole captured transcript (up to 256 KiB), so a chatty command costs O(chunks x transcript length) regex work inside the request.
- **Fix:** Test only a tail window (the last ~64 chars plus the new bytes) for the end marker, or track the marker position incrementally. Keep the full parse for the final result only.
- **Verifier:** cloud-shell-tool.ts:213 runs end.test(transcript) over the accumulated transcript (capped at MAX_CAPTURE = 256 KiB) on every SSE data block. The cost is bounded and only paid inside one shell run, so it is low. A tail-window test is correct, but the marker can straddle the window boundary, so the window must include at least marker length bytes of overlap.

#### O179 — Fixed 2-second polling for cloud shell start-up with no backoff
`apps/control-plane/src/lib/server/assistant/cloud-shell-tool.ts:171` · polling · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** ensureRunning calls deps.shells.state() and sleeps a fixed 2 s for up to 120 s while a stopped shell starts (first start downloads its image). That is about 60 state reads per cold start, when a few are enough at the start of the wait.
- **Fix:** Back off the poll interval (for example 500 ms doubling to 4 s), or subscribe to the shell status change instead of polling it.
- **Verifier:** ensureRunning (cloud-shell-tool.ts:159-171) polls deps.shells.state at a fixed POLL_MS = 2000 (line 52) until START_WAIT_MS = 120000 (line 51), which is about 60 reads per cold start. The reads are cheap and the path is rare (cold start only), so backoff is a reasonable but minor change.

#### O180 — Walk every candidate element with layout and style reads before the target cap
`apps/control-plane/src/lib/assistant/page-context.ts:58` · frontend-render · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** collectPageContext() runs add() over all buttons, links and inputs in the DOM, and visible() calls getBoundingClientRect and getComputedStyle (forcing layout) for each candidate that is not already seen, until 120 targets are collected. The cssPath() sibling scan also runs per target. This runs on every assistant send.
- **Fix:** Check the cheap conditions first (empty label, closest('#yoal-assistant'), target count), and call visible() only for candidates that pass. Batch the layout reads, or drop the sibling scan by using a precomputed nth-of-type index per parent.
- **Verifier:** page-context.ts:62-68 calls visible() (getBoundingClientRect and getComputedStyle) before the empty-label check, and cssPath runs per accepted target. Reordering the cheap checks first is valid. The scan is capped at MAX_TARGETS = 120 and only runs on assistant send, so the cost is small.

#### O181 — Check workflow files in parallel instead of one await at a time
`packages/core/src/pipelines.ts:440` · network · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** checkWorkflows reads up to 100 workflow files with a sequential for-await loop over git.readPath, so each file costs a full provider round trip in series. Latency grows linearly with the number of workflow files.
- **Fix:** Use Promise.all over the entries with a small concurrency cap (for example 8 at a time), keeping the per-file try/catch so one failure does not fail the others. Preserve the output order.
- **Verifier:** pipelines.ts:440 is a sequential for-await over up to 100 entries, each calling git.readPath. The loop is only reached from user-initiated checks (settings page at +page.server.ts:63, REST check route, MCP), not on page load or a tick, so the waste is user-perceived latency. A concurrency cap is also needed to avoid provider rate limits, and the output order must be preserved.

#### O182 — Build the environment-to-secrets index once instead of filtering per environment
`packages/core/src/pipelines.ts:1308` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** listEnvironments loads every secret row of the repository, then for each environment runs secrets.filter(...), which is O(environments x secrets). setEnvironment (line 1344) then calls listEnvironments again just to return one row, so the whole list is rebuilt on every write.
- **Fix:** Group the secret names into a Map keyed by environment in one pass. In setEnvironment, build and return the single upserted row directly instead of re-listing all environments.
- **Verifier:** pipelines.ts:1308-1322 calls secrets.filter per environment (O(envs x secrets)), and setEnvironment (line 1344) re-runs listEnvironments and then .find, so each write rebuilds the whole list. The fix is valid. Sizes are small, so low.

#### O183 — Dismiss a notice without evaluating every notice provider
`apps/control-plane/src/routes/api/v1/notices/[id]/+server.ts:22` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** POST /notices/:id calls core.inbox.notices.forPrincipal(principal), which runs every registered NoticeProvider in parallel and reads dismissal receipts, just to find one notice and check its dismissible flag.
- **Fix:** Look up the single provider for the requested id, or expose a static dismissible flag per notice id, and evaluate only that one. Keep the existing conflict check.
- **Verifier:** notices/[id]/+server.ts:22 calls core.inbox.notices.forPrincipal, which runs every provider in parallel and reads receipts (inbox/notices.ts:31-50). The path is click-driven and cold, so the waste is negligible. The suggested static dismissible flag would change behaviour: dismissible is computed per reader by the provider, and when the condition has cleared the notice is absent and the conflict check is skipped. Not worth changing for the cost saved.

#### O184 — Count releases without sorting the whole list on every metrics scrape
`apps/agent/src/agent/metrics.ts:15` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** Each /metrics scrape calls this.releases.listReleases().length (line 15). listReleases (releases.ts:622-627) builds an array of every release, then sorts it with localeCompare just to take the length.
- **Fix:** Add a releases.count() that returns this.sizes.size, and use it here.
- **Verifier:** metrics.ts:15 calls this.releases.listReleases().length, and listReleases (releases.ts:622-627) returns [] when !this.ready, otherwise builds and sorts the full list with localeCompare. The suggested count() must preserve the !ready guard (return 0 when not ready), or it changes the metric. The scrape runs only on Prometheus pulls, so the saving is small.

#### O185 — Avoid scanning every /proc environ on each shell termination
`apps/helper/src/container-console.ts:589` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** killTagged() calls readdirSync on /proc and then readFileSync on every pid's environ, blocking the event loop. It runs once in reap() (line 567) and up to twice in terminate() (SIGHUP, then SIGKILL after a 2 s wait). Each closed shell therefore costs up to three full host-wide scans.
- **Fix:** Use the exec's cgroup (cgroupRoot is already injected) to find its processes, or read environ with async fs and run one scan per termination instead of two. Reading /proc/<pid>/environ also needs a cheap prefilter, such as checking the size first.
- **Verifier:** container-console.ts:589-606 killTagged does readdirSync on /proc plus readFileSync of every environ, synchronously. A normal close gives three scans: terminate's SIGHUP (578), terminate's SIGKILL (582), and reap's SIGKILL via the pty exit handler (401 to 567). Cost is per shell close, not per tick, so low.

#### O186 — Skip the full-node cache prune on every build finalize
`apps/builder/src/cache.ts:476` · io · per-deploy · impact medium (finder said high) · effort M · confirmed

- **Problem:** finalize() (line 364) always calls pruneGlobal, which readdirs every project and scope, reads meta.json for every cache entry on the node, and falls back to a full lstat tree walk (scanAndSanitize) for any entry without a size in meta. This runs even when the node total is already under maxTotalCacheBytes, so cost grows with the total number of cached entries on every job.
- **Fix:** Keep a node-wide total (or a small index file) updated incrementally at finalize, and only walk the tree when the recorded total exceeds the cap. At minimum, compare this entry's size against remaining headroom before the full scan, and skip the walk entirely when the total is known to be under the cap.
- **Verifier:** finalize() at apps/builder/src/cache.ts:476 calls pruneGlobal unconditionally, which readdirs every project/scope/entry and reads each meta.json before comparing to the cap. The lstat tree walk is only a fallback for entries lacking sizeBytes, which finalize itself writes, so the 'walks the tree every time' part is overstated. The cost is per finalize and scales with the cache entry count on the node, not with idle time.

#### O187 — Deflate CLI deploy archives in parallel instead of synchronously
`apps/cli/src/zip.ts:273` · cpu · per-deploy · impact medium (finder said high) · effort M · confirmed

- **Problem:** buildZip calls deflateRawSync for every non-stored file one after another on the main thread, so a site near the 500 MiB artifact limit is compressed on a single core while the event loop is blocked. The same code in apps/builder/src/zip.ts already does this with async deflate at concurrency 16.
- **Fix:** Port the builder's worker-pool pattern: run promisified deflateRaw with bounded concurrency (about 16) and write results into a preallocated output buffer.
- **Verifier:** apps/cli/src/zip.ts:273 uses deflateRawSync serially in buildZip, blocking the event loop, while apps/builder/src/zip.ts already uses promisified deflateRaw at concurrency 16. This runs on the developer's machine during deploy, not on prod, so impact is CPU on the CLI user's side.

#### O188 — Write the builder zip into one buffer without retaining every payload
`apps/builder/src/zip.ts:147` · memory · per-deploy · impact medium (finder said medium) · effort M · confirmed

- **Problem:** zipDirectory keeps each file's payload in prepared[], then copies them all into a new Buffer.allocUnsafe(totalSize). The Builder holds roughly twice the artifact size at peak, and the artifact limit is large.
- **Fix:** Stream entries to the upload body in order (for example, a ReadableStream that writes the local headers and payloads, then the central directory), or at least write each payload into the output as it is ready so the duplicate is avoided.
- **Verifier:** zipDirectory keeps every payload in prepared[] and then copies them into Buffer.allocUnsafe(totalSize) (apps/builder/src/zip.ts:~147-180), so peak is about 2x the compressed artifact per deploy on the builder node. The fix of streaming, or writing each payload as it is ready, is valid.

#### O189 — Cache the derived SigV4 signing key per day
`packages/function-bindings/src/r2.js:953` · cpu · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** Every R2 S3 request calls signingKeyFor(), which runs four HMAC steps. hmac() calls crypto.subtle.importKey() each time, so a single R2 op does five importKey+sign rounds. Four of those depend only on secret, date and region and never change within a day.
- **Fix:** Memoise the derived CryptoKey in a module-level Map keyed by secret+dateStamp+region (keep only the current day). Each request then does one HMAC on stringToSign with a cached key.
- **Verifier:** r2.js:943 calls signingKeyFor() on every S3 request, which runs four hmac() calls, each doing importKey (r2.js:953-961); caching the derived key per secret/date/region is valid, but HMAC importKey is cheap, so the saving is small.

#### O190 — Cache the parsed JWKS and imported CryptoKey in Auth.verify
`packages/function-bindings/src/auth.js:50` · cpu · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** Every verify() call runs JSON.parse(this.env.AUTH_JWKS) (line 71) and crypto.subtle.importKey('jwk', ...) (line 50) for the matched key. The JWKS only changes when the binding env changes, so the parse and ECDSA key import are repeated for every authenticated request.
- **Fix:** Memoise the parsed JWKS on the string value, and cache the imported CryptoKey per kid in a module-level Map. Re-derive only when the AUTH_JWKS string changes.
- **Verifier:** auth.js:71 runs JSON.parse(this.env.AUTH_JWKS) and auth.js:50 runs importKey('jwk') on every verify(); caching is safe if the cache is keyed on the AUTH_JWKS string and kid, since the key set can change on rotation. The per-call cost is small.

#### O191 — Limit concurrency of the per-object HEAD fan-out in R2 list
`packages/function-bindings/src/r2.js:483` · network · per-request · impact low (finder said medium) · effort S · confirmed

- **Problem:** When a list call asks for httpMetadata or customMetadata, listObjects issues one HEAD per returned object inside an unbounded Promise.all. With the effective limit of MAX_INCLUDE_KEYS = 100 (line 41), one list fires up to 100 concurrent S3 requests with no cap.
- **Fix:** Run the HEADs through a small worker pool (about 8 concurrent) so one list cannot open 100 sockets at once, and skip HEADs for objects whose metadata is already known.
- **Verifier:** r2.js:483 Promise.all runs one HEAD per object with no cap, up to MAX_INCLUDE_KEYS=100 (r2.js:41), but only when httpMetadata or customMetadata is requested; the suggested skip-HEAD-when-known has no basis, because the ListObjectsV2 rows carry no metadata (listObjects builds empty objects at lines 452-462).

#### O192 — Batch the KV bulkGet storage reads
`packages/function-bindings/src/kv.js:327` · db-query · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** bulkGet() awaits readEntry(storage, key) once per key in a loop (up to MAX_BULK_GET_KEYS = 100 awaits, one Durable Object storage round trip each), where a single batched read would do.
- **Fix:** Call this.state.storage.get(keys) once with the validated key array, then apply the expiry check and deletions to the returned Map.
- **Verifier:** kv.js:327 awaits readEntry per key, and readEntry (kv.js:153) does storage.get plus an expiry delete; a single storage.get(keys) (100 keys is under the DO 128-key limit) is valid, but validation must stay before any read and expired-key deletes must be batched too.

#### O193 — Encode tail batches without per-event re-encoding
`packages/function-bindings/src/tail.js:196` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** encodeBatch() runs ENCODER.encode(json) on every event just to measure its byte length (line 199 via byteLength, line 226), allocating a full copy per event. It then JSON.stringifies the whole envelope again at the end, so each event is serialised and copied twice.
- **Fix:** Measure with a cheap upper bound (string length x 3) or one Buffer.byteLength over the joined string, and build the final body from the already-serialised event strings without a second pass.
- **Verifier:** tail.js:199 and 226 do ENCODER.encode per event just to measure bytes, which is a real per-event allocation; but the second claim is wrong: the final body (tail.js ~line 206) is a template over already-serialised event strings, not a JSON.stringify of the whole envelope.

#### O194 — Publish queue messages without awaiting each JetStream ack
`packages/function-bindings/src/queue.js:233` · network · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** store() awaits publishToQueue() for each message in turn, so a batch of N messages costs N sequential JetStream ack round trips before the reply.
- **Fix:** Issue the publishes on the one connection in order without awaiting each ack, then await Promise.all over the ack promises. Confirm that stream order is kept before changing it.
- **Verifier:** queue.js:234-235 awaits publishToQueue (nats.js:499, a connection.request per message) in a for loop, so N messages cost N sequential acks; pipelining keeps order on one connection, but a failure mid-batch would leave later messages stored, which differs from today's stop-at-first-failure.

#### O195 — Avoid zeroing and allocating a fresh buffer on every daemon-I/O read
`crates/yoal-pool/src/fs.rs:1000` · memory · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** On the non-direct daemon-I/O read path, read() allocates vec![0u8; size] for every request and zero-fills it, then copies it into the reply. The O_DIRECT branch (line 994) also uses AlignedBuf::zeroed(size) per read. This only runs when passthrough is off or FOPEN_DIRECT_IO is in use, but each read then costs a zeroed heap allocation of up to the kernel's max read size.
- **Fix:** Reuse a per-handle or per-thread scratch buffer (thread_local Vec<u8> grown as needed) for reads, or read into the reply buffer directly, and skip zeroing with spare-capacity reads. For the aligned path, keep a pooled AlignedBuf and avoid the zeroing alloc_zeroed does.
- **Verifier:** fs.rs:994 AlignedBuf::zeroed per O_DIRECT read and fs.rs:1000 vec![0u8; size] per non-direct read are both there, and the non-direct path runs only when passthrough is off or FOPEN_DIRECT_IO is set. The zeroing cost is overstated: vec![0u8; n] compiles to alloc_zeroed (calloc), which is lazily zeroed for large sizes, while AlignedBuf::zeroed uses aligned alloc_zeroed and does zero. The per-read allocation remains the real cost.

#### O196 — Avoid a dirty-range sum and sort on every write for sync replicas
`crates/yoal-pool/src/fs.rs:379` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** On sync-replicated pools, every write() calls add_range, which retains over all dirty ranges, pushes, and sort_unstable()s the vector, then sums all range lengths (fs.rs:1052) to test the 8 MiB early-ship threshold. For random-offset writes the ranges do not merge, so up to about 2048 ranges (8 MiB / 4 KiB) are re-sorted and re-summed on each 4 KiB write before the early ship.
- **Fix:** Keep a running dirty_bytes counter on Handle, updated in add_range, and only sort when inserting (use a BTreeMap keyed by offset, or insert in place with binary search). That makes the per-write check O(log n) instead of O(n log n) with a full sum.
- **Verifier:** fs.rs:379-396 add_range does retain, push and sort_unstable on every write when pool.log is set, and fs.rs:1052 sums all range lengths on every write. EARLY_SHIP_BYTES is 8 MiB (fs.rs:32), so the vector is bounded near 2048 ranges and is reset after each early ship; the cost is O(n log n) per 4 KiB write with n up to about 2k, which is small. Running counter is a valid micro-optimisation.

#### O197 — Encode rasterised PDF pages as JPEG or at lower scale
`docker/yoal-tasks/server.py:227` · cpu · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** Every page is rendered at the caller's scale (2.0 by default) and then PNG-encoded and base64'd into the JSON response. PNG encoding of 2x page rasters is CPU-heavy and inflates the payload roughly 33% over the raw bytes.
- **Fix:** Offer a JPEG (quality ~85) or WebP output path when the caller only needs the image for OCR or preview, and keep PNG for callers that ask for it. Consider a default scale of 1.5 for preview requests.
- **Verifier:** docker/yoal-tasks/server.py:219-235 renders each page at the caller's scale (default 2.0 at line 219), PNG-encodes it and base64s it, so the cost and ~33% payload inflation are real; it is per-request on an on-demand endpoint, and the JPEG/lower-scale fix is an opt-in API change.

#### O198 — Bound the COUNT(*) over the whole hot-tail UNION on live-tail catch-up
`packages/core/src/log-store/sqlite-store.ts:553` · db-query · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** tailCatchUp() runs the full UNION ALL once with LIMIT and then again as SELECT COUNT(*) over the same union when options.count is set (553). The log explorer passes count: true on every resume and afterPage catch-up (log-explorer.ts:532 and 544), so each reconnect counts every matching hot-tail row in the seq range, not just the limit window.
- **Fix:** Count with LIMIT limit+1 (or a capped count subquery) and report the difference only when it matters, or derive the dropped count from the seq range instead of a full count.
- **Verifier:** sqlite-store.ts:553-556 runs the full UNION as COUNT(*) when options.count is set, and log-explorer.ts:532 and 544 pass count: true. The count feeds the dropped value (log-explorer.ts:534 and 546), which the UI reports. Capping the count at LIMIT+1 would change that reported number, so the fix is a behaviour change that needs a decision, not a pure optimisation.

#### O199 — Non-streaming media answers are fully buffered before return
`apps/ai-gateway/src/providers.ts:145` · memory · per-request · impact low (finder said low) · effort S · confirmed

- **Problem:** The /v1/audio/speech path reads the whole upstream audio into a Uint8Array with arrayBuffer() before returning it, and server.ts:2126 and server.ts:1976 do the same for audio and redact responses. Large TTS output therefore costs a full in-memory copy per request, with no streaming.
- **Fix:** Return upstreamRes.body directly with the upstream headers. Buffer only where a response must be inspected or cached (as the cache path at server.ts:881 needs).
- **Verifier:** apps/ai-gateway/src/providers.ts:145-147 buffers the /v1/audio/speech upstream audio with arrayBuffer() before returning it, and server.ts:1976-1978 and 2126-2127 do the same for redact and speech; the usage fields come from headers available before the body, so streaming is feasible, but TTS payloads are modest and the cost is a per-request copy, so low.

#### O200 — Move the expiry UPDATE out of the list read path and bound the request list
`packages/core/src/iam/governance.ts:669` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** #listRequests() calls #expireStale() (line 670, UPDATE at lines 1643-1649) on every list read, so a read takes a write transaction. It then returns every access_request for the org with no LIMIT (lines 673-680). The daily sweep already calls expireStaleRequests().
- **Fix:** Drop the per-read UPDATE and rely on the daily expireStaleRequests sweep, or run it only when a cheap indexed check finds stale pending rows. Add a LIMIT or pagination to the list query.
- **Verifier:** #listRequests calls #expireStale (governance.ts:670) and that UPDATE runs even when zero rows match. The query at 673-680 has no LIMIT. The daily expireStaleRequests backstop already exists (maintenance.ts:454), so the per-read UPDATE is redundant.
- **Also reported (cp-dash-settings):** Access-request list is unbounded and does a write on every read (`packages/core/src/iam/governance.ts:669`)

#### O201 — Avoid rescanning all org alert rules on every notices refresh
`packages/core/src/alerts.ts:1822` · cpu · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** recommendations() runs inside the alerts-recommended notice provider, which forPrincipal calls for every dashboard layout load, inbox snapshot and stream refresh. Each call loads spec_json for all of the org's alert rules and runs a projects-times-rules includes() scan to find which projects are already covered.
- **Fix:** Build the set of referenced project ids once per call with one pass over the rules, or cache the offer list per org keyed on the alert_rules and projects versions so only changes recompute it.
- **Verifier:** recommendations() (alerts.ts:1808-1830) loads spec_json for all org rules and runs a projects-times-rules includes() scan on every notices refresh for editors. It returns early only when no live project lacks a recommendation row, so the cost applies whenever an unanswered live project exists. The per-call cost is small, so it is low.
- **Also reported (xc-sqlite):** Compute recommendations with a set lookup, not a per-project string scan of all rules (`packages/core/src/alerts.ts:1822`)

#### O202 — Dashboard list parses every full spec and selects SELECT *
`packages/core/src/observability.ts:290` · cpu · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** list() (observability.ts:348-350) runs SELECT * on observability_dashboards, which includes the full spec_json, then runs zod safeParse on every dashboard's spec through #spec(). The summary needs only a usesSql flag and a few columns, so the work scales with spec size on every dashboards-page load.
- **Fix:** Select only the summary columns for list(), and either store a uses_sql boolean column computed on write or compute it from the spec only when needed. Keep SELECT * for the single-row get().
- **Verifier:** list() (observability.ts:348-350) calls #rows, which runs SELECT * (line 292) and then #spec's zod safeParse on every dashboard, and the summary needs only a few columns plus usesSql. This only costs anything on dashboards-page loads. get() shares #rows, so keep SELECT * there as proposed.

#### O203 — Load replica rows once in ScalingService.view and skip the full nodes table
`packages/core/src/scaling-service.ts:140` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** view() loads the same workload_replicas rows twice: once inside #copies and again for the waiting count (lines 141-150). #copies also loads the entire nodes table for each page load (line 499), when only the copy node ids are needed.
- **Fix:** Read the replica rows once and pass them to both #copies and the waiting count. Fetch only the referenced nodes, using inArray on the copy node ids.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/scaling-service.ts:140-148 queries the same workload's replica rows that #copies (line 502-506) already loads, and #copies at line 499 loads the whole nodes table, but this only affects the scaling page load for one app.

#### O204 — Stop the N+1 certificate query in capacity()
`packages/core/src/workloads/capacity.ts:56` · db-query · per-page-load · impact low (finder said medium) · effort S · confirmed

- **Problem:** capacityInternal maps every node and calls ctx.nodes.view(node).cpuBudgetMillis, which fires one node_certificates SELECT per node per call. capacity() runs on many dashboard loads (overview, projects, functions, databases, storage, brokers, nodes, new-template pages), and nodes.ts:1274 and kubernetes.ts:778/2265/2661 also call capacityInternal. candidates() at line 122 already batches with views().
- **Fix:** Use ctx.nodes.views(nodeRows) once, as candidates() does, or pass null as the cert argument, since cpuBudgetMillis only needs hardware and the row.
- **Verifier:** capacity.ts:56 is the per-node ctx.nodes.view(node).cpuBudgetMillis call inside capacityInternal (lines 23-25 and 56), which fires one cert SELECT per node. candidates() at lines 109-122 already batches via ctx.nodes.views(). Passing null as the cert is safe because cpuBudgetMillis reads only the row. Prod's node count is small, so the saving per page load is tiny.

#### O205 — Load the endpoint table filtered to this node, not the whole fleet
`packages/core/src/desired-state/endpoints.ts:325` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** ensureEndpointsLoaded runs select().from(serviceEndpoints).all() with every column and every fleet row on each node pull. It then builds byUpstream, byConsumer and dbConsumers maps, and most of those rows never touch this node.
- **Fix:** Filter by upstreamNodeId or consumerNodeId for this node (indexes service_endpoints_upstream_idx and consumer index already exist), or select only the columns the maps read.
- **Verifier:** endpoints.ts:325 runs select().from(serviceEndpoints).all() with all columns. The cache (#endpoints) lives on an EndpointState built per desired-state pull (nodes.ts:1709, databases.ts:27), so it is per pull, not per process. Indexes service_endpoints_upstream_idx (schema.ts:515) and the unique (consumer_node_id, local_port) index exist. The table is small, so the impact is low.

#### O206 — Use rolesFor instead of a full NodeView per member in the region views
`packages/core/src/region-service.ts:107` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** view() calls this.ctx.nodes.view(row).roles for every member node (lines 107 and 190). Each call runs a nodeCertificates query and builds the whole NodeView, parsing hardware, stats and storage, just to read roles. #nodes() (line 754) also loads every node row with all its JSON columns on each facts read.
- **Fix:** Use rolesFor(row) from nodes.ts, which already exists, and select only the columns the region views need.
- **Verifier:** The region reads are real, but line 190 sits in standbyTarget()'s candidate build, not in view(). Both sites use nodes.view(row).roles where rolesFor(row) (nodes.ts:1887, same result as view's roles at nodes.ts:222) would do, and #nodes() at region-service.ts:754 is a full select().

#### O207 — Hoist the guardrail query out of the who-can loop
`packages/core/src/iam/service.ts:383` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** whoCan() loops over every candidate principal (line 383) and calls this.guardrails() inside the loop (line 388). Each call runs two SQL queries (iam_guardrails and the group membership lookup), and the same org-wide guardrail rows are re-read for every candidate. Each candidate also runs compileGrants and bindingsFromRows, so the cost scales with members times rows.
- **Fix:** Load the org's enabled guardrails once before the loop, filter them per candidate in memory with selectorMatches, and reuse the group membership map that whoCan already built.
- **Verifier:** service.ts:383-393 calls this.guardrails() inside the candidate loop, and guardrails() (1212-1215) runs the org-wide iam_guardrails SELECT and an iam_group_members SELECT keyed to the candidate user. The fix needs a reverse user-to-groups map built from membersByGroup, because the existing map is keyed by group, not user.

#### O208 — Batch group-membership reads instead of N+1 per group
`apps/control-plane/src/routes/(dashboard)/user-pools/+page.server.ts:66` · db-query · per-page-load · impact low (finder said high) · effort S · confirmed

- **Problem:** The dashboard loader calls listGroupMembers once per group (lines 66-67), and each call runs requireGroup (user-pool-engine.ts:4079, a query with a correlated COUNT subquery) before the membership query. exportPool (user-pools.ts:537-541) has the same per-group pattern. Work grows with groups × pools on every dashboard load.
- **Fix:** Add one engine method that returns all memberships for a pool in a single JOIN (pool_id, group_id, user_id, email, name), then group them in JS. Or lazy-load members only when a group is expanded in the UI. Skip requireGroup for internal calls that already validated the pool.
- **Verifier:** The N+1 is real: /user-pools/+page.server.ts:64-67 calls listGroupMembers per group inside the manageUsers branch, and each call runs requireGroup (user-pool-engine.ts:2652, 4079) before its member JOIN. The waste is only a few small indexed queries per group, so it is low, not high. The UI renders every group's members eagerly (+page.svelte:676), so batching is the safe fix and lazy-loading would need a UI change. The exportPool loop (user-pools.ts:537-541) has the same shape but runs rarely.

#### O209 — Remove the N+1 recipient query in listMessages
`packages/core/src/email.ts:1580` · db-query · per-page-load · impact low (finder said medium) · effort S · confirmed

- **Problem:** listMessages() returns up to 200 rows (line 1602 default 50), and messageView() (lines 1580-1590) issues a separate SELECT on email_recipients for each message, so one list request costs up to 201 queries.
- **Fix:** Fetch recipients once with WHERE message_id IN (…page ids) and group them in memory before mapping each row through messageView.
- **Verifier:** listMessages() maps each row through messageView() (email.ts:1580-1590, 1629), which issues a separate SELECT on email_recipients per message: up to 200 queries for limit 200, default 50 (default at line 1603, not 1602). Each query hits the (message_id, idx) PK, so it is cheap per call; the batched IN-query fix is valid.

#### O210 — Count push subscriptions with COUNT(*), not by loading every row
`packages/core/src/web-push.ts:283` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** count() calls all(), which materialises every push_subscriptions row, including the p256dh and auth keys, just to take .length. Its caller at apps/control-plane/src/routes/(dashboard)/settings/notifications/_push.server.ts:53 runs on every settings page load.
- **Fix:** Use SELECT COUNT(*) FROM push_subscriptions WHERE user_id IN (SELECT id FROM "user") with the same fallback to the unfiltered table.
- **Verifier:** count() (web-push.ts:283-284) calls all(), which loads every row with p256dh and auth keys (lines 271-281). The caller at _push.server.ts:53 runs totalDevices on each settings load when VAPID is configured. Devices per user are capped by MAX_PUSH_DEVICES_PER_USER, so the table is small; the COUNT(*) fix with the same user-table fallback is valid.

#### O211 — Filter capable nodes in SQL instead of parsing JSON twice for every node
`packages/core/src/kubernetes.ts:190` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** capableNodes reads the entire nodes table, then runs JSON.parse on capabilitiesJson in the filter (196) and again in the map (198), and labelsJson on each candidate. The dashboard create-cluster pages call it on every load (kubernetes/+page.server.ts:42 and [name]/+page.server.ts:55).
- **Fix:** Filter with a SQL LIKE on capabilities_json for the capability string, then parse once per returned row. Or parse capabilities once into a local variable inside the filter and map.
- **Verifier:** capableNodes (kubernetes.ts:192-198) reads the whole nodes table and parses capabilitiesJson in both the filter and the map, plus labelsJson per candidate. Callers are in kubernetes/+page.server.ts:42 and [name]/+page.server.ts:55 (and lib/server/kubernetes.ts:57). The node table is small, so the cost is minor.

#### O212 — Read only the installations the org can see
`packages/core/src/github-app.ts:378` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** installations() loads the whole github_installations table, every org's rows, then filters in JavaScript by orgId or admin status. Nothing bounds the scan.
- **Fix:** Push the filter into SQL: WHERE org_id = ? for members, plus OR org_id IS NULL for platform admins. Sort in SQL as well if the list is large.
- **Verifier:** github-app.ts:378-389 loads all github_installations rows and filters in JavaScript; the table is one row per installation, so the scan is tiny and the SQL push-down is a tidy-up rather than a meaningful saving.

#### O213 — Avoid a dashboard-wide scan of app error projects for the sidebar badge
`packages/core/src/app-errors.ts:1080` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** unresolvedCount() calls #accessibleTargets(), which loads every app_error_projects row for the org (ORDER BY with COLLATE, no supporting index) and runs iam.can per row. It is then used only to COUNT unresolved issues. The dashboard layout calls it on every page load (+layout.server.ts:88) just for the sidebar badge.
- **Fix:** Do the count in one SQL statement that joins the project scope, or keep a per-org unresolved counter updated on status change. Cache the result briefly per principal.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/app-errors.ts:1080 unresolvedCount() is called from /Users/kieranholroyd/Github/private-cloud-deploys/apps/control-plane/src/routes/(dashboard)/+layout.server.ts:88, but the claim that app_error_projects has no supporting index is wrong: migration 0111 creates app_error_projects_org_idx on (org_id, kind), and iam.can runs only for kind='project' rows; the remaining cost is a small sort over few rows, so impact is low.

#### O214 — Cache parsed alert rule specs instead of Zod-parsing every row on each list
`packages/core/src/alerts.ts:561` · cpu · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** #spec() runs alertRuleInputSchema.safeParse on every row. overview(), list() and getRule() call it for each rule on each request, and evaluateDue calls it for each due row. The spec_json is unchanged between most calls.
- **Fix:** Memoise the parsed spec per rule id, keyed by updated_at or a hash of spec_json, in a small Map that is cleared on rule write.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/alerts.ts:561 #spec() runs alertRuleInputSchema.safeParse on every row on list, overview, getRule and evaluateDue; the waste is real but a Zod parse of a small spec_json is negligible, so low.

#### O215 — Batch the backup-target lookup in locations() instead of scanning the whole table
`packages/core/src/backup-targets.ts:658` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** locations() loads every backup_targets row across all orgs just to map id to name (line 662). It then calls choiceFor six times (line 680). Each choiceFor runs defaultRows plus up to two oldest-target queries and a get, so the page costs about 20 queries plus a full table scan.
- **Fix:** Select only the target ids referenced by the defaults (inArray over defaults.targetId) for the names. Resolve the effective choice for all services in one pass, or reuse the choiceResolver pattern that databases already uses.
- **Verifier:** Correction: backupServices has 4 entries (contracts backup-target.ts:327), so locations() calls choiceFor 4 times (backup-targets.ts:680), not 6. The full backup_targets scan for names (around line 662) is real but the table is tiny and the page is admin-only.

#### O216 — Filter function workloads in SQL in the cron overview
`packages/core/src/cron-service.ts:570` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** overview selects specJson for every workload of the org, whatever its runtime, and then skips rows where the runtime is not 'function' in JS (line ~577). spec_json can be large, so this reads and transfers rows it discards on each cron page load.
- **Fix:** Add AND (workloads.runtime_name = 'function' OR workloads.runtime = 'function') to the WHERE clause (matching the JS check) so only function specs are read.
- **Verifier:** cron-service.ts:570-577 reads specJson for all org workloads and filters in JS. The suggested OR clause is safe because the JS check stays, but it is not exactly the JS check: JS uses COALESCE(runtime_name, runtime), and migration 0039 stores functions as runtime='process' with runtime_name='function', so 'runtime = function' never matches. Use COALESCE(workloads.runtime_name, workloads.runtime) = 'function' instead.

#### O217 — Missing org-leading index for access review items
`packages/db/migrations/0090_access_reviews.sql:71` · db-index · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** listReviews queries `SELECT * FROM access_review_items WHERE org_id = ? ORDER BY created_at, id` (governance.ts:1184-1188). The only indexes on access_review_items are (review_id, decision), (reviewer_id, decision) and (binding_id), so this filter on org_id cannot use an index and scans the whole table on each access page load.
- **Fix:** Add CREATE INDEX IF NOT EXISTS access_review_items_org_idx ON access_review_items (org_id, created_at, id) in a new migration.
- **Verifier:** packages/db/migrations/0090_access_reviews.sql only indexes access_review_items by review_id, reviewer_id and binding_id, and governance.ts:1184-1188 filters by org_id with no matching index; the table is per-review and likely small, so the scan is minor.

#### O218 — Platform settings read the nodes table twice per load
`apps/control-plane/src/routes/(dashboard)/settings/platform/+page.server.ts:42` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** The nodes table is read in full at line 9 (nodeRows) for the scope picker. Lines 40-46 then run the same select again for the YOAL_EDGE_NODE_ID options inside the sections map. This is a duplicate full-table scan on every Platform settings load.
- **Fix:** Reuse nodeRows (mapped to { value, label }) for the YOAL_EDGE_NODE_ID options, and drop the second select.
- **Verifier:** platform/+page.server.ts has the second nodes select at lines 60-63 inside the sections map (the first is at line 28, not line 9), and it runs only for the YOAL_EDGE_NODE_ID key, once per load over a table of a few nodes; the cleanup is valid but trivial.

#### O219 — Batch the per-project git-source lookups on the Deploy-from-Git page
`apps/control-plane/src/routes/(dashboard)/new/github/+page.server.ts:29` · db-query · per-page-load · impact low (finder said medium) · effort S · confirmed

- **Problem:** The load loops over every project in the org and, for each one, calls core.projects.requireRow and core.builds.gitSource. gitSource (packages/core/src/builds.ts:56-60) runs an IAM check plus a separate SELECT from gitSources per project, so an org with N projects pays about 2N queries on every visit to /new/github just to mark which repos are already imported.
- **Fix:** Read all git_sources rows for the visible project ids in one query (WHERE project_id IN (...) or join projects) and build the repo-key map from that, doing the IAM scope check once. Or expose a core.builds.listGitSources(principal) batch method.
- **Verifier:** The loop at new/github/+page.server.ts:29-40 calls core.builds.gitSource per project, and each call does an IAM require plus a SELECT from gitSources (builds.ts:56-60), so the cost is about 2N queries per visit. The page is rarely visited and orgs are small, so the impact is low, not medium.

#### O220 — Batch the per-pool client lookups on the project page
`apps/control-plane/src/routes/(dashboard)/projects/[slug]/+page.server.ts:253` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** attachableUserPools calls core.userPools.listClients(principal, pool.id) once for every pool the project is not yet attached to (lines 239-259), so each project page load does one client query per pool in the org.
- **Fix:** Fetch clients for all pools in one query (or a join) and group by pool id, or drop the per-pool client list and load it only when the attach dialog opens.
- **Verifier:** projects/[slug]/+page.server.ts:239-259 calls core.userPools.listClients once per pool not yet attached, for non-static projects only. That is one small query per pool per page load. Batching or lazy loading would work, but the impact is low.

#### O221 — Stop calling full capacity overview just to map node ids to names on the Functions list
`apps/control-plane/src/routes/(dashboard)/functions/+page.server.ts:67` · db-query · per-page-load · impact low (finder said medium) · effort S · confirmed

- **Problem:** Node names are read via core.workloads.capacity(principal), which runs capacityInternal (packages/core/src/workloads/capacity.ts:23-62): reserved memory, CPU, disk, workload, database, storage and broker counts across the fleet. The page needs only id to name.
- **Fix:** Add a lightweight node name lookup (SELECT id, name FROM nodes) and use it here instead of the capacity computation.
- **Verifier:** functions/+page.server.ts:63-67 calls core.workloads.capacity(principal) only to build an id-to-name map, and capacity.ts:23-62 (capacityInternal) runs several fleet-wide aggregates plus the nodes select. At 2-node scale this is cheap, so a SELECT id, name FROM nodes lookup is a tidy fix but a small saving.

#### O222 — Replace the spread in MetricChart's max computation
`apps/control-plane/src/lib/components/yoal/MetricChart.svelte:63` · cpu · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** dataTop calls Math.max(0, ...series.flatMap(...)), which spreads every sample into one argument list. A 48 h window at 1 m resolution is about 2,880 values per series, and the argument count grows with series length. The flatMap also copies every value even though only the maximum is needed.
- **Fix:** Reduce with a loop or reduce((a, v) => (v > a ? v : a), 0) over the series values, without materialising a flattened array.
- **Verifier:** MetricChart.svelte:63-67 spreads the flattened values into Math.max. At about 2,880 samples per series the argument count is well within engine limits, so the real cost is negligible; a loop reduce is still a tidy change.

#### O223 — Batch rows instead of re-assigning the whole array on every browse event
`apps/control-plane/src/lib/studio/workspaces/RelationalWorkspace.svelte:120` · cpu · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** Each 'rows' event copies the full row array with nextRows.concat (line 120) and assigns rows = nextRows (line 124), which triggers a grid re-render per batch. KeyValueWorkspace.svelte:129 has the same concat pattern. Pages are small (100-200 rows), so the copying is minor, but the re-render per batch is avoidable.
- **Fix:** Push into a local array and assign once per animation frame or once at the end of the stream, or assign only on the first batch and then at the end.
- **Verifier:** RelationalWorkspace.svelte:120 concats per 'rows' event and assigns rows = nextRows at line 126 on every batch, which re-renders the grid per batch. KeyValueWorkspace.svelte:129 concats per batch, but rows is assigned only once after the stream ends (about line 139), so the claim that KeyValueWorkspace re-renders per batch is refuted; the copy cost there is trivial at PAGE=200.

#### O224 — Add cache-control to non-hashed static/ assets served by adapter-bun
`apps/control-plane/build/server/adapter-index.js:1` · network · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** In the built adapter, client_asset sets cache-control: public,max-age=31536000,immutable only for paths under _app/immutable/. Files from static/ (icons, manifest.webmanifest, offline.html, e.js, robots.txt) get only etag and last-modified, so the browser revalidates them with a conditional GET on every page load and service-worker navigation. Those files are small, so the cost is round trips, not bytes.
- **Fix:** Set a cache-control such as public, max-age=86400 on static/ paths in hooks.server.ts, or in a static handler. The adapter's generated output is not the source of truth, so the change belongs in the app, not in build/.
- **Verifier:** The built adapter-index.js sets immutable cache-control only for app_dir/immutable paths and serves static/ assets via Bun.serve routes, so the waste is real. The proposed fix is wrong: the hooks file is src/hooks.server.ts, and adapter-bun routes static assets before SvelteKit handle, so a hook change would never apply. The header must be set in the proxy (Caddy) or a wrapper.

#### O225 — Load the Installs version filter without the full overview
`apps/usage/src/ui/pages/Installs.tsx:18` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** Mounting the Installs page fetches /api/v1/overview?days=400 only to fill the version dropdown. That call runs stats() and daily() over 400 days, including latestPayloads() which parses every install's latest payload_json. The page then also requests /installs. The only data used is data.stats.versions.
- **Fix:** Add a small /api/v1/versions route that returns SELECT last_version, COUNT(*) FROM installs GROUP BY last_version, and call it here.
- **Verifier:** Installs.tsx:18 fetches /api/v1/overview?days=400 only to fill the version dropdown, and the page then fetches /installs as well; a small versions route with GROUP BY is a valid fix.

#### O226 — Cut per-key round trips in the keyvalue browse page
`packages/studio/src/plugins/keyvalue/index.ts:612` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** keyRows() sends four commands per key on each browse page: TYPE, PTTL, MEMORY USAGE SAMPLES 0 (O(samples) on the server) and STRLEN. STRLEN is expected to fail with WRONGTYPE for non-strings, so those errors are produced and discarded. String keys are then fetched again by stringCell.
- **Fix:** Fetch TYPE and PTTL first, then send MEMORY USAGE and STRLEN only for the keys that need them. Take the string length from the value fetch instead of a separate STRLEN.
- **Verifier:** index.ts:609-624 sends TYPE, PTTL, MEMORY USAGE SAMPLES 0 and STRLEN for every key, and stringCell (index.ts ~line 630) then fetches string values again; MEMORY SAMPLES 0 is O(elements) on the server and STRLEN errors are discarded, as described. These are pipelined on one connection, so the cost is mostly server work, not round trips.

#### O227 — Narrow nodesById() full-row reads used by replica list and view paths
`packages/core/src/database-replica-service.ts:1901` · db-query · per-page-load · impact low (finder said low) · effort S · confirmed

- **Problem:** nodesById() loads every node with SELECT * (all JSON blobs) and is called from list(), failovers() and the per-node workload path (lines 123, 310, 416, 423, 842, 1514). Callers only need id and name, and sometimes just the nodes referenced by a few replicas.
- **Fix:** Select only id, name, status and region (or the columns the view reads), and when a small known id set is involved, use inArray(nodes.id, ids) instead of the whole table.
- **Verifier:** database-replica-service.ts:1901-1903 loads every node with SELECT * and is called from the listed sites (123, 310, 416, 423, 842, 1514). The view only reads node name and zone (1905-1910) and similar small fields, so narrowing the select is safe. Impact is low and limited to replica and failover list pages.

#### O228 — Roll audit usage in SQL instead of loading 30 days of audit_log into memory
`packages/core/src/iam/governance.ts:963` · memory · per-deploy · impact medium (finder said high) · effort M · plausible

- **Problem:** rollupUsage() runs `SELECT ... FROM audit_log WHERE org_id IS NOT NULL AND created_at BETWEEN` with `.all()` and no LIMIT, so every audit row from the last 30 days is materialised as JS objects in one pass once a day. audit_log has no retention DELETE anywhere (only the 0001_init indexes exist), so this set grows with the install. The control plane runs at about 820 MB of a 1 GiB limit (docs/IDLE-COST.md H1), so a large transient allocation here pushes Bun into continuous GC.
- **Fix:** Aggregate in SQL with GROUP BY org_id, actor_type, actor_id, action (count and max(created_at)) and map the much smaller result to permissions in JS, or iterate with .iterate(). Also add an audit_log retention DELETE (for example 90 days) so the table stops growing without bound.
- **Verifier:** rollupUsage() at packages/core/src/iam/governance.ts:963 does load every audit_log row from the 30-day window with .all() and no LIMIT, and no non-test code deletes audit_log rows (only org purge does), but it runs once a day from maintenance.ts:445 and the selected columns are small, so impact is medium rather than high and depends on install size.
- **Also reported (core-iam):** Aggregate the usage rollup in SQL instead of loading 30 days of audit rows into JS (`packages/core/src/iam/governance.ts:963`)

#### O229 — Stop re-running every notice provider per open stream every 60 s
`apps/control-plane/src/routes/api/v1/inbox/stream/+server.ts:100` · polling · per-heartbeat · impact low (finder said medium) · effort M · confirmed

- **Problem:** Each open inbox SSE stream sets its own 60 s noticeTimer (line 100) that calls inbox.notices.forPrincipal() (packages/core/src/inbox/notices.ts:35-55). That runs all registered providers and a dismissed-receipts query per tab per user, so N open tabs multiply the provider work even though the result is usually identical.
- **Fix:** Cache forPrincipal results per (user, org) for a short TTL, or drive a single per-process refresh that publishes a notices event only when the JSON changes.
- **Verifier:** Each open stream runs a 60 s noticeTimer (stream +server.ts:100) that calls forPrincipal() (notices.ts:35-55), which runs all providers and a dismissed-receipts query. The send side already dedupes on JSON (sendNotices compares noticesJson, stream +server.ts:52-59), so only the provider work repeats; the update-available provider's network check is already cached in latestVersion (self-update.ts:217-228). The provider work is mostly in-memory, so the impact is low.

#### O230 — Avoid regenerating and hashing all manifests on every node poll
`packages/core/src/kubernetes.ts:1371` · cpu · per-heartbeat · impact low (finder said medium) · effort M · confirmed

- **Problem:** manifestsForNode (1359-1376) calls manifestFiles(cluster) for each cluster whose server-0 is on the node, on every desired-state poll. manifestFiles (2794-2818) rebuilds the RBAC YAML via renderRbacManifest() (2990), which is a constant but is rebuilt on each call, re-renders the shipper manifest and decrypts its token (2353-2360), queries access keys and attachments, and decrypts and renders each attachment's Secret (2821-2830). It then JSON-stringifies and SHA-256s everything just to produce a generation string. The cluster row already carries manifestsGeneration, which bumpManifests increments (2760-2769).
- **Fix:** Use the cluster's manifestsGeneration (plus a cheap version of the shipper and attachment inputs) as the generation, and only call manifestFiles when the helper actually fetches manifests(). Memoize renderRbacManifest() at module level. Before relying on the column, verify every manifest-affecting write (access keys, attachments, shipper token, database credential changes) calls bumpManifests.
- **Verifier:** manifestsForNode (1359-1376) calls manifestFiles per cluster whose server-0 is on the node, and that includes shipper decrypt, access-key and attachment queries plus a SHA-256. The proposed fix is unsafe as written: databases.ts never calls bumpManifests, so database credential rotation (rotateCredentials/rotateNamedCredential) and TLS changes that alter attachment Secret values would not change manifestsGeneration and would never reach the cluster. Only memoizing renderRbacManifest() is a safe part of the fix.

#### O231 — Avoid two AI queries per project when computing attachment versions
`packages/core/src/ai/service.ts:1087` · db-query · per-heartbeat · impact low (finder said medium) · effort M · confirmed

- **Problem:** attachmentsVersion (workloads/attachments.ts:75) calls ai.consumerVersion, which calls gateway.consumerVersion (gateway.ts:344-352, one query on aiProjectAttachments) and then resolveForConsumer, which runs liveAttachmentRows (one query on aiServerAttachments, plus server and model queries when attachments exist). This runs for every project on each workload build, even projects with no AI at all.
- **Fix:** Preload the AI attachment rows for all projects once per desired-state build (one query per table, grouped by projectId), and pass them to consumerVersion/consumerEnv. Alternatively, skip both lookups when the project has no attachment row.
- **Verifier:** attachmentsVersion (workloads/attachments.ts:63-85) runs per workload via desired.ts:129 and deploy/activation; ai.consumerVersion makes one PK point query on ai_project_attachments plus one indexed liveAttachmentRows query. The suggested 'skip both lookups when the project has no attachment row' is wrong: server attachments are inserted independently (ai/service.ts:1553-1555), so a project can have direct-server attachments with no gateway row. Only the gateway lookup can be skipped on a missing row.

#### O232 — Stop each inbox stream from recomputing all notices on its own timer
`apps/control-plane/src/routes/api/v1/inbox/stream/+server.ts:43` · polling · per-tick · impact low (finder said medium) · effort M · confirmed

- **Problem:** Every open inbox stream runs inbox.notices.forPrincipal (all providers, including the alerts recommendation query and update-approval file reads) on a 60 s timer (line 100) and again on every 'notices' bus event (line 91), with no coalescing. Cost scales with open tabs times providers, and the result is identical for most ticks.
- **Fix:** Cache forPrincipal results per principal for a few seconds and invalidate on the bus 'notices' event, or share one refresher per principal across streams. Only providers with time-based state need the 60 s timer.
- **Verifier:** inbox/stream/+server.ts:43 and the 60 s timer (line 100) plus the 'notices' bus event (line 91) call forPrincipal with no coalescing, and NoticeService.forPrincipal (inbox/notices.ts:31) has no cache. Impact is low in practice because IDLE-COST.md measured prod with one open tab, so the cost scales with open tabs rather than idle CPU.

#### O233 — Scope the uptime rule scan to the node instead of rescanning every rule
`packages/core/src/uptime.ts:213` · db-query · per-tick · impact low (finder said low) · effort M · confirmed

- **Problem:** #uptimeRules runs a LIKE '%"uptime"%' table scan across all orgs' alert_rules, then JSON.parses and zod-validates each enabled rule. agentChecks runs it on every GET /api/agent/uptime (once a minute per node, apps/agent/src/uptime-probes.ts:170), and agentResults runs it again on every POST batch (line 243). The work is repeated for every node and does not depend on the node.
- **Fix:** Store an indexed uptime flag or location column on alert_rules, or cache the parsed uptime rule set keyed by the max(updated_at) of alert_rules and reuse it in agentResults.
- **Verifier:** #uptimeRules (uptime.ts:213-222) runs the LIKE scan on alert_rules and zod-parses each match. agentChecks serves GET /api/agent/uptime once a minute per node (uptime-probes.ts REFRESH_MS = 60_000), and agentResults calls agentChecks again on each POST (line 243). The cost scales with the number of alert_rules, which is small, so it is low.

#### O234 — Narrow the resources page 30-second invalidation
`apps/control-plane/src/routes/(dashboard)/resources/+page.svelte:54` · polling · per-tick · impact low (finder said low) · effort M · confirmed

- **Problem:** While viewing 1-minute ranges, invalidate('yoal:resources') runs every 30 s and reruns the whole page load, including navHints and the full nodeResources history for every node at 1-minute resolution, even when the tab is only partly visible.
- **Fix:** Fetch only the new trailing buckets since the last load (an incremental since= query) and merge them client-side, or back off to 60 s when the window is long.
- **Verifier:** resources/+page.svelte:50-57 runs a 30 s setInterval calling invalidate('yoal:resources') only while the range interval is '1m' and the document is not hidden. The server load (resources/+page.server.ts:15-36) reruns navHints and the nodeResources history. The claim is accurate, but it only affects someone watching a 1-minute range, so low impact.

#### O235 — Reuse one monitor connection and one pgbouncer admin connection per sample
`apps/agent/src/database-stats.ts:411` · network · per-tick · impact low (finder said low) · effort M · confirmed

- **Problem:** Every 60 s per database, sampleOne opens a new Postgres client (line 411), runs SET statement_timeout and STATS_SQL, then samplePooler opens two more admin connections to pgbouncer (poolerCommand at line 504-520, once for SHOW POOLS and once for SHOW STATS). That is 3 fresh TCP/TLS connects and handshakes per DB per minute, each closed right after one query.
- **Fix:** Keep the monitor client open between samples (reconnect only on error) and run SHOW POOLS and SHOW STATS over one pgbouncer connection. This cuts connects from three to zero or one per DB per minute.
- **Verifier:** Per-sample connections are real: sampleOne opens a new client at database-stats.ts:411 and closes it in finally (:472-473), and samplePooler makes two poolerCommand calls, each a new connection (:486, :492, :504-520). The proposed single pgbouncer connection would break behaviour: the poolerCommand doc comment says Bun's client sends Flush before a second query and PgBouncer's admin console rejects it, so connections are never reused. Only the monitor-client reuse part of the fix is safe.

#### O236 — Replace the per-tick systemd-notify spawn for WATCHDOG=1
`apps/agent/src/sd-notify.ts:12` · spawn · per-tick · impact low (finder said medium) · effort M · confirmed

- **Problem:** send() forks /usr/bin/systemd-notify for every notification, and startWatchdog() (lines 39-51, setInterval at 48) sends WATCHDOG=1 every min(15 s, WatchdogUsec/2). Each agent and dataplane process therefore fork-execs a binary every 10 s for its whole life. Dataplane also imports this module (dataplane.ts:26).
- **Fix:** Write the sd_notify datagram straight to NOTIFY_SOCKET over a unix datagram socket (node:dgram with unix_dgram, if Bun supports it; verify first). Keep the systemd-notify spawn only as a fallback. Alternatively, lengthen the interval toward WatchdogSec/2 cap, though that is less safe.
- **Verifier:** sd-notify.ts:12-20 forks systemd-notify on every send, and startWatchdog (39-51) sends WATCHDOG=1 on a timer. scripts/systemd/agent.ts and dataplane.ts set Type=notify with WatchdogSec=30s, so the interval is 15 s, not the 10 s the task states, which is about 4 forks per minute per process. The unix-datagram fix needs checking against Bun's dgram support, which I could not verify read-only.

#### O237 — Index applied_at or prune failover_events, which is scanned every tick
`packages/core/src/failover-service.ts:1362` · db-index · per-tick · impact low (finder said medium) · effort S · plausible

- **Problem:** #appliedSince filters on applied_at, which has no index (schema.ts:748, migration 0058 indexes only status/updated_at, subject, detected_at). It runs each failover tick from #replicaTick (line 545), so it full-scans failover_events every 5 s. The table is never pruned: maintenance.ts has no failover_events cleanup, and only the org purge touches it. The scan cost therefore grows without bound.
- **Fix:** Add a migration with an index on failover_events(kind, applied_at), and add a maintenance retention delete for terminal rows older than the flap window plus history, for example 30 days.
- **Verifier:** The code is there: #appliedSince (failover-service.ts:1362) filters on applied_at, which has no index (schema.ts:753-755 and migration 0058 only index status/updated_at, subject and detected_at), and it runs from #replicaTick at line 545. Nothing in maintenance.ts prunes failover_events. Cost scales with controller action history, not idle time, so it is low on an idle box.

#### O238 — Index the terminal-operations sweep instead of scanning every finished operation
`packages/core/src/operations/service.ts:483` · db-index · per-tick · impact low (finder said medium) · effort S · plausible

- **Problem:** expireAndPrune() runs each maintenance sweep (every 60 s, maintenance.ts:238 calls it). Its query `WHERE status IN ('succeeded',...,'expired') AND COALESCE(finished_at, created_at) < ?` cannot use an index on the COALESCE expression, so it reads every terminal operation row in the operations table each minute. That table grows until the history window is pruned.
- **Fix:** Add an index on (status, finished_at) and compare against the COALESCE, or keep finished_at always set on terminal rows and query `status IN (...) AND finished_at < ?` directly. Measure with EXPLAIN QUERY PLAN before and after.
- **Verifier:** expireAndPrune() at operations/service.ts:483-486 does scan every terminal operation via operations_status_idx on each 60 s sweep (maintenance.ts:239), but terminal rows are bounded by operationHistoryMs and the operations table is small in practice, so the cost is low and size-dependent.

#### O239 — ClickHouse async metrics collected twice as often as the default
`scripts/systemd/clickhouse.ts:299` · cpu · per-tick · impact low (finder said low) · effort S · plausible

- **Problem:** `asynchronous_metrics_update_period_s` is set to 30. ClickHouse's default is 60 s, so the server re-reads its asynchronous metrics twice as often on an idle box, and those metrics are otherwise unused because the system logs are removed.
- **Fix:** Raise the value to 60 or 120, or remove the override so the default applies. Compare idle CPU with scripts/idle-profile.sh before and after.
- **Verifier:** scripts/systemd/clickhouse.ts:299 sets asynchronous_metrics_update_period_s to 30 (the same value also appears at apps/helper/src/clickhouse-config.ts:162, which the claim does not cite), but the claim that these metrics are otherwise unused is contradicted by the writer role's SELECT grant on system.asynchronous_metrics (scripts/systemd/clickhouse.ts:340, docs/OPS.md:744); the ClickHouse default of 60 s is not verifiable from the repo, and the idle CPU saving is small.

#### O240 — SSO page load awaits DNS checks for due domains
`apps/control-plane/src/routes/(dashboard)/settings/sso/+page.server.ts:38` · network · per-page-load · impact low (finder said low) · effort M · confirmed

- **Problem:** Lines 38-43 await sso.recheckDueDomains(), which runs a DNS check for each due domain (up to RECHECK_BATCH, sso.ts:1261-1274) before the page can render, and then calls syncSsoProviders(). Each due domain is rechecked once a day, but while any are due the page load waits on DNS, and the page's load time depends on resolver latency.
- **Fix:** Move the recheck to a background tick (the same scheduler that the maintenance jobs use). The load then only reads stored domain state, and the page shows last-checked times.
- **Verifier:** sso/+page.server.ts:38-41 awaits sso.recheckDueDomains, which checks at most 25 domains that are a day old (apps/control-plane/src/lib/server/sso.ts:62, 1261-1274), and that method calls syncSsoProviders itself, not the page; the wait only happens while domains are due, not on every load.
- **Also reported (cp-dash-settings):** SSO owner list runs a second-factor lookup per owner (`apps/control-plane/src/routes/(dashboard)/settings/sso/+page.server.ts:45`)

#### O241 — Avoid the correlated MAX subquery in latestPayloads
`apps/usage/src/store.ts:149` · db-query · per-page-load · impact low (finder said low) · effort M · confirmed

- **Problem:** stats() calls latestPayloads(), which runs a correlated SELECT MAX(received_at) subquery for every ping row in the window and then JSON.parses every install's full payload_json. Nothing is cached, so each overview load repeats this work across the whole window.
- **Fix:** Store the latest payload (or its ping id) on the installs row in record() and read that single row per install, or cache stats() for about a minute, keyed by window.
- **Verifier:** store.ts:149-152 runs a correlated MAX subquery per ping row, but pings_install_idx (install_id, received_at, store.ts:101) makes each lookup an index seek; stats() (store.ts:256-258) is uncached, so every overview load repeats the full parse of every install's payload_json.
- **Also reported (xc-memory):** Usage stats re-parse every install's latest ping on each dashboard call (`apps/usage/src/store.ts:143`)

#### O242 — Stop rebuilding fleet capacity for single-node lookups
`packages/core/src/workloads/capacity.ts:108` · db-query · per-request · impact low (finder said medium) · effort M · confirmed

- **Problem:** candidates() and capacityInternal() each run about 15 aggregate SQL queries plus a full nodes scan and nodes.views on every call. Several callers use them for one node: capacityInternal().find(item => item.nodeId === ...) at databases.ts:3733, brokers.ts:1051, storage-instances.ts:1866, cloud-shells.ts:729 and nodes.ts:1274. Each admission or lookup pays for the whole fleet.
- **Fix:** Add a per-node variant (for example capacityForNode(ctx, nodeId)) that filters every aggregate with WHERE node_id = ?. Alternatively memoise the result for the duration of one request or tick.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/workloads/capacity.ts:23-59 and :108-149 rebuild fleet-wide aggregates for single-node lookups at databases.ts:3733, brokers.ts:1051, storage-instances.ts:1866, cloud-shells.ts:729 and nodes.ts:1274, but these are user-initiated admission or validation calls, not idle work; one correction: capacityInternal calls ctx.nodes.view per node (line 56), not nodes.views.

#### O243 — Batch per-workload point queries in the desired-state render
`packages/core/src/workloads/desired.ts:77` · db-query · per-request · impact low (finder said low) · effort M · confirmed

- **Problem:** Each workload in a node's desired state costs several separate queries: mountsForWorkload (line 77, a join per workload), a releases SELECT per render (line 81), and containerAddHosts per container workload (line 87, which runs projectGateway and its own queries). This happens on every desired-state pull for every app on the node.
- **Fix:** Fetch attachments for all workloads in one query grouped by workloadId, look up releases for the set of deployment ids in one IN query, and compute containerAddHosts once per project per pull rather than once per workload.
- **Verifier:** /Users/kieranholroyd/Github/private-cloud-deploys/packages/core/src/workloads/desired.ts:77, :81 and :87 do issue a per-workload mounts query, a per-render releases SELECT and containerAddHosts, but the workloads_project_idx unique index means there is exactly one workload per project, so the proposed once-per-project containerAddHosts change saves nothing and only the batching of mounts and releases helps.

#### O244 — Read the authenticated session without the per-request impersonation lookup
`packages/core/src/user-pool-engine.ts:2331` · db-query · per-request · impact low (finder said medium) · effort M · confirmed

- **Problem:** session() runs three queries per authenticated request: the session row, the user+pool join, and then impersonatedBy() (line 2331), which reads the settings table and JSON.parses the marker. The marker is stored outside the session row, so every request pays for a lookup that is almost always empty.
- **Fix:** Store impersonated_by and its expiry as columns on user_pool_sessions through a migration, and read them with the session row. Alternatively, fold the marker into the existing SELECT with a LEFT JOIN on settings. Either way this drops one query and one JSON.parse from the hot path.
- **Verifier:** session() (user-pool-engine.ts:2331) does call impersonatedBy() on every authenticated request, after the session and user+pool queries. impersonatedBy (2391-2400) is one indexed point lookup on settings(key PRIMARY KEY) plus a small JSON.parse, so the cost is small. Folding it into a LEFT JOIN is a clean fix, and a migration would be a heavier one.

#### O245 — Stop counting today's messages with a full COUNT on every send
`packages/core/src/email.ts:696` · db-query · per-request · impact low (finder said high) · effort M · confirmed

- **Problem:** sentToday() runs COUNT(*) over all of the org's email_messages created since UTC midnight on every send() (called at line 1482) and once per org in stateForNode (line 2218). For a high-volume org the cost of each send grows with the day's volume, so the day is effectively O(n^2).
- **Fix:** Keep a per-org per-day counter row (or column) incremented in the same transaction as the enqueue, or cache the count with a short TTL and bump it in memory on each accepted message.
- **Verifier:** sentToday() at packages/core/src/email.ts:696-703 is a COUNT(*) on every send (line 1482) and per org in stateForNode (line 2218). email_messages_org_created_idx exists (migration 0050), so it is an index range count, not a table scan. Per-org volume is capped by per_day (default 200, email.ts:638-683, quota refused in authorizeSend), so the O(n^2) growth is bounded in practice.

#### O246 — Load run and jobs once per advance instead of re-reading them
`packages/core/src/pipeline-engine.ts:752` · db-query · per-request · impact low (finder said medium) · effort M · confirmed

- **Problem:** advance() re-selects the run and every job row on each loop pass (up to 100, lines 754-756) and re-parses workflowJson through callsOf. updateRunStatus (line 1112) and mirrorRun (line 785) then each re-select the run and all jobs again. Every job state change therefore costs about four full job-set reads plus repeated JSON parses.
- **Fix:** Load run and jobs once at the top of advance, keep byKey and calls in memory and update them as placeholders expand, and pass the loaded rows into updateRunStatus and mirrorRun. Re-read only when a write has changed them.
- **Verifier:** pipeline-engine.ts:752-788 re-selects the run and all jobs on each loop pass, and updateRunStatus (about line 1112) and mirrorRun (about line 785) re-read them again; the loop usually exits after one or two passes, so the waste is bounded by job count per event (larger for big matrices).

#### O247 — Resolve the sign-in policy once per request instead of re-deriving it in the session backstop
`apps/control-plane/src/lib/server/sso-enforcement.ts:82` · db-query · per-request · impact low (finder said medium) · effort M · confirmed

- **Problem:** enforceSessionPolicy (hooks.server.ts:531) calls signInRefusalForUser on every authenticated request whose session has a signInMethod. That runs a `SELECT organizationId, role FROM member` and then forOrg per membership (sso-enforcement.ts:84), and hooks.server.ts:438 already loaded the same policy for the active org. The result is about 3 to 5 SQLite round-trips plus repeated JSON parsing per dashboard request.
- **Fix:** Pass the already-loaded policy into the check for the active org, or cache the per-user refusal result (keyed by userId, with the membership and policy versions) for a short TTL and clear it on member or policy writes. Only the sign-in endpoint needs a fresh check.
- **Verifier:** sso-enforcement.ts:84 (memberships) and the forOrg call per membership are real, and hooks.server.ts:531 reaches them for every session that has a signInMethod. The proposed fix is only partly safe: passing the active-org policy would skip refusal checks for a user's other memberships, changing behaviour for multi-org users. Use the per-user cache option instead. Also, SQLite here is in-process, so these are not network round-trips.

#### O248 — Avoid a second Better Auth session lookup on every /api/auth request
`apps/control-plane/src/lib/server/auth.ts:401` · db-query · per-request · impact low (finder said medium) · effort M · confirmed

- **Problem:** hooks.server.ts:411 already calls auth.api.getSession, and the Better Auth before-hook (auth.ts:388-401) calls getSessionFromCtx again on every endpoint. The `session` config (auth.ts:310) sets no cookieCache, so each lookup is a DB round-trip. The after-hook at :463 can repeat it again.
- **Fix:** Stash the session resolved in hooks.server.ts on the request context (or event.locals) and read it in the Better Auth hooks instead of calling getSessionFromCtx again. Separately, consider session.cookieCache with a short maxAge if revocation latency allows it, since that removes the per-request session query altogether.
- **Verifier:** auth.ts:401 calls getSessionFromCtx unconditionally in the Better Auth before-hook, after the email-policy check, for any /api/auth call that has headers. session config (auth.ts ~310) sets no cookieCache. The after-hook repeats (lines 463, 478, 484) run only on factor-verify paths, not on every request, so that part is overstated. This only affects /api/auth traffic, not every dashboard request, and cookieCache trades revocation latency.

#### O249 — Index event_deliveries by org_id and status for the per-event outbox count
`packages/core/src/events.ts:561` · db-index · per-request · impact low (finder said medium) · effort S · plausible

- **Problem:** enqueue() runs `SELECT COUNT(*) FROM event_deliveries WHERE org_id = ? AND status = 'pending'` for every rule matched by every emitted event. No index leads with org_id (event_deliveries has lease(broker_id,status,next_attempt_at), rule(rule_id,created_at), sweep(status,created_at) and created_at only), so each count scans the table, including up to 7 days of delivered history kept by KEEP_MS.
- **Fix:** Add `CREATE INDEX event_deliveries_org_status_idx ON event_deliveries (org_id, status)` in a new migration and mirror it in schema.ts (event_deliveries has no org index in schema.ts). The COUNT then becomes an index-only range count.
- **Verifier:** The COUNT at packages/core/src/events.ts:561 has no org_id index, but the existing event_deliveries_sweep_idx (status, created_at) from 0049_event_notifications.sql:45 leads with status and can serve status='pending', so the count reads only pending rows (capped by MAX_PENDING_PER_ORG=50000) rather than delivered history; the premise is overstated, and the fix's 'mirror in schema.ts' step is wrong because schema.ts does not declare event_deliveries at all, so only a migration is needed.

#### O250 — Hash hashFiles() inputs asynchronously and memoize the result
`apps/builder/src/pipeline/context.ts:271` · cpu · per-request · impact low (finder said low) · effort S · plausible

- **Problem:** hashFiles reads every matched file with readFileSync and hashes it synchronously on the Builder's event loop. step-runner.ts:244 creates a closure that calls it again for each expression evaluation, so the same glob and hash are recomputed with no memo.
- **Fix:** Memoize by (workspace, normalised pattern set) for the job, and use async reads or per-file digest caching keyed by path, size and mtime.
- **Verifier:** hashFiles (apps/builder/src/pipeline/context.ts:245-275) is synchronous with readFileSync and no memo, and step-runner.ts:244 builds a new closure on each evalOptions call. The waste depends on how many expressions call hashFiles per job, which the code does not show. Per-job, not per-request, and small.

#### O251 — Serialise Whisper inference, or split its CPU threads
`docker/yoal-whisper/server.py:143` · cpu · per-request · impact low (finder said medium) · effort S · plausible

- **Problem:** `MODEL.transcribe` runs outside any lock, and the ThreadingHTTPServer accepts unlimited concurrent POSTs. `_lock` only guards the metrics counters. Each concurrent transcription uses CTranslate2 with `cpu_threads=4`, so N parallel requests oversubscribe the cores and every request slows down together.
- **Fix:** Hold a dedicated `threading.Semaphore(1)` (or lock) around `MODEL.transcribe` so decodes queue instead of contending, or set per-request threads to CPU_THREADS divided by the concurrency limit. Keep the ffmpeg decode outside the lock.
- **Verifier:** docker/yoal-whisper/server.py:143 calls MODEL.transcribe outside _lock (which only guards metrics), and ThreadingHTTPServer allows unlimited concurrent POSTs, so contention is real; but the waste only appears under concurrent requests, and any fix must also hold the lock across the lazy segments iteration in the list comprehension at line 144, not just the transcribe call.

#### O252 — Put dependency install before the source COPY in the node image
`docker/node/Dockerfile:16` · build-ci · per-deploy · impact low (finder said medium) · effort S · confirmed

- **Problem:** `COPY . .` runs before `bun install --frozen-lockfile`, so any source change invalidates the install layer. The install also resolves the whole workspace, including the SvelteKit app's devDependencies, just to compile one agent binary.
- **Fix:** Copy only package.json, bun.lock and the workspace package.json files first, run `bun install --frozen-lockfile`, then `COPY . .` before the `bun build` step. Consider a `--filter`-style install for the agent's dependency closure only.
- **Verifier:** docker/node/Dockerfile:16-17 has `COPY . .` before `bun install --frozen-lockfile`, so any source edit reruns the install; this costs build time in CI only and has no effect on a running node, so impact is low, not medium.
- **Also reported (ci-tests):** Install dependencies before copying the source in the node image (`docker/node/Dockerfile:16`)

#### O253 — Batch the per-database lookups in membersDesiredAll
`packages/core/src/database-member-service.ts:1069` · db-query · per-page-load · impact low (finder said medium) · effort M · confirmed

- **Problem:** membersDesiredAll(500, nodeId) runs once per node inside the desired-state build (desired-state/databases.ts:74), and that build runs on each desired-state long-poll return. For each database with replicas, membersDesired (line 180) issues a database select, members() (database, primary node and replica selects), a controlEpoch select, and #sameRegionAsPrimary, which calls #node twice. That is roughly 6 to 8 queries per database per node, with no caching across the loop, and the full set is fetched before .slice(0, limit).
- **Fix:** Load databases, nodes (id, region fields), replicas and controlState once per build into maps, pass them into membersDesired, and apply the limit in SQL with LIMIT.
- **Verifier:** membersDesired (line 180) does about 5 queries per DB (database, members() database/primary node/replica join, controlEpoch) plus two #node calls only when failoverMode is auto and forNodeId is set, and it runs once per node per desired-state build (desired-state/databases.ts:74); but the claim that the full set is fetched before slice is wrong, since only the id list is fetched and sliced (line 1077) and per-DB work runs after the slice, and databases with replicas on a small box are few, so the batching gain is small.

#### O254 — Reuse one workload aggregate pass for memory and CPU reservations
`packages/core/src/workloads/capacity.ts:152` · db-query · per-page-load · impact low (finder said low) · effort M · confirmed

- **Problem:** reservedByNode (197-236) and reservedCpuByNode (152-195) run near-identical GROUP BY node queries over workloads, workload_replicas and projects. capacityInternal calls both, and candidates() calls both again, so each capacity read issues about eight aggregate queries. The spread query also runs a correlated COUNT per row.
- **Fix:** Compute memory and CPU sums in one SELECT per source (SUM(memory_mb) and SUM(cpus*1000) together), or have one function return both maps, and reuse it within a request.
- **Verifier:** reservedCpuByNode (capacity.ts:152) issues 4 aggregate queries and reservedByNode (197) issues 2 plus delegated queries in databases, storage, brokers, ai and kubernetes. capacityInternal (24-25) and candidates() (109-111) call both, and the spread query at ~213 has a correlated COUNT per row. Memory and CPU share the same filters, so one pass is feasible. The saving is a handful of small GROUP BY queries per capacity read.

#### O255 — Remove the N+1 in share list views
`packages/core/src/shares.ts:58` · db-query · per-page-load · impact low (finder said medium) · effort M · confirmed

- **Problem:** list() calls view() per share (line 64). view() (line 608) runs a grants SELECT, and mountViews (line 577) runs mountRows (line 560), a nodes SELECT, then a disks.byId and a disks.latestProfile query for each mount. Page load cost grows with shares x mounts.
- **Fix:** Batch the work: one shareGrants query, one shareMounts query, and one nodes query, all with inArray over the share ids and node ids. Fetch latest disk profiles in one query with a max(createdAt) group. Then assemble the views in memory.
- **Verifier:** shares.ts:58-65 list() calls view() per share. view() (~608) runs a grants SELECT, mountRows, and nodeNames per share, and mountViews (~560-590) runs disks.byId and disks.latestProfile per mount. The N+1 is real. It is only on the shares list page, which is admin-facing with few shares. I did not open disks.byId or latestProfile to check whether they are cached.

#### O256 — Push usage totals into SQL in queryUsage instead of loading raw rows
`packages/core/src/ai/gateway.ts:827` · db-query · per-page-load · impact low (finder said low) · effort M · confirmed

- **Problem:** queryUsage selects every aiUsageHourly row in the window (30 days by default, org-wide, all columns) with select() and then sorts them in JS. Loading the rows is needed for the table, but the totals block is computed from the same full set on each page load, and the cost grows with the number of key x route x task x hour rows.
- **Fix:** Compute totals with one SQL aggregate (SUM/COUNT with the same filters), and return only the row set the page needs (with LIMIT and an ORDER BY that uses the existing org_hour index) rather than the whole month in memory.
- **Verifier:** gateway.ts:827-850 (queryUsage) selects every aiUsageHourly row in the window with select(), sorts in JS, and computes totals from the same set on each page load. The SQL-aggregate totals are a valid fix, but the 'return only the page with LIMIT' part changes the response contract: the page may rely on the full row set, so pagination needs a UI check before it ships.

#### O257 — Batch the backup choice in AppVolumes.list instead of resolving it per volume
`packages/core/src/app-volumes.ts:121` · db-query · per-page-load · impact low (finder said low) · effort M · confirmed

- **Problem:** list() maps every volume through toView (line 137). Each toView runs an attachments query (line 613), a disk lookup, snapshots, and backupTargets.choiceFor (line 654). choiceFor costs roughly 3 to 6 queries, so a project with N volumes issues N times that. Databases already avoid this with a batch choiceResolver (databases.ts:4173).
- **Fix:** Load the default rows and referenced target rows once in list(), then pass a resolver into toView, as databases.ts does. Also batch the attachments query with a single IN query over the volume ids.
- **Verifier:** AppVolumes.list maps every volume through toView (app-volumes.ts:121-137). Each toView runs an attachments query (line 613), a disks.byId lookup, snapshots() and choiceFor (line 654), so the N+1 is wider than stated. The batch pattern exists as choiceResolver at databases.ts:4173.

#### O258 — Stop loading every review item and the org-wide usage GROUP BY on each review list or detail view
`packages/core/src/iam/governance.ts:1169` · db-query · per-page-load · impact low (finder said medium) · effort S · plausible

- **Problem:** listReviews() loads all access_review_items for the org (lines 1185-1188) including every completed campaign, builds a view for each review, and only then filters by options.status (line 1198). It also runs #lastUsedByPrincipal (lines 1895-1915), a GROUP BY over the org's full iam_permission_usage, on each call. #reviewFor (line 1711) repeats the full-org GROUP BY for a single review even though only the item principals' usage is needed.
- **Fix:** Filter reviews by status in SQL and load items only for the reviews returned. Restrict the usage aggregate to the principal_ids present in those items (WHERE principal_id IN (...) or a join), and limit the items query to the reviews being rendered.
- **Verifier:** Partly wrong: listReviews filters by status at governance.ts:1198 before #reviewView is called, so views are not built for filtered-out reviews. The real waste is that all access_review_items are still loaded (1185-1188), and the org-wide #lastUsedByPrincipal GROUP BY runs on each list (1201) and in #reviewFor (1731). This is an admin governance page, so impact is low.

#### O259 — Access page runs one key-list query per service account
`apps/control-plane/src/routes/(dashboard)/settings/access/+page.server.ts:225` · db-query · per-page-load · impact low (finder said medium) · effort S · plausible

- **Problem:** The loop at lines 225-235 calls core.ctx.accessKeys.list(principal, { principalId }) once per service account. Each call runs its own SELECT on access_keys (packages/core/src/access-keys.ts:169-187). That is N+1 queries on every access page load, and it grows with the number of service accounts.
- **Fix:** Fetch all service-account keys for the org in one query (WHERE org_id = ? AND principal_type = 'serviceAccount') and group them in memory. Or fetch keys only when a service-account card is expanded.
- **Verifier:** access/+page.server.ts:225-235 does call accessKeys.list once per service account (N+1, confirmed), but the cost scales with the number of service accounts per org, which is normally small; the fix is valid.

#### O260 — Storage page loads and maps every share just to count them
`apps/control-plane/src/routes/(dashboard)/settings/storage/+page.server.ts:28` · db-query · per-page-load · impact low (finder said medium) · effort S · plausible

- **Problem:** Line 28 computes `shares: core.shares.list(principal).length`. shares.ts:58-66 loads every share row and calls view() (lines 608-614), which runs one share_grants SELECT per share, then sorts the result, only to take its length. This is N+1 on each storage page load.
- **Fix:** Add a count method on the shares service (SELECT COUNT(*) with the same assertRead check) and use it here.
- **Verifier:** storage/+page.server.ts:28 and shares.ts:58-66 with view() at 608-614 confirm the N+1 used only for a length, but the number of shares is typically small; a COUNT method is a valid fix.

#### O261 — Spool gap state rewrites the whole settings blob on every agent POST
`packages/core/src/telemetry-spool-gaps.ts:66` · io · per-heartbeat · impact low (finder said medium) · effort M · plausible

- **Problem:** record() (lines 66-85) reads the single settings row holding every node's spool state (up to 500 gaps per node), parses it, prunes it, and re-serializes and rewrites the whole JSON (#read/#write at lines 120-135) on every agent telemetry POST, about once a minute per node. gapsFor() and nodes() (lines 95, 114) also parse the full blob on each read. Cost grows with fleet size x gap count.
- **Fix:** Store one settings row per node (key 'telemetry.spool_gaps:<nodeId>') so a POST writes only its own small row, and read with a key-prefix query in gapsFor/nodes. Prune only the touched node's row.
- **Verifier:** record() at telemetry-spool-gaps.ts:66 does read, parse, prune, and rewrite the whole 'telemetry.spool_gaps' settings blob on every agent POST, as claimed. The blob only grows with recorded spool gaps, which are rare on a healthy fleet, so the cost is small unless many nodes have long gap histories.

#### O262 — Long-poll the pipeline claim and avoid rescanning unclaimable queued jobs on every claim
`packages/core/src/pipeline-engine.ts:1332` · db-query · per-tick · impact low (finder said medium) · effort M · plausible

- **Problem:** Each Builder node calls pipelines/claim every 3 s (apps/builder/src/pipeline/loop.ts:74-100, config.ts:315, default YOAL_PIPELINE_POLL_MS 3000), and each call runs recoverExpiredLeases() (line 1294) and selects up to 200 queued pipeline_jobs (line 1332). For every job the node cannot run because of labels, tier or runtime, it parses runsOnJson and specJson again and reloads the run and repository. A queue of jobs that no node can take therefore costs a 200-row scan plus JSON parsing about every 3 s per Builder node.
- **Fix:** Have the claim endpoint wait for a pending-job signal, as tasks/lease does, and filter labels and tiers in SQL or in a precomputed index so each claim parses only candidates the node can actually take.
- **Verifier:** Claim is at pipeline-engine.ts:1332 with a 200-row select and a 3 s default poll (config.ts:315, loop.ts:74-100), and recoverExpiredLeases runs first. Two details are off: labels are checked before specJson is parsed and before the run and repository are loaded (1333-1345), and run/repository loads are cached per claim in maps. Only jobs that match labels but fail tier reload data, so the cost depends on queue contents.

#### O263 — Run ANALYZE or PRAGMA optimize so the planner has statistics
`packages/db/src/index.ts:73` · db-index · startup · impact low (finder said low) · effort S · confirmed

- **Problem:** DISK_PRAGMAS (index.ts:73-83) set WAL, cache and mmap but never run ANALYZE or PRAGMA optimize on the control-plane database; the only ANALYZE in the repo is in a tmp bench file. Without sqlite_stat1 the planner guesses at selectivity for the many low-cardinality status columns (nodes_status_idx, deployments_status_idx, builds_status_idx, operations_status_idx, node_rollouts_status_idx) and for multi-column indexes, so it can pick a poor index on the 60-second sweep and request queries.
- **Fix:** After createDb() on a writable connection, run `PRAGMA analysis_limit = 1000; PRAGMA optimize;` (cheap, no-op when stats are fresh), and schedule `PRAGMA optimize` in the daily maintenance pass. Verify with EXPLAIN QUERY PLAN on the sweep queries before and after.
- **Verifier:** DISK_PRAGMAS at packages/db/src/index.ts:73-83 set WAL, cache and mmap, and no PRAGMA optimize or ANALYZE runs anywhere in packages, apps or scripts, so the planner has no sqlite_stat1; the claim that the only ANALYZE is in a tmp bench file is slightly off because bench-logs.tmp.ts uses only EXPLAIN QUERY PLAN, and the benefit is unmeasured.

#### O264 — Cache bundled module reads per path in the esbuild rules plugin
`apps/cli/src/worker-bundler.ts:417` · io · per-deploy · impact low (finder said low) · effort S · confirmed

- **Problem:** moduleRulesPlugin's onResolve reads the file and SHA-1 hashes it on every import occurrence that matches a rule. esbuild calls it once per importer, so a .wasm or similar file imported from several modules is read and hashed repeatedly, and nothing memoizes by resolved path.
- **Fix:** Keep a Map from resolved file path to the generated name and return early on a hit, so each rule-matched file is read and hashed once per build.
- **Verifier:** moduleRulesPlugin's onResolve at apps/cli/src/worker-bundler.ts:417-441 has no memo, so a rule-matched file imported from several importers is read and SHA-1 hashed each time. The fix is a Map keyed by resolved path. Impact is minor and build-time only.

#### O265 — Count Python modules before reading every file into memory
`apps/cli/src/python-bundler.ts:98` · memory · per-deploy · impact low (finder said low) · effort S · confirmed

- **Problem:** Every .py and vendored file is readFile'd into memory during the walk, and only afterwards does the PYTHON_MAX_MODULES check (near line 120) reject an over-limit bundle. A project that will be refused still reads its entire python_modules tree.
- **Fix:** Collect paths with walk() first, check the count and sizes against the limits, then read only the files that will be shipped (and stream or hash them as needed).
- **Verifier:** walk() in apps/cli/src/python-bundler.ts only collects paths, but the readFile loops run before the modules.length > PYTHON_MAX_MODULES check near line 120. A refused bundle therefore reads its whole python_modules tree first. This only wastes work on bundles that will be rejected.

#### O266 — Parallelise per-file asset copy and avoid a mkdir per file
`apps/cli/src/function-bundle.ts:482` · io · per-deploy · impact low (finder said low) · effort S · confirmed

- **Problem:** copyAssets walks serially, calls stat on each file after readdir already returned Dirent objects, runs mkdir -p for every file's directory, and awaits copyFile one file at a time. Large static asset trees pay several serial syscalls per file.
- **Fix:** Create each directory once, use bounded concurrency for copy and stat, and drop the redundant per-file mkdir.
- **Verifier:** copyAssets (apps/cli/src/function-bundle.ts:443-520) does serial stat, mkdir per file and copyFile. The stat is not redundant, because Dirent carries no size and the per-file and artifact limits need it. Only the per-file mkdir and the serial copy/stat are actually wasteful. Impact is on the CLI user's machine.

#### O267 — Same install-after-COPY layering in the cloud-shell CLI stage
`docker/cloud-shell/Dockerfile:22` · build-ci · per-deploy · impact low (finder said medium) · effort S · confirmed

- **Problem:** The `cli` stage does `COPY . .` then `bun install --frozen-lockfile` over the whole monorepo, so every source edit reruns the full install. Only apps/cli and its one runtime dependency are needed.
- **Fix:** Copy the lockfile and package.json files first, install, then copy the sources and run `bun run build` in apps/cli. Keep the layer cache for the install step.
- **Verifier:** docker/cloud-shell/Dockerfile:22-23 has the same copy-then-install ordering, but the scope claim is wrong: apps/cli/src imports packages/docs and packages/contracts via relative paths (e.g. apps/cli/src imports ../../../packages/contracts/src/pipeline.ts), so the layered copy must include those packages, not just apps/cli. Build-time only, so impact is low.

#### O268 — Node container has no memory or CPU cap
`docker/node/compose.yaml:17` · memory · startup · impact low (finder said low) · effort S · confirmed

- **Problem:** The node service sets no mem_limit or cpus. The systemd units in scripts/systemd cap every daemon with MemoryMax, but a node on compose can grow without bound, and a runaway agent or Caddy competes with everything else on a small host.
- **Fix:** Add `mem_limit` (for example 512m, sized from measured RSS plus headroom) and an optional `cpus` ceiling to the node service. Leave the limit well above idle RSS so GC does not run continuously, as docs/IDLE-COST.md H1 describes.
- **Verifier:** docker/node/compose.yaml service `node` (lines 17-39 and the tail) has no mem_limit or cpus, so the gap is real; any cap must stay well above idle RSS, since Bun sizes its GC headroom from the cgroup limit (docs/IDLE-COST.md H1), so a tight cap could reintroduce continuous GC.

#### O269 — Drop or narrow the informational coverage job that reruns the whole unit suite
`.github/workflows/ci.yml:290` · build-ci · per-deploy · impact low (finder said high) · effort S · confirmed

- **Problem:** The coverage job (line 266, timeout 30 min) reruns the full unit suite on every PR and main push with `bun test --coverage` and no `--parallel`, after the Test job already ran `bun run test:unit` (`--parallel=4`) at line 111. It is continue-on-error and nothing waits on it, so it is pure duplicate runner time, and it is serial and instrumented, so it is the slower of the two.
- **Fix:** Remove it from the PR path: run it only on push to main or on a schedule, or add `--coverage` to the existing Test step so the suite runs once.
- **Verifier:** The coverage job (ci.yml:266) has no needs or if gate, so it runs on every PR and main push and reruns the unit suite serially with --coverage after the Test job's test:unit --parallel=4 (ci.yml:111). It is CI-runner time only, with no effect on prod nodes, so 'high' overstates it; the waste is real.

#### O270 — Persist the ESLint cache in CI or stop using it there
`packages/eslint-config/package.json:9` · build-ci · per-deploy · impact low (finder said low) · effort S · confirmed

- **Problem:** The lint script passes `--cache --cache-location node_modules/.cache/eslint/`, but the setup-bun action only caches ~/.bun/install/cache (.github/actions/setup-bun/action.yml lines 30-36). Each CI lint step starts with an empty cache, so the flag does nothing there and only adds cache writes.
- **Fix:** Add an actions/cache step for node_modules/.cache/eslint keyed on the lockfile and source hash, or run lint without --cache when CI is set.
- **Verifier:** packages/eslint-config/package.json:9 passes --cache, and setup-bun caches only ~/.bun/install/cache (action.yml:30-36). node_modules is fresh in each job, so the cache is never reused and the flag only adds a small write. Waste is negligible.

#### O271 — Cache apt packages for the managed-data lane's Podman install
`.github/workflows/ci.yml:199` · build-ci · per-deploy · impact low (finder said low) · effort S · confirmed

- **Problem:** The managed-data-e2e job runs `apt-get update` and installs podman and uidmap from scratch on every run (lines 197-200) for PRs touching agent or helper paths. Nothing is cached, so each run pays the apt download time.
- **Fix:** Use a cache for the apt archives (for example awalsh128/cache-apt-pkgs-action), or switch to a runner image that already ships podman.
- **Verifier:** The managed-data job (ci.yml:188-189, gated on managed_data) runs apt-get update and installs podman and uidmap on every run (ci.yml:197-200) with no apt cache. The cost is a few tens of seconds per gated PR run on a 20-minute job, so impact is low.

#### O272 — Cache the derived WireGuard public key instead of spawning wg pubkey on each apply
`apps/helper/src/wireguard.ts:144` · spawn · per-deploy · impact low (finder said low) · effort S · confirmed

- **Problem:** apply() calls keygen() (line 153), which always runs `wg pubkey` (line 144) even when the private key already exists on disk. That is one extra process spawn per converge that applies WireGuard state. Converge runs on version changes and retries, so the cost is small, but the same key is re-derived every time.
- **Fix:** Keep the derived public key in memory after the first derivation, keyed on the private key's content hash or mtime. Or skip the pubkey spawn entirely in apply(), since apply does not use it.
- **Verifier:** wireguard.ts:144 runs wg pubkey inside keygen(), and apply() at 153-154 calls keygen() only for its side effect and never uses the returned publicKey. One extra spawn per apply is real. Skipping the pubkey spawn in apply is safe, but keygen's publicKey is still needed by the keygen endpoint (server.ts:382-385), so keygen itself should stay.

#### O273 — Drop spikes/* from workspaces so DuckDB and better-auth spike deps stop installing everywhere
`package.json:5` · build-ci · per-deploy · impact low (finder said medium) · effort S · confirmed

- **Problem:** The root `workspaces` glob includes spikes/*, so every `bun install` resolves spikes/duckdb's native @duckdb/node-api (spikes/duckdb/package.json:6) and spikes/cimd-bun's better-auth copy. The publish job has to hand-delete node_modules/.bun/@duckdb+* after a production install (.github/workflows/publish.yml:273) to undo this.
- **Fix:** Remove "spikes/*" from root workspaces (spikes run from their own dir with their own install), or keep spikes out of bun.lock, so CI, dev installs and the release tree never resolve DuckDB.
- **Verifier:** Root package.json:5 does include spikes/*, and spikes/duckdb/package.json:6 pulls @duckdb/node-api. Publish.yml:273 prunes @duckdb+* after install, so the release tree is already clean; the cost is CI and dev install time, not production RAM or CPU.

#### O274 — Stop hard-depending on mongodb and mysql2 in @yoal/studio
`packages/studio/package.json:18` · build-ci · per-deploy · impact low (finder said medium) · effort S · confirmed

- **Problem:** mongodb ^7.8.0 and mysql2 are plain dependencies, but packages/studio/src/registry.ts loads every driver lazily. Production installs still pull them (plus bson and mongodb-js), so the release job has to hand-rm node_modules/.bun/mongodb@*, bson@*, mysql2@* and @mongodb-js+* (.github/workflows/publish.yml:274-275).
- **Fix:** Move mongodb and mysql2 to optionalDependencies or peerDependencies of @yoal/studio, or install them only in the consumer that needs them, and drop the hand-written rm list in publish.yml.
- **Verifier:** packages/studio/package.json:18-19 lists mongodb and mysql2 as plain dependencies, and registry.ts:13-16 loads drivers lazily. Moving them to optionalDependencies would not stop installation, because bun installs optional deps unless --omit=optional, and publish uses only --omit=peer. Peer dependencies are the option that --omit=peer actually skips.

#### O275 — Collapse duplicate package versions in bun.lock with overrides
`bun.lock:1681` · build-ci · per-deploy · impact low (finder said low) · effort S · confirmed

- **Problem:** The lockfile holds several versions of the same package: nodemailer 10.2.0 (via mailauth, line 1681) and 10.3.1; esbuild 0.18.20 (line 1601), 0.25.12 (drizzle-kit, line 1671) and 0.28.2; marked 14.0.0, 16.4.2 and 18.1.3; and cn 0.3.3 (shadcn-svelte) and 0.5.2. Each copy is installed and extracted separately.
- **Fix:** Add root `overrides` for nodemailer and esbuild (or bump drizzle-kit to a release that uses esbuild 0.28) and re-run bun install to dedupe the lockfile. Check that nothing relies on the older esbuild API.
- **Verifier:** The duplicates are real in bun.lock: nodemailer 10.2.0 (1681), esbuild 0.18.20 (1601), esbuild 0.25.12 (1671), marked 14.0.0 (1693) and 16.4.2 (1685), cn 0.3.3 (1699). The suggested overrides are partly wrong. @esbuild-kit/core-utils pins esbuild ~0.18.20 and drizzle-kit needs ^0.25.4, so forcing 0.28 breaks their ranges. mermaid needs marked ^16.3.0, so an override to 18 breaks it. Only nodemailer 10.2.0 to 10.3.1 (exactly pinned by mailauth) is a safe override.

#### O276 — Remove unused declared dependencies (builder fflate, identity and mail zod, agent smtp-server)
`apps/builder/package.json:16` · build-ci · per-deploy · impact low (finder said low) · effort S · confirmed

- **Problem:** apps/builder declares fflate ^0.8.3, but its zip code uses node:zlib (apps/builder/src/zip.ts:4) and nothing imports fflate. apps/identity/package.json:20 and packages/mail/package.json:20 declare zod, which no file in those packages imports. apps/agent/package.json:26 lists smtp-server as a devDependency, which only packages/mail uses. Each extra entry adds lockfile and install work.
- **Fix:** Delete these entries and re-run bun install so bun.lock drops them. Confirm with a grep for the import before removing each one.
- **Verifier:** The unused declarations are real: nothing imports fflate in apps/builder (fflate is used by packages/core, which keeps the lockfile entry), zod is not imported in apps/identity or packages/mail, and apps/agent/package.json:26 lists smtp-server as a devDependency that only packages/mail imports. Each has one shared lockfile entry, so removing them saves essentially no install or disk. Fine as hygiene, not a meaningful saving.

#### O277 — Stop installing @sentry/node in every production tree when no DSN is configured
`apps/control-plane/package.json:75` · storage-disk · startup · impact low (finder said low) · effort S · confirmed

- **Problem:** @sentry/node ^11.11.0 is a runtime dependency of apps/control-plane. apps/control-plane/src/lib/server/sentry.ts:14 already loads it lazily, but the production install still ships its OpenTelemetry and instrumentation tree (the comment in that file cites roughly 30-50 MiB RSS when loaded). The publish prune does not remove it.
- **Fix:** Move @sentry/node to optionalDependencies, or prune it in the publish step when the release does not set a Sentry DSN, so it is not installed on boxes that never load it.
- **Verifier:** @sentry/node is a runtime dependency at apps/control-plane/package.json:75 and is lazily imported in sentry.ts:14, and publish.yml's prune list does not remove it. The RSS saving is already gone when Sentry is off, so the real gain is only on-disk install size. Moving it to optionalDependencies would not skip install under the current bun install flags, so the peer or conditional-prune route is the one that works.

#### O278 — Drop the React runtime from the usage dashboard or swap it for a lighter UI layer
`apps/usage/package.json:25` · frontend-bundle · per-page-load · impact low (finder said medium) · effort L · confirmed

- **Problem:** apps/usage adds react 19.3.1 and react-dom 19.3.1 as runtime dependencies. apps/usage/src/server.ts:8 imports ui/index.html, so Bun bundles the full React runtime into the operator dashboard, which is a small admin UI. The rest of the platform uses Svelte, so the stack is split for no gain.
- **Fix:** Rewrite the usage dashboard in Svelte to match the control plane, or at minimum alias react to preact/compat to shrink the client bundle. Measure the bundle with `bun build` output size before and after.
- **Verifier:** apps/usage/package.json:25-26 lists react and react-dom as runtime deps, and apps/usage/src/server.ts:8 imports ui/index.html with React components under ui/. However, publish.yml:263 excludes apps/usage from the host tarball, and the collector is built separately by deploy.sh. The cost is the operator dashboard bundle, not idle RAM or CPU on the prod nodes.

#### O279 — Split typecheck, lint and migration checks out of the serial Test job
`.github/workflows/ci.yml:110` · build-ci · per-deploy · impact low (finder said high) · effort M · confirmed

- **Problem:** The Test and type-check job runs test:unit, then about 20 tsc passes (`bun run check`), `check:scripts`, eslint, `check:migrations` and the CLI build, all in one serial job with a 30 min timeout. Wall-clock is the sum of all of them, and publish.yml's ci-gate (line 87 there) waits for this job.
- **Fix:** Run the static checks (check, check:scripts, lint, check:migrations) as parallel jobs. Keep one aggregate job named "Test and type-check" so the publish gate's check-run name still matches.
- **Verifier:** The Test and type-check job (ci.yml:76-77, 30 min timeout) runs test:unit, check, check:scripts, lint, check:migrations and the CLI build serially, and publish.yml's gate matches that check-run name (publish.yml:83-88). Splitting cuts wall-clock but not total runner minutes, and it is CI-only, so impact is low.

#### O280 — Remove the duplicate TypeScript compiler (root 7.x vs 6.x in lint and control-plane)
`package.json:37` · build-ci · per-deploy · impact low (finder said low) · effort M · confirmed

- **Problem:** The root pins typescript ^7.0.2 (line 37), but apps/control-plane/package.json:58 and packages/eslint-config/package.json:15 pin typescript ^6.0.3. The lockfile installs both, because typescript-eslint's peer range is <6.1.0. Two compilers means two large installs and two tsc binaries.
- **Fix:** Align on one compiler. Keep TypeScript 6 for the lint and control-plane toolchain and drop the root 7.x pin, or move the root check scripts onto the same version once typescript-eslint supports 7.
- **Verifier:** Root typescript ^7.0.2 at package.json:37 and typescript ^6.0.3 at apps/control-plane/package.json:58 and packages/eslint-config/package.json:15 are both in bun.lock (lines 1539, 1625, 1629). typescript-eslint's peer range of <6.1.0 at bun.lock:1627 is the stated reason. This only affects dev and CI installs; the root devDependency is not in the production tree.

#### O281 — Share one findmnt and lsblk read across the volume checks in a single start
`apps/helper/src/systemd.ts:707` · spawn · per-deploy · impact low (finder said low) · effort S · plausible

- **Problem:** verifyMount() runs `findmnt -J` and `lsblk -J`, which walk the full mount table and every block device. resolveDataDir() (707) and resolveAppVolumeMounts() (743) each call it on their own, and app-volumes.ts base() keeps its own `verified` map. One workload start can run the pair two or three times for the same node volume, and the verified Set at systemd.ts:726 only covers a single call.
- **Fix:** Pass one verification cache (or a short-lived inventory memo) through the start path, so each node volume is verified once per apply.
- **Verifier:** systemd.ts:707 (resolveDataDir) and systemd.ts:743 (resolveAppVolumeMounts) both call verifyMount, which runs findmnt and lsblk, and both sit inside the same apply() (777 to 1270). resolveAppVolumeMounts already dedupes within one call via its verified Set. The claimed 2-3 repeats only happen when workload.volumeId and an app-volume nodeVolumeId are the same node volume, which is a runtime fact I cannot check. Per deploy only.

#### O282 — Narrow the functions path filter so the 60-minute real-node lane runs less often
`.github/workflows/ci.yml:56` · cost · per-deploy · impact low (finder said medium) · effort S · plausible

- **Problem:** The filter that gates function-e2e (a 60 min job on a real node) matches the whole `packages/` prefix. Almost any PR that touches a package, including docs, site-config, mail and studio, starts that expensive lane.
- **Fix:** Replace `packages/` with the specific packages the function path imports, and check that list against the import graph of tests/e2e/function-suite.e2e.ts.
- **Verifier:** The packages/ prefix in the function-e2e filter (ci.yml:56, gating the job at line 215) is real and broad. Narrowing it needs an import-graph check of the node install, since missing a transitive dependency would produce false negatives. This is CI cost only.

#### O283 — Filter the completed/failed failover scan in SQL instead of loading all history
`packages/core/src/database-replica-service.ts:1362` · db-query · rare · impact low (finder said low) · effort S · confirmed

- **Problem:** applyPurged (line 1346) runs whenever a node reports purgedDatabases. It then loads every completed or failed databaseFailovers row ever recorded (no time bound and no node filter) and checks in JS whether the row belongs to that node. The same unbounded scan appears at line 1094. This table only grows, so the cost rises with history.
- **Fix:** Add the node and null-column conditions to the WHERE clause (toNodeId = nodeId AND replicaPurgedAt IS NULL, or fromNodeId = nodeId AND oldPurgedAt IS NULL), and apply the same filter at line 1094 where it fits.
- **Verifier:** applyPurged (database-replica-service.ts:1346-1366) and purgesForNode (line 1080-1094) both scan databaseFailovers with no node or time filter, but the status IN ('completed','failed') filter already exists, and the rarity claim is wrong for line 1094: purgesForNode is called from desired-state/databases.ts:41 on every desired-state build for every node, so that scan runs per poll; the table only grows with failover events, so the cost is still small.

#### O284 — Bound the retention scan of ok backups per database
`packages/core/src/databases.ts:2280` · db-query · rare · impact low (finder said low) · effort S · confirmed

- **Problem:** The retention sweep loads every ok backup for each database (no LIMIT, then .all()) just to find the newest one that is still reachable. The newest reachable backup is usually the first row, so most of the loaded rows are discarded.
- **Fix:** Iterate with .limit(N) in batches, or query the newest few rows and stop at the first describeRecorded(...).available match.
- **Verifier:** The per-database good-backup load (databases.ts:2283-2290) runs only once per DB that has an expired candidate, but the suggested fixed .limit(N) is unsafe: if the newest reachable backup is beyond N, newest becomes null and the expired backup that is actually the last restorable one gets deleted, so batching until a describeRecorded(...).available match is the only behaviour-preserving fix.

#### O285 — Reuse one user-list read in the import path
`packages/core/src/user-pools.ts:632` · db-query · rare · impact low (finder said low) · effort S · confirmed

- **Problem:** The importer calls listUsers twice, at line 632 for existingEmails and at line 737 for emailToId. Each call loads every user with full row mapping and metadata parsing, and both are needed only for email to id lookups.
- **Fix:** Run one SELECT id, email FROM user_pool_users WHERE pool_id = ? into a Map and use it for both checks, extending it with the rows just created.
- **Verifier:** The importer calls listUsers twice: user-pools.ts:632 for existingEmails and :737 for emailToId, the second after the new rows are created. Both are import-only, so the impact is low. A single id/email SELECT with the rows just created added to the map is a valid fix.

#### O286 — Batch the per-version secret deletes instead of awaiting each one in a loop
`apps/control-plane/src/lib/server/mcp/secrets.ts:186` · db-query · rare · impact low (finder said low) · effort S · confirmed

- **Problem:** delete_secret awaits core.secrets.delete once per version in a for loop, so each version is a separate write and audit round-trip performed in series.
- **Fix:** Add a core.secrets.deleteVersions(principal, ids) batch that runs in one transaction, or use Promise.all if the service call is safe to run concurrently. This is a rare user-initiated path, so it is low priority.
- **Verifier:** secrets.ts:186 awaits core.secrets.delete per version in a loop. Each call does its own DB update and audit record (packages/core/src/secrets.ts:212-230). The loop is real but rare and low-impact. Promise.all would not help much, since the DB work is synchronous SQLite, so a batch transaction is the meaningful fix; the audit must still record per version.

#### O287 — Prune MemberStatusCache entries for workloads that left the node
`apps/agent/src/member-status-cache.ts:67` · memory · rare · impact low (finder said low) · effort S · confirmed

- **Problem:** retain() is defined to drop cache entries for workloads no longer on this node, but nothing calls it (grep finds no caller). fresh() adds an entry for every workload ID ever probed (line 36), so the map grows with each project deploy and never shrinks, in a process capped at 192 MB.
- **Fix:** Call memberStatusCache.retain(...) from the same place the desired-state reconcile prunes workloads, or delete the entry when a member leaves desired state.
- **Verifier:** MemberStatusCache.retain() at member-status-cache.ts:67 has no caller; the only retain() in apps/agent/src is WorkloadIdentity's own method in workload-identity.ts:86. fresh() adds an entry per probed workload (:36-38) and nothing removes it, so the map grows with deploys. Each entry is tiny, so this is a slow leak, not a hot path.

#### O288 — Check the pipeline service's running state once per health iteration
`apps/helper/src/pipeline-jobs.ts:888` · spawn · rare · impact low (finder said low) · effort S · confirmed

- **Problem:** In waitHealthy(), when there is no healthCmd, running() runs at line 888 and again at line 893 on every 2 s iteration, so each iteration spawns two `podman container inspect` processes for the same answer.
- **Fix:** Evaluate `const isRunning = await running()` once per iteration, derive ok from it when there is no healthCmd, and reuse it for the break check.
- **Verifier:** pipeline-jobs.ts:884-893: without healthCmd, `ok` is running() and the break check calls running() again on the same iteration when ok is false, so two `podman container inspect` forks per 2 s loop. Only during service startup, hence low.

#### O289 — Poll BuildKit's socket at 250 ms but check the container state less often
`apps/helper/src/pipeline-jobs.ts:986` · spawn · rare · impact low (finder said low) · effort S · confirmed

- **Problem:** waitBuildkit() spawns `podman container inspect` on every 250 ms tick until the socket appears, with a 60 s deadline. That is up to about 240 forks per build, while the socket usually appears after a few seconds.
- **Fix:** Keep the fs.stat socket check at 250 ms, and run the podman inspect only every 8th tick (about every 2 s) or after a fixed number of misses.
- **Verifier:** pipeline-jobs.ts:986-998: fs.stat on the socket every 250 ms, and podman container inspect on every miss, bounded by BUILDKIT_READY_TIMEOUT_MS = 60 s (pipeline-jobs.ts:50), so up to about 240 forks per build. Low, once per build.

#### O290 — Hash the airgap bundle by streaming, not by reading it whole
`apps/helper/src/kubernetes-component.ts:238` · memory · rare · impact low (finder said low) · effort S · confirmed

- **Problem:** sha256File() calls readFileSync() on the whole k3s airgap tarball, which is hundreds of MB, and ensureAirgap() calls it at line 220 on every install for each minor. That blocks the event loop and holds the whole file in memory when a streamed hash would use a small buffer.
- **Fix:** Hash with createReadStream piped into createHash, and await it so the event loop is not blocked. Alternatively, record the verified digest next to the file and skip the re-hash when size and mtime are unchanged.
- **Verifier:** kubernetes-component.ts:238-240 sha256File uses readFileSync on the whole airgap bundle, called at line 220 only when the target already exists and before the download. Streaming the hash is a correct fix. Per install of an already-present bundle, so low.

#### O291 — AI gateway ejection map is never pruned
`apps/ai-gateway/src/server.ts:335` · memory · rare · impact low (finder said low) · effort S · confirmed

- **Problem:** ejectedUntil is keyed by copyId and only ever set (lines 1051 and 1441). Expired entries are never deleted, so the map grows with every copy id seen over the process lifetime.
- **Fix:** Delete entries whose deadline has passed when they are read (around line 2470), or sweep them on the existing timer.
- **Verifier:** apps/ai-gateway/src/server.ts:335 ejectedUntil is only set at lines 1051 and 1441 and read with a default at 2470; expired entries are never deleted. Growth is bounded by distinct copy ids over the process lifetime, which is small in practice, so low (rare).

#### O292 — Enable incremental type-checking shared by the workspace tsc runs
`tsconfig.base.json:2` · build-ci · per-deploy · impact low (finder said medium) · effort M · plausible

- **Problem:** `bun run check` (package.json line 7) runs `tsc -p . --noEmit` in about 20 workspaces. Each one re-type-checks shared packages such as packages/core, contracts and db from source, and tsconfig.base.json sets neither `incremental` nor project references, so nothing is reused between workspaces or runs.
- **Fix:** Set `incremental` with a per-workspace tsBuildInfoFile, or move to `tsc -b` with project references, and cache the .tsbuildinfo files in CI. Measure first, since TypeScript 7 is already native and the gain may be smaller than with tsc 5.
- **Verifier:** tsconfig.base.json (line 2 starts compilerOptions) has no incremental, composite or tsBuildInfoFile, and no root, apps/*, packages/* or scripts tsconfig overrides it, so nothing is reused. The size of the gain needs measurement, and the benefit is CI-only.

#### O293 — Replace the 20-second API poll in the publish CI gate with an event trigger
`.github/workflows/publish.yml:87` · polling · per-deploy · impact low (finder said low) · effort M · plausible

- **Problem:** The ci-gate job polls `gh api .../check-runs` every 20 s for up to 130 iterations (about 43 min) to see whether the CI job on this commit finished. That is about 130 API calls per release, and the wait holds a runner.
- **Fix:** Trigger publish from a `workflow_run` on the CI workflow, or wait with `gh run watch` on the CI run, so the gate runs once when CI completes instead of polling.
- **Verifier:** publish.yml:87-96 does poll check-runs every 20 s for up to 130 iterations, so the polling is real. The ~130 calls per release is only a worst case, since the gate exits once CI completes, and the runner hold is CI-side. The workflow_run change is a behaviour change to the release pipeline.

#### O294 — Avoid a DB query per eligible node in replica placement
`packages/core/src/database-replica-placement.ts:97` · db-query · rare · impact low (finder said low) · effort M · confirmed

- **Problem:** Inside the loop over eligible nodes, ctx.disks.plan('databases', target, node.id) runs a disks query for a named storage target on every node, and then ctx.disks.pick runs bestDisk per node. This only runs on replica placement, so the cost is bounded by fleet size.
- **Fix:** Hoist the plan lookup out of the loop when the target is a named disk, or query the disks for all eligible nodes once and pick from that map.
- **Verifier:** database-replica-placement.ts:97 calls ctx.disks.pick(ctx.disks.plan('databases', target, node.id), ...) inside the loop over eligible nodes. The plan depends on nodeId, so only the named-disk case can be hoisted as the fix says. The loop runs only on replica placement and is bounded by fleet size, so the impact is low.

#### O295 — Batch or parallelise the per-message round trips in queue redrive and stream peek
`apps/agent/src/node-tasks.ts:338` · network · rare · impact low (finder said low) · effort M · confirmed

- **Problem:** queueRedrive (line 337-349) and streamPeek (line 383) fetch each message with a sequential messageAt (STREAM.MSG.GET) round trip, so reading or moving N messages costs N serial NATS requests on the broker's JetStream API. This runs for on-demand admin tasks.
- **Fix:** Use a pull consumer with a batch fetch for peek, or run the GETs with bounded concurrency (for example 8 at a time) and keep the order by sequence number.
- **Verifier:** queueRedrive (node-tasks.ts:337-349) and streamPeek (around line 391) both call messageAt sequentially, and messageAt issues STREAM.MSG.GET (line 441). Peek parallelisation is safe. For redrive, bounded-concurrency GETs are safe only if publish and delete stay in sequence order, so the fix should not reorder the republish and delete steps. The task is on-demand admin work, so the impact is low.