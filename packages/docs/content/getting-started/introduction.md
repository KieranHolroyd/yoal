---
title: Introduction
description: What Yoal is, what you can run on it, how its pieces fit together, and what is stable today.
---

Yoal is a self-hosted deploy platform for one server and, optionally, a few more nodes. You
point it at a folder of files, a Workers-style function, a process or a container, and it puts the
result on your own domain with a preview URL for every deployment. You can promote a deployment to
production, or roll back to the previous one, in a single step. Yoal also runs the supporting
services an app needs: Postgres and other databases, S3-compatible object storage, message
brokers and email.

You drive Yoal from a dashboard, from the `yoal` command-line tool, from the REST API, or from an
AI agent over MCP. All of these call the same service layer, so each one can do exactly the same
things.

## Who it is for

Yoal is for a developer or a small team who wants their own cloud on a VPS, with no per-seat
pricing and no lock-in. There is no Kubernetes and no external database to run. The control plane
is Bun, the state is SQLite, and Caddy handles TLS. If the control plane goes down, sites that are
already deployed keep serving.

It is also built for agents. An assistant such as Claude Code can deploy a site, create a share link
that expires, or check a deployment's status, using a token that only has the permissions you
granted it.

## What you can run

| Kind | What it is | Typical use |
|---|---|---|
| Static sites | A folder of built files, served by Caddy | Documentation, landing pages, single-page apps |
| Functions | Workers-style functions, with routes, cron and queue triggers | APIs and background handlers without a server to manage |
| Process apps | A long-running process under a sandboxed systemd unit | A Node or Bun server-side-rendered app |
| Containers | A container image run under Podman | A service that needs its own runtime |
| Databases | Managed database containers with credentials, backups and a studio | Postgres for an app, plus MySQL, MariaDB, MongoDB, Redis, Valkey and ClickHouse |
| Object storage | S3-compatible buckets with scoped access keys | Uploads, assets and backups |
| Brokers | NATS with JetStream, with attachments that inject connection details | Queues and events between services |
| Email | Outbound sending from your own domain, with DKIM | Transactional mail from your apps |

Each kind is described in its own section of these docs. The
[concepts](/getting-started/concepts) page explains the shared vocabulary (projects, deployments,
releases, environments and placement) so you can read the rest without guessing what each term
means.

## Five surfaces, one service layer

Yoal has five ways in. They all go through the same code in the control plane, with the same
permission checks and the same audit log, so none of them can do something another cannot.

The diagram shows the five surfaces and the service layer they share. The CLI talks to the REST API,
so it reaches the service layer through the same route.

```mermaid
flowchart LR
  DB["Dashboard"] --> CORE["Service layer (packages/core)"]
  AS["Assistant"] --> CORE
  REST["REST API (/api/v1)"] --> CORE
  MCP["MCP server (/mcp)"] --> CORE
  CLI["yoal CLI"] --> REST
  CORE --> AU["RBAC checks and audit log"]
```

| Surface | Use it for |
|---|---|
| Dashboard | Browsing the fleet, projects, deployments, traffic, logs and the audit log, and making changes by hand |
| Assistant | An optional chat panel inside the dashboard. An owner turns it on in **System → Assistant** by pointing Yoal at an OpenAI-compatible model endpoint |
| REST API | Scripts and integrations, under `/api/v1` on the control plane. See [REST API](/clients/rest-api) |
| MCP server | AI agents, at `/mcp` on the control plane, with OAuth 2.1 sign-in and a consent screen. See [MCP](/clients/mcp) |
| `yoal` CLI | Deploys, status, rollbacks and logs from a terminal or CI. `yoal` is an alias. See [CLI](/clients/cli) |

A token has the permissions of its scopes and of your current role, whichever is smaller. If you
demote someone, every token they issued narrows straight away. Destructive actions, such as deleting
a project, need a human to confirm them.

## Finding your way around the dashboard

The sidebar is the dashboard's navigation. At the top are the organisation switcher, which shows
the organisation you are working in, and **Jump to…**. Below them the pages are grouped by what
they are for:

| Group | Pages |
|---|---|
| (no heading) | Home |
| **Pinned** | The sections and resources you pinned. Hidden until you pin something |
| **Apps** | Projects, Deployments (with the tab **Pipelines**), Functions, Scheduled jobs, Container images, Kubernetes |
| **Data & services** | Databases, Storage, Queues, Email, AI, App users |
| **Monitoring** | Logs, Errors, Alerts, Dashboards, and Activity with the tabs **Jobs**, **Runs** and **Audit log** |
| **System** | Servers, Updates, System settings |

**Settings** and **Docs** are fixed at the bottom of the sidebar, in every area. You see only the
pages your role and the install's features allow, so your sidebar may be shorter. Opening an area
such as a project, a database, Settings or System replaces the sidebar with that area's own
sections; the link at the top goes back.

### Settings and System

Configuration is split by what a change affects.

- **Settings** is about you and the organisation you are signed in to. Its groups are **You**
  (Profile & sign-in, Notifications, API keys, Connected apps), **Organisation** (General, People &
  access, Site access, Usage & limits), **Connections** (GitHub & Git, Registry logins) and **Data**
  (Backup locations, Logs, Clean-up).
- **System** is about this Yoal install, for the people who run it. It starts with **Overview**,
  then **Servers** (Servers, Updates, High availability, Kubernetes add-on), **Storage & backups**
  (Disks & shares, System backups, Retention & defaults), **Features** (Web address & HTTPS,
  Notification channels, Mail server, Image registry, Assistant, Charts & metrics), **People**
  (Organisations, System admins) and **Advanced** (Server networking, Environment, Usage reporting).
  Any page in the sidebar's **System** group opens it.

Pages about one subject share an entry and appear as tabs at the top. **People & access**, for
example, has the tabs **Members**, **Roles**, **Requests & reviews**, **Service accounts** and
**Single sign-on**.

A section is listed only if you may open it. Most System sections need a platform role, and some
are for the platform owner only. These docs name a section by its path, such as
**System → Updates** or **Settings → People & access**. The dashboard says **server** where
commands and the API say **node**; they are the same thing.

### Jump to and pinning

**Jump to…** searches every page, every Settings and System section, and your resources by name:
projects, functions, databases, storage instances and buckets, queues, Kubernetes clusters and
nodes. Open it from the top of the sidebar, or press **⌘K** on macOS and **Ctrl+K** elsewhere.
Before you type, it lists what you opened recently. A section's earlier name still finds it, so
`usage analytics` finds **Usage reporting**. Two tools keep the shortcut for themselves while you
are using them: in the Logs Explorer it opens saved queries, and in the database Studio it focuses
the tree filter. Use the **Jump to…** button there.

To keep a page one click away, pin it. Use the pin button on a section's row in the Settings or
System pane, or beside a resource's name at the top of its sidebar. Pinned pages appear in the
**Pinned** group under Overview. You can pin up to 12, and they are kept in the browser you pinned
them in. A pinned resource shows only in its own organisation; a pinned section shows in every
organisation where you may open it. Pages that are already in the sidebar, such as Servers and
Updates, have no pin button.

## How it fits together

A Yoal installation has one control plane and one or more nodes. The control plane holds the
desired state: which releases should exist, which routes Caddy should serve and which workloads
should run. Each node runs a small agent that pulls that state, makes the node match it, and reports
back with heartbeats. Caddy terminates TLS on the edge node, using a wildcard certificate.

The diagram shows how the pieces connect. Visitors reach Caddy on the edge node, which routes the
platform domain to the control plane and the content domain to your sites.

```mermaid
flowchart LR
  V["Visitors"] --> C["Caddy on the edge node (TLS, wildcard certificate)"]
  C -->|"control.example.com"| CP["Control plane (Bun): dashboard, REST API, MCP, sign-in"]
  C -->|"*.example.com, edge-placed"| E["Sites served with file_server"]
  C -->|"*.example.com, worker-placed"| W["Sites on a worker, reverse_proxy over WireGuard"]
  CP --> SQ["SQLite (state)"]
  CP --> CH["ClickHouse (telemetry, optional)"]
  CP --> R2["R2 or local disk (artifacts, backups)"]
  AG["Node agents, one per node"] -->|"long-poll desired state, heartbeats"| CP
  AG -->|"drive Caddy over its admin socket"| C
```

Yoal uses two domains. The **platform domain** (for example `control.example.com`) serves the
dashboard, the API, MCP and sign-in. The **content domain** (for example `example.com`) serves your
deployed sites. Keeping them on separate registrable domains means deployed code never shares
cookies with the dashboard. Yoal also supports running both on one domain, but then it shows a
warning and applies extra hardening. The [installation](/self-hosting/installation) page covers how
to set up both domains.

Build artifacts are stored in Cloudflare R2 or on local disk. Serving never depends on R2 being
reachable, because each node keeps the release it is running. ClickHouse is off by default. You
install it only if you want traffic, database and storage metrics and dashboards.

## What is stable and what is early

Yoal is newly open source and is in early development. Expect rough edges, and expect breaking
changes before 1.0. The table shows how far each area has got.

| Area | Status |
|---|---|
| Static sites: previews, promote, rollback, access modes, share links | The most mature part. The v1 static platform is feature-complete apart from a few release items |
| Accounts, organisations, roles, API keys and two-factor sign-in | Built and in use |
| Functions, databases, object storage and brokers | Built, but still being verified end to end on Linux nodes |
| Email | Outbound sending is built. Inbound routing is not available yet |
| Process apps and containers | Preview. Built and tested, but not yet verified across every setup |
| Git builds, custom domains and named environments | Preview. The backend is in place. Installer and release wiring are still in progress |

> [!NOTE]
> Not available yet: inbound email routing and automatic failover between nodes. Multi-node
> clustering is planned, but a single control plane with one or more nodes is what runs today.

## Where to next

- [Quickstart](/getting-started/quickstart): deploy your first site.
- [Concepts](/getting-started/concepts): the terms used across the dashboard, CLI and API.
- [Static sites](/deploying/static-sites): deploy a folder, then promote or roll back.
- [Functions](/compute/functions): deploy a Workers-style function.
- [Databases](/data/databases): create a database and attach it to a project.
- [CLI](/clients/cli): every `yoal` command and how to use it in CI.
- [MCP](/clients/mcp): connect an AI agent to your Yoal server.
- [Installation](/self-hosting/installation): install Yoal on a Debian or Ubuntu server.
