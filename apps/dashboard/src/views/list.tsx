/**
 * The list on the Findings, Runs and Learnings pages and Contributors' Team tab: filters, search
 * and sorting, all kept in the address, over the rows the API sent. The address is the only store,
 * so a link shows someone else the same list, and Back or a reload brings it back.
 */
import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { api } from "../api.js";
import { ago, when } from "../format.js";
import { usePage } from "../page.js";
import type { RepoSummary } from "../types.js";
import { Button, EmptyState, Select, TextField } from "../ui/kit.js";

type SortValue = string | number | undefined;

export interface Column<Row> {
  /** Its name in the address. */
  key: string;
  heading: string;
  cell: (row: Row) => ReactNode;
  /** What to sort by: text from A to Z first, unless `descending`. A row with none goes last. */
  sortBy?: (row: Row) => SortValue;
  /** Its first click sorts the largest, latest or most severe first. */
  descending?: boolean;
}

export interface Filter<Row> {
  /** Its name in the address. */
  key: string;
  label: string;
  /** The choice that filters nothing. */
  all: string;
  options: readonly { value: string; label: string }[];
  matches: (row: Row, value: string) => boolean;
}

interface ListProps<Row extends { id: string; repo?: string | undefined }> {
  /** What a row is, such as "open finding". */
  noun: string;
  rows: readonly Row[];
  /** The most rows the API sends for this page: a list this long may be cut off. */
  limit?: number;
  /** Which rows the API keeps when it cuts the list off, such as "most severe". */
  kept?: string;
  /** Whether choosing a repository loads its own rows: `repo`, once one is. */
  byRepo?: boolean;
  repo?: string | undefined;
  filters: readonly Filter<Row>[];
  search?: { label: string; text: (row: Row) => string };
  columns: readonly Column<Row>[];
  /** The sort without one in the address; "-" before a column's key for descending. */
  defaultSort?: string;
  /** In place of `defaultSort`: what to call the order `rows` are in. */
  givenOrder?: string;
  /** One pull request's page: each row as a card, in the API's order, in place of the table. */
  card?: ((row: Row) => ReactNode) | undefined;
  empty: string;
  /** More to say after the count. */
  note?: string | undefined;
}

const ALL = "all";

/** The choice of sort that's the rows' own order. */
const GIVEN = "given";

/** A date as how long ago it was, with the exact time on hover and for screen readers. */
export function Ago({ iso }: { iso: string | undefined }): ReactNode {
  const relative = ago(iso);
  if (relative === undefined) return "—";
  return (
    <time dateTime={iso} title={when(iso)}>
      {relative}
      <span className="sr-only">{` (${when(iso)})`}</span>
    </time>
  );
}

/** The repositories to choose from: every reviewed one, or those in the list until that's known. */
function useRepositories(
  rows: readonly { repo?: string | undefined }[],
  repo: string | undefined,
  on: boolean,
) {
  const [known, setKnown] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!on) return undefined;
    let left = false;
    api<{ repos: RepoSummary[] }>("/api/repos").then(
      ({ repos }) => {
        if (!left) setKnown(repos.map((one) => one.repo));
      },
      // The list's own repositories are still there to choose.
      () => undefined,
    );
    return () => {
      left = true;
    };
  }, [on]);
  const names = new Set([
    ...known,
    ...rows.flatMap((row) => row.repo ?? []),
    ...(repo ? [repo] : []),
  ]);
  return [...names].sort((a, b) => a.localeCompare(b));
}

const MINUTE_MS = 60_000;

/** Renders the list again each minute, so its dates stay true, and at once when a hidden tab shows. */
export function useFreshDates(): void {
  const [, tick] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    let timer: number | undefined;
    const start = () => {
      window.clearInterval(timer);
      timer = document.hidden ? undefined : window.setInterval(tick, MINUTE_MS);
    };
    const onVisibility = () => {
      if (!document.hidden) tick();
      start();
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
}

function compare(a: SortValue, b: SortValue, sign: number): number {
  if (a === undefined || b === undefined) return Number(a === undefined) - Number(b === undefined);
  if (typeof a === "number" && typeof b === "number") return sign * (a - b);
  return sign * String(a).localeCompare(String(b), undefined, { numeric: true });
}

/** The current address with `changes` made to its query; undefined takes one out. */
function addressWith(changes: Readonly<Record<string, string | undefined>>): string {
  const params = new URLSearchParams(window.location.search);
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined || value === "") params.delete(key);
    else params.set(key, value);
  }
  const query = params.toString();
  return `${window.location.pathname}${query === "" ? "" : `?${query}`}`;
}

/** How long typing pauses before the search goes in the address: browsers limit those changes. */
const SEARCH_PAUSE_MS = 300;

export function List<Row extends { id: string; repo?: string | undefined }>({
  noun,
  rows,
  limit = Infinity,
  kept = "first",
  byRepo = false,
  repo: givenRepo,
  filters,
  search,
  columns,
  defaultSort = "",
  givenOrder,
  card,
  empty,
  note,
}: ListProps<Row>): ReactNode {
  const { navigate, replace } = usePage();
  useFreshDates();
  // Read once: a page is built anew for each load, and each change here is also made there.
  const [query, setQuery] = useState(
    () => new Map(new URLSearchParams(window.location.search).entries()),
  );
  const bar = useRef<HTMLDivElement>(null);
  const typing = useRef<number>(undefined);
  // Before the field goes: its last blur mustn't write this search to the next page's address.
  useLayoutEffect(() => () => window.clearTimeout(typing.current), []);

  const repo = givenRepo?.toLowerCase();
  const pickRepo = byRepo && card === undefined;
  const repositories = useRepositories(rows, repo, pickRepo);

  const change = (key: string, value: string | undefined) => {
    setQuery((before) => new Map(before).set(key, value ?? ""));
    replace(addressWith({ [key]: value }));
  };
  const searched = search === undefined ? "" : (query.get("q") ?? "");
  const saveSearch = (value: string) => {
    window.clearTimeout(typing.current);
    typing.current = undefined;
    replace(addressWith({ q: value.trim() }));
  };

  // A value the address has that isn't a choice filters nothing.
  const active = filters.flatMap((filter) => {
    const value = query.get(filter.key);
    return value !== undefined && filter.options.some((option) => option.value === value)
      ? [{ filter, value }]
      : [];
  });
  const words = searched.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (row: Row) => {
    if (!active.every(({ filter, value }) => filter.matches(row, value))) return false;
    const text = search?.text(row).toLowerCase() ?? "";
    return words.every((word) => text.includes(word));
  };
  const shown = rows.filter(matches);
  const filtered = active.length > 0 || words.length > 0;

  const sortOf = (value: string) => {
    const key = value.replace(/^-/, "");
    const column = columns.find((one) => one.key === key);
    return column?.sortBy === undefined
      ? undefined
      : { key, by: column.sortBy, sign: value.startsWith("-") ? -1 : 1, heading: column.heading };
  };
  const sort = sortOf(query.get("sort") ?? "") ?? sortOf(defaultSort);
  if (card === undefined && sort !== undefined) {
    shown.sort((a, b) => compare(sort.by(a), sort.by(b), sort.sign));
  }

  /** Sorts by a column, its usual way round first; by the one already sorted by, the other way. */
  const sortOn = (key: string) => {
    if (key === GIVEN) {
      change("sort", undefined);
      return;
    }
    const first = columns.find((one) => one.key === key)?.descending === true ? -1 : 1;
    const next = (sort?.key === key ? -sort.sign : first) === 1 ? key : `-${key}`;
    change("sort", next === defaultSort ? undefined : next);
  };

  const clear = () => {
    const none = Object.fromEntries(
      [...filters.map(({ key }) => key), "q"].map((key) => [key, ""]),
    );
    window.clearTimeout(typing.current);
    if (pickRepo && repo !== undefined) {
      navigate(addressWith({ ...none, repo: undefined, pr: undefined }));
      return;
    }
    setQuery((before) => new Map([...before, ...Object.entries(none)]));
    replace(addressWith(none));
    // The button goes with the filters it cleared.
    bar.current?.focus();
  };

  const cutOff = rows.length >= limit;
  const order =
    sort === undefined
      ? givenOrder?.toLowerCase()
      : `sorted by ${sort.heading}, ${sort.sign === 1 ? "ascending" : "descending"}`;
  const plural = (count: number) => `${count} ${noun}${count === 1 ? "" : "s"}`;
  const whole = cutOff ? `the ${kept} ${plural(rows.length)}` : plural(rows.length);
  let count = filtered ? `${shown.length} of ${whole} match` : whole;
  if (cutOff && !filtered) count = `Showing ${whole}`;

  let list: ReactNode;
  // One pull request with no rows has nothing to filter, and a line says so.
  const nothing = rows.length === 0 && card !== undefined;
  if (nothing) list = <p className="list-count muted">{empty}</p>;
  else if (rows.length === 0) list = <EmptyState title={empty} />;
  else if (card !== undefined) {
    // Hidden, not gone: a card's answer, or the reason being typed in it, outlasts a filter.
    const visible = new Set(shown.map((row) => row.id));
    list = (
      <div className="cards">
        {rows.map((row) => (
          <div key={row.id} hidden={!visible.has(row.id)}>
            {card(row)}
          </div>
        ))}
      </div>
    );
  } else if (shown.length > 0) {
    list = (
      // On a narrow screen app.css makes each row a card and hides the headings, for the sort control
      // above. Some browsers then stop treating it as a table, so each part says what it is.
      <div className="table-wrap list">
        <table role="table">
          <thead role="rowgroup">
            <tr role="row">
              {columns.map(({ key, heading, sortBy }) => {
                if (sortBy === undefined) {
                  return (
                    <th key={key} role="columnheader">
                      {heading}
                    </th>
                  );
                }
                const sorted = sort?.key === key ? sort.sign : 0;
                return (
                  <th
                    key={key}
                    role="columnheader"
                    {...(sorted === 0
                      ? {}
                      : { "aria-sort": sorted === 1 ? "ascending" : "descending" })}
                  >
                    <button type="button" className="sort" onClick={() => sortOn(key)}>
                      {heading}
                      <span aria-hidden="true" className="sort__arrow">
                        {sorted === 0 ? "↕" : undefined}
                        {sorted === 1 ? "↑" : undefined}
                        {sorted === -1 ? "↓" : undefined}
                      </span>
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody role="rowgroup">
            {shown.map((row) => (
              <tr key={row.id} role="row">
                {columns.map((column) => {
                  const value = column.cell(row);
                  return (
                    <td
                      key={column.key}
                      role="cell"
                      className={`list__${column.key}${value === "—" ? " list__none" : ""}`}
                      data-label={column.heading}
                    >
                      {value}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <>
      {nothing || (rows.length === 0 && repo === undefined) ? undefined : (
        <div
          ref={bar}
          className="filters"
          role="search"
          aria-label={`Filter ${noun}s`}
          tabIndex={-1}
        >
          {search === undefined ? undefined : (
            <TextField
              type="search"
              className={searched === "" ? "" : "filters__on"}
              aria-label={search.label}
              placeholder={search.label}
              value={searched}
              onChange={({ target: { value } }) => {
                setQuery((before) => new Map(before).set("q", value));
                window.clearTimeout(typing.current);
                typing.current = window.setTimeout(() => saveSearch(value), SEARCH_PAUSE_MS);
              }}
              onBlur={() => {
                if (typing.current !== undefined) saveSearch(searched);
              }}
            />
          )}
          {pickRepo ? (
            <div className={repo === undefined ? undefined : "filters__on"}>
              <Select
                label="Repository"
                value={repo ?? ALL}
                options={[
                  { value: ALL, label: "All repositories" },
                  ...repositories.map((name) => ({ value: name, label: name })),
                ]}
                // Loaded anew: the API's limit then counts that repository's rows alone.
                onChange={(value) => navigate(addressWith({ repo: value === ALL ? "" : value }))}
              />
            </div>
          ) : undefined}
          {filters.map((filter) => {
            const value = active.find((one) => one.filter === filter)?.value;
            return (
              <div key={filter.key} className={value === undefined ? undefined : "filters__on"}>
                <Select
                  label={filter.label}
                  value={value ?? ALL}
                  options={[{ value: ALL, label: filter.all }, ...filter.options]}
                  onChange={(next) => change(filter.key, next === ALL ? undefined : next)}
                />
              </div>
            );
          })}
          {/* Instead of the table's headings on a narrow screen: app.css shows one or the other. */}
          {card === undefined && rows.length > 0 ? (
            <div className="filters__sort">
              <Select
                label="Sort by"
                value={sort?.key ?? GIVEN}
                options={[
                  ...(givenOrder === undefined ? [] : [{ value: GIVEN, label: givenOrder }]),
                  ...columns
                    .filter((column) => column.sortBy !== undefined)
                    .map(({ key, heading }) => ({ value: key, label: heading })),
                ]}
                onChange={sortOn}
              />
              {sort === undefined ? undefined : (
                <button
                  type="button"
                  className="filters__way"
                  aria-label={sort.sign === 1 ? "Sort descending" : "Sort ascending"}
                  onClick={() => sortOn(sort.key)}
                >
                  <span aria-hidden="true">{sort.sign === 1 ? "↑" : "↓"}</span>
                </button>
              )}
            </div>
          ) : undefined}
          {filtered || (pickRepo && repo !== undefined) ? (
            <Button variant="ghost" onClick={clear}>
              Clear filters
            </Button>
          ) : undefined}
        </div>
      )}
      {cutOff ? (
        <p role="note" className="callout callout--warning">
          {`This list stops at the ${kept} ${limit}, and there may be more. Sorting and filters cover only those.`}
          {pickRepo && repo === undefined
            ? ` Choose a repository to load its own ${limit}.`
            : undefined}
        </p>
      ) : undefined}
      {rows.length === 0 ? undefined : (
        <p role="status" className="list-count muted">
          {note === undefined ? count : `${count} · ${note}`}
          {card === undefined && order !== undefined ? (
            <span className="sr-only">{`, ${order}`}</span>
          ) : undefined}
        </p>
      )}
      {rows.length > 0 && shown.length === 0 ? (
        <EmptyState title={`No ${noun}s match these filters.`}>
          <Button onClick={clear}>Clear filters</Button>
        </EmptyState>
      ) : undefined}
      {list}
    </>
  );
}
