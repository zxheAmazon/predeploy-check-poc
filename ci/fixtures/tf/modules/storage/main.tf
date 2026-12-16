variable "name" { type = string }
resource "aws_s3_bucket" "data" {
  bucket = var.name
}
resource "aws_s3_bucket_public_access_block" "data" {
  bucket                  = aws_s3_bucket.data.id
  block_public_acls       = true
  block_public_policy     = false
  ignore_public_acls      = true
  restrict_public_buckets = false
}
module "logbucket" {
  source = "./modules/logbucket"
  name   = "${var.name}-logs"
}
