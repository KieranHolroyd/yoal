# Copy to terraform.tfvars (shared) or <testbed>.tfvars (one testbed).
project     = "my-project"
admin_cidrs = ["203.0.113.7/32"] # your address: curl -s https://ifconfig.me
# zones        = ["europe-west2-a", "europe-west2-b", "europe-west2-c"]   # spread across zones
# spot         = true
# mtu          = 8896
# storage_network = true                  # second NIC + VPC for storage traffic
# nodes = {
#   n1 = {}
#   n2 = {}
#   n3 = { data_disks = [{ name = "hdd", type = "pd-standard", size_gb = 500 }] }
#   w1 = { machine_type = "e2-small", data_disks = [], groups = ["witness"] }
# }
