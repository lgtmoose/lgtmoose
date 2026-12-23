import { describe, expect, it } from "vitest";
import {
  CLI_CREDENTIALS_HINT,
  awsError,
  awsMessage,
  awsReason,
  errorName,
  isScheduledForDeletion,
} from "./aws-errors.js";

const named = (name: string, message = "nope") => Object.assign(new Error(message), { name });

describe("AWS error helpers", () => {
  it("name an error, and nothing else", () => {
    expect(errorName(named("NoSuchKey"))).toBe("NoSuchKey");
    expect(errorName("NoSuchKey")).toBeUndefined();
  });

  it("tell a secret scheduled for deletion from other refused requests", () => {
    const refused = (message: string) => named("InvalidRequestException", message);
    expect(isScheduledForDeletion(refused("It's already scheduled for deletion."))).toBe(true);
    expect(isScheduledForDeletion(refused("It was marked for deletion."))).toBe(true);
    expect(isScheduledForDeletion(refused("Something else."))).toBe(false);
    expect(isScheduledForDeletion(named("ValidationException", "marked for deletion"))).toBe(false);
  });

  it("wrap an error with the service, region and resource, keeping the cause", () => {
    const cause = named("AccessDeniedException", "Not allowed.");
    const error = awsError("S3", "us-east-1", "reading report.json", cause);
    expect(error.message).toBe("AWS S3 (us-east-1) failed on reading report.json: Not allowed.");
    expect(error.cause).toBe(cause);
  });

  it("read any thrown value as one sentence, with one full stop", () => {
    expect(awsMessage(new Error("Broke."))).toBe("Broke.");
    expect(awsMessage(new Error("Broke"))).toBe("Broke.");
    expect(awsMessage(42)).toBe("42.");
    expect(awsReason(new Error("Broke."))).toBe("Broke");
  });

  it.each([
    "CredentialsProviderError",
    "ExpiredToken",
    "ExpiredTokenException",
    "TokenRefreshRequired",
  ])("add the CLI's sign-in hint to %s, or the caller's instead", (name) => {
    const expired = named(name, "Expired.");
    expect(CLI_CREDENTIALS_HINT).toBe(
      "Sign in to AWS first (for example `aws sso login`), then try again.",
    );
    expect(awsMessage(expired)).toBe(`Expired. ${CLI_CREDENTIALS_HINT}`);
    expect(awsReason(expired)).toBe(`Expired. ${CLI_CREDENTIALS_HINT.replace(/\.$/, "")}`);
    expect(awsMessage(expired, "Ask the owner.")).toBe("Expired. Ask the owner.");
    expect(awsMessage(expired, "")).toBe("Expired.");
  });
});
