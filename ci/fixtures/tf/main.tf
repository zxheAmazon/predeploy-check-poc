terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}
provider "aws" {
  region                      = "us-east-1"
  access_key                  = "AKIDEXAMPLE"
  secret_key                  = "unused"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}
variable "ports" {
  type    = list(number)
  default = [22, 443]
}
module "storage" {
  source = "./modules/storage"
  name   = "c2c-lab-storage"
}
module "local_db" {
  source = "./modules/db"
  name   = "lab"
}
resource "aws_security_group" "web" {
  name = "c2c-lab-web"
  dynamic "ingress" {
    for_each = var.ports
    content {
      from_port   = ingress.value
      to_port     = ingress.value
      protocol    = "tcp"
      cidr_blocks = ["0.0.0.0/0"]
    }
  }
}
resource "aws_dynamodb_table" "t" {
  for_each     = toset(["a", "b"])
  name         = "c2c-lab-${each.key}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "id"
  attribute {
    name = "id"
    type = "S"
  }
}
resource "aws_sqs_queue" "q" {
  count = 2
  name  = "c2c-lab-q-${count.index}"
}
