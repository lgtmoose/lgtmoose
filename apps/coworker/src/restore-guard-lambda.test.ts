import type { CloudFormationCustomResourceEvent } from "aws-lambda";
import { describe, expect, it } from "vitest";

import { guardId, handler } from "./restore-guard-lambda.js";

type Props = { restoredFromSnapshot?: string; replaceRestoredDatabase?: string };

function event(
  type: "Create" | "Update" | "Delete",
  props: Props,
  options: { accepted?: string | undefined; oldProps?: Props } = {},
): CloudFormationCustomResourceEvent {
  return {
    RequestType: type,
    ResourceProperties: { ServiceToken: "token", ...props },
    ...(type === "Create" ? {} : { PhysicalResourceId: guardId(options.accepted) }),
    // CloudFormation sends old properties only on an update.
    ...(type === "Update"
      ? { OldResourceProperties: { ServiceToken: "token", ...options.oldProps } }
      : {}),
  } as unknown as CloudFormationCustomResourceEvent;
}

const A = "coworker-restore-a";
const B = "coworker-restore-b";

describe("the coworker's restore guard (NIC-1730)", () => {
  it("records the snapshot on create, even on a stack restored before the guard", async () => {
    await expect(handler(event("Create", { restoredFromSnapshot: A }))).resolves.toEqual({
      PhysicalResourceId: guardId(A),
    });
    await expect(handler(event("Create", {}))).resolves.toEqual({
      PhysicalResourceId: guardId(undefined),
    });
  });

  it.each([
    ["a deploy that never restored", {}, undefined],
    ["the first restore", { restoredFromSnapshot: A }, undefined],
    ["a later deploy of the same restore", { restoredFromSnapshot: A }, A],
    ["a confirmed second restore", { restoredFromSnapshot: B, replaceRestoredDatabase: A }, A],
    ["a confirmed removal of the key", { replaceRestoredDatabase: A }, A],
  ] as [string, Props, string | undefined][])("lets through %s", async (_name, props, accepted) => {
    await expect(handler(event("Update", props, { accepted, oldProps: props }))).resolves.toEqual({
      PhysicalResourceId: guardId(props.restoredFromSnapshot),
    });
  });

  it.each([
    ["removes the key", {}, "an empty database"],
    ["names another snapshot", { restoredFromSnapshot: B }, `restored from the snapshot "${B}"`],
    ["writes the same snapshot another way", { restoredFromSnapshot: A.toUpperCase() }, "restored"],
    ["confirms another snapshot", { replaceRestoredDatabase: B }, "an empty database"],
  ] as const)(
    "fails a deploy that %s after a restore, and says how to go ahead",
    async (_name, props, replacement) => {
      const update = handler(
        event("Update", props, { accepted: A, oldProps: { restoredFromSnapshot: A } }),
      );
      await expect(update).rejects.toThrow(replacement);
      await expect(update).rejects.toThrow(`set coworker.replaceRestoredDatabase to "${A}"`);
    },
  );

  it("lets the rollback of a refused deploy through, because the refusal changed nothing", async () => {
    // The refused update kept the physical id, so its rollback names the accepted snapshot.
    await expect(
      handler(event("Update", { restoredFromSnapshot: A }, { accepted: A, oldProps: {} })),
    ).resolves.toEqual({ PhysicalResourceId: guardId(A) });
  });

  it("lets the rollback of a confirmed second restore through", async () => {
    // The restore to B went through the guard and failed later; the rollback goes back to A.
    await expect(
      handler(
        event(
          "Update",
          { restoredFromSnapshot: A },
          { accepted: B, oldProps: { restoredFromSnapshot: B, replaceRestoredDatabase: A } },
        ),
      ),
    ).resolves.toEqual({ PhysicalResourceId: guardId(A) });
  });

  it("does nothing on delete", async () => {
    await expect(handler(event("Delete", {}, { accepted: A }))).resolves.toEqual({
      PhysicalResourceId: guardId(A),
    });
  });
});
