---
"lgtmoose": patch
---

A run that only answers a reply or an `explain`, on a commit already reviewed with no files left to review, no longer counts toward `review.auto_pause_after`, so automatic reviews don't pause early. Such runs that already ran stop counting too. And on a review thread LGTMoose started where no finding can be linked, thanks, an emoji and other replies with nothing to answer no longer get the answer about how to decline the finding.
