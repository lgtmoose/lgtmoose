---
"lgtmoose": minor
---

Reviews read `.claude/rules/**/*.md` and `.github/instructions/**/*.instructions.md` by default, after the other convention files, so the limits cut them first. `paths` and `applyTo` in a file's front matter limit it to matching files, as `globs` does. A `*.instructions.md` file with `excludeAgent: "code-review"` isn't read. A repository that sets `conventions` reads only the globs it lists.
