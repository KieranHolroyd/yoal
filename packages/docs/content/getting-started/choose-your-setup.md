---
title: Choose your setup
description: Pick how to install Yoal (a server with a domain, a server reached by its IP address, or the Terraform modules) and the installer flags for each.
---

There are three ways to set up Yoal. They all run the same installer, and you can change your mind later: a server installed without a domain can add one, and a single server can take more machines. Pick the row that matches what you have today.

| Setup | You need | You get | Time |
|---|---|---|---|
| [A server with a domain](#a-server-with-a-domain) | One Debian or Ubuntu x86_64 server, a domain whose DNS is on Cloudflare, and a Cloudflare API token | HTTPS on your own domains, passkeys, sites at `<name>.example.com` | About 10 minutes, plus DNS propagation |
| [A server by its IP address](#a-server-by-its-ip-address) | One Debian or Ubuntu x86_64 server | The dashboard at `http://<server-ip>`, sites at `<name>.<ip>.sslip.io`, plain HTTP | About 10 minutes |
| [Terraform](#terraform-several-machines-and-a-load-balancer) | An Azure, Hetzner or AWS account, Terraform 1.9 or later, a Cloudflare zone and token | Four machines across zones behind a load balancer, ready for high availability | About an hour, over two applies |

Whichever you pick, check the server first. `--check` verifies the operating system, the architecture, root access, systemd, disk, memory, ports 80 and 443 and GitHub access, and changes nothing:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- --check
```

## A server with a domain

Use this for anything you want to keep. It is the setup the [quickstart](/getting-started/quickstart) walks through.

1. Create DNS records pointing at the server: one for the dashboard (`control.example.com`), one for the sites domain (`example.com`) and a wildcard (`*.example.com`). The table is in [Plan your DNS](/self-hosting/installation#plan-your-dns).
2. Create a Cloudflare API token with **Zone → Zone → Read** and **Zone → DNS → Edit** on the sites domain's zone, and save it on the server as `/etc/caddy/cloudflare.token`. Sites share a wildcard certificate, which Let's Encrypt issues only over DNS-01, so the installer refuses HTTPS without it. See [HTTPS and the Cloudflare token](/self-hosting/installation#https-and-the-cloudflare-token).
3. Run the installer with your domains:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh -s -- \
  --platform-host control.example.com \
  --content-domain example.com \
  --acme-email you@example.com \
  --admin-email you@example.com
```

| Flag | Why |
|---|---|
| `--platform-host` | The dashboard, REST API and MCP domain. |
| `--content-domain` | The domain sites are served under. |
| `--acme-email` | Turns on HTTPS. Needs real domains for both of the above. |
| `--admin-email` | Pre-fills the owner's email in the setup wizard. Optional. |
| `--cloudflare-token-file` | Only when the token is somewhere other than `/etc/caddy/cloudflare.token`. |
| `--yes` | No prompts, for scripts and cloud-init. Every value then comes from flags. |

## A server by its IP address

Use this to try Yoal, or while your domain is not ready. Run the installer with no domain flags:

```sh
curl -fsSL https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh | sudo sh
```

Leave the domain questions blank, or pass `--yes` to skip them. The dashboard is served at `http://<server-ip>` and sites at `<name>.<server-ip with dashes>.sslip.io`. The public `sslip.io` DNS service resolves those names to your server, so you create no records.

| Flag | Why |
|---|---|
| `--public-address <ipv4>` | When the detected address is wrong, for example behind NAT. |
| `--yes` | No prompts. |

Everything is plain HTTP. Browsers allow passkeys only over HTTPS, so the owner signs in with a password and an authenticator app. When you have a domain, add it and turn on HTTPS in **System → Web address & HTTPS**. You do not need to reinstall.

## Terraform: several machines and a load balancer

Use this when you want high availability from the start. The repository's [Terraform modules](https://github.com/KieranHolroyd/yoal/tree/main/deploy) for Azure, Hetzner and AWS create four machines across zones, a load balancer and a bucket. Each machine installs Yoal with cloud-init, which runs the same installer flags as above with `--yes`, so nothing on the machines differs from a manual install.

You need:

- Terraform 1.9 or later.
- The cloud provider's CLI, signed in, or its API token: `az login`, `HCLOUD_TOKEN` for Hetzner, or AWS credentials.
- A domain whose DNS is on Cloudflare, and a Cloudflare API token for it.
- An SSH public key, and the address ranges allowed to SSH to the machines.

The modules work in two applies. The first creates the network, the balancer and the first machine, which installs the control plane once you copy the Cloudflare token to it. The second creates the other machines with one join token each, which you make in the dashboard after setup. The walkthrough, including a Hetzner-specific one, is in the [deploy README](https://github.com/KieranHolroyd/yoal/blob/main/deploy/README.md). The balancer settings are explained in [Load balancers](/self-hosting/load-balancers).

## After the install

The installer ends by printing a one-time setup link. Then:

1. Open the link and create the owner account. If you lost the link, run `sudo cat /etc/yoal/setup-token` on the server and open `/setup?token=<token>`.
2. Sign the CLI in from your own machine: `npm install -g @yoal/cli`, then `yoal login --url https://control.example.com` (or `http://<server-ip>`).
3. Deploy something: see [the quickstart](/getting-started/quickstart#5-deploy-a-folder).

To add machines to a single server later, see [Nodes and fleet](/self-hosting/nodes-and-fleet). Every installer flag is listed in [Installation](/self-hosting/installation#installer-flags).
