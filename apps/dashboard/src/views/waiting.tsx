import type { ReactNode } from "react";
import { A, Table } from "../components.js";
import { pullRequestUrl, when } from "../format.js";
import type { Waiting } from "../types.js";

/**
 * "Waiting on credentials" on the Contributors page, for owners (the access gate): open pull
 * requests turned away because their author hasn't stored a personal credential, who opened
 * each, and since when (`GET /api/contributors/waiting`).
 */

/** The PR's link on GitHub, or its name alone when it isn't a valid one. */
function PullLink({ repo, number }: { repo: string; number: number }): ReactNode {
  const name = `${repo}#${number}`;
  const href = pullRequestUrl(repo, number);
  return href === undefined ? name : <A href={href}>{name}</A>;
}

/** The section, or nothing for someone who isn't an owner. */
export function WaitingSection({ data }: { data: Waiting }): ReactNode {
  if (data.scope !== "owner" || !data.available) return undefined;
  return (
    <section>
      <h2>Waiting on credentials</h2>
      <p className="muted">
        Open pull requests LGTMoose turned away because their author hasn't added their own
        credentials. Each has a comment saying how. Longest waiting first.
      </p>
      {data.pulls.length === 0 ? (
        <p>None.</p>
      ) : (
        <Table
          headings={["Pull request", "Author", "Waiting since"]}
          rows={data.pulls.map((pull) => [
            <PullLink repo={pull.repo} number={pull.number} />,
            pull.author,
            when(pull.since),
          ])}
        />
      )}
    </section>
  );
}
