import { MAX_PR_NUMBER, REPO, routePath } from "../format.js";
import type { IconName } from "./icons.js";
import type { NavGroup } from "./nav.js";

/** One place Go to can open: always a page of the dashboard. */
export interface Place {
  key: string;
  label: string;
  href: string;
  icon: IconName;
}

export interface PlaceGroup {
  label: string;
  places: Place[];
  /** How many more match than are listed. */
  more: number;
}

type PullRequestName = { repo: string; number: number };

/** What Go to searches besides the menu; undefined until it has loaded. */
export interface Searched {
  repos: readonly string[];
  /** The pull requests of the latest runs, newest first. */
  pulls: readonly PullRequestName[];
}

/** How many a group lists. */
const SHOWN = 8;

const PULL_LINK =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d{1,10})(?:[/?#]\S*)?$/i;
/** "418", "#418", "storefront 418" or "acme/storefront#418". */
const NUMBERED = /^(?:(.*?\S)(?:\s*#\s*|\s+))?#?(\d{1,10})$/;

const wordsOf = (text: string): string[] => text.toLowerCase().split(/\s+/).filter(Boolean);

/** Those whose name has every word; the ones it starts with, whole or after the owner, first. */
function matching<T>(all: readonly T[], words: readonly string[], nameOf: (one: T) => string): T[] {
  const first = words[0] ?? "";
  const starts = (one: T) => {
    const name = nameOf(one).toLowerCase();
    return name.startsWith(first) || name.includes(`/${first}`) ? 0 : 1;
  };
  return all
    .filter((one) => words.every((word) => nameOf(one).toLowerCase().includes(word)))
    .toSorted((a, b) => starts(a) - starts(b));
}

/** The pull requests the text names, or none. */
function pullsNamed(
  text: string,
  searched: Searched | undefined,
  current: string | undefined,
): PullRequestName[] {
  const [, linked, linkedNumber] = PULL_LINK.exec(text) ?? [];
  const [, name, typedNumber] = NUMBERED.exec(text) ?? [];
  const number = Number(linkedNumber ?? typedNumber);
  if (!(number >= 1 && number <= MAX_PR_NUMBER)) return [];
  const repos = searched?.repos ?? [];
  // As the dashboard writes it: GitHub's names don't depend on case.
  const known = (repo: string) =>
    repos.find((one) => one.toLowerCase() === repo.toLowerCase()) ?? repo;
  if (linked !== undefined) return REPO.test(linked) ? [{ repo: known(linked), number }] : [];
  if (name === undefined) {
    const found = (searched?.pulls ?? []).filter((pull) => pull.number === number);
    const names = new Set([
      ...(current === undefined ? [] : [known(current)]),
      ...found.map((pull) => known(pull.repo)),
    ]);
    return [...names].map((repo) => ({ repo, number }));
  }
  // Until the repositories have loaded, a name could still be part of a longer one.
  if (searched === undefined) return [];
  if (repos.includes(known(name))) return [{ repo: known(name), number }];
  const matches = matching(repos, wordsOf(name), (repo) => repo);
  if (matches.length === 0 && REPO.test(name)) return [{ repo: name, number }];
  return matches.map((repo) => ({ repo, number }));
}

/** Where the text can go: pull requests it names, then pages, then repositories. */
export function placesFor(
  typed: string,
  menu: readonly NavGroup[],
  searched: Searched | undefined,
  current: string | undefined,
): PlaceGroup[] {
  const text = typed.trim();
  const words = wordsOf(text);
  const group = (label: string, places: Place[]): PlaceGroup => ({
    label,
    places: places.slice(0, SHOWN),
    more: Math.max(0, places.length - SHOWN),
  });
  const pages = matching(
    menu.flatMap(({ items }) => items),
    words,
    (item) => item.label,
  );
  return [
    group(
      "Pull requests",
      pullsNamed(text, searched, current).map(({ repo, number }) => ({
        key: `pull:${repo}#${number}`,
        label: `${repo}#${number}`,
        href: routePath({ page: "findings", repo, pr: number }),
        icon: "pull",
      })),
    ),
    // The whole menu, always: it's short.
    {
      label: "Pages",
      places: pages.map(({ key, label, href, icon }) => ({
        key: `page:${key}`,
        label,
        href,
        icon,
      })),
      more: 0,
    },
    group(
      "Repositories",
      matching(searched?.repos ?? [], words, (repo) => repo).map((repo) => ({
        key: `repo:${repo}`,
        label: repo,
        href: routePath({ page: "repos", repo }),
        icon: "repos",
      })),
    ),
  ].filter(({ places }) => places.length > 0);
}
