import type {
  AudienceMember,
  Decide,
  Decision,
  Label,
  Principal,
  Readers,
  Sink,
  WorkspaceRef,
} from "../contracts/index.js";

export interface PolicyConfig {
  /**
   * Hosts a reply may link to, such as `github.com`. Matched exactly, case ignored: a subdomain
   * must be listed itself. A link to any other host goes out as plain text (NIC-1476).
   */
  readonly linkHosts: readonly string[];
}

const RUN: Decision = { outcome: "run" };

/**
 * The M1 policy (NIC-1436). `decide` reads only its arguments and the config fixed here, so the same
 * inputs always give the same answer, and nothing the model says, no prompt and no lesson can
 * change one. A refused thread reply goes to the asker by DM instead; a refused link goes out as
 * plain text. A write asks the asker, when they may read the data it carries, and is refused
 * otherwise (`write`, NIC-1890).
 */
export function createDecide(config: PolicyConfig): Decide {
  const linkHosts = new Set(config.linkHosts.map(normalizeHost));
  return (sink: Sink, label: Label, principal: Principal): Decision => {
    switch (sink.kind) {
      case "thread-reply":
        return threadReply(sink.audience, label.readers);
      case "dm":
        return dm(sink.personId, label.readers, principal);
      case "link":
        return link(sink.host, label, linkHosts);
      case "write":
        return write(label.readers, principal);
      default:
        return unknownSink(sink);
    }
  };
}

/** Everyone who can read the thread must be able to read the field. */
function threadReply(audience: readonly AudienceMember[], readers: Readers): Decision {
  // The asker can always read the thread, so an empty audience means it wasn't resolved.
  if (audience.length === 0) {
    return refuse("The thread's audience is unknown.");
  }
  if (audience.every((member) => memberMayRead(member, readers))) {
    return RUN;
  }
  return refuse("Someone in the thread may not read this. Send it to the asker by DM.");
}

function memberMayRead(member: AudienceMember, readers: Readers): boolean {
  switch (readers.kind) {
    case "workspace":
      return !member.guest && sameWorkspace(member.workspace, readers.workspace);
    case "people":
      return readers.personIds.includes(member.personId);
    case "source-access":
      return member.readableResources.includes(readers.resource);
    default:
      return unknownReaders(readers);
  }
}

/**
 * A DM goes only to the asker. Guests and people from other workspaces never become the asker:
 * they are refused before a turn starts (NIC-1477).
 */
function dm(personId: string, readers: Readers, principal: Principal): Decision {
  if (personId !== principal.personId) {
    return refuse("A DM goes only to the asker.");
  }
  return askerMayRead(readers, principal) ?? RUN;
}

/**
 * The first write rule (NIC-1890): the asker approves their own write, when they may read the data
 * it carries; otherwise it is refused. The gateway lets only the people an admin listed for a tool
 * call it (`coworker.writes`), so the asker's right to make the change is checked there, before
 * this runs. `destructive` doesn't change the answer: every write is asked.
 */
function write(readers: Readers, principal: Principal): Decision {
  const refused = askerMayRead(readers, principal);
  if (refused !== undefined) {
    return refuse(`The asker may not read what this write carries. ${refused.reason}`);
  }
  return {
    outcome: "ask",
    approvers: [principal.personId],
    reason: "The asker approves their own write.",
  };
}

/** Undefined when the asker may read a field with these readers; otherwise a refusal saying why. */
function askerMayRead(
  readers: Readers,
  principal: Principal,
): Extract<Decision, { outcome: "refuse" }> | undefined {
  switch (readers.kind) {
    case "workspace":
      return sameWorkspace(principal.chat, readers.workspace)
        ? undefined
        : { outcome: "refuse", reason: "The asker isn't in the workspace this is for." };
    case "people":
      return readers.personIds.includes(principal.personId)
        ? undefined
        : { outcome: "refuse", reason: "The asker isn't one of the people who may read this." };
    case "source-access":
      // The gateway reads a source with the asker's own access (NIC-1425, NIC-1504), so a field
      // labelled this way is one the asker may read.
      return undefined;
    default:
      return unknownReaders(readers);
  }
}

/**
 * A link may go out only to a listed host, and only when its text is trusted: an outsider who
 * wrote a link into untrusted text could use it to carry data to their server. This checks only
 * where the link points. The link is also part of its reply, so the caller decides the same field
 * for the reply's own sink as well (the thread reply or DM that `within` names).
 */
function link(host: string, label: Label, linkHosts: ReadonlySet<string>): Decision {
  if (!label.trusted) {
    return refuse("The link came from untrusted text. Post it as plain text.");
  }
  if (!linkHosts.has(normalizeHost(host))) {
    return refuse("The link's host isn't on the allow-list. Post it as plain text.");
  }
  return RUN;
}

function sameWorkspace(a: WorkspaceRef, b: WorkspaceRef): boolean {
  return a.platform === b.platform && a.workspaceId === b.workspaceId;
}

/** Lower case, without a trailing dot, so `GitHub.com.` matches `github.com`. */
function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, "");
}

function refuse(reason: string): Decision {
  return { outcome: "refuse", reason };
}

/** A sink added to the contract without a rule here is refused, not run. */
function unknownSink(sink: never): Decision {
  return refuse(`No rule for sink ${JSON.stringify((sink as { kind?: unknown }).kind)}.`);
}

/** A reader kind added to the contract without a rule here throws, so nothing is sent. */
function unknownReaders(readers: never): never {
  throw new Error(`No rule for readers ${JSON.stringify((readers as { kind?: unknown }).kind)}.`);
}
