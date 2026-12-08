// Never becomes ready: it never listens. It forks a child that would outlive it if the runner
// killed only the process it started, and writes the child's pid to the file named in argv[3].
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { GRANDCHILD, boundLifetime } from "../lifetime.mjs";

boundLifetime();

const child = spawn(process.execPath, ["-e", GRANDCHILD], { stdio: "ignore" });
if (process.argv[3]) writeFileSync(process.argv[3], String(child.pid));
console.log("booting, forever");
setInterval(() => {}, 1000);
