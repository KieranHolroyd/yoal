---
title: Quickstart
description: From a fresh Debian or Ubuntu server to a live site: install Yoal, create the owner account, deploy with the yoal CLI, then roll back.
---

This page takes you from an empty server to a deployed site, with a rollback you have tried. It covers one VPS, one domain and the `yoal` CLI. Each step is short and links to the page that covers it in full. If you want the background first, read [Concepts](/getting-started/concepts).

> [!TIP]
> No domain yet, or planning several machines? [Choose your setup](/getting-started/choose-your-setup) compares a server with a domain, a server reached by its IP address and the Terraform modules, with the installer flags for each.

## 1. Check the prerequisites

You need:

- A **Debian or Ubuntu** server on **x86_64** (amd64) that you can reach as root or with `sudo`. Yoal ships x86_64 builds only, so the installer refuses an arm64 server.
- A **domain** you control, with DNS you can edit. Point an `A` record for the dashboard (for example `control.example.com`) and one for the sites domain (for example `sites.example.com`, which serves sites on its subdomains) at the server's IP address. The installer checks these records and, when run interactively, lets you re-check while they propagate.
You do not need to install anything else. The installer installs Caddy, which serves the dashboard and your sites, and Podman, which runs managed databases. If you already manage them yourself, pass `--skip-deps` in step 2. You do not need Node, Docker or a database on the server either: Yoal brings its own Bun runtime.

> [!NOTE]
> You can also install without a domain. Leave the domain options blank and the dashboard is served on the server's IP address over plain HTTP. Passkeys then need HTTPS, so you will sign in with a password and an authenticator app. See [Installation](/self-hosting/installation) for the trade-offs.

## 2. Run the installer

To check the server before you install, add `--check`. It verifies the operating system, architecture, root access, systemd, disk, memory, ports 80 and 443, and GitHub access, and changes nothing:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- --check
```

The bootstrap script installs Bun and the Yoal source, then runs the installer. It asks you a few questions when run from a terminal. To see the plan without changing anything, add `--dry-run`:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- --dry-run
```

When the plan looks right, run it for real with your domains:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- \
  --platform-host control.example.com \
  --content-domain sites.example.com \
  --acme-email you@example.com \
  --admin-email you@example.com
```

`--acme-email` turns on HTTPS. `--admin-email` pre-fills the owner's email in the setup wizard. The installer builds the release, starts the services, checks that the platform answers, and then prints a one-time setup link. Leave the terminal open until it prints that link.

To see every option, run the installer with `--help`. The full list, host layout and upgrade steps are on the [installation](/self-hosting/installation) page.

## 3. Create the owner account

Open the setup link the installer printed. It has the form `https://control.example.com/setup?token=…`. The wizard only runs while no account exists. Once the owner is created, the link sends you to sign-in instead.

If the link is lost, read the token on the server and open `https://control.example.com/setup?token=<token>`:

```sh
sudo cat /etc/yoal/setup-token
```

If that file is missing, the control plane keeps its token in `/var/lib/yoal/data/setup-token` instead. As a last resort, find the link in the control plane's logs:

```sh
journalctl -u yoal-control-plane | grep setup
```

The wizard runs through these steps:

1. **Check.** It shows what this install looks like: HTTPS, passkey support in your browser, email, storage and nodes.
2. **Account.** Enter your name, email, an organisation name and a password of at least 12 characters.
3. **Secure.** Owners must have a second factor. Add a **passkey**, or set up an **authenticator app** if passkeys are not available. The app setup gives you backup codes, so keep them somewhere safe.

After this you are signed in as the owner of the organisation. The rules for second factors, and how to sign in again later, are on [Sign-in and 2FA](/accounts/sign-in-and-2fa).

## 4. Install the CLI and sign in

The `yoal` CLI deploys sites from your terminal. It needs Node.js 20 or later, or Bun.

```sh
npm install -g @yoal/cli
```

Sign in to your platform. This opens your browser so you can approve the CLI:

```sh
yoal login --url https://control.example.com
```

If you are on a machine without a browser, add `--no-browser` to print the approval URL instead. The CLI saves a new API key to `~/.config/yoal/config.json` with mode `0600`. `yoal logout` removes the key and keeps the URL.

The binary is also installed as `yoal`, so either name works. See the [CLI reference](/clients/cli) for every command.

## 5. Deploy a folder

Build your site so it lives in a folder, for example `dist/`. Then deploy the folder:

```sh
yoal deploy ./dist --project my-site
```

The CLI zips the folder, uploads it and promotes it to production. The project is created if it does not exist, and the project name comes from `--project`, or from the folder name if you leave it out. The output lists the project, the deployment ID, and a **Preview** and a **Production** URL.

New projects are public in production, and their previews need a Yoal sign-in. Change that from the dashboard, or see [Access and sharing](/deploying/access-and-sharing). For more on folders, single-page apps and redirects, see [Static sites](/deploying/static-sites).

Check the site with:

```sh
yoal status my-site
yoal open my-site
```

## 6. Promote a deployment and roll back

Each deploy is a new deployment. To try a change without touching production, deploy it as a preview:

```sh
yoal deploy ./dist --project my-site --no-promote
```

Open the preview URL, then list the deployments to find the new ID:

```sh
yoal deployments my-site
```

The production deployment is marked with `*`. Promote the one you tested:

```sh
yoal promote my-site <deploymentId>
```

If something is wrong after a promote, move production back one deployment:

```sh
yoal rollback my-site
```

Promote and rollback only move the production pointer, so both finish almost at once. The commands are covered in the [CLI reference](/clients/cli), and the wider release model is in [Domains and environments](/deploying/domains-and-environments).

## 7. Deploy something other than a static site

The repository's examples deploy one app each, with the commands to run. The [examples index](https://github.com/KieranHolroyd/yoal/tree/main/examples) lists them all:

| Example | What it shows |
|---|---|
| [`vite-static`](https://github.com/KieranHolroyd/yoal/tree/main/examples/vite-static) | A Vite single-page app built to `dist/` and deployed as a static site |
| [`nextjs-standalone`](https://github.com/KieranHolroyd/yoal/tree/main/examples/nextjs-standalone) | A Next.js app built with `output: "standalone"` and run as a Node.js process app that scales to zero |
| [`go-binary`](https://github.com/KieranHolroyd/yoal/tree/main/examples/go-binary) | A Go web server, cross-compiled for linux/amd64 and run as a process app |
| [`node-http`](https://github.com/KieranHolroyd/yoal/tree/main/examples/node-http) | A dependency-free Node.js server as a process app |
| [`python-function`](https://github.com/KieranHolroyd/yoal/tree/main/examples/python-function) | A Python Workers-style function |

Process apps and containers are covered in [Apps and containers](/compute/apps-and-containers), and functions in [Functions](/compute/functions).

## 8. Optional: connect an AI agent

Yoal has an MCP server, so an AI agent can deploy and inspect sites with the same permissions you have. In Claude Code, add it like this:

```sh
claude mcp add --transport http yoal https://control.example.com/mcp
```

For Claude, ChatGPT, VS Code and others, see [Connect an AI](/clients/connect-an-ai). The client finds the sign-in server itself. You then approve it on a consent screen, and choose which permissions it gets. Destructive actions ask you to confirm. The tool list and the rules for tokens are on [MCP](/clients/mcp).
