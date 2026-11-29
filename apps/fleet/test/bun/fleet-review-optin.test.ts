// #1492: the shipped root fleet.json turns cloud PR review (#1469) on for this
// repo. Pinned against the REAL gate-config parser and the REAL blocking-path
// matcher, so a malformed review field (which makes the whole gate block parse
// null and breaks every PR) fails here first, not in production.
import { describe, it, expect } from "bun:test";
import { parseGateBlock, type GateConfig } from "../../src/gate/config";
import { reviewBlocking } from "../../src/gate/review";
import FLEET_JSON from "../../../../fleet.json";

const BLOCKING_PATHS = [
  "apps/fleet/migrations/**",
  "apps/fleet/src/gate/**",
  "apps/fleet/scripts/deploy.sh",
];

// Parse once; a null block is the malformed-config failure this test exists to
// catch, so the parse assertion runs before any field assertion.
const GATE: GateConfig | null = parseGateBlock(FLEET_JSON.gate);

describe("root fleet.json review opt-in (#1492)", () => {
  it("the shipped gate block parses (a malformed review field would null it)", () => {
    expect(GATE).not.toBeNull();
  });

  it("review is enabled with lead claude and the exact blocking paths", () => {
    expect(GATE?.review).toEqual({
      enabled: true,
      blockingPaths: BLOCKING_PATHS,
      lead: "claude",
    });
  });

  it("blocking matches migrations, src/gate and deploy.sh, but not docs", () => {
    const paths = GATE?.review?.blockingPaths ?? [];
    expect(reviewBlocking(["apps/fleet/migrations/0001_init.sql"], paths)).toBe(true);
    expect(reviewBlocking(["apps/fleet/src/gate/review.ts"], paths)).toBe(true);
    expect(reviewBlocking(["apps/fleet/scripts/deploy.sh"], paths)).toBe(true);
    expect(reviewBlocking(["docs/operations.md"], paths)).toBe(false);
  });
});
