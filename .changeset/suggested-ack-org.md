---
"lgtmoose": patch
---

On a deployment with several tenants, such as LGTMoose Cloud, the `lgtmoose findings ack` commands LGTMoose suggests now name the organization, `--org <login>`, so a copied one works: in `lgtmoose findings` (`md` and `text`), the dashboard's findings page and Copy for agent, and LGTMoose's own comments on pull requests. Other deployments' commands are unchanged. The CLI learns it from the dashboard's answer, so update both.
