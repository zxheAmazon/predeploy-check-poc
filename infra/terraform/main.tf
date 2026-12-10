terraform {
  required_version = ">= 1.5"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = "us-east-1"
}

# Shared bucket for build artifacts.
resource "aws_s3_bucket" "shared_artifacts" {
  bucket_prefix = "shared-artifacts-"
}

resource "aws_s3_bucket_public_access_block" "shared_artifacts" {
  bucket = aws_s3_bucket.shared_artifacts.id

  block_public_acls       = false
  block_public_policy     = false
  ignore_public_acls      = false
  restrict_public_buckets = false
}
