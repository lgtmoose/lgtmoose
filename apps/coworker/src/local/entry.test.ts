import { afterEach, describe, expect, it, vi } from "vitest";

import { failedStart, stopOnSignals, withConfigFile } from "./entry.js";

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("the Compose entry files (NIC-1925, NIC-1929)", () => {
  it("reads the config from COWORKER_CONFIG_FILE when COWORKER_CONFIG is unset", async () => {
    const read = vi.fn().mockResolvedValue('{"enabled":true}');
    const env = await withConfigFile({ COWORKER_CONFIG_FILE: "/config/c.json" }, read);
    expect(env.COWORKER_CONFIG).toBe('{"enabled":true}');
    expect(read).toHaveBeenCalledWith("/config/c.json", "utf8");

    // An inline config wins, and nothing is read.
    read.mockClear();
    const inline = await withConfigFile(
      { COWORKER_CONFIG: "{}", COWORKER_CONFIG_FILE: "/config/c.json" },
      read,
    );
    expect(inline.COWORKER_CONFIG).toBe("{}");
    expect(read).not.toHaveBeenCalled();
  });

  it("names the config file, and its error's code, when it can't be read", async () => {
    const missing = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    await expect(
      withConfigFile({ COWORKER_CONFIG_FILE: "/config/c.json" }, () => Promise.reject(missing)),
    ).rejects.toThrow("The config file /config/c.json couldn't be read (ENOENT).");
  });

  it("names the config file when it isn't JSON (NIC-2339)", async () => {
    const start = (text: string) =>
      withConfigFile({ COWORKER_CONFIG_FILE: "/config/c.json" }, () => Promise.resolve(text));
    await expect(start('{"a":1,}')).rejects.toThrow(
      "The config file /config/c.json is not JSON (line 1 column 8).",
    );
    // Never the file's own text.
    await expect(start('{"a": xoxb-1}')).rejects.toThrow(/c\.json is not JSON\.$/);
  });

  it("stops once, however many stop signals come", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let finish: () => void = () => undefined;
    const stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const remove = stopOnSignals(stop, "test service");
    try {
      process.emit("SIGINT");
      process.emit("SIGTERM");
      await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
      finish();
      process.emit("SIGTERM");
      await new Promise((resolve) => setImmediate(resolve));
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      remove();
    }
  });

  it("logs a stop that fails and sets the exit code, with no unhandled rejection", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const remove = stopOnSignals(() => Promise.reject(new Error("pool ended twice")), "test");
    try {
      process.emit("SIGTERM");
      await vi.waitFor(() =>
        expect(error).toHaveBeenCalledWith(
          "coworker: the test didn't stop cleanly",
          "pool ended twice",
        ),
      );
      expect(process.exitCode).toBe(1);
    } finally {
      remove();
    }
  });

  it("logs a failed start with its reason after a colon, and exits with 1 (NIC-1939)", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    failedStart("worker service", new Error("the coworker's chat secret is invalid at: slack"));
    expect(error).toHaveBeenCalledWith(
      "coworker: the worker service couldn't start:",
      "the coworker's chat secret is invalid at: slack",
    );
    expect(process.exitCode).toBe(1);
  });
});
