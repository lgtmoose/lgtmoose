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
