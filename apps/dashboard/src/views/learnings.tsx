import { DASHBOARD_LIST_LIMITS } from "@lgtmoose/config/browser";
import { useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { api, post } from "../api.js";
import { PrLink, RouteLink, Table } from "../components.js";
import {
  count,
  LEARNING_STATUSES,
  learningRefusal,
  routeTitle,
  type LearningStatus,
} from "../format.js";
import { useChangeFailed, usePage } from "../page.js";
import type { Learning, LearningActivity } from "../types.js";
import { Badge, Button, EmptyState, PageHeader } from "../ui/kit.js";
import { Section } from "../ui/section.js";
import { Ago, List, type Column, type Filter } from "./list.js";

export interface LearningsData {
  learnings: Learning[];
  activity: LearningActivity;
}

export async function loadLearnings(status: LearningStatus): Promise<LearningsData> {
  const [{ learnings }, activity] = await Promise.all([
    api<{ learnings: Learning[] }>(`/api/learnings?status=${encodeURIComponent(status)}`),
    api<LearningActivity>("/api/learnings/activity"),
  ]);
  return { learnings, activity };
}

/**
 * A button that POSTs `path`, then loads the page again, or says why not in `say` (`refusal`
 * words the API's answer).
 */
export function PostButton({
  label,
  path,
  say,
  refusal,
  succeeded = (code) => code === 200,
  variant = "secondary",
}: {
  label: string;
  path: string;
  say: (message: string) => void;
  refusal: (code: number, error: string | undefined) => string;
  succeeded?: (code: number) => boolean;
  variant?: "primary" | "secondary" | "danger";
}): ReactNode {
  const { reload } = usePage();
  const changeFailed = useChangeFailed();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      variant={variant}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void post(path)
          .then(async ({ status: code, body }) => {
            if (succeeded(code)) {
              await reload();
              return;
            }
            say(refusal(code, typeof body.error === "string" ? body.error : undefined));
            setBusy(false);
          })
          .catch(async (error: unknown) => {
            await changeFailed(error, say);
            setBusy(false);
          });
      }}
    >
      {label}
    </Button>
  );
}

/** Approve (unless `approve` is false) and reject (retire) one learning, with what went wrong. */
export function LearningActions({
  learning,
  approve,
}: {
  learning: Learning;
  approve: boolean;
}): ReactNode {
  const [message, setMessage] = useState("");
  const button = (action: "approve" | "reject") => (
    <PostButton
      label={action === "approve" ? "Approve" : "Reject"}
      path={`/api/learnings/${encodeURIComponent(learning.id)}/${action}`}
      say={setMessage}
      refusal={learningRefusal}
      variant={action === "approve" ? "primary" : "secondary"}
    />
  );
  return (
    <span className="row-actions">
      {approve ? button("approve") : undefined}
      {button("reject")}
      <span role="status" className="row-actions__status">
        {message}
      </span>
    </span>
  );
}

/** Where a learning applies: its repository, or its organization, and its scope. */
export function appliesTo(learning: Learning): string {
  return `${learning.repo ?? learning.org} (${learning.scope})`;
}

/** A learning's kind, and its category when it has one. */
export function kindOf(learning: Learning): string {
  return learning.category === undefined ? learning.kind : `${learning.kind}, ${learning.category}`;
}

/** A learning's text. Untrusted: always a text node, preformatted so nothing is reflowed into markup. */
export function LearningText({ learning }: { learning: Learning }): ReactNode {
  return <pre className="body learning-text">{learning.text}</pre>;
}

function From({ learning }: { learning: Learning }): ReactNode {
  return (
    <span>
      {`${learning.author} in `}
      <PrLink repo={learning.sourceRepo} number={learning.sourcePr} />
    </span>
  );
}

/** How a learning's status shows: waiting for approval stands out, active is the brand's. */
const STATUS_TONES: Record<LearningStatus, "neutral" | "accent" | "warning"> = {
  pending: "warning",
  active: "accent",
  retired: "neutral",
};

/** What LGTMoose learned lately (NIC-1081): new learnings, and ones a decline wasn't covered by. */
function Activity({ activity }: { activity: LearningActivity }): ReactNode {
  return (
    <>
      <Section title={`Learned in the last ${activity.days} days`}>
        {activity.learned.length === 0 ? (
          <EmptyState title="Nothing new" />
        ) : (
          <Table
            headings={["Learning", "Applies to", "Status", "From"]}
            rows={activity.learned.map((learning) => [
              <LearningText learning={learning} />,
              appliesTo(learning),
              <Badge tone={STATUS_TONES[learning.status]}>{learning.status}</Badge>,
              <From learning={learning} />,
            ])}
          />
        )}
      </Section>
      <Section
        title="Learnings not followed"
        description={`Active learnings that were in a review's prompt, yet a finding of their category was declined anyway, in the last ${activity.days} days. Sharpen the text with a new learning, or reject one that no longer holds.`}
      >
        {activity.notFollowed.length === 0 ? (
          <EmptyState title="None" />
        ) : (
          <Table
            headings={["Learning", "Applies to", "Not followed"]}
            rows={activity.notFollowed.map((learning) => [
              <LearningText learning={learning} />,
              appliesTo(learning),
              count(learning.notFollowed),
            ])}
          />
        )}
      </Section>
    </>
  );
}

/** What someone decided on this page: the learning as the API then had it, or why it refused. */
interface Decision {
  busy?: boolean;
  refused?: string;
  learning?: Learning;
  /** It had been decided already, so nothing was changed. */
  already?: boolean;
}

/** Said only once the API has answered. */
function decisionText(learning: Learning, already: boolean): string {
  if (already) return `Already ${learning.status}`;
  return learning.status === "active" ? "Approved" : "Rejected";
}

/**
 * Decides learnings where they are: a row stays and says what was decided, so the next one is
 * where it was, and another decision in flight isn't lost. The keyboard goes on to the next
 * learning to decide: to its text, not its button, which a key held down would press. After a
 * click, or once the person has scrolled on, the focus stays at the row and nothing scrolls.
 */
function useDecisions() {
  const changeFailed = useChangeFailed();
  const [decisions, setDecisions] = useState<ReadonlyMap<string, Decision>>(new Map());
  const sent = useRef<{ id: string; button: HTMLElement; scrollY: number | undefined }>(undefined);
  useLayoutEffect(() => {
    if (sent.current === undefined) return;
    const { id, button, scrollY } = sent.current;
    const decision = decisions.get(id);
    if (decision === undefined || decision.busy === true) return;
    sent.current = undefined;
    // Only if the button that was pressed took the keyboard with it.
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const stay = scrollY !== window.scrollY;
    if (decision.learning === undefined) {
      button.focus({ preventScroll: stay });
      return;
    }
    const texts = [...document.querySelectorAll<HTMLElement>("[data-learning]")];
    const at = texts.findIndex((text) => text.dataset.learning === id);
    const next = [...texts.slice(at + 1), ...texts.slice(0, Math.max(at, 0))].find(
      (text) => text.dataset.undecided === "true",
    );
    (stay ? texts[at] : (next ?? texts[at]))?.focus({ preventScroll: stay });
  }, [decisions]);

  const decide = async (
    id: string,
    action: "approve" | "reject",
    { currentTarget, detail }: MouseEvent<HTMLButtonElement>,
  ): Promise<void> => {
    const say = (decision: Decision) => setDecisions((now) => new Map(now).set(id, decision));
    // A key's click has no count.
    sent.current = {
      id,
      button: currentTarget,
      scrollY: detail === 0 ? window.scrollY : undefined,
    };
    say({ busy: true });
    try {
      const { status: code, body } = await post(
        `/api/learnings/${encodeURIComponent(id)}/${action}`,
      );
      const learning = body.learning as Learning | undefined;
      if (code === 200 && learning !== undefined) {
        say({ learning, already: body.outcome === "unchanged" });
        return;
      }
      const error = typeof body.error === "string" ? body.error : undefined;
      // Without the learning, it was deleted meanwhile.
      say({ refused: learningRefusal(code === 200 ? 404 : code, error) });
    } catch (error) {
      await changeFailed(error, (why) => {
        const refused = `The dashboard didn't answer (${why}), so the change may or may not have been made.`;
        say({ refused });
      });
    }
  };
  return { decisions, decide };
}

/** Approve and reject for a row, or what was decided. */
function Decide({
  approve,
  decision: { busy = false, refused, learning, already = false },
  onDecide,
}: {
  approve: boolean;
  decision: Decision;
  onDecide: (action: "approve" | "reject", click: MouseEvent<HTMLButtonElement>) => void;
}): ReactNode {
  return (
    <div className="decide">
      {learning === undefined ? (
        <span className="row-actions">
          {approve ? (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={(click) => onDecide("approve", click)}
            >
              Approve
            </Button>
          ) : undefined}
          <Button size="sm" disabled={busy} onClick={(click) => onDecide("reject", click)}>
            Reject
          </Button>
        </span>
      ) : undefined}
      <span role="status">
        {learning === undefined ? (
          refused
        ) : (
          <Badge tone={STATUS_TONES[learning.status]}>{decisionText(learning, already)}</Badge>
        )}
      </span>
    </div>
  );
}

/** The repository a learning is for, or the organization when it's for all of it. */
const placeOf = ({ repo, org }: Learning): string => repo ?? org;

const choices = (values: readonly string[], label = (value: string): string => value) =>
  [...new Set(values)]
    .sort((a, b) => a.localeCompare(b))
    .map((value) => ({ value, label: label(value) }));

/** The choices are the ones the list has. */
function filtersOf(learnings: readonly Learning[]): Filter<Learning>[] {
  return [
    {
      key: "repo",
      label: "Repository",
      all: "All repositories",
      options: choices(learnings.map(placeOf), (place) =>
        place.includes("/") ? place : `${place} (organization)`,
      ),
      matches: (learning, value) => placeOf(learning) === value,
    },
    {
      key: "kind",
      label: "Kind",
      all: "All kinds",
      options: choices(learnings.map(({ kind }) => kind)),
      matches: ({ kind }, value) => kind === value,
    },
  ];
}

const SEARCH = {
  label: "Search learnings",
  text: (learning: Learning) =>
    [learning.text, placeOf(learning), kindOf(learning), learning.author].join(" "),
};

function columnsOf(
  status: LearningStatus,
  decisions: ReadonlyMap<string, Decision>,
  decide: ReturnType<typeof useDecisions>["decide"],
): Column<Learning>[] {
  return [
    {
      key: "learning",
      heading: "Learning",
      cell: (learning) => (
        <div
          tabIndex={-1}
          data-learning={learning.id}
          data-undecided={decisions.get(learning.id)?.learning === undefined}
        >
          <LearningText learning={learning} />
        </div>
      ),
    },
    { key: "applies", heading: "Applies to", cell: appliesTo, sortBy: appliesTo },
    { key: "kind", heading: "Kind", cell: kindOf, sortBy: kindOf },
    {
      key: "proposed",
      heading: "Proposed",
      sortBy: ({ createdAt }) => createdAt,
      descending: true,
      cell: (learning) => (
        <div className="proposed-cell">
          <Ago iso={learning.createdAt} />
          <From learning={learning} />
        </div>
      ),
    },
    {
      key: "used",
      heading: "Used",
      sortBy: ({ hits }) => hits,
      descending: true,
      cell: ({ hits, lastUsedAt }) =>
        lastUsedAt === undefined ? (
          count(hits)
        ) : (
          <>
            {`${count(hits)}, last `}
            <Ago iso={lastUsedAt} />
          </>
        ),
    },
    status === "retired"
      ? {
          key: "retired",
          heading: "Retired",
          sortBy: ({ retiredAt }) => retiredAt,
          descending: true,
          cell: ({ retiredAt }) => <Ago iso={retiredAt} />,
        }
      : {
          key: "decide",
          heading: "Decision",
          cell: ({ id }) => (
            <Decide
              approve={status === "pending"}
              decision={decisions.get(id) ?? {}}
              onDecide={(action, click) => void decide(id, action, click)}
            />
          ),
        },
  ];
}

/** Learnings by status, to approve and reject where they are, and what was learned lately. */
export function Learnings({
  status,
  learnings,
  activity,
}: LearningsData & { status: LearningStatus }): ReactNode {
  const { decisions, decide } = useDecisions();
  const decided = [...decisions.values()].filter(({ learning }) => learning !== undefined).length;
  // What's below was loaded before the decisions made here.
  const statusNow = ({ id, status: loaded }: Learning): LearningStatus =>
    decisions.get(id)?.learning?.status ?? loaded;
  return (
    <>
      <PageHeader
        title={routeTitle({ page: "learnings", status }) ?? ""}
        description="Approving needs write access to the repository, or owning the organization for an org-wide learning, as GitHub said when you signed in. Rejecting retires a learning; its history stays."
      />
      <nav className="segmented" aria-label="Learning status">
        {LEARNING_STATUSES.map((each) =>
          each === status ? (
            <span key={each} className="segmented__item" aria-current="page">
              {each}
            </span>
          ) : (
            <RouteLink key={each} route={{ page: "learnings", status: each }}>
              {each}
            </RouteLink>
          ),
        )}
      </nav>
      <List
        noun="learning"
        rows={learnings}
        limit={DASHBOARD_LIST_LIMITS.learnings}
        kept="newest"
        filters={filtersOf(learnings)}
        search={SEARCH}
        columns={columnsOf(status, decisions, decide)}
        defaultSort="-proposed"
        empty={`No ${status} learnings.`}
        note={decided === 0 ? undefined : `${count(decided)} decided`}
      />
      <Activity
        activity={{
          ...activity,
          learned: activity.learned.map((one) => ({ ...one, status: statusNow(one) })),
          notFollowed: activity.notFollowed.filter((one) => statusNow(one) !== "retired"),
        }}
      />
    </>
  );
}
