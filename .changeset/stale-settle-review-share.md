---
"lgtmoose": patch
---

A run that never posts no longer lowers the average cost a review batch is estimated at when its PR author's own credentials paid for it. The reconciler settled such a run at nothing but still counted its batches in the 30-day average, so later runs reserved too little. It now settles the review batches' cost and count apart, only those the deployment paid for, as the post step does. Rows already settled keep their old figures, and leave the average after 30 days.
