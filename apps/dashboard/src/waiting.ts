import { el, table } from "./dom.js";
import { pullRequestUrl, when } from "./format.js";

/**
 * "Waiting on credentials" on the Contributors page, for owners (the access gate): open pull
 * requests turned away because their author hasn't stored a personal credential, who opened
 * each, and since when (`GET /api/contributors/waiting`).
 */

export interface Waiting {
  scope: "owner" | "self";
  available: boolean;
  pulls: { repo: string; number: number; author: string; since: string }[];
}

/** The PR's link on GitHub, or its name alone when it isn't a valid one. */
function link(repo: string, number: number): Node | string {
  const name = `${repo}#${number}`;
  const href = pullRequestUrl(repo, number);
  return href === undefined ? name : el("a", { href }, name);
}

/** The section, or nothing for someone who isn't an owner. */
export function waitingSection(data: Waiting): HTMLElement | undefined {
  if (data.scope !== "owner" || !data.available) return undefined;
  return el(
    "section",
    {},
    el("h2", {}, "Waiting on credentials"),
    el(
      "p",
      { class: "muted" },
      "Open pull requests LGTMoose turned away because their author hasn't added their own credentials. Each has a comment saying how. Longest waiting first.",
    ),
    data.pulls.length === 0
      ? el("p", {}, "None.")
      : table(
          ["Pull request", "Author", "Waiting since"],
          data.pulls.map((pull) => [link(pull.repo, pull.number), pull.author, when(pull.since)]),
        ),
  );
}
