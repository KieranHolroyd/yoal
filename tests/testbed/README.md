# Testbed: throwaway machines for end-to-end tests

A **testbed** is a named set of Linux machines. Terraform can create one on GCP; Ansible prepares
it and runs tests against it. Any machines you already have work too: write
`ansible/inventories/<name>.yml` by hand (see `example.yml`) and skip the Terraform step.

```sh
cd tests/testbed
cp terraform/gcp/example.tfvars terraform/gcp/terraform.tfvars   # project, admin_cidrs, machine_type
./tb fsb up            # create testbed "fsb" (3 nodes) and write ansible/inventories/fsb.yml
./tb fsb prepare       # packages, kernel >= 6.9, data disks at /srv/d1.. , benchmark tools
./tb fsb netbench      # RTT, MTU and iperf3 between every pair on the storage addresses
./tb fsb fsbench       # filesystem bake-off (below)
./tb fsb report        # results table for the latest run
./tb fsb down          # destroy everything
```

## Machines never outlive 24 hours

Every VM is created with a GCP **max run duration** of `ttl_hours` (default and maximum 24) and
termination action **DELETE**, and every data disk is set to auto-delete with its VM. GCP enforces
this itself, so a forgotten testbed is gone within a day even if nobody runs `./tb <name> down`.
What survives is free (the VPC, subnet and firewall rules); `down` removes those. Lower it with
`-var ttl_hours=4`; the timer starts when the VM starts.

## Shape of a GCP testbed

Set in `terraform/gcp/terraform.tfvars` (shared) or `<name>.tfvars` (one testbed); see
`example.tfvars` and `variables.tf`.

| Setting | Default | Notes |
|---|---|---|
| `nodes` | `n1`, `n2`, `n3` | Per node: `machine_type`, `zone`, `data_disks`, `local_ssds`, `groups` (`storage`, `witness`, …), `labels` |
| `default_data_disks` | 100 GB `pd-ssd` + 200 GB `pd-standard` | Mixed tiers on purpose; each disk is `/dev/disk/by-id/google-<name>` |
| `zones` | one zone | List several to spread nodes (cross-zone latency and egress) |
| `mtu` | 1460 | Up to 8896 (jumbo frames) |
| `storage_network` | off | Second NIC on its own VPC; inventory `storage_ip` then points at it |
| `spot` | off | Much cheaper, but GCP can stop a node mid-run |
| `ttl_hours` | 24 | Hard cap, enforced by GCP (above) |

Host order is role order: the first `storage` host is the client and metadata server, and the first
`witness` host (or the last storage host) is the tiebreaker. Override with `tb_client_host`,
`tb_meta_host`, `tb_witness_host`. Storage traffic uses each host's `storage_ip`.

## Playbooks

| Playbook | What |
|---|---|
| `prepare` | `base` (packages, HWE kernel when older than 6.9, apt timers off), `data_disks` (XFS on blank disks only; anything else needs `-e tb_force_wipe=true`), `bench_tools` |
| `fsbench` | Per filesystem in `fsb_filesystems`: install, fresh up, each profile in `fsb_profiles`, the node-loss test when `fsb_fail`, always down |
| `fs` | Leave one filesystem up for other tests: `-e fsb_fs=moosefs -e fs_do=up` (`install`, `up`, `down`, `stop`, `start`, `health`; `-e target=<host>` for stop/start) |
| `netbench` | Every ordered pair, one at a time |
| `netem` | Emulate distance: `-e netem_delay_ms=20 [-e netem_loss_pct=0.1 -e netem_rate=1gbit]`, `-e netem_state=absent` |
| `exec` | Anything else: `-e 'cmd="uname -a"'` or `-e script=path/to/test.sh`, `-e on=<group or host>` |

Results land in `results/<testbed>/<run>/*.jsonl` (`TB_RUN=<name>` picks the run name).

## Filesystem bake-off

```sh
./tb fsb fsbench -e '{"fsb_filesystems": ["native", "mergerfs-pt", "moosefs"], "fsb_profiles": ["lan", "wan"], "fsb_fail": true}'
```

`fsb_variants` in `ansible/group_vars/all.yml` maps each name to a role (`roles/fs_*`) and its
options; add a variant there. Each role implements `install`, `up`, `down` and optionally
`stop`/`start` (node-loss test) and `health` (time to heal). The benchmark scripts are shared with
the single-box harness in `spikes/fs-bench/` (fio sequential/random/fdatasync, a small-file run,
caches dropped on every node before each read test). Sizes: `fsb_size` (keep it above the client's
RAM), `fsb_runtime`, `fsb_meta_files`, `fsb_fsync_files`, `fsb_wan_ms`, `fsb_fail_size`.
