// #715 Phase 1: the Workflow `gate`. Resolves PR head + base -> reads the gate
// config (load-config.ts: the fleet repo's `gates` map, else the PR repo's own
// fleet.json at the base sha) -> fans one GateRunnerDO leg per container out ->
// fans in to one gate/verdict commit status. The ONLY file in the gate
// runner that mints a GitHub token and posts a real commit status; every
// decision it makes (leg plan, status mapping, leg-result normalisation) lives
// in fanout.ts / leg-run.ts / verdict.ts / config.ts, unit-tested under bun test.
//
// Fan-out is one step per leg, and the step's return value is the leg's
// result. GateRunnerDO answers /run-leg synchronously with the LegResult, so
// the start-<leg> step is the whole leg, and a red leg runs once more as retry-<leg>. A red test is data (state "failure")
// and never throws. Any non-2xx from the DO is infra: the step throws, Workflows
// retries it once, and a second failure becomes that leg's "error". Other legs
// still finish either way.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { Env } from "../env";
import {
  compareFiles, comparePrecheckData, fetchHeadBlobText, fetchRepoFile, getAuthenticatedAppSlug, getBranchSha,
  getDefaultBranch, getPullRequest, issueState, listOpenPulls, listRepoTree,
} from "../github/api";
import { mintRepoToken, repoTokenMinter } from "../github/auth";
import { appJwt } from "../github/app";
import { OPS_DENYLIST_PATH, parseDenylist } from "../leak-gate";
import { resolveOpsRepo } from "../ops-repo";
import {
  GATE_SECRETS_ALLOWLIST_PATH, gateSecretsAllowlistFailure, parseGateSecretsAllowlist, parseTrustOwnApp,
  type GateSecretsAllowlist,
} from "./secrets-config";
import { trustedForSecrets } from "./secrets-scope";
import { capStatusDescription, closedCommitRefs, commitRefWarningSummary, mergePrecheckFailures, precheckBlobs, recheckFailures, scanUnscannableFiles } from "./merge-precheck";
import { laneFilesFromTree, planBunShards } from "./bun-lane";
import BUN_SHARD_TIMINGS from "./bun-shard-timings.json";
import {
  bundleOptedIn, decideGateRun, gateMapHasInvalidEntry, guardSuccessStatus, isAsyncLegsRepo,
  type GateConfig, type SharedHeadLookup,
} from "./config";
import { fleetJsonReader } from "./fleet-json";
import {
  bundleKeyFor, carriedGreenByLeg, greenLegsOf, legsForChangedFiles, outcomeLegs, pendingStatusArgs, planBundleLeg, planFingerprint, planUnionLegs, verdictToStatusArgs,
  type CarryGreen, type OutcomeLeg, type PlanInput, type PlannedLeg,
} from "./fanout";
import { isFleetRepo, loadGateConfig, prConfigChanged } from "./load-config";
import {
  bundleStepEnabled, gateRunnerName, legRequest, legRequestContext, legResultReader, runBundleStep, runLegStep,
  runLegStepPolling, RETRY_LEG_JITTER_MS, type ClaimableBucket, type DispatchOutcome, type LegRequestContext, type LegRunResult, type LegStepConfig, type LegStepContext,
} from "./leg-run";
import { markRunProgress } from "./auto-run";
import { d1RunIndex } from "./auto-run-env";
import {
  announceInfraRerun, infraRerunDecision, launchInfraRerun, recordInfraRerun, rerunInstanceId, rerunStarted, rerunStatusArgs,
} from "./infra-rerun";
import { postGateStatus, STATUS_POST_STEP_CONFIG, type StatusPort } from "./status-post";
import { realStatusPort } from "./status-post-env";
import { aggregateVerdict, type LegResult, type Verdict } from "./verdict";
import { browserLegsToCheck, enforceBrowserLegs, manifestReadFrom, type ManifestRead, verdictEvidenceUrl } from "./browser-leg";
import { evidenceKeyFor } from "./leg-env";
import { finalLegKey } from "./log";

export interface GateWorkflowParams {
  repo: string;
  pr: number;
  /** Set on an auto-rerun (#1119): the run it re-runs. A rerun is never re-run again. */
  rerunOf?: string;
  /** Set on an auto-rerun (#1119): the head the first run gated. A moved head ends the rerun. */
  headSha?: string;
  /** #1230: the prior run's green legs. Valid only while head sha, base sha and
   *  the plan fingerprint all match this run's own resolve — any mismatch is a
   *  full replan (carriedGreenByLeg returns empty), never a stale carry. */
  carryGreen?: CarryGreen;
}

// Vitest shard count comes from the fleet.json gate block (default 8, capped by
// planLegs at MAX_LEGS_PER_PR). vitestCmd's {i}/{n} renders as i/n per shard.

// #1226: every `statusPostFailed` below is now hardcoded `false` at every
// return site that reaches it — a real post failure throws out of run()
// before any `return` executes (postGateStatus's new throw contract), so this
// field can never actually be observed `true` on a completed instance
// anymore. It stays only for the JSON shape's backward compatibility
// (routes.ts forwards it; cli/gate.ts's gateWatchExitCode still branches on
// it) — removing it is a separate, bigger decision outside this fix's scope.
export type GateRunOutcome =
  | {
      state: "success" | "failure" | "error"; description?: string; statusPostFailed: boolean; legs: OutcomeLeg[];
      /** #1230: the plan this run resolved to. Only the two post-plan returns
       *  below set these; the early-return paths (fail/precheck/skip) never
       *  reach a plan, so they carry neither. */
      baseSha?: string; planFingerprint?: string;
      /** #1230 maestro review: the sha this run actually resolved and tested
       *  (`resolved.headSha` from the live resolve-pr step), never an input
       *  echo. The D1 run index's `headSha` is only the dispatch-time label and
       *  can go stale when a run is slow to start and the index's entry is
       *  reused for a later push to the same sha (see routes.ts). */
      headSha?: string;
    }
  | { rerun: string; statusPostFailed: boolean; legs: OutcomeLeg[]; baseSha?: string; planFingerprint?: string; headSha?: string }
  | { skipped: string; statusPostFailed: boolean };

export class GateWorkflow extends WorkflowEntrypoint<Env, GateWorkflowParams> {
  /** The real GitHub calls behind every gate/verdict post in this run. */
  private statusPort(): StatusPort {
    return realStatusPort(this.env);
  }

  async run(event: WorkflowEvent<GateWorkflowParams>, step: WorkflowStep): Promise<GateRunOutcome> {
    const { repo, pr } = event.payload;
    const [owner, repoName] = repo.split("/");
    const mintToken = repoTokenMinter(this.env);

    // Only the SHAs, file list and private flag leave the resolve step. The token
    // is minted inside each step and never returned, because step results persist
    // in Workflow state.
    const resolved = await step.do("resolve-pr", async () => {
      const token = await mintToken(repo);
      const pull = await getPullRequest(token, repo, pr);
      // #1276: the head sha rides on getPullRequest's own GET — one /pulls call
      // instead of two (getPullRequestHeadSha hit the same endpoint). A missing
      // sha keeps getPullRequestHeadSha's old throw contract: never gate on a
      // sha we did not read.
      const headSha = pull.headSha;
      if (headSha === "") throw new Error(`read pull ${repo}#${pr} head failed: no head sha`);
      // The PR's own base branch, not the default branch: a PR into a
      // non-default branch must be gated against that branch.
      const baseSha = await getBranchSha(token, repo, pull.baseRef);
      const compare = await compareFiles(token, repo, baseSha, headSha);
      // #1346 security review r1: the repo's ACTUAL default branch, asked
      // rather than assumed -- one of trustedForSecrets' own four guards is
      // that the PR's base IS that branch, never one the PR author could
      // have created themselves. Only fetched when sameRepo could otherwise
      // matter (a fork PR is never trusted regardless, so this call is pure
      // waste for the by-far most common case, a public repo's fork PRs).
      const defaultBranch = pull.sameRepo ? await getDefaultBranch(token, repo) : "";
      // A private base repo clones through the git proxy in its leg.
      return {
        headSha, baseSha, mergeBaseSha: compare.mergeBaseSha, baseRef: pull.baseRef,
        changedFiles: compare.files, truncated: compare.truncated, private: pull.baseRepoPrivate,
        title: pull.title, body: pull.body,
        // #1346/#1380: gate-scoped secrets gate on these -- none of them a
        // value the PR itself can influence. sameRepo/authorAssociation/
        // authorIsBot/authorLogin read straight off GitHub's own PR identity
        // on the same GET as everything else above; defaultBranch is the
        // repo's own setting.
        sameRepo: pull.sameRepo, authorAssociation: pull.authorAssociation, authorIsBot: pull.authorIsBot,
        authorLogin: pull.authorLogin, defaultBranch,
      };
    });

    // #1380: the two checks that do NOT depend on the OPS file at all --
    // same-repo and default-base -- decide whether EITHER trust path could
    // ever succeed. Unlike before #1380, the file must now be fetched for
    // this check alone too: the bot-app path's own trust decision depends on
    // `trustOwnApp`, which lives in that same file, so "is this PR trusted"
    // can no longer be answered before reading it the way the human-only
    // path could.
    const couldBeTrustedAtAll = resolved.sameRepo && resolved.baseRef === resolved.defaultBranch;

    // #1346: the OPS-repo allowlist (and, #1380, the fleet-wide trustOwnApp
    // opt-in) for gate-scoped secrets, read the same way leak-gate.ts's
    // denylist already is -- never from the PR's own repo, at any sha.
    // Skipped entirely when neither trust path could ever succeed (every
    // leg's grantedSecretNames would be [] regardless of what the file
    // says): one fewer network call on the by-far most common case, and a
    // fork PR (or one against a self-created base) never causes an OPS-repo
    // read at all.
    //
    // null (not {}) means the fetch or parse itself failed -- distinct from a
    // genuinely empty/absent file, which is a deliberate "nothing granted"
    // and parses to {} (secrets-config.ts's own parseGateSecretsAllowlist).
    // null propagates to a whole-run failure below (#1346 security review r1
    // item 3: "allowlist fetch error on a trusted PR -> RED," never a silent
    // fall-through to "grant nothing" when we don't actually know that).
    const opsSecrets: { allowlist: GateSecretsAllowlist; trustOwnApp: boolean } | null = couldBeTrustedAtAll
      ? await step.do("gate-secrets-allowlist", async () => {
        const opsRepo = resolveOpsRepo(this.env);
        if (opsRepo === null) return { allowlist: {}, trustOwnApp: false };
        try {
          const raw = await fetchRepoFile(
            await mintRepoToken(this.env, opsRepo, { permissions: { contents: "read" } }),
            opsRepo, GATE_SECRETS_ALLOWLIST_PATH, "HEAD",
          );
          const parsed = JSON.parse(raw);
          return { allowlist: parseGateSecretsAllowlist(parsed), trustOwnApp: parseTrustOwnApp(parsed) };
        } catch (err) {
          console.warn(`gate-secrets: allowlist fetch/parse failed for ${opsRepo}/${GATE_SECRETS_ALLOWLIST_PATH}: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        }
      })
      : { allowlist: {}, trustOwnApp: false };
    const trustOwnApp = opsSecrets !== null && opsSecrets.trustOwnApp;
    const secretsAllowlist = opsSecrets === null ? null : opsSecrets.allowlist;

    // #1380 security review r1 MED: this Worker's OWN App slug, from `GET
    // /app` -- fetched ONLY when it could actually change the outcome: the
    // author is a bot, the opt-in is on, and this Worker has its own App
    // configured. Any failure here (no App configured, the JWT mint failing,
    // the API call failing) degrades to "slug unknown," which fails CLOSED
    // (deny) in secrets-scope.ts's trustedAppBot, never open.
    const ownAppSlug = couldBeTrustedAtAll && resolved.authorIsBot && trustOwnApp
      && this.env.GITHUB_APP_ID !== undefined
      ? await step.do("gate-secrets-own-app-slug", async () => {
        if (this.env.GITHUB_APP_PRIVATE_KEY === undefined) return undefined;
        try {
          const jwt = await appJwt(this.env.GITHUB_APP_ID!, this.env.GITHUB_APP_PRIVATE_KEY, Date.now());
          return (await getAuthenticatedAppSlug(jwt)) ?? undefined;
        } catch {
          return undefined;
        }
      })
      : undefined;

    // #1346 security review r1 / #1380: sameRepo and default-base alone let
    // any same-repo pusher through (including one who created their own base
    // branch) -- the real gate is trustedForSecrets' full set of conditions,
    // one of two paths depending on whether the author is human or this
    // fleet's own opted-in App.
    // Built once and reused for both legRequestContext call sites below, so
    // the #1380 fields (authorLogin/trustOwnApp/ownAppSlug plus the
    // pre-existing four) are never duplicated out of sync between the
    // bundle-leg dispatch and the ordinary leg dispatch.
    const trustContext = {
      sameRepo: resolved.sameRepo, authorAssociation: resolved.authorAssociation, authorIsBot: resolved.authorIsBot,
      authorLogin: resolved.authorLogin, baseRef: resolved.baseRef, defaultBranch: resolved.defaultBranch,
      trustOwnApp, ownAppSlug,
    };
    const trustedForSecretsFlag = trustedForSecrets(trustContext);

    // #1346 security review r1 item 3: a trusted PR whose allowlist we could
    // not read is NOT "nothing granted" -- it is "we don't know," and this
    // run's legs could silently run without a secret they were meant to get.
    // Fail the whole run red, the same shape a bad/absent gate config already
    // does (decideGateRun's own "fail," below), never a quiet pending-as-if-fine.
    // The decision itself lives in secrets-config.ts's gateSecretsAllowlistFailure
    // (correctness review r1 item 1): this file imports cloudflare:workers, so
    // bun test can never load it to catch a future revert of this `if` directly.
    const allowlistFailure = gateSecretsAllowlistFailure(trustedForSecretsFlag, secretsAllowlist);
    if (allowlistFailure !== null) {
      await step.do("post-secrets-allowlist-failure", STATUS_POST_STEP_CONFIG, async () =>
        postGateStatus(this.statusPort(), repo, resolved.headSha, { state: "failure", description: allowlistFailure }));
      return { state: "failure", description: allowlistFailure, statusPostFailed: false, legs: [] };
    }
    const legSecretsAllowlist: GateSecretsAllowlist = secretsAllowlist ?? {};

    // Whether the repo's own fleet.json changed is decided on CONTENT (#1091
    // review round 2), never on the file list: a rename shows only its new path.
    // It is compared between the PR's MERGE-BASE and its head (#1095 round 3),
    // not the base tip, so a base-only change since the PR branched does not put
    // a PR that never touched fleet.json on the union path. The gate config is
    // read at the PR's BASE sha (never the head), so a PR cannot edit its own
    // gate. The fleet repo's `gates` map is read at HEAD, and at the config sha
    // too for the fleet repo itself. A changed config is also read at its HEAD:
    // the run gates on base legs in full, plus the head's legs that differ from
    // them. A head config that is absent or invalid, or a head gates map with an
    // invalid entry, fails the run, never skips.
    const readFleetJson = fleetJsonReader(mintToken);
    const configChanged = await step.do("fleet-json-changed", async () =>
      prConfigChanged(readFleetJson, repo, resolved.mergeBaseSha, resolved.headSha));
    const base = await step.do("load-config", async () =>
      loadGateConfig({ repo, fleetRepo: this.env.AGENT_REPO, configSha: resolved.baseSha }, readFleetJson));
    const head: GateConfig | null | undefined = configChanged ? await step.do("load-head-config", async () =>
      loadGateConfig({ repo, fleetRepo: this.env.AGENT_REPO, configSha: resolved.headSha }, readFleetJson)) : undefined;
    const headGatesInvalid = configChanged && isFleetRepo(repo, this.env.AGENT_REPO)
      ? await step.do("head-gates-map", async () => gateMapHasInvalidEntry(await readFleetJson(repo, resolved.headSha)))
      : false;

    // An auto-rerun gates the head its first run gated (#1119). A head that moved
    // since then is gated by its own push's run, so this rerun stops here.
    if (event.payload.headSha !== undefined && event.payload.headSha !== resolved.headSha) {
      return { skipped: "head moved since the infra error", statusPostFailed: false };
    }

    const decision = decideGateRun({
      baseSha: resolved.baseSha, changedFiles: resolved.changedFiles, fleetJsonChanged: configChanged, base, head,
      truncated: resolved.truncated, headGatesInvalid,
    });
    // A failure posts on the head: a bad head config, or a base with no gate block (#1132).
    if (decision.action === "fail") {
      await step.do("post-head-invalid", STATUS_POST_STEP_CONFIG, async () =>
        postGateStatus(this.statusPort(), repo, resolved.headSha, { state: "failure", description: decision.description }));
      return { state: "failure", description: decision.description, statusPostFailed: false, legs: [] };
    }
    // #1169: the merge prechecks GitHub auto-merge would otherwise skip —
    // closing keyword + leak scan on title/body/diff/commit identities. Runs
    // before the skip return so a docs-only PR with a keyword still goes red.
    // Fail closed: a missing denylist or scanner error is a red verdict, never
    // a silent pass (leak-gate.ts's own rule).
    const precheck = await step.do("precheck", async () => {
      const token = await mintToken(repo);
      const compare = await comparePrecheckData(token, repo, resolved.baseSha, resolved.headSha);
      const opsRepo = resolveOpsRepo(this.env);
      // #1176: a confirmed-private repo never reads the ops denylist — leaks
      // cannot leave it (board/leak.ts's own skip), so the fetch is pure waste.
      const patterns = resolved.private ? [] : opsRepo === null ? [] : parseDenylist(
        await fetchRepoFile(await mintRepoToken(this.env, opsRepo, { permissions: { contents: "read" } }), opsRepo, OPS_DENYLIST_PATH, "HEAD"));
      // #1400: files GitHub's compare API sent no `patch` for (a 2000+ line
      // diff, a multi-thousand-line generated snapshot) no longer fail the
      // precheck outright — fetch each flagged file's WHOLE HEAD blob and scan
      // it (not a diff against base: deliberately simpler, this is already the
      // rare path). A confirmed-private repo skips the fetch entirely, same
      // reason the leak scan itself skips it — leaks cannot leave it.
      const blobScan = resolved.private
        ? { blobs: [] as string[], unresolved: [] as string[] }
        : await scanUnscannableFiles(compare.files, (filename) => fetchHeadBlobText(token, repo, filename, resolved.headSha));
      // #1400/#1191: only the files scanUnscannableFiles' own fetch attempt
      // left unresolved flow through mergePrecheckFailures' `files` — a file
      // whose blob WAS fetched is no longer "unscannable" (it got scanned,
      // via blobScan.blobs above), so it must not also count here.
      const unresolvedFilenames = new Set(blobScan.unresolved);
      const stillUnscannableFiles = compare.files.filter((f) => unresolvedFilenames.has(f.filename));
      const commitMessages = compare.commits.map((c) => c.message);
      // #1430: a commit keyword naming only already-closed refs closes nothing.
      // #1434 r2: each ref is looked up under its OWN repo's token (memoized) —
      // a foreign repo the App is not installed on fails the mint, which
      // closedCommitRefs reads as an unreadable foreign ref and downgrades to a
      // warning instead of a permanent red. #1434 r3: the warning also rides the
      // success/pending status description, not just the log.
      const { closed: closedRefs, warnings, overCap } = await closedCommitRefs(
        commitMessages, repo,
        async (n, refRepo) => issueState(await mintToken(refRepo), refRepo, n),
      );
      for (const warning of warnings) console.warn(`gate precheck: ${warning} unreadable — foreign ref treated as already closed, not red`);
      return {
        failures: mergePrecheckFailures({
          title: resolved.title, body: resolved.body, patterns,
          blobs: [
            ...precheckBlobs({ title: resolved.title, body: resolved.body, files: compare.files, commits: compare.commits }),
            ...blobScan.blobs,
          ],
          private: resolved.private, truncated: compare.truncated,
          commitMessages, repo, closedRefs, closedRefsOverCap: overCap,
          // #1400: a file whose blob fetch succeeded is excluded (scanned, not
          // unscannable); only a file still unresolved after the attempt
          // reaches the existing count-only unscannableFiles check (#1191).
          files: stillUnscannableFiles,
        }),
        warningSummary: commitRefWarningSummary(warnings),
      };
    }).catch(() => ({ failures: ["gate precheck failed closed"] as string[], warningSummary: null }));

    // #1434 r3: a run started before this deploy has `precheck` cached as the
    // old string[] shape; after deploy it replays that cache. Normalize both
    // shapes so a replay never throws (undefined .length) nor injects
    // "undefined; " into the status description.
    const failures = Array.isArray(precheck) ? precheck : precheck.failures;
    const warningSummary = Array.isArray(precheck) ? null : (precheck.warningSummary ?? null);
    // #1434 r3: the warning suffix for a clean precheck, appended to the
    // success/pending status description so an operator sees it, not just logs.
    const warnSuffix = warningSummary === null ? "" : `${warningSummary}; `;

    if (failures.length > 0) {
      const description = capStatusDescription(failures[0]);
      await step.do("post-precheck-failure", STATUS_POST_STEP_CONFIG, async () =>
        postGateStatus(this.statusPort(), repo, resolved.headSha, { state: "failure", description }));
      return { state: "failure", description, statusPostFailed: false, legs: [] };
    }

    // #1176: a green run must not certify a title/body edited after the run
    // started — re-read them and re-run the pure precheck (keyword + leak on the
    // fresh title/body, diff not refetched) before either success post. Fail
    // closed on error. Only one of the two call sites executes per run, so the
    // shared step name replays correctly.
    const recheck = async (): Promise<string[]> => {
      const token = await mintToken(repo);
      const pull = await getPullRequest(token, repo, pr);
      const opsRepo = resolveOpsRepo(this.env);
      const patterns = resolved.private ? [] : opsRepo === null ? [] : parseDenylist(
        await fetchRepoFile(await mintRepoToken(this.env, opsRepo, { permissions: { contents: "read" } }), opsRepo, OPS_DENYLIST_PATH, "HEAD"));
      return recheckFailures({ title: pull.title, body: pull.body, patterns, private: resolved.private });
    };
    const postRecheckFailure = async (failures: string[]) => {
      const description = capStatusDescription(failures[0]);
      await step.do("post-recheck-failure", STATUS_POST_STEP_CONFIG, async () =>
        postGateStatus(this.statusPort(), repo, resolved.headSha, { state: "failure", description }));
      return { state: "failure" as const, description, statusPostFailed: false, legs: [] };
    };

    if (decision.action === "skip") {
      const recheckFailure = await step.do("precheck-recheck", recheck).catch(() => ["gate precheck failed closed"] as string[]);
      if (recheckFailure.length > 0) return postRecheckFailure(recheckFailure);
      // Post success so the required context is not left pending forever. (A guess: localci.sh's own skip path is the model.)
      // #1172: the guard runs first, so a shared head with a different base fails, never skips green.
      const shared = await step.do("shared-head-guard-skip", async () =>
        sharedHeadLookup(mintToken, repo, resolved.headSha))
        .catch(() => SHARED_HEAD_LOOKUP_FAILED);
      // #1214 round 2: return the GUARDED (state, description), so the status
      // route and CLI report the same red the downgraded skip posts to GitHub.
      const guarded = guardSuccessStatus(resolved.headSha, resolved.baseRef, pr, shared,
        { state: "success", description: capStatusDescription(`${warnSuffix}no gated paths changed`) });
      await step.do("post-skip-status", STATUS_POST_STEP_CONFIG, async () =>
        postGateStatus(this.statusPort(), repo, resolved.headSha, guarded));
      return { ...guarded, statusPostFailed: false, legs: [] };
    }

    // The bun-test lane is the head's own test files under each block's root,
    // not a list baked into this Worker, so a new test file is picked up on
    // its next run. A block with no bun lane lists nothing.
    const wantsBun = base?.bunLaneRoot !== undefined || head?.bunLaneRoot !== undefined;
    const bunFiles = wantsBun ? await step.do("list-bun-lane", async () => {
      const token = await mintToken(repo);
      const tree = await listRepoTree(token, repo, resolved.headSha);
      return { base: bunLaneFiles(tree, base), head: bunLaneFiles(tree, head) };
    }) : { base: [], head: [] };

    // #1274: a leg with a `paths` filter runs only when a changed file matches it.
    // `files` here is the bun-lane file list; the per-leg filter uses the run's
    // changedFiles (resolved.changedFiles), the same list that gates the whole run.
    // A truncated change list or a config change runs every filtered leg.
    const planFor = (cfg: GateConfig, files: string[]): PlanInput => ({
      owner, repo: repoName, pr, runId: event.instanceId,
      headSha: resolved.headSha, baseSha: resolved.baseSha,
      install: cfg.install,
      legs: legsForChangedFiles(cfg.legs, resolved.changedFiles, { truncated: resolved.truncated, configChanged }),
      bunShards: planBunShards(files, BUN_SHARD_TIMINGS.timings, cfg.bunShards),
      bunLaneRoot: cfg.bunLaneRoot ?? "",
      vitestCmd: cfg.vitestCmd, vitestShards: cfg.vitestShards, image: cfg.image,
      vitestTimeoutMin: cfg.vitestTimeoutMin, bunTimeoutMin: cfg.bunTimeoutMin,
      baselineKeys: [], // lockfile baseline keys are not wired yet; each leg installs from scratch
    });
    const legs = planUnionLegs(
      base === null ? null : planFor(base, bunFiles.base),
      head ? planFor(head, bunFiles.head) : null,
    );
    // #1230: the plan's fingerprint, and the prior run's green legs it still
    // applies to (empty on any mismatch: a different head, base or plan is a
    // full replan, never a stale carry).
    const fingerprint = planFingerprint(legs);
    const carriedByLeg = carriedGreenByLeg(event.payload.carryGreen, {
      headSha: resolved.headSha, baseSha: resolved.baseSha, planFingerprint: fingerprint,
    });

    // Promise.all over step-backed legs: each leg's own steps are independent,
    // and aggregateVerdict reads results in configured leg order either way.
    // The run has a leg plan, so say it is running before any leg starts (#1088).
    // A reattach starts no instance and never reaches here, so it posts nothing.
    // Fail-closed since #1226: postGateStatus throws, this step retries 5x, and
    // exhausted retries error the run rather than leaving an unconfirmed head.
    await step.do("post-pending", STATUS_POST_STEP_CONFIG, async () => {
      const pending = pendingStatusArgs(event.instanceId, legs.length);
      return postGateStatus(this.statusPort(), repo, resolved.headSha,
        { ...pending, description: capStatusDescription(`${warnSuffix}${pending.description}`) });
    });

    // #1080: one bundle for the run, built by one leg before the others start,
    // so the legs read it instead of each cloning (the clone 429 burst). A bundle
    // that does not build is not a run failure: the legs get no bundle key and
    // clone, as before. Off unless GATE_BUNDLE is on AND every block that runs legs
    // opts in (`bundle: true`): a repo whose legs read git history never gets a snapshot.
    const bundleKey = bundleKeyFor(owner, repoName, event.instanceId, resolved.headSha);
    const bundled = bundleStepEnabled(this.env.GATE_BUNDLE, bundleOptedIn([base, head])) && await runBundleStep(
      { do: (name, config, fn) => step.do(name, config, fn) },
      (planned, signal) => {
        const stub = this.env.GATE_RUNNER.get(this.env.GATE_RUNNER.idFromName(gateRunnerName(event.instanceId, planned.leg, crypto.randomUUID())));
        return stub.fetch("https://gate-runner/run-leg", {
          method: "POST",
          body: JSON.stringify(legRequest(owner, repoName, planned, legRequestContext(
            trustContext,
            resolved.private, legSecretsAllowlist, { pr: String(pr), bundleKey, mergeBase: resolved.mergeBaseSha },
          ))),
          signal,
        });
      },
      planBundleLeg({ owner, repo: repoName, pr, runId: event.instanceId, headSha: resolved.headSha, baseSha: resolved.baseSha }),
    );

    // Each leg's first attempt stamps the run's progress, so a live run that
    // stops progressing is hung to a manual start (#1135). A failed stamp never
    // fails the leg. #1387: an infra retry of the same step does NOT stamp — the
    // watchdog must see a retry loop, not a run that keeps "progressing".
    const touch = (): Promise<void> =>
      markRunProgress(d1RunIndex(this.env.DB), repo, pr, event.instanceId, Date.now());
    // #1398 (docs/superpowers/specs/2026-10-26-async-run-leg-design.md,
    // "Migration"): pinned per-instance, replay-safely -- an in-flight
    // instance that already resolved "sync-legacy" never flips mid-run just
    // because the live flag changed later. GATE_ASYNC_LEGS ships empty, so
    // every repo stays on the old synchronous path until an operator opts
    // one in (backlog #1428 gates the enabling: secrets at rest).
    const legMode = await step.do("leg-mode", async (): Promise<"sync-legacy" | "async-poll"> =>
      isAsyncLegsRepo(this.env.GATE_ASYNC_LEGS, repo) ? "async-poll" : "sync-legacy");
    const results = await Promise.all(
      legs.map((planned) => {
        // #1230: a leg already green in the carry rides straight into the
        // verdict; everything else dispatches to GATE_RUNNER as before.
        const carried = carriedByLeg.get(planned.leg);
        if (carried !== undefined) return Promise.resolve(carried as LegRunResult);
        return runLeg(this.env, step, event.instanceId, legMode, owner, repoName,
          legRequestContext(
            trustContext,
            resolved.private, legSecretsAllowlist,
            { pr: String(pr), bundleKey: bundled ? bundleKey : undefined, mergeBase: bundled ? resolved.mergeBaseSha : undefined },
          ), planned, touch);
      }),
    );

    // #1343: a browser leg's result is a real verdict only when spec evidence
    // exists. Zero specs (success, no evidence) or a skipped leg (no report at
    // all) downgrade to RED DID-NOT-RUN. Evidence detection is one R2 list per
    // browser leg, wrapped in a step so a Workflow replay returns the recorded
    // set instead of re-listing.
    // A CARRIED green browser leg (from a prior run, #1230) already passed its
    // own run's enforcement, so its evidence lives under that run's prefix —
    // re-checking it under THIS run's prefix would flip green->red DID-NOT-RUN
    // on every infra/--failed-only rerun. Carried legs are exempt: enforcement
    // (and the link decision) cover only browser legs this run dispatches.
    const browserLegs = new Set(browserLegsToCheck(legs, carriedByLeg));
    // #1381: per-leg manifest classification, not a boolean "proved". The
    // counts the harness reports decide the verdict — `executed` alone was the
    // SCHEDULED count, never proof anything ran. Only `{kind:"proven"}` greens.
    const manifestByLeg = new Map<string, ManifestRead>();
    if (browserLegs.size > 0) {
      // The step's return value is replayed by Workflows, so it must be a
      // JSON-safe plain object, not a Map (a Map stringifies to `{}`).
      const found = await step.do("list-browser-evidence", async () => {
        const seen: Record<string, ManifestRead> = {};
        // One list over the run prefix gives every result key, from which each
        // browser leg's FINAL attempt key is resolved — evidence is keyed per
        // attempt, so the final attempt's dir is the one that must hold the
        // manifest (an earlier attempt's files never green a zero-spec retry).
        const runKeys = (await this.env.STUDIO_ARCHIVE.list({ prefix: `gate/${owner}/${repoName}/runs/${pr}/${event.instanceId}/` }))
          .objects.map((o) => o.key);
        for (const planned of legs) {
          if (planned.browser !== true || carriedByLeg.get(planned.leg)?.state === "success") continue;
          const finalKey = finalLegKey(runKeys, planned.leg);
          const dir = finalKey === null ? null : evidenceKeyFor(finalKey);
          if (dir === null) continue;
          const manifest = await this.env.STUDIO_ARCHIVE.get(`${dir}manifest.json`);
          // No manifest file at all: absent -> a reported success downgrades to
          // DID-NOT-RUN (no spec evidence). A manifest that fails to parse is
          // present-but-unreadable: manifestReadFrom(null, true) ->
          // "unverified" ('manifest lacks counts'), never green.
          let parsed: unknown = null;
          if (manifest !== null) {
            try { parsed = await manifest.json(); } catch { parsed = null; }
          }
          seen[planned.leg] = manifestReadFrom(parsed, manifest !== null);
        }
        return seen;
      });
      for (const [leg, read] of Object.entries(found)) manifestByLeg.set(leg, read);
    }
    const expectedLegs = legs.map((l) => l.leg);
    const enforced = enforceBrowserLegs(expectedLegs, results, browserLegs, manifestByLeg);
    const verdict = aggregateVerdict(expectedLegs, enforced);
    const final: Exclude<Verdict, { state: "pending" }> =
      verdict.state === "pending" ? { state: "error", description: "no legs reported" } : verdict;

    // #1119: an all-infra run re-runs itself once, on the same head, instead of
    // ending red. Its pending status goes up first, so the rerun's own status
    // cannot be overwritten by this run's. A failed start falls through to the
    // final error verdict below.
    if (final.state === "error" && infraRerunDecision(enforced, event.payload.rerunOf)) {
      const rerunId = rerunInstanceId(event.instanceId);
      // The progress stamp goes first, so the watchdog never reads this run as stalled mid-start (#1148 review).
      await step.do("post-infra-rerun", STATUS_POST_STEP_CONFIG, async () => announceInfraRerun({
        touch,
        post: () => postGateStatus(this.statusPort(), repo, resolved.headSha, rerunStatusArgs(event.instanceId)),
      }));
      // The start retries its step while the rerun's state is unknown (#1148 item 4). Once the retries
      // run out, the outcome is "failed" and the final error verdict posts below.
      const started = await step.do("start-infra-rerun", async () => launchInfraRerun({
        create: () => this.env.GATE_WORKFLOW.create({
          id: rerunId,
          params: {
            repo, pr, headSha: resolved.headSha, rerunOf: event.instanceId,
            // #1230: the legs that already went green carry forward, so the
            // rerun only dispatches the infra-failed ones.
            carryGreen: {
              headSha: resolved.headSha, baseSha: resolved.baseSha, planFingerprint: fingerprint,
              legs: greenLegsOf(enforced),
            },
          },
        }),
        get: () => this.env.GATE_WORKFLOW.get(rerunId),
        // The rerun takes the PR's run pointer, so a manual start finds it (#1084).
        // One conditional handoff: a newer push's pointer is never taken back (#1135).
        handOff: () => recordInfraRerun(d1RunIndex(this.env.DB), {
          repo, pr, headSha: resolved.headSha, runId: rerunId, instanceId: event.instanceId, at: Date.now(),
        }),
        terminate: async () => (await this.env.GATE_WORKFLOW.get(rerunId)).terminate(),
      })).catch((err: unknown) => {
        console.error("gate: infra rerun start failed", err);
        return "failed" as const;
      });
      // A step result cached before the outcome became a string replays as `true` (#1150 review).
      if (rerunStarted(started)) {
        return {
          rerun: rerunId, statusPostFailed: false, legs: outcomeLegs(enforced),
          baseSha: resolved.baseSha, planFingerprint: fingerprint, headSha: resolved.headSha,
        };
      }
    }

    // #1176: before the verdict post, re-read title/body once more — only a
    // GREEN verdict can certify a PR for auto-merge, so only that one is gated
    // by the recheck; a red verdict posts red either way.
    if (final.state === "success") {
      const recheckFailure = await step.do("precheck-recheck", recheck).catch(() => ["gate precheck failed closed"] as string[]);
      if (recheckFailure.length > 0) return postRecheckFailure(recheckFailure);
    }

    // Wrapped in a step so a Workflow replay never posts the status twice.
    // #1172: a success verdict still fails when a sibling PR shares the head
    // with a different base. The guard runs before the post; a failure or error
    // verdict posts as-is.
    const verdictArgs = verdictToStatusArgs(final, {
      expected: expectedLegs, results: enforced, runId: event.instanceId,
    });
    const shared = await step.do("shared-head-guard-verdict", async () =>
      sharedHeadLookup(mintToken, repo, resolved.headSha))
      .catch(() => SHARED_HEAD_LOOKUP_FAILED);
    const guarded = verdictArgs.state === "success"
      ? guardSuccessStatus(resolved.headSha, resolved.baseRef, pr, shared,
        { state: "success", description: capStatusDescription(`${warnSuffix}${verdictArgs.description}`) })
      : verdictArgs;
    await step.do("post-verdict", STATUS_POST_STEP_CONFIG, async () =>
      postGateStatus(this.statusPort(), repo, resolved.headSha, {
        ...guarded,
        // #1343: the verdict carries a target_url to the run's evidence
        // overview whenever any browser leg ran. A plain run posts no link.
        ...(browserLegs.size === 0 ? {} : { targetUrl: verdictEvidenceUrl(this.env.WORKER_PUBLIC_URL, repo, pr, event.instanceId) }),
      }));
    // Per-leg output (#1049) rides in the final result, in plan order. #1214
    // round 2: `guarded` (not `final`) rides, so a downgraded success reports
    // failure here exactly as GitHub sees it. #1230: baseSha/planFingerprint ride
    // too, so a later `--failed-only` rerun can validate its own carry against them.
    return {
      ...guarded, statusPostFailed: false, legs: outcomeLegs(enforced),
      baseSha: resolved.baseSha, planFingerprint: fingerprint, headSha: resolved.headSha,
    };
  }
}

/** The shared-head guard step's fail-closed result: a lookup error becomes the
 *  "cannot list shared-head PRs" failure, never a silent green (#1172). */
const SHARED_HEAD_LOOKUP_FAILED: SharedHeadLookup = { error: "lookup failed" };

/** #1172/#1215: the shared-head guard lookup. Lists the repo's OPEN pulls via
 *  the paged listOpenPulls — the commits/{sha}/pulls endpoint never lists OPEN
 *  PRs once the sha is on the default branch, so it would false-green — and
 *  keeps the OPEN ones OF THIS HEAD as { number, baseRef }: a sibling whose tip
 *  sha differs, or that is closed, is a different head, never "shared" (#1214
 *  S3). THROWS on an error, so Workflows retries the step once (a transient 5xx
 *  ends green) and fails closed only after retries run out. A truncated page cap
 *  fails closed immediately. */
async function sharedHeadLookup(
  mintToken: (repo: string) => Promise<string>, repo: string, headSha: string,
): Promise<SharedHeadLookup> {
  const token = await mintToken(repo);
  const { pulls, truncated } = await listOpenPulls(token, repo);
  if (truncated) return { error: "open PR list truncated" };
  return {
    open: pulls.filter((p) => p.state === "open" && p.headSha === headSha).map((p) => ({ number: p.number, baseRef: p.baseRef })),
  };
}

/** The lane files for one gate block, from the run's head tree. None when the block has no bun lane. */
function bunLaneFiles(tree: Parameters<typeof laneFilesFromTree>[0], cfg: GateConfig | null | undefined): string[] {
  if (cfg?.bunLaneRoot === undefined) return [];
  return laneFilesFromTree(tree, cfg.bunLaneRoot, cfg.bunLaneGlobs);
}

/** One leg: a start-<leg> step, and a retry-<leg> step when it fails red. The step's return value is the DO's LegResult. */
function runLeg(
  env: Env, step: WorkflowStep, instanceId: string, mode: "sync-legacy" | "async-poll",
  owner: string, repoName: string,
  pr: LegRequestContext,
  planned: PlannedLeg,
  touch: () => Promise<void>,
): Promise<LegRunResult> {
  // #1398: the async path's explicit dispatch+poll try-loop replaces Workflows'
  // own automatic step-retry. GATE_ASYNC_LEGS ships empty, so this branch is
  // unreachable until an operator opts a repo in -- the sync path below is
  // byte-for-byte unchanged.
  if (mode === "async-poll") {
    return runLegStepPolling(
      {
        do<T>(name: string, config: LegStepConfig, fn: (ctx?: LegStepContext) => Promise<T>): Promise<T> {
          return step.do(name, config, fn as never) as Promise<T>;
        },
        sleep: (name: string, seconds: number) => step.sleep(name, `${seconds} seconds`),
      },
      async (leg, attemptId): Promise<DispatchOutcome> => {
        const stub = env.GATE_RUNNER.get(env.GATE_RUNNER.idFromName(gateRunnerName(instanceId, leg.leg, attemptId)));
        const res = await stub.fetch("https://gate-runner/run-leg", {
          method: "POST",
          body: JSON.stringify(legRequest(owner, repoName, leg, { ...pr, image: leg.image }, mode, instanceId)),
        });
        if (res.status === 202) return { kind: "accepted", resultKey: leg.resultKey, startedAt: Date.now() };
        if (res.status === 200) {
          // The DO answers 200 with the container's own body ({ state,
          // description, summary } -- no leg, same shape the sync path reads).
          const body = await res.json() as LegRunResult;
          return { kind: "terminal", result: { ...body, leg: leg.leg } };
        }
        // #1398 plan review r1 BLOCKER 3: any OTHER status is a protocol-level
        // failure (malformed request, no container binding, image not bound) --
        // a 503 body is `{error: "..."}`, which has NO `state` field at all.
        // Spreading that into a LegResult (as an earlier draft did) produced a
        // state-less, broken result. THROW instead, so this step's own
        // LEG_STEP_CONFIG.retries applies, exactly as today's sync-legacy
        // dispatch already does for a non-2xx.
        let cause = `${leg.leg}: HTTP ${res.status}`;
        try {
          const body = await res.json() as { error?: unknown };
          if (typeof body.error === "string" && body.error.length > 0) cause = `${leg.leg}: ${body.error}`;
        } catch { /* non-JSON body: keep the HTTP status as the cause */ }
        throw new Error(cause);
      },
      planned,
      {
        bucket: env.STUDIO_ARCHIVE as unknown as ClaimableBucket,
        readResult: legResultReader(env.STUDIO_ARCHIVE),
        retryJitterMs: RETRY_LEG_JITTER_MS,
        touch,
        // #1428 item 1: the SAME DO instance the dispatch call above
        // addressed (gateRunnerName keyed on leg + attemptId) -- best-effort,
        // idempotent; dispatchAndPollOnce itself swallows any failure here,
        // never letting it affect the give-up result already decided.
        abandon: async (leg, attemptId, resultKey) => {
          const stub = env.GATE_RUNNER.get(env.GATE_RUNNER.idFromName(gateRunnerName(instanceId, leg.leg, attemptId)));
          await stub.fetch("https://gate-runner/abandon", {
            method: "POST",
            body: JSON.stringify({ resultKey }),
          });
        },
      },
    );
  }
  return runLegStep(
    // #1398: a method shorthand, not an arrow-function property -- LegStepRunner.do
    // is generic, and TS only accepts a genuinely generic implementation (method
    // syntax) for that, never a property holding a non-generic arrow function.
    // The inner cast bridges LegStepRunner's own unconstrained T (leg-run.ts
    // never imports cloudflare:workers, so it cannot reference Workflows' own
    // Serializable<T> constraint) against the real WorkflowStep.do's stricter
    // signature -- every type this module ever passes through it (LegRunResult,
    // a dispatch outcome) is plain, JSON-serializable data, so the cast is safe.
    {
      do<T>(name: string, config: LegStepConfig, fn: (ctx?: LegStepContext) => Promise<T>): Promise<T> {
        return step.do(name, config, fn as never) as Promise<T>;
      },
    },
    async (leg, attemptId, signal) => {
      // Scoped by run instance, leg AND attempt: two PRs gating the same leg name
      // must never share one container, one leg per container is the DO's
      // contract, and a retry must never reuse a DO a prior attempt is tearing down (#1068).
      const stub = env.GATE_RUNNER.get(env.GATE_RUNNER.idFromName(gateRunnerName(instanceId, leg.leg, attemptId)));
      // The signal ends a hung DO call at the attempt deadline, so it cannot hold the step open (#1135).
      return stub.fetch("https://gate-runner/run-leg", {
        method: "POST",
        body: JSON.stringify(legRequest(owner, repoName, leg, { ...pr, image: leg.image })),
        signal,
      });
    },
    planned,
    // The container writes its R2 result before it stops; a lost transport reads it back (#1094).
    {
      readResult: legResultReader(env.STUDIO_ARCHIVE),
      // #1321: desync the retry-<leg> steps so N red legs do not clone in lockstep.
      retryJitterMs: RETRY_LEG_JITTER_MS,
      // #1387: stamp progress only on a step's first attempt (runLegStep calls
      // this on tryNo === 1). An infra retry of the same step does not stamp.
      touch,
    },
  );
}
