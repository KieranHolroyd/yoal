---
title: Installation
description: Install Yoal on one Debian or Ubuntu server, plan the DNS and Cloudflare token it needs, and see what the installer changes.
---

This page covers installing Yoal on a single Linux server. If you are still deciding between a server with a domain, a server reached by its IP address and the Terraform modules, start with [choose your setup](/getting-started/choose-your-setup). This page covers the requirements, the DNS records and Cloudflare token needed for HTTPS, every installer flag, what the installer does and where it puts things, and how to re-run or remove it. When the installer finishes, you create the owner account in the setup wizard, then continue with [configuration](/self-hosting/configuration).

## Requirements

### Server

- **Operating system:** Debian or Ubuntu, with systemd and `apt-get`. The installer checks the distribution but not the version; the documented releases are Debian 13 and Ubuntu 24.04 or later. Other distributions stop at preflight unless you set `YOAL_FORCE_OS=1` to bypass the check.
- **Architecture:** x86_64 (amd64) only. Releases are built for linux/amd64, so the bootstrap refuses an arm64 host before it downloads anything.
- **Access:** root, or `sudo`.
- **Ports:** 80 and 443 must be free. Caddy serves all web traffic on them.
- **Disk:** at least 2 GB free on `/`. The installer checks this and refuses to continue below it.
- **CPU and memory:** the installer does not check either. The size Yoal is designed around is a 2 vCPU, 4 GB RAM, 40 GB disk VPS, which runs the platform and several small apps. The control plane is capped at 1 GB of memory, so leave headroom for your apps. Optional ClickHouse needs a further 300 to 800 MB of RAM and about 750 MB of disk.

### Installed for you

The installer adds these packages unless you pass `--skip-deps`:

- **Caddy**, from the official Caddy apt repository, plus the `caddy-dns/cloudflare` module that wildcard HTTPS needs. If the module is added, the Caddy package is held so `apt upgrade` keeps the custom build. If the module download fails, the install continues over HTTP, and HTTPS needs the module later.
- **Podman** (agent installs only): `podman`, `uidmap`, `passt`, `netavark` and `aardvark-dns`. Podman runs managed databases and object storage. If it is missing, the installer warns and those services cannot start.
- **Storage tools** (agent installs only): `fio`, `nfs-common` and `cifs-utils`. `fio` measures disk speed when you benchmark a [disk](/self-hosting/nodes-and-fleet#disks), and the other two mount NFS and SMB network shares. If one cannot be installed, the installer warns and continues.

Nodes installed before the storage tools were added get them on their next update. When a node starts a new version and finds one missing, it installs it once in the background. To manage these packages yourself, set `YOAL_HELPER_STORAGE_TOOLS=0` in `/etc/yoal/helper.env`.

With `--skip-deps`, Caddy must already be on the `PATH`, or preflight fails. The node also never installs the storage tools by itself.

### Network access

The installer needs outbound HTTPS to:

- `github.com`, for the Yoal source archive and the Bun release.
- `registry.npmjs.org`, for the pinned workerd runtime that runs functions.
- `dl.cloudsmith.io`, for the Caddy apt repository.
- `caddyserver.com`, for the Caddy build that includes the Cloudflare DNS module.
- Your apt mirror.
- `1.1.1.1` and `1.0.0.1` on port 53, for the server's own DNS. Without it, pass `--keep-dns`, or let the installer notice and keep the old resolver.

### Optional components

- **ClickHouse** stores traffic and dashboard telemetry. It is off by default. See `--clickhouse` below.
- **Cloudflare R2** (`--object-store r2`) stores release artifacts in R2 and, with Litestream, backs up the SQLite database there. The installer does not install the Litestream binary. Until you install it, the database is not backed up. See [platform backups](/self-hosting/platform-backups).
- **SMTP** sends magic links and invitations. Without it, magic links are written to the control-plane log.
- **GitHub OAuth app** adds GitHub sign-in.

## Plan your DNS

Domains are optional, but they give you real URLs and HTTPS. There are two names:

- The **platform domain** serves the dashboard, REST API and MCP endpoint, for example `control.example.com`.
- The **content domain** serves deployed sites at `<name>.<content domain>`, for example `my-site.example.com`.

Create A records (AAAA also works) pointing at the server's public IPv4 address for the platform domain, the content domain's apex and a wildcard for the content domain:

| Name | Type | Value |
|---|---|---|
| `control.example.com` | A | this server's IPv4 |
| `example.com` | A | this server's IPv4 |
| `*.example.com` | A | this server's IPv4 |

The installer resolves all three names through public resolvers before it installs anything. A name that resolves to a different address is a warning, not an error, so records behind a proxy such as Cloudflare's still pass.

### Two domains

Use two separate domains where you can, so the dashboard and sites never share a zone. For example, `control.example.net` for the dashboard and `example.com` for sites.

### One shared domain

You can put the dashboard under the content domain, for example `control.example.com` for the dashboard and `example.com` for sites. The installer accepts this and warns that both names share a registrable domain. One wildcard record covers the sites, and the dashboard keeps its own record. A site with the same name as the dashboard would share its hostname.

### No domains

Leave both domain settings blank. The dashboard is served at `http://<server-ip>` and sites at `*.<server-ip with dashes>.sslip.io`, over plain HTTP. The public `sslip.io` DNS service resolves those names to your server, so you create no records. Add domains and HTTPS later in **System → Web address & HTTPS**. Use `--public-address` if the detected address is wrong, for example behind NAT.

### HTTPS and the Cloudflare token

HTTPS needs two things:

1. **Real domains** for both the dashboard and sites. IP addresses and `sslip.io` names cannot get certificates.
2. **An ACME email** (`--acme-email`), the account email for Let's Encrypt.

Without both, the installer serves plain HTTP and says so.

Sites use a wildcard certificate for `*.<content domain>`. Let's Encrypt issues wildcards only through the DNS-01 challenge, so the content domain's DNS must be hosted on Cloudflare. Create an API token with these permissions, limited to the zone of your content domain:

- **Zone → Zone → Read**, so Yoal can look the zone up by name.
- **Zone → DNS → Edit**, for the DNS-01 challenge and the records Yoal creates.

[This link](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%5D&accountId=*&zoneId=all&name=Yoal+DNS) opens Cloudflare's token form with both permissions filled in. Set **Zone Resources** to your content domain's zone before you create the token. **System → Web address & HTTPS** shows the same link next to the token field.

Give the token to Yoal in one of two ways:

- **Before installing:** save it to a file, by default `/etc/caddy/cloudflare.token`, or set another path with `--cloudflare-token-file`. The installer never prompts for the token. It uses the file only when HTTPS is on. Keep the file private, for example mode `0640`.
- **After installing:** paste it into **System → Web address & HTTPS**, where you can also switch HTTPS on.

Without a token, the wildcard certificate for sites cannot be issued.

### Uploads over 100 MB behind Cloudflare

Cloudflare's proxy refuses uploads over 100 MB on its Free and Pro plans. If your records are proxied, large image pushes, S3 uploads and deploys fail with a `413` error. Open **System → Web address & HTTPS** and turn on **Direct uploads** for the services that need it:

- **Container registry**: image layers pushed with Docker or Podman.
- **Public object storage**: every public S3 endpoint.
- **Deploys, builds and backups**: archives sent to the server's own storage, through `uploads.<content domain>`.

Yoal creates a DNS-only record for each address and keeps it up to date. Sites and the dashboard stay behind Cloudflare. Without a Cloudflare token, the page shows which records to add yourself.

> [!WARNING]
> A DNS-only record publishes your server's IP address, and those addresses do not get Cloudflare's DDoS protection. If your firewall only admits Cloudflare, open port 443 to your clients first.

## Check the server first

`--check` verifies the prerequisites and changes nothing. It downloads nothing, installs no packages and writes no files:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- --check
```

It runs every check, even after one fails, and prints one line for each:

| Check | Fails when |
|---|---|
| `os` | The host is not Linux. |
| `arch` | The CPU is not x86_64. |
| `root` | It is not running as root. |
| `distro` | The distribution is not Debian or Ubuntu, unless `YOAL_FORCE_OS=1`. Debian before 13 and Ubuntu before 24.04 are a warning. |
| `systemd` | systemd is not running. |
| `apt` | There is no `apt-get`, unless you pass `--skip-deps`. |
| `tools` | `curl`, `tar` or an unzip tool is missing and there is no `apt-get` to install it. With `apt-get`, it is a warning. |
| `disk` | Less than 2 GB is free on `/`. |
| `memory` | Never. Less than about 2 GB of RAM is a warning. |
| `ports` | Something other than Caddy listens on port 80 or 443. Without `ss`, it is a warning. |
| `network` | `api.github.com` cannot be reached, or, on the stable channel, no stable release exists. |

The command exits with `0` when nothing failed, and warnings are allowed. It exits with `1` when any check failed. To skip checks, list them in `YOAL_CHECK_SKIP`, for example `YOAL_CHECK_SKIP=network,ports`.

Domains, DNS records and the Cloudflare token are checked by the installer's own preflight, after Bun and the source are downloaded. If you already have both, set `YOAL_SOURCE_DIR` to the source checkout and `--check` runs those checks as well, still without changing anything. Otherwise, `--dry-run` shows the full plan.

## Run the installer

The bootstrap first checks the operating system, the architecture and that it runs as root. Only then does it install any missing `curl`, `tar` or `unzip` and download Bun and the Yoal source. Then it runs the installer:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh
```

Run it on the server itself, with a terminal attached. It asks for the dashboard domain, the content domain, the ACME email (only when both domains are real), an owner email (optional) and whether to install ClickHouse, which defaults to no. Its DNS check offers **re-check**, **continue anyway** or **quit**, so you can wait for records to propagate without restarting. When it finishes, it offers to export a recovery kit (see [the host layout](#host-layout)).

To run without prompts, pass the values as flags. Flags go after `sh -s --`:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo env YOAL_YES=1 sh -s -- \
  --platform-host control.example.com \
  --content-domain example.com \
  --acme-email ops@example.com \
  --admin-email owner@example.com
```

Without domains:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo env YOAL_YES=1 sh
```

With `--yes`, ClickHouse is not installed, and a missing DNS record produces a warning and the install continues. HTTPS will not issue certificates until the names resolve.

The bootstrap installs the newest stable release, and the host then updates only to promoted stable releases. To run the latest build instead, pass `--canary`. It installs the head of `main`, and the host follows the canary channel, which gets every release:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- --canary
```

Switch channels later with `sudo yoal-update-self channel stable` or `canary`. See [upgrades](/self-hosting/upgrades).

To install a specific release, set `YOAL_REF`.

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo env YOAL_REF=v1.2.3 YOAL_YES=1 sh -s -- --platform-host control.example.com --content-domain example.com --acme-email ops@example.com
```

### Installer flags

These flags are passed to the installer. Each one is also available as an environment variable in the last column where one exists. A flag wins over its environment variable. Re-running the installer keeps existing values from `/etc/yoal/yoal.env` unless you pass a new one.

| Flag | What it does | Environment |
|---|---|---|
| `--yes` | Non-interactive. Required values must come from flags or the environment. | `YOAL_YES=1` |
| `--dry-run` | Print the plan and change nothing on the host. The bootstrap still downloads Bun and the source first. | none |
| `--check` | Verify the prerequisites and change nothing, then exit. See [check the server first](#check-the-server-first). | none |
| `--upgrade` | Reuse `/etc/yoal` and data, build a new release and activate it. Skips the prompts and the DNS check. | none |
| `--uninstall` | Stop and remove the Yoal units and commands. Keeps data and configuration. | none |
| `--purge` | With `--uninstall`, also delete `/opt/yoal`, `/var/lib/yoal` and `/etc/yoal`. | none |
| `--platform-host <host>` | Domain or IPv4 address for the dashboard, API and MCP. Blank serves `http://<server-ip>`. | `YOAL_PLATFORM_HOST` |
| `--content-domain <domain>` | Domain that sites are served under. Blank uses `<ip>.sslip.io`. | `YOAL_CONTENT_DOMAIN` |
| `--acme-email <email>` | Let's Encrypt account email. Turns on HTTPS when both domains are real. | `YOAL_ACME_EMAIL` |
| `--public-address <ipv4>` | This server's IPv4 address for installs without a dashboard domain. Default: detected. | `YOAL_PUBLIC_HOST` |
| `--skip-deps` | Don't install Caddy, Podman or the storage tools. Caddy must already be installed. | `YOAL_SKIP_DEPS=1` |
| `--replace-caddyfile` | On an existing install, back up `/etc/caddy/Caddyfile` and replace it with the bootstrap file even if it isn't the package's own. | |
| `--admin-email <email>` | Pre-fills the owner's email in the setup wizard. It does not create an account. | `YOAL_ADMIN_EMAIL` |
| `--cloudflare-token-file <path>` | Cloudflare token file for DNS-01, used only if the file exists and HTTPS is on. Default `/etc/caddy/cloudflare.token`. | `YOAL_CLOUDFLARE_TOKEN_FILE` |
| `--skip-dns-check` | Don't check that the domains resolve before installing. | none |
| `--keep-dns` | Leave the server's own DNS resolver alone. By default a fresh install or join points it at Cloudflare (`1.1.1.1`). | `YOAL_KEEP_DNS=1` |
| `--github-client-id <id>` | GitHub OAuth app client ID. Needs `--github-client-secret` too. | `GITHUB_CLIENT_ID` |
| `--github-client-secret <secret>` | GitHub OAuth app client secret. | `GITHUB_CLIENT_SECRET` |
| `--smtp-host <host>` | SMTP server for outgoing mail. Setting it turns on SMTP. | `YOAL_SMTP_HOST` |
| `--smtp-port <port>` | SMTP port. Default `587`. | `YOAL_SMTP_PORT` |
| `--smtp-user <user>` | SMTP username. | `YOAL_SMTP_USER` |
| `--smtp-password <password>` | SMTP password. | `YOAL_SMTP_PASSWORD` |
| `--smtp-from <address>` | From address. Default `Yoal <noreply@content domain>`. | `YOAL_SMTP_FROM` |
| `--object-store local\|r2` | Where release artifacts are stored. Default `local`. | `YOAL_OBJECT_STORE` |
| `--object-store azure://<container>` | An Azure Blob Storage container. Also writes `YOAL_FEATURE_OBJECT_STORE_AZURE=1`. Needs `YOAL_AZURE_ACCOUNT` and `YOAL_AZURE_ACCOUNT_KEY` or `YOAL_AZURE_SAS_TOKEN`. | `YOAL_AZURE_*` |
| `--object-store gcs://<bucket>` | A Google Cloud Storage bucket. Also writes `YOAL_FEATURE_OBJECT_STORE_GCS=1`. Needs a service-account key (an absolute path in `YOAL_GCS_CREDENTIALS_FILE`, or the key itself as the credentials file); the installer copies it to `/etc/yoal/gcs-credentials.json`, readable by Yoal only. | `YOAL_GCS_*` |
| `--object-store s3://<bucket>` | A bucket on any S3 endpoint, through the platform's S3 store (`YOAL_OBJECT_STORE=r2`). Needs an `https://` endpoint, a region, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. No R2 account ID. | `R2_*` |
| `--object-store-endpoint <url>` | The S3 endpoint for `s3://`. | `R2_ENDPOINT` |
| `--object-store-region <region>` | The S3 region for `s3://`. Required for `s3://`. | `R2_REGION` |
| `--object-store-credentials-file <path>` | The store's keys, one `KEY=value` per line. For `gcs://` it can be the service-account key itself. The installer never takes these keys on the command line. | `YOAL_OBJECT_STORE_CREDENTIALS_FILE` |
| `--profile single\|ha\|ha-dr` | Write the profile's `YOAL_FEATURE_*` lines into `/etc/yoal/yoal.env`: the same lines `yoal ha init --profile` prints. Run that command once the other nodes have joined. `--profile single` removes the lines an earlier `--profile` added (a line you set yourself first stays). Without the flag no flag line changes. | none |
| `--zone <zone>` | This machine's zone, set when it enrols: lowercase letters, digits and single hyphens. Change it later under **Nodes → Edit node**. | none |
| `--r2-account-id <id>` | R2 account ID. Required with `--object-store r2`. | `R2_ACCOUNT_ID` |
| `--r2-bucket <bucket>` | R2 bucket. Required with `--object-store r2`. | `R2_BUCKET` |
| `--r2-access-key-id <id>` | R2 access key ID. Required with `--object-store r2`. | `R2_ACCESS_KEY_ID` |
| `--r2-secret-access-key <secret>` | R2 secret access key. Required with `--object-store r2`. | `R2_SECRET_ACCESS_KEY` |
| `--no-agent` | Install the control plane only. No edge agent, Podman, workerd or node enrolment, so this host does not route sites. | none |
| `--clickhouse` | Install the optional ClickHouse telemetry store. About 240 MB to download and 300 to 800 MB of RAM. | `YOAL_INSTALL_CLICKHOUSE=1` |
| `--no-clickhouse` | Skip ClickHouse without asking. An installed copy is left in place. | none |
| `--no-node` | Skip the pinned Node.js LTS that Node.js process apps run on. About 190 MB on disk. | `YOAL_NO_NODE=1` |
| `--with-php` | Install the pinned FrankenPHP runtime for PHP apps. About 175 MB. | `YOAL_INSTALL_PHP=1` |
| `--no-python` | Don't warm the Pyodide cache used by Python functions. About 36 MB. | `YOAL_NO_PYTHON=1` |
| `--version <label>` | Release label. Default: the `VERSION` file in the source. | `YOAL_VERSION` |
| `--canary` | Install the head of `main` and follow the canary channel. Default: the newest stable release on the stable channel. | `YOAL_CHANNEL=canary` |
| `--help`, `-h` | Print the usage text and exit. | none |

The bootstrap script (`install.sh`) reads these environment variables itself:

| Variable | Default | Purpose |
|---|---|---|
| `YOAL_CHANNEL` | the host's current channel, else `stable` | `stable` or `canary`. Picks what is downloaded and the channel the updater follows. |
| `YOAL_REF` | newest stable tag, or `main` on canary | Git ref, tag or branch to install. |
| `YOAL_REPO` | `KieranHolroyd/yoal` | GitHub repository to download. |
| `YOAL_GITHUB_TOKEN` | none | Token for a private repository. |
| `YOAL_BUN_VERSION` | `1.4.4` | Bun version the installer uses. |
| `YOAL_SOURCE_DIR` | none | Use an existing checkout instead of downloading. It must contain `scripts/install/main.ts`. |
| `YOAL_CHECK_SKIP` | none | With `--check`, a comma-separated list of checks to skip, such as `systemd,network`. |

## What the installer does

The installer is safe to re-run. It builds a new release in a separate directory and switches to it only when it is ready. The steps run in this order:

1. **Configuration.** Interactive runs ask for the domains, the ACME email, the owner email and ClickHouse. Blank domains are filled in from the server's address.
2. **Preflight.** It checks the OS, architecture, systemd and root access. It installs Caddy and Podman, then installs the optional runtimes (workerd and the Python cache, and FrankenPHP with `--with-php`). It checks that `systemctl`, `journalctl` and `caddy` exist, that Caddy has the Cloudflare module when HTTPS is on, that R2 settings are complete, that the domains are valid and different, and that at least 2 GB is free.
3. **DNS check.** On a fresh install only, it checks the platform name, the content apex and a random name under the wildcard.
4. **Host DNS.** On a fresh install or join, it points the server's own resolver at Cloudflare (`1.1.1.1`, `1.0.0.1` and `2606:4700:4700::1111`). With systemd-resolved it writes `/etc/systemd/resolved.conf.d/yoal-dns.conf`. With a plain `/etc/resolv.conf` it replaces the `nameserver` lines, keeps the original as `/etc/resolv.conf.yoal-backup`, and adds a dhclient hook so a DHCP renewal does not undo it. A resolv.conf owned by another manager, such as resolvconf or NetworkManager, is left alone. If a lookup fails afterwards, the old resolver is put back and the install carries on. `--keep-dns` skips this step, and `yoal-uninstall` reverses it.
5. **Users and directories.** It creates the `yoal` system user, which is also in the `caddy` group, and the directories listed under [host layout](#host-layout).
6. **Secrets.** It creates the master key and the session, cookie and object-store secrets. Existing values are kept on re-runs. The master key is sealed with `systemd-creds`, bound to the server's TPM2 chip and host key, or to the host key alone when there is no TPM2. On a server that already has a plain `master.key`, it seals that same key and deletes the plain file once the control plane has started with the sealed one. If the install fails, the plain file is put back.
7. **Snapshot.** If a database already exists, it writes a pre-upgrade snapshot to `/var/lib/yoal/backups`. The three most recent are kept.
8. **Build.** It copies the source into a new release directory, runs `bun install --frozen-lockfile`, and builds the control plane, agent, helper and CLI.
9. **Activate.** It points `/opt/yoal/current` at the new release with an atomic symlink swap. The previous release is kept as `/opt/yoal/previous`.
10. **Commands and units.** It installs `yoal` and the operator commands, then writes the systemd units.
11. **ClickHouse.** If you chose it, the store starts before the control plane. A failure is a warning.
12. **Services.** It starts the privileged helper and the control plane, and waits for the control plane's socket and readiness check. It then points Caddy's bootstrap config at the control plane and starts the agent, which takes over Caddy's configuration through the admin API.
13. **Backups.** With `--object-store r2`, it installs the Litestream config, restore drill and alert units.
14. **Enrolment.** It creates the edge node, writes `/etc/yoal/agent.env` and restarts the agent.
15. **Health check.** It waits up to two minutes for `/api/setup/status` on the platform origin.
16. **Setup link.** While no owner exists, it prints the one-time setup link.

If a step fails, the installer stops the agent and control plane, restores the pre-upgrade database snapshot and points `current` back at the previous release, when there was one. A first install has no previous release, so fix the reported error and run the installer again.

The diagram shows the main steps in order and where the rollback branch starts. It leaves out the optional ClickHouse, backup and setup-link steps.

```mermaid
flowchart TD
  A[Configuration] --> B[Preflight and packages]
  B --> C[DNS check]
  C --> C2["Host DNS (1.1.1.1)"]
  C2 --> D[Users and directories]
  D --> E[Secrets]
  E --> F[Snapshot database if one exists]
  F --> G[Build release]
  G --> H["Activate release (symlink swap)"]
  H --> I[systemd units]
  I --> J[Start control plane]
  J --> K["Caddy hand-off and agent start"]
  K --> L[Enrol edge node]
  L --> M[Health check]
  F -.->|"any error up to the health check"| R["Rollback: stop services, restore snapshot and previous release"]
```

## Host layout

| Path | Contents |
|---|---|
| `/opt/yoal/releases/<version>-<timestamp>/` | One directory per build: `repo/` (source), `runtime/` (Bun links), `agent/yoal-agent`, `helper/yoal-helper`, `cli/yoal.js`, and `meta.json`. |
| `/opt/yoal/current`, `/opt/yoal/previous` | Symlinks to the active and last-known-good releases. |
| `/opt/yoal/runtime` | The Bun binary the installer uses. |
| `/etc/yoal/yoal.env` | Settings and secrets read by the services. `root:yoal`, mode `0640`. |
| `/etc/yoal/master.key.cred` | Encryption key for stored secrets, sealed with `systemd-creds`. Readable by root only, and it only opens on this server, so a copy of the file is not a backup. The [recovery kit](/self-hosting/platform-backups#recovery-kit) is. |
| `/etc/yoal/master.key` | The same key as a plain file, readable by root only. Used only when systemd is older than 250 and `systemd-creds` is missing. |
| `/etc/yoal/setup-token` | Token for the setup link. It stops working once an owner exists. |
| `/etc/yoal/agent.env` | Edge node settings, written during enrolment. |
| `/etc/yoal/litestream.yml` | Backup configuration, with R2 only. |
| `/var/lib/yoal/data/yoal.db` | The SQLite database. Local objects are in `data/objects`. |
| `/var/lib/yoal/backups` | Pre-upgrade snapshots. |
| `/var/lib/yoal/clickhouse` | Telemetry data, with ClickHouse only. Not backed up. |
| `/etc/caddy/Caddyfile` | Caddy configuration. The installer writes a bootstrap version and the agent replaces it. On a first install this happens even when Caddy was already installed, so its admin API is never on TCP. On an existing install it replaces only the package's own Caddyfile, unless you pass `--replace-caddyfile`. Your original is kept as `Caddyfile.dist`, with its permissions, and the installer prints the backup's path. |
| `/var/lib/caddy` | Caddy's data, certificates and admin socket. |
| `/var/log/caddy/yoal-access.log` | Caddy's JSON access log, read by the agent. |
| `/run/yoal` | Runtime sockets, including `control.sock`. Recreated at boot. |
| `/usr/lib/yoal/workerd/<version>` | The workerd binary and the Pyodide cache. |
| `/usr/local/bin/yoal`, `/usr/local/bin/yoal` | The CLI, which runs the copy bundled with the active release. |
| `/usr/local/sbin/yoal-*` | Operator commands, including `yoal-update-self`, `yoal-restore`, `yoal-alert`, `yoal-recovery-kit`, `yoal-rotate-master-key` and `yoal-uninstall`. |
| `/etc/systemd/system/yoal-*.service` | The Yoal units. |

Keep an offline copy of the recovery kit. Export one at any time with:

```sh
sudo yoal-recovery-kit export --include-env
```

## Create the owner account

A fresh install has no users. The setup wizard is the only way to create the first owner, and it runs once.

1. Open the setup link the installer printed, `https://<platform domain>/setup?token=…`. If you lost it, run `sudo cat /etc/yoal/setup-token` and open `/setup?token=<token>` on the platform domain. If that file is missing or unreadable, the control plane keeps its own token in `/var/lib/yoal/data/setup-token`. The installer prints whichever file holds the token. As a last resort, the control plane logs the full link on every start until an owner exists: `journalctl -u yoal-control-plane | grep setup`.
2. **Check** lists the install's state: HTTPS, passkey support, email, storage and enrolled nodes. Warnings don't block setup.
3. **Account** takes your name, email, a password of at least 12 characters and the organisation name. It creates the owner and signs you in.
4. **Secure** adds a second factor. Owners need a passkey or an authenticator app. An authenticator is used when passkeys won't work, for example on plain HTTP or an IP address.
5. **Finish** lets you add a backup factor, then links to email, backups, members and API keys.

Open the wizard on the platform domain. Sign-in cookies and passkeys are bound to that origin, so `/setup` opened on the server's IP shows a link to the right address. Once an owner exists, `/setup` redirects to sign-in. See [sign-in and two-factor authentication](/accounts/sign-in-and-2fa).

Then sign the `yoal` CLI in from your own machine. It opens the browser so you can approve it:

```sh
npm install -g @yoal/cli
yoal login --url https://control.example.com
```

The [quickstart](/getting-started/quickstart#5-deploy-a-folder) continues from here with a first deploy.

## Optional runtimes

Some features need extra runtimes. The installer adds them when you ask, and you can re-run it later.

### Functions

On a host with the edge agent (the default), the installer downloads the pinned workerd binary from npm into `/usr/lib/yoal/workerd/<version>`. If the download fails, the installer warns and functions stay unavailable on this node. Re-running the installer retries it.

### Python functions

After workerd is installed, the installer warms a Pyodide cache beside it, which adds about 36 MB. Pass `--no-python` to skip it. If warming fails, Python functions stay unavailable on the node until you warm the cache. To do that on its own, run this from the release's source copy:

```sh
sudo /opt/yoal/runtime/bin/bun /opt/yoal/current/repo/scripts/install/pyodide.ts
```

### PHP apps

PHP apps run on a pinned FrankenPHP binary, which is large, so it is opt-in. Pass `--with-php` (or set `YOAL_INSTALL_PHP=1`) to install it to `/usr/lib/yoal/frankenphp` with a link at `/usr/local/bin/frankenphp`. Without it, PHP apps cannot start on this node.

## Re-run and upgrade

Running the installer again on an existing host is safe. It keeps your settings and secrets, takes a snapshot of the database, builds a new release and switches to it.

`--upgrade` does the same without prompts or the DNS check. It also keeps an installed ClickHouse current, and adds one only if you pass `--clickhouse`. The bootstrap downloads the newest release on the host's channel: the latest stable tag, or `main` on canary. Pin a release with `YOAL_REF`:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo env YOAL_REF=v1.2.3 YOAL_YES=1 sh -s -- --upgrade
```

For routine updates, see [upgrades](/self-hosting/upgrades).

## Uninstall

`yoal-uninstall` removes Yoal from the host. Run it as root:

```sh
sudo yoal-uninstall
```

By default it stops and removes every Yoal service and unit, including the helper, mail, ClickHouse, standby and update units, then removes `/opt/yoal` and the Yoal commands. It keeps `/var/lib/yoal`, `/srv/yoal`, `/etc/yoal` (with the master key) and `/etc/caddy/yoal.Caddyfile`, so a reinstall can reuse the database and master key. The ClickHouse binary in `/opt/yoal/clickhouse` also stays, next to its data.

To delete everything on the host:

```sh
sudo yoal-uninstall --purge --yes
```

> [!WARNING]
> `--purge` deletes the local database, the master key and the configuration. Export a recovery kit first, or the R2 backups can no longer be decrypted. The script also removes the `yoal`, `yoal-build`, `yoal-clickhouse` and `caddy` system users.

Neither mode touches Cloudflare R2. Releases, Litestream snapshots and telemetry Parquet files stay in the bucket until you delete them yourself.

The script does not remove the Caddy or Podman packages, and it does not stop the `caddy` service, so Caddy keeps serving its last configuration. Stop it with `sudo systemctl disable --now caddy` if you no longer need it. Containers that your apps run are not removed, so delete the apps first.

The installer has its own `--uninstall` mode, which does the same job with fewer steps. It keeps the data by default, and `--purge` deletes without asking for confirmation. It does not remove the system users or the Caddy configuration, so prefer `yoal-uninstall`.
