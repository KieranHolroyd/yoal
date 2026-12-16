# Provisioning (optional, outside the core)

HA-PLAN H27 and W14: "Provisioning is optional and outside the core." These files create machines,
a balancer, a bucket and optional DNS, then install Yoal with **the same commands an operator
would type**: the public installer (`install.sh`, flags from `scripts/install/USAGE.txt`) on the
first machine and the `node.sh` line that **Nodes → Enroll node** prints on every other one.
Nothing here is a Yoal code path, and a single-node install never sees it.

| Path | What |
|---|---|
| `cloud-init/first-machine.yaml.tftpl` | Control plane and first ingress: `install.sh --yes --platform-host … --content-domain … --acme-email … --cloudflare-token-file …` |
| `cloud-init/join-machine.yaml.tftpl` | Every other machine: `curl <control>/install/node.sh \| sh -s -- --token … --name … --endpoint …` |
| `cloud-init/cloud-init.test.ts` | Renders both, checks YAML, `sh -n`, and that every flag exists in `USAGE.txt` / `node.sh` |
| `terraform/azure` | The reference (R1): 4 VMs in 3 zones, Standard LB, ZRS storage with versioning, Key Vault, optional Azure DNS |
| `terraform/hetzner` | 4 servers across eu-central locations, private network, LB11 with the S9 (cloud) health check |
| `terraform/aws` | 4 instances in 3 AZs, NLB with an HTTP check, versioned S3, optional Route 53. Validated only |

The balancer settings and where each number comes from are in the user docs page
`packages/docs/content/self-hosting/load-balancers.md`. For one server, skip all of this and run
`install.sh` (`packages/docs/content/getting-started/choose-your-setup.md` compares the options).

## Prerequisites

Have all of these before the first `terraform apply`:

- **Terraform 1.9 or later.** Every module's `versions.tf` sets `required_version = ">= 1.9"`
  (providers: `hashicorp/azurerm ~> 4.0` and `hashicorp/random ~> 3.6`, `hetznercloud/hcloud ~> 1.50`,
  `hashicorp/aws ~> 6.0`; `.terraform.lock.hcl` pins the exact builds). Check with `terraform version`.
- **The provider's CLI and credentials**, in the shell that runs Terraform:
  - Azure: the `az` CLI, signed in (`az login`), and `export ARM_SUBSCRIPTION_ID=$(az account show
    --query id -o tsv)`: azurerm 4.x refuses to plan without a subscription ID. You need rights to
    create role assignments (Owner, or Contributor plus User Access Administrator).
  - Hetzner: a Cloud project and a **Read & Write** API token from *Security → API tokens*, exported
    as `HCLOUD_TOKEN`. The `hcloud` CLI is optional (`hcloud server-type list` shows the sizes).
  - AWS: the `aws` CLI with a profile that can create VPCs, EC2, NLBs, S3 and IAM
    (`aws sts get-caller-identity` should answer), and the `region` variable set.
- **A Cloudflare zone and token.** The sites domain (`content_domain`) must be a Cloudflare zone,
  because the wildcard certificate `*.content_domain` is issued over DNS-01 only. Create a token
  with **Zone → Zone → Read** and **Zone → DNS → Edit** on that zone and save it as a local file
  (`cloudflare.token` below). It never goes in a `.tfvars` file or Terraform state.
- **`ssh_public_key`** (required): the OpenSSH public key put on every machine (`root` on Hetzner,
  `admin` on AWS, `admin_username` on Azure).
- **`admin_cidrs`**: the source ranges allowed to SSH in, for example `["203.0.113.7/32"]`. The
  default is empty, which closes SSH completely. Hetzner and AWS need SSH to hand the first machine
  its Cloudflare token, and every module needs it to follow the install log.
- **`platform_host`, `content_domain` and `acme_email`**, and DNS for both names you can edit.
- **The `yoal` CLI** (`npm install -g @yoal/cli`) for join tokens, and `curl` plus `python3` or `jq`
  for the API calls in the walkthrough.

After `terraform apply`, two outputs say what happens next:

- `terraform output -raw next_steps`: the first machine **waits for the Cloudflare token** (up to
  `token_wait_minutes`, default 30, from boot) and installs nothing until it has it. The output
  has the exact command that gives it the token.
- `terraform output -raw provision_log_command`: the `ssh … tail -f /var/log/yoal-provision.log`
  command that follows the install on the first machine.

## Secrets

No template and no Terraform variable default holds a secret.

- **Join tokens** are template variables (`join_tokens`, sensitive). They are single-use, expire an
  hour after creation, and the joining machine blanks its copy after `node.sh` runs. They do end up
  in Terraform state and the VM's user data until then; both are harmless once the token is used.
- **The Cloudflare DNS-01 token** (the installer refuses HTTPS without it, and joining needs an
  https control URL) never enters Terraform. On Azure, the first machine reads it from Key Vault
  with its managed identity; elsewhere it waits for you to copy it in over SSH.
- **Object-store keys** are not created. The modules create the bucket and scoped identities;
  you add the key Yoal uses by hand (see below).

## Walkthrough (Azure; AWS differs only where noted, Hetzner has its own below)

```sh
cd deploy/terraform/azure
terraform init
cat > yoal.auto.tfvars <<'EOF'
ssh_public_key = "ssh-ed25519 AAAA… you@example"
admin_cidrs    = ["203.0.113.7/32"]
platform_host  = "control.example.org"
content_domain = "apps.example.org"
acme_email     = "ops@example.org"
features       = ["INGRESS_SET", "STEERING"]   # or install.sh --profile ha; then yoal ha init --profile ha
EOF
terraform apply                       # 1. network, balancer, bucket, Key Vault, the first VM
terraform output -raw next_steps      # the first VM now waits for the Cloudflare token
```

2. **DNS.** Point `platform_host`, `content_domain` and `*.content_domain` at `lb_public_ip`, in
   the Cloudflare zone your DNS-01 token can edit (the sites wildcard certificate is DNS-01 only).
3. **Cloudflare token.** Azure: `az keyvault secret set --id "$(terraform output -raw
   key_vault_secret_id)" --file cloudflare.token` (the first VM polls for it). Hetzner:
   `ssh root@<node-a> 'install -m 600 /dev/stdin /etc/caddy/cloudflare.token' < cloudflare.token`;
   AWS: the same as `admin@<node-a>` with `sudo install …`.
   Follow the install with `$(terraform output -raw provision_log_command)`. If the first machine
   gave up waiting (`token_wait_minutes`), run `sudo /usr/local/sbin/yoal-provision-first` on it.
4. **Setup.** Open `https://<platform_host>`, finish the wizard (setup token: `sudo cat
   /etc/yoal/setup-token`), create a platform admin API key.
5. **Ingress settings.** `terraform output -json ingress_settings` is the
   `PATCH /api/v1/cluster/config` body for this balancer. **Hetzner:** apply it, then set
   `proxy_protocol = true` in `yoal.auto.tfvars` and `terraform apply` **straight away** (a `-var`
   on the command line is forgotten by the next apply, which would turn PROXY protocol off again). Yoal accepts header-less
   connections from a trusted address, so this order never breaks traffic (the reverse order
   does), but until the balancer sends PROXY headers Yoal believes a client-sent
   `X-Forwarded-For` through it, so Access rules can be bypassed in that window.
6. **Put the first machine on the overlay.** The installer enrols it as the edge with host
   networking and no `wg0`; joining nodes only peer with nodes that have an overlay endpoint
   and the `ingress` role. Adopt it onto the managed overlay with its private address as the
   WireGuard endpoint (port 51820 is added):
   ```sh
   NODE_A=$(curl -sS "https://control.example.org/api/v1/nodes" -H "Authorization: Bearer $YOAL_KEY" \
     | python3 -c 'import json,sys; print([n["id"] for n in json.load(sys.stdin)["nodes"] if n["mode"] == "edge"][0])')
   curl -sS -X POST "https://control.example.org/api/v1/nodes/$NODE_A/overlay" \
     -H "Authorization: Bearer $YOAL_KEY" -H 'Content-Type: application/json' \
     -d '{"endpoint":"10.40.1.10"}'   # node-a's private_ip
   ```
   This needs a platform admin key, which exists only after setup, so cloud-init cannot do it.
7. **Join tokens**, one per node, within the hour before the next step. A token carries the roles
   its join may take: the join template passes each node's `roles`, and a join that asks for a role
   its token does not allow is refused (so a leaked token cannot make a machine an ingress). Creating
   a token needs a platform admin's dashboard session (by default an API key gets 403), or use
   **Nodes → Add node** and tick the roles:
   ```sh
   yoal nodes enrol --name node-b --roles ingress,compute,data,control --json
   yoal nodes enrol --name node-c --roles ingress,compute,data --json
   # or: curl -sS -X POST "https://control.example.org/api/v1/nodes/join-token" \
   #   -H "Authorization: Bearer $YOAL_KEY" -H 'Content-Type: application/json' \
   #   -d '{"name":"node-b","roles":["ingress","compute","data","control"]}'
   ```
   Put them in `join_tokens = { node-b = "…", … }` in a git-ignored `tokens.auto.tfvars`, add
   `create_join_nodes = true` to `yoal.auto.tfvars`, then `terraform apply`. A node without a token boots and prints the
   `node.sh` line to run by hand. Each joining machine pins the platform host to node-a's
   private address in `/etc/hosts` for the join only, and removes the pin afterwards.
8. **Zones and roles** are set at the join from each node's `zone` and `roles` (first machine: its
   `zone`; it holds every role). Change them later under **Nodes → Edit node**, or with
   `PATCH /api/v1/nodes/<id>`. Then `yoal ha status`.
9. **Platform store (optional).** `terraform output platform_store_env` gives the non-secret lines
   for `/etc/yoal/yoal.env`; add `YOAL_AZURE_SAS_TOKEN` (or `YOAL_AZURE_ACCOUNT_KEY`) yourself and
   restart `yoal-control-plane`. AWS: the same with the `R2_*` keys and an IAM user's key.
   Hetzner: create the bucket in Object Storage by hand (the `hcloud` provider has no resource).

## Walkthrough: Hetzner

Four servers (`cpx32`, Debian 13 by default) in `hel1`, `hel1`, `fsn1` and `nbg1` on one private
network (`10.41.0.0/16`), behind an `lb11` balancer. A Hetzner location is the Yoal zone.

1. **Credentials and variables.**
   ```sh
   export HCLOUD_TOKEN=…                 # Security → API tokens, Read & Write
   cd deploy/terraform/hetzner
   terraform init
   ```
   Then create `yoal.auto.tfvars`:
   ```hcl
   ssh_public_key = "ssh-ed25519 AAAA… you@example"
   admin_cidrs    = ["203.0.113.7/32"] # your address: SSH is closed without it
   platform_host  = "control.example.org"
   content_domain = "apps.example.org" # a Cloudflare zone
   acme_email     = "ops@example.org"
   ```
   Optional: `server_type`, `image`, `channel = "canary"`, `features`, or your own `nodes` map
   (each node's `location`, `roles` and `private_ip`).
2. **First apply.** Creates the network, firewall, balancer and `node-a`, which boots and waits
   for the Cloudflare token:
   ```sh
   terraform apply
   terraform output -raw next_steps
   ```
3. **DNS.** In Cloudflare, point `platform_host`, `content_domain` and `*.content_domain` at
   `terraform output -raw lb_public_ipv4` (A) and `lb_public_ipv6` (AAAA).
4. **Cloudflare token**, within `token_wait_minutes` (30) of boot:
   ```sh
   NODE_A=$(terraform output -json node_public_ipv4 | python3 -c 'import json,sys; print(json.load(sys.stdin)["node-a"])')
   ssh root@$NODE_A 'install -m 600 /dev/stdin /etc/caddy/cloudflare.token' < cloudflare.token
   $(terraform output -raw provision_log_command)      # follow the install; Ctrl-C when it says done
   ```
   Missed the window? `ssh root@$NODE_A /usr/local/sbin/yoal-provision-first` starts it again.
5. **Setup.** `ssh root@$NODE_A cat /etc/yoal/setup-token`, open
   `https://control.example.org/setup?token=<token>`, create the owner, then a platform admin API
   key (`export YOAL_KEY=yoal_…`). Sign the CLI in with `yoal login --url https://control.example.org`.
6. **PROXY protocol**, straight away, in this order:
   ```sh
   curl -sS -X PATCH https://control.example.org/api/v1/cluster/config \
     -H "Authorization: Bearer $YOAL_KEY" -H 'Content-Type: application/json' \
     -d "$(terraform output -json ingress_settings)"
   echo 'proxy_protocol = true' >> yoal.auto.tfvars
   terraform apply
   ```
7. **Put node-a on the overlay** with its private address, `10.41.1.10` (step 6 of the Azure
   walkthrough, with that endpoint).
8. **Join the other three.** One token each, within the hour (or **Nodes → Add node** in the
   dashboard, ticking the roles):
   ```sh
   yoal nodes enrol --name node-b --roles ingress,compute,data --json
   yoal nodes enrol --name node-c --roles ingress,compute,data --json
   yoal nodes enrol --name node-d --roles ingress,compute,data --json
   ```
   Put them in a git-ignored `tokens.auto.tfvars` (`join_tokens = { node-b = "…", node-c = "…",
   node-d = "…" }`), add `create_join_nodes = true` to `yoal.auto.tfvars`, and `terraform apply`.
   Each joining server logs to `/var/log/yoal-provision.log` too. Then `yoal ha status`.
9. **Object storage (optional).** The `hcloud` provider cannot create buckets: create one in
   Hetzner Object Storage by hand, then give Yoal its S3 endpoint, region and keys (installer
   `--object-store s3://<bucket>`, or the `R2_*` lines in `/etc/yoal/yoal.env`).

Tear everything down with `terraform destroy`; it deletes the servers and their disks.

Re-running `terraform apply` never replaces a running node: `custom_data`/`user_data` changes are
ignored, so removing spent tokens later is safe.

## Installer flags HA-PLAN §8 uses

The installer gained these in Wave 5 lane B. `cloud-init.test.ts` checks that each exists and that
the templates pass the ones they have variables for.

| §8 flag | Where | Status |
|---|---|---|
| `--profile single\|ha\|ha-dr` | `install.sh` | Built. Writes the profile's `YOAL_FEATURE_*` lines into `yoal.env`, the same lines `yoal ha init --profile` prints. The templates still use `features` (no module variable yet: `TODO(terraform)`) |
| `--zone <zone>` | `install.sh` and `node.sh` | Built and passed by both templates. Sent with the join |
| `--roles <list>` | `node.sh` (and `install.sh --join`) | Built and passed by the join template. Sent with the join. The first machine holds every role |
| `--object-store azure://<container>` (and `s3://`, `gcs://`) | `install.sh` | Built. Credentials come from the environment or `--object-store-credentials-file`, never the command line. Azure and GCS also write their `OBJECT_STORE_*` flag. No module passes one yet (`TODO(terraform)`) |
| `--domain` | `install.sh` | The real flag is `--platform-host` (the templates use it) |

`node.sh` also takes `--token-file <path>` or `--token-file -` (stdin), so the join token is not
in the process list or the shell history; the join template pipes it in. Still missing for a
hands-off run: an installer or join option that puts the first machine on the overlay (step 6).

**HA-PLAN §10 "Arbiter credentials" is not reached today.** The modules create an arbiter identity
scoped to blob reads, writes and deletes under `yoal/ha/` (Azure: a custom role with only those
four data actions plus an attribute condition; AWS: an IAM role limited to the prefix). Nothing
uses it: Yoal's Azure store signs only with an account key or a SAS, and its S3 store only with
static keys, so whatever key you give Yoal in step 9 covers the whole container or bucket.

## Not verified

- No `terraform plan` or `apply` against any cloud account; no money spent. `terraform validate`
  and `fmt -check` pass for all three modules.
- The bootstrap order (health endpoint on the first machine only after `INGRESS_SET` is on, so
  the balancer has a healthy target) is reasoned from the code, not run.
- Azure LB and AWS NLB timings: not measured (S9 did not run them).
