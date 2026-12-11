---
"lgtmoose": patch
---

Codex usage no longer counts cached input twice (NIC-1538). Codex reports `input_tokens` including its cached tokens, so the cost estimate and the summary's usage line charged and showed them twice. Codex input now excludes the cached part, as the other harnesses report it.
