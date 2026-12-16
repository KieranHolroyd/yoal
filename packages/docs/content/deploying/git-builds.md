---
title: Git builds and runners
description: Build a site from a Git repository on a Builder node and deploy the output, with build logs, GitHub webhooks and GitHub Actions runners.
---

Instead of uploading a folder, you can point a project at a Git repository. Yoal clones the repository, runs your build command, and deploys the output folder as a normal deployment. This page covers connecting a repository, how the build runs and what it is allowed to do, reading build logs, and the GitHub Actions self-hosted runner template. Uploads from the CLI are covered in [static sites](/deploying/static-sites).

Yoal does not build on the control plane. A build runs on a **Builder** node, which is any enrolled node that a platform admin has marked as a Builder. See [nodes and fleet](/self-hosting/nodes-and-fleet) for how nodes are enrolled and given roles.

## Connect a repository

In the dashboard, open **Projects → my-site → Builds** and choose **Connect repository**. A project has one repository source. The form has these fields:

| Field | Default | Meaning |
| --- | --- | --- |
| Repository URL | none | An `https://`, `ssh://`, `git@` or `git://` URL. |
| Branch | `main` | The branch built by a push webhook or by **Build now** when you do not name a ref. |
| Root directory | `.` | The folder that holds the site, relative to the repository root. The build command runs here. |
| Build command | `bun install && bun run build` | A shell command, run with `bash -lc` inside the root directory. |
| Output directory | `dist` | The folder, relative to the root directory, whose contents become the deployment. |
| Webhook secret | none | At least 16 characters. Required before GitHub webhooks are accepted. |
| Enabled | on | When off, webhook builds are ignored and **Build now** is refused. |

The same settings are available over REST at `/api/v1/projects/:slug/git`. `PUT` (or `POST`) saves the source, `GET` reads it and `DELETE` removes it:

```sh
curl -X PUT https://control.example.com/api/v1/projects/my-site/git \
  -H "Authorization: Bearer yoal_…" -H 'content-type: application/json' \
  -d '{"repoUrl":"https://github.com/acme/site.git","branch":"main","buildCommand":"bun install && bun run build","outputDir":"dist"}'
```

Root and output directories must stay inside the repository: a leading `/` or a `..` segment is rejected, and a symlink that points outside the checkout fails the build.

### Build on push

If Yoal's [GitHub App](/deploying/github) is installed on the repository's account, or the repository is on a connected [GitLab, Gitea or Forgejo](/deploying/git-providers), pushes arrive without any setup. Otherwise, add a webhook to the repository. GitLab, Gitea and Forgejo webhooks work too (see [Hand-made webhooks](/deploying/git-providers#hand-made-webhooks)). For GitHub, use these settings:

- **Payload URL:** `https://control.example.com/api/webhooks/github/my-site`
- **Content type:** `application/json`
- **Secret:** the same value you set as the project's webhook secret
- **Events:** push

Yoal checks the `X-Hub-Signature-256` header against the secret. Deliveries without a valid signature are rejected, and a project with no secret rejects every delivery. Pushes to any branch other than the configured one, and events other than `push`, are accepted and ignored.

> [!WARNING]
> A build started by a push webhook is always promoted to production when it succeeds. Manual builds let you turn promotion off.

### Deploy hooks

A deploy hook is a URL that starts a deploy when something POSTs to it: a headless CMS publishing, a cron job, another CI system. Create one under **Projects → my-site → Source → Deploy hooks → New hook**. The URL is shown once, right after you create it:

```sh
curl -X POST 'https://control.example.com/api/hooks/deploy/ydh_…'
# {"ok":true,"kind":"build","id":"bld_…","ref":"main"}
```

What a call does depends on the project:

- **With a Git source**, it queues a build of the hook's ref (the source's branch when the hook has none) and promotes the result when the build succeeds. Add `?ref=v1.2.0` to build another branch, tag or commit.
- **Without one**, it redeploys what production serves: the same release and site configuration with today's runtime settings and variables, and a container's image tag resolved to its digest again. `?ref=` is refused.

The token in the URL is the only credential, so treat the URL as a secret. Yoal stores only its SHA-256 hash and shows the last four characters in the list. **Rotate** replaces the URL at once; **Revoke** turns it off. Each hook accepts at most 6 calls a minute, and further calls get `429`. An unknown or revoked token gets `404`. Every call, accepted or refused, is recorded in the audit log as `deploy_hook.trigger`; creating, rotating and revoking are `deploy_hook.create`, `.rotate` and `.revoke`. Managing hooks needs `project:update` and `deployment:create`. A call runs as the `system:deploy-hook` principal on behalf of the person who created the hook, and hooks are dropped when a project moves to another organisation.

### Private repositories

Repositories that Yoal's [GitHub App](/deploying/github) can see need no setup: each build clones with a one-hour, read-only token for that repository alone. Repositories on a connected [GitLab, Gitea or Forgejo](/deploying/git-providers) clone with a GitLab deploy token or the connection's clone token.

Any other private repository needs a credential on each Builder node, set in `/etc/yoal/agent.env`. Use a token for HTTPS URLs or a deploy key for SSH URLs. A Builder can hold both, and each clone uses the one that matches its URL.

To clone a private GitHub repository over HTTPS, set a token:

```dotenv
YOAL_GIT_TOKEN=github_pat_…
YOAL_GIT_TOKEN_HOSTS=github.com
```

`YOAL_GIT_TOKEN` is sent only to the hosts listed in `YOAL_GIT_TOKEN_HOSTS`, which defaults to `github.com`. It is passed to `git` as an HTTP header for that clone, so it is never written to the repository's `.git/config` or into the build's environment.

To clone over SSH (`git@github.com:acme/site.git` or `ssh://…`), create a deploy key, add its public half to the repository as a read-only deploy key, and point the Builder at the private half:

```sh
sudo ssh-keygen -t ed25519 -N '' -C yoal-builder -f /etc/yoal/git-deploy-key
sudo chmod 600 /etc/yoal/git-deploy-key
echo 'YOAL_GIT_SSH_KEY=/etc/yoal/git-deploy-key' | sudo tee -a /etc/yoal/agent.env
sudo systemctl restart yoal-builder
```

The key is used only for SSH URLs, and only by the Builder's own `git` while it clones. The build command runs as the `yoal-build` user, which cannot read the key and does not inherit it. The first clone from a host records that host's key in `/var/lib/yoal-builder/known_hosts`, and a clone fails if the key later changes. To pin host keys in advance instead, set `YOAL_GIT_SSH_KNOWN_HOSTS` to a `known_hosts` file, for example one made with `ssh-keyscan github.com`. Paths may use only letters, digits and `. _ / @ + -`.

## Builder nodes

Every enrolled node runs a Builder daemon, but it only claims work when its node has the Builder role. The role is set by a platform admin:

```sh
curl -X POST https://control.example.com/api/v1/nodes/NODE_ID/builder \
  -H "Authorization: Bearer yoal_…" -H 'content-type: application/json' \
  -d '{"builder": true}'
```

A Builder runs one build at a time. Queued builds are claimed oldest first, so several Builder nodes share one queue. A node without the role is idle, not broken.

## How a build runs

1. **Queue.** A manual build (**Build now**, or `POST /api/v1/projects/:slug/builds`) or a webhook creates a queued build. The build records the ref, which is the branch, tag or commit you asked for (the configured branch by default).
2. **Claim.** A Builder claims the oldest queued build and gets a short-lived upload URL for the result.
3. **Clone.** The Builder makes a shallow clone of the ref. A commit SHA, which `git clone --branch` cannot take, is fetched directly. The commit SHA and message are recorded on the build as soon as the clone succeeds.
4. **Build.** The build command runs as a transient systemd unit. Output streams to the build log as it runs.
5. **Upload.** The output directory is zipped and uploaded.
6. **Deploy.** The control plane turns the zip into a deployment in the same way as a CLI upload. The build then shows the deployment and release it produced.

The sequence below shows the same steps between the GitHub webhook or dashboard, the control plane, the Builder daemon, the build unit and the artifact store.

```mermaid
sequenceDiagram
  participant GH as GitHub or dashboard
  participant CP as Control plane
  participant B as Builder daemon
  participant U as "Build unit (systemd-run)"
  participant OS as "Object store"
  GH->>CP: Push webhook or Build now
  B->>CP: GET /api/agent/builds/next
  CP-->>B: Job with repo, ref, command and upload URL
  Note over B: git clone --depth 1
  B->>CP: Report building with commit SHA
  B->>U: Run build command
  U-->>B: Output lines
  B->>CP: Log chunks
  B->>OS: PUT zip to upload URL
  B->>CP: Report succeeded
  Note over CP: Create deployment, promoted if the build asks for it
```

### Limits and isolation

On a Linux Builder with systemd, each build runs in its own unit with these limits. Each value can be changed per node with an environment variable in `/etc/yoal/agent.env`.

- **Time:** 10 minutes by default (`YOAL_BUILDER_TIMEOUT_SECONDS`). A build that runs longer is killed and fails.
- **Memory:** 2 GiB (`YOAL_BUILDER_MEMORY_MAX`).
- **CPU:** 200%, meaning two cores (`YOAL_BUILDER_CPU_QUOTA`).
- **Processes:** at most 1,024 (`TasksMax`).

Builds run as an unprivileged account, `yoal-build` by default (`YOAL_BUILDER_USER`). Builders never run builds as root. The sandbox also:

- can write only to its own checkout and its single isolated package-manager cache bind mount, and cannot see Yoal's configuration, state, secrets or other projects' caches;
- cannot gain privileges, and has no Linux capabilities;
- starts from an empty environment with `CI=1`, a scratch `HOME` inside the checkout, a standard `PATH`, and the detected package manager's cache variable.

The sandbox does not block network access, so install steps can download packages.

On a node without systemd, Yoal runs the build command directly with none of these limits. That mode is meant for development machines.

### Dependency cache

When a repository contains a supported JavaScript lockfile, the Builder persists a per-project package-manager cache under `$YOAL_BUILD_DIR/caches` so subsequent builds reuse downloaded packages instead of fetching them from scratch.

| Lockfile | Package manager | Environment variable | Sandbox mount inside `$HOME` |
| --- | --- | --- | --- |
| `bun.lock`, `bun.lockb` | Bun | `BUN_INSTALL_CACHE_DIR` | `$HOME/.bun/install/cache` |
| `pnpm-lock.yaml` | pnpm | `npm_config_store_dir` | `$HOME/.local/share/pnpm/store` |
| `yarn.lock` | Yarn | `YARN_CACHE_FOLDER` | `$HOME/.cache/yarn` |
| `package-lock.json`, `npm-shrinkwrap.json` | npm | `npm_config_cache` | `$HOME/.npm` |

In a monorepo where `rootDir` is a subdirectory, Yoal checks `rootDir` first and falls back to the repository root. Repositories without one of these lockfiles build without a cache mount.

Caches are strictly isolated and bounded:

- **Per project and trust level.** Cache directories are keyed by project ID, trust level and package manager. Builds on the project's configured default branch use the project's `trusted` cache. Pull-request refs, fork builds, tags, commit SHAs and other branches use a separate `untrusted` cache scoped to their ref, so untrusted code can never write to or read from the cache used by main-branch builds.
- **Filesystem isolation.** Under systemd, `$YOAL_BUILD_DIR/caches` is `0700` owned by the Builder daemon and only the single `data/` directory for the active build is bind-mounted into its scratch `$HOME` (`BindPaths=`). All existing sandbox restrictions stay in place, and the cache is never zipped into the deployment artifact.
- **LRU size caps.** After each build, the Builder strips any escaping symlinks inside the cache and prunes least-recently-used files to keep each cache within `YOAL_BUILDER_CACHE_MAX_MB` (512 MiB by default) and evicts the oldest unused caches if the node total exceeds `YOAL_BUILDER_CACHE_TOTAL_MAX_MB` (4 GiB by default). Set `YOAL_BUILDER_CACHE=false` in `/etc/yoal/agent.env` to disable caching on a node.

To discard a project's cached dependencies (for example after a corrupt package or registry change), click **Clear build cache** under **Projects → my-site → Builds**, or call the REST API:

```sh
curl -X DELETE https://control.example.com/api/v1/projects/my-site/builds/cache \
  -H "Authorization: Bearer yoal_…"
```

Clearing increments the project's cache epoch; each Builder deletes all cached scopes for that project before running its next build.

### When a build fails

A build ends as `failed` with a message in the build row when:

- the build command exits with a non-zero code, or runs past the time limit;
- the output directory does not exist, or resolves outside the repository;
- the zip cannot be turned into a release.

A build ends as `cancelled` when someone cancels it. A Builder that dies mid-build leaves its claim behind. After 15 minutes the control plane requeues the build, and a build held by a node that is removed is requeued at once.

## Build history and logs

Open **Projects → my-site → Builds** to see the most recent builds. Each row shows the build ID, status, ref, commit, start time and duration. Statuses are `queued`, `building`, `succeeded`, `failed` and `cancelled`. The log button opens the build's output: while the build runs, it streams live in the project's Logs tab.

Over REST, `GET /api/v1/projects/:slug/builds` lists builds, and `GET /api/v1/projects/:slug/builds/:id` returns a single build. The list returns only the last 8,000 characters of each log. Add `?log=full` to the list, or use the single-build request, for the full log, which Yoal keeps up to about 2 million characters. The MCP `get_logs` tool also reads build output with `source: "build"` and a `buildId`.

Cancel a queued or running build with `POST /api/v1/projects/:slug/builds/:id/cancel`. A queued build is removed. For a running build, Yoal marks it cancelled and discards its result. The Builder may keep working until its current command finishes or times out.

### Permissions and quotas

| Action | Role needed |
| --- | --- |
| See the source and build history | viewer, deployer, admin or owner |
| Connect, edit or remove the repository, clear build cache, and start builds | deployer, admin or owner |
| Cancel a build | deployer, admin or owner |

Every build counts against the daily build quota (`buildsPerDay`). A build that would exceed it is refused when it is queued. See [quotas and limits](/self-hosting/quotas-and-limits). Roles are described in [organisations and roles](/accounts/organizations-and-roles).

## GitHub Actions runners

Yoal can host a pool of GitHub Actions self-hosted runners. Choose **Projects → From template → GitHub Actions runner**, then enter:

- the GitHub owner, and either one repository or a whole organisation;
- a credential that can register runners: **Yoal's GitHub App** when it is [installed](/deploying/github) on the owner (nothing to paste), a fine-grained personal access token with *Administration: write* on the repository (or *Self-hosted runners: write* on the organisation), or another GitHub App with the same permission and its private key;
- the number of runners, the memory for each runner and any extra labels.

Yoal stores a pasted credential as a project secret (the GitHub App needs none) and deploys the pool. The runners appear under the repository's or organisation's runner settings on GitHub. Use them from a workflow with:

```yaml
jobs:
  build:
    runs-on: [self-hosted, linux]
```

Extra labels from the form are added to `runs-on`. Each runner takes one job and then exits, and Yoal starts a fresh runner in its place with a new single-use registration. The GitHub credential is read only by the control plane and is never given to the runner.

Things to know before you use a runner pool:

- **Placement.** The pool runs on one worker node with enough free memory. The memory for every runner is reserved up front. Build jobs are heavy, so pick a node with a large budget.
- **No Docker in jobs.** Runners are unprivileged. `docker build`, `container:` jobs, `services:` and `sudo` do not work. Use setup actions such as `setup-node` or `setup-bun`.
- **github.com only.** GitHub Enterprise Server is not supported yet.
- **Fixed size.** The pool does not scale to zero or grow on demand.
- **Private repositories.** GitHub advises against self-hosted runners on public repositories, because a pull request from a fork can run code on your node.
