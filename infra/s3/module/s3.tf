# The bucket for encrypted files (design/DECISIONS.md D22–D25). Devices PUT and GET them
# with presigned URLs the Router Lambda makes; nothing here is ever public. Objects are
# `files/<fileId>`: ciphertext under a random name, which nobody can read without the key
# that only travels in messages.
#
# Bucket names are global to all of AWS: if this one is taken, add a suffix of your own
# here and in ws-backend/samconfig.*.toml (FilesBucket). Never with an account id in it.
resource "aws_s3_bucket" "files" {
  bucket = "${var.project}-${var.stage}-files-${var.version-suffix}"

  tags = {
    project = var.project
    stage   = var.stage
  }
}

resource "aws_s3_bucket_public_access_block" "files" {
  bucket                  = aws_s3_bucket.files.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "files" {
  bucket = aws_s3_bucket.files.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "files" {
  bucket = aws_s3_bucket.files.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# No versioning, on purpose: with it, deleting a file would keep its bytes as an older
# version, and "deleted once everyone has it" (D24) would not be true.

# A file lasts a day at most (D8, D24); most are deleted sooner, when their last receiver
# has them. This deletes the rest. S3 counts whole days, from the object's creation to the
# next midnight UTC, so an object goes between one and two days after its upload — never
# before its file has expired, which is what matters: links already end with the file.
resource "aws_s3_bucket_lifecycle_configuration" "files" {
  bucket = aws_s3_bucket.files.id
  rule {
    id     = "files-expire"
    status = "Enabled"
    filter {
      prefix = "files/"
    }
    expiration {
      days = 1
    }
  }
}

output "bucket_name" {
  value = aws_s3_bucket.files.bucket
}
output "bucket_arn" {
  value = aws_s3_bucket.files.arn
}
