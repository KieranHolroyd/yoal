output "lb_public_ipv4" {
  description = "Point platform_host, content_domain and *.content_domain here."
  value       = hcloud_load_balancer.yoal.ipv4
}

output "lb_public_ipv6" {
  description = "The balancer's IPv6 address, for AAAA records."
  value       = hcloud_load_balancer.yoal.ipv6
}

output "lb_private_ip" {
  description = "The only entry ingress.trustedProxies needs (S9 cloud): probes and proxied connections come from it."
  value       = hcloud_load_balancer_network.yoal.ip
}

output "node_private_ips" {
  description = "Private addresses, used as each node's WireGuard endpoint."
  value       = { for name, node in var.nodes : name => node.private_ip }
}

output "node_public_ipv4" {
  description = "Public addresses of the created servers (SSH from admin_cidrs only)."
  value = merge(
    { (var.first_node) = hcloud_server.first.ipv4_address },
    { for name, server in hcloud_server.join : name => server.ipv4_address },
  )
}

output "ingress_settings" {
  description = "PATCH /api/v1/cluster/config body for this balancer, before turning proxy_protocol on."
  value = {
    steering = { driver = "external-lb" }
    ingress = {
      proxyProtocol  = "v2"
      trustedProxies = ["${hcloud_load_balancer_network.yoal.ip}/32"]
      drainSeconds   = 20
    }
  }
}

output "object_store" {
  description = "Not created: the hcloud provider has no Object Storage resource."
  value       = "Create a bucket in Hetzner Object Storage (or any S3 store) by hand; see README.md."
}

# D323: the apply output says what happens next, because the first machine does nothing visible
# until the Cloudflare token is on it.
output "provision_log_command" {
  description = "Follow the first machine's install (cloud-init writes it to /var/log/yoal-provision.log)."
  value       = "ssh root@${hcloud_server.first.ipv4_address} tail -f /var/log/yoal-provision.log"
}

output "next_steps" {
  description = "What the first machine is waiting for, and how to give it."
  value       = <<-EOT
    The first machine (${var.first_node}) installs Yoal only after the Cloudflare DNS-01 token is in
    /etc/caddy/cloudflare.token. It waits up to ${var.token_wait_minutes} minutes from boot, then gives up
    (rerun /usr/local/sbin/yoal-provision-first once the token is there). Copy it now:
      ssh root@${hcloud_server.first.ipv4_address} 'install -m 600 /dev/stdin /etc/caddy/cloudflare.token' < cloudflare.token
    Point ${var.platform_host}, ${var.content_domain} and *.${var.content_domain} at ${hcloud_load_balancer.yoal.ipv4}, then follow the install:
      ssh root@${hcloud_server.first.ipv4_address} tail -f /var/log/yoal-provision.log
    When it finishes, open https://${var.platform_host}/setup (token: ssh root@${hcloud_server.first.ipv4_address} cat /etc/yoal/setup-token).
  EOT
}
