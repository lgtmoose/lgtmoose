---
"lgtmoose": patch
---

`lgtmoose verify env var set --value-stdin` refuses when stdin is a terminal, where a value typed in would show on screen, and says to pipe the value in or leave out `--value-stdin` to be asked for it without echo.
