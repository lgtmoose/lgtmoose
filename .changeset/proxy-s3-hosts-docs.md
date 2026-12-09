---
"lgtmoose": patch
---

The docs for `extraEgressHosts` and `verify.hosts` now warn that a same-region S3 bucket host listed there doesn't work on AWS: requests through the egress proxy to a same-region S3 bucket fail with 403 AccessDenied, because the proxy reaches S3 through the VPC's gateway endpoint, which allows only the deployment's artifact bucket and reads of ECR's image-layer bucket. The config doesn't reject such a host.
