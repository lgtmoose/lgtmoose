import { describe, expect, it } from "vitest";

import { isTimeZone, nextRun, parseSchedule, type Schedule } from "./schedule.js";

function parsed(text: string): Schedule {
  const result = parseSchedule(text);
  if (!result.ok) throw new Error(result.reason);
  return result.schedule;
}

function reason(text: string): string {
  const result = parseSchedule(text);
  if (result.ok) throw new Error(`"${text}" was accepted`);
  return result.reason;
}

/** The next `count` runs after `from`, as ISO strings. */
function runs(text: string, from: string, timeZone: string, count = 3): string[] {
  const schedule = parsed(text);
  const out: string[] = [];
  let after = new Date(from);
  for (let i = 0; i < count; i += 1) {
    const next = nextRun(schedule, after, timeZone);
    if (next === undefined) break;
    out.push(next.toISOString());
    after = next;
  }
  return out;
}

describe("routine schedules (NIC-1940)", () => {
  it("reads each phrase as cron, in any letter case and spacing", () => {
    expect(parsed("daily at 08:00").cron).toBe("0 8 * * *");
    expect(parsed("  Weekdays   AT 7:30 ").cron).toBe("30 7 * * 1-5");
    expect(parsed("weekly on Monday at 17:05").cron).toBe("5 17 * * 1");
    expect(parsed("weekly on sunday at 00:00").cron).toBe("0 0 * * 0");
    expect(parsed("daily at 23:59").cron).toBe("59 23 * * *");
  });

  it("refuses a phrase with a bad time or day, and says why", () => {
    expect(reason("daily at 24:00")).toContain("HH:MM");
    expect(reason("daily at 8")).toContain("HH:MM");
    expect(reason("weekly on funday at 08:00")).toContain("isn't a day of the week");
  });

  it("runs a phrase at its time in the routine's time zone", () => {
    expect(runs("daily at 08:00", "2027-01-04T06:00:00Z", "Europe/Amsterdam")).toEqual([
      "2027-01-04T07:00:00.000Z",
      "2027-01-05T07:00:00.000Z",
      "2027-01-06T07:00:00.000Z",
    ]);
    // 2027-01-08 is a Friday: the next weekday run is Monday the 11th.
    expect(runs("weekdays at 09:00", "2027-01-08T15:00:00Z", "America/New_York", 2)).toEqual([
      "2027-01-11T14:00:00.000Z",
      "2027-01-12T14:00:00.000Z",
    ]);
    expect(runs("weekly on monday at 08:00", "2027-01-04T07:00:00Z", "UTC", 2)).toEqual([
      "2027-01-04T08:00:00.000Z",
      "2027-01-11T08:00:00.000Z",
    ]);
  });

  it("runs strictly after the time given, so a run isn't repeated", () => {
    expect(runs("daily at 08:00", "2027-01-04T08:00:00Z", "UTC", 1)).toEqual([
      "2027-01-05T08:00:00.000Z",
    ]);
  });

  it("reads cron's lists, ranges and steps", () => {
    const schedule = parsed("15 */6,23 1-10/3 1,7 *");
    expect(schedule.minute).toBe(15);
    expect(schedule.hours).toEqual([0, 6, 12, 18, 23]);
    expect([...schedule.daysOfMonth]).toEqual([1, 4, 7, 10]);
    expect([...schedule.months]).toEqual([1, 7]);
    // `5/1` runs to the field's end, 7, which is Sunday.
    expect(parsed("0 9 * * 5/1").daysOfWeek).toEqual(new Set([5, 6, 0]));
    expect(runs("15 */6,23 1-10/3 1,7 *", "2027-01-01T00:00:00Z", "UTC", 6)).toEqual([
      "2027-01-01T00:15:00.000Z",
      "2027-01-01T06:15:00.000Z",
      "2027-01-01T12:15:00.000Z",
      "2027-01-01T18:15:00.000Z",
      "2027-01-01T23:15:00.000Z",
      "2027-01-04T00:15:00.000Z",
    ]);
  });

  it("takes 7 as Sunday, and a day matching either day field when both are set", () => {
    expect(parsed("0 8 * * 7").daysOfWeek).toEqual(new Set([0]));
    // The 1st of the month, or any Monday: 2027-02-01 is a Monday, then Mondays, then 1 March.
    expect(runs("0 8 1 * 1", "2027-01-31T12:00:00Z", "UTC", 6)).toEqual([
      "2027-02-01T08:00:00.000Z",
      "2027-02-08T08:00:00.000Z",
      "2027-02-15T08:00:00.000Z",
      "2027-02-22T08:00:00.000Z",
      "2027-03-01T08:00:00.000Z",
      "2027-03-08T08:00:00.000Z",
    ]);
  });

  it("reads a day field that starts with `*` as unset, as cron does", () => {
    // Every other day of the month, on weekdays only: 2027-01-01 is a Friday, the 3rd a Sunday.
    expect(runs("0 8 */2 * 1-5", "2027-01-01T00:00:00Z", "UTC", 4)).toEqual([
      "2027-01-01T08:00:00.000Z",
      "2027-01-05T08:00:00.000Z",
      "2027-01-07T08:00:00.000Z",
      "2027-01-11T08:00:00.000Z",
    ]);
    expect(parsed("0 8 1 * */2").anyDayOfWeek).toBe(true);
  });

  it("runs on 29 February only in a leap year", () => {
    expect(runs("0 12 29 2 *", "2027-01-01T00:00:00Z", "UTC", 2)).toEqual([
      "2028-02-29T12:00:00.000Z",
      "2032-02-29T12:00:00.000Z",
    ]);
  });

  it("refuses a schedule more often than once an hour", () => {
    expect(reason("*/30 * * * *")).toContain("at most once an hour");
    expect(reason("0,30 8 * * *")).toContain("at most once an hour");
    expect(reason("* 8 * * *")).toContain("at most once an hour");
  });

  it("refuses bad cron, and says which field", () => {
    expect(reason("0 8 * *")).toContain("five fields");
    // Five words, but no cron (NIC-2641).
    expect(reason("every day at 9 am")).toContain("`daily at 08:00`");
    expect(reason("60 8 * * *")).toContain("minute field");
    expect(reason("0 24 * * *")).toContain("hour field");
    expect(reason("0 8 0 * *")).toContain("day of the month field");
    expect(reason("0 8 * 13 *")).toContain("month field");
    expect(reason("0 8 * * 8")).toContain("day of the week field");
    expect(reason("0 8 5-1 * *")).toContain("day of the month field");
    expect(reason("0 */0 * * *")).toContain("hour field");
    expect(reason("0 8 * * mon")).toContain("day of the week field");
    expect(reason("0 8 ,1 * *")).toContain("day of the month field");
    expect(reason("x".repeat(101))).toContain("at most 100");
  });

  it("refuses a schedule whose days are in none of its months", () => {
    expect(reason("0 8 31 4,6 *")).toContain("never runs");
    expect(reason("0 8 30 2 *")).toContain("never runs");
    // With a day of the week too, it still runs on those weekdays.
    expect(parsed("0 8 31 4 1").cron).toBe("0 8 31 4 1");
  });

  it("runs a time the clocks skip once they have moved past it (Europe, March)", () => {
    // On 2027-03-28 Amsterdam goes from 02:00 to 03:00: 02:30 doesn't happen.
    expect(runs("daily at 02:30", "2027-03-27T00:00:00Z", "Europe/Amsterdam")).toEqual([
      "2027-03-27T01:30:00.000Z",
      "2027-03-28T01:30:00.000Z",
      "2027-03-29T00:30:00.000Z",
    ]);
  });

  it("runs a time the clocks show twice only the first time (Europe, October)", () => {
    // On 2027-10-31 Amsterdam goes from 03:00 back to 02:00: 02:30 happens twice.
    expect(runs("daily at 02:30", "2027-10-30T00:00:00Z", "Europe/Amsterdam")).toEqual([
      "2027-10-30T00:30:00.000Z",
      "2027-10-31T00:30:00.000Z",
      "2027-11-01T01:30:00.000Z",
    ]);
  });

  it("keeps a routine's local time across the US changes", () => {
    expect(runs("daily at 08:00", "2027-03-13T00:00:00Z", "America/New_York")).toEqual([
      "2027-03-13T13:00:00.000Z",
      "2027-03-14T12:00:00.000Z",
      "2027-03-15T12:00:00.000Z",
    ]);
    expect(runs("daily at 08:00", "2027-11-06T00:00:00Z", "America/New_York")).toEqual([
      "2027-11-06T12:00:00.000Z",
      "2027-11-07T13:00:00.000Z",
      "2027-11-08T13:00:00.000Z",
    ]);
  });

  it("knows a time zone from a made-up one", () => {
    expect(isTimeZone("Europe/Amsterdam")).toBe(true);
    expect(isTimeZone("UTC")).toBe(true);
    expect(isTimeZone("Mars/Olympus")).toBe(false);
    expect(isTimeZone("")).toBe(false);
  });
});
