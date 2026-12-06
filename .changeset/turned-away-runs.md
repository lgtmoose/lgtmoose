---
"lgtmoose": minor
---

Record a run that never reviewed because its gate said no as `turned_away`, with why, instead of `superseded` (NIC-1221). A run its trigger (`on_push: manual`, a label or command trigger, automatic reviews paused), the wait for CI or a spend cap turned away in the prepare step now says so: "turned away: waiting for a trigger", "turned away: waiting for CI" or "turned away: spend cap" on the dashboard's Review runs page and in `lgtmoose runs`. `superseded` is kept for runs something newer stopped, so run counts no longer look like churn. Migration 0033 adds the status and a `turned_away` reason column; existing runs are left as they are. Nothing that counts runs changes: a turned-away run counts as a superseded one did.
