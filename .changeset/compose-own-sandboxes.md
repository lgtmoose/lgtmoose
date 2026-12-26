---
"lgtmoose": patch
---

On docker compose, the runner no longer removes the sandboxes of its own running reviews. Its cleanup, once a minute, took them for a stopped runner's, so a review batch still running at that moment was lost: it moved to the next provider or failed. With a ChatGPT sign-in, a refresh made during that batch was lost too, and the provider then needed a new sign-in.
