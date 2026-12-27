# Prometheus metrics (`/metrics`)

Yoal exports Prometheus text so you can chart your own usage in Grafana (D16, D104). There is
no scraper to run on the Yoal side: point Prometheus, Grafana Alloy or Grafana Agent at the
control plane.

## Who sees what

| Request | Result |
|---|---|
| `GET /metrics`, no credentials | Fleet summary: nodes, disks, certificate expiry and platform-wide traffic series. It is **not** tenant-free. Off when Platform → Telemetry & metrics → Metrics export → *Public fleet summary* is off (then 401). |
| `GET /metrics` with `Authorization: Bearer yoal_…` (or a dashboard session) | Every enabled section for **the key's organisation only**. Needs `metrics:read`; sections the key cannot read (`project:read`, `database:read`, `storage:read`, `broker:read`) are left out. |
| `GET /metrics/<section>[/<name>]` | One section, or one app / database / storage instance / broker. Always needs a key. |
| An `Authorization` header that does not resolve | 401, never the public view. |

The same paths work under `/api/v1/metrics/...`.

| Path | Contents | Permission |
|---|---|---|
| `/metrics/usage` | Quota usage and limits | `project:read` |
| `/metrics/apps`, `/metrics/apps/<slug>` | Per-app state, plus that app's traffic and volumes. `/metrics/projects/...` is an alias | `project:read` |
| `/metrics/traffic[/<slug>]` | Last-hour traffic per app only | `project:read` |
| `/metrics/databases[/<name>]` | Managed databases | `database:read` |
| `/metrics/storage[/<name>]` | Object storage instances | `storage:read` |
| `/metrics/brokers[/<name>]` | Queue brokers, plus one series family per stream | `broker:read` |
| `/metrics/volumes[/<slug>]` | App volumes | `project:read` |
| `/metrics/cron[/<name>]` | Cron schedules: enabled, consecutive failures, runs and failures in 24 h, last duration, next run ([CRON.md](./CRON.md) §6) | `cron:read` |
| `/metrics/platform` | Nodes, disks and, for an authenticated platform read, HA/lease/steering series | platform read (`platform:read`) |

With hundreds of apps, give each Grafana dashboard its own scrape job on the narrowest path it
needs. For example, scrape `/metrics/usage` every 5 minutes and `/metrics/apps/shop` every 30
seconds.

## Prometheus config

```yaml
scrape_configs:
  - job_name: yoal-apps
    scheme: https
    metrics_path: /metrics/apps
    scrape_interval: 60s
    authorization:
      credentials: yoal_...   # Settings → API keys, scope metrics:read (+ project:read)
    static_configs:
      - targets: ['control.example.com']
```

Then add Prometheus as a data source in Grafana.

## Metric reference

Every series is a gauge. Traffic and database activity are **rolling last-hour windows**
(`*_1h`), not monotonic counters, so chart them directly rather than through `rate()`. The
telemetry store's TTL would make a running total go backwards.

**Org** (`/metrics`, `/metrics/usage`)

- `yoal_quota_used{metric,unit}`, `yoal_quota_limit{metric,unit}` (absent when unlimited),
  `yoal_quota_used_ratio{metric}`. `metric` is a quota key from docs/QUOTAS.md. `egressBytes` is
  a 30-day sum.

**Apps** (label `project` = slug)

- `yoal_project_info{project,name,runtime,placement}`, `yoal_project_created_timestamp_seconds`
- `yoal_project_deployments{status}`, `yoal_project_last_deploy_timestamp_seconds`,
  `yoal_project_release_bytes`
- `yoal_project_builds_24h{status}`, `yoal_project_build_duration_seconds_avg_24h{status}`
- `yoal_project_workload_up{runtime}`, `yoal_project_workload_memory_limit_bytes`,
  `yoal_project_workload_cpu_limit`
- `yoal_project_domains{status}`
- Traffic (needs the telemetry store): `yoal_project_http_requests_1h{status_class}`,
  `yoal_project_http_response_bytes_1h`, `yoal_project_http_duration_p50_ms_1h`,
  `yoal_project_http_duration_p95_ms_1h`
- Volumes: `yoal_project_volume_ready{volume}`, `yoal_project_volume_size_bytes`,
  `yoal_project_volume_used_bytes`

**Databases** (labels `database`, `database_id`)

- `yoal_database_info{engine,version}`, `yoal_database_running`,
  `yoal_database_{memory_limit_bytes,cpu_limit,storage_limit_bytes}`, `yoal_database_size_bytes`
- Latest sample: `yoal_database_up`, `_connections`, `_max_connections`, `_memory_bytes`,
  `_pooler_up`, `_pool_active`, `_pool_idle`, `_pool_waiting`, `_pool_saturation`,
  `_pool_avg_wait_ms`
- Last hour: `yoal_database_transactions_1h{result}`, `yoal_database_tuples_1h{op}`,
  `yoal_database_blocks_1h{source}`, `yoal_database_deadlocks_1h`, `yoal_database_temp_bytes_1h`
- Engines other than Postgres (D524): `yoal_database_items`, `yoal_database_engine_memory_bytes`,
  `yoal_database_engine_memory_limit_bytes`, `yoal_database_queries_1h`,
  `yoal_database_slow_queries_1h`, `yoal_database_failed_queries_1h`,
  `yoal_database_network_bytes_1h{direction}`, `yoal_database_evicted_keys_1h`,
  `yoal_database_expired_keys_1h`. A series is exported only for engines that report it.
- Replication and durability (W15): `yoal_database_primary_generation`,
  `yoal_database_durability_effective{durability}`, `yoal_database_sync_state{state}`,
  `yoal_database_replica_status{node,node_id,status}`,
  `yoal_database_replica_streaming{node,node_id}`,
  `yoal_database_replica_lag_seconds{node,node_id}`,
  `yoal_database_replica_lag_bytes{node,node_id}`,
  `yoal_database_replica_is_sync{node,node_id}` (1 for the member the lease records as
  synchronous), and `yoal_database_sync_member{node=""}` 1 when there is none.

**Object storage** (labels `storage`, `storage_id`)

- `yoal_storage_info{engine,version,public}`, `yoal_storage_running`,
  `yoal_storage_{memory_limit_bytes,storage_limit_bytes}`, `yoal_storage_used_bytes`,
  `yoal_storage_objects`, `yoal_storage_up`, `yoal_storage_buckets`, `yoal_storage_memory_bytes`

**Queue brokers** (labels `broker`, `broker_id`; D123, [BROKERS.md](./BROKERS.md) §7)

- `yoal_broker_info{engine,version}`, `yoal_broker_running`,
  `yoal_broker_{memory_limit_bytes,cpu_limit,storage_limit_bytes}`, `yoal_broker_store_bytes`,
  `yoal_broker_messages` (the last good sample, so they survive ClickHouse being off)
- Latest sample: `yoal_broker_up`, `_connections`, `_streams`, `_consumers`,
  `_memory_store_bytes`, `_pending`, `_ack_pending`, `_redelivered`,
  `_oldest_message_age_seconds`, `_memory_bytes`
- Last hour: `yoal_broker_published_1h`, `yoal_broker_messages_1h{direction}`,
  `yoal_broker_bytes_1h{direction}` (`in` = sent by clients), `yoal_broker_slow_consumers_1h`
- Per stream, from the newest listing (labels `stream`, `queue` = the function queue or empty):
  `yoal_broker_stream_{messages,bytes,consumers,pending,ack_pending,redelivered}`,
  `yoal_broker_stream_oldest_message_age_seconds`, plus
  `yoal_broker_streams_timestamp_seconds` for when the node took the listing. At most 200
  streams per broker.

Brokers are not in the public fleet summary.

**Fleet** (public `/metrics`, `/metrics/platform`). The anonymous public summary includes the node, disk, certificate and traffic series below; the W15 HA, lease and steering series are returned only for an authenticated `metrics:read` platform scrape.

- `yoal_nodes_total`, `yoal_nodes_online`, `yoal_projects_total`, `yoal_deployments_active`,
  `yoal_storage_bytes`, `yoal_agent_desired_version_info{version}`
- `yoal_node_up{node,mode}`, `yoal_node_info{status,agent_version}`,
  `yoal_node_last_heartbeat_timestamp_seconds`, `yoal_node_cpu_percent`, `yoal_node_load1`,
  `yoal_node_memory_{used,total}_bytes`, `yoal_node_disk_{used,total,free}_bytes`,
  `yoal_node_uptime_seconds`, `yoal_node_cert_expiry_timestamp_seconds{host}`
- Disks: `yoal_volume_up{node,volume,kind,tier}`, `yoal_volume_size_bytes`,
  `yoal_volume_free_bytes` (D80). The names predate disks and stay; `volume` is the disk name and
  `tier` is `fast` or `bulk` ([STORAGE.md](./STORAGE.md)).
- **Authenticated platform scrape only** — these name tenants, databases, nodes and leases, so the
  anonymous public `/metrics` never includes them (it still includes the node/disk/certificate and
  traffic series above). HA levels (W15): `yoal_ha_declared_level{project,project_id,level}`,
  `yoal_ha_effective_level{...}`, `yoal_ha_effective_below_target{project,project_id}` (1 when the
  weakest live resource is under the declaration; `ha.effective_below_target` alerts after 5 min),
  `yoal_ha_level_blockers{project,project_id}`, and
  `yoal_ha_level{kind,resource,level}` (0=L0 … 3=L3) per live resource.
- Leases (W15): `yoal_control_lease_holder{holder}`, `yoal_control_lease_epoch`,
  `yoal_control_lease_expires_timestamp_seconds` (present while a control-plane lease exists), and
  per database `yoal_database_lease_holder{node,node_id}`,
  `yoal_database_lease_generation`, `yoal_database_lease_epoch`,
  `yoal_database_lease_observed_timestamp_seconds`, `yoal_database_generation`,
  `yoal_database_member_epoch`. The database member report carries the lease epoch/generation but
  not its expiry; the arbiter is the authority, so `observed_timestamp_seconds` is how fresh the
  member's view is.
- Steering (W15): `yoal_steering_active`, `yoal_steering_driver_info{driver,stacked}`,
  `yoal_steering_findings{driver}`, `yoal_steering_healthy{driver}`,
  `yoal_steering_ingress_node_ready{node,node_id,zone}`.
- Public `/metrics` only: `yoal_http_requests_total{host}`, `yoal_http_errors_total`,
  `yoal_bytes_total` (last hour), and `yoal_database_*` / `yoal_storage_*` keyed by id.

**Scrape meta**: `yoal_scrape_duration_seconds`, `yoal_telemetry_up` (0 when ClickHouse is not
installed or not reachable; traffic and live samples are then absent),
`yoal_scrape_truncated{section="apps"}`.

## Platform → Telemetry & metrics → Metrics export (owner)

Stored in the `settings` table (`metrics_export`). A change applies to the next scrape, with no
restart.

| Setting | Default | Effect |
|---|---|---|
| Public fleet summary | on | Unauthenticated `GET /metrics`. Turn it off, or restrict the path in Caddy, if the platform origin is public. |
| Sections | all on | A disabled section is skipped in `/metrics` and 404s on its own path. Traffic is the costliest because it reads ClickHouse. |
| Cache | 15 s | Rendered scrapes are reused per org, path and permission set. Concurrent scrapes share one render. 0 turns caching off. |
| Max apps per scrape | 500 | Caps `/metrics` and `/metrics/apps` (alphabetical by slug). `yoal_scrape_truncated` reports a cut. Per-app paths are never capped. |

## Cost

A scrape runs a fixed set of grouped SQLite queries for each section: one per kind of resource,
batched over every app in scope. It also runs at most six ClickHouse queries, filtered to the
ids in scope. Cost therefore grows with the number of series written, not with the number of
queries. Code: `packages/core/src/metrics-export.ts`, `TelemetryStore.scrapeSamples`.
