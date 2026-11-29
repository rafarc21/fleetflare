// #1469 FIX: re-review after the first reviewer stopped. The original feature
// passed one review per repo, ever: reviewSpawn called runSpawn with no
// instance, and runSpawn 409s "studio exists" for ANY registry row —
// including a stopped one. These run the REAL review start wiring
// (routes.ts's reviewDeps) against miniflare's D1, so the exists check is the
// real one; only org policy, the DO provision and the board are faked. A
// fake always-succeeding spawn is what hid the bug, so it is not used here.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { runReviewStart, type ReviewBoard, type ReviewPort, type ReviewRunIndex } from "../src/gate/review-route";
import { reviewDeps } from "../src/studio/routes";
import { listStudios, recordStudio } from "../src/studio/registry";
import type { ReviewConfig } from "../src/gate/config";
import { row } from "./helpers/studio-row";

const REPO = "acme/example";
const HEAD = "c".repeat(40);
// The reviewer id's repo segment is the repo's SHORT name (the same rule
// runSpawn derives the child id from), not the owner prefix.
const REVIEWER = "example--reviewer";

/** A review-opted-in repo whose diff touches code (not docs/lockfiles). */
function port(): ReviewPort {
  let posted: { state: string; description: string } | null = null;
  return {
    pr: async () => ({ headSha: HEAD, baseSha: "b".repeat(40) }),
    changedFiles: async () => ["src/a.ts"],
    reviewConfig: async (): Promise<ReviewConfig> => ({ enabled: true, blockingPaths: [], lead: "claude" }),
    status: {
      mintToken: async () => "tok",
      post: async (_t, _r, _s, state, description) => { posted = { state, description }; },
      get: async () => posted ?? undefined,
    },
  };
}

/** The board: the filed review task numbers, in order. */
function board(): ReviewBoard & { filed: number[] } {
  const filed: number[] = [];
  let n = 41;
  return {
    createTask: vi.fn(async () => { n += 1; filed.push(n); return n; }),
    latestEnvelopeStatus: vi.fn(async () => undefined),
    filed,
  };
}

function index(): ReviewRunIndex & { rec: { headSha: string; studioId: string; task: number } | null } {
  const ix = {
    rec: null as { headSha: string; studioId: string; task: number } | null,
    latest: vi.fn(async () => ix.rec),
    record: vi.fn(async (_r: string, _p: number, run: { headSha: string; studioId: string; task: number }) => { ix.rec = run; }),
  };
  return ix;
}

/** The REAL review start wiring: real spawnDeps (real D1 registry + claim),
 *  real review index, real review spawn. Only the DO provision and the org
 *  policy are faked — no container runs in this test. */
function deps(over: { provisionFails?: boolean } = {}, wake: { ok: true } | { ok: false; error: string } = { ok: true }) {
  const provisioned: string[] = [];
  const woken: string[] = [];
  const d = reviewDeps(env, async () => { throw new Error("no blueprint fetch in this test"); }, async () => ({ ok: true as const, value: "" }), {
    fetchPolicy: async () => ({ org: { edges: { operator: ["reviewer"] }, gates: {} }, roles: ["reviewer"] }),
    provisionChild: async (childId: string) => {
      if (over.provisionFails === true) throw new Error("container would not start");
      provisioned.push(childId);
      const status = row({ id: childId, state: "running", repoSlug: REPO });
      await recordStudio(env, status);
      return status;
    },
    notifyMaestro: async () => {},
  }, async (studioId: string, _prompt: string) => {
    woken.push(studioId);
    return wake;
  });
  return { provisioned, woken, deps: d };
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM fleet_state").run();
  await env.DB.prepare("DELETE FROM review_runs").run();
});

describe("runReviewStart — re-review (#1469 FIX)", () => {
  it("a STOPPED reviewer from a prior review does not block the next review", async () => {
    // The first review's reviewer: stopped, still in the registry. Before the
    // fix, runSpawn's exists check answered 409 for this row forever.
    await recordStudio(env, row({ id: REVIEWER, state: "stopped", repoSlug: REPO }));

    const d = deps();
    const b = board();
    const ix = index();
    const r = await runReviewStart(port(), b, d.deps.spawn, ix, d.deps.reviewerRows, { repo: REPO, pr: 7 });

    expect(r.kind).toBe("started");
    // Same single registry row — re-provisioned, never a second row.
    expect((await listStudios(env)).map((s) => s.id)).toEqual([REVIEWER]);
    expect(d.provisioned).toEqual([REVIEWER]);
  });

  it("the second review reuses the ONE reviewer row: no row per review", async () => {
    await recordStudio(env, row({ id: REVIEWER, state: "stopped", repoSlug: REPO }));
    const d = deps();
    // Two reviews of two PRs, sequentially. Each must start.
    const a = await runReviewStart(port(), board(), d.deps.spawn, index(), d.deps.reviewerRows, { repo: REPO, pr: 1 });
    const b = await runReviewStart(port(), board(), d.deps.spawn, index(), d.deps.reviewerRows, { repo: REPO, pr: 2 });
    expect(a.kind).toBe("started");
    expect(b.kind).toBe("started");
    expect((await listStudios(env)).filter((s) => s.id.startsWith(REVIEWER)).length).toBe(1);
  });

  it("a RUNNING reviewer is reused by wake, never a second spawn", async () => {
    await recordStudio(env, row({ id: REVIEWER, state: "running", repoSlug: REPO }));
    const d = deps();
    const r = await runReviewStart(port(), board(), d.deps.spawn, index(), d.deps.reviewerRows, { repo: REPO, pr: 3 });
    expect(r.kind).toBe("started");
    // No container built, the ONE live reviewer woken with the new task.
    expect(d.provisioned).toEqual([]);
    expect(d.woken).toEqual([REVIEWER]);
    expect((await listStudios(env)).filter((s) => s.id.startsWith(REVIEWER)).length).toBe(1);
  });

  it("a reuse wake that fails leaves the filed task open for the retry", async () => {
    await recordStudio(env, row({ id: REVIEWER, state: "running", repoSlug: REPO }));
    const d = deps({}, { ok: false, error: "no claude session in tmux studio:claude" });
    const b = board();
    await expect(runReviewStart(port(), b, d.deps.spawn, index(), d.deps.reviewerRows, { repo: REPO, pr: 4 }))
      .rejects.toThrow(/review reuse wake failed/);
    // Not closed: a closed task would come back dead from the idempotency
    // lookup on the retry. The open task is the retry's reuse.
    expect(b.filed).toEqual([42]);
  });

  it("a failed spawn leaves the filed task open for the retry (idempotency reuses it)", async () => {
    const d = deps({ provisionFails: true });
    const b = board();
    await expect(runReviewStart(port(), b, d.deps.spawn, index(), d.deps.reviewerRows, { repo: REPO, pr: 9 }))
      .rejects.toThrow(/review spawn failed|container would not start/);
    expect(b.filed).toEqual([42]);
  });

  it("a refused replace RESTORES the stopped row (a capacity refusal loses no record)", async () => {
    await recordStudio(env, row({ id: REVIEWER, state: "stopped", repoSlug: REPO }));
    const d = deps({ provisionFails: true });
    await expect(runReviewStart(port(), board(), d.deps.spawn, index(), d.deps.reviewerRows, { repo: REPO, pr: 19 }))
      .rejects.toThrow(/review spawn failed|container would not start/);
    // The stopped row is back: the refusal did not delete the fleet's only
    // record of this reviewer.
    const back = (await listStudios(env)).find((s) => s.id === REVIEWER);
    expect(back?.state).toBe("stopped");
  });

  it("two starts racing on a STOPPED row: one replace, the loser reuses — one provision", async () => {
    await recordStudio(env, row({ id: REVIEWER, state: "stopped", repoSlug: REPO }));
    const d = deps();
    // Both read "stopped" before either claims. The conditional claim must
    // settle it: exactly one delete-and-respawn, the loser falls back to the
    // winner's live row. Before the claim, both deleted and both spawned:
    // two provisions, one DO.
    const [a, b] = await Promise.all([
      runReviewStart(port(), board(), d.deps.spawn, index(), d.deps.reviewerRows, { repo: REPO, pr: 31 }),
      runReviewStart(port(), board(), d.deps.spawn, index(), d.deps.reviewerRows, { repo: REPO, pr: 32 }),
    ]);
    expect(a.kind).toBe("started");
    expect(b.kind).toBe("started");
    expect((await listStudios(env)).filter((s) => s.id.startsWith(REVIEWER)).length).toBe(1);
    expect(d.provisioned).toEqual([REVIEWER]);
    expect(d.woken.length).toBeLessThanOrEqual(1);
  });
});

describe("runReviewStart — two PRs at once (#1469 FIX)", () => {
  it("two reviews racing with no reviewer row both start (one spawns, one reuses the winner)", async () => {
    const d = deps();
    // Both read "no row" before either spawns, the exact race runSpawn's 409
    // settles. The loser must fall back to reusing the winner, not fail.
    const [a, b] = await Promise.all([
      runReviewStart(port(), board(), d.deps.spawn, index(), d.deps.reviewerRows, { repo: REPO, pr: 11 }),
      runReviewStart(port(), board(), d.deps.spawn, index(), d.deps.reviewerRows, { repo: REPO, pr: 12 }),
    ]);
    expect(a.kind).toBe("started");
    expect(b.kind).toBe("started");
    expect((await listStudios(env)).filter((s) => s.id.startsWith(REVIEWER)).length).toBe(1);
    // Exactly one container built. The loser either reuses the running
    // winner (one wake) or sees it still provisioning (bring-up delivers the
    // task) — both are correct, so the wake count is at most one.
    expect(d.provisioned).toEqual([REVIEWER]);
    expect(d.woken.length).toBeLessThanOrEqual(1);
  });
});

describe("runReviewStart — reviewer mid-bring-up (#1469 FIX)", () => {
  it("a PROVISIONING reviewer starts the review with no wake; bring-up delivers the task", async () => {
    await recordStudio(env, row({ id: REVIEWER, state: "provisioning", repoSlug: REPO }));
    const d = deps();
    const r = await runReviewStart(port(), board(), d.deps.spawn, index(), d.deps.reviewerRows, { repo: REPO, pr: 21 });
    expect(r.kind).toBe("started");
    expect(d.provisioned).toEqual([]);
    expect(d.woken).toEqual([]);
    expect((await listStudios(env)).filter((s) => s.id.startsWith(REVIEWER)).length).toBe(1);
  });
});

describe("runReviewStart — replaced reviewer starts fresh (#1469 FIX)", () => {
  it("a replaced reviewer is provisioned with freshSession AND discardSession", async () => {
    await recordStudio(env, row({ id: REVIEWER, state: "stopped", repoSlug: REPO }));
    const got: { freshSession: boolean; discardSession: boolean }[] = [];
    const d = reviewDeps(env, async () => { throw new Error("no blueprint fetch in this test"); }, async () => ({ ok: true as const, value: "" }), {
      fetchPolicy: async () => ({ org: { edges: { operator: ["reviewer"] }, gates: {} }, roles: ["reviewer"] }),
      provisionChild: async (childId: string, cfg) => {
        got.push({ freshSession: cfg.freshSession === true, discardSession: cfg.discardSession === true });
        const status = row({ id: childId, state: "running", repoSlug: REPO });
        await recordStudio(env, status);
        return status;
      },
      notifyMaestro: async () => {},
    }, async () => ({ ok: true as const }));
    const r = await runReviewStart(port(), board(), d.spawn, index(), d.reviewerRows, { repo: REPO, pr: 51 });
    expect(r.kind).toBe("started");
    // freshSession: never --continue the last review's conversation.
    // discardSession: a reviewer whose last stop was an involuntary platform
    // replacement with a long transcript would otherwise be REFUSED
    // (provision.ts's freshSessionInvoluntaryRefusal) and every later
    // replace-path review would fail. A review session is disposable.
    expect(got).toEqual([{ freshSession: true, discardSession: true }]);
  });
});
