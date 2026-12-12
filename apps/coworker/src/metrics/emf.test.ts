import { describe, expect, it, vi } from "vitest";

import { emfLine, METRICS_NAMESPACE, stdoutMetrics } from "./emf.js";

describe("embedded metric format (NIC-1669)", () => {
  it("writes one line CloudWatch reads as metrics in the coworker's namespace", () => {
    const line = emfLine(
      "Lgtmoose-Coworker-TurnWorker",
      {
        ReplySeconds: { value: 12.5, unit: "Seconds" },
        TurnSeconds: { value: 9, unit: "Seconds" },
      },
      1_700_000_000_000,
    );
    expect(JSON.parse(line)).toEqual({
      _aws: {
        Timestamp: 1_700_000_000_000,
        CloudWatchMetrics: [
          {
            Namespace: METRICS_NAMESPACE,
            Dimensions: [["Function"]],
            Metrics: [
              { Name: "ReplySeconds", Unit: "Seconds" },
              { Name: "TurnSeconds", Unit: "Seconds" },
            ],
          },
        ],
      },
      Function: "Lgtmoose-Coworker-TurnWorker",
      ReplySeconds: 12.5,
      TurnSeconds: 9,
    });
  });

  it("leaves out a value that isn't a finite number", () => {
    const line = JSON.parse(
      emfLine("f", { A: { value: Number.NaN, unit: "Count" }, B: { value: 1, unit: "Count" } }, 0),
    ) as { _aws: { CloudWatchMetrics: { Metrics: unknown[] }[] }; A?: number };
    expect(line.A).toBeUndefined();
    expect(line._aws.CloudWatchMetrics[0]!.Metrics).toEqual([{ Name: "B", Unit: "Count" }]);
  });

  it("writes a raw line, and a failed write doesn't throw", () => {
    const lines: string[] = [];
    stdoutMetrics(
      "f",
      (line) => lines.push(line),
      () => 5,
    )({ A: { value: 1, unit: "Count" } });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith("}\n")).toBe(true);
    expect(JSON.parse(lines[0]!)).toMatchObject({ A: 1, _aws: { Timestamp: 5 } });

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = stdoutMetrics("f", () => {
      throw new Error("closed");
    });
    expect(() => failing({ A: { value: 1, unit: "Count" } })).not.toThrow();
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });
});
