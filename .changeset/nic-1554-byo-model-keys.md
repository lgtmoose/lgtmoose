---
"lgtmoose": patch
---

Implement encrypted per-tenant BYO API key storage (KMS `EncryptionContext` + Secrets Manager tags), cross-account Bedrock STS `AssumeRole` leasing, credential broker BYO precedence with pool-charge/limit exemption and admin alert failure pause (`fallbackToPool`), and multi-tenant CDK IAM grants (`NIC-1554`).
