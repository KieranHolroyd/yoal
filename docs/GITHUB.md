# Yoal — GitHub App

Status: **built 2026-11-08** (§2 → D163, §3 → D164, §4 → D165, §5 → D166; §9–§10 → D172). What
is not built is listed in §8. User documentation: `packages/docs/content/deploying/github.md`.
GitLab, Gitea and Forgejo get the same features through [FORGES.md](./FORGES.md); since D174 builds
and pipelines take normalised events, and `/new/github` lists every provider.

Yoal talked to GitHub in five places, each with its own credential and setup step: git builds
(a per-project webhook plus a node-wide `YOAL_GIT_TOKEN`), pipelines (a per-repository webhook,
node credentials and an optional status token), runner pools (a PAT or a pasted App key per
project), registry OIDC trusts (a typed `owner/repo`) and sign-in (a separate OAuth app in the
environment). This document adds one **GitHub App per install** that all of them use when it
covers a repository, and leaves every old path working for repositories it does not.

---

## 1. Summary

| What | Where | Decision |
|---|---|---|
| Register the App by GitHub's manifest flow, or paste an existing App | Settings → GitHub & Git (platform admin) | D163 |
| Link each installation to one Yoal org after GitHub confirms the installer can see it | Settings → GitHub & Git (org owner/admin) | D163 |
| Clone private repositories with a one-hour, single-repository token per build/job | build claim `auth`, pipeline claim `gitToken` | D164 |
| `secrets.GITHUB_TOKEN` for trusted pipeline jobs | `PipelineEngine.secrets` | D164 |
| Commit statuses for builds and runs; GitHub deployments for builds | `GithubAppService.commitStatus` / `deployment` | D164 |
| One App webhook for every repository; hand-made webhooks for covered repos ignored | `/api/webhooks/github-app` | D165 |
| Runner pools authenticate with the installation (`auth.method: installation`) | `GithubRunnerService` | D165 |
| Repository pickers in the git source, pipeline repository and registry trust forms | `GET /api/v1/github/repositories`, `GithubRepoPicker.svelte`, MCP `list_github_repositories` | — |
| "Sign in with GitHub" falls back to the App's OAuth client | `auth.ts` at boot | D166 |
| Deploy from GitHub: detect a framework, create project + git source + first build (+ pipeline repository) | `/new/github`, `GithubImportService`, `POST /api/v1/github/import`, MCP `deploy_from_github` | D172 |
| A push with `.yoal/workflows` adds an App-covered repository to Pipelines | `PipelineService.autoRegister`, Settings → GitHub & Git → Pipelines | D172 |

## 2. Registration and installations (D163)

**The App.** `GithubAppService.startManifest` returns the manifest (`githubAppManifest` in
`@yoal/contracts`) and the URL to post it to (`github.com/settings/apps/new` or an organisation's
equivalent), with an HMAC-signed `state` bound to the admin. GitHub redirects to
`/settings/github/created?code&state`; `completeManifest` exchanges the code
(`POST /app-manifests/{code}/conversions`) for the App id, slug, PEM, webhook secret and OAuth
client. `configureManual` takes the same fields pasted from an existing App and proves the key with
`GET /app`. Everything secret is stored in `settings` row `github.app`, sealed with the `platform`
data key (as the registry does), so `yoal-rotate-master-key` re-wraps it with the other DEKs.

The manifest asks for *Contents: read*, *Metadata: read*, *Pull requests: read*, *Commit statuses:
write*, *Deployments: write*, *Administration: write*, *Self-hosted runners: write (org)* and the
account permission *Email addresses: read*, and subscribes to `push` and `pull_request`. It sets
`request_oauth_on_install`, with `/settings/github/installed` as the first callback URL and
`/api/auth/callback/github` as the second.

**Installations.** `github_installations` (migration 0077) keys on GitHub's installation id and
holds the account, repository selection, granted permissions, suspension and the linked `org_id`
(null while unclaimed). Rows come from the App webhook, from `syncInstallations`
(`GET /app/installations`, which also deletes rows GitHub no longer lists) and from the install
callback.

**Linking.** The install URL carries a signed `state` bound to the user and org. GitHub returns to
`/settings/github/installed?installation_id&setup_action&code&state`. `completeInstallation`
requires an org owner or admin in an interactive session, verifies the state, exchanges `code` for
the installer's user token and requires `GET /user/installations` to list the installation. Only
then is the row linked, and only if no other org holds it. Without an OAuth client (a pasted App
without client credentials), only a platform admin may link, which is also how unclaimed rows are
adopted (`linkInstallation`). `unlinkInstallation` clears `org_id` and drops cached tokens.

## 3. Tokens, statuses and deployments (D164)

`installationToken(id, { repositories?, permissions? })` mints with the App JWT
(`githubAppJwt`, RS256, nine minutes) and caches per `(installation, repositories, permissions)`
until five minutes before expiry. Callers never handle installations:

- `repoToken(orgId, repoUrl, permissions)` → the org's installation on the URL's owner, narrowed to
  that repository; `null` (never a throw) when the URL is not github.com, nothing covers it or
  GitHub refuses (then not retried for a minute).
- `ownerToken(orgId, owner, { repo?, permissions })` → for runner pools; throws a message the
  Worker card can show.

| Use | Permissions | Path |
|---|---|---|
| Git build clone | contents: read | `BuildService.claim` → `BuildJob.auth = { username: 'x-access-token', password }` |
| Pipeline resolve and job clone | contents: read | `PipelineEngine.claim` → `gitToken` |
| `secrets.GITHUB_TOKEN` (trusted jobs only) | contents: read, statuses: write, pull_requests: read | `PipelineEngine.secrets`, listed in `secretNames` |
| Build status `yoal-build/<project>` | statuses: write | `BuildService.reportGithub` on queue, claim result, cancel |
| Run status `yoal/<workflow>` | statuses: write | `PipelineEngine.reportStatus` (a stored status token still wins) |
| GitHub deployment | deployments: write | succeeded build: environment `<project>` (production, `auto_inactive`) or `<project>-preview` |
| Preview status `yoal-preview/<project>` | statuses: write | `PreviewService.report` on every preview transition (D403) |
| Preview comment, one per pull request | pull_requests: write | `GithubAppService.pullRequestComment` (POST once, PATCH after) |
| Pull request changed files (watch paths) | pull_requests: read | `GithubAppService.pullRequestFiles` (up to 500, else unknown) |
| Preview deployment `<project>-pr-<n>` | deployments: write | transient, `auto_inactive`; `inactive` status on close |

On the Builder, `withCloneToken` swaps the token in for that clone only (`gitAuthEnv` header,
`github.com` only), the masker and `redactSecret` cover it, and `job.json` (readable by steps) is
written with `gitToken: null`.

## 4. Events (D165)

`handleWebhook` verifies `X-Hub-Signature-256` with the App's secret, then:

- `installation` (`created`, `deleted`, `suspend`, `unsuspend`, `new_permissions_accepted`) and
  `installation_repositories` upsert or delete the row and drop cached tokens and repository lists;
- `push` / `pull_request` from a linked, unsuspended installation → `BuildService.handleAppPush`
  (pushes only), `PreviewService.handlePullRequest` (pull requests only, §11) and
  `PipelineService.handleAppEvent`, which select the org's enabled git sources and
  pipeline repositories whose URL parses to the same `owner/repo` (case-insensitive);
- an unknown installation triggers `syncInstallations` and is ignored until linked.

The per-project (`/api/webhooks/github/<project>`) and per-repository
(`/api/webhooks/pipelines/<id>`) webhooks still verify their own secrets, then call
`deliversFor(orgId, owner/repo)`: true when the installation selects all repositories or its cached
list (two minutes) contains the repository. Then they accept and ignore the delivery. When GitHub
cannot be asked the answer is false.

## 5. Sign-in (D166)

`auth.ts` computes `github ?? core.githubApp.oauthCredentials()` once at module load and passes it
to Better Auth's GitHub provider; the login and setup pages read `githubSignIn`. Settings → GitHub & Git
says which source is in use.

## 6. Surfaces

- **Dashboard.** Settings → GitHub & Git (`/settings/github`): App panel (create, paste, update, remove),
  installations (install, choose repositories on GitHub, disconnect), platform-admin view of
  unclaimed and other-org installations with Sync and Link here, and what the App does. Callback
  pages `/settings/github/created` and `/settings/github/installed` redirect back or show the error.
- **Pickers.** `GithubRepoPicker.svelte` (TanStack Query over `GET /api/v1/github/repositories`) in
  the pipeline repository dialog, the project git source dialog and the registry trust dialog.
  `GitSourceView` and `PipelineRepositoryView` carry `githubAppInstallationId`, which switches the
  webhook and status-token copy to "delivered by the GitHub App".
- **REST.** `GET /api/v1/github/app`, `/installations`, `/repositories[?refresh=1]`.
- **MCP.** `list_github_repositories` (read-only, `build:read`).
- **Runner template.** "Authenticate with" offers **Yoal's GitHub App**; the plan builds
  `auth: { method: 'installation' }` and creates no secret. `WorkloadService` refuses the spec when
  the org has no installation on the owner.

## 7. Security notes

- The App key never leaves the control plane; nodes and jobs only ever see narrowed installation
  tokens that expire within an hour.
- Untrusted pipeline runs (fork pull requests, inline workflows) still clone with a read-only token
  for the one repository, but the token is not in their `job.json`, environment or secrets.
- Linking needs GitHub's confirmation through the installer's own OAuth token, or a platform admin.
- The App webhook rejects unsigned deliveries (D45 holds), and an unlinked or suspended installation
  starts nothing.

## 8. Not built

- Check runs. Pull request previews report through a commit status, a comment and a deployment
  instead (§11, D403).
- PR previews for function and compose projects (D401), and for repositories that only have a
  hand-made project webhook (D400).
- Private remote actions (`uses: owner/private-repo@ref`) with the App token: the job token is
  narrowed to the run's repository; `ACTIONS_GITHUB_TOKEN` remains the way.
- Self-update and node update downloads still read GitHub Releases anonymously.
- GitHub Enterprise Server (API and web base URLs are fixed to github.com).
- GitLab, Gitea and Forgejo: built as forge connections in [FORGES.md](./FORGES.md) (D173–D178), routed
  through the same event and reporting paths (`core.git`).
- A CLI command; the REST endpoints and MCP tool cover scripts and agents.

## 9. Deploy from GitHub (D172)

Vercel's "Import Git Repository", on Yoal's existing pieces. `/new/github` (linked from Projects and
New) lists the org's App repositories (§6 pickers' endpoint), most recently pushed first, marking
the ones a project already builds.

**Detect.** `GithubImportService.detect` (`GET /api/v1/github/detect?repository&branch&rootDir`)
reads the repository through `GithubAppService.repository` and `readPath` (contents API with a
`contents: read` token for that repository): the root directory's listing, its `package.json`, and
`.yoal/workflows`. `detectFramework` in `@yoal/contracts` (pure, unit tested) maps them to a
`FRAMEWORK_PRESETS` entry: runtime (`static` or `process`), build command, output directory, and
for process apps start command, engine and port. Every preset builds with Bun, which every Builder
has. The dashboard re-detects when the root directory or branch changes and keeps fields the person
typed.

**Import.** `importRepository` (`POST /api/v1/github/import`, form action, MCP
`deploy_from_github`) checks everything that can be refused first (permissions `project:create` and
`build:create`, the App reaching the repository, archived repositories, the schema, the process
spec), then creates the project (`edge` placement for static, `auto` for process), sets the process
spec, upserts the git source (no webhook secret: the App delivers pushes, D165), queues the first
build on the branch with `promote: true`, and, when asked and the repository has workflows, creates
a pipeline repository (reusing one that already names the repository). A refused build or pipeline
step after the project exists is returned in `warnings` rather than thrown. Password and Yoal
Access modes are set on the project afterwards (the import refuses them so no secret travels in the
import form).

**Detection order (D390).** `detectBuild` (`packages/contracts/src/build-detect.ts`, tested on
fixture repositories in `packages/contracts/fixtures/build-detect`) reads the root directory's
listing, `package.json` and a few small manifests (`requirements.txt`, `pyproject.toml`,
`manage.py`, `Gemfile`, `Cargo.toml`, `go.mod`), then picks, in order: a compose file without
`build:` (D391), a Wrangler config (function, D393), a Dockerfile when image builds are available
(D392), a JavaScript framework, Python (Django, FastAPI, Flask/WSGI), Go, Ruby (Rails, Rack), Rust,
Hugo, plain HTML. Other presets that also fit are returned as `alternatives`. When nothing matches
the detection says `matched: false`: the page asks for a preset and keeps Deploy disabled rather
than guessing static. JavaScript commands use the package manager the repository uses
(`packageManager`, then the lockfile, else Bun), run through `npx` for pnpm and Yarn with frozen
installs when a lockfile exists. Language presets are process apps on the activated socket
(Gunicorn `--bind fd://3`, Uvicorn `--fd 3`, Puma); Go and Rust turn socket activation off and
listen on `PORT` (Yoal sets `PORT` and `HOST=127.0.0.1`). Python dependencies install into
`.python` with `PYTHONPATH` set by the preset.

### 9.1 Dockerfile imports (D392)

Choosing **Container (Dockerfile)** (offered while the platform registry is on) creates a
container project whose image is `<registry host>/<org slug>/<project>:latest`, finds or creates the
pipeline repository for the git repository, links the project with an image build
(`pipeline_project_links.image_build_json`: branch, root directory, Dockerfile, registry
repository), and dispatches the first run. The engine adds this workflow to the files it resolves
for the repository, unless a committed file has the same path:

```yaml
# .yoal/workflows/yoal-image-shop.yml, rendered (never committed) for project shop in org acme
name: "Image for shop"
on:
  push:
    branches: ["main"]
  workflow_dispatch: {}
concurrency:
  group: "yoal-image-shop"
  cancel-in-progress: true
jobs:
  image:
    name: Build and deploy the image
    runs-on: [linux]
    steps:
      - uses: yoal/checkout@v1
      - id: image
        uses: yoal/build-image@v1
        with:
          context: "."
          file: "Dockerfile"
          tags: "registry/acme/shop:${{ yoal.sha }}"
          cache: "true"
      - uses: yoal/deploy@v1
        with:
          project: "shop"
          image: "${{ steps.image.outputs.image }}"
          promote: "true"
          message: "Built main from Dockerfile"
```

It runs as a trusted push job like any other workflow (rootless BuildKit, the repository's registry
token), so every push to the branch rebuilds and deploys a digest-pinned image. "Check workflows"
on the pipeline repository shows it, marked "Made by Yoal".

**Functions (D393).** The function preset builds with the repository's install command and
`yoal functions bundle --out .yoal/function`; the output directory is the bundle `yoal deploy` would
upload. Functions → New → "From a repository" opens this page with `?kind=function`.

## 10. Pipelines set themselves up (D172)

With the App, adding a repository to Pipelines is optional. When `PipelineService.handleAppEvent`
gets a `push` for a repository the org has no pipeline repository for (enabled or not), it asks
GitHub (contents API at the pushed commit) for `.yoal/workflows/*.y{a,}ml`. If there are any, it
creates the pipeline repository (name from the repository, then `owner-repo`, then `repo-N`; default
branch from the payload; no webhook secret or status token) with `createdBy` set to the user who
linked the installation, audits `pipeline.repository.auto_create`, and routes the push to it.

- Only pushes to branches add a repository. `pull_request` never does, so a fork cannot register
  one; tag pushes and deletions are ignored.
- A repository without workflows is not asked again for ten minutes, unless a push adds or modifies
  a file under `.yoal/workflows/` (a failed lookup waits one minute).
- Deleting a GitHub pipeline repository records it in the org's ignore list
  (`settings` key `pipelines.autoSetup.<orgId>`, `{ enabled, ignored[] }`); adding it by hand removes
  it from the list. Owners and admins turn the behaviour off, or forget an ignored repository, in
  Settings → GitHub & Git → Pipelines (`GET`/`PATCH /api/v1/github/pipeline-setup`).
- The pipeline repository page uses `GithubAppService.coverage` (`covered`, `not-selected`,
  `not-installed`, `no-app`, `not-github`) instead of an owner match, so a repository the
  installation does not select links to the installation's settings instead of claiming the App
  delivers its events.

## 11. Pull request previews (D400–D409)

`packages/core/src/pr-previews.ts` (`core.previews`); contracts in
`packages/contracts/src/pr-previews.ts`; migration `0158_pr_previews.sql` (`preview_settings`,
`pull_request_previews`, `builds.preview_id`). GitLab, Gitea and Forgejo use the same service through
their connections ([FORGES.md](./FORGES.md) §10).

**Setting.** "Preview pull requests" per project, off by default, with watch paths, "build bot pull
requests", "build pull requests from forks", branch databases (+ cap, default 3) and idle stop
(default 900 s). Stored in `preview_settings`, never on the git source (D400).

**Lifecycle.** `handleWebhook` normalises `pull_request` with `normaliseForgeEvent` and calls
`handlePullRequest(orgId, identity, provider, event)`, which selects the org's enabled git sources
whose repository identity matches and whose previews are on:

| Action | What happens |
|---|---|
| `opened`, `synchronize`, `reopened`, `ready_for_review` | Upsert the row; gates (bot → `skipped`, fork → `refused`, unsupported runtime → `refused`, watch paths → `skipped`); ensure the target; branch databases (trusted preview apps, once); `BuildService.queuePreview` with `ref = refs/pull/<n>/head`, `commitSha = head.sha`; older queued builds of the preview are superseded. |
| `closed` (merged or not) | `teardown`: mark closed, cancel builds, delete the environment's deployments and the environment, `purgeRow` the preview app, delete and purge branch databases, deployment `inactive`. |
| anything else | ignored |

**Targets (D401).** Static → environment `pr-<n>` of the project (`<slug>--pr-<n>.<content
domain>`), created by `system:pr-preview` with the project's preview access. Process and container
→ preview app `<slug>-pr-<n>` (cut to 40 characters), a hidden project with the parent's spec, one
replica, no secret refs or identity override, variables only when trusted, idle stop for process
apps (D407). Functions, compose and runner projects are refused with a reason.

**Builds.** `BuildService.report` deploys a preview build into `buildTarget(previewId)` (the
environment, or the preview app's production) and calls `PreviewService.onBuildUpdate` instead of
`reportGit`; a build reported after close is `cancelled` and deploys nothing (D406). `claim` reports
`building`.

**Reporting (D403).** States `queued → building → ready | failed`, plus `skipped`, `refused`,
`closed`. Status `yoal-preview/<project>` (none for refused or closed), one comment
(`<!-- yoal-preview:<project> -->` marker, edited in place, id in `comment_id`), and on `ready` a
deployment `<project>-pr-<n>` (id in `forge_deployment_id`). The manifest asks for
`pull_requests: write`; existing installations show it under missing permissions until accepted, and
until then get statuses and deployments but no comment.

**Branch databases (D405).** `ensureBranchDatabases`: for each database attached to the parent,
`restoreToTimestamp(recoverableTo)` + `attach` when PITR has a window, else `restoreBackup(latest ok
backup, { project: app, envPrefix })`. Refused when the project would hold more than
`maxBranchDatabases`, when the org quota refuses, or when there is nothing to restore from.

**Surfaces.** Project → **Pull requests** tab (`PullRequestsPanel.svelte`: settings card and the
list with state, preview URL, commit, teardown). REST: `GET/PATCH
/api/v1/projects/:slug/previews/settings`, `GET /api/v1/projects/:slug/previews[?closed=0]`,
`GET/DELETE /api/v1/projects/:slug/previews/:number`. MCP tools are not registered yet (D409).

**Tests.** `packages/core/src/pr-previews.test.ts`: signed GitHub App deliveries and GitLab/Gitea
connection deliveries with mocked APIs, a fake Builder, every gate, preview apps and branch
databases.
