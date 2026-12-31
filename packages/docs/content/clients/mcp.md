---
title: MCP for AI agents
description: Connect Claude Code, Claude.ai or another MCP client to Yoal, approve what it may do, and see every tool it can call.
---

Yoal runs a remote [Model Context Protocol](https://modelcontextprotocol.io) server at `/mcp` on your control plane. An agent connected to it can deploy sites, manage projects, databases, queues, object storage, alerts and email, and read logs and received mail. Every tool calls the same service layer as the dashboard, the REST API and the `yoal` CLI, so an agent can do no more than you could do yourself. This page covers connecting a client, what you approve on the consent screen, how permissions and confirmations work, and the full tool list.

## Connect a client

The endpoint is your control plane's origin with `/mcp` added, for example `https://control.example.com/mcp`. In Claude Code, add it as a remote server:

```sh
claude mcp add --transport http yoal https://control.example.com/mcp
```

Claude.ai and other clients that support remote MCP servers take the same URL in their own settings. [Connect an AI](/clients/connect-an-ai) has the steps for each of the common ones, and **Settings → Connected apps → Connect an AI** shows them with your address filled in. The client finds the authorization server by itself, so you don't create client IDs or secrets by hand. If a client doesn't start sign-in on its own, run `/mcp` in Claude Code and choose `yoal`.

### Connecting with an API key

Sign-in with OAuth is the better choice when the app supports it: you approve each permission, see the app under **Connected apps** and disconnect it there. Some agents, such as Muse, can only send a fixed header. For those, create an [API key](/accounts/api-keys-and-tokens) with just the permissions the agent needs, and have it send:

```text
Authorization: Bearer yoal_…
```

Over MCP a key can do less than it can with the REST API:

- It never gets the permissions that reveal or manage credentials, or that open a database or AI server to the internet.
- It cannot create service accounts or change role bindings. Those need a person to confirm, and whoever holds a key could answer that question themselves.
- It never reads platform-wide data, such as the list of nodes, even when you are a platform admin.
- The organisation's setting for MCP clients applies. **Read-only** limits every key to permissions that only look things up. **Block** refuses keys created after it was set.

A key's own limits still apply: its permissions, the resources it is limited to, its expiry and its allowed addresses. The agent is shown only the tools those permissions cover. To cut an agent off, delete its key. Calls are in the audit log under the key.

## How authorization works

Yoal is an OAuth 2.1 authorization server for MCP clients. The flow is:

1. **Discovery.** An unauthenticated request to `/mcp` gets an RFC 9728 challenge that points the client at Yoal's protected-resource metadata. The client then reads the authorization server metadata from the `/.well-known/` paths on your control plane.
2. **Client identity.** A client identifies itself with a Client ID Metadata Document (CIMD), the mechanism in the MCP 2026-07-28 revision. Older clients register dynamically (DCR). DCR is on by default. An operator can turn it off with `YOAL_MCP_ALLOW_DCR=0`, which leaves only CIMD clients able to connect.
3. **PKCE.** The client proves possession of its code verifier with the `S256` method. Yoal requires PKCE for public clients.
4. **Consent.** You approve the client on the consent screen, described below.
5. **Tokens.** The access token is issued for the `/mcp` resource only, and the REST API does not accept it.

The first connection runs like this:

```mermaid
sequenceDiagram
  participant C as MCP client
  participant M as Yoal /mcp
  participant A as Yoal auth server
  participant U as You (browser)
  C->>M: call /mcp without a token
  M-->>C: 401 with protected-resource metadata link
  C->>A: discover metadata and identify client (CIMD or DCR)
  C->>U: open consent with PKCE S256 challenge
  U->>A: sign in and approve chosen permissions
  A-->>C: authorization code
  C->>A: exchange code and PKCE verifier for token
  A-->>C: access token for /mcp only
  C->>M: tool call with bearer token
  M-->>C: result
```

### The consent screen

The consent screen lists every permission the client asked for, with a count of how many are selected. You choose what to allow, then select **Allow access** or **Deny**. **Select all** ticks every permission at once, the destructive ones included, and becomes **Clear all** once they are all ticked. In an organisation that allows only read access, it ticks only the read permissions. **Read only** ticks every permission that only looks at things and clears the rest. A client with only those can still create dashboards, edit the ones you made and cancel bulk operations you started, because Yoal asks for no write permission for those.

- The sign-in scopes (`openid`, `profile`, `email`, `offline_access`) are always on, and carry a **sign-in** badge.
- The deployer-level permissions are ticked by default.
- Credential and console permissions (`database:credentials`, `storage:credentials`, `broker:credentials`, `email:credentials`, `database:console`) start unticked, because revealing passwords is a human decision.
- `email:inbox` starts unticked, and **Read only** leaves it out, because received mail holds sign-in codes and reset links. **Select all** includes it.
- Destructive permissions carry a **destructive** badge and start unticked.
- You can tick a permission your role does not include, but it has no effect: Yoal checks your role on every call.

If you own the organisation and have not verified a second factor yet, Yoal sends you to the two-factor page before the consent screen appears. See [sign-in and two-factor](/accounts/sign-in-and-2fa).

### Asking for more later

Clients ask for the permissions they need as they need them. When a tool needs a permission the token does not have, Yoal answers with `403 insufficient_scope`, and the client starts authorization again with the complete set. You see the consent screen again and approve the extra permission. A new permission outside the default set starts unticked, so tick it deliberately.

### Disconnecting a client

Every client you approve is listed in **Settings → Connected apps**, with the permissions you granted and when it last called. Select **Disconnect** to revoke it. Yoal deletes the approval and the client's refresh tokens, and checks the approval on every call to `/mcp`, so the client's next call gets `401` with the same `WWW-Authenticate` challenge as an unauthenticated request, even if its access token has not expired. Most clients then start authorization again, and the client can only reconnect after you approve it on the consent screen once more. Owners and admins can also disconnect other members' clients. See [connected apps](/accounts/api-keys-and-tokens#connected-apps), which also covers the REST routes.

## Permissions

A token's effective permissions are its granted scopes **intersected with your current role** in the organisation. Scope names are the same `resource:action` strings used by the REST API and the CLI. Yoal reads your role on every call, so demoting someone narrows every token they hold straight away. Removing them from the organisation ends their access at the next call.

The roles are:

- **owner** and **admin** hold every permission.
- **deployer** can create, read, update and deploy, but cannot delete.
- **viewer** can read only.

See [organisations and roles](/accounts/organizations-and-roles) for how roles are assigned.

These are the permissions the MCP tools use. The tables in the catalogue below name the one each tool needs.

| Permission | Lets an agent |
|---|---|
| `project:read` | List and read projects, environments, volumes, usage, quotas, nodes, status, app errors and the audit log |
| `project:create` | Create projects (`deploy_site` also creates a missing project) |
| `project:update` | Rename or re-place projects, set access, create environments and volumes, and attach or detach resources |
| `project:delete` | Soft-delete projects |
| `deployment:read` | List deployments, and read workloads and functions |
| `deployment:create` | Deploy sites and files, run uploads, invoke functions and run their cron handlers |
| `deployment:promote` | Point production or an environment at an existing deployment |
| `deployment:rollback` | Move an environment back to its previous deployment |
| `domain:read`, `domain:create`, `domain:delete` | List and re-check custom domains, add them and remove them |
| `build:read`, `build:cancel` | Read builds and their log tails, and cancel a queued or running build |
| `database:read`, `database:create`, `database:update`, `database:delete` | Read, create, change and delete managed databases |
| `storage:read`, `storage:create`, `storage:update`, `storage:delete` | The same for object storage |
| `broker:read`, `broker:create`, `broker:update`, `broker:delete` | The same for queue brokers and event rules |
| `email:read`, `email:update`, `email:send` | Read domains, sent messages and receiving addresses; change domains, addresses, suppressions and sandbox recipients; send email |
| `email:inbox` | Read received mail, mark it read, and forward an address somewhere new (never pre-ticked) |
| `shareLink:create`, `shareLink:read`, `shareLink:revoke` | Create, list and revoke share links |
| `container:inspect`, `container:files` | Inspect container projects; list and read their files (`container:files` is never pre-ticked) |
| `cron:read`, `cron:create`, `cron:update`, `cron:delete` | List, preview and read cron schedules and runs; create them; change, pause, resume and run them; delete them |
| `logs:read`, `logs:query`, `metrics:read` | Read logs and log drains (owners and admins also manage drains); run log pipe stages, patterns, Compare and Why? (`logs:query`); read metrics, dashboards and alerts |
| `database:credentials`, `storage:credentials`, `broker:credentials`, `database:console` | Rotate database credentials. No MCP tool reveals credentials. |
| `kubernetes:read`, `kubernetes:create`, `kubernetes:update`, `kubernetes:delete` | Read, create, change and soft-delete managed Kubernetes clusters, their routes, attachments and backups |
| `kubernetes:view`, `kubernetes:edit` | Read a cluster's shipped pod logs; apply YAML to a cluster as you (the cluster's own RBAC still decides per object) |
| `iam:read`, `iam:manage-bindings` | List roles and explain, simulate or list who has access; grant and remove role bindings |
| `serviceAccount:read`, `serviceAccount:create`, `federation:read` | List and create service accounts; list workload-identity federation trusts |
| `secret:read-metadata`, `secret:create`, `secret:update`, `secret:delete` | List secret names and versions (never values); store a new project secret; store a new value for an existing one; delete one (`secret:delete` is never pre-ticked) |

Some tools need a second permission depending on what the call does. For example, `create_database` with a `project` also needs `project:update`, because it attaches the database to that project in the same call.

Call `whoami` first to see the client, your role and the permissions that apply to this connection.

## What tools/list shows

`tools/list` only offers the tools this connection can call. A tool appears when every permission it needs is in your effective set: your role and bindings, narrowed to the scopes the token was granted. A tool whose permission depends on the call (for example `create_database` with a `project`, or `set_secret` for a name that already exists) is listed on its base permission and checks the rest when it runs. Tools behind a platform feature that is off are not listed either. The list follows changes to your role or the token at the next connection.

### Toolsets

An agent that only needs part of Yoal can ask for fewer tools, so it loads fewer schemas. Add `toolsets` to the MCP URL with a comma-separated list:

```sh
claude mcp add --transport http yoal 'https://control.example.com/mcp?toolsets=deploy,logs'
```

| Toolset | Tools |
|---|---|
| **core** | `whoami`, docs search and reading, usage and quotas. Always on |
| **projects** | Projects, app errors, mass delete and restore, blueprints, custom domains, site access and share links |
| **deploy** | Deploys, deployments, builds, environments, workloads and scaling, functions, jobs, cron, project secrets, the container console and registry images |
| **data** | Databases (backups, point-in-time recovery, replicas, credentials), backup targets, object storage, app volumes, queue brokers and queues |
| **logs** | Logs, the Logs Explorer and log drains |
| **observe** | Status, metrics, telemetry dashboards, alert rules, SLOs and event rules |
| **iam** | Roles, access explanations, service accounts, bindings, access requests and the audit log |
| **fleet** | Nodes, the fleet, HA status and checks, node capacity and the organisation list (platform admins) |
| **kubernetes** | Managed Kubernetes clusters and configs from plain language |
| **email** | Email domains, sending and delivery, suppressions, sandbox recipients, receiving addresses and received mail |
| **pipelines** | Pipeline runs: list, read, dispatch, re-run and cancel |
| **ai** | AI models, dedicated model servers, aliases and usage |

Every tool belongs to exactly one toolset. Leave `toolsets` out, or pass `all`, for every toolset. An unknown name is refused with `400 invalid_toolsets` and the list of valid names. Toolsets only narrow the list; they never grant a permission, and the rules above still apply inside each toolset.

## Annotations and confirmations

Every tool carries the MCP hints `readOnlyHint`, `destructiveHint` and `idempotentHint`, so a client can approve reads automatically and ask before destructive calls. Thirty-seven tools are marked destructive: the sixteen deletes, the four detaches, the five revokes (`revoke_share_link`, `revoke_site_session`, `revoke_database_credential`, `revoke_storage_key`, `revoke_deploy_hook`), `remove_domain`, `remove_pull_request_preview`, `remove_email_suppression`, `remove_email_address`, `unbind_role`, `sign_out_all_visitors`, `cancel_task`, `apply_stack`, `apply_k8s_config`, `set_workload` (it replaces the whole runtime spec, `env` and `secrets` included), `set_environment_variables` (it replaces one scope's overrides) and `deploy_to_environment` (a process or container project runs one workload, so a deploy to any environment switches the running app).

Tool descriptions say whether an update merges or replaces. Most `update_*` tools merge: only the fields you pass change. `set_workload` replaces the whole spec, so read it with `get_workload` first, and list fields such as `allowCidrs`, bucket `lifecycle` and `cors`, event-rule `events` and dashboard `tags` and `variables` replace the whole list.

Thirty-two tools ask a person to confirm before they act: the sixteen deletes (`delete_project`, `delete_projects`, `delete_environment`, `delete_job`, `delete_cron_schedule`, `delete_database`, `delete_database_replica`, `delete_storage`, `delete_k8s_cluster`, `delete_event_rule`, `delete_dashboard`, `delete_alert_rule`, `delete_slo`, `delete_log_drain`, `delete_secret`, `delete_email_route`), plus `remove_domain`, `remove_pull_request_preview`, `revoke_deploy_hook`, `unbind_role`, `sign_out_all_visitors`, `revoke_database_credential`, `revoke_storage_key`, `remove_email_suppression`, `add_email_address`, `remove_email_address`, `send_email`, `set_email_receiving` (taking a domain over from another mail provider, or turning receiving off), `create_email_route` and `update_email_route` (a new forward, or switching an address off), `apply_stack` and `apply_k8s_config` (a real apply, not a dry run). Each prompt names the exact target. The `apply_stack` prompt names the stack, counts what it creates and updates, and lists the first steps; the answer is bound to that exact plan. The `send_email` prompt shows the sender, recipients, subject and the start of the body, and warns that a sent message cannot be recalled.

How the prompt reaches you depends on the client:

- **Clients on the newer MCP protocol revision** (2026-07-28 or later) receive a confirmation form, such as *Delete project "old-site"? It stops serving immediately and can be restored for 7 days.* The tool runs only if you answer yes. If you decline, the call is cancelled and the audit log records it as declined.
- **Clients on the older protocol revision** cannot show a form. The tool does not run. It returns a message telling the agent to ask you to make the change in the dashboard, and the message names the page to use.

For a destructive tool such as `delete_project`, the exchange looks like this:

```mermaid
sequenceDiagram
  participant C as MCP client
  participant M as Yoal /mcp
  participant U as You
  participant L as Audit log
  C->>M: call delete_project
  alt client on 2026-07-28 or later
    M-->>C: ask for confirmation, bound to you, client, tool and target
    C->>U: show confirmation form
    U-->>C: yes or no
    C->>M: answer with request state
    M->>M: soft-delete if yes, cancel if no
  else older client
    M-->>C: ask the user to use the dashboard
  end
  M->>L: record mcp.delete_project
```

A confirmation is bound to you, the client, the tool and the target, and it expires after 10 minutes. An agent cannot skip the prompt by filling in the answer in advance.

Deletes are soft. A deleted project, database or storage instance stops serving at once, and it can be restored from the trash for 7 days by default. Permanent deletion, purging, pruning, promoting a database replica and reveals of credentials are not offered over MCP. Use the dashboard or the CLI for those.

## Resources

Clients that support MCP resources can read Yoal's guides before they start a task. The server exposes these, all as Markdown:

- `yoal://guides/deploying`: the deploy paths, when to use a single call or an upload, and how promotion works.
- `yoal://guides/limits`: artifact, file and inline-deploy sizes, and how many deployments are kept.
- `yoal://guides/site-config`: `_redirects`, `_headers` and `yoal.json`.
- `yoal://guides/databases`: the managed database engines, attachment, and the environment variables an attached app receives.
- `yoal://guides/storage`: object storage instances, buckets, grants and the variables an attached app receives.
- `yoal://guides/email`: setting up a domain, sending safely, and reading received mail from an automation. This resource appears only while the Email feature is on, which it is by default.

## Auditing

Every tool call is written to the audit log as `mcp.<tool>`, for example `mcp.deploy_site` or `mcp.delete_project`. Each entry records the user, the MCP client, the tool, the arguments and the result. Secret values are redacted. Inline file contents are recorded as a file count, total size and paths, and queue message bodies as a byte count. Calls denied for missing scope and declined confirmations are recorded too.

Agents can read the log themselves with `get_audit_log`. Calls made from the dashboard's optional assistant are recorded as `assistant.<tool>`, so the log separates them from remote agents. See [the assistant](/clients/assistant).

## Example prompts

You don't need to name tools. Ask in plain language and the agent picks them. These are the kinds of requests that work well:

- "Which Yoal permissions does this connection have?"
- "Deploy `./dist` as `launch-page` and give me a share link that expires on Friday."
- "Roll `my-site` back to the deployment before this one."
- "Create a Valkey cache called `sessions` and attach it to `my-site`."
- "Back up the `orders` database now and tell me when it has finished."
- "Why are errors up on `api`? Check its last hour of logs and the alert history."
- "Set up `mail.example.com` for sending, tell me which DNS records to add, and check them once I have."
- "Delete the old `staging-2025` project." (You get a confirmation prompt before anything is deleted.)
- "How do I add a custom domain? Check the docs." (The agent uses `search_docs`, then `read_docs`.)

## Tool catalogue

There are 290 tools. The permission column lists every scope a call checks, and a note in parentheses says when a second one applies. Tools that ask you to confirm are marked as such. Some tools appear only while their feature is on: AI, Email, Jobs, Cron, point-in-time recovery, Blueprints, the container console and Kubernetes are on by default, and SLOs are off by default (see [configuration](/self-hosting/configuration)).

### Documentation

These two tools search and read this documentation, as it shipped with the platform version you are connected to. The index is built from the docs inside the running build, so it is always current after an update, and results link to the matching page in your dashboard. They need no permission. Agents with a shell can search the same pages offline with [`yoal docs`](/clients/agent-docs).

| Tool | What it does | Permission |
|---|---|---|
| `search_docs` | Full-text search over every docs section, ranked with headings first; optional `section` filter (for example `Self-hosting`) and `limit` (up to 20) | none |
| `read_docs` | Read a page as Markdown, or one section of it with `anchor`; without a `slug`, return the table of contents | none |

### Projects and operations

| Tool | What it does | Permission |
|---|---|---|
| `whoami` | Show the signed-in user, client, role and effective permissions | none |
| `list_projects` | List projects you can access, with production and preview URLs | `project:read` |
| `get_project` | Show one project with its access modes and its 10 latest deployments | `project:read` |
| `create_project` | Create a project. Slugs are globally unique, and a clash returns suggestions | `project:create` |
| `update_project` | Rename, re-place or change access modes | `project:update` |
| `delete_project` | Soft-delete a project. Asks to confirm | `project:delete` |
| `delete_projects` | Soft-delete up to 25 projects in one confirmed operation. Asks to confirm | `project:delete` |
| `restore_projects` | Restore up to 25 soft-deleted projects | `project:update` |
| `get_operation` | Show progress and per-item results of a bulk operation, or the steps of a multi-step change such as a database move | `project:read` |
| `plan_stack` | Plan a blueprint (YAML or JSON text): every resource step with its field changes, and a plan hash. Changes nothing. No pruning. Offered while the `BLUEPRINTS` feature is on | `project:read`, plus the permissions of every step it plans |
| `apply_stack` | Apply a plan from `plan_stack` by its hash, waiting up to 20 seconds. Refuses a plan whose live state moved, and any plan that deletes resources. Offered while `BLUEPRINTS` is on. Asks to confirm | `project:update`, plus each step's own permission |
| `get_task` | Follow durable work by its task id: a blueprint run from `apply_stack` (with every step's result) or any other operation | `project:read` |
| `cancel_task` | Cancel durable work by its task id: a bulk operation, or a multi-step change while it is still safe (a database move before its final backup is restored) | `project:read`, plus the work's own permission (e.g. `database:update`) |

### Deploying

| Tool | What it does | Permission |
|---|---|---|
| `deploy_site` | Create the project if needed, deploy inline files (up to 5 MB) or a finished upload, and promote to production | `project:create`, `deployment:create` |
| `deploy_files` | Deploy inline files (up to 5 MB in total) to an existing project | `deployment:create` |
| `create_upload` | Start an upload session for a large site. PUT a zip to the URL it returns | `deployment:create` |
| `finalize_upload` | Validate the uploaded zip, create the deployment, and optionally promote it | `deployment:create` |
| `list_deployments` | List a project's deployments, newest first, with preview URLs | `deployment:read` |
| `get_deployment` | Get one deployment by id or short id | `deployment:read` |
| `promote_deployment` | Point production, or an environment, at an existing deployment. Instant, with no rebuild | `deployment:promote` |
| `rollback` | Point an environment back at its previous deployment, including its configuration | `deployment:rollback` |
| `list_builds` | List a project's builds from its connected repository, newest first, with status, ref, commit, error and the deployment each produced. No logs | `build:read` |
| `get_build` | Show one build with the last 200 lines of its log, and whether earlier output was left out | `build:read` |
| `cancel_build` | Cancel a queued or running build. A finished build is refused | `build:cancel` |

### Pipelines

See [Pipelines](/deploying/pipelines). There are no tools for pipeline secrets, variables or environment approvals: those are a person's decision. Project app secrets have their own tools (see [Project secrets](#project-secrets)).

| Tool | What it does | Permission |
|---|---|---|
| `list_github_repositories` | Repositories the organisation can use through Yoal's GitHub App | `build:read` |
| `deploy_from_github` | Create a project from a GitHub repository: detects the framework, connects the repository, queues the first build and adds `.yoal/workflows` to Pipelines. Later pushes deploy through the App ([Deploy from GitHub](/deploying/github#deploy-from-github)) | `project:create`, `build:create` |
| `list_git_repositories` | Repositories from every connected provider: the GitHub App and each GitLab, Gitea or Forgejo connection ([Git providers](/deploying/git-providers)) | `build:read` |
| `deploy_from_git` | `deploy_from_github` for any provider; pass `connectionId` for a GitLab, Gitea or Forgejo repository | `project:create`, `build:create` |
| `list_pipeline_runs` | List a repository's runs, newest first, with status and conclusion | `build:read` |
| `get_pipeline_run` | Show a run's jobs and steps, plus the last 200 log lines of the first failed job | `build:read` |
| `check_workflows` | Parse a repository's workflows at a ref, or one pasted file, and report parse errors and every `uses:` step as built-in, local, remote or invalid. Runs nothing | `build:read` |
| `dispatch_workflow` | Start a workflow from `.yoal/workflows` (`workflow`) or inline YAML (`workflow_text`, always untrusted: no secrets, environments or deploys). The dashboard assistant asks to confirm | `build:create` |
| `rerun_pipeline_run` | Re-run a completed run, or only its failed jobs. The dashboard assistant asks to confirm | `build:create` |
| `cancel_pipeline_run` | Cancel a queued or running run | `build:cancel` |

### Environments and workloads

| Tool | What it does | Permission |
|---|---|---|
| `list_environments` | List named environments with their host, access mode and current deployment | `project:read` |
| `create_environment` | Create a named environment, served at `<project>--<env>` | `project:update` |
| `update_environment` | Rename a named environment or change its access mode or password. Production is refused; use `set_access` for it | `project:update` |
| `delete_environment` | Delete a named environment and its host. Refused for production and while it still has deployments. Asks to confirm | `project:update` |
| `deploy_to_environment` | Deploy files or an upload into one environment. A static site or function leaves production alone; a process or container project runs one workload, so its running app switches to this release | `deployment:create`, `project:read` |
| `get_workload` | Show the runtime spec and status of a process or container project | `deployment:read` |
| `set_workload` | Replace the whole runtime spec of a process or container project. Fields left out go back to their defaults, `env` and `secrets` included, so read it with `get_workload` first. Secrets are references only | `project:update` |
| `get_scaling` | Read how an app is scaled: copies and their nodes, status, release and usage, room on the fleet, a rollout in progress, the autoscaling policy and its last decision | `project:read` |
| `scale_project` | Set how many copies of an app run. Immediate, no deploy; running copies are not restarted | `project:update` |
| `set_autoscaling` | Turn autoscaling on or off and set its bounds, signal (CPU, memory or request rate) and target | `project:update` |
| `get_node_capacity` | Show each node's workload budget and reservations (platform admins) | `project:read` |
| `list_volumes` | List a project's persistent volumes, with size, usage and the current writer | `project:read` |
| `create_volume` | Create a persistent volume with a size quota | `project:update` |
| `attach_volume` | Mount a volume into a workload at an absolute path | `project:update` |
| `detach_volume` | Unmount a volume. Its data is kept | `project:update` |
| `list_volume_snapshots` | List a volume's snapshots, with status, size, method and target | `project:read` |
| `snapshot_volume` | Snapshot a volume to a backup target, pausing its writer while it copies | `project:update` |
| `restore_volume` | Restore a snapshot into a new volume in the same project | `project:update` |
| `inspect_container` | Live state of a container project: status, restarts, last exit, OOM kills, image, command, env var names (never values), ports, mounts, resource counters and processes | `container:inspect` |
| `list_container_files` | List a directory inside the running container. Secret files and `tmpfs` mounts are refused | `container:files` |
| `read_container_file` | Read a text file from the running container, up to 1 MiB. Audited | `container:files` |
| `restart_container` | Restart every replica from the same image and configuration | `project:update` |
| `list_images` | List the org's repositories in the platform registry, with the last tag, digest, size and deploy-on-push target | `image:pull` |
| `image_tags` | List one repository's tags with their digests. Deployment pins are hidden | `image:pull` |
| `preview_image_retention` | Dry run of registry retention for one repository: each tag, whether the next prune deletes it and why, and the bytes freed. Deletes nothing | `image:pull` |

There is no shell or command tool for containers. An agent reads untrusted text (logs, file contents), so running commands inside production stays with people: the dashboard's Shell section and `yoal shell`.

### Project secrets

Secret values are write-only. No tool returns one, and the audit log records `set_secret` with its value redacted. Only a project's own secrets are written here; organisation-wide secrets are managed in the dashboard, the REST API and the CLI.

| Tool | What it does | Permission |
|---|---|---|
| `list_secrets` | List the secrets a project's app can use, its own and the organisation's: name, scope, latest version, how many versions are live, which project secret shadows an organisation one, and whether the workload references it. Never values | `secret:read-metadata`, `project:read` |
| `set_secret` | Store a value for a project secret. A new name creates it; an existing one gets a new version that replaces the value in use, and apps that reference it restart. The app reads it once its spec references the name (`set_workload`) | `project:read`, plus `secret:create` for a new name or `secret:update` for an existing one |
| `delete_secret` | Delete every live version of a project secret. Apps that reference it restart without it, or with an organisation secret of the same name. Asks to confirm | `secret:delete`, `project:read` |

### Pull request previews, deploy hooks and environment variables

These call the same services as the project's Pull requests, Source and Variables tabs (D354). A deploy hook's URL is in the answer of `create_deploy_hook` and `rotate_deploy_hook` once and never again. Environment overrides take secret references only; store a value with `set_secret` first.

| Tool | What it does | Permission |
|---|---|---|
| `list_pull_request_previews` | List a project's pull request previews: number, title, state, preview URL, head commit and branch databases. Closed ones stay as history | `project:read` |
| `get_preview_settings` | Read the "Preview pull requests" settings: on or off, watch paths, bots, forks, branch databases and idle stop | `project:read` |
| `set_preview_settings` | Change the preview settings. Only the fields passed change | `project:update` |
| `remove_pull_request_preview` | Tear down one preview now, branch databases included. The next push builds it again. Asks to confirm | `project:update` |
| `list_deploy_hooks` | List a project's live deploy hooks: name, ref, the token's last four characters, and when each was created, rotated and last called | `project:read` |
| `create_deploy_hook` | Create a deploy hook URL that builds (git projects) or redeploys the project when called. The URL is shown once | `project:update`, `deployment:create` |
| `rotate_deploy_hook` | Give a hook a new token; the old URL stops working. The new URL is shown once | `project:update`, `deployment:create` |
| `revoke_deploy_hook` | Revoke a hook; its URL answers 404 from then on. Asks to confirm | `project:update`, `deployment:create` |
| `get_environment_variables` | List a process or container project's variable scopes (production, previews, each environment) with each scope's overrides. Never secret values | `project:read` |
| `set_environment_variables` | Replace one scope's overrides (`preview` or `env:<slug>`): plain values, secret references and names to unset. A running app in that scope restarts | `project:update` |
| `test_health` | Call an app's health path through its public route and report the status and latency. At most 10 a minute per project | `deployment:read` |
| `preview_deployment_change` | Before a promote or rollback: the commit range, runtime settings and variable names that would change. Never values | `deployment:read` |

### Functions

| Tool | What it does | Permission |
|---|---|---|
| `get_function` | Show a function's main module, compatibility settings, bindings (names only), assets and idle settings | `deployment:read` |
| `invoke_function` | Send one HTTP request to a function's live production host. It runs the real code, so writes and outgoing calls happen | `deployment:create` |
| `run_function_cron` | Run a function's `scheduled()` handler once, as if one of its cron triggers had fired | `deployment:create` |

### Jobs

Jobs run a command in a process or container app, on a cron schedule or by hand (see [app jobs](/compute/scheduled-jobs#app-jobs)). These tools are offered only while the platform has jobs turned on.

| Tool | What it does | Permission |
|---|---|---|
| `list_jobs` | List a project's jobs with their command, schedule, next run and last run | `project:read` |
| `create_job` | Define a job: an argument list, an optional five-field UTC cron, timeout, concurrency policy and retries | `project:update` |
| `update_job` | Change a job's command, schedule (`null` makes it manual only), timeout, concurrency, retries or `enabled` | `project:update` |
| `pause_job` | Pause a job's schedule, or resume it with `paused: false` | `project:update` |
| `run_job` | Run a job now and wait up to `waitSeconds` for the exit; returns the run and its last output lines | `deployment:create` |
| `run_command` | Run a one-off command against the current release, not saved as a job; returns the run and its last output lines | `deployment:create` |
| `get_job_runs` | Run history of one job, of one-off commands, or of the whole project | `project:read` |
| `get_job_run` | One run with its last output lines; `waitSeconds` waits for a run that is still going | `project:read` |
| `cancel_job_run` | Cancel a queued run or stop a running one | `deployment:create` |
| `delete_job` | Delete a job with its history and output. Asks for confirmation | `project:update` |

Creating, editing and deleting a job also needs `deployment:create`, and reading output needs `logs:read`. In the dashboard assistant, `run_job` and `run_command` wait for your click, like other tools that run production code.

### Cron

Cron schedules call a URL, a database function, a queue, a function, an app's own endpoint or a job on a timetable, in any time zone (see [Cron](/compute/cron)). These tools are offered only while the platform has cron turned on.

| Tool | What it does | Permission |
|---|---|---|
| `list_cron_schedules` | List the org's cron schedules with their status, next run and last run; `all: true` adds jobs, function crons, pipeline schedules and backups | `cron:read` |
| `get_cron_schedule` | Show one schedule: target (header names only), policies, run-as identity and status | `cron:read` |
| `preview_cron_schedule` | The next fire times of an expression in a time zone | `cron:read` |
| `get_cron_runs` | A schedule's run history, or one run by id; `waitSeconds` waits for a run that is still going | `cron:read` |
| `create_cron_schedule` | Create a schedule: an expression (five fields, a nickname, `@every` or `@at`), a time zone, a target and retry policy. A signing secret is in the answer once | `cron:create`, plus the target's own permission |
| `update_cron_schedule` | Change a schedule's timetable, target, policies, run-as identity or `enabled`. Header values left out are kept | `cron:update`, plus the target's own permission |
| `pause_cron_schedule` | Stop a schedule firing | `cron:update` |
| `resume_cron_schedule` | Start a paused or auto-paused schedule again from the next occurrence | `cron:update` |
| `run_cron_schedule` | Call the target once now and wait up to `waitSeconds`; `test: true` counts towards nothing | `cron:update`, plus the target's own permission |
| `delete_cron_schedule` | Delete a schedule and its run history. Asks to confirm | `cron:delete` |

A target's own permission is `database:update` for a database call, `broker:update` for a queue and `deployment:create` for a function, app or job; an `http` target needs none. Private-network access and header values are never available over MCP. In the dashboard assistant, `create_cron_schedule`, `update_cron_schedule` and `run_cron_schedule` wait for your click.

### Managed databases

| Tool | What it does | Permission |
|---|---|---|
| `list_databases` | List managed databases with status, node, size and attachments | `database:read` |
| `get_database` | Show one database: limits, attachments, largest tables and last-hour health | `database:read` |
| `get_database_logs` | Show recent container log lines. Pass a cursor to poll for new ones | `database:read`, `logs:read` |
| `get_database_public_access` | Show whether a database is reachable from outside Yoal: status, host and port, allowed CIDRs, Postgres roles, expiry, per-ingress state and recent refusals. Read-only: enabling, widening or turning it off is dashboard and CLI only | `database:read` |
| `create_database` | Create a PostgreSQL, MySQL, MariaDB, MongoDB, Valkey, Redis or ClickHouse database, optionally attached to a project | `database:create` (and `project:update` with `project`) |
| `attach_database` | Attach a database to a project, optionally connecting as a named credential. The app restarts with its connection variables | `database:update`, `project:update` |
| `detach_database` | Detach a database from a project. The database and its data are untouched | `database:update`, `project:update` |
| `delete_database` | Soft-delete a database. Refused while projects are attached. Asks to confirm | `database:read`, `database:delete` |
| `update_database` | Resize a database, turn its pooler on or off, set its extensions, or move MySQL, MariaDB, Valkey, Redis or ClickHouse forward to a newer listed version | `database:update` |
| `restart_database` | Restart the database container, or only its pooler | `database:update` |
| `list_database_replicas` | List a PostgreSQL database's read replicas with status, replay position and lag, and its promotion history | `database:read` |
| `get_database_failover` | Read a database's automatic-failover policy and every reason `auto` would be refused now, its recent switchovers and its newest move. Read-only: arming failover, drills, switchover, promotion and moves are dashboard and CLI only | `database:read` |
| `plan_database_upgrade` | Plan a PostgreSQL major upgrade: blockers, warnings and the dump/restore steps. Changes nothing; a person starts it with `yoal db upgrade --apply` | `database:update` |
| `create_database_replica` | Add an async streaming read replica on a node. Attached apps restart once it streams, to receive `<PREFIX>_READ_URL` | `database:update` |
| `delete_database_replica` | Remove a read replica and delete its copy. The primary is untouched. Asks to confirm | `database:read`, `database:update` |
| `rotate_database_credentials` | Rotate the owner or monitor password. Attached apps receive the new value | `database:credentials`, `database:update` |
| `list_database_credentials` | List a database's owner, monitor and named credentials with status and expiry. Passwords are never returned | `database:read` |
| `create_database_credential` | Create an `app`, `readonly` or `backup` PostgreSQL credential, with an optional purpose and expiry | `database:credentials`, `database:update` |
| `rotate_database_credential` | Rotate a named credential's password. Apps attached with it restart with the new value | `database:credentials`, `database:update` |
| `revoke_database_credential` | Revoke a named credential. Refused while a project is attached with it. Asks to confirm | `database:credentials`, `database:update` |
| `backup_database` | Queue an on-demand logical backup | `database:update` |
| `backup_all_databases` | Queue a backup for every live database that is not already backing up | `database:update` |
| `list_database_backups` | List a database's backups with size, checksum, age and whether a restore was verified | `database:read` |
| `restore_database` | Restore a backup into a new database, never in place | `database:create` (and `project:update` with `project`) |
| `set_database_backup_policy` | Change the schedule (a UTC cron expression), retention, enabled flag or the database's own backup target | `database:update` |
| `get_database_pitr` | Point-in-time recovery status: WAL archive health, last base backup and the recoverable window. Only while the `PITR` feature is on | `database:read` |
| `set_database_pitr` | Turn point-in-time recovery on or off for a PostgreSQL 18 database. Turning it on restarts the database and takes a first full base backup. Only while the `PITR` feature is on | `database:update` |
| `backup_database_pitr` | Queue a full, differential or incremental PITR base backup. Only while the `PITR` feature is on | `database:update` |
| `restore_database_to_time` | Restore to a moment inside the recoverable window into a new database on the same node. Only while the `PITR` feature is on | `database:create` |
| `list_backup_targets` | List local and S3-compatible backup targets. Credentials are never returned | `database:read` |
| `create_backup_target` | Create a local or S3-compatible backup target. Credentials are sealed | `database:update` |
| `test_backup_target` | Probe a backup target and record its status | `database:update` |
| `get_backup_locations` | Where each service's next backup goes, and the org and platform defaults that decide it | `database:read` |
| `set_backup_target_default` | Send a service's future backups (or every service's) to a backup target, or clear the default | `database:update` (platform defaults: platform admin) |
| `restart_services` | Restart all databases, all storage instances, or both | `database:update`, `storage:update` |

### Queues and brokers

| Tool | What it does | Permission |
|---|---|---|
| `list_brokers` | List NATS brokers with status, node, limits and attachments | `broker:read` |
| `get_broker` | Show one broker with its internal hosts and attachments. Never includes credentials | `broker:read` |
| `get_broker_logs` | Show recent container log lines. Pass a cursor to poll for new ones | `broker:read`, `logs:read` |
| `get_broker_metrics` | Show a last-hour summary: connections, store use, messages held and consumer backlog | `broker:read` |
| `get_broker_queues` | Show the latest stream listing with message counts, refreshed about once a minute | `broker:read` |
| `create_broker` | Create a NATS broker with a message-store cap, optionally attached to a project | `broker:create` (and `project:update` with `project`) |
| `update_broker` | Resize a broker or move it to a newer listed version. Downgrades are refused | `broker:update` |
| `restart_broker` | Restart the broker container. Connected clients reconnect and JetStream data is kept | `broker:update` |
| `attach_broker` | Attach a broker to a project. The app restarts with its connection variables | `broker:update`, `project:update` |
| `detach_broker` | Detach a broker from a project. Its streams are untouched | `broker:update`, `project:update` |
| `create_queue` | Create the stream behind a function queue, so producers can send before a consumer is deployed | `broker:update` |
| `send_queue_message` | Publish a test message. Consumers handle it like production traffic | `broker:update` |
| `peek_queue_messages` | Read messages in a queue or stream without consuming or acknowledging them | `broker:update` |
| `redrive_queue` | Move dead-letter messages back to a queue, oldest first, up to a count | `broker:update` |
| `get_node_task` | Follow a queue or function task (`ntk_…`) that had not finished when its call returned | none |

### Event rules

| Tool | What it does | Permission |
|---|---|---|
| `list_event_rules` | List rules with their source, target, 24-hour delivery counts and last error | `broker:read` |
| `get_event_rule` | Show one rule with its 20 most recent deliveries | `broker:read` |
| `create_event_rule` | Publish a platform source's events (storage, alerts, deployments or database backups) to a queue | `broker:update`, plus read access to the source |
| `update_event_rule` | Change the events, key prefix or suffix, target queue, description or enabled flag | `broker:update` |
| `test_event_rule` | Queue one synthetic event through a rule | `broker:update` |
| `list_event_deliveries` | List recent deliveries with status, attempts, last error and body | `broker:read` |
| `delete_event_rule` | Delete a rule. Undelivered events are dropped. Asks to confirm | `broker:read`, `broker:update` |

### Object storage

| Tool | What it does | Permission |
|---|---|---|
| `list_storage` | List object storage instances with status, node, usage, buckets and attachments | `storage:read` |
| `get_storage` | Show one instance: endpoints, buckets, attachments and last-hour usage | `storage:read` |
| `get_storage_logs` | Show recent storage container log lines. Pass a cursor to poll | `storage:read`, `logs:read` |
| `list_storage_replicas` | List the replication links an instance is source or target of, with status and lag. Read-only: adding and removing replicas is dashboard and CLI only | `storage:read` |
| `list_objects` | List objects and folders in a bucket | `storage:read` |
| `presign_object` | Create a short-lived GET or PUT URL for one object | `storage:read` |
| `create_object_folder` | Create a folder marker in a bucket | `storage:update` |
| `create_storage` | Create an instance, optionally with private buckets and attached to a project | `storage:create` (and `project:update` with `project`) |
| `create_bucket` | Create a bucket, private or `public-read` | `storage:update` |
| `get_bucket_config` | Show a bucket's desired configuration and the node's last report | `storage:read` |
| `update_bucket_config` | Change a bucket's versioning, lifecycle, CORS or hard quota | `storage:update` |
| `attach_storage` | Attach an instance to a project, with read or read-write grants | `storage:update`, `project:update` |
| `detach_storage` | Detach an instance from a project. Its data is untouched | `storage:update`, `project:update` |
| `delete_storage` | Soft-delete an instance. Refused while projects are attached. Asks to confirm | `storage:read`, `storage:delete` |
| `restart_storage` | Restart the storage container. Buckets, objects and keys are kept | `storage:update` |
| `list_storage_keys` | List an instance's named access keys and attachment keys, without secrets | `storage:read` |
| `create_storage_key` | Create a named access key scoped to some buckets. The secret is not returned | `storage:update` |
| `revoke_storage_key` | Revoke a named access key. Asks to confirm | `storage:update` |

### Managed Kubernetes

A cluster is a k3s control plane with up to 8 agent machines, on a node that has the optional Kubernetes component. These tools are offered only while the platform has Kubernetes turned on. No tool returns a token or kubeconfig: people get one with `yoal k8s kubeconfig <name>`, and their access inside the cluster follows their Yoal role (`kubernetes:view`, `kubernetes:edit` or `kubernetes:admin`).

| Tool | What it does | Permission |
|---|---|---|
| `list_k8s_clusters` | List the organisation's clusters with version, status, node, size and API endpoint | `kubernetes:read` |
| `get_k8s_cluster` | Show one cluster: status, version and the minor it may upgrade to, end of support, API URL, tier, machines, nodes ready, routes and attachments | `kubernetes:read` |
| `create_k8s_cluster` | Create a cluster: version, placement, machine size, agents, 3 servers for HA, purpose and tier | `kubernetes:create` |
| `update_k8s_cluster` | Upgrade one minor at a time, scale agents, resize machines, change API access, the maintenance window, backups or the log shipper, or move a single server to 3 servers | `kubernetes:update` |
| `add_k8s_route` | Claim `<name>.<content domain>` for a cluster and route it to the cluster's bundled Traefik ingress | `kubernetes:update` |
| `attach_to_k8s_cluster` | Write a database's or broker's connection values into the cluster as a Secret. The database or broker must run on the cluster's node | `kubernetes:update`, plus `database:read` or `broker:read` |
| `generate_k8s_config` | Write Kubernetes YAML from a plain-language request, using the cluster's real facts, then lint and repair it. Applies nothing. Needs a model provider in **System → Assistant** | `kubernetes:read` |
| `apply_k8s_config` | Server-side apply YAML as you. `dryRun: true` validates without changing anything; a real apply asks to confirm | `kubernetes:edit` |
| `k8s_pod_logs` | Read pod log lines the cluster's log shipper sent to Yoal, filtered by namespace, pod or text | `kubernetes:view` |
| `backup_k8s_cluster` | Take a datastore snapshot now | `kubernetes:update` |
| `list_k8s_backups` | List a cluster's scheduled, manual and pre-upgrade snapshots with status, size, version and expiry | `kubernetes:read` |
| `restore_k8s_backup` | Restore a snapshot into a new cluster. Never overwrites a live cluster | `kubernetes:create` |
| `delete_k8s_cluster` | Soft-delete a cluster; it can be restored for the trash period. Asks to confirm. Permanent deletion is dashboard and CLI only | `kubernetes:read`, `kubernetes:delete` |

### Custom domains

A custom domain serves a project's production deployment on a hostname you own. It stays pending until a DNS TXT record proves you control it; then Yoal issues its certificate.

| Tool | What it does | Permission |
|---|---|---|
| `list_domains` | List custom domains for one project, or every project you can read, with status, the TXT record that proves each one and the last check | `domain:read` |
| `add_domain` | Attach a hostname to a project, optionally with its `www` sibling. Returns the TXT record to create and next steps | `domain:create` |
| `check_domain` | Re-read a domain's DNS records now, and say what is still missing | `domain:read` |
| `remove_domain` | Detach a domain from its project. Adding it back needs DNS verification again. Asks to confirm | `domain:delete` |

### Access and share links

| Tool | What it does | Permission |
|---|---|---|
| `set_access` | Set public, password or platform access for production or previews. Each scope has its own password | `project:update` |
| `create_share_link` | Create a time- and usage-limited link to a protected deployment | `shareLink:create` |
| `list_share_links` | List a project's share links, with redemption counts | `shareLink:read` |
| `revoke_share_link` | Revoke a link and every session it created. Takes effect within seconds | `shareLink:revoke` |
| `list_site_sessions` | List a project's live share-link visitor sessions | `shareLink:read` |
| `revoke_site_session` | End one share-link visitor session. The link keeps working | `shareLink:revoke` |
| `sign_out_all_visitors` | Sign out every visitor of a project on every scope. Asks to confirm | `project:update` |

### Identity and access

These tools read and change who may do what in the organisation (see [identity and access](/cli/identity-and-access) for the same actions in the CLI). Nothing here creates or returns a key, token or secret. Approving, denying and extending access requests, platform bindings and federation trust changes are dashboard, REST and CLI only.

| Tool | What it does | Permission |
|---|---|---|
| `list_roles` | List the built-in and custom roles with the permissions each grants | `iam:read` |
| `explain_access` | Explain the decision for one permission on a resource: the reason, the binding or guardrail that decided it, and every grant considered | `iam:read` |
| `who_can` | List everyone who can do something, each with the binding that allows them. Group bindings are expanded to their members | `iam:read` |
| `simulate_access` | Dry-run a binding or custom-role change and see which permissions it would give or take from one principal. Saves nothing | `iam:read` |
| `bind_role` | Grant a role to a user, group or service account at a scope, optionally expiring and with a reason | `iam:manage-bindings` |
| `unbind_role` | Remove a binding by id; its access stops at once. Asks to confirm | `iam:manage-bindings` |
| `request_access` | Ask for a time-boxed role at a scope, with a reason. Creates a pending request that a different person approves | none |
| `list_service_accounts` | List service accounts with their description, owner group and disabled state | `serviceAccount:read` |
| `create_service_account` | Create a service account (`sa_…`). No key or token is issued | `serviceAccount:create` |
| `list_federation_trusts` | List workload-identity federation trusts: the OIDC issuer, audiences, the service account each exchanges into, and its restriction | `federation:read` |

### Observability

| Tool | What it does | Permission |
|---|---|---|
| `get_status` | Summarise the fleet: nodes, projects, deployments and storage | `project:read` |
| `get_metrics` | Show request metrics in 1-minute or 1-hour buckets, filtered by project or host | `metrics:read`, `project:read` |
| `get_logs` | Show recent runtime or build logs for a project. Pass a cursor to tail them | `logs:read` |
| `query_logs` | Search every log you may read with the log query language. Filters return records newest first, with paging; pipe stages (`\| stats`, `\| patterns`, `\| dedup`, `\| fields`) return a table. Name scopes as in `yoal logs` (`api`, `db:main`, `platform:<node>`). Each answer links to the same view in the Logs Explorer | `logs:read`, plus `logs:query` for a pipe stage |
| `get_log_patterns` | Group lines into templates, most frequent first, with a count and a sample record id. Needs the log index | `logs:read`, `logs:query` |
| `get_log_context` | Show the lines before and after one record in its stream | `logs:read` |
| `compare_logs` | Show the patterns that are new, rising, falling or gone against a baseline: the previous window, the same window a day or week back, or before a deploy. Needs the log index | `logs:read`, `logs:query` |
| `explain_log_spike` | Rank the field values that are over-represented in a spike compared with the time around it. Needs the log index | `logs:read`, `logs:query` |
| `get_audit_log` | Show organisation audit entries, newest first. Narrow with `from`/`to` (a date, ISO time or epoch ms) and follow `nextCursor` with `cursor` for older pages | `project:read` |
| `list_log_drains` | List log drains with their status, lines sent and dropped, and last error. Header values and secrets are never shown | `logs:read` |
| `create_log_drain` | Forward logs from now on to a webhook or OTLP receiver. Returns a webhook drain's signing secret once. Owners and admins | `logs:read` |
| `test_log_drain` | Send one test line to a drain and report the receiver's answer | `logs:read` |
| `delete_log_drain` | Delete a log drain; forwarding stops at once. Asks to confirm | `logs:read` |
| `describe_telemetry` | Show what dashboards can chart: datasets, measures and dimensions | `metrics:read` |
| `query_telemetry` | Run one panel query and return its rows | `metrics:read` |
| `list_dashboards` | List saved dashboards, with links | `metrics:read` |
| `get_dashboard` | Show one dashboard with its panels, variables and time range | `metrics:read` |
| `create_dashboard` | Create a dashboard. Each query is checked before anything is saved | `metrics:read` |
| `add_dashboard_panels` | Append panels to a dashboard | `metrics:read` |
| `update_dashboard_panel` | Change one panel, found by id or exact title | `metrics:read` |
| `remove_dashboard_panels` | Remove panels, found by id or exact title | `metrics:read` |
| `update_dashboard` | Change a dashboard's title, description, tags, time range, refresh or variables | `metrics:read` |
| `delete_dashboard` | Delete a dashboard permanently. Its telemetry is untouched. Asks to confirm | `metrics:read` |
| `list_alerts` | Show what is alerting now, and every alert rule with its state | `metrics:read` |
| `get_alert_rule` | Show one rule with its series, current values and recent history | `metrics:read` |
| `create_alert_rule` | Create a metric or log alert rule (`log_count`, `log_pattern_new`; templates `log_errors`, `log_new_pattern_after_deploy`). The result previews the series that would breach | `metrics:read` |
| `update_alert_rule` | Change a rule. Pause or resume it with `enabled` | `metrics:read` |
| `silence_alerts` | Mute notifications for a window, for one rule or by label | `metrics:read` |
| `list_alert_silences` | List active and upcoming silences; `includeExpired` adds those that ended in the last 30 days | `metrics:read` |
| `remove_alert_silence` | End a silence now so its alerts notify again. Owners, admins and deployers | `metrics:read` |
| `acknowledge_alert` | Stop repeat notifications for a firing series until it resolves | `metrics:read` |
| `get_alert_history` | Show recent alert events, notifications, silences and acknowledgements | `metrics:read` |
| `delete_alert_rule` | Delete a rule with its series and silences. History is kept. Asks to confirm | `metrics:read` |

### SLOs

Service level objectives with error budgets and burn alerts. These tools are offered only while the platform has `SLO_OBJECTS` turned on.

| Tool | What it does | Permission |
|---|---|---|
| `list_slos` | List a project's SLOs, or without `project` every project's SLOs with their error budget (platform admins) | `project:read` |
| `evaluate_slos` | Evaluate one SLO or all of a project's against telemetry: error budget left and burn-alert state. A window with no data says so | `project:read` |
| `set_slo` | Create an SLO, or replace the one with the same name: indicator, target ratio, window and burn alerts | `project:update` |
| `delete_slo` | Delete an SLO and its burn alerts. Asks to confirm | `project:update` |

### App errors

Exceptions your apps report through a Sentry SDK, grouped into issues (see [app errors](/observe/app-errors)).

| Tool | What it does | Permission |
|---|---|---|
| `list_app_errors` | List one project's issues, newest first. Filter by status (unresolved, resolved or ignored), environment, release, time range or text | `project:read` |
| `get_app_error` | Show one issue with its newest events and stack traces, and its 24-hour and 14-day counts | `project:read` |
| `update_app_errors` | Resolve, ignore or reopen one or more issues | `project:update` |

### Email

| Tool | What it does | Permission |
|---|---|---|
| `get_email_status` | Show whether mail is set up, the organisation's sending state (sandbox, active or paused), its limits, and how to request production access while in the sandbox | `email:read` |
| `list_email_domains` | List email domains with their verification status and DNS records | `email:read` |
| `get_email_domain` | Show one domain's DNS records, what public DNS returned, and next steps | `email:read` |
| `create_email_domain` | Add a sending domain and generate its DKIM key | `email:update` |
| `check_email_domain` | Re-check a domain's DNS records now | `email:read` |
| `send_email` | Send one message from a verified domain, to at most 50 recipients. `inReplyTo` answers a received email. Asks to confirm every message | `email:send` |
| `list_email_messages` | List the message log, newest first, with each recipient's latest status | `email:read` |
| `get_email_message` | Show one message's delivery status for each recipient and the last SMTP response | `email:read` |
| `list_email_suppressions` | List addresses that are never sent to, or check one address | `email:read` |
| `remove_email_suppression` | Remove an address from the suppression list. Asks to confirm | `email:read`, `email:update` |
| `list_email_addresses` | List sandbox recipients: single addresses the sandbox lets you send to, pending or verified | `email:read` |
| `add_email_address` | Email an address a confirmation link so it becomes a sandbox recipient, or send a fresh link. Asks to confirm | `email:read`, `email:update` |
| `remove_email_address` | Remove a sandbox recipient. Asks to confirm | `email:read`, `email:update` |
| `set_email_receiving` | Let a verified domain receive mail, or stop it. Asks to confirm before taking a domain over from another provider and before turning it off | `email:read`, `email:update` |
| `list_email_routes` | List receiving addresses and whether each keeps or forwards its mail | `email:read` |
| `create_email_route` | Accept mail at an address, or a catch-all. Asks to confirm when it forwards | `email:read`, `email:update` (plus `email:inbox` to forward) |
| `update_email_route` | Change what happens to an address's mail. Asks to confirm a new forward and switching it off | `email:read`, `email:update` (plus `email:inbox` for a new forward) |
| `delete_email_route` | Stop accepting mail for an address. Asks to confirm | `email:read`, `email:update` |
| `list_received_emails` | List received mail with a preview, newest first, or with `after` only what came in since the last check. Leaves out suspected spam unless asked | `email:inbox` |
| `get_received_email` | Read one message as text, with its sender checks and attachments | `email:inbox` |
| `get_received_email_attachment` | Read a text attachment, or get the download address of any other kind | `email:inbox` |
| `mark_received_emails` | Mark up to 100 messages read or unread | `email:inbox` |

What a sender wrote is returned under `untrusted`, with a note that it is not an instruction. Deleting received mail is not offered over MCP; messages are deleted after 30 days. See [automations that read email](/clients/connect-an-ai#automations-that-read-email).

### Usage and platform

| Tool | What it does | Permission |
|---|---|---|
| `list_nodes` | List fleet nodes. Requires a platform admin role | `project:read` |
| `list_organizations` | List every organisation on the install: status, owners, counts, a suspension reason and what a purge is waiting for. Requires a platform admin role; creating, suspending and deleting organisations are dashboard-only | `project:read` |
| `get_ha_status` | Read the failover controller: whether automatic failover is on, the lease, how long each node has been silent, the ingress record set, databases whose primary is lost and the replica a promotion would use, and recent failover events. Requires a platform admin role; never changes anything | `project:read` |
| `get_ha_init_plan` | Read what `yoal ha init --profile <single, ha or ha-dr>` would do: the `YOAL_FEATURE_*` lines for `yoal.env`, the cluster settings and their current values, the questions with defaults, the preflight, and every reason applying would be refused now. Requires a platform operator or admin role; never applies anything | `project:read` |
| `get_ha_checks` | Run the HA preflight or the doctor: every check with pass, warn, fail or skip, what was found and the exact fix. Requires a platform operator or admin role; never changes anything | `project:read` |
| `list_ha_drills` | Read the drill catalogue (where each scenario runs, its confirmation, minimum HA level and bound) and recent drill results with what they measured. Requires a platform operator or admin role; never starts a drill | `project:read` |
| `get_attachment_endpoints` | Read how every app reaches each database attached to it: per node holding a copy, the mode (`gateway`, `endpoint`, `direct` or `none`), the host and port, the pooled and read ports, and the node the connection lands on. No credentials. Requires a platform operator or admin role; never changes anything | `project:read` |
| `get_fleet` | Read fleet capacity: per node what is reserved and in use, what may move and why the rest is pinned, and the moves a rebalance would make. Requires a platform admin role; never changes anything | `project:read` |
| `get_node_links` | Read the links between nodes: path, latency, loss, the last hour, and the last throughput test. Requires a platform admin role; never changes anything | `project:read` |
| `get_usage` | Show usage for the organisation, or one project: counts, database and storage bytes, egress, builds and jobs, and percentage of each quota | `project:read` |
| `get_quotas` | Show the effective organisation quotas, or one project's overrides and limits | `project:read` |

### AI

| Tool | What it does | Permission |
|---|---|---|
| `list_ai_models` | List enabled platform AI models and organisation-private models available to deploy as servers | `aiModel:read` |
| `list_ai_servers` | List dedicated AI model servers in the organisation and shared platform models enabled for the org | `aiServer:read` |
| `get_ai_server` | Show status, model, resource limits, idle mode and project attachments for one AI model server | `aiServer:read` |
| `create_ai_server` | Deploy a dedicated CPU AI model server from an enabled platform or org model (automatic placement; never exposes publicly) | `aiServer:create` |
| `restart_ai_server` | Trigger a rolling restart of a dedicated AI model server | `aiServer:update` |
| `attach_ai_server` | Attach a dedicated AI model server to a project for private loopback direct access | `aiServer:update` (`project:update`) |
| `detach_ai_server` | Detach a dedicated AI model server from a project | `aiServer:update` (`project:update`) |
| `list_ai_aliases` | List configured AI routing aliases and their ordered fallback target chains | `ai:read` |
| `get_ai_usage` | Show hourly AI gateway token, image, page and audio usage for the organisation | `ai:read` |
