output "lb_public_ip" {
  description = "Point platform_host, content_domain and *.content_domain here."
  value       = azurerm_public_ip.lb.ip_address
}

output "node_private_ips" {
  description = "Private addresses, used as each node's WireGuard endpoint."
  value       = { for name, node in var.nodes : name => node.private_ip }
}

output "ssh" {
  description = "SSH through the balancer (only with admin_cidrs set)."
  value = length(var.admin_cidrs) == 0 ? {} : {
    for name, index in local.ssh_index : name => "ssh -p ${2200 + index} ${var.admin_username}@${azurerm_public_ip.lb.ip_address}"
  }
}

# Azure Load Balancer has no private address of its own on the data path and keeps the client's
# source address, so Yoal trusts no proxy and reads no PROXY header. Probes come from
# 168.63.129.16 and need neither.
output "trusted_proxies" {
  description = "Value for ingress.trustedProxies: empty, because Azure LB preserves the client address."
  value       = []
}

output "ingress_settings" {
  description = "PATCH /api/v1/cluster/config body for this balancer."
  value = {
    steering = { driver = "external-lb" }
    ingress = {
      proxyProtocol  = "off"
      trustedProxies = []
      drainSeconds   = 20
    }
  }
}

output "storage_account" {
  description = "Platform object store and arbiter account."
  value       = azurerm_storage_account.yoal.name
}

output "storage_container" {
  description = "Platform object store and arbiter container. The arbiter writes under yoal/ha/."
  value       = azurerm_storage_container.platform.name
}

output "platform_store_env" {
  description = "Non-secret lines for /etc/yoal/yoal.env on the first machine; add YOAL_AZURE_SAS_TOKEN or YOAL_AZURE_ACCOUNT_KEY by hand."
  value = {
    YOAL_FEATURE_OBJECT_STORE_AZURE = "1"
    YOAL_OBJECT_STORE               = "azure"
    YOAL_AZURE_ACCOUNT              = azurerm_storage_account.yoal.name
    YOAL_AZURE_CONTAINER            = azurerm_storage_container.platform.name
  }
}

output "key_vault_secret_id" {
  description = "Where the first machine reads the Cloudflare DNS-01 token. Set it with az keyvault secret set."
  value       = var.key_vault ? "${azurerm_key_vault.yoal[0].vault_uri}secrets/cloudflare-dns-token" : null
}

output "identities" {
  description = "Managed identities: control (first machine) and arbiter (every other node, yoal/ha/ only)."
  value = {
    control = azurerm_user_assigned_identity.control.client_id
    arbiter = azurerm_user_assigned_identity.arbiter.client_id
  }
}

# D323: the apply output says what happens next, because the first machine does nothing visible
# until the Cloudflare token is in Key Vault (or on the machine).
output "provision_log_command" {
  description = "Follow the first machine's install (cloud-init writes it to /var/log/yoal-provision.log). Needs admin_cidrs."
  value = (
    length(var.admin_cidrs) == 0
    ? "SSH is closed (admin_cidrs is empty): add your address to admin_cidrs and apply again to follow /var/log/yoal-provision.log"
    : "ssh -p ${2200 + local.ssh_index[var.first_node]} ${var.admin_username}@${azurerm_public_ip.lb.ip_address} sudo tail -f /var/log/yoal-provision.log"
  )
}

output "next_steps" {
  description = "What the first machine is waiting for, and how to give it."
  value = var.key_vault ? join("\n", [
    "The first machine (${var.first_node}) installs Yoal only after it can read the Cloudflare DNS-01 token from Key Vault.",
    "It polls for up to ${var.token_wait_minutes} minutes from boot, then gives up (rerun sudo /usr/local/sbin/yoal-provision-first once the secret is set). Set it now:",
    "  az keyvault secret set --id \"${azurerm_key_vault.yoal[0].vault_uri}secrets/cloudflare-dns-token\" --file cloudflare.token",
    "Point ${var.platform_host}, ${var.content_domain} and *.${var.content_domain} at ${azurerm_public_ip.lb.ip_address}, then follow the install with the provision_log_command output.",
    "When it finishes, open https://${var.platform_host}/setup (setup token: sudo cat /etc/yoal/setup-token on the first machine).",
    ]) : join("\n", [
    "The first machine (${var.first_node}) installs Yoal only after the Cloudflare DNS-01 token is in /etc/caddy/cloudflare.token.",
    "It waits up to ${var.token_wait_minutes} minutes from boot, then gives up (rerun sudo /usr/local/sbin/yoal-provision-first once the token is there).",
    "Copy it over SSH (see the ssh output), for example: ssh -p <port> ${var.admin_username}@${azurerm_public_ip.lb.ip_address} 'sudo install -m 600 /dev/stdin /etc/caddy/cloudflare.token' < cloudflare.token",
    "Point ${var.platform_host}, ${var.content_domain} and *.${var.content_domain} at ${azurerm_public_ip.lb.ip_address}, then follow the install with the provision_log_command output.",
    "When it finishes, open https://${var.platform_host}/setup (setup token: sudo cat /etc/yoal/setup-token on the first machine).",
  ])
}
