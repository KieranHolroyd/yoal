# Contributing to Yoal

Bug reports, ideas and pull requests are welcome. Before you start on a larger change, read
[docs/DESIGN.md](docs/DESIGN.md) and [docs/DECISIONS.md](docs/DECISIONS.md) and open an issue
first: many trade-offs are already settled there, with the options that were rejected.
[docs/README.md](docs/README.md) indexes every design doc.

## Set up

You need **Bun 1.4.4** (CI's pin; any 1.4.x works locally) and git. Optional: ClickHouse for
telemetry tests and dashboards, Podman or Docker for the container test lanes, Rust for
`crates/yoal-pool`.

```sh
bun install                      # also points git at .githooks (the `prepare` script)
bun run dev:clickhouse --background   # optional: telemetry store on 127.0.0.1:18123

cd apps/control-plane
YOAL_DEV_PASSWORD_LOGIN=1 YOAL_DATA_DIR=.data bun run dev
```

The [README's Development section](README.md#development) covers the CLI and running an agent
against the dev server.

The repository is a Bun workspace (`package.json` → `workspaces`, locked in `bun.lock`): `apps/*`
are the programs, `packages/*` the shared libraries, `crates/yoal-pool` the Rust pooled
filesystem, `tests/` the non-unit test lanes, `docs/` the design. There is no pnpm or npm
workspace; use `bun install` and commit `bun.lock`.

## Before you open a pull request

```sh
bun run verify
```

That is what CI's test job runs, as separate steps:

| Script | What it does |
|---|---|
| `bun run check` | Type-check every workspace package (`tsc`, `svelte-check`) and run the IAM guard (`scripts/lint-iam.ts`: no authorization by role name). |
| `bun run check:scripts` | Type-check `scripts/` (`scripts/tsconfig.json`). |
| `bun run lint` | ESLint over the TypeScript in `apps/`, `packages/`, `scripts/` and `tests/` with the shared config in `packages/eslint-config`. |
| `bun run check:migrations` | Migration history is append-only and gap-free, and every migration applied to a fresh SQLite database matches `packages/db/src/schema.ts`. |
| `bun run test:unit` | The unit lane: `bun test` in four workers. |

Lint starts lenient: the recommended rules minus a baseline of rules the existing code breaks,
listed with their counts in `packages/eslint-config/eslint.config.js`. To tighten one, fix its
findings and delete its line. Don't reformat files you are not otherwise changing. The dashboard
(`apps/control-plane`) also has its own Prettier + Svelte lint (`bun run --cwd apps/control-plane
lint`); format the files you touch there with `bun run --cwd apps/control-plane format`, scoped to
your files.

## Tests

A root `bun test` runs the unit lane only; `bunfig.toml` ignores the lanes that need containers,
nodes or clouds. [tests/README.md](tests/README.md) lists every lane with its trigger, runner,
command and requirements. The ones you are most likely to need:

- **Control plane REST + MCP OAuth**: `bun run test:e2e:control-plane` starts a throwaway dev
  server, runs both suites and stops it. Set `YOAL_E2E_PORT` if 5173 is taken.
- **Managed data**: `YOAL_E2E_ENGINE=podman bun tests/e2e/managed-data.e2e.ts` needs Podman or
  Docker ([docs/TESTING.md](docs/TESTING.md)).
- **Function suite**: installs a real node, so it runs on a disposable Linux machine or a Lima VM.
- **HA**: the simulator runs anywhere; the integration lab needs a Linux host; chaos and soak run
  on the self-hosted lab runner.

Name a fast, hermetic test `*.test.ts` next to the code. Anything that needs a container engine,
a real node or a cloud goes in a lane and gets a row in tests/README.md.

## Migrations

Platform schema changes are SQL files in `packages/db/migrations/`, plus the matching Drizzle
definition in `packages/db/src/schema.ts`.

- **Append-only.** Never edit, rename or delete a migration that has landed on `main`; write a new
  one. `scripts/check-migrations.ts` compares against the base branch and fails on any change.
- **Sequential.** Files are `NNNN_name.sql` with the next free number and no gaps or duplicates.
  If another branch takes your number first, renumber yours before merging.
- **Embedded.** Run `bun run --cwd packages/db generate` after adding one, so
  `packages/db/src/migrations.ts` (generated; don't edit) includes it.
- **Matched.** Every table and column in `schema.ts` must exist with the same type, NOT NULL and
  primary key after the migrations run. Columns that only raw SQL uses may stay out of
  `schema.ts`; the check prints them as warnings.
- **Forward-safe.** A release can be rolled back to the previous binary, so prefer additive
  changes (new tables, nullable or defaulted columns). Destructive statements are flagged for
  review ([docs/OPS.md](docs/OPS.md) §4.2.2).

## VERSION

`VERSION` is the platform version; a bump on `main` is a release to installed hosts.

- **Patch is automatic.** The pre-commit hook (`.githooks/pre-commit` → `scripts/version.ts auto`)
  bumps the patch number once per release when a commit changes shipped files. Commits that only
  touch docs, tests, CI, `.md` files, spikes or the separately versioned CLI never bump. Let the
  hook do it; skip it only with good reason (`git commit --no-verify` or
  `YOAL_NO_VERSION_BUMP=1`).
- **Minor and major are deliberate.** Run `bun run version:minor` (features) or
  `bun run version:major` (breaking changes) and commit the result. Agree it with the maintainer
  first; never bump minor or major as a side effect.
- `bun run version:show` prints the current, released and pending versions.

The pre-push hook scans outgoing commits for secrets with GitGuardian (`ggshield`); see the
README.

## Decisions

Every design decision gets a row in [docs/DECISIONS.md](docs/DECISIONS.md): the decision, why,
and what was rejected or deferred.

- **Never renumber or reuse an ID.** Code and docs cite them. Take the next free number (or the
  range you were given when several branches work in parallel).
- The log holds only decisions **in force**. When one stops applying, delete its row and list
  the ID under "Retired IDs" with what replaced it; when one changes, amend the row so it states
  what is true now.
- `docs/` is the source of truth: change the doc in the same pull request as the code.

## Commits and pull requests

Use conventional commit messages (`feat(scope): …`, `fix: …`, `docs: …`, `ci: …`). Keep
mechanical changes (mass reformatting, renames) in their own pull request so they don't collide
with feature work.
