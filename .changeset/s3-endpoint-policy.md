---
"lgtmoose": patch
---

The VPC's S3 gateway endpoint now allows only the deployment's artifact bucket and ECR's image-layer bucket, so a sandbox or verify runner can't reach any other S3 bucket in the region through it. The endpoint moves from the Network stack to the Data stack: during the first deploy of this release, the sandbox subnets have no route to S3 for the minute or so between the Network stack's update and the Data stack's. Deploy while no reviews are running. Requests through the egress proxies to a same-region S3 bucket other than the artifact bucket now fail with 403 AccessDenied, since the proxies run in the app subnets and reach S3 through the same endpoint; the config doesn't reject such a host in `extraEgressHosts` or `verify.hosts`.
