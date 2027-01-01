import type { ReactNode } from "react";
import { A, Table } from "../components.js";
import { pullRequestUrl, when } from "../format.js";
import type { Waiting } from "../types.js";
import { EmptyState } from "../ui/kit.js";
import { Section } from "../ui/section.js";

/**
 * "Waiting on credentials" on the Contributors page, for owners (the access gate): open pull
 * requests turned away because their author hasn't stored a personal credential, who opened
 * each, and since when (`GET /api/contributors/waiting`).
 */

/** The PR's link on GitHub, or its name alone when it isn't a valid one. */
export function PullLink({ repo, number }: { repo: string; number: number }): ReactNode {
  const name = `${repo}#${number}`;
  const href = pullRequestUrl(repo, number);
  return href === undefined ? name : <A href={href}>{name}</A>;
}

/** The section, with why its list couldn't be loaded, or nothing for someone who isn't an owner. */
export function WaitingSection({
  data,
  loadError,
}: {
  data: Waiting | undefined;
  loadError: string | undefined;
}): ReactNode {
  const pulls = data?.scope === "owner" && data.available ? data.pulls : undefined;
  if (pulls === undefined && loadError === undefined) return undefined;
  const list =
    pulls === undefined || pulls.length === 0 ? (
      <EmptyState title="None" />
    ) : (
      <Table
        headings={["Pull request", "Author", "Waiting since"]}
        rows={pulls.map((pull) => [
          <PullLink repo={pull.repo} number={pull.number} />,
          pull.author,
          when(pull.since),
        ])}
      />
    );
  return (
    <Section
      title="Waiting on credentials"
      description="Open pull requests LGTMoose turned away because their author hasn't added their own credentials. Each has a comment saying how. Longest waiting first."
    >
      {loadError === undefined ? list : <p role="alert">{loadError}</p>}
    </Section>
  );
}
