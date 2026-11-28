variable "project" {
  description = "GCP project id."
  type        = string
}

variable "name" {
  description = "Testbed name: prefix for every resource, the `testbed` label and the inventory file name. Use a different name (or workspace) for a second testbed."
  type        = string
  default     = "fsb"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,14}$", var.name))
    error_message = "name: 2-15 chars, lowercase letters, digits and dashes."
  }
}

variable "region" {
  type    = string
  default = "europe-west2"
}

variable "zones" {
  description = "Zones nodes are spread over round-robin (a node may also set its own). One zone keeps latency and cross-zone egress out of benchmarks."
  type        = list(string)
  default     = ["europe-west2-b"]
}

variable "machine_type" {
  description = "Default machine type. n2-standard-4: 4 vCPU, 16 GiB, up to 10 Gbit/s."
  type        = string
  default     = "n2-standard-4"
}

variable "image" {
  description = "Boot image. Ubuntu 24.04 because SaunaFS only ships 22.04/24.04 packages; Ansible's base role moves it to the HWE kernel (>= 6.9, for FUSE passthrough)."
  type        = string
  default     = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
}

variable "boot_disk_gb" {
  type    = number
  default = 30
}

variable "spot" {
  description = "Spot VMs are ~60-90% cheaper but can be stopped at any time, which ruins a long run."
  type        = bool
  default     = false
}

variable "default_data_disks" {
  description = "Data disks for nodes that do not list their own. Mixed tiers on purpose: one SSD and one HDD per node. device_name = name, so the disk is /dev/disk/by-id/google-<name> on the node."
  type = list(object({
    name    = string
    type    = string # pd-ssd | pd-balanced | pd-standard | pd-extreme | hyperdisk-balanced ...
    size_gb = number
  }))
  default = [
    { name = "ssd", type = "pd-ssd", size_gb = 100 },
    { name = "hdd", type = "pd-standard", size_gb = 200 },
  ]
}

variable "nodes" {
  description = <<-EOT
    Nodes by short name. Every field is optional; empty objects take the defaults. Examples:
      nodes = { n1 = {}, n2 = {}, n3 = {} }
      nodes = { n1 = {}, n2 = {}, n3 = { data_disks = [{ name = "hdd", type = "pd-standard", size_gb = 500 }] } }
      nodes = { n1 = {}, n2 = {}, n3 = {}, w1 = { machine_type = "e2-micro", data_disks = [], groups = ["witness"] } }
  EOT
  type = map(object({
    machine_type = optional(string)
    zone         = optional(string)
    data_disks = optional(list(object({
      name    = string
      type    = string
      size_gb = number
    })))
    local_ssds = optional(number, 0) # 375 GB NVMe each; needs an n2/c3-class machine type
    groups     = optional(list(string), ["storage"])
    labels     = optional(map(string), {})
  }))
  default = { n1 = {}, n2 = {}, n3 = {} }
}

variable "subnet_cidr" {
  type    = string
  default = "10.90.0.0/24"
}

variable "mtu" {
  description = "VPC MTU: 1460 (GCP default) up to 8896 (jumbo frames)."
  type        = number
  default     = 1460
}

variable "storage_network" {
  description = "Give every node a second NIC on a separate VPC (storage_subnet_cidr), so tests can pin storage traffic to its own network. Needs >= 2 vCPU per node."
  type        = bool
  default     = false
}

variable "storage_subnet_cidr" {
  type    = string
  default = "10.91.0.0/24"
}

variable "storage_mtu" {
  type    = number
  default = 8896
}

variable "admin_cidrs" {
  description = "Addresses allowed to SSH in, e.g. [\"203.0.113.7/32\"]."
  type        = list(string)
}

variable "ssh_user" {
  type    = string
  default = "testbed"
}

variable "ssh_public_key_file" {
  type    = string
  default = "~/.ssh/id_rsa.pub"
}

variable "inventory_dir" {
  description = "Where the Ansible inventory is written (<name>.yml)."
  type        = string
  default     = "../../ansible/inventories"
}

variable "ttl_hours" {
  description = "Hard cap on every VM's life. GCP itself deletes the VM (and its data disks, which are set to auto-delete) this many hours after it starts, whether or not anyone runs terraform destroy. At most 24."
  type        = number
  default     = 24
  validation {
    condition     = var.ttl_hours >= 1 && var.ttl_hours <= 24
    error_message = "ttl_hours must be between 1 and 24."
  }
}
