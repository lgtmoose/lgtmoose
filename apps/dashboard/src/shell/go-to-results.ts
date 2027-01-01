import { hasWords, MAX_PR_NUMBER, REPO, routePath, wordsOf } from "../format.js";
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
  /** The group that's listed even when it's empty, so it keeps its place while it loads. */
  latest?: boolean;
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
/** How many of the latest pull requests are listed before anything is typed (app.css too). */
const LATEST = 5;
/** And for each repository found by its name. */
const LATEST_EACH = 3;

const PULL_LINK =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d{1,10})(?:[/?#]\S*)?$/i;
/** "418", "#418", "storefront 418" or "acme/storefront#418". */
const NUMBERED = /^(?:(.*?\S)(?:\s*#\s*|\s+))?#?(\d{1,10})$/;

/** Those whose name has every word; the ones it starts with, whole or after the owner, first. */
function matching<T>(all: readonly T[], words: readonly string[], nameOf: (one: T) => string): T[] {
  const first = words[0] ?? "";
  const starts = (one: T) => {
    const name = nameOf(one).toLowerCase();
    return name.startsWith(first) || name.includes(`/${first}`) ? 0 : 1;
  };
  return all
    .filter((one) => hasWords(nameOf(one), words))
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

const keyOf = ({ repo, number }: PullRequestName): string => `${repo}#${number}`;

const pullPlace = (pull: PullRequestName): Place => ({
  key: `pull:${keyOf(pull)}`,
  label: keyOf(pull),
  href: routePath({ page: "findings", repo: pull.repo, pr: pull.number }),
  icon: "pull",
});

/** The pull requests of the latest runs, each once, newest first. */
function latestPulls(searched: Searched | undefined): PullRequestName[] {
  return [...new Map((searched?.pulls ?? []).map((pull) => [keyOf(pull), pull])).values()];
}

/** The latest pull requests of the repositories found, without those already listed. */
function pullsOf(
  repos: readonly string[],
  searched: Searched | undefined,
  listed: readonly PullRequestName[],
): PullRequestName[] {
  const left = new Map(repos.map((repo) => [repo.toLowerCase(), LATEST_EACH]));
  const named = new Set(listed.map(keyOf));
  return latestPulls(searched).filter((pull) => {
    const repo = pull.repo.toLowerCase();
    const room = left.get(repo) ?? 0;
    if (room === 0 || named.has(keyOf(pull))) return false;
    left.set(repo, room - 1);
    return true;
  });
}

/**
 * Where the text can go: pull requests it names, pages and the `parts` of one, repositories, sections of Settings, then
 * those repositories' latest pull requests. Before anything is typed: the latest pull requests, then the rest.
 */
export function placesFor(
  typed: string,
  menu: readonly NavGroup[],
  searched: Searched | undefined,
  current: string | undefined,
  sections: readonly Place[] = [],
  parts: readonly Place[] = [],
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
  const repos = matching(searched?.repos ?? [], words, (repo) => repo);
  const named = pullsNamed(text, searched, current);
  // The whole menu, always: it's short.
  const pageGroup: PlaceGroup = {
    label: "Pages",
    places: [
      ...pages.map(({ key, label, href, icon }) => ({ key: `page:${key}`, label, href, icon })),
      ...(text === "" ? [] : matching(parts, words, ({ label }) => label)),
    ],
    more: 0,
  };
  const repoGroup = group(
    "Repositories",
    repos.map((repo) => ({
      key: `repo:${repo}`,
      label: repo,
      href: routePath({ page: "repos", repo }),
      icon: "repos",
    })),
  );
  const latest = (pulls: readonly PullRequestName[], most: number): PlaceGroup => ({
    label: "Latest pull requests",
    places: pulls.slice(0, most).map(pullPlace),
    more: 0,
  });
  const found =
    text === ""
      ? [{ ...latest(latestPulls(searched), LATEST), latest: true }, pageGroup, repoGroup]
      : [
          group("Pull requests", named.map(pullPlace)),
          pageGroup,
          repoGroup,
          // By a word of its own name: "settings" alone is the page.
          group(
            "Settings",
            sections.filter(
              ({ label }) =>
                hasWords(`settings ${label}`, words) &&
                words.some((word) => hasWords(label, [word])),
            ),
          ),
          latest(pullsOf(repos, searched, named), SHOWN),
        ];
  return found.filter((one) => one.places.length > 0 || one.latest === true);
}
