terraform {
  required_version = ">= 1.9"

  # Local state, kept by the driver in tests/lab/.state/aws/ (git-ignored): `terraform init
  # -backend-config=path=…`. One lab per checkout.
  backend "local" {}

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}
