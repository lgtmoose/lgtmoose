---
"lgtmoose": patch
---

On AWS, browsers now check for a new version of the dashboard's files each time they load it (`Cache-Control: no-cache`), as they already did under docker compose. Before, a browser could keep an old script for days after a deploy and run it with the new page. An unchanged file isn't downloaded again, and CloudFront still caches the files between deploys.
