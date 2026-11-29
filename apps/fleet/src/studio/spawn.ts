// Spawn core — Fleet Spawn P3, Task 2 (R-P3-1/R-P3-2/R-P3-7).
//
// Pure over ports, for the same reason provision.ts is: everything worth
// asserting on lives here, and routes.ts holds only the HTTP shell that wires
// the three ports below to real bindings (registry reads, the blueprint
// fetch, the STUDIO DO stub). Nothing in this file imports "@cloudflare/
// sandbox", touches `env`, or knows a DurableObjectNamespace exists.
//
// The one rule this file exists to enforce is R-P3-1: **the Worker is law**.
// A role file's `may_spawn` frontmatter is advisory documentation that lives
// inside the container an agent controls; org.json's `edges`, fetched
// server-side at the blueprint's pinned ref, is the only thing checked here.
// A studio proves WHICH role it is by presenting the spawn token minted for
// it at provision — the Worker resolves the parent from that token, never
// from anything in the request body.

import { buildStudioId, nextFreeInstance, parseStudioId } from "./ids";
import { fetchOrgCached, fetchFleetJsonCached, hashSpawnToken, maySpawn, type Org } from "./org";
import { FLEET_JSON_PATH, FLEET_JSON_DEFAULT_REF, ORG_JSON_PATH } from "./provision";
import { launchOrStartRefusalResponse } from "./rpc-failure";
import type { ProvisionConfig, StudioStatus } from "./types";
// Pure, Env-free — the model pool registry (POOL/modelByKey) carries no
// binding of its own, so importing it does not break this file's "imports
// no Env" property (see this file's own header).
import { modelByKey } from "../llm/models";
import type { GateConfig } from "../gate/config";

/**
 * R-P3-7: the machine surface's credential. Spawn calls originate inside
 * containers, which hold no Access service token and sit outside the Access
 * app's `/studio` path scope — so /fleet/spawn is authenticated by this
 * header alone. Header names are case-insensitive per the Fetch spec, and
 * `Headers.get` normalises, so the casing here is cosmetic (it matches what
 * container/studio-fleet will send).
 */
export const SPAWN_TOKEN_HEADER = "X-Fleet-Spawn-Token";

/**
 * The parent identity recorded on an operator-initiated spawn (POST
 * /studio/spawn, behind Access). Not a studio id — the human has no studio —
 * so it is also the role name looked up in org.json's `edges`, which is what
 * lets the operator's own spawn rights be declared in the same file, in the
 * same shape, as every agent's.
 *
 * Review round 1, Important 1: because this doubles as a ROLE name, it is
 * also a name a studio could legitimately be provisioned into —
 * `websites--operator` is a perfectly valid studio id. resolveSpawnParent
 * therefore refuses to resolve any token to a parent with this role: the
 * operator's edges are the human's, and a machine token must never inherit
 * them. Enforced now, before Task 3 adds the `operator` edge to the real
 * org.json and makes the collision live.
 */
export const OPERATOR_ID = "operator";

// `fsp_` + exactly 64 lowercase hex — the exact shape org.ts's mintSpawnToken
// produces, nothing looser.
const SPAWN_TOKEN_RE = /^fsp_[0-9a-f]{64}$/;

/**
 * Shape gate applied to the presented header BEFORE it is hashed. Two
 * reasons, and only the second is about security:
 *   - a mistyped/empty/absent header costs one regex instead of a SHA-256
 *     and a full registry scan;
 *   - it keeps the hash comparison downstream honest. The stored value is a
 *     digest the caller cannot steer, which is why a plain `===` on hex is
 *     the right compare there (see hashSpawnToken's own doc comment) — but
 *     that argument only holds for inputs that actually go through the
 *     digest. Rejecting everything that is not token-shaped means the only
 *     values ever hashed are ones with 32 bytes of entropy behind them.
 */
export function isSpawnTokenShaped(raw: string | null): raw is string {
  return raw !== null && SPAWN_TOKEN_RE.test(raw);
}

// Fleet Spawn P3, Task 4 (R-P3-3): the spec's own default (100 studios fits
// default account limits — see the design doc's own math). Exported so both
// call sites (routes.ts's direct-provision cap and this file's own runSpawn)
// and the test suite reference the SAME number rather than a re-typed copy.
export const DEFAULT_MAX_STUDIOS = 100;

/** Issue #81: what the cap counts. A `stopped` row (destroy keeps it) runs no
 *  container; 62 of them held a fleet at 100/100 with 3 studios running. A
 *  `host:"local"` row (fleet task #1248) runs no container either — it lives
 *  on the operator's Mac — so it never counts toward DEFAULT_MAX_STUDIOS. */
export function liveStudioCount(rows: StudioStatus[]): number {
  return rows.filter((r) => r.state !== "stopped" && r.host !== "local").length;
}

/**
 * Parses `env.MAX_STUDIOS` into the fleet-wide studio cap. Defensive by
 * design, same posture as every other env-sourced numeric this codebase
 * parses (e.g. do.ts's syncDeps `Number(env.BURN_ALERT_OUTPUT_TOKENS_5H ??
 * "0")`) taken one step further: a cap is a SAFETY limit, so a malformed
 * value must fail toward the safe default, never toward "no cap at all" —
 * `Number("")` is `0`, which would 409 every future spawn/provision
 * forever, and a negative or non-integer value is nonsensical as a count.
 * Absent is the ordinary case (no `vars` entry — see Env.MAX_STUDIOS's own
 * doc comment) and returns the default silently; anything PRESENT but
 * unusable is logged so a typo'd `vars` entry doesn't fail silently into a
 * cap nobody chose.
 */
export function resolveMaxStudios(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_MAX_STUDIOS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`MAX_STUDIOS="${raw}" is not a positive integer — using default ${DEFAULT_MAX_STUDIOS}`);
    return DEFAULT_MAX_STUDIOS;
  }
  return n;
}

/** Who the Worker decided is asking. Never built from request-body fields. */
export interface SpawnParent {
  /** Studio id, or OPERATOR_ID. Recorded as the child's `spawnedBy`. */
  id: string;
  /** Repo segment the child id is derived from — the parent's own. */
  repo: string;
  /** Role looked up on the left-hand side of org.json's `edges`. */
  role: string;
  /**
   * Dynamic repo selection (P4a): the full `owner/repo` the CHILD will
   * clone. Absent means the fleet default (runProvision's own fallback) —
   * which is every studio that predates this feature.
   *
   * For /fleet/spawn this is INHERITED from the calling studio's own
   * registry row, never taken from the request: a container must not be
   * able to point its child at a repo the Worker did not already bind its
   * parent to. For /studio/spawn it is whatever repo.ts's resolveWorkRepo
   * verified for the operator — the two spawn routes differ in where the
   * parent comes from, and this field follows the same rule.
   */
  repoSlug?: string;
  /**
   * #1070: the parent's own lead type, from its registry row. A glm-led
   * parent's members inherit the glm shape when the spawn request names no
   * leadType — otherwise they get the Claude OAuth token and draw the
   * Claude slot. Absent for the operator and for a claude-led or pre-#249
   * parent, which keeps those spawns byte-identical to today.
   */
  leadType?: "claude" | "glm";
}

export interface SpawnDeps {
  /** Registry rows (registry.ts's listStudios) — the parent lookup's haystack
   *  and the child-exists check's source of truth. */
  listStudios: () => Promise<StudioStatus[]>;
  /** org.json + fleet.json's role list at the blueprint's pinned ref — see
   *  resolveSpawnPolicy below for the real wiring. Throwing is a meaningful
   *  outcome (503, never a silent allow). */
  fetchPolicy: () => Promise<SpawnPolicy>;
  /** #1247: the "owner/repo" slugs gated in (env.GATE_RUNNER_REPOS, parsed).
   *  Absent = no spawn gate enforcement (every caller that predates this
   *  feature). */
  gatedRepos?: string[];
  /** #1247: the gated repo's default-branch gate config, or null when none is
   *  valid (the #1132 silent-skip this refuses instead). Absent = no check. */
  gateBlock?: (repoSlug: string) => Promise<GateConfig | null>;
  /** The EXISTING provision path (R-P3-2: "no new provisioning machinery"):
   *  routes.ts wires this to `getStudioStubForRow(env, {id: childId,
   *  doClass: realDoClassForRole(env, cfg.role)}).provision(cfg)` — a spawn
   *  always allocates a FRESH id, so there is no recorded row to defer to
   *  yet (issue #107: which STUDIO/STUDIO_BIG namespace the child's own role
   *  resolves to going forward — see profile.ts; round 2 fixed this to also
   *  check env.STUDIO_BIG's actual presence, not just role). */
  provisionChild: (childId: string, cfg: ProvisionConfig) => Promise<StudioStatus>;
  /**
   * P4a-2 (brief pickup): the board read that turns `{task: <n>}` into the
   * brief block a child studio boots with. Injected rather than called
   * directly for the same reason every other dependency here is — this file
   * imports no `Env` and makes no network call of its own. routes.ts wires it
   * to src/board/routes.ts's briefPromptResolver.
   *
   * Required, not optional: a spawn route that could silently forget to wire
   * this would answer "spawned" to a task-bearing request and hand the studio
   * nothing, which is the exact failure this feature exists to remove.
   */
  resolveBrief: (studioId: string, repoSlug: string | undefined, task: number) =>
    Promise<{ ok: true; value: string } | { ok: false; status: number; message: string }>;
  /**
   * Phase 2, task 4: the "studio spawned" arm of the design spec's re-arm
   * list. A spawn is the one re-arm trigger that produces no GitHub delivery
   * of its own — a task assignment, a PR and an operator wake all arrive
   * through some other path, so without this a fleet that went quiescent and
   * then grew a new studio would stay unsupervised until something touched
   * the board.
   *
   * Required, not optional, for the same reason `resolveBrief` above is: a
   * wiring that could be silently forgotten would leave the fleet
   * unsupervised with nothing to say so.
   */
  notifyMaestro: (studioId: string, prompt: string) => Promise<void>;
  /**
   * Fleet Spawn P3, Task 4 (R-P3-3): the resolved fleet-wide cap
   * (`resolveMaxStudios(env.MAX_STUDIOS)` — see that function's own doc
   * comment). Resolved once per request by routes.ts's `spawnDeps`, not
   * re-read from `env` on every call inside this file — this file imports
   * no `Env` (see this file's own header: "nothing in this file ... touches
   * `env`"), so the parsed number is the only shape the cap can cross that
   * boundary in.
   */
  maxStudios: number;
  /**
   * Issue #296: claim `childId` atomically before anything is provisioned
   * (routes.ts wires it to registry.ts's claimStudioRow, a D1
   * insert-if-absent). Resolves to the claim's release, or null when another
   * spawn already holds the id. Reading the registry and then creating was
   * not atomic: two concurrent `"next"` spawns both allocated `--2` and the
   * idempotent DO provision gave two tasks one lead.
   */
  claimStudioId: (childId: string, placeholder: StudioStatus) => Promise<(() => Promise<void>) | null>;
  /**
   * #717: model pool assignment — when `readLeadTypeRequest`'s `--lead
   * kimi|deepseek` (or `glm`, which pins the pool's own glm id rather than
   * leaving the main-model pick to the router's round-robin default)
   * resolves a POOL model, this persists it as `claimed.full`'s
   * `lead-model:<childId>` flag, right after `provisionChild` succeeds —
   * see runSpawn's own call site for why the ordering matters. routes.ts
   * wires this to model-store.ts's `setAssignedModel(env.DB, ...)`; this
   * file imports no `Env` of its own (see this file's own header), so the
   * D1 write happens on the other side of this port, same as every other
   * dependency here.
   */
  assignModel: (studioId: string, modelId: string) => Promise<void>;
}

/**
 * Resolves the calling studio from the token it presented: shape-check,
 * hash, then find the registry row whose stored `spawnTokenHash` matches.
 * `null` means "not authenticated" for every distinguishable reason —
 * absent, malformed, unknown, a matched row whose id is not a parseable
 * `<repo>--<role>`, or one whose role is the operator literal — deliberately
 * collapsed into one outcome so the 401 body cannot be used to probe which
 * tokens exist.
 *
 * A registry scan, not a per-request fan-out to every StudioDO: rows are
 * already read as one D1 query for `fleet ls`/the grid, and asking each DO
 * for its own token would be one RPC per studio per spawn call (100 at
 * R-P3-3's scale) AND would put the raw token on the wire repeatedly.
 */
export async function resolveSpawnParent(
  rows: StudioStatus[], presented: string | null,
): Promise<SpawnParent | null> {
  if (!isSpawnTokenShaped(presented)) return null;
  const hash = await hashSpawnToken(presented);
  // The truthiness guard is load-bearing, not decorative: a registry row
  // written before this field existed parses back from D1 with
  // `spawnTokenHash` ABSENT — `undefined`, not `null` — and `undefined ===
  // hash` is false only because `hash` is always a 64-char string. Stating
  // the invariant here means a future change to what `hash` can be (an empty
  // string from a bug, say) cannot silently turn every legacy row into a
  // wildcard match.
  const row = rows.find((r) => Boolean(r.spawnTokenHash) && r.spawnTokenHash === hash);
  if (!row) return null;
  const id = parseStudioId(row.id);
  if (!id) return null;
  // Review round 1, Important 1 — namespace collision. See OPERATOR_ID.
  if (id.role === OPERATOR_ID) {
    console.error(`spawn: refusing to resolve ${row.id} — a studio may not hold the operator role`);
    return null;
  }
  // Dynamic repo selection (P4a): the child inherits the parent's own bound
  // repo. `null` (a pre-P4a row) reads as `undefined` — "the fleet default"
  // — which is exactly what that studio was cloned from.
  return {
    id: row.id, repo: id.repo, role: id.role, repoSlug: row.repoSlug ?? undefined,
    ...(row.leadType === "glm" ? { leadType: "glm" as const } : {}),
  };
}

/**
 * Everything a spawn decision needs from the blueprint. Two files, because
 * they answer two different questions and can disagree:
 *   - `org` (org.json) — MAY this parent create this role?
 *   - `roles` (fleet.json) — is this role something this fleet can actually
 *     run at all?
 * Review round 1, Important 2: the shipped pair is already inconsistent
 * (org edges `cto -> [release, qa, dev]`, fleet.json `roles: ["pilot",
 * "scratch"]` as of Task 4 — release/qa/dev/cto remain undeclared there), so
 * this is not a hypothetical. See fleet/blueprint/README.md for the
 * coherence rule this inconsistency is measured against: declared roles are
 * the roles with files, org edges are free to lead future work.
 */
export interface SpawnPolicy {
  org: Org;
  /** fleet.json's declared roles — the same list provision's own
   *  assertRoleInFleet checks against, read here so an undeclared role is
   *  refused BEFORE a container is ever started. */
  roles: string[];
}

/**
 * Resolves the spawn policy the way provision.ts already resolves the role
 * file: read fleet.json from the TARGET repo at its default branch
 * (fleet.json is the thing that names the pinned ref, so there is nothing to
 * resolve it with), then read org.json from the blueprint repo at
 * fleet.json's own `blueprint.ref`. Never at a caller-supplied ref — a spawn
 * request that could choose which org chart it is judged against would not
 * be an org chart.
 *
 * BOTH halves now go through org.ts's cache (5 min TTL, stale-on-error,
 * 60s never-successful backoff floor — org.json via fetchOrgCached,
 * fleet.json via fetchFleetJsonCached). fleet.json used to be read live on
 * every call, deliberately — the reasoning was "one small read per spawn
 * call, and caching it would pin the ref against exactly the change an
 * operator makes to move the fleet forward" — but that argument assumed
 * every caller was Access-gated and human-paced (POST /studio/spawn).
 * Fleet Spawn P3, Task 4 (R-P3-3, review carry from Task 2's I4): /fleet/spawn
 * is neither — it is network-reachable and authenticated by a token a
 * CONTAINER holds, so an uncached fleet.json read amplifies against the
 * shared GitHub installation's rate limit exactly the way an uncached
 * org.json read would (Task 2's own carry, already closed for org.json).
 * The tradeoff this cache accepts is the same one org.json's own cache
 * already made: `roles` (and the blueprint ref/repo) can lag a fleet.json
 * edit by up to the TTL, not take effect on the very next spawn call.
 */
export async function resolveSpawnPolicy(
  fetchFile: (repo: string, path: string, ref: string) => Promise<string>, targetRepo: string,
): Promise<SpawnPolicy> {
  const fleet = await fetchFleetJsonCached(
    { fetchFleetJsonFile: (repo: string, ref: string) => fetchFile(repo, FLEET_JSON_PATH, ref) },
    targetRepo, FLEET_JSON_DEFAULT_REF,
  );
  const org = await fetchOrgCached(
    { fetchOrgFile: (ref: string) => fetchFile(fleet.blueprint.repo, ORG_JSON_PATH, ref) },
    fleet.blueprint.ref,
  );
  return { org, roles: fleet.roles };
}

/**
 * The spawn itself, shared verbatim by both routes — only the `parent`
 * differs (token-resolved for /fleet/spawn, the OPERATOR_ID literal for
 * /studio/spawn). Callers have already authenticated and parsed the body;
 * this owns everything from validating the requested role onward.
 *
 * Order is deliberate: role validity (cheap, no I/O) -> org edge -> role
 * declared in fleet.json -> exists. The edge check comes FIRST of the three
 * policy checks so a caller with no right to spawn a role cannot use the
 * 403/400/409 differences to enumerate either fleet.json's roles or which
 * studios the fleet is running.
 */
/**
 * The `instance` request field — issue #269's whole wire surface.
 *
 * Three accepted values, and each one means something a caller actually
 * needs:
 *   - ABSENT: instance 1. Byte-for-byte the pre-#269 behaviour, including the
 *     409 when that studio already exists, which is what makes every existing
 *     caller (`fleet spawn <role>`, `ff <role>`, container/studio-fleet, every
 *     test) unchanged by this feature.
 *   - `"next"`: the Worker allocates the lowest free instance. Used by
 *     `fleet spawn <role> --new`, which wants a studio and does not care which
 *     number it gets — one round trip, and the answer comes back on the row.
 *   - a positive integer: that exact instance, 409 if taken. Used by
 *     `ff <role> --new "<task>"`, which has to know the id BEFORE it spawns
 *     (the task is assigned to it by label, and runSpawn verifies the label
 *     names the child it is building), so it allocates client-side off the
 *     listing it already fetched and lets the 409 settle any race.
 *
 * `null` out means "malformed" — a float, a zero, a negative, a numeric
 * string, any other string. Never coerced: `instance: "2"` from a caller that
 * forgot to parse its own argv is a bug worth a 400, not a studio.
 */
export function readInstanceRequest(body: unknown): number | "next" | null {
  const raw = (body as { instance?: unknown } | null)?.instance;
  if (raw === undefined || raw === null) return 1;
  if (raw === "next") return "next";
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) return null;
  return raw;
}

/**
 * Fleet task #1248: the `local` request field — a local studio runs on the
 * operator's Mac, not in a container, and only WHERE differs. `undefined`
 * out when the field is absent or null (cloud, byte-compat — the ordinary
 * case, same "absent means today's behaviour" contract readInstanceRequest/
 * readLeadTypeRequest already keep). `null` out on malformed: `local`
 * truthy but `localPath` not a non-empty string — a local spawn cannot
 * proceed without naming the clone path, so a missing one is a 400, never a
 * silently-ignored field. Else the local shape itself.
 */
export function readLocalRequest(body: unknown): { local: true; localPath: string } | undefined | null {
  const local = (body as { local?: unknown } | null)?.local;
  if (local === undefined || local === null) return undefined;
  if (!local) return undefined;
  const localPath = (body as { localPath?: unknown } | null)?.localPath;
  if (typeof localPath !== "string" || localPath.length === 0) return null;
  return { local: true, localPath };
}

/**
 * Issue #249: the `leadType` request field — `fleet spawn --lead glm`'s
 * whole wire surface, on BOTH spawn routes (`/studio/spawn`'s operator body
 * and `/fleet/spawn`'s machine body both resolve to this one `runSpawn`
 * core). `undefined` out means "absent/null" — the ordinary case, every
 * caller that predates this field, and the default `StudioStatus.leadType`
 * itself already treats as `"claude"`. `null` out means "malformed" — any
 * other string, or any non-string — never coerced: a typo'd
 * `leadType: "gpt4"` is a 400 worth seeing, not a silently-ignored claude
 * studio.
 *
 * #717: the model pool added two more accepted keys — `"kimi"` and
 * `"deepseek"` — and widened the return shape from a bare string to
 * `{leadType, model?}`, since both of those (and `"glm"` itself) now also
 * carry a POOL MODEL to pin as the studio's main model (never just "glm, let
 * the round-robin default pick"). `"claude"` carries no `model` field at
 * all — the key is OMITTED, not set to `undefined`, so a caller spreading
 * this object never sends a stray `model: undefined` key. `modelByKey` is
 * pure and Env-free (models.ts), so this file's own "imports no Env" rule
 * (see header) still holds.
 */
export function readLeadTypeRequest(
  body: unknown,
): { leadType: "claude" | "glm"; model?: string } | undefined | null {
  const raw = (body as { leadType?: unknown } | null)?.leadType;
  if (raw === undefined || raw === null) return undefined;
  if (raw === "claude") return { leadType: "claude" };
  if (raw === "glm" || raw === "kimi" || raw === "deepseek") {
    const model = modelByKey(raw);
    // Registry miss here would mean this fleet's own pool shrank below what
    // this function still advertises accepting — a deployment fault, not a
    // caller mistake, but still never a 500: falls through to the ordinary
    // "malformed" null, same as any other unrecognised string.
    return model ? { leadType: "glm", model: model.id } : null;
  }
  return null;
}

/**
 * Issue #59: may studio `parent` DIRECT studio `targetId` — file a task for
 * it, hand it one, resume it? The same gate runSpawn applies (maySpawn over
 * org.json edges, caller role -> target ROLE; every instance inherits its
 * role's edges), plus the two facts spawn gets for free by building the child
 * id itself: the target lives in the caller's own repo segment, and is not
 * the caller. Pure; the caller has already resolved `org` server-side.
 */
export function mayDirect(
  org: Org, parent: SpawnParent, targetId: string,
): { ok: true } | { ok: false; status: number; message: string } {
  const target = parseStudioId(targetId);
  if (!target) return { ok: false, status: 400, message: `${JSON.stringify(targetId)} is not a studio id` };
  if (target.full === parent.id) {
    return { ok: false, status: 403, message: "a studio does not direct itself — report your own work with an envelope" };
  }
  if (target.repo !== parent.repo || !maySpawn(org, parent.role, target.role)) {
    return { ok: false, status: 403, message: `${target.full} is outside ${parent.id}'s org-chart edges` };
  }
  return { ok: true };
}

/**
 * Issue #59: `{role, instance, resume: true}` on /fleet/spawn — start a
 * STOPPED studio again. The gate is runSpawn's own, in runSpawn's own order
 * (shape, then org edge BEFORE any existence check, so a caller with no edge
 * learns nothing about which studios exist). The start is the StudioDO's own
 * provision(), the same call the operator's POST /studio/:id/provision makes:
 * rescue discovery, the start gate, bring-up delivery of the latest assigned
 * brief — nothing here is a second way to start a container.
 *
 * Narrower than the operator route on purpose: only a `stopped` row (a live
 * lead is never re-provisioned from under it), never a new id (that is
 * spawn), and only a studio bound to the caller's own work repo.
 */
/**
 * Issue #59 review round 1: how long after a studio STOPPED it may be
 * resumed. Bounds a park <-> resume cycle to one container start per window,
 * whatever drives it.
 */
export const RESUME_COOLDOWN_MS = 10 * 60_000;

/** runResume's ports: spawn's, plus the two only a resume needs. */
export interface ResumeDeps extends SpawnDeps {
  /**
   * Atomically flip the registry row `stopped` -> `provisioning` (routes.ts
   * wires registry.ts's claimStoppedRow, a conditional D1 UPDATE). Resolves
   * to the release (flip back, only while still `provisioning`), or null when
   * the row was no longer `stopped` — another resume won. Without it, the row
   * reads `stopped` for the whole multi-minute provision, and a retried
   * resume starts a second bring-up.
   */
  claimStopped: (studioId: string) => Promise<(() => Promise<void>) | null>;
  now: () => Date;
}

export async function runResume(deps: ResumeDeps, parent: SpawnParent, body: unknown): Promise<Response> {
  const requested = (body as { role?: unknown } | null)?.role;
  if (typeof requested !== "string" || requested.length === 0) return new Response("bad role", { status: 400 });
  const roleProbe = parseStudioId(buildStudioId({ repo: parent.repo, role: requested }));
  if (!roleProbe || roleProbe.role !== requested) return new Response("bad role", { status: 400 });
  const wanted = readInstanceRequest(body);
  if (wanted === null || wanted === "next") {
    return new Response("resume names one instance — a positive integer, never \"next\"", { status: 400 });
  }
  const target = parseStudioId(buildStudioId({ repo: parent.repo, role: requested, instance: wanted }));
  if (!target) return new Response("bad instance", { status: 400 });

  let policy: SpawnPolicy;
  try {
    policy = await deps.fetchPolicy();
  } catch (err) {
    console.error(`resume: org.json unavailable for ${parent.id}`, err);
    return new Response("org unavailable", { status: 503 });
  }
  const gate = mayDirect(policy.org, parent, target.full);
  if (!gate.ok) return new Response(gate.message, { status: gate.status });
  // Review round 1: the same fleet.json check runSpawn makes — a role the
  // fleet no longer declares is not started again, edge or not.
  if (!policy.roles.includes(requested)) {
    return new Response(`role "${requested}" is not declared in fleet.json roles — not resuming it`, { status: 400 });
  }

  const rows = await deps.listStudios();
  const row = rows.find((r) => r.id === target.full);
  if (!row) return new Response(`no studio ${target.full} — resume never creates one; spawn it`, { status: 404 });
  if (row.host === "local") {
    return new Response(`${target.full} is a local studio — it has no container, so resume is container-only. Re-materialize it with: fleet provision ${target.full}`, { status: 409 });
  }
  if (row.state !== "stopped") {
    return new Response(`${target.full} is ${row.state}, not stopped — resume only starts a stopped studio`, { status: 409 });
  }
  const bound = (row.repoSlug ?? null)?.toLowerCase() ?? null;
  const mine = (parent.repoSlug ?? null)?.toLowerCase() ?? null;
  if (bound !== mine) {
    return new Response(`${target.full} is bound to another work repo than ${parent.id}`, { status: 403 });
  }
  // Review round 1, blocker 1: a destroy is the operator's decision to stop
  // paying for a studio. Only one he PARKED (`fleet destroy --park`) is
  // resumable; a plain destroy, or a row from before the marker, is not.
  if (row.parked !== true) {
    return new Response(
      `${target.full} was destroyed by the operator, not parked — only the operator can start it again ` +
      "(ask with an intent: request envelope)",
      { status: 403 },
    );
  }
  const stoppedAt = row.stoppedAt ? Date.parse(row.stoppedAt) : NaN;
  const opensAt = stoppedAt + RESUME_COOLDOWN_MS;
  if (!Number.isFinite(stoppedAt) || deps.now().getTime() < opensAt) {
    return new Response(
      `${target.full} is in its resume cooldown — ` +
      (Number.isFinite(stoppedAt) ? `resumable from ${new Date(opensAt).toISOString()}` : "its stop time is unknown"),
      { status: 409 },
    );
  }

  // Merge with main (#81): the cap counts LIVE studios, so this stopped row
  // is free and a resume makes it live. Only the operator's own provision
  // may heal past the cap; a studio's resume may not.
  const live = liveStudioCount(rows);
  if (live >= deps.maxStudios) {
    return new Response(
      `fleet is at capacity (${live}/${deps.maxStudios} live studios) — cannot resume "${target.full}"`,
      { status: 409 },
    );
  }

  // Review round 1 (M1): one resume at a time — see ResumeDeps.claimStopped.
  const release = await deps.claimStopped(target.full);
  if (release === null) return new Response(`${target.full} is already being resumed`, { status: 409 });
  // No `spawnedBy`: a resume does not re-parent the studio. No `briefPrompt`:
  // bring-up falls back to the latest task assigned to it on the board.
  let status: StudioStatus;
  try {
    status = await deps.provisionChild(target.full, {
      repo: target.repo, role: target.role,
      ...(target.instance === 1 ? {} : { instance: target.instance }),
      repoSlug: parent.repoSlug,
    });
  } catch (err) {
    // Cleanup runs regardless of what provisionChild threw — the claim must
    // never outlive the call that would have used it, refusal or not.
    await release();
    // Issue #217 review round 2: provisionChild is wired (routes.ts's
    // spawnDeps) to the SAME `stub.provision(cfg)` RPC call routes.ts's own
    // provision/restart routes already catch this refusal for — reached here
    // via /fleet/spawn's {resume: true} body instead of POST
    // /studio/:id/provision, same underlying DO method, same two named
    // refusals (LaunchRefusedError/StartRefusedError), same bare-rethrow bug
    // otherwise. See launchOrStartRefusalResponse's own doc comment
    // (rpc-failure.ts).
    const refusal = launchOrStartRefusalResponse(err);
    if (refusal) return refusal;
    throw err;
  }
  return Response.json(status);
}

/** Issue #296: how many numbers a `"next"` spawn tries after losing races. */
const MAX_CLAIM_ATTEMPTS = 20;

/** #1247 (refs #1132): the one-line refusal for a gated repo with no valid
 *  gate block. Names the fix — add a `gate` block to the repo's root
 *  fleet.json (or a `gates[repo]` entry in the fleet repo) — so the operator
 *  sees how to fix it, never a bare 400. */
export function spawnGateConfigRefusal(repoSlug: string): Response {
  return new Response(
    `${repoSlug} is gated (GATE_RUNNER_REPOS) but its default-branch gate config has no valid gate block — ` +
    "add a `gate` block to its fleet.json (or a `gates` entry in the fleet repo) before spawning a studio there",
    { status: 400 },
  );
}

export async function runSpawn(deps: SpawnDeps, parent: SpawnParent, body: unknown): Promise<Response> {
  const requested = (body as { role?: unknown } | null)?.role;
  if (typeof requested !== "string" || requested.length === 0) {
    return new Response("bad role", { status: 400 });
  }
  // parseStudioId is the id grammar's single source of truth — deriving the
  // child id and validating the role are therefore the same step. It also
  // rejects a role that smuggles the `--` delimiter (`release--extra` would
  // otherwise produce an id that parses back to a DIFFERENT repo/role pair
  // than the one this request was authorised for); the explicit `role`
  // comparison pins that property rather than leaving it implied by the
  // regex.
  //
  // Issue #269 keeps this check exactly as load-bearing as it was: `requested`
  // must be a BARE role, so `pilot--2` in the `role` field is a 400 rather
  // than an instance smuggled past the org chart. An instance is named by the
  // `instance` field below and nowhere else, which is what lets
  // `maySpawn(org, parent.role, requested)` stay a judgment about ROLES with
  // no changes at all — every instance inherits its role's own edges.
  const roleProbe = parseStudioId(buildStudioId({ repo: parent.repo, role: requested }));
  if (!roleProbe || roleProbe.role !== requested) return new Response("bad role", { status: 400 });

  // Shape-checked here, resolved to a number after `rows` is read below: an
  // `instance` a caller spelled wrong costs no org.json fetch and no registry
  // scan, the same cheapest-check-first discipline the rest of this function
  // follows.
  const wanted = readInstanceRequest(body);
  if (wanted === null) {
    return new Response(
      `bad instance ${JSON.stringify((body as { instance?: unknown }).instance)} — ` +
      'expected a positive integer or "next"',
      { status: 400 },
    );
  }

  // Issue #249: `fleet spawn --lead glm` — same cheapest-check-first order
  // as `instance` just above, before any org.json fetch or registry scan.
  const leadRequest = readLeadTypeRequest(body);
  if (leadRequest === null) {
    return new Response(
      `bad leadType ${JSON.stringify((body as { leadType?: unknown }).leadType)} — ` +
      'expected "claude", "glm", "kimi" or "deepseek"',
      { status: 400 },
    );
  }

  // Fleet task #1248: `fleet spawn --local` / `ff --local`. Read before any
  // org.json fetch or registry scan, same cheapest-check-first order. Only
  // the claim placeholder and the provisionChild config below carry it —
  // the org/role/instance/brief/claim decision logic is byte-identical to a
  // cloud spawn.
  const local = readLocalRequest(body);
  if (local === null) {
    return new Response(
      `bad localPath ${JSON.stringify((body as { localPath?: unknown }).localPath)} — ` +
      'a local spawn names the clone path',
      { status: 400 },
    );
  }

  // #1070: an explicit `leadType` in the request always wins. Absent, a
  // glm-led parent's member is glm-led too — its container gets no Claude
  // OAuth token and routes through the pool like the lead does. Absent under
  // a claude-led or operator parent, the child stays leadType-less as before.
  const childLeadType = leadRequest?.leadType ?? (parent.leadType === "glm" ? "glm" : undefined);

  // Issue #269 round 2: maestro is a SINGLETON role. A repo has exactly one
  // maestro — wake-events.ts's own maestroIdFor always builds the bare
  // two-segment id, and do.ts's isMaestro() (the sweep gate) only recognizes
  // instance 1 — so a second `x--maestro--2` would run a second, unwoken
  // sweep loop nothing ever talks to. Refused here, before any org.json
  // fetch, same cheapest-check-first order the rest of this function keeps.
  if (requested === "maestro" && wanted !== 1) {
    return new Response('maestro is a singleton role — no "--new" instance', { status: 409 });
  }

  let policy: SpawnPolicy;
  try {
    policy = await deps.fetchPolicy();
  } catch (err) {
    // Static body, and a 503 rather than a 500: the org chart is temporarily
    // unreachable, the request is not wrong, and retrying later is the right
    // client behaviour. The caught error can carry an upstream GitHub message
    // (and, on some failures, a token) — it is logged server-side only, the
    // same posture routes.ts's paste write-failure branch already takes.
    // org.ts's own per-ref backoff is what stops a caller that ignores this
    // from turning a broken pin into unbounded outbound GitHub traffic.
    console.error(`spawn: org.json unavailable for ${parent.id}`, err);
    return new Response("org unavailable", { status: 503 });
  }

  if (!maySpawn(policy.org, parent.role, requested)) {
    return new Response("spawn not permitted by org chart", { status: 403 });
  }

  // #1247 (refs #1132): a gated repo must have a valid default-branch gate
  // block before a studio spawns into it — the old silent skip let a studio
  // run where no PR could ever go green. Only enforced when the deploy wired
  // gatedRepos AND gateBlock; absent = every pre-#1247 caller unchanged.
  const repoSlug = parent.repoSlug;
  if (deps.gatedRepos !== undefined && repoSlug !== undefined
      && deps.gatedRepos.includes(repoSlug.toLowerCase())
      && deps.gateBlock !== undefined) {
    const block = await deps.gateBlock(repoSlug);
    if (block === null) return spawnGateConfigRefusal(repoSlug);
  }

  // Review round 1, Important 2: org.json can edge a role that fleet.json
  // never declared. Provisioning one anyway used to start a real container
  // and only degrade afterwards (provision's own assertRoleInFleet fires
  // after the clone), i.e. a billable studio that could never work and that
  // an operator then has to find and tear down. Refused here instead, with a
  // 400 that names both halves of the mismatch — the caller can do nothing
  // about it, but the human reading the studio's terminal can.
  if (!policy.roles.includes(requested)) {
    return new Response(
      `role "${requested}" is not declared in fleet.json roles [${policy.roles.join(", ")}] — ` +
      "the org chart allows this spawn but the fleet cannot run it; add the role to fleet.json",
      { status: 400 },
    );
  }

  const rows = await deps.listStudios();
  // Issue #269. The instance is resolved HERE, against the rows the two checks
  // below already read, and it is the only thing about this request that
  // depends on what the fleet is currently running.
  //
  // `"next"` means "the lowest free instance for this repo+role", which on a
  // role with nothing running at all is instance 1 — the ordinary
  // `<repo>--<role>` id, with no suffix. `--new` is an opt-in to FINDING a
  // free slot, not a demand for a second one, so it never leaves a hole at 1.
  // Absent means instance 1 explicitly, which is the pre-#269 behaviour: the
  // 409 below still refuses when that id is taken.
  let instance = wanted === "next"
    ? nextFreeInstance(rows.map((r) => r.id), parent.repo, requested)
    : wanted;
  const child = parseStudioId(buildStudioId({ repo: parent.repo, role: requested, instance }));
  // Unreachable with a validated role and a validated instance, and checked
  // anyway: this is the one place an id is minted from three separately
  // validated parts, and a 400 here beats provisioning a studio whose id the
  // rest of the fleet cannot parse back.
  if (!child) return new Response("bad instance", { status: 400 });
  // Fleet Spawn P3, Task 4 (R-P3-3): the fleet-wide cap, checked here rather
  // than inside provision so it governs every entry point that creates a
  // studio (routes.ts's direct POST /studio/:id/provision runs the
  // equivalent check itself, right before its own DO dispatch). The brake
  // this comment used to describe — wrangler.jsonc's `max_instances` on the
  // StudioDO container class, alone, with no app-level check at all — is
  // gone: that value is now raised to match DEFAULT_MAX_STUDIOS (5 -> 100,
  // same commit that added this check) and demoted to a platform-level
  // backstop UNDER this one, not the only brake. A route-level 409 like this
  // is strictly better than the old failure mode (max_instances refusing the
  // CONTAINER produced a degraded studio, not a clean rejection) — this
  // check is what makes that the normal case again, not just the rare one.
  const live = liveStudioCount(rows);
  if (live >= deps.maxStudios) {
    return new Response(
      `fleet is at capacity (${live}/${deps.maxStudios} live studios) — cannot spawn "${child.full}"`,
      { status: 409 },
    );
  }
  if (rows.some((r) => r.id === child.full)) return new Response("studio exists", { status: 409 });

  // Issue #296: the registry read above is a snapshot, not a lock. The id is
  // CLAIMED atomically (claimStudioId: a D1 insert-if-absent of the child's
  // own registry row). `"next"` that loses a race moves on to the next number;
  // an explicit instance that loses answers the same 409 as the check above.
  let release: (() => Promise<void>) | null = null;
  let target = child;
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
    // Issue #107 fix-first round 2: no `doClass` here. This file has no
    // `Env` (see this file's own header), so it cannot tell whether
    // env.STUDIO_BIG is actually reachable in THIS deploy — stamping from
    // role alone risked exactly the lie realDoClassForRole's own doc comment
    // (profile.ts) now warns against: a batched-rollout window where
    // "STUDIO_BIG" gets written for a container that was actually created
    // under STUDIO. routes.ts's claimStudioId wrapper (the real
    // spawnDeps.claimStudioId this reaches) computes the write-safe value
    // itself, from this same childId, with Env in hand.
    release = await deps.claimStudioId(target.full, {
      id: target.full, state: "provisioning", tailscaleHost: null, lastRefresh: null, error: null,
      lastRefreshError: null, burn: null, spawnedBy: parent.id, spawnTokenHash: null,
      repoSlug: parent.repoSlug ?? null,
      // Fleet task #1248: the claim placeholder carries the local identity so
      // a reader that hits it before the route's own recordStudio write lands
      // still sees a local row, never a bare cloud placeholder.
      ...(local === undefined ? {} : { host: "local" as const, localPath: local.localPath }),
    });
    if (release !== null || wanted !== "next") break;
    instance = target.instance + 1;
    const next = parseStudioId(buildStudioId({ repo: parent.repo, role: requested, instance }));
    if (!next) return new Response("bad instance", { status: 400 });
    target = next;
  }
  if (release === null) return new Response("studio exists", { status: 409 });
  const claimed = target;
  const releaseClaim = release;

  // P4a-2: the brief, resolved LAST — after every policy check and the
  // exists check, immediately before the container is built. A board read
  // spent on a request that was going to 403 or 409 anyway is wasted, and
  // this ordering also means a task that turns out not to belong to the child
  // refuses BEFORE anything is provisioned rather than after.
  //
  // The studio id checked against the task's assignment label is `claimed.full`
  // — derived here, from the parent's own repo segment and the requested
  // role. A caller names a task NUMBER and nothing else; it cannot name the
  // studio the task is checked against, so it cannot hand a child a task
  // belonging to some other studio.
  let briefPrompt: string | undefined;
  const requestedTask = (body as { task?: unknown } | null)?.task;
  if (requestedTask !== undefined && requestedTask !== null) {
    if (typeof requestedTask !== "number" || !Number.isInteger(requestedTask) || requestedTask <= 0) {
      await releaseClaim();
      return new Response(`bad task ${JSON.stringify(requestedTask)} — expected a positive issue number`, { status: 400 });
    }
    const brief = await deps.resolveBrief(claimed.full, parent.repoSlug, requestedTask);
    if (!brief.ok) {
      await releaseClaim();
      return new Response(brief.message, { status: brief.status });
    }
    briefPrompt = brief.value;
  }

  // `instance` rides the config because provision.ts and do.ts rebuild the id
  // from it (buildStudioId over cfg) rather than being handed `claimed.full`.
  // Omitting it would silently provision instance 1's container under instance
  // N's row.
  //
  // Omitted rather than set to 1 on the ordinary path, the same discipline
  // routes.ts's `projectCard` already follows: absent means 1 to every reader,
  // so an instance-1 spawn sends the byte-identical RPC payload it sent before
  // issue #269 existed.
  //
  // #1469 FIX: `freshSession`/`discardSession` ride the same internal body,
  // consumed by the review route's REPLACE path only — a replaced reviewer
  // starts each review with a fresh session, never `--continue`'ing the
  // previous review's conversation. `discardSession` is required with it: a
  // reviewer whose last stop was an involuntary replacement and whose
  // transcript passes the line threshold would otherwise be REFUSED
  // (provision.ts's freshSessionInvoluntaryRefusal), and a review session is
  // disposable, so the discard is always the right answer here. Absent for
  // every other caller, byte-identical payload.
  const wantsFreshSession = (body as { freshSession?: unknown } | null)?.freshSession === true;
  const wantsDiscardSession = (body as { discardSession?: unknown } | null)?.discardSession === true;
  let status: StudioStatus;
  try {
    status = await deps.provisionChild(claimed.full, {
      repo: claimed.repo, role: claimed.role,
      ...(claimed.instance === 1 ? {} : { instance: claimed.instance }),
      spawnedBy: parent.id, repoSlug: parent.repoSlug, briefPrompt,
      // Fleet task #1248: the local shape rides the ProvisionConfig (as
      // `host`/`localPath`, its own field names) so the route's
      // registerLocalStudio can write the local identity onto the row.
      ...(local === undefined ? {} : { host: "local" as const, localPath: local.localPath }),
      // Issue #249: omitted rather than sent as `"claude"` on the ordinary
      // path, same "absent means today's behaviour" discipline `instance`
      // just above follows — runProvision only ever reads this on a
      // studio's first-ever provision anyway (ProvisionConfig.leadType's
      // own doc comment). #717: only the bare `"claude" | "glm"` half of
      // `leadRequest` rides this RPC — `ProvisionConfig.leadType` has no
      // `model` field of its own; that half is assigned separately, below,
      // only once this write has actually landed.
      ...(childLeadType === undefined ? {} : { leadType: childLeadType }),
      ...(wantsFreshSession ? { freshSession: true } : {}),
      ...(wantsDiscardSession ? { discardSession: true } : {}),
    });
  } catch (err) {
    // A provision that threw may have left nothing but the placeholder: free
    // the id (the release never touches a row provision itself wrote) —
    // regardless of what kind of error this was.
    await releaseClaim();
    // Issue #217 review round 2: same leak, same fix, as runResume's own
    // catch just above and routes.ts's provision/restart/recycle — this
    // `provisionChild` is wired to the identical `stub.provision(cfg)` RPC
    // call, reached via /fleet/spawn or /studio/spawn instead of POST
    // /studio/:id/provision.
    const refusal = launchOrStartRefusalResponse(err);
    if (refusal) return refusal;
    throw err;
  }
  // #717: pin the model pool's own main-model choice for `claimed.full`,
  // AFTER the studio row's first write has actually landed (never before —
  // there is nothing to pin an assignment onto until then) and only when
  // the request named one (`--lead kimi`/`--lead deepseek`, or `--lead
  // glm`'s own id, rather than leaving a bare "glm" to the router's
  // round-robin default). Swallowed on failure, same posture as
  // notifyMaestro just below: a spawn is not undone by a model-store write
  // that fails, and the picker's own unknown-assignment fallback (router.ts
  // defaultModelFor) means a missing flag never leaves this studio stuck.
  if (leadRequest?.model !== undefined) {
    try {
      await deps.assignModel(claimed.full, leadRequest.model);
    } catch (err) {
      console.error(`spawn: model assignment failed for ${claimed.full}`, err);
    }
  }
  // AFTER the child is up, and never before: a wake that announced a studio
  // whose provision then failed would put maestro to work on something that
  // does not exist. A maestro is never woken with its own spawn.
  //
  // Swallowed on failure, deliberately: a spawn is not undone by an
  // unreachable maestro, and the 20-minute sweep re-detects the new studio
  // regardless. The response the caller gets is the child's status either way.
  if (claimed.role !== "maestro") {
    try {
      await deps.notifyMaestro(
        // A repo has ONE maestro — a singleton role — so this is always the
        // bare two-segment id, whatever instance the child is.
        buildStudioId({ repo: claimed.repo, role: "maestro" }),
        `WAKE EVENT(studio.spawned) ${claimed.full} spawned by ${parent.id} state=${status.state}` +
        (briefPrompt === undefined ? "" : ` task=#${String(requestedTask)}`),
      );
    } catch (err) {
      console.error(`spawn: maestro wake failed for ${claimed.full}`, err);
    }
  }
  return Response.json(status);
}
