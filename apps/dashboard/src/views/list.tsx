/**
 * The list on the Findings and Runs pages: filters and sorting, both kept in the address,
 * over the rows the API sent. The address is the only store, so a link shows someone else the same
 * list, and Back or a reload brings it back.
 */
import { useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { api } from "../api.js";
import { ago, when } from "../format.js";
import { usePage } from "../page.js";
import type { RepoSummary } from "../types.js";
import { Button, EmptyState, Select } from "../ui/kit.js";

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

interface ListProps<Row extends { id: string; repo: string }> {
  /** What a row is, such as "open finding". */
  noun: string;
  rows: readonly Row[];
  /** The most rows the API sends for this page: a list this long may be cut off. */
  limit: number;
  /** Which rows the API keeps when it cuts the list off, such as "most severe". */
  kept: string;
  repo: string | undefined;
  filters: readonly Filter<Row>[];
  columns: readonly Column<Row>[];
  /** The sort without one in the address; "-" before a column's key for descending. */
  defaultSort: string;
  /** One pull request's page: each row as a card, in the API's order, in place of the table. */
  card?: ((row: Row) => ReactNode) | undefined;
  empty: string;
}

const ALL = "all";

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
function useRepositories(rows: readonly { repo: string }[], repo: string | undefined, on: boolean) {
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
  const names = new Set([...known, ...rows.map((row) => row.repo), ...(repo ? [repo] : [])]);
  return [...names].sort((a, b) => a.localeCompare(b));
}

const MINUTE_MS = 60_000;

/** Renders the list again each minute, so its dates stay true, and at once when a hidden tab shows. */
function useFreshDates(): void {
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

export function List<Row extends { id: string; repo: string }>({
  noun,
  rows,
  limit,
  kept,
  repo: givenRepo,
  filters,
  columns,
  defaultSort,
  card,
  empty,
}: ListProps<Row>): ReactNode {
  const { navigate, replace } = usePage();
  useFreshDates();
  // Read once: a page is built anew for each load, and each change here is also made there.
  const [query, setQuery] = useState(
    () => new Map(new URLSearchParams(window.location.search).entries()),
  );
  const bar = useRef<HTMLDivElement>(null);

  const repo = givenRepo?.toLowerCase();
  const pickRepo = card === undefined;
  const repositories = useRepositories(rows, repo, pickRepo);

  const change = (key: string, value: string | undefined) => {
    setQuery((before) => new Map(before).set(key, value ?? ""));
    replace(addressWith({ [key]: value }));
  };

  // A value the address has that isn't a choice filters nothing.
  const active = filters.flatMap((filter) => {
    const value = query.get(filter.key);
    return value !== undefined && filter.options.some((option) => option.value === value)
      ? [{ filter, value }]
      : [];
  });
  const shown = rows.filter((row) =>
    active.every(({ filter, value }) => filter.matches(row, value)),
  );
  const filtered = active.length > 0;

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

  const clear = () => {
    const none = Object.fromEntries(filters.map(({ key }) => [key, ""]));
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
  const plural = (count: number) => `${count} ${noun}${count === 1 ? "" : "s"}`;
  const whole = cutOff ? `the ${kept} ${plural(rows.length)}` : plural(rows.length);
  let count = filtered ? `${shown.length} of ${whole} match` : whole;
  if (cutOff && !filtered) count = `Showing ${whole}`;

  let list: ReactNode;
  if (rows.length === 0) list = <EmptyState title={empty} />;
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
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {columns.map(({ key, heading, sortBy, descending }) => {
                if (sortBy === undefined) return <th key={key}>{heading}</th>;
                const sorted = sort?.key === key ? sort.sign : 0;
                const first = descending === true ? -1 : 1;
                const next = (sorted === 0 ? first : -sorted) === 1 ? key : `-${key}`;
                return (
                  <th
                    key={key}
                    {...(sorted === 0
                      ? {}
                      : { "aria-sort": sorted === 1 ? "ascending" : "descending" })}
                  >
                    <button
                      type="button"
                      className="sort"
                      onClick={() => change("sort", next === defaultSort ? undefined : next)}
                    >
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
          <tbody>
            {shown.map((row) => (
              <tr key={row.id}>
                {columns.map((column) => (
                  <td key={column.key}>{column.cell(row)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <>
      {rows.length === 0 && repo === undefined ? undefined : (
        <div
          ref={bar}
          className="filters"
          role="search"
          aria-label={`Filter ${noun}s`}
          tabIndex={-1}
        >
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
          {count}
          {card === undefined && sort !== undefined ? (
            <span className="sr-only">
              {`, sorted by ${sort.heading}, ${sort.sign === 1 ? "ascending" : "descending"}`}
            </span>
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
