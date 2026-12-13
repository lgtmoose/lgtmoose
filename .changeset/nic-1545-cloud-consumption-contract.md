---
"lgtmoose": patch
---

Expose the `@lgtmoose/cdk` public entrypoint (`dist/index.js` and `.d.ts`), add optional `env` and `crossRegionReferences` to `BuildAppOptions` (auto-enabling `crossRegionReferences` on `DashboardStack` when `dashboardDomain` is set), wire `queueRefreshHandler` through `LgtmooseAssetOverrides`, and document the pinned git tag / tarball consumption contract for `lgtmoose/cloud`.
