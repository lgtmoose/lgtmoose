---
"lgtmoose": patch
---

The full review LGTMoose queues itself for a large pull request's approval no longer runs when the commit got a complete full review first, such as one someone asked for with `full review`. Before, it reviewed the commit again and posted a second review. It still runs when that review's approval was dismissed since. Such a run shows as "turned away: full review already done".
