# The HA lab, AWS form (tests/lab/README.md, "The AWS form"): one EC2 instance per lab node, built
# to be created for an afternoon and destroyed. `tests/lab/aws/lab-aws.ts` drives it; Yoal is not
# installed here but by the driver over SSH, from the checkout, as the other lab forms do.
#
# One VPC whose only subnet is the lab network itself (172.30.147.0/24), so every node keeps the
# address lab.config.ts gives it and every scenario and fault verb works unchanged. That puts the
# whole lab in one availability zone: the lab's zones (cloud-a, cloud-b, home, ctl) are Yoal labels,
# as in the other forms; cross-zone latency is a `netem` fault away.
#
# The cost guard needs no IAM (the lab's AWS user may not create roles): each node powers itself
# off at expires_at (a systemd timer reading /etc/yoal-lab-ttl/expires-at, which `lab-aws.ts
# extend` rewrites), and a guest power-off *terminates* the instance, its disk with it. Addresses are
# the instances' own public IPv4s, not Elastic IPs, so nothing is left billing once they are gone.
# What remains (VPC, subnet, security group, key pair) costs nothing; `lab-aws.ts down` removes it.
# A node that is *stopped* at the expiry cannot run its timer: it keeps only its disk until `down`
# (`lab-aws.ts stragglers` lists it). Everything is tagged yoal-lab=<lab_id>.

provider "aws" {
  region = var.region
  default_tags {
    tags = {
      yoal-lab   = var.lab_id
      purpose    = "yoal-ha-lab"
      expires-at = var.expires_at
    }
  }
}

locals {
  name = "yoal-lab-${var.lab_id}"
  # Debian publishes its images as debian-13-<amd64|arm64>-<date>.
  arch     = contains(data.aws_ec2_instance_type.node.supported_architectures, "arm64") ? "arm64" : "x86_64"
  ami_arch = local.arch == "arm64" ? "arm64" : "amd64"
  zone     = var.availability_zone != "" ? var.availability_zone : sort(data.aws_ec2_instance_type_offerings.node.locations)[0]
}

data "aws_ec2_instance_type" "node" {
  instance_type = var.instance_type
}

data "aws_ec2_instance_type_offerings" "node" {
  location_type = "availability-zone"
  filter {
    name   = "instance-type"
    values = [var.instance_type]
  }
}

data "aws_ami" "debian" {
  most_recent = true
  owners      = ["136693071363"] # Debian
  filter {
    name   = "name"
    values = ["debian-13-${local.ami_arch}-*"]
  }
  filter {
    name   = "architecture"
    values = [local.arch]
  }
}

# --- Network -----------------------------------------------------------------------------------

resource "aws_vpc" "lab" {
  cidr_block           = var.subnet_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = local.name }
}

resource "aws_internet_gateway" "lab" {
  vpc_id = aws_vpc.lab.id
  tags   = { Name = local.name }
}

resource "aws_subnet" "lab" {
  vpc_id                  = aws_vpc.lab.id
  cidr_block              = var.subnet_cidr
  availability_zone       = local.zone
  map_public_ip_on_launch = true
  tags                    = { Name = local.name }

  lifecycle {
    precondition {
      condition     = contains(data.aws_ec2_instance_type_offerings.node.locations, local.zone)
      error_message = "${var.instance_type} is not offered in ${local.zone}."
    }
  }
}

resource "aws_route_table" "lab" {
  vpc_id = aws_vpc.lab.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.lab.id
  }
  tags = { Name = local.name }
}

resource "aws_route_table_association" "lab" {
  subnet_id      = aws_subnet.lab.id
  route_table_id = aws_route_table.lab.id
}

# Nodes talk to each other freely (the underlay, WireGuard on 51820/udp, Yoal's own ports): faults
# are the helper's nftables verbs, never this group. From outside, only the operator: SSH, and
# lab-a's edge on 80 (the platform API and app routes, with the platform's Host header).
resource "aws_security_group" "lab" {
  name        = local.name
  description = "Yoal HA lab ${var.lab_id}"
  vpc_id      = aws_vpc.lab.id
  tags        = { Name = local.name }

  ingress {
    description = "between lab nodes"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    self        = true
  }
  ingress {
    description = "ssh from the operator"
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = [var.admin_cidr]
  }
  ingress {
    description = "the edge from the operator (platform API, checker traffic)"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = [var.admin_cidr]
  }
  egress {
    description = "apt, Bun and the installer downloads"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# --- Nodes -------------------------------------------------------------------------------------

resource "aws_key_pair" "lab" {
  key_name   = local.name
  public_key = var.ssh_public_key
}

resource "aws_instance" "node" {
  for_each               = var.nodes
  ami                    = data.aws_ami.debian.id
  instance_type          = var.instance_type
  subnet_id              = aws_subnet.lab.id
  private_ip             = each.value
  key_name               = aws_key_pair.lab.key_name
  vpc_security_group_ids = [aws_security_group.lab.id]
  # The cost guard: the TTL timer's power-off from inside ends the instance for good. Node loss in
  # a scenario is therefore an EC2 stop (an API call, not a guest shutdown), which can be undone.
  instance_initiated_shutdown_behavior = "terminate"
  # A public IPv4 of its own (SSH, lab-a's edge). It changes when a node is stopped and started;
  # the driver reads the new one.
  associate_public_ip_address = true
  tags                        = { Name = "${local.name}-${each.key}", yoal-lab-node = each.key }

  root_block_device {
    volume_size           = var.root_volume_gb
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = true
    # Provider default tags do not reach root volumes; `stragglers` finds a stopped node's disk by these.
    tags = { Name = "${local.name}-${each.key}", yoal-lab = var.lab_id, purpose = "yoal-ha-lab" }
  }

  metadata_options {
    http_tokens = "required"
  }

  user_data = templatefile("${path.module}/node.cloud-init.yaml.tftpl", {
    hostname    = each.key
    bun_version = var.bun_version
    expires_at  = var.expires_at
  })

  lifecycle {
    # Cloud-init runs once; a later expiry or a newer Debian image must not replace a running node.
    # `extend` rewrites the guest's deadline over SSH.
    ignore_changes = [user_data, ami]
  }
}
