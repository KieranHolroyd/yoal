output "nodes" {
  value = {
    for n, i in google_compute_instance.node : i.name => {
      public_ip  = i.network_interface[0].access_config[0].nat_ip
      private_ip = i.network_interface[0].network_ip
      zone       = i.zone
    }
  }
}

output "inventory" {
  value = abspath(local_file.inventory.filename)
}

output "ssh" {
  value = { for n, i in google_compute_instance.node : i.name => "ssh ${var.ssh_user}@${i.network_interface[0].access_config[0].nat_ip}" }
}

output "expires" {
  description = "GCP deletes every VM and its data disks this long after it starts."
  value       = "${var.ttl_hours} h after each VM starts (max_run_duration, termination action DELETE)"
}
