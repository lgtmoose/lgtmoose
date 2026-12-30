/**
 * A routine's schedule (NIC-1940): a fixed phrase or a five-field cron expression, read in an IANA
 * time zone. Phrases are written as cron, so both run the same way.
 *
 * - `daily at HH:MM`, `weekdays at HH:MM` (Monday to Friday), `weekly on <day> at HH:MM`.
 * - Cron: minute, hour, day of month, month and day of week, each `*`, a number, a range `a-b`, a
 *   step `*\/s`, `a-b/s` or `a/s`, or a comma list of those. Day of week is 0 to 7, where 0 and 7
 *   are Sunday. When both day fields are set, a day matching either runs, as cron does; a day
 *   field that starts with `*`, such as `*\/2`, counts as unset there, as in cron.
 *
 * A routine runs at most once an hour, so the minute field must be one minute.
 */
export interface Schedule {
  /** The schedule as cron, after a phrase is read. */
  readonly cron: string;
  readonly minute: number;
  readonly hours: readonly number[];
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  /** 0 to 6, Sunday first. */
  readonly daysOfWeek: ReadonlySet<number>;
  readonly anyDayOfMonth: boolean;
  readonly anyDayOfWeek: boolean;
}

export type ParsedSchedule =
  | { readonly ok: true; readonly schedule: Schedule }
  | { readonly ok: false; readonly reason: string };

/** The longest a schedule's text may be. */
export const MAX_SCHEDULE_CHARS = 100;

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** The most days in each month, February in a leap year. */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** How far ahead `nextRun` looks: past two leap days, for a routine on 29 February. */
const SEARCH_DAYS = 366 * 9;

/** Reads a phrase or a cron expression. Letter case and extra spaces don't matter. */
export function parseSchedule(text: string): ParsedSchedule {
  if (text.length > MAX_SCHEDULE_CHARS) {
    return refuse(`A schedule is at most ${String(MAX_SCHEDULE_CHARS)} characters.`);
  }
  const words = text.trim().toLowerCase().split(/\s+/);
  const phrase = phraseAsCron(words);
  if (phrase !== undefined) {
    return typeof phrase === "string" ? parseCron(phrase) : phrase;
  }
  return parseCron(words.join(" "));
}

/** The phrase as cron, a refusal for a phrase with a bad time or day, or undefined for no phrase. */
function phraseAsCron(words: readonly string[]): string | ParsedSchedule | undefined {
  const [first, second, third, fourth, fifth] = words;
  let days: string;
  let time: string | undefined;
  if ((first === "daily" || first === "weekdays") && second === "at" && words.length === 3) {
    days = first === "daily" ? "*" : "1-5";
    time = third;
  } else if (first === "weekly" && second === "on" && fourth === "at" && words.length === 5) {
    const day = DAYS.indexOf(third ?? "");
    if (day < 0) return refuse(`"${third ?? ""}" isn't a day of the week, such as monday.`);
    days = String(day);
    time = fifth;
  } else {
    return undefined;
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(time ?? "");
  const hour = Number(match?.[1]);
  const minute = Number(match?.[2]);
  if (match === null || hour > 23 || minute > 59) {
    return refuse("Give the time as HH:MM on a 24-hour clock, such as 08:00.");
  }
  return `${String(minute)} ${String(hour)} * * ${days}`;
}

function parseCron(text: string): ParsedSchedule {
  const fields = text.split(" ");
  // Cron has no words, so one that starts with a word was meant as a phrase (NIC-2641).
  if (fields.length !== 5 || /^[a-z]/.test(text)) {
    return refuse(
      "A schedule is a phrase, `daily at 08:00`, `weekdays at 08:00` or `weekly on monday at 08:00`, or cron's five fields, such as `0 8 * * 1-5`. Either can end with a time zone, such as `in Europe/London`.",
    );
  }
  const [minuteField, hourField, domField, monthField, dowField] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minutes = parseField(minuteField, 0, 59, "minute");
  if (!minutes.ok) return minutes;
  if (minutes.values.size !== 1) {
    return refuse("A routine runs at most once an hour: give one minute, such as 0.");
  }
  const hours = parseField(hourField, 0, 23, "hour");
  if (!hours.ok) return hours;
  const daysOfMonth = parseField(domField, 1, 31, "day of the month");
  if (!daysOfMonth.ok) return daysOfMonth;
  const months = parseField(monthField, 1, 12, "month");
  if (!months.ok) return months;
  const weekdays = parseField(dowField, 0, 7, "day of the week");
  if (!weekdays.ok) return weekdays;
  const daysOfWeek = new Set([...weekdays.values].map((day) => day % 7));
  // As cron reads them: when a day field starts with `*`, such as `*/2`, a day must match both
  // day fields, not either.
  const anyDayOfMonth = domField.startsWith("*");
  const anyDayOfWeek = dowField.startsWith("*");
  // With the day of the week left open, the days of the month must fall in one of the months.
  if (
    anyDayOfWeek &&
    ![...months.values].some((month) =>
      [...daysOfMonth.values].some((day) => day <= (MONTH_DAYS[month - 1] ?? 0)),
    )
  ) {
    return refuse("That schedule never runs: none of its days is in one of its months.");
  }
  return {
    ok: true,
    schedule: {
      cron: fields.join(" "),
      minute: [...minutes.values][0] ?? 0,
      hours: [...hours.values].sort((a, b) => a - b),
      daysOfMonth: daysOfMonth.values,
      months: months.values,
      daysOfWeek,
      anyDayOfMonth,
      anyDayOfWeek,
    },
  };
}

type Field =
  | { readonly ok: true; readonly values: ReadonlySet<number> }
  | { readonly ok: false; readonly reason: string };

function parseField(field: string, min: number, max: number, name: string): Field {
  const values = new Set<number>();
  const bad = refuse(
    `The ${name} field "${field}" isn't valid: use numbers from ${String(min)} to ${String(max)}, ranges, steps and commas.`,
  );
  for (const item of field.split(",")) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
    if (match === null) return bad;
    const [, whole, start, end, step] = match;
    let from = min;
    let to = max;
    if (whole !== "*") {
      from = Number(start);
      // `a/s` runs from a to the field's end; a lone `a` is that one value.
      if (end !== undefined) to = Number(end);
      else if (step === undefined) to = from;
    }
    const by = step === undefined ? 1 : Number(step);
    if (from < min || to > max || from > to || by < 1) return bad;
    for (let value = from; value <= to; value += by) values.add(value);
  }
  return { ok: true, values };
}

function refuse(reason: string): { readonly ok: false; readonly reason: string } {
  return { ok: false, reason };
}

/** Whether the runtime knows this IANA time zone, such as `Europe/Amsterdam`. */
export function isTimeZone(timeZone: string): boolean {
  if (timeZone === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The schedule's first run strictly after `after`, read in `timeZone`; undefined when it has none
 * within nine years.
 *
 * Through daylight-saving changes: a time that doesn't exist that day (clocks go forward) runs
 * when the clocks have moved past it, by the gap; a time that happens twice (clocks go back) runs
 * once, the first time.
 */
export function nextRun(schedule: Schedule, after: Date, timeZone: string): Date | undefined {
  const zone = zoneOf(timeZone);
  const start = zone.wallClock(after.getTime());
  for (let day = 0; day < SEARCH_DAYS; day += 1) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + day));
    if (!runsOn(schedule, date)) continue;
    let best: number | undefined;
    for (const hour of schedule.hours) {
      const at = zone.toInstant(
        date.getUTCFullYear(),
        date.getUTCMonth() + 1,
        date.getUTCDate(),
        hour,
        schedule.minute,
      );
      if (at > after.getTime() && (best === undefined || at < best)) best = at;
    }
    if (best !== undefined) return new Date(best);
  }
  return undefined;
}

/**
 * The runs the schedule has in its busiest calendar month (NIC-1979), over the 28 years from `from`,
 * after which weekdays and leap years repeat. Months are the time zone's, not UTC's, which the
 * spend cap uses, so a UTC month can have a run or so more.
 */
export function busiestMonthRuns(schedule: Schedule, from: Date): number {
  let most = 0;
  for (let month = 0; month < 28 * 12; month += 1) {
    const date = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + month, 1));
    const start = date.getUTCMonth();
    let days = 0;
    while (date.getUTCMonth() === start) {
      if (runsOn(schedule, date)) days += 1;
      date.setUTCDate(date.getUTCDate() + 1);
    }
    most = Math.max(most, days * schedule.hours.length);
  }
  return most;
}

function runsOn(schedule: Schedule, date: Date): boolean {
  if (!schedule.months.has(date.getUTCMonth() + 1)) return false;
  const byMonth = schedule.daysOfMonth.has(date.getUTCDate());
  const byWeek = schedule.daysOfWeek.has(date.getUTCDay());
  // A field starting with `*` holds every day it allows, so both must match, as in cron.
  if (schedule.anyDayOfMonth || schedule.anyDayOfWeek) return byMonth && byWeek;
  return byMonth || byWeek;
}

interface WallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

const HOUR_MS = 60 * 60_000;

function zoneOf(timeZone: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  });
  const wallClock = (at: number): WallClock => {
    const parts = Object.fromEntries(
      format.formatToParts(new Date(at)).map((part) => [part.type, Number(part.value)]),
    );
    return {
      year: parts.year ?? 0,
      month: parts.month ?? 0,
      day: parts.day ?? 0,
      hour: parts.hour ?? 0,
      minute: parts.minute ?? 0,
    };
  };
  // How far the zone's wall clock is ahead of UTC at this instant, to the minute.
  const offset = (at: number): number => {
    const clock = wallClock(at);
    const asUtc = Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute);
    return asUtc - Math.floor(at / 60_000) * 60_000;
  };
  return {
    wallClock,
    toInstant(year: number, month: number, day: number, hour: number, minute: number): number {
      const asUtc = Date.UTC(year, month - 1, day, hour, minute);
      // The offsets before and after a change that day; a zone changes at most once a day.
      const before = offset(asUtc - 24 * HOUR_MS);
      const after = offset(asUtc + 24 * HOUR_MS);
      const shows = (at: number) => {
        const clock = wallClock(at);
        return (
          clock.year === year &&
          clock.month === month &&
          clock.day === day &&
          clock.hour === hour &&
          clock.minute === minute
        );
      };
      const candidates = [asUtc - before, asUtc - after].filter(shows);
      // Shown twice (clocks go back): the first. Never shown (clocks go forward): moved on by the gap.
      return candidates.length > 0 ? Math.min(...candidates) : asUtc - before;
    },
  };
}
