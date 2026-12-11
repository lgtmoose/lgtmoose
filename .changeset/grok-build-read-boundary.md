---
"lgtmoose": patch
---

Grok Build reviews set the CLI's read boundary to the run's copy of the checkout, so the model can't read most files outside it, such as LGTMoose's own files or the rest of `/tmp`, where the CLI applies the boundary. A few system paths the CLI always allows stay readable (`/lib64`, `/nix/store`, `/nix/var/nix/profiles`). Before, a read was refused only under the denied system directories. The CLI applies the boundary only while its vendor's read-control feature flag is on for the account.
