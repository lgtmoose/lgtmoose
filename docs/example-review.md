# Example: a review's summary comment

**This is an example, not a real review.** It's the summary comment as LGTMoose's renderer (`packages/summary`) writes it for the made-up pull request in its own tests, with the ticket section left out: it only appears when a ticket provider is set up (see [Ticket coverage](tickets.md)). The usage line in **Run details** is made up too; a real review's says what its own run used ([Model usage](costs.md#model-usage)). The first line gives the decision, the open findings by severity and what the run covered. The table of changed files is collapsed under **Files**, so the open findings come first on a large pull request; click it to see each file. Run details (convention files left out, learnings applied, model usage) are collapsed at the end. A real review also posts inline comments on the lines its findings cite, a check run titled with the decision and the counts (here, "Changes requested: 3 open findings (1 blocking, 1 should fix, 1 nit)"), and a status label. Its review body starts with the same first line as the summary.

On a later push, an incremental review reads only the files whose change moved since the last reviewed commit, and says so. Its first line, and the line its Changes section starts with, read for example:

> **Approved** · no open findings · reviewed the changes since `abcdef123456` (2 of 42 files)
>
> Only the files whose changes moved since the last review (`abcdef123456`) are listed: 2 of 42 files the PR changes. Their whole change in the PR is +41 −3. This run didn't read the PR's other files again.

The full example:

> ## LGTMoose review
>
> **Changes requested** · 3 open findings (1 blocking, 1 should fix, 1 nit) · reviewed the whole PR (5 files)
>
> - **Label:** Requires Changes
> - 2 more findings past the per-batch limit, least severe first, weren't posted
>
> ### Walkthrough
>
> Fixes the total.
>
> Moves sum into src/math and updates the import.
>
> ### Changes
>
> 5 files changed, +246 −14.
>
> <details>
> <summary>Files</summary>
>
> | File                             | Status   | Lines   | Review                       |
> | -------------------------------- | -------- | ------- | ---------------------------- |
> | `package-lock.json`              | modified | +40 −12 | skipped (lockfile)           |
> | `src/app.ts`                     | modified | +3 −1   | imports only                 |
> | `src/sum.ts` → `src/math/sum.ts` | renamed  | +0 −0   | moved only                   |
> | `src/total.ts`                   | modified | +3 −1   | full review                  |
> | `vendor/lib/a.js`                | added    | +200 −0 | skipped (vendored, new code) |
>
> </details>
>
> ### Review status
>
> - **Commit:** `0123456789ab`
> - **Files reviewed:** 3 (1 full review, 1 imports only, 1 moved only)
> - **Files skipped:** 2 (1 lockfile, 1 vendored)
> - **New code, not reviewed:** 1 file added to vendored, build or generated paths
>   - `vendor/lib/a.js`
> - **Dependency changes to check:**
>   - `package-lock.json`
>     - 1 package resolves from evil.example.com, not a known registry (first at line 10)
> - **Rule pack problems** (check `rulepacks` in `.lgtmoose.yaml` and the files in `rules/`): 1 problem
>   - Unknown rule pack "typscript". The built-in packs are: generic, security.
>
> ### Open findings
>
> | Severity      | Where                | Finding                                   |
> | ------------- | -------------------- | ----------------------------------------- |
> | 🔴 Blocking   | `src/total.ts`:9     | `correctness` · Loop skips the last item  |
> | 🟠 Should fix | `src/total.ts`:10-12 | `correctness` · No test for an empty list |
> | 🔵 Nit        | `src/app.ts`:2       | `correctness` · Unused import             |
>
> <details>
> <summary>Run details</summary>
>
> - **Convention files left out** (over the file count or total size limit): 1 file
>   - `docs/agents/extra.md`
> - **Convention files skipped as copies** (same rules as a file the review read): 2 files
>   - `AGENTS.md`
>   - `CLAUDE.md`
>
> _Model usage, costs estimated at the configured tier prices: claude (48.2k in (41.0k cached), 3.1k out, est. \$0.19, billed by the vendor)_
>
> </details>

## An inline comment

Each inline comment on a finding leads with a header line: the severity's icon and label (🔴 Blocking, 🟠 Should fix or 🔵 Nit) and the finding's category. The title follows in bold on its own line, then the body, and a suggestion when the finding has one on an added or unchanged line. For the blocking finding above, with a body and a suggestion made up for this page, it reads:

> 🔴 **Blocking** · `correctness`
>
> **Loop skips the last item**
>
> The loop stops at `items.length - 1`, so the last item's price is never added.
>
> ```suggestion
>   for (let i = 0; i < items.length; i++) {
> ```

A finding that can't go on a line of the diff is listed in the review body the same way, after its `path:line`, but without a suggestion.
