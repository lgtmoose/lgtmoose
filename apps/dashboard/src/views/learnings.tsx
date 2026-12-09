import { Fragment, useState, type ReactNode } from "react";
import { SignedOut, api, errorText, post } from "../api.js";
import { PrLink, RouteLink, Table } from "../components.js";
import { count, LEARNING_STATUSES, learningRefusal, when, type LearningStatus } from "../format.js";
import { usePage } from "../page.js";
import type { Learning, LearningActivity } from "../types.js";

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

const STATUS_HEADINGS: Record<LearningStatus, string> = {
  pending: "Learnings waiting for approval",
  active: "Active learnings",
  retired: "Retired learnings",
};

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
}: {
  label: string;
  path: string;
  say: (message: string) => void;
  refusal: (code: number, error: string | undefined) => string;
  succeeded?: (code: number) => boolean;
}): ReactNode {
  const { reload } = usePage();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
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
            if (error instanceof SignedOut) {
              await reload();
              return;
            }
            say(errorText(error));
            setBusy(false);
          });
      }}
    >
      {label}
    </button>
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
    />
  );
  return (
    <span>
      {approve ? button("approve") : undefined} {button("reject")}{" "}
      <span role="status" className="muted">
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
  return <pre className="body">{learning.text}</pre>;
}

function From({ learning }: { learning: Learning }): ReactNode {
  return (
    <span>
      {`${learning.author} in `}
      <PrLink repo={learning.sourceRepo} number={learning.sourcePr} />
    </span>
  );
}

/** What LGTMoose learned lately (NIC-1081): new learnings, and ones a decline wasn't covered by. */
function Activity({ activity }: { activity: LearningActivity }): ReactNode {
  return (
    <>
      <h2>{`Learned in the last ${activity.days} days`}</h2>
      {activity.learned.length === 0 ? (
        <p className="muted">Nothing new.</p>
      ) : (
        <Table
          headings={["Learning", "Applies to", "Status", "From"]}
          rows={activity.learned.map((learning) => [
            <LearningText learning={learning} />,
            appliesTo(learning),
            learning.status,
            <From learning={learning} />,
          ])}
        />
      )}
      <h2>Learnings not followed</h2>
      <p className="muted">
        {`Active learnings that were in a review's prompt, yet a finding of their category was declined anyway, in the last ${activity.days} days. Sharpen the text with a new learning, or reject one that no longer holds.`}
      </p>
      {activity.notFollowed.length === 0 ? (
        <p className="muted">None.</p>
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
    </>
  );
}

/** Learnings by status, with approve and reject, and what was learned lately. */
export function Learnings({
  status,
  learnings,
  activity,
}: LearningsData & { status: LearningStatus }): ReactNode {
  return (
    <>
      <h1>{STATUS_HEADINGS[status]}</h1>
      <p>
        {LEARNING_STATUSES.map((each, index) => (
          <Fragment key={each}>
            {index === 0 ? undefined : " · "}
            {each === status ? (
              <strong>{each}</strong>
            ) : (
              <RouteLink route={{ page: "learnings", status: each }}>{each}</RouteLink>
            )}
          </Fragment>
        ))}
      </p>
      <p className="muted">
        Approving needs write access to the repository, or owning the organization for an org-wide
        learning, as GitHub said when you signed in. Rejecting retires a learning; its history
        stays.
      </p>
      {learnings.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <Table
          headings={[
            "Learning",
            "Applies to",
            "Kind",
            "From",
            "Used",
            status === "retired" ? "Retired" : "",
          ]}
          rows={learnings.map((learning) => [
            <LearningText learning={learning} />,
            appliesTo(learning),
            kindOf(learning),
            <From learning={learning} />,
            `${count(learning.hits)}${learning.lastUsedAt === undefined ? "" : `, last ${when(learning.lastUsedAt)}`}`,
            status === "retired" ? (
              when(learning.retiredAt)
            ) : (
              <LearningActions learning={learning} approve={status === "pending"} />
            ),
          ])}
        />
      )}
      <Activity activity={activity} />
    </>
  );
}
