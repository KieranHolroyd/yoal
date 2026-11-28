locals {
  node_names = sort(keys(var.nodes))
  nodes = {
    for idx, n in local.node_names : n => {
      machine_type = coalesce(var.nodes[n].machine_type, var.machine_type)
      zone         = coalesce(var.nodes[n].zone, var.zones[idx % length(var.zones)])
      data_disks   = var.nodes[n].data_disks != null ? var.nodes[n].data_disks : var.default_data_disks
      local_ssds   = var.nodes[n].local_ssds
      groups       = var.nodes[n].groups
      labels       = var.nodes[n].labels
    }
  }
  disks = merge([
    for n, cfg in local.nodes : {
      for d in cfg.data_disks : "${n}-${d.name}" => merge(d, { node = n, zone = cfg.zone })
    }
  ]...)
  labels = { testbed = var.name, managed-by = "terraform" }
}

# ---- networks ------------------------------------------------------------------------------

resource "google_compute_network" "main" {
  name                    = "${var.name}-vpc"
  auto_create_subnetworks = false
  mtu                     = var.mtu
}

resource "google_compute_subnetwork" "main" {
  name          = "${var.name}-subnet"
  network       = google_compute_network.main.id
  region        = var.region
  ip_cidr_range = var.subnet_cidr
}

resource "google_compute_network" "storage" {
  count                   = var.storage_network ? 1 : 0
  name                    = "${var.name}-storage-vpc"
  auto_create_subnetworks = false
  mtu                     = var.storage_mtu
}

resource "google_compute_subnetwork" "storage" {
  count         = var.storage_network ? 1 : 0
  name          = "${var.name}-storage-subnet"
  network       = google_compute_network.storage[0].id
  region        = var.region
  ip_cidr_range = var.storage_subnet_cidr
}

resource "google_compute_firewall" "internal" {
  name          = "${var.name}-internal"
  network       = google_compute_network.main.id
  source_ranges = [var.subnet_cidr]
  allow { protocol = "all" }
}

resource "google_compute_firewall" "storage_internal" {
  count         = var.storage_network ? 1 : 0
  name          = "${var.name}-storage-internal"
  network       = google_compute_network.storage[0].id
  source_ranges = [var.storage_subnet_cidr]
  allow { protocol = "all" }
}

resource "google_compute_firewall" "ssh" {
  name          = "${var.name}-ssh"
  network       = google_compute_network.main.id
  source_ranges = var.admin_cidrs
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
  allow { protocol = "icmp" }
}

# ---- disks and machines --------------------------------------------------------------------

resource "google_compute_disk" "data" {
  for_each = local.disks
  name     = "${var.name}-${each.key}"
  zone     = each.value.zone
  type     = each.value.type
  size     = each.value.size_gb
  labels   = merge(local.labels, { node = each.value.node })
}

resource "google_compute_instance" "node" {
  for_each     = local.nodes
  name         = "${var.name}-${each.key}"
  zone         = each.value.zone
  machine_type = each.value.machine_type
  labels       = merge(local.labels, each.value.labels, { node = each.key, ttl-hours = tostring(var.ttl_hours) })

  boot_disk {
    initialize_params {
      image = var.image
      size  = var.boot_disk_gb
      type  = "pd-balanced"
    }
  }

  dynamic "attached_disk" {
    for_each = [for k, d in local.disks : merge(d, { id = google_compute_disk.data[k].id }) if d.node == each.key]
    content {
      source      = attached_disk.value.id
      device_name = attached_disk.value.name
    }
  }

  dynamic "scratch_disk" {
    for_each = range(each.value.local_ssds)
    content { interface = "NVME" }
  }

  network_interface {
    subnetwork = google_compute_subnetwork.main.id
    access_config {} # ephemeral public IP for SSH
  }

  dynamic "network_interface" {
    for_each = var.storage_network ? [1] : []
    content { subnetwork = google_compute_subnetwork.storage[0].id }
  }

  scheduling {
    provisioning_model  = var.spot ? "SPOT" : "STANDARD"
    preemptible         = var.spot
    automatic_restart   = !var.spot
    on_host_maintenance = (var.spot || each.value.local_ssds > 0) ? "TERMINATE" : "MIGRATE"
    # Self-destruct: GCP deletes the VM ttl_hours after it starts, even if nobody tears it down.
    instance_termination_action = "DELETE"
    max_run_duration {
      seconds = var.ttl_hours * 3600
    }
  }

  metadata = {
    enable-oslogin = "FALSE"
    ssh-keys       = "${var.ssh_user}:${trimspace(file(pathexpand(var.ssh_public_key_file)))}"
  }

  allow_stopping_for_update = true
}

# Data disks are separate resources, so GCP would keep them when the VM self-destructs. Mark each
# attachment auto-delete so the disk goes with its VM.
resource "terraform_data" "disk_auto_delete" {
  for_each         = local.disks
  triggers_replace = [google_compute_instance.node[each.value.node].instance_id, google_compute_disk.data[each.key].id]
  provisioner "local-exec" {
    command = "gcloud compute instances set-disk-auto-delete ${google_compute_instance.node[each.value.node].name} --project ${var.project} --zone ${each.value.zone} --device-name ${each.value.name} --auto-delete --quiet"
  }
}

# ---- Ansible inventory ---------------------------------------------------------------------

resource "local_file" "inventory" {
  filename        = "${path.module}/${var.inventory_dir}/${var.name}.yml"
  file_permission = "0644"
  content = templatefile("${path.module}/inventory.yml.tftpl", {
    name     = var.name
    ssh_user = var.ssh_user
    groups   = distinct(flatten([for n, c in local.nodes : c.groups]))
    nodes = {
      for n, c in local.nodes : "${var.name}-${n}" => {
        public_ip  = google_compute_instance.node[n].network_interface[0].access_config[0].nat_ip
        private_ip = google_compute_instance.node[n].network_interface[0].network_ip
        storage_ip = var.storage_network ? google_compute_instance.node[n].network_interface[1].network_ip : google_compute_instance.node[n].network_interface[0].network_ip
        zone       = c.zone
        machine    = c.machine_type
        groups     = c.groups
        disks = concat(
          [for d in c.data_disks : {
            name    = d.name
            device  = "/dev/disk/by-id/google-${d.name}"
            tier    = d.type == "pd-standard" ? "hdd" : "ssd"
            type    = d.type
            size_gb = d.size_gb
          }],
          [for i in range(c.local_ssds) : {
            name    = "nvme${i}"
            device  = "/dev/disk/by-id/google-local-nvme-ssd-${i}"
            tier    = "nvme"
            type    = "local-ssd"
            size_gb = 375
          }]
        )
      }
    }
  })
}
