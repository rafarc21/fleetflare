// Child process for test/bun/reap-lock.test.ts: takes the reap lock on the
// state path in argv[2], prints "held", and holds it until killed.
import { withReapLock } from "../../../cli/fleet";

const statePath = process.argv[2];
await withReapLock(statePath, async () => {
  console.log("held");
  // A real event-loop handle, not a bare never-settling promise: since Bun 1.5
  // a process with only an unsettled top-level await exits 13 at once.
  await new Promise(() => setInterval(() => {}, 60_000));
});
