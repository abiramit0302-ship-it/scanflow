# Hosting for the ScanFlow web dashboard: an S3 static website.
# Like the other buckets, the bucket itself is created once with the AWS CLI
# (Learner Lab blocks Terraform from managing aws_s3_bucket), and looked up here.

data "aws_s3_bucket" "dashboard" {
  bucket = "${var.project_name}-dashboard-${data.aws_caller_identity.current.account_id}"
}

resource "aws_s3_bucket_website_configuration" "dashboard" {
  bucket = data.aws_s3_bucket.dashboard.id

  index_document {
    suffix = "index.html"
  }
}

# The page must be readable by anyone, so public reads are allowed for this bucket only.
# The uploads and reports buckets stay fully private.
resource "aws_s3_bucket_public_access_block" "dashboard" {
  bucket                  = data.aws_s3_bucket.dashboard.id
  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = false
  restrict_public_buckets = false
}

resource "aws_s3_bucket_policy" "dashboard" {
  bucket = data.aws_s3_bucket.dashboard.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "PublicReadDashboard"
      Effect    = "Allow"
      Principal = "*"
      Action    = "s3:GetObject"
      Resource  = "${data.aws_s3_bucket.dashboard.arn}/*"
    }]
  })

  depends_on = [aws_s3_bucket_public_access_block.dashboard]
}

# The page itself. etag makes Terraform re-upload it whenever the file changes.
resource "aws_s3_object" "index" {
  bucket        = data.aws_s3_bucket.dashboard.id
  key           = "index.html"
  source        = "${path.module}/../dashboard/index.html"
  etag          = filemd5("${path.module}/../dashboard/index.html")
  content_type  = "text/html"
  cache_control = "no-cache"
}

# config.js is written by Terraform with the real API address, so it's never hardcoded.
resource "aws_s3_object" "config" {
  bucket        = data.aws_s3_bucket.dashboard.id
  key           = "config.js"
  content       = "window.SCANFLOW_API_URL = '${aws_apigatewayv2_api.main.api_endpoint}';\n"
  content_type  = "application/javascript"
  cache_control = "no-cache"
}
