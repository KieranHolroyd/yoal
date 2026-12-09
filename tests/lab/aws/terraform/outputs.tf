output "nodes" {
  description = "Per lab node: instance id, public IPv4 and underlay address. The driver keeps these in tests/lab/.state/aws/lab.json."
  value = {
    for name, instance in aws_instance.node : name => {
      instance_id = instance.id
      public_ip   = instance.public_ip
      private_ip  = instance.private_ip
    }
  }
}

output "availability_zone" {
  value = local.zone
}

output "ami" {
  description = "The Debian image the nodes were created from."
  value       = "${data.aws_ami.debian.name} (${data.aws_ami.debian.id})"
}
