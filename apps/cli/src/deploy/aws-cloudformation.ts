import {
  CloudFormationClient,
  DeleteChangeSetCommand,
  DescribeChangeSetCommand,
  DescribeStacksCommand,
  ListStackResourcesCommand,
} from "@aws-sdk/client-cloudformation";
import { awsError } from "../aws-errors.js";

/** A stack's status and outputs. */
export interface StackInfo {
  status: string;
  outputs: Record<string, string>;
}

/** One resource change in a change set, as DescribeChangeSet lists it. */
export interface ResourceChange {
  logicalId: string;
  resourceType: string;
  /** Add, Modify, Remove, Import, Dynamic. */
  action: string;
  /** For a Modify: True, False or Conditional. */
  replacement: string | undefined;
  /** The properties whose change requires replacement, always or conditionally. */
  replacedBy: string[];
}

/** The only CloudFormation calls the CLI makes. Tests fake them. */
export interface StackLookup {
  /** The stack, or undefined when it doesn't exist. */
  describe(stackName: string): Promise<StackInfo | undefined>;
  /**
   * Physical ids of the stack's resources of one type. Works when the stack has no outputs, as
   * after a create that failed and couldn't roll back. With `includeDeleted`, it also lists the
   * ones the stack already deleted (DELETE_COMPLETE), which are gone: by a stack deletion that
   * then failed, or by a rollback.
   */
  physicalIds(
    stackName: string,
    resourceType: string,
    options?: { includeDeleted?: boolean },
  ): Promise<string[]>;
  /**
   * Logical ids of the stack's resources of one type that aren't deleted or being deleted
   * (DELETE_*), as the coworker's restore guard reads them (NIC-1860).
   */
  logicalIds(stackName: string, resourceType: string): Promise<string[]>;
  /**
   * The resource changes of a change set the CDK created, or undefined when there is no such
   * change set (the CDK skips creating one when the template hasn't changed). A change set that
   * failed because it has no changes has none.
   */
  changeSetChanges(stackName: string, changeSetName: string): Promise<ResourceChange[] | undefined>;
  /** Deletes a change set. A missing one is already gone. */
  deleteChangeSet(stackName: string, changeSetName: string): Promise<void>;
}

type CloudFormationCommand =
  | DescribeStacksCommand
  | ListStackResourcesCommand
  | DescribeChangeSetCommand
  | DeleteChangeSetCommand;

export interface CloudFormationSender {
  send(command: CloudFormationCommand): Promise<{
    Stacks?:
      | {
          StackStatus?: string | undefined;
          Outputs?:
            { OutputKey?: string | undefined; OutputValue?: string | undefined }[] | undefined;
        }[]
      | undefined;
    StackResourceSummaries?:
      | {
          ResourceType?: string | undefined;
          LogicalResourceId?: string | undefined;
          PhysicalResourceId?: string | undefined;
          ResourceStatus?: string | undefined;
        }[]
      | undefined;
    Status?: string | undefined;
    StatusReason?: string | undefined;
    Changes?:
      | {
          ResourceChange?:
            | {
                Action?: string | undefined;
                LogicalResourceId?: string | undefined;
                ResourceType?: string | undefined;
                Replacement?: string | undefined;
                Details?:
                  | {
                      Target?:
                        | { Name?: string | undefined; RequiresRecreation?: string | undefined }
                        | undefined;
                    }[]
                  | undefined;
              }
            | undefined;
        }[]
      | undefined;
    NextToken?: string | undefined;
  }>;
}

/** DescribeChangeSet's and DeleteChangeSet's error for a change set that doesn't exist. */
function isChangeSetNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "ChangeSetNotFoundException" || /does not exist/.test(error.message))
  );
}

/** A change set CloudFormation refused only because the template changes nothing. */
function hasNoChanges(statusReason: string | undefined): boolean {
  return /didn't contain changes|No updates are to be performed/.test(statusReason ?? "");
}

export function cloudFormationLookup(client: CloudFormationSender, region: string): StackLookup {
  return {
    async describe(stackName) {
      try {
        const output = await client.send(new DescribeStacksCommand({ StackName: stackName }));
        const stack = output.Stacks?.[0];
        if (stack?.StackStatus === undefined) return undefined;
        const outputs: Record<string, string> = {};
        for (const { OutputKey, OutputValue } of stack.Outputs ?? []) {
          if (OutputKey !== undefined && OutputValue !== undefined)
            outputs[OutputKey] = OutputValue;
        }
        return { status: stack.StackStatus, outputs };
      } catch (error) {
        // DescribeStacks reports a missing stack as a ValidationError.
        if (error instanceof Error && /does not exist/.test(error.message)) return undefined;
        throw awsError("CloudFormation", region, stackName, error);
      }
    },
    async physicalIds(stackName, resourceType, options) {
      const ids: string[] = [];
      for (const resource of await listResources(stackName)) {
        // One the stack already deleted is gone, and listed only when asked for. One that failed
        // to delete is still there. One whose create failed before it existed can have an empty
        // id, which no service accepts (NIC-1792); one that failed after it existed has its id,
        // and is still there.
        if (
          resource.ResourceType === resourceType &&
          (options?.includeDeleted === true || resource.ResourceStatus !== "DELETE_COMPLETE") &&
          resource.PhysicalResourceId !== undefined &&
          resource.PhysicalResourceId !== ""
        ) {
          ids.push(resource.PhysicalResourceId);
        }
      }
      return ids;
    },
    async logicalIds(stackName, resourceType) {
      const ids: string[] = [];
      for (const resource of await listResources(stackName)) {
        if (
          resource.ResourceType === resourceType &&
          resource.ResourceStatus?.startsWith("DELETE_") !== true &&
          resource.LogicalResourceId !== undefined
        ) {
          ids.push(resource.LogicalResourceId);
        }
      }
      return ids;
    },
    async changeSetChanges(stackName, changeSetName) {
      const changes: ResourceChange[] = [];
      let token: string | undefined;
      do {
        let output;
        try {
          output = await client.send(
            new DescribeChangeSetCommand({
              StackName: stackName,
              ChangeSetName: changeSetName,
              NextToken: token,
            }),
          );
        } catch (error) {
          if (isChangeSetNotFound(error)) return undefined;
          throw awsError("CloudFormation", region, stackName, error);
        }
        if (output.Status === "FAILED") {
          if (hasNoChanges(output.StatusReason)) return [];
          throw new Error(
            `CloudFormation couldn't create change set ${changeSetName} on ${stackName}: ${output.StatusReason ?? "no reason given"}.`,
          );
        }
        if (output.Status !== "CREATE_COMPLETE") {
          throw new Error(
            `Change set ${changeSetName} on ${stackName} is ${output.Status ?? "in no status"}, not CREATE_COMPLETE.`,
          );
        }
        for (const { ResourceChange: change } of output.Changes ?? []) {
          if (change?.LogicalResourceId === undefined || change.ResourceType === undefined) {
            continue;
          }
          changes.push({
            logicalId: change.LogicalResourceId,
            resourceType: change.ResourceType,
            action: change.Action ?? "",
            replacement: change.Replacement,
            replacedBy: (change.Details ?? []).flatMap(({ Target }) =>
              Target?.Name !== undefined &&
              (Target.RequiresRecreation === "Always" ||
                Target.RequiresRecreation === "Conditionally")
                ? [Target.Name]
                : [],
            ),
          });
        }
        token = output.NextToken;
      } while (token !== undefined);
      return changes;
    },
    async deleteChangeSet(stackName, changeSetName) {
      try {
        await client.send(
          new DeleteChangeSetCommand({ StackName: stackName, ChangeSetName: changeSetName }),
        );
      } catch (error) {
        if (isChangeSetNotFound(error)) return;
        throw awsError("CloudFormation", region, stackName, error);
      }
    },
  };

  /** Every resource the stack lists, or none for a missing stack. */
  async function listResources(stackName: string) {
    // ListStackResources pages; DescribeStackResources stops at 100 resources, and the
    // coworker's stack has more.
    const resources = [];
    try {
      let token: string | undefined;
      do {
        const output = await client.send(
          new ListStackResourcesCommand({ StackName: stackName, NextToken: token }),
        );
        resources.push(...(output.StackResourceSummaries ?? []));
        token = output.NextToken;
      } while (token !== undefined);
      return resources;
    } catch (error) {
      if (error instanceof Error && /does not exist/.test(error.message)) return [];
      throw awsError("CloudFormation", region, stackName, error);
    }
  }
}

export function createStackLookup(region: string): StackLookup {
  return cloudFormationLookup(new CloudFormationClient({ region }), region);
}

/**
 * Whether CloudFormation can update the stack: it finished its last operation and still has
 * resources. Failed, in-progress, rolled-back-on-create and deleted stacks can't be updated.
 */
export function isUpdatable(status: string | undefined): boolean {
  return (
    status !== undefined &&
    status.endsWith("_COMPLETE") &&
    status !== "DELETE_COMPLETE" &&
    status !== "ROLLBACK_COMPLETE"
  );
}
