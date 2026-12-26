import type { Judgement, Walkthrough } from "@lgtmoose/core";
import {
  batchOutputSchema,
  runKeys,
  withCategories,
  type BatchOutcome,
  type CategoryReader,
} from "@lgtmoose/pipeline";
import type { ArtifactStore } from "./ports.js";

function withoutUndefined<T extends object>(
  value: T,
): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}

/**
 * A judge batch's judgement from its output object: undefined when there's no output, it failed,
 * or it doesn't validate. The sandbox ran a model on a person's reply, so it's checked like any
 * model output.
 */
export async function readJudgement(
  store: ArtifactStore,
  runId: string,
  index: number,
): Promise<Judgement | undefined> {
  const text = await store.getText(runKeys(runId).batchOutput(index));
  if (text === undefined) return undefined;
  try {
    const parsed = batchOutputSchema.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.index === index ? parsed.data.judgement : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The walkthrough batch's walkthrough (NIC-1641) from its output object: undefined when there's
 * no output, it failed, it doesn't validate, or it can't be read. Advice for the summary, so
 * nothing about it fails a post.
 */
export async function readWalkthrough(
  store: ArtifactStore,
  runId: string,
  index: number,
): Promise<Walkthrough | undefined> {
  try {
    const text = await store.getText(runKeys(runId).batchOutput(index));
    if (text === undefined) return undefined;
    const parsed = batchOutputSchema.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.index === index ? parsed.data.walkthrough : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One batch's outcome from its output object. A missing object (the sandbox task failed or
 * never ran) is undefined; one that doesn't validate counts as a failed batch, never as a clean
 * one. The sandbox ran a model on PR content, so the output is checked like any model output.
 * `categoryOf` is that run's (`categoriesOf`): every step reads a finding's category alike.
 */
export async function readOutcome(
  store: ArtifactStore,
  runId: string,
  index: number,
  categoryOf: CategoryReader,
): Promise<BatchOutcome | undefined> {
  const text = await store.getText(runKeys(runId).batchOutput(index));
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { index, error: "the batch output isn't JSON", transcriptKeys: [] };
  }
  const parsed = batchOutputSchema.safeParse(json);
  if (!parsed.success || parsed.data.index !== index) {
    return { index, error: "the batch output doesn't match its schema", transcriptKeys: [] };
  }
  const { findings, notes, error, transcriptKeys, usage } = parsed.data;
  const outcome = {
    index,
    ...(findings === undefined ? {} : { findings }),
    ...(notes === undefined ? {} : { notes }),
    ...(error === undefined ? {} : { error }),
    transcriptKeys,
    ...(usage === undefined ? {} : { usage: withoutUndefined(usage) }),
  };
  return withCategories(outcome, categoryOf);
}
