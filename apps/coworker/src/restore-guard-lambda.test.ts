import type { CloudFormationCustomResourceEvent } from "aws-lambda";
import { describe, expect, it, vi } from "vitest";

import { CloudFormationClient, ListStackResourcesCommand } from "@aws-sdk/client-cloudformation";

import { createRestoreGuardHandler, GUARD_ID, stackDatabases } from "./restore-guard-lambda.js";

type Props = {
  databaseId?: string;
  restoredFromSnapshot?: string;
  replaceRestoredDatabase?: string;
};

const A = "coworker-restore-a";
const B = "coworker-restore-b";
// The construct ids the coworker stack gives databases restored from A and B.
const RESTORED: Record<string, string> = {
  [A]: "RestoredDatabase1111aaaa",
  [B]: "RestoredDatabase2222bbbb",
  [A.toUpperCase()]: "RestoredDatabase3333cccc",
};

/** The properties as the coworker stack sends them: it adds the ids the guard compares. */
function sent(props: Props): Record<string, string> {
  const confirmed = props.replaceRestoredDatabase;
  return {
    ...props,
    restoredPrefix: "RestoredDatabase",
    ...(confirmed === undefined ? {} : { replaceRestoredId: RESTORED[confirmed]! }),
  } as Record<string, string>;
}

function event(
  type: "Create" | "Update" | "Delete",
  props: Props,
): CloudFormationCustomResourceEvent {
  return {
    RequestType: type,
    StackId: "arn:aws:cloudformation:eu-west-1:123456789012:stack/Lgtmoose-Coworker/abc",
    ResourceProperties: { ServiceToken: "token", ...sent(props) },
    ...(type === "Create" ? {} : { PhysicalResourceId: GUARD_ID }),
    ...(type === "Update" ? { OldResourceProperties: { ServiceToken: "token" } } : {}),
  } as unknown as CloudFormationCustomResourceEvent;
}

// Logical ids as CloudFormation shows them: the construct id and CDK's hash suffix.
const EMPTY = "Database5A1B2C3D";
const FROM_A = `${RESTORED[A]}9F8E7D6C`;
const FROM_B = `${RESTORED[B]}1A2B3C4D`;

function guard(held: string[]) {
  const databases = vi.fn(async () => held);
  return {
    run: createRestoreGuardHandler({ databases }),
    databases,
  };
}

describe("the coworker's restore guard (NIC-1730)", () => {
  it.each([
    ["a deploy that never restored", [EMPTY], { databaseId: EMPTY }],
    ["the first restore", [EMPTY], { databaseId: FROM_A, restoredFromSnapshot: A }],
    [
      "a later deploy of the same restore",
      [FROM_A],
      { databaseId: FROM_A, restoredFromSnapshot: A },
    ],
    [
      "a confirmed second restore",
      [FROM_A],
      { databaseId: FROM_B, restoredFromSnapshot: B, replaceRestoredDatabase: A },
    ],
    ["a confirmed start over", [FROM_A], { databaseId: EMPTY, replaceRestoredDatabase: A }],
    // A rollback goes back to a database the stack still holds, whatever the guard accepted.
    ["the rollback of a failed first restore", [EMPTY, FROM_A], { databaseId: EMPTY }],
    [
      "the rollback of a failed second restore",
      [FROM_A, FROM_B],
      { databaseId: FROM_A, restoredFromSnapshot: A },
    ],
    ["the first deploy on a new stack", [], { databaseId: EMPTY }],
  ] as [string, string[], Props][])("lets through %s", async (_name, held, props) => {
    const { run, databases } = guard(held);
    await expect(run(event("Update", props))).resolves.toEqual({ PhysicalResourceId: GUARD_ID });
    expect(databases).toHaveBeenCalledWith(
      "arn:aws:cloudformation:eu-west-1:123456789012:stack/Lgtmoose-Coworker/abc",
    );
  });

  it.each([
    ["removes the key", { databaseId: EMPTY }, "an empty database"],
    [
      "names another snapshot",
      { databaseId: FROM_B, restoredFromSnapshot: B },
      `restored from the snapshot "${B}"`,
    ],
    [
      "writes the same snapshot another way",
      {
        databaseId: `${RESTORED[A.toUpperCase()]}00000000`,
        restoredFromSnapshot: A.toUpperCase(),
      },
      "restored from the snapshot",
    ],
    [
      "confirms another snapshot",
      { databaseId: EMPTY, replaceRestoredDatabase: B },
      "an empty database",
    ],
  ] as [string, Props, string][])(
    "fails a deploy that %s after a restore, and says how to go ahead",
    async (_name, props, replacement) => {
      const update = guard([FROM_A]).run(event("Update", props));
      await expect(update).rejects.toThrow(replacement);
      await expect(update).rejects.toThrow("set coworker.replaceRestoredDatabase to that text");
    },
  );

  it("checks on create too, so the deploy that adds it also guards a stack restored before it", async () => {
    await expect(guard([FROM_A]).run(event("Create", { databaseId: EMPTY }))).rejects.toThrow(
      "an empty database",
    );
  });

  it("does nothing on delete, and reads nothing", async () => {
    const { run, databases } = guard([FROM_A]);
    await expect(run(event("Delete", {}))).resolves.toEqual({ PhysicalResourceId: GUARD_ID });
    expect(databases).not.toHaveBeenCalled();
  });

  it("fails the deploy when it can't read the stack", async () => {
    const run = createRestoreGuardHandler({
      databases: async () => {
        throw new Error("AccessDenied");
      },
    });
    await expect(run(event("Update", { databaseId: EMPTY }))).rejects.toThrow("AccessDenied");
  });

  it("says when the confirmation names the wrong snapshot, and where to find the right one", async () => {
    const update = guard([FROM_A]).run(
      event("Update", { databaseId: FROM_B, restoredFromSnapshot: B, replaceRestoredDatabase: B }),
    );
    await expect(update).rejects.toThrow(`coworker.replaceRestoredDatabase is "${B}"`);
    await expect(update).rejects.toThrow(
      `The text is the DBSnapshotIdentifier of ${FROM_A} in \`aws cloudformation get-template --stack-name Lgtmoose-Coworker\`.`,
    );
  });
});

describe("the restore guard's view of the stack (NIC-1730)", () => {
  it("lists every page and keeps database instances that aren't deleted or being deleted", async () => {
    const client = new CloudFormationClient({ region: "eu-west-1" });
    const pages = [
      {
        StackResourceSummaries: [
          { LogicalResourceId: "TurnWorker1", ResourceType: "AWS::Lambda::Function" },
          {
            LogicalResourceId: "Database5A1B2C3D",
            ResourceType: "AWS::RDS::DBInstance",
            ResourceStatus: "DELETE_COMPLETE",
          },
        ],
        NextToken: "page-2",
      },
      {
        StackResourceSummaries: [
          {
            LogicalResourceId: FROM_A,
            ResourceType: "AWS::RDS::DBInstance",
            ResourceStatus: "UPDATE_COMPLETE",
          },
          { LogicalResourceId: "DatabaseParams1", ResourceType: "AWS::RDS::DBParameterGroup" },
          {
            LogicalResourceId: FROM_B,
            ResourceType: "AWS::RDS::DBInstance",
            ResourceStatus: "DELETE_FAILED",
          },
        ],
      },
    ];
    const send = vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
      if (!(command instanceof ListStackResourcesCommand)) throw new Error("unexpected command");
      return command.input.NextToken === "page-2" ? pages[1] : pages[0];
    }) as never);
    await expect(stackDatabases(client, "arn:stack")).resolves.toEqual([FROM_A]);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("the restore guard with two restored databases (NIC-1730)", () => {
  it("refuses any replacement and says to get help", async () => {
    const update = guard([FROM_A, FROM_B]).run(
      event("Update", { databaseId: EMPTY, replaceRestoredDatabase: A }),
    );
    await expect(update).rejects.toThrow("holds more than one database restored from a snapshot");
    await expect(update).rejects.toThrow("get help");
    await expect(update).rejects.not.toThrow("set coworker.replaceRestoredDatabase");
  });

  it("refuses when the stack didn't say how it names a restored database", async () => {
    const run = createRestoreGuardHandler({ databases: async () => [FROM_A] });
    const bare = {
      RequestType: "Update",
      StackId: "arn:aws:cloudformation:eu-west-1:123456789012:stack/Lgtmoose-Coworker/abc",
      PhysicalResourceId: GUARD_ID,
      ResourceProperties: { ServiceToken: "token", databaseId: EMPTY },
    } as unknown as CloudFormationCustomResourceEvent;
    await expect(run(bare)).rejects.toThrow("no restoredPrefix");
  });
});
