// A fixture never outlives the test that started it: it exits once the process that started it
// is gone (it has been handed to another parent), and after five minutes whatever happens. The
// child a fixture forks to prove the group kill gets GRANDCHILD instead, which only stops after
// two minutes: it must die by the group kill, not by noticing its parent is gone.
export function boundLifetime() {
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) process.exit(0);
  }, 500).unref();
  setTimeout(() => process.exit(0), 5 * 60_000).unref();
}

export const GRANDCHILD = "setTimeout(() => {}, 120000)";
