---
"lgtmoose": minor
---

Verify runs: when the runner completes a run, each failed scenario is recorded as an open verify finding, a passed scenario closes the PR's open finding for it, and the run is settled. It's failed when a scenario failed, passed when every scenario passed, and blocked when a scenario couldn't run or none ran. When a workflow step failed after the runner completed, its error is kept as the run's reason. The run's pull request comment isn't posted yet. Runs that an earlier version left running stay running.
