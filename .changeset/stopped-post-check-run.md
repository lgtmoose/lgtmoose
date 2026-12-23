---
"lgtmoose": patch
---

When a review run is stopped and its post step then fails after the review is posted, the commit's `LGTMoose` check run now ends with the result the review was posted with. Before, it showed the commit's earlier result, which could pass a required check over a new request for changes. If a newer run has already written its result on the commit, the check run of the stopped or failed run shows that result instead of its own.
