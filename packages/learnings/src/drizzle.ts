import {
  DEFAULT_TENANT_ID,
  assertTenantId,
  learningEvents,
  learnings,
  withTenant,
  type Database,
} from "@lgtmoose/db";
import {
  and,
  asc,
  cosineDistance,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { toCheckedPermission } from "./policy.js";
import {
  SYSTEM_ACTOR,
  type Learning,
  type LearningEvent,
  type LearningStore,
  type NewLearningEvent,
} from "./store.js";

// Every column but the embedding, which only `nearest` needs: 1024 floats a row add up.
const rowColumns = Object.fromEntries(
  Object.entries(getTableColumns(learnings)).filter(([name]) => name !== "embedding"),
) as Omit<ReturnType<typeof getTableColumns<typeof learnings>>, "embedding">;

type Row = Omit<typeof learnings.$inferSelect, "embedding">;

function toLearning(row: Row): Learning {
  return {
    id: row.id,
    org: row.org,
    repo: row.repo ?? undefined,
    pathGlob: row.pathGlob ?? undefined,
    kind: row.kind,
    category: row.category ?? undefined,
    text: row.text,
    status: row.status,
    // Every learning this package stores has one; older rows fall back to their repo.
    sourceRepo: row.sourceRepo ?? row.repo ?? row.org,
    sourcePr: row.sourcePr ?? undefined,
    sourceCommentId: row.sourceCommentId ?? undefined,
    ...(row.patternKey === null ? {} : { patternKey: row.patternKey }),
    author: row.author,
    authorPermission: toCheckedPermission(row.authorPermission),
    createdAt: row.createdAt,
    retiredAt: row.retiredAt ?? undefined,
    hits: row.hits,
    lastUsedAt: row.lastUsedAt ?? undefined,
  };
}

function eventRows(tenantId: string, learningId: string, events: readonly NewLearningEvent[]) {
  return events.map((event) => ({
    tenantId,
    learningId,
    type: event.type,
    actor: event.actor,
    actorPermission: event.actorPermission,
    githubCommentId: event.githubCommentId ?? null,
    findingId: event.findingId ?? null,
  }));
}

/** `LearningStore` on Postgres (`learnings`, `learning_events`). */
export function drizzleLearningStore(
  db: Database,
  now: () => Date = () => new Date(),
  tenantId: string = DEFAULT_TENANT_ID,
): LearningStore {
  assertTenantId(tenantId);
  return {
    async insert(learning, events) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .insert(learnings)
          .values({
            tenantId,
            org: learning.org,
            repo: learning.repo ?? null,
            pathGlob: learning.pathGlob ?? null,
            kind: learning.kind,
            category: learning.category ?? null,
            text: learning.text,
            status: learning.status,
            sourceRepo: learning.sourceRepo,
            sourcePr: learning.sourcePr ?? null,
            sourceCommentId: learning.sourceCommentId ?? null,
            patternKey: learning.patternKey ?? null,
            author: learning.author,
            authorPermission: learning.authorPermission,
          })
          .onConflictDoNothing({
            target: [learnings.tenantId, learnings.sourceRepo, learnings.sourceCommentId],
          })
          .returning(rowColumns);
        if (row === undefined) {
          const [existing] = await tx
            .select(rowColumns)
            .from(learnings)
            .where(
              and(
                eq(learnings.tenantId, tenantId),
                eq(learnings.sourceRepo, learning.sourceRepo),
                eq(learnings.sourceCommentId, learning.sourceCommentId ?? -1),
              ),
            );
          if (existing === undefined) throw new Error("A conflicting learning vanished.");
          return { learning: toLearning(existing), created: false };
        }
        if (events.length > 0) {
          await tx.insert(learningEvents).values(eventRows(tenantId, row.id, events));
        }
        return { learning: toLearning(row), created: true };
      });
    },
    async get(id) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select(rowColumns)
          .from(learnings)
          .where(and(eq(learnings.tenantId, tenantId), eq(learnings.id, id)));
        return row === undefined ? undefined : toLearning(row);
      });
    },
    async transition(id, from, to, event) {
      return withTenant(db, tenantId, async (tx) => {
        const at = now();
        const [row] = await tx
          .update(learnings)
          .set({ status: to, updatedAt: at, ...(to === "retired" ? { retiredAt: at } : {}) })
          .where(
            and(
              eq(learnings.tenantId, tenantId),
              eq(learnings.id, id),
              inArray(learnings.status, [...from]),
            ),
          )
          .returning(rowColumns);
        if (row === undefined) return undefined;
        await tx.insert(learningEvents).values(eventRows(tenantId, id, [event]));
        return toLearning(row);
      });
    },
    async list({ org, repo, status }) {
      const where: SQL[] = [eq(learnings.tenantId, tenantId), eq(learnings.org, org)];
      if (repo !== undefined) {
        const either = or(eq(learnings.repo, repo), isNull(learnings.repo));
        if (either !== undefined) where.push(either);
      }
      if (status !== undefined) where.push(eq(learnings.status, status));
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select(rowColumns)
          .from(learnings)
          .where(and(...where))
          .orderBy(desc(learnings.createdAt), desc(learnings.id));
        return rows.map(toLearning);
      });
    },
    async countPending(org, author, except) {
      const where: SQL[] = [
        eq(learnings.tenantId, tenantId),
        eq(learnings.org, org),
        eq(learnings.status, "pending"),
        sql`lower(${learnings.author}) = lower(${author})`,
      ];
      if (except !== undefined) {
        where.push(
          sql`not (${learnings.sourceRepo} = ${except.sourceRepo} and ${learnings.sourceCommentId} is not distinct from ${except.sourceCommentId})`,
        );
      }
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(learnings)
          .where(and(...where));
        return row?.count ?? 0;
      });
    },
    async events(learningId) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(learningEvents)
          .where(
            and(eq(learningEvents.tenantId, tenantId), eq(learningEvents.learningId, learningId)),
          )
          .orderBy(asc(learningEvents.seq));
        return rows.map((row): LearningEvent => ({
          learningId: row.learningId,
          type: row.type,
          actor: row.actor,
          actorPermission: toCheckedPermission(row.actorPermission),
          githubCommentId: row.githubCommentId ?? undefined,
          ...(row.findingId === null ? {} : { findingId: row.findingId }),
          createdAt: row.createdAt,
        }));
      });
    },
    async recordOutcome(ids, outcome, at) {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return;
      await withTenant(db, tenantId, async (tx) => {
        // Not retired, and without this outcome for this finding yet: a retried post adds none.
        const fresh = await tx
          .select({ id: learnings.id })
          .from(learnings)
          .where(
            and(
              eq(learnings.tenantId, tenantId),
              inArray(learnings.id, unique),
              ne(learnings.status, "retired"),
              sql`not exists (select 1 from ${learningEvents} e where e.tenant_id = ${tenantId} and e.learning_id = ${learnings.id} and e.type = ${outcome.type} and e.finding_id = ${outcome.findingId})`,
            ),
          )
          .for("update");
        const targets = fresh.map((row) => row.id);
        if (targets.length === 0) return;
        if (outcome.type === "reinforced") {
          await tx
            .update(learnings)
            .set({ hits: sql`${learnings.hits} + 1`, lastUsedAt: at })
            .where(and(eq(learnings.tenantId, tenantId), inArray(learnings.id, targets)));
        }
        await tx.insert(learningEvents).values(
          targets.map((learningId) => ({
            tenantId,
            learningId,
            type: outcome.type,
            actor: SYSTEM_ACTOR,
            actorPermission: "system",
            githubCommentId: outcome.githubCommentId ?? null,
            findingId: outcome.findingId,
          })),
        );
      });
    },
    async notFollowedSince(org, since) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({ id: learningEvents.learningId, count: sql<number>`count(*)::int` })
          .from(learningEvents)
          .innerJoin(learnings, eq(learnings.id, learningEvents.learningId))
          .where(
            and(
              eq(learningEvents.tenantId, tenantId),
              eq(learnings.tenantId, tenantId),
              eq(learnings.org, org),
              eq(learningEvents.type, "not_followed"),
              sql`${learningEvents.createdAt} >= ${since.toISOString()}::timestamptz`,
            ),
          )
          .groupBy(learningEvents.learningId);
        return new Map(rows.map((row) => [row.id, row.count]));
      });
    },
    async patterned(repo) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select(rowColumns)
          .from(learnings)
          .where(
            and(
              eq(learnings.tenantId, tenantId),
              eq(learnings.repo, repo),
              isNotNull(learnings.patternKey),
              ne(learnings.status, "retired"),
            ),
          )
          .orderBy(desc(learnings.createdAt), desc(learnings.id));
        return rows.map(toLearning);
      });
    },
    async missingEmbeddings(ids, model) {
      if (ids.length === 0) return [];
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({ id: learnings.id })
          .from(learnings)
          .where(
            and(
              eq(learnings.tenantId, tenantId),
              inArray(learnings.id, [...ids]),
              or(
                isNull(learnings.embedding),
                isNull(learnings.embeddingModel),
                ne(learnings.embeddingModel, model),
              ),
            ),
          );
        const missing = new Set(rows.map((row) => row.id));
        return ids.filter((id) => missing.has(id));
      });
    },
    async setEmbedding(id, model, embedding) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(learnings)
          .set({ embedding: [...embedding], embeddingModel: model })
          .where(and(eq(learnings.tenantId, tenantId), eq(learnings.id, id)));
      });
    },
    async nearest(ids, model, embedding, limit) {
      if (ids.length === 0 || limit <= 0) return [];
      // `+ 0` keeps the HNSW index (`learnings_embedding_idx`) out of this query. An index scan
      // takes a fixed number of candidates from every tenant and repository, then filters, so it
      // can miss learnings in `ids`. Ranking only the rows `ids` selects is exact.
      const distance = sql`(${cosineDistance(learnings.embedding, [...embedding])}) + 0`;
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({ id: learnings.id })
          .from(learnings)
          .where(
            and(
              eq(learnings.tenantId, tenantId),
              inArray(learnings.id, [...ids]),
              isNotNull(learnings.embedding),
              eq(learnings.embeddingModel, model),
            ),
          )
          .orderBy(distance, asc(learnings.id))
          .limit(limit);
        return rows.map((row) => row.id);
      });
    },
    async recordUse(ids, at) {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return;
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(learnings)
          .set({ hits: sql`${learnings.hits} + 1`, lastUsedAt: at })
          .where(and(eq(learnings.tenantId, tenantId), inArray(learnings.id, unique)));
      });
    },
    async unusedSince(before, limit) {
      const since = sql`coalesce(${learnings.lastUsedAt}, ${learnings.createdAt})`;
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select(rowColumns)
          .from(learnings)
          .where(
            and(
              eq(learnings.tenantId, tenantId),
              eq(learnings.status, "active"),
              sql`${since} < ${before.toISOString()}::timestamptz`,
            ),
          )
          .orderBy(since, asc(learnings.id))
          .limit(limit);
        return rows.map(toLearning);
      });
    },
  };
}
