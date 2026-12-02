---
"lgtmoose": minor
---

A bootstrap from review history now reads whole review threads, including threads another AI reviewer or bot started. When someone with write access replied in a thread, the rest of it goes to the model as untrusted context, and their one explanation, with the comment it answers, can be enough for a pending learning. Bot text never teaches on its own, injected text is held out, and a bot reply that only quotes the repository's guideline files is skipped.
