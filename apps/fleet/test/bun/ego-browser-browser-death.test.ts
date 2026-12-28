import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { cleanupEgoBrowserHome, makeEgoBrowserHome, runEgoBrowser } from "./ego-browser-cli-helpers";
import { waitFor } from "./helpers/poll";

// The daemon outlives its browser: something kills chromium, the daemon
// stays up. It used to keep handing out the dead Browser forever, so every
// new space failed with "Target page, context or browser has been closed"
// until someone restarted the daemon by hand. Real chromium throughout; the
// only pid ever signalled is the one this test's own daemon logged.

const REAL_CHROMIUM = process.env.EGO_BROWSER_CHROMIUM_PATH?.trim() || "/usr/local/bin/chromium";
const TEST_TIMEOUT_MS = 60000;

/** Script helpers: every script runs inside one `ego-browser` process, so a
 * page handle taken before the kill is still in hand after it. */
function prelude(home: string): string {
  return `
    const fs = await import("node:fs");
    const readLog = () => fs.readFileSync(${JSON.stringify(join(home, "daemon.log"))}, "utf8");
    const browserPid = () => {
      const pid = Number([...readLog().matchAll(/browser launched, pid (\\d+)/g)].at(-1)?.[1]);
      if (!Number.isInteger(pid) || pid <= 1) throw new Error("no browser pid in daemon.log");
      return pid;
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const failure = (promise) => promise.then(() => "no error", (err) => err.message);
    const out = {};
  `;
}

async function runScript(home: string, body: string, env: Record<string, string> = {}): Promise<Record<string, any>> {
  const result = await runEgoBrowser({
    home,
    env: { EGO_BROWSER_CHROMIUM_PATH: REAL_CHROMIUM, ...env },
    code: `${prelude(home)}\n${body}\nconsole.log(JSON.stringify(out));`,
  });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout);
}

function readLog(home: string): string {
  return readFileSync(join(home, "daemon.log"), "utf8");
}

function countLaunches(home: string): number {
  return (readLog(home).match(/getBrowser: attempting chromium launch/g) ?? []).length;
}

/** Any live (non-zombie) process left in the browser's own process group?
 * Playwright launches chromium detached, so pgid === browser pid. */
function groupAlive(pgid: number): boolean {
  const ps = Bun.spawnSync({ cmd: ["ps", "-A", "-o", "pgid=,stat="] }).stdout.toString();
  return ps.split("\n").some((line) => {
    const [group, stat] = line.trim().split(/\s+/);
    return Number(group) === pgid && !stat.startsWith("Z");
  });
}

/** A chromium stand-in that dies on the launches named in `dieOn` (1-based)
 * and execs the real binary (same pid) on every other one. */
function flakyChromium(home: string, dieOn: string): string {
  const script = join(home, "flaky-chromium.sh");
  const counter = join(home, "launch-count");
  writeFileSync(
    script,
    `#!/bin/sh
n=$(( $(cat '${counter}' 2>/dev/null || echo 0) + 1 ))
echo "$n" > '${counter}'
case "$n" in ${dieOn}) exit 7;; esac
exec '${REAL_CHROMIUM}' "$@"
`,
  );
  chmodSync(script, 0o755);
  return script;
}

async function withHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = makeEgoBrowserHome();
  try {
    await fn(home);
  } finally {
    cleanupEgoBrowserHome(home);
  }
}

describe("ego-browser daemon: the browser process ends while the daemon lives on", () => {
  test(
    "a new space works again, the dead spaces are gone, and an old page names the cause",
    () =>
      withHome(async (home) => {
        const out = await runScript(
          home,
          `
            const old = await taskSpace("job");
            await old.page("p1").goto("about:blank");
            out.firstPid = browserPid();
            process.kill(out.firstPid, "SIGKILL");
            await sleep(500);
            out.listed = await listTaskSpaces();
            out.oldPage = await failure(old.page("p1").title());
            const again = await taskSpace("job");
            out.evaluated = await again.page("p1").evaluate("1 + 1");
            out.oldPageAfterRecreate = await failure(old.page("p1").title());
            out.relisted = (await listTaskSpaces()).map((s) => s.name);
            out.secondPid = browserPid();
          `,
        );
        expect(out.listed).toEqual([]);
        expect(out.oldPage).toContain('browser ended (signal SIGKILL), space "job" is gone, create it again');
        expect(out.evaluated).toBe(2);
        expect(out.oldPageAfterRecreate).toContain('space "job" is gone');
        expect(out.relisted).toEqual(["job"]);
        expect(out.secondPid).not.toBe(out.firstPid);
        expect(readLog(home)).toContain(`browser ended, pid ${out.firstPid}, signal SIGKILL`);
        expect(groupAlive(out.firstPid)).toBe(false);
      }),
    TEST_TIMEOUT_MS,
  );

  test(
    "a call in flight when the browser ends also names the cause",
    () =>
      withHome(async (home) => {
        const out = await runScript(
          home,
          `
            const t = await taskSpace(7);
            await t.page("p1").goto("about:blank");
            const pending = failure(t.page("p1").waitForTimeout(20000));
            await sleep(300);
            process.kill(browserPid(), "SIGKILL");
            out.message = await pending;
            const again = await taskSpace(7);
            out.evaluated = await again.page("p1").evaluate("1 + 1");
          `,
        );
        expect(out.message).toContain('browser ended');
        expect(out.message).toContain('space "7" is gone, create it again');
        expect(out.evaluated).toBe(2);
      }),
    TEST_TIMEOUT_MS,
  );

  test(
    "concurrent calls right after the death share one relaunch",
    () =>
      withHome(async (home) => {
        const out = await runScript(
          home,
          `
            await taskSpace("before");
            process.kill(browserPid(), "SIGKILL");
            const spaces = await Promise.all(["a", "b", "c"].map((name) => taskSpace(name)));
            out.values = await Promise.all(spaces.map((s) => s.page("p1").evaluate("1 + 1")));
          `,
        );
        expect(out.values).toEqual([2, 2, 2]);
        expect(countLaunches(home)).toBe(2);
      }),
    TEST_TIMEOUT_MS,
  );

  // Bun before 1.4 closes a dead child's extra pipes again at garbage
  // collection, which cuts the relaunched browser's reused fds. The daemon
  // rebuilds an evaluated function from its source text, so a source with a
  // leading `Bun.gc(true)` collects there, at a known moment.
  test(
    "the relaunched browser survives the daemon's garbage collections",
    () =>
      withHome(async (home) => {
        const out = await runScript(
          home,
          `
            await taskSpace("first");
            process.kill(browserPid(), "SIGKILL");
            const page = (await taskSpace("second")).page("p1");
            const collect = Object.assign(() => 2, { toString: () => "(Bun.gc(true), () => 1 + 1)" });
            // The dead browser stays referenced until the daemon's own
            // EXIT_WAIT_MS (2s) timer has run.
            await sleep(2500);
            for (let i = 0; i < 5; i++) {
              await page.evaluate(collect);
              await sleep(50);
            }
            out.value = await page.evaluate("1 + 1");
          `,
        );
        expect(out.value).toBe(2);
        expect(countLaunches(home)).toBe(2);
      }),
    TEST_TIMEOUT_MS,
  );

  test(
    "a browser that ends during launch gets one retry",
    () =>
      withHome(async (home) => {
        const out = await runScript(
          home,
          `out.value = await (await taskSpace("a")).page("p1").evaluate("1 + 1");`,
          { EGO_BROWSER_CHROMIUM_PATH: flakyChromium(home, "1") },
        );
        expect(out.value).toBe(2);
        expect(countLaunches(home)).toBe(2);
      }),
    TEST_TIMEOUT_MS,
  );

  test(
    "a browser that ends on every launch fails after exactly one retry",
    () =>
      withHome(async (home) => {
        const out = await runScript(home, `out.message = await failure(taskSpace("a"));`, {
          EGO_BROWSER_CHROMIUM_PATH: flakyChromium(home, "*"),
        });
        expect(out.message).toContain('browser ended twice while opening space "a"');
        expect(out.message).toContain("exitCode=7");
        expect(countLaunches(home)).toBe(2);
      }),
    TEST_TIMEOUT_MS,
  );

  // SIGSTOP parks chromium so newContext() is provably in flight when the
  // SIGKILL lands -- no timing guess about how long newContext() takes.
  const KILL_DURING_NEW_CONTEXT = `
    await taskSpace("before");
    const pid = browserPid();
    process.kill(pid, "SIGSTOP");
    const opening = taskSpace("a").then((s) => s.page("p1").evaluate("1 + 1"));
    const settled = opening.then((value) => ({ value }), (err) => ({ message: err.message }));
    await sleep(500);
    process.kill(pid, "SIGKILL");
    Object.assign(out, await settled);
  `;

  test(
    "a browser that ends during newContext gets one retry",
    () =>
      withHome(async (home) => {
        const out = await runScript(home, KILL_DURING_NEW_CONTEXT);
        expect(out.value).toBe(2);
        expect(countLaunches(home)).toBe(2);
      }),
    TEST_TIMEOUT_MS,
  );

  test(
    "a browser that ends during newContext and again on the retry fails, without a third launch",
    () =>
      withHome(async (home) => {
        const out = await runScript(home, KILL_DURING_NEW_CONTEXT, {
          EGO_BROWSER_CHROMIUM_PATH: flakyChromium(home, "2"),
        });
        expect(out.message).toContain('browser ended twice while opening space "a"');
        expect(countLaunches(home)).toBe(2);
      }),
    TEST_TIMEOUT_MS,
  );

  test(
    "the idle window starts when the browser's end removes the last space",
    () =>
      withHome(async (home) => {
        const out = await runScript(
          home,
          `
            await taskSpace("only");
            out.pid = browserPid();
            process.kill(out.pid, "SIGKILL");
          `,
          { EGO_BROWSER_IDLE_MS: "300" },
        );
        // No further request ever arrives: only the browser's end can have
        // armed the timer.
        expect(await waitFor(() => readLog(home).includes("shutting down: idle for 300ms"), 10000)).toBe(true);
        expect(groupAlive(out.pid)).toBe(false);
      }),
    TEST_TIMEOUT_MS,
  );

  test(
    "idle shutdown ends the relaunched browser, not just the first one",
    () =>
      withHome(async (home) => {
        const out = await runScript(
          home,
          `
            await taskSpace("first");
            out.firstPid = browserPid();
            process.kill(out.firstPid, "SIGKILL");
            const t = await taskSpace("second");
            await t.page("p1").goto("about:blank");
            out.secondPid = browserPid();
            await t.finish({ keep: [] });
          `,
          { EGO_BROWSER_IDLE_MS: "2000" },
        );
        expect(out.secondPid).not.toBe(out.firstPid);
        expect(groupAlive(out.secondPid)).toBe(true);
        expect(await waitFor(() => readLog(home).includes("shutting down: idle"), 10000)).toBe(true);
        expect(await waitFor(() => !groupAlive(out.secondPid), 10000)).toBe(true);
        expect(groupAlive(out.firstPid)).toBe(false);
      }),
    TEST_TIMEOUT_MS,
  );
});
