import { describe, expect, it } from "vitest";
import { databaseMismatch, restoredDatabaseId } from "./restored-database.js";

describe("restoredDatabaseId", () => {
  it("is the id infra/cdk/lib/coworker-stack.ts gives the restored database", () => {
    // coworker-stack.test.ts pins the same id for the same snapshot.
    expect(restoredDatabaseId("coworker-before-incident")).toBe("RestoredDatabasef0ede82a");
  });
});

describe("databaseMismatch", () => {
  const restoredA = `${restoredDatabaseId("snap-a")}0A1B2C3D`;
  const plain = "DatabaseB269D8BB";

  it("finds no mismatch when the config builds the database the stack holds", () => {
    expect(databaseMismatch([plain], undefined)).toBeUndefined();
    expect(databaseMismatch([restoredA], "snap-a")).toBeUndefined();
    expect(databaseMismatch([], "snap-a")).toBeUndefined();
    expect(databaseMismatch([], undefined)).toBeUndefined();
  });

  it("names a restored database the config would replace", () => {
    expect(databaseMismatch([restoredA], undefined)).toBe(
      "the stack holds a database restored from a snapshot, but coworker.restoreFromSnapshot is unset",
    );
    expect(databaseMismatch([restoredA], "snap-b")).toBe(
      'the stack holds a database restored from a snapshot other than coworker.restoreFromSnapshot ("snap-b")',
    );
  });

  it("names a restore the config would run on a database that wasn't restored", () => {
    expect(databaseMismatch([plain], "snap-a")).toBe(
      'coworker.restoreFromSnapshot names "snap-a", but the stack holds a database that wasn\'t restored from it',
    );
  });
});
