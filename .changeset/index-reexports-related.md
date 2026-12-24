---
"lgtmoose": patch
---

A finding on authorization, tenant scoping, money or secrets can now close when its fix is in a file imported through an index file (`import { UserController } from "../controllers"`). Such a fix didn't count as related to the finding, so the finding stayed open after it was fixed (NIC-2202).
