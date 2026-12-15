---
"lgtmoose": patch
---

A destroy can delete the coworker's database and then fail. Running `lgtmoose destroy` again now names that database in the coworker line under "Kept:" and in the restore-point hint, because its final snapshot may be a newer restore point. It still doesn't touch or prompt about the database, which is gone.
