// A runner that dies the way an out-of-memory runner does, with no exit handler: it starts a
// process group, prints the group leader's pid, and then SIGKILLs itself. The group must still
// die (the reaper in src/process.ts). The child exits by itself after a minute in any case.
// Run with `node --import tsx`.
import { OutputBuffer, startProcess } from "../src/process.ts";
import { createRedactor } from "../src/redact.ts";

const output = new OutputBuffer(1024, createRedactor([]));
const child = startProcess([process.execPath, "-e", "setTimeout(() => {}, 60000)"], {
  cwd: process.cwd(),
  env: {},
  output,
});
console.log(child.pid);
setTimeout(() => process.kill(process.pid, "SIGKILL"), 300);
