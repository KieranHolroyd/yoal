# Inputs for the HA lab's AWS form. `lab-aws.ts up` writes them (tests/lab/.state/aws/lab.tfvars.json)
# from tests/lab/lab.config.ts and its own flags; nothing here is meant to be typed by hand.

variable "lab_id" {
  description = "Six hex digits naming this lab: every resource name and the yoal-lab tag carry it."
  type        = string
  validation {
    condition     = can(regex("^[0-9a-f]{6}$", var.lab_id))
    error_message = "lab_id is six lower-case hex digits."
  }
}

variable "region" {
  description = "AWS region."
  type        = string
}

variable "availability_zone" {
  description = "The one zone every node runs in (see main.tf: one subnet keeps lab.config.ts addresses). Empty: the region's first zone that offers instance_type."
  type        = string
  default     = ""
}

variable "subnet_cidr" {
  description = "The lab network (LAB.network.subnet): the VPC and its one subnet, so node addresses match the container form."
  type        = string
}

variable "nodes" {
  description = "Lab nodes, by name, to their underlay address (LAB.nodes[].ip)."
  type        = map(string)
  validation {
    condition     = alltrue([for name in keys(var.nodes) : can(regex("^[a-z][a-z0-9-]{0,30}$", name))])
    error_message = "Node names are lower-case letters, digits and dashes."
  }
}

variable "instance_type" {
  description = "Every node's instance type. Its architecture picks the Debian image (x86_64 or arm64)."
  type        = string
}

variable "root_volume_gb" {
  description = "Root disk per node (gp3)."
  type        = number
  default     = 30
}

variable "ssh_public_key" {
  description = "The driver's throwaway OpenSSH public key (tests/lab/.state/aws/id_ed25519.pub)."
  type        = string
}

variable "admin_cidr" {
  description = "Who may reach SSH (22) and lab-a's edge (80): the operator, as a /32 by default."
  type        = string
  validation {
    condition     = can(cidrhost(var.admin_cidr, 0)) && var.admin_cidr != "0.0.0.0/0"
    error_message = "admin_cidr must be a CIDR, and not the whole internet: the lab's platform owner is a throwaway with a known setup path."
  }
}

variable "expires_at" {
  description = "UTC RFC 3339 time (…Z) at which every running node powers itself off, which terminates it."
  type        = string
  validation {
    condition     = can(regex("^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ$", var.expires_at))
    error_message = "expires_at is YYYY-MM-DDThh:mm:ssZ."
  }
}

variable "bun_version" {
  description = "The Bun every node gets at /opt/yoal/runtime/bin/bun before the installer runs (LAB.image.bunVersion)."
  type        = string
}
