---
"lgtmoose": patch
---

The VPC's S3 gateway endpoint now allows only the deployment's artifact bucket and ECR's image-layer bucket, so a sandbox or verify runner can't reach any other S3 bucket in the region through it. The endpoint moves from the Network stack to the Data stack: during the first deploy of this release, the sandbox subnets have no route to S3 for the minute or so between the Network stack's update and the Data stack's. Deploy while no reviews are running. A same-region S3 host listed in `extraEgressHosts` or `verify.hosts` is now refused as well, since the egress proxies reach S3 through the same endpoint.
