import { describe, expect, it } from "vitest";
import { cloudFormationLookup, isUpdatable } from "./aws-cloudformation.js";

describe("cloudFormationLookup", () => {
  it("returns a stack's status and outputs", async () => {
    const lookup = cloudFormationLookup(
      {
        send: () =>
          Promise.resolve({
            Stacks: [
              {
                StackStatus: "UPDATE_COMPLETE",
                Outputs: [{ OutputKey: "DatabaseIdentifier", OutputValue: "db-1" }],
              },
            ],
          }),
      },
      "us-east-1",
    );
    await expect(lookup.describe("Lgtmoose-Data")).resolves.toEqual({
      status: "UPDATE_COMPLETE",
      outputs: { DatabaseIdentifier: "db-1" },
    });
  });

  it("treats a missing stack as undefined and anything else as an error", async () => {
    const missing = cloudFormationLookup(
      { send: () => Promise.reject(new Error("Stack with id CDKToolkit does not exist")) },
      "us-east-1",
    );
    await expect(missing.describe("CDKToolkit")).resolves.toBeUndefined();
    const denied = cloudFormationLookup(
      { send: () => Promise.reject(new Error("AccessDenied")) },
      "eu-west-1",
    );
    await expect(denied.describe("CDKToolkit")).rejects.toThrow("CloudFormation (eu-west-1)");
  });
});

describe("physicalIds", () => {
  it("returns the ids of one resource type across pages, and nothing for a missing stack", async () => {
    const tokens: (string | undefined)[] = [];
    const lookup = cloudFormationLookup(
      {
        send: (command) => {
          const token = (command.input as { NextToken?: string }).NextToken;
          tokens.push(token);
          return Promise.resolve(
            token === undefined
              ? {
                  StackResourceSummaries: [
                    { ResourceType: "AWS::RDS::DBInstance", PhysicalResourceId: "db-1" },
                    { ResourceType: "AWS::S3::Bucket", PhysicalResourceId: "bucket-1" },
                    { ResourceType: "AWS::RDS::DBInstance" },
                    // A create that failed before the database existed (NIC-1792).
                    {
                      ResourceType: "AWS::RDS::DBInstance",
                      PhysicalResourceId: "",
                      ResourceStatus: "CREATE_FAILED",
                    },
                    // One that failed after it existed is still there.
                    {
                      ResourceType: "AWS::RDS::DBInstance",
                      PhysicalResourceId: "db-half",
                      ResourceStatus: "CREATE_FAILED",
                    },
                  ],
                  NextToken: "page-2",
                }
              : {
                  StackResourceSummaries: [
                    {
                      ResourceType: "AWS::RDS::DBInstance",
                      PhysicalResourceId: "db-old",
                      ResourceStatus: "DELETE_COMPLETE",
                    },
                    {
                      ResourceType: "AWS::RDS::DBInstance",
                      PhysicalResourceId: "db-2",
                      ResourceStatus: "DELETE_FAILED",
                    },
                  ],
                },
          );
        },
      },
      "us-east-1",
    );
    await expect(lookup.physicalIds("Lgtmoose-Data", "AWS::RDS::DBInstance")).resolves.toEqual([
      "db-1",
      "db-half",
      "db-2",
    ]);
    expect(tokens).toEqual([undefined, "page-2"]);
    // A stack deletion that failed later lists what it already deleted (NIC-1863).
    await expect(
      lookup.physicalIds("Lgtmoose-Data", "AWS::RDS::DBInstance", { includeDeleted: true }),
    ).resolves.toEqual(["db-1", "db-half", "db-old", "db-2"]);
    const missing = cloudFormationLookup(
      { send: () => Promise.reject(new Error("Stack with id Lgtmoose-Data does not exist")) },
      "us-east-1",
    );
    await expect(missing.physicalIds("Lgtmoose-Data", "AWS::RDS::DBInstance")).resolves.toEqual([]);
  });
});

describe("logicalIds", () => {
  it("returns the logical ids of one type that aren't deleted or being deleted (NIC-1860)", async () => {
    const lookup = cloudFormationLookup(
      {
        send: () =>
          Promise.resolve({
            StackResourceSummaries: [
              {
                ResourceType: "AWS::RDS::DBInstance",
                LogicalResourceId: "RestoredDatabasef0ede82a0A1B2C3D",
                ResourceStatus: "UPDATE_COMPLETE",
              },
              {
                ResourceType: "AWS::RDS::DBInstance",
                LogicalResourceId: "DatabaseB269D8BB",
                ResourceStatus: "DELETE_COMPLETE",
              },
              {
                ResourceType: "AWS::RDS::DBInstance",
                LogicalResourceId: "DatabaseOld",
                ResourceStatus: "DELETE_FAILED",
              },
              { ResourceType: "AWS::S3::Bucket", LogicalResourceId: "Bucket" },
            ],
          }),
      },
      "us-east-1",
    );
    await expect(lookup.logicalIds("Lgtmoose-Coworker", "AWS::RDS::DBInstance")).resolves.toEqual([
      "RestoredDatabasef0ede82a0A1B2C3D",
    ]);
  });
});

describe("changeSetChanges", () => {
  it("lists each resource change across pages, with the properties that force a replacement", async () => {
    const tokens: (string | undefined)[] = [];
    const lookup = cloudFormationLookup(
      {
        send: (command) => {
          const input = command.input as { NextToken?: string; ChangeSetName?: string };
          expect(input.ChangeSetName).toBe("check-1");
          tokens.push(input.NextToken);
          return Promise.resolve(
            input.NextToken === undefined
              ? {
                  Status: "CREATE_COMPLETE",
                  Changes: [
                    {
                      ResourceChange: {
                        Action: "Modify",
                        LogicalResourceId: "RestoredDatabasef0ede82a0A1B2C3D",
                        ResourceType: "AWS::RDS::DBInstance",
                        Replacement: "True",
                        Details: [
                          { Target: { Name: "StorageEncrypted", RequiresRecreation: "Always" } },
                          { Target: { Name: "DBInstanceClass", RequiresRecreation: "Never" } },
                          {
                            Target: {
                              Name: "DBSubnetGroupName",
                              RequiresRecreation: "Conditionally",
                            },
                          },
                        ],
                      },
                    },
                  ],
                  NextToken: "page-2",
                }
              : {
                  Status: "CREATE_COMPLETE",
                  Changes: [
                    {
                      ResourceChange: {
                        Action: "Add",
                        LogicalResourceId: "Queue",
                        ResourceType: "AWS::SQS::Queue",
                      },
                    },
                  ],
                },
          );
        },
      },
      "us-east-1",
    );
    await expect(lookup.changeSetChanges("Lgtmoose-Coworker", "check-1")).resolves.toEqual([
      {
        logicalId: "RestoredDatabasef0ede82a0A1B2C3D",
        resourceType: "AWS::RDS::DBInstance",
        action: "Modify",
        replacement: "True",
        replacedBy: ["StorageEncrypted", "DBSubnetGroupName"],
      },
      {
        logicalId: "Queue",
        resourceType: "AWS::SQS::Queue",
        action: "Add",
        replacement: undefined,
        replacedBy: [],
      },
    ]);
    expect(tokens).toEqual([undefined, "page-2"]);
  });

  it("reads a missing change set as none, an empty one as no changes, and fails on the rest", async () => {
    const reply = (output: { Status?: string; StatusReason?: string } | Error) =>
      cloudFormationLookup(
        {
          send: () => (output instanceof Error ? Promise.reject(output) : Promise.resolve(output)),
        },
        "us-east-1",
      ).changeSetChanges("Lgtmoose-Coworker", "check-1");
    const notFound = Object.assign(new Error("ChangeSet [check-1] does not exist"), {
      name: "ChangeSetNotFoundException",
    });
    await expect(reply(notFound)).resolves.toBeUndefined();
    await expect(
      reply({
        Status: "FAILED",
        StatusReason:
          "The submitted information didn't contain changes. Submit different information to create a change set.",
      }),
    ).resolves.toEqual([]);
    // A failure whose reason says something "does not exist" is still a failure.
    await expect(
      reply({ Status: "FAILED", StatusReason: "Parameter Foo does not exist" }),
    ).rejects.toThrow("couldn't create change set check-1 on Lgtmoose-Coworker");
    await expect(reply({ Status: "CREATE_IN_PROGRESS" })).rejects.toThrow("CREATE_IN_PROGRESS");
    await expect(reply(new Error("AccessDenied"))).rejects.toThrow("CloudFormation (us-east-1)");
    // Only CloudFormation's own not-found error means the change set is missing.
    await expect(
      reply(new Error("Stack with id Lgtmoose-Coworker does not exist")),
    ).rejects.toThrow("CloudFormation (us-east-1)");
  });
});

describe("deleteChangeSet", () => {
  it("deletes a change set, and takes a missing one as already gone", async () => {
    const sent: unknown[] = [];
    const lookup = cloudFormationLookup(
      {
        send: (command) => {
          sent.push(command.input);
          return Promise.resolve({});
        },
      },
      "us-east-1",
    );
    await lookup.deleteChangeSet("Lgtmoose-Coworker", "check-1");
    expect(sent).toEqual([{ StackName: "Lgtmoose-Coworker", ChangeSetName: "check-1" }]);
    const missing = cloudFormationLookup(
      {
        send: () =>
          Promise.reject(
            Object.assign(new Error("ChangeSet [check-1] does not exist"), {
              name: "ChangeSetNotFoundException",
            }),
          ),
      },
      "us-east-1",
    );
    await expect(missing.deleteChangeSet("Lgtmoose-Coworker", "check-1")).resolves.toBeUndefined();
    const denied = cloudFormationLookup(
      { send: () => Promise.reject(new Error("AccessDenied")) },
      "us-east-1",
    );
    await expect(denied.deleteChangeSet("Lgtmoose-Coworker", "check-1")).rejects.toThrow(
      "CloudFormation (us-east-1)",
    );
  });
});

describe("isUpdatable", () => {
  it("accepts only stacks that finished and still have resources", () => {
    for (const status of ["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"]) {
      expect(isUpdatable(status)).toBe(true);
    }
    for (const status of [
      undefined,
      "DELETE_COMPLETE",
      "ROLLBACK_COMPLETE",
      "REVIEW_IN_PROGRESS",
      "CREATE_FAILED",
      "DELETE_FAILED",
      "DELETE_IN_PROGRESS",
      "UPDATE_ROLLBACK_FAILED",
      "UPDATE_IN_PROGRESS",
    ]) {
      expect(isUpdatable(status)).toBe(false);
    }
  });
});
