import { describe, expect, it } from "vitest";

import { SPEND_CSV_HEADER, spendCsv } from "./spend-csv.js";

const at = new Date("2026-12-11T09:30:00.000Z");

describe("spendCsv (NIC-1635)", () => {
  it("writes a header and one row a turn, settled or running, ending each line in CRLF", () => {
    expect(
      spendCsv([
        {
          createdAt: at,
          workspaceId: "T1",
          channelId: "C1",
          userId: "U1",
          reservedUsd: 1,
          costUsd: 0.25,
        },
        {
          createdAt: at,
          workspaceId: "T1",
          channelId: "C2",
          userId: null,
          reservedUsd: 2,
          costUsd: null,
        },
      ]),
    ).toBe(
      [
        SPEND_CSV_HEADER.join(","),
        "2026-12-11T09:30:00.000Z,T1,C1,U1,1,0.25,settled",
        "2026-12-11T09:30:00.000Z,T1,C2,,2,,running",
        "",
      ].join("\r\n"),
    );
  });

  it("is only the header for a month with no turns", () => {
    expect(spendCsv([])).toBe(`${SPEND_CSV_HEADER.join(",")}\r\n`);
  });

  it("quotes commas, quotes and line breaks, and defuses spreadsheet formulas", () => {
    const row = spendCsv([
      {
        createdAt: at,
        workspaceId: 'T"1',
        channelId: "C,1",
        userId: "=HYPERLINK(1)",
        reservedUsd: 1,
        costUsd: 0,
      },
    ]).split("\r\n")[1];
    expect(row).toBe(`2026-12-11T09:30:00.000Z,"T""1","C,1",'=HYPERLINK(1),1,0,settled`);
  });
});
