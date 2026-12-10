---
"lgtmoose": patch
---

A review batch whose model answered without opening any of its changed files now gets one more turn in the same session before it fails as `shallow`. The turn names the files and asks the model to read them, check the callers of any changed contract and answer again. If the model then reads one of them, its new answer is used.
