# Test lanes

Yoal's tests run in lanes. A lane is a set of tests with one entry point, one kind of machine and
one trigger. The **unit lane** is what `bun test` runs at the repository root; everything else is
opt-in locally and gated in CI. `bunfig.toml` keeps the root `bun test` to the unit lane by
ignoring `tests/e2e/`, `tests/object-store/`, `tests/harnesses/`, `tests/lab/`, `tests/testbed/`
and `spikes/` (D493).

`bun run verify` at the root runs everything a pull request needs locally: type-checks, lint,
migration checks and the unit lane ([CONTRIBUTING.md](../CONTRIBUTING.md)).

## Lanes

| Lane | Trigger (CI) | Runner | Command | Needs |
|---|---|---|---|---|
| Unit | every PR and main push (`ci.yml` → test) | ubuntu-latest | `bun run test:unit` (or `bun test`) | Bun. Telemetry tests need ClickHouse: CI starts one; locally `bun run dev:clickhouse`, or they skip |
| Coverage | main push only (`ci.yml` → coverage, informational) | ubuntu-latest | `bun run test:coverage` | As the unit lane; writes `coverage/` |
| Migrations and schema parity | every PR and main push (`ci.yml` → test) | ubuntu-latest | `bun run check:migrations` | Git history for the append-only check (`YOAL_MIGRATION_BASE_REF`, default `HEAD`) |
| Control plane REST + MCP OAuth | every PR and main push (`ci.yml` → e2e) | ubuntu-latest | `bun run test:e2e:control-plane` | A free port (`YOAL_E2E_PORT`, default 5173); starts and stops its own dev server |
| Control plane operations, orgs | manual | your machine | `YOAL_BASE=http://localhost:<port> bun apps/control-plane/tests/{operations,orgs}.e2e.ts` | A dev server you start with `YOAL_DEV_PASSWORD_LOGIN=1` and a fresh data dir |
| Managed data | PRs touching data paths, every main push (`ci.yml` → managed-data-e2e) | ubuntu-latest | `YOAL_E2E_ENGINE=podman bun tests/e2e/managed-data.e2e.ts` | Podman (or Docker); skips with exit 0 when neither is usable ([docs/TESTING.md](../docs/TESTING.md)) |
| Function suite | PRs touching the function path, every main push (`ci.yml` → function-e2e) | ubuntu-24.04, whole runner | `sudo -E bun tests/e2e/function-suite.e2e.ts --target local --out <dir>` | A disposable Linux machine (it installs a real node), or `--target` a Lima VM ([docs/TESTING.md](../docs/TESTING.md)) |
| Endpoint gateway | manual | your machine | `bun tests/e2e/endpoint-gateway.e2e.ts` | Docker with privileged containers; real Podman networks, nftables and ufw inside one container, about 20 s |
| Studio plugins | manual | your machine | `YOAL_E2E_STUDIO=1 YOAL_E2E_ENGINE=docker bun run test:studio` | Docker or Podman; pulls Postgres, MySQL, MongoDB, Valkey and Redis images |
| Pipelines | manual | your machine | `bun tests/e2e/pipelines.e2e.ts` | bash and git (direct mode, no sandbox) |
| Pipelines on Linux | manual | macOS or Linux | `bun tests/e2e/pipelines-linux.e2e.ts` | A Podman machine VM; builds and runs the real helper and builder units |
| Registry pipeline | manual | your machine | `bun tests/e2e/registry-pipeline.e2e.ts` | Docker (zot, image builds) |
| Object-store conformance | manual | your machine | `bun tests/object-store/conformance.e2e.ts [rustfs] [azurite] [gcs]` | Docker or Podman for the emulators; never a real cloud |
| Object-store managed data | manual | your machine | `bun tests/object-store/managed-data.e2e.ts` | As above, plus a Postgres 17 container |
| Error-tracker harnesses | manual | your machine | `cd tests/harnesses/error-tracker && ./setup.sh && ./run.sh` | npm, Composer and Go for the real Sentry SDKs ([README](./harnesses/error-tracker/README.md)) |
| HA simulation | every PR and main push (`ha.yml` → ha-sim) | ubuntu-latest | `bun tests/ha/sim/run.ts --runs 2000`; its unit tests run in the unit lane | Bun only |
| HA integration | PRs and main pushes touching HA paths (`ha.yml` → ha-integration) | ubuntu-24.04 | `bun tests/lab/lab.ts up`, then `bun tests/ha/scenarios/*.ts` | A Linux host for the nested-container lab ([lab README](./lab/README.md)) |
| HA chaos, VM form, soak | weekly schedule or manual dispatch (`ha.yml`) | self-hosted `yoal-lab` | `bun tests/ha/scenarios/<family>.ts`, `bun tests/lab/vm/lab-vm.ts up` | The lab runner; Lima for the VM form |
| Lab tooling | manual | your machine | `bun test --path-ignore-patterns='spikes/**' tests/lab` | Bun only (unit tests for the lab and AWS helpers) |
| Testbed | manual | GCP or your own machines | `tests/testbed/tb <name> up \| prepare \| fsbench \| down` | Terraform, Ansible and cloud credentials ([README](./testbed/README.md)); costs money |
| Pooled filesystem | PRs and main pushes touching `crates/` (`yoal-pool.yml`) | ubuntu-latest | `cargo test` in `crates/yoal-pool` | Rust; the mount tests need root, FUSE and tmpfs ([docs/POOLFS.md](../docs/POOLFS.md)) |
| Docs site | PRs and main pushes touching docs (`docs.yml`) | ubuntu-latest | `bun test packages/docs` and `bun run docs:build` | Bun only |
| Shell scripts | every PR and main push (`ci.yml` → shellcheck) | ubuntu-latest | `shellcheck install.sh scripts/*.sh .githooks/*` | shellcheck |

## Adding a test

- A fast, hermetic test (no containers, no network beyond 127.0.0.1, no root) is a unit test:
  name it `*.test.ts` next to the code. The unit lane picks it up.
- Anything that needs a container engine, a real node, a VM or a cloud belongs in a lane above. Put
  it under `tests/` (or `apps/control-plane/tests/` for dashboard e2e), give it a `*.e2e.ts` entry
  point or keep it under an ignored directory, document its command in the file header, and add a
  row to this table.
- Don't retry an invariant test to make it pass (CLUSTERING §19.5): a second-attempt pass is a fail.
