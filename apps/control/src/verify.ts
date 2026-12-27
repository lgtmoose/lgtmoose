import {
  PERSON_EVENT_BUDGET,
  personalChainForRole,
  personalProviders,
  sharedProviders,
  tierPrices,
  type ChainConfig,
} from "@lgtmoose/config";
import type { Finding, Verdict } from "@lgtmoose/core";
import {
  categoriesOf,
  batchInputSchema,
  outsideDiffCandidate,
  runKeys,
  verifierComments,
  type BatchInput,
  type BatchOutcome,
  type PreparedReview,
  type PullReader,
} from "@lgtmoose/pipeline";
import {
  VERIFIER_TIER,
  buildVerifierPrompt,
  codeExcerpt,
  directoryConventionsFor,
  scopedConventionsFor,
  hunkExcerpt,
  type CodeExcerpt,
  selectRulePacks,
  settleFindings,
  verifierRuns,
  verdictsForRun,
  verificationNotice,
} from "@lgtmoose/roles";
import { readOutcome } from "./outcomes.js";
import type { ControlDeps } from "./ports.js";
import {
  batchModel,
  capPersonalBatches,
  withExtraTries,
  readManifest,
  type PersonBatch,
  type PrepareSettings,
  type RunManifest,
} from "./prepare.js";
import { capsFor, otherTenantsUsd, planSpend, settleFactsOf, type PlannedBatch } from "./spend.js";

/**
 * The verifier step (NIC-1239). Review batches have finished, so their findings exist. This
 * plans one deep-tier run per blocking or should-fix finding, and groups nits, reserves what
 * still fits under the spend caps, and writes those batches. Post applies the verdicts: a
 * rejection drops the finding, a failure keeps it marked unverified, and a protected finding
 * is never dropped or lowered.
 */

/**
 * What the state machine maps over. `run` is false when there is nothing to dispatch. A batch
 * names `person` when the run waits on its author's credentials (`RunManifest.authorOnly`): it
 * runs on their personal chain only, and is skipped, its findings left unverified, when none of
 * their credentials comes free. Never on the shared providers.
 */
export interface VerifyOutput {
  run: boolean;
  batches: { index: number; person?: PersonBatch }[];
}

type Slot = NonNullable<RunManifest["verification"]>["slots"][number];

/** Where one new finding sits, in the order `verifierRuns` numbers them. */
function slotsOf(
  outcomes: readonly { index: number; findings?: Finding[] }[],
  carried: PreparedReview["carried"],
): { findings: Finding[]; slots: Slot[] } {
  const findings: Finding[] = [];
  const slots: Slot[] = [];
  for (const outcome of outcomes) {
    for (const [findingIndex, finding] of (outcome.findings ?? []).entries()) {
      findings.push(finding);
      slots.push({ id: `F${findings.length}`, findingIndex, batchIndex: outcome.index });
    }
  }
  carried.forEach((entry, carriedIndex) => {
    entry.findings.forEach((finding, findingIndex) => {
      findings.push(finding);
      slots.push({ id: `F${findings.length}`, findingIndex, carriedIndex });
    });
  });
  return { findings, slots };
}

function findingAt(
  slot: Slot,
  outcomes: readonly BatchOutcome[],
  carried: PreparedReview["carried"],
): Finding | undefined {
  if (slot.batchIndex !== undefined) {
    return outcomes.find((outcome) => outcome.index === slot.batchIndex)?.findings?.[
      slot.findingIndex
    ];
  }
  if (slot.carriedIndex === undefined) return undefined;
  return carried[slot.carriedIndex]?.findings[slot.findingIndex];
}

/**
 * Applies stored verifier verdicts to the run's new findings. A run with no verdicts (it
 * failed, timed out, or a cap kept it from starting) keeps its findings, marked unverified.
 * Returns the batches and carried findings to post, and the summary line.
 */
export function applyVerification(
  outcomes: readonly BatchOutcome[],
  carried: PreparedReview["carried"],
  verification: NonNullable<RunManifest["verification"]>,
  verdictsByRun: ReadonlyMap<number, readonly Verdict[] | undefined>,
  /**
   * The verifier runs recorded as having run out of their author's credentials
   * (`recordWaitedOnAuthor`). Any other run with no verdicts failed, and isn't counted here.
   */
  waitedOnAuthor: ReadonlySet<number> = new Set(),
): { outcomes: BatchOutcome[]; carried: PreparedReview["carried"]; notice: string } | undefined {
  const findings: Finding[] = [];
  for (const slot of verification.slots) {
    const finding = findingAt(slot, outcomes, carried);
    if (finding === undefined) return undefined;
    findings.push(finding);
  }
  const verdicts: Verdict[] = [];
  for (const run of verification.runs) {
    const got = verdictsByRun.get(run.index);
    if (got !== undefined) verdicts.push(...verdictsForRun(got, run.ids));
  }
  // `planVerification` leaves a finding out of every run only when a spend cap stopped its run.
  const planned = new Set(verification.runs.flatMap((run) => run.ids));
  const capped = new Set(
    verification.slots.map((slot) => slot.id).filter((id) => !planned.has(id)),
  );
  const settled = settleFindings(findings, verdicts, capped);
  const byBatch = new Map<number, Finding[]>();
  for (const outcome of outcomes) {
    if (outcome.findings !== undefined) byBatch.set(outcome.index, []);
  }
  const nextCarried = carried.map((entry) => ({ ...entry, findings: [] as Finding[] }));
  settled.findings.forEach((finding, index) => {
    if (finding === undefined) return;
    const slot = verification.slots[index];
    if (slot === undefined) return;
    if (slot.batchIndex !== undefined) byBatch.get(slot.batchIndex)?.push(finding);
    else if (slot.carriedIndex !== undefined)
      nextCarried[slot.carriedIndex]?.findings.push(finding);
  });
  const nextOutcomes = outcomes.map((outcome) => {
    const next = byBatch.get(outcome.index);
    return next === undefined ? outcome : { ...outcome, findings: next };
  });
  const cap =
    verification.skipped === 0
      ? ""
      : ` A spend cap kept ${verification.skipped === 1 ? "1 verifier run" : `${verification.skipped} verifier runs`} from starting.`;
  // Verifier runs that waited on the author's credentials and got none (never the shared ones).
  const waited = verification.runs.filter(
    (run) => verdictsByRun.get(run.index) === undefined && waitedOnAuthor.has(run.index),
  ).length;
  const skipped =
    waited === 0
      ? ""
      : ` ${waited === 1 ? "1 verifier run was" : `${waited} verifier runs were`} skipped: the author's own credentials were limited or unavailable.`;
  return {
    outcomes: nextOutcomes,
    carried: nextCarried,
    notice: `${verificationNotice(settled.stats)}${cap}${skipped}`,
  };
}

/**
 * The index after the highest one already used, so verifier batches follow the others. One
 * reserved for a batch prepare then left out counts too: the spend row still lists it.
 */
function nextIndex(manifest: RunManifest): number {
  const used = [
    ...manifest.review.jobs.map((job) => job.index),
    ...(manifest.judgements ?? []).map((judge) => judge.index),
    ...(manifest.tickets?.tickets ?? []).flatMap((ticket) =>
      ticket.index === undefined ? [] : [ticket.index],
    ),
    ...(manifest.checks?.index === undefined ? [] : [manifest.checks.index]),
    ...(manifest.explanations ?? []).flatMap((explain) =>
      explain.index === undefined ? [] : [explain.index],
    ),
    ...(manifest.recheck === undefined ? [] : [manifest.recheck.index]),
    ...(manifest.verifyPlan?.index === undefined ? [] : [manifest.verifyPlan.index]),
    ...(manifest.walkthrough === undefined ? [] : [manifest.walkthrough.index]),
    ...(manifest.authorBudgetLeftOut ?? []),
  ];
  return Math.max(-1, ...used) + 1;
}

/**
 * The verifier's batches' person: the run's (`authorOnly.person`), but under `whenLimited: "wait"`
 * (`stayWhenLimited`) on the one credential the verifier waits on, the first of the author's
 * stored providers (`authorOnly.stored`) in `roles.verifier`'s order, not the reviewer's.
 */
export function verifierPerson(
  authorOnly:
    | Pick<NonNullable<RunManifest["authorOnly"]>, "person" | "stored" | "furtherAccounts">
    | undefined,
  chain: ChainConfig | undefined,
): PersonBatch | undefined {
  const person = authorOnly?.person;
  const ids = authorOnly?.stored;
  if (person?.stayWhenLimited !== true || chain === undefined || ids === undefined) return person;
  const stored = personalProviders(chain).filter((p) => ids.includes(p.id));
  const [first] = personalChainForRole(chain, stored, "verifier");
  return first === undefined
    ? person
    : withExtraTries({ ...person, providers: [first.id] }, authorOnly?.furtherAccounts ?? {});
}

function outputOf(
  verification: NonNullable<RunManifest["verification"]>,
  manifest: Pick<RunManifest, "authorOnly">,
  chain: ChainConfig | undefined,
): VerifyOutput {
  const person = verifierPerson(manifest.authorOnly, chain);
  const batches = verification.runs.map((run) =>
    person === undefined ? { index: run.index } : { index: run.index, person },
  );
  return {
    run: verification.runs.length > 0,
    // The review batches spent part of the run's personal event budget; the verifier's batches
    // get what's left, so the whole run stays within the execution's history. Past it, a batch
    // tries once (`onePass`) or ends waiting on the author unrun (`exhausted`), never on the
    // shared providers. The same plan every time, so a retried step returns what it did.
    batches:
      person === undefined
        ? batches
        : capPersonalBatches(
            batches,
            manifest.authorOnly?.personalEventsLeft ?? PERSON_EVENT_BUDGET,
          ).batches,
  };
}

/**
 * The code around each finding that may be a broken use of a regenerated file in a file the PR
 * doesn't change (NIC-1767), from that file at head: the diff has no hunk for it (NIC-1777). A
 * file that can't be read gives no excerpt.
 */
async function outsideDiffExcerpts(
  deps: ControlDeps,
  manifest: RunManifest,
  findings: readonly Finding[],
): Promise<Map<Finding, CodeExcerpt>> {
  const excerpts = new Map<Finding, CodeExcerpt>();
  const prepared = manifest.review;
  const candidates = findings.filter(outsideDiffCandidate(prepared));
  if (candidates.length === 0) return excerpts;
  let reader: PullReader;
  try {
    reader = (await deps.github(manifest.installationId)).reader;
  } catch {
    return excerpts;
  }
  const texts = new Map<string, Promise<string | undefined>>();
  for (const finding of candidates) {
    let text = texts.get(finding.path);
    if (text === undefined) {
      text = Promise.resolve(
        reader.fileAt?.(prepared.target, prepared.pr.headSha, finding.path),
      ).catch(() => undefined);
      texts.set(finding.path, text);
    }
    const content = await text;
    if (content !== undefined) excerpts.set(finding, codeExcerpt(content.split("\n"), finding));
  }
  return excerpts;
}

/**
 * Plans the run's verifier batches and writes them. Repeating it (a retried step) returns the
 * plan it already wrote and reserves nothing more. No new findings: nothing to run.
 */
export async function planVerification(
  deps: ControlDeps,
  runId: string,
  settings: Pick<PrepareSettings, "model" | "providers" | "batchTimeoutMs" | "chain">,
): Promise<VerifyOutput> {
  const keys = runKeys(runId);
  const text = await deps.store.getText(keys.prepared);
  if (text === undefined) throw new Error(`Run ${runId} has no prepared review.`);
  const manifest = readManifest(text);
  if (manifest.verification !== undefined)
    return outputOf(manifest.verification, manifest, settings.chain);
  if (manifest.conversationOnly === true) return { run: false, batches: [] };
  // The verifier runs on the shared providers, or, for a run that waits on its author, on their
  // personal chain (`authorOnly.person`). A deployment with only personal providers has no
  // shared one: without the author's, there's nothing to run it on.
  if (
    manifest.authorOnly?.person === undefined &&
    settings.chain !== undefined &&
    sharedProviders(settings.chain).length === 0
  ) {
    return { run: false, batches: [] };
  }

  const prepared = manifest.review;
  const categoryOf = await categoriesOf(prepared);
  const read = await Promise.all(
    prepared.jobs
      .filter((job) => job.prompt !== undefined)
      .map(async (job) => ({
        index: job.index,
        outcome: await readOutcome(deps.store, runId, job.index, categoryOf),
      })),
  );
  const { findings, slots } = slotsOf(
    read.flatMap((entry) =>
      entry.outcome?.findings === undefined
        ? []
        : [{ index: entry.index, findings: entry.outcome.findings }],
    ),
    prepared.carried,
  );
  if (findings.length === 0) return { run: false, batches: [] };

  const runs = verifierRuns(findings);
  const first = nextIndex(manifest);
  const wanted: PlannedBatch[] = runs.map((_targets, index) => ({
    index: first + index,
    kind: "verify",
    tier: "deep",
  }));
  const target = prepared.target;
  const repo = `${target.owner}/${target.repo}`;
  let keep = new Set(wanted.map((batch) => batch.index));
  if (deps.spend !== undefined) {
    const spend = deps.spend;
    const prices = tierPrices(spend);
    const caps = capsFor(spend.budgets, await spend.tenantBudgets?.(), prepared.config.budgets);
    const now = new Date();
    const others = await otherTenantsUsd(spend.store, caps, now);
    const extended = await spend.store.extend(
      runId,
      { repo, prNumber: target.number },
      now,
      (snapshot, existing) => {
        if (existing?.settled === true) return undefined;
        const have = new Set((existing?.dispatched ?? []).map((batch) => batch.index));
        const fresh = wanted.filter((batch) => !have.has(batch.index));
        if (fresh.length === 0) return undefined;
        const today = now.toISOString().slice(0, 10);
        const plan = planSpend({
          caps,
          // This run's row is already in the snapshot, so `prDayRuns` counts the review the
          // verifier belongs to. The runs cap admits runs; it doesn't stop the rest of one
          // that was already admitted. A row from an earlier UTC day isn't in today's count.
          snapshot:
            existing !== undefined && existing.day === today
              ? { ...snapshot, prDayRuns: Math.max(0, snapshot.prDayRuns - 1) }
              : snapshot,
          otherTenantsUsd: others,
          override: manifest.liftPrCaps === true,
          wanted: fresh,
          prices,
          now,
        });
        const kept = fresh.filter((batch) => plan.keep.has(batch.index));
        if (kept.length === 0) return undefined;
        return {
          costUsd: plan.reserveUsd,
          batches: kept.length,
          dispatched: kept.map((batch) => ({ index: batch.index, tier: batch.tier })),
          ...(manifest.firstShared === undefined
            ? {}
            : {
                settleFacts: settleFactsOf(
                  { ...manifest, firstShared: manifest.firstShared },
                  wanted.map((batch) => batch.index),
                ),
              }),
        };
      },
    );
    if (extended.settled) return { run: false, batches: [] };
    const reserved = new Set(extended.dispatched.map((batch) => batch.index));
    keep = new Set(wanted.filter((batch) => reserved.has(batch.index)).map((batch) => batch.index));
  }

  const byPath = new Map(prepared.plan.files.map((planned) => [planned.file.path, planned.file]));
  const outside = await outsideDiffExcerpts(deps, manifest, findings);
  const selected = await selectRulePacks(prepared.config.rulepacks);
  // This step has no checkout, so the repository's own rules are the ones prepare read at the
  // PR's base. Undefined on a run prepared before they were stored.
  const { repoRules } = prepared;
  const rulePacks = [...selected.packs, ...(repoRules?.rulePacks ?? [])];
  const pr = {
    title: prepared.pr.title,
    body: prepared.pr.body,
    author: prepared.pr.author,
    baseRef: prepared.pr.baseRef,
    headRef: prepared.pr.headRef,
  };
  const comments = verifierComments(prepared);
  const files = prepared.plan.files.map((planned) => ({
    file: planned.file,
    depth: planned.depth,
  }));
  const verification: NonNullable<RunManifest["verification"]> = { runs: [], slots, skipped: 0 };
  for (const [offset, targets] of runs.entries()) {
    const index = first + offset;
    if (!keep.has(index)) {
      verification.skipped += 1;
      continue;
    }
    // The path is the model's, so only a file under review is looked up.
    const cited = targets.map((target) => target.finding.path).filter((path) => byPath.has(path));
    const prompt = buildVerifierPrompt({
      pr,
      comments,
      conventions: repoRules?.conventions,
      ...(repoRules === undefined
        ? {}
        : {
            directoryConventions: directoryConventionsFor(
              repoRules.directoryConventions,
              cited,
              repoRules.conventions,
            ),
            scopedConventions: scopedConventionsFor(repoRules.scopedConventions ?? [], cited),
            someScoped: (repoRules.scopedConventions ?? []).length > 0,
          }),
      rulePacks,
      files,
      targets: targets.map((target) => {
        const file = byPath.get(target.finding.path);
        const excerpt =
          file === undefined ? outside.get(target.finding) : hunkExcerpt(file, target.finding);
        return excerpt === undefined ? target : { ...target, excerpt };
      }),
    });
    const input: BatchInput = batchInputSchema.parse({
      version: 1,
      runId,
      index,
      prompt,
      role: "verifier",
      tier: VERIFIER_TIER,
      ...batchModel(settings),
      timeoutMs: settings.batchTimeoutMs,
    });
    await deps.store.putText(keys.batchInput(index), JSON.stringify(input));
    verification.runs.push({ index, ids: targets.map((target) => target.id) });
  }
  const written: RunManifest = { ...manifest, verification };
  await deps.store.putText(keys.prepared, JSON.stringify(written));
  deps.log("verifier planned", {
    runId,
    findings: findings.length,
    runs: verification.runs.length,
    skipped: verification.skipped,
    ...(written.authorOnly?.person === undefined ? {} : { onTheAuthors: true }),
  });
  return outputOf(verification, written, settings.chain);
}
