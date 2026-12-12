---
"lgtmoose": patch
---

Add the Part A foundation for per-tenant BYO model credentials (`NIC-1554`): RLS-enforced `tenant_byo_credentials` schema/migration, KMS-encrypted Secrets Manager storage, cross-account Bedrock STS `AssumeRole` leasing, credential broker BYO precedence/alerts with multi-tenant `BrokerFunction` DB/VPC wiring, and multi-tenant CDK IAM grants.
