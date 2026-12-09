import { closesIssueByKeyword } from "./promote-close";
import { nextPageLink } from "./next-link";
import { base64EncodeUtf8 } from "../base64";

// Issue #331: a neutral product name, not the App's own bot slug
// (the operator's own App slug) — GitHub asks the User-Agent identify the calling
// CLIENT, and an OSS adopter running their own App installation should not
// see the operator's name in their own outbound requests. Same value
// src/github/app.ts and src/board/api.ts send.
const USER_AGENT = "fleetflare";

/** The standard header set every GitHub call in this module sends; ghRequest
 *  merges it under any caller-provided keys. */
const GH_HEADERS = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "user-agent": USER_AGENT,
  "content-type": "application/json",
});

/** The 3-key bodyless-GET set (no content-type) — a merge cannot drop a key,
 *  so the `undefined` marks content-type for deletion in ghRequest, which
 *  must never hand a literal undefined value to fetch. */
const GH_HEADERS_GET = (token: string): Record<string, string | undefined> => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "user-agent": USER_AGENT,
  "content-type": undefined,
});

/** RequestInit with plain-object headers — the only header shape this
 *  module ever sends, and the one ghRequest's merge is defined over. */
type GhInit = Omit<RequestInit, "headers"> & { headers?: Record<string, string | undefined> };

/**
 * The one request path for every GitHub call in this module except
 * fetchRepoFile. Caller-provided header keys win over the standard set;
 * an `undefined` value deletes that key (a literal undefined must never
 * reach fetch). The response text is always read once — callers parse the
 * returned `text`, never `res.json()` (a body reads once). On `!res.ok`
 * unless the status is in `okStatuses`, throws `` `${what} failed
 * (${res.status}): ${text.slice(0, 300)}` `` — GitHub's own words, the
 * token never in it. `res` comes back so callers read status/headers
 * themselves. Exported as the test seam: no production caller sends a
 * header value differing from the standard set, so only a direct call can
 * pin the merge order.
 */
export async function ghRequest(
  token: string, url: string, init: GhInit, what: string, okStatuses: readonly number[] = [],
): Promise<{ res: Response; text: string }> {
  const headers: Record<string, string> = { ...GH_HEADERS(token) };
  if (init.headers) {
    for (const [key, value] of Object.entries(init.headers)) {
      if (value === undefined) delete headers[key];
      else headers[key] = value;
    }
  }
  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  if (!res.ok && !okStatuses.includes(res.status)) {
    // #1276: attach status + headers to the thrown error so a caller can tell a
    // rate limit (429, or a 403 with a limit hint) from a plain failure and read
    // the reset time — without parsing it back out of the message text.
    throw Object.assign(
      new Error(`${what} failed (${res.status}): ${text.slice(0, 300)}`),
      { status: res.status, headers: res.headers },
    );
  }
  return { res, text };
}

/** One existence check shared by the *Exists functions: 404 is `false`, 2xx
 *  is `true`, everything else throws via ghRequest. `what` is the calling
 *  fn's own error prefix; the token never appears in the message. */
async function exists(token: string, url: string, what: string): Promise<boolean> {
  const { res } = await ghRequest(token, url, { method: "GET" }, what, [404]);
  if (res.status === 404) return false;
  return true;
}

/**
 * Merges an already-approved pull request using a short-lived installation
 * token minted by the caller (src/github/app.ts — this module never mints
 * its own). `mergeMethod` is the caller's call, not this module's: squash is
 * right for a feature branch merging into an integration branch, but wrong
 * for promoting one long-lived branch into another (it would flatten shared
 * history, so every later promotion replays already-integrated commits as
 * conflicts) — see src/approvals/gates.ts's makeExecutor for which gate
 * uses which. Returns the merge commit's sha; throws GitHub's own message on
 * any non-2xx — "not mergeable", "review required", a base branch that
 * moved — since GitHub explains these better than we would.
 */
export async function mergePullRequest(
  token: string, repo: string, pr: string, commitTitle: string,
  mergeMethod: "merge" | "squash",
): Promise<string> {
  // GitHub explains itself well on a failure here — "not mergeable", "review
  // required", "base was modified" — so ghRequest passes its words through
  // rather than inventing ours. The token itself never appears in the message.
  const { res, text } = await ghRequest(
    token,
    `https://api.github.com/repos/${repo}/pulls/${pr}/merge`,
    { method: "PUT", body: JSON.stringify({ commit_title: commitTitle, merge_method: mergeMethod }) },
    "merge",
  );
  // A 2xx body can still lack sha (proxy/schema drift) — never hand callers undefined.
  const sha = (JSON.parse(text) as { sha?: string }).sha;
  if (typeof sha !== "string") {
    throw new Error(`merge failed (${res.status}): GitHub named no sha`);
  }
  return sha;
}

/**
 * Review finding: the raw media type below trades GitHub's own ~1MB Contents
 * API envelope cap for whatever the raw endpoint itself allows (~100MB) —
 * and this function's result lands straight in an exec env var
 * (ROLE_PROMPT_B64/ROLE_ALLOWED_TOOLS, via src/studio/blueprint.ts's
 * roleBringupEnv), with no envelope-imposed ceiling protecting that path
 * any more. Same shape of guard this codebase already applies twice —
 * src/studio/paste.ts's PASTE_MAX_BYTES and sandbox-api.ts's sbWriteFile —
 * generous by orders of magnitude for an actual role/org/fleet file (a few
 * KB), not a tight fit.
 */
export const BLUEPRINT_FILE_MAX_BYTES = 262_144; // 256KB

/**
 * The Contents-API raw-media-type fetch mechanism fetchRepoFile and
 * fetchHeadBlobText both need: the GET call itself, GitHub's-own-words error
 * passthrough on a non-ok response, and the two-stage Content-Length-then-
 * actual-bytes size cap (see fetchRepoFile's own doc below for why both
 * stages are checked). `maxBytes` and `capLabel` are the only things the two
 * callers diverge on — their actual cap VALUES stay separate, exported
 * constants (BLUEPRINT_FILE_MAX_BYTES above, UNSCANNABLE_BLOB_MAX_BYTES
 * below), free to move independently; only this mechanism is shared.
 *
 * Deliberately NOT routed through ghRequest: its Content-Length guard must
 * reject an oversized DECLARED response before the body is ever buffered,
 * and ghRequest always reads the text first.
 *
 * Returns the raw bytes undecoded — each caller decodes however fits its own
 * cap's reasoning (fetchRepoFile: a plain, non-fatal decode; fetchHeadBlobText:
 * a strict UTF-8 decode that fails closed on a binary blob).
 */
/**
 * #1511 security review Finding 1: `path` is a PR author's own filename for
 * fetchHeadBlobText's caller — a real git blob name, where `#`/`?` are legal
 * bytes. Left unencoded in the URL string, `fetch()`'s own URL parser treats
 * an embedded `#` as the start of a FRAGMENT (and swallows a `?ref=` that
 * follows it into that same fragment), silently redirecting the request to a
 * different file/ref than the one named — a leak scan over the WRONG file
 * then reports clean. Splitting on `/` first preserves the separators
 * GitHub's own routing needs; encoding each segment handles every reserved
 * character within one, and can never change a legitimate path (every
 * existing caller's segments round-trip through encodeURIComponent
 * unchanged). `.`/`..`/empty segments are rejected outright rather than
 * trusted not to occur — git itself never commits a real `..` component, but
 * this is defense in depth, not a path git is expected to produce.
 */
function encodeContentsPath(path: string, ref: string): string {
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`fetch ${path}@${ref} failed: invalid path`);
  }
  return segments.map(encodeURIComponent).join("/");
}

/** Concatenates streamed chunks into one Uint8Array, without an extra copy
 *  for the (overwhelmingly common) single-chunk case. */
function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function fetchContentsBytesCapped(
  token: string, repo: string, path: string, ref: string, maxBytes: number, capLabel: string,
): Promise<Uint8Array> {
  const res = await fetch(
    `https://api.github.com/repos/${repo}/contents/${encodeContentsPath(path, ref)}?ref=${encodeURIComponent(ref)}`,
    {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github.raw+json",
        "user-agent": USER_AGENT,
      },
    },
  );
  if (!res.ok) {
    // Same "pass GitHub's own words through" rule as mergePullRequest —
    // "Not Found" (bad path/ref) and rate-limit messages are both already
    // clear. The token never appears in this message.
    throw new Error(`fetch ${path}@${ref} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }

  const declaredLength = res.headers.get("content-length");
  if (declaredLength !== null) {
    const declared = Number(declaredLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(
        `fetch ${path}@${ref} failed: declared size ${declared} bytes exceeds the ` +
        `${maxBytes}-byte ${capLabel} cap`,
      );
    }
  }

  // #1511 security review Finding 3: an absent (or lying-low) Content-Length
  // must not let the WHOLE body buffer into memory before its size is ever
  // checked. Read as a stream, tally a running total, and throw as soon as it
  // crosses maxBytes — without reading any further chunk. `res.body` is only
  // ever null in a synthetic/unusual Response; falling back to the old
  // whole-buffer read there is strictly no worse than before this fix.
  if (res.body === null) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > maxBytes) {
      throw new Error(
        `fetch ${path}@${ref} failed: response is ${bytes.length} bytes, exceeds the ` +
        `${maxBytes}-byte ${capLabel} cap`,
      );
    }
    return bytes;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
    if (total > maxBytes) {
      // #1513 review: cancel the reader before throwing — the whole point of
      // streaming is to bound resource consumption on an oversized body, and
      // leaving it uncancelled on the abort path undermines that.
      await reader.cancel();
      throw new Error(
        `fetch ${path}@${ref} failed: response is ${total} bytes, exceeds the ` +
        `${maxBytes}-byte ${capLabel} cap`,
      );
    }
  }
  return concatChunks(chunks, total);
}

/**
 * Fetches one file's raw text from a repo at a ref (branch, tag, or sha),
 * authenticated with a short-lived installation token the caller mints —
 * this module never mints its own, same convention mergePullRequest above
 * uses. Task 11's blueprint wiring (src/studio/provision.ts) is the first
 * caller: fleet.json from the target repo, then a role file + org.json from
 * the blueprint repo, all through this one function.
 *
 * Uses the Contents API's raw media type (`application/vnd.github.raw+json`)
 * rather than the default `application/vnd.github+json` envelope: the
 * default wraps a file's bytes in a JSON object with a base64 `content`
 * field (and refuses anything over 1MB outright), while the raw media type
 * makes the response body BE the file's bytes directly — no envelope, no
 * decode step, and it still goes through the same authenticated `api.
 * github.com` host every other call in this module uses (unlike
 * raw.githubusercontent.com, which is a separate, differently-authenticated
 * surface).
 *
 * Size is checked twice, same "declared claim vs. actual" split
 * routes.ts's paste handler already uses for an upload body: Content-Length,
 * when GitHub sends one, is checked FIRST so an honestly-oversized response
 * is rejected without ever buffering the body; the actual decoded byte
 * length is checked SECOND regardless, since a missing (or understated)
 * header must not be a way around the cap. Either failure throws a message
 * naming the file, ref, and the size involved — actionable once it lands in
 * a degraded StudioStatus.error (redactSecrets-scrubbed same as every other
 * error on that path, though nothing size-shaped is secret-shaped here).
 */
export async function fetchRepoFile(
  token: string, repo: string, path: string, ref: string,
): Promise<string> {
  const bytes = await fetchContentsBytesCapped(token, repo, path, ref, BLUEPRINT_FILE_MAX_BYTES, "blueprint file");
  // Plain (non-fatal) decode: fetchRepoFile's callers (blueprint/role/org
  // files) have always tolerated whatever res.text() would have produced —
  // no strict UTF-8 requirement here, unlike fetchHeadBlobText below.
  return new TextDecoder().decode(bytes);
}

/**
 * #1400: the gate precheck's leak scan over a file GitHub's compare API sent
 * no `patch` for (a 2000+ line diff, or a multi-thousand-line generated
 * snapshot — merge-precheck.ts's unscannableFiles). 1MB comfortably covers a
 * 6500-line generated JSON snapshot (the production case, rafarc21/kaneo
 * PR #17) while still bounding the Worker's CPU/memory for the regex leak
 * scan that follows — deliberately larger than, and separate from,
 * BLUEPRINT_FILE_MAX_BYTES above (a different file class, a different cap).
 */
export const UNSCANNABLE_BLOB_MAX_BYTES = 1_048_576; // 1MB

/**
 * Fetches one file's HEAD blob as text, for the gate precheck's #1400 blob
 * scan — same Contents-API raw-media-type call, error-passthrough, and
 * Content-Length-then-actual-bytes size cap as fetchRepoFile above (shared
 * via fetchContentsBytesCapped), but against UNSCANNABLE_BLOB_MAX_BYTES
 * (this function's own, larger cap). The cap VALUE is deliberately not
 * shared with fetchRepoFile's: that function's cap and this one's serve
 * different callers and must stay free to diverge; only the fetch mechanism
 * underneath is reused.
 *
 * One further check fetchRepoFile does not need: the bytes are decoded with
 * a STRICT UTF-8 decoder. A binary file (PNG, etc.) does not decode — that
 * throw is caught and rethrown naming the file, so a binary blob fails
 * closed as "binary" rather than being "scanned" as garbled text.
 */
export async function fetchHeadBlobText(
  token: string, repo: string, path: string, ref: string,
): Promise<string> {
  const bytes = await fetchContentsBytesCapped(token, repo, path, ref, UNSCANNABLE_BLOB_MAX_BYTES, "unscannable-blob");
  // #1511 security review Finding 2 (regression): ASCII-range UTF-16 text
  // with no BOM decodes WITHOUT throwing under the strict UTF-8 decoder below
  // — every byte 0x00-0x7F is independently a valid single-byte UTF-8 code
  // point — producing a string with a literal NUL between every original
  // character, which the leak scan's contiguous-substring match never sees
  // through. A literal NUL byte is the same binary heuristic `git` itself
  // uses; real UTF-8 text essentially never contains one. Checked before the
  // decode (not only relying on its throw), which still catches genuinely
  // invalid UTF-8 byte sequences this check would not.
  if (bytes.includes(0)) {
    throw new Error(`fetch ${path}@${ref} failed: not UTF-8 text (binary)`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new Error(`fetch ${path}@${ref} failed: not UTF-8 text (binary)`);
  }
  // #1511 security review Finding 1: GitHub's Contents API, when `path`
  // resolves to a DIRECTORY, ignores the raw accept header and always answers
  // a JSON array of entry objects — regardless of what media type was
  // requested. #1513 review: `type`+`path` alone is too loose — a legitimate
  // generated JSON file (route manifests, permission lists, i18n catalogs —
  // exactly the #1400 trigger file class) can plausibly be an array of
  // objects that happen to carry both. Every real directory-entry object also
  // carries `sha` and `url` (both strings); requiring type+path+sha+url
  // together, on EVERY element (not just the first), is impractical for
  // organic file content to coincidentally replicate. An EMPTY array is not
  // flagged at all: a diffed compare-API filename always points at a real
  // blob (a directory is never one), so an empty listing should not arise
  // from a correctly-encoded path in practice, and an empty array is far more
  // likely to be a legitimate empty-array file. Any other JSON shape, or a
  // parse failure, is an ordinary file, not an error here.
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isDirectoryEntry)) {
    throw new Error(`fetch ${path}@${ref} failed: resolved to a directory listing, not a file`);
  }
  return text;
}

/** One element of GitHub's Contents-API directory-listing shape: a plain
 *  object carrying string `type`, `path`, `sha` and `url` fields. See
 *  fetchHeadBlobText's own doc above for why this heuristic requires all
 *  four, on every element, rather than just the first's `type`+`path`. */
function isDirectoryEntry(x: unknown): boolean {
  if (x === null || typeof x !== "object") return false;
  const e = x as { type?: unknown; path?: unknown; sha?: unknown; url?: unknown };
  return typeof e.type === "string" && typeof e.path === "string"
    && typeof e.sha === "string" && typeof e.url === "string";
}

/**
 * Task 4 (P5a guardrails): creates ONE new file via the Contents API —
 * never updates. The teardown learning harvest (src/studio/do.ts) is the
 * only caller: one fact per file (spec section 9), always a fresh path
 * under fleet/memory/<studio>/, so this is always a CREATE.
 *
 * No `sha` is ever sent — the Contents API only demands one to overwrite an
 * EXISTING path, and omitting it turns an existing path into a 422 rather
 * than a silent overwrite, which is the right outcome here: this function
 * must never clobber an earlier harvested learning.
 *
 * No `branch` either: omitted, GitHub commits to the repo's own default
 * branch. Deliberate — fleet/memory is fleet-wide, ongoing state, never
 * pinned to whatever ref a studio's role happened to resolve against for
 * ITS OWN blueprint read (provision.ts's fleet.blueprint.ref).
 *
 * Same error-passthrough and token-never-leaks convention as every other
 * function in this module.
 */
export async function createRepoFile(
  token: string, repo: string, path: string, content: string, message: string,
  /** The existing file's blob sha, to replace it (#363). Absent = create. */
  sha?: string,
): Promise<{ path: string; sha: string }> {
  const { res, text } = await ghRequest(
    token,
    `https://api.github.com/repos/${repo}/contents/${path}`,
    {
      method: "PUT",
      body: JSON.stringify({ message, content: base64EncodeUtf8(content), ...(sha === undefined ? {} : { sha }) }),
    },
    `create ${path}`,
  );
  // A 2xx body can still lack content.sha — a phantom "" sha is a lie about the commit.
  const body = JSON.parse(text) as { content?: { sha?: string } };
  const newSha = body.content?.sha;
  if (typeof newSha !== "string") {
    throw new Error(`create ${path} failed (${res.status}): GitHub named no sha`);
  }
  return { path, sha: newSha };
}

/**
 * #363 review round 2: create OR replace one file. The Contents API refuses a
 * PUT over an existing file that carries no sha (422), so ask for the sha
 * first: 404 = new file, anything else not-ok throws -- never a blind PUT.
 */
export async function upsertRepoFile(
  token: string, repo: string, path: string, content: string, message: string,
): Promise<{ path: string; sha: string }> {
  // 404 = new file (fine, PUT with no sha); ghRequest throws on everything
  // else not-ok with the exact `upsert ${path}: sha lookup failed` shape.
  // The GET keeps the bodyless 3-key set (GH_HEADERS_GET, no content-type),
  // and the body parses from ghRequest's returned text since a Response
  // body reads once.
  const { res, text } = await ghRequest(
    token,
    `https://api.github.com/repos/${repo}/contents/${path}`,
    { method: "GET", headers: GH_HEADERS_GET(token) },
    `upsert ${path}: sha lookup`,
    [404],
  );
  let sha: string | undefined;
  if (res.ok) {
    // A shape-lie body would leave sha undefined and the PUT would 422 over an
    // existing file — throw with the same prefix the failed lookup uses.
    const found = (JSON.parse(text) as { sha?: string }).sha;
    if (typeof found !== "string") {
      throw new Error(`upsert ${path}: sha lookup failed (${res.status}): GitHub named no sha`);
    }
    sha = found;
  }
  return createRepoFile(token, repo, path, content, message, sha);
}

/**
 * Dynamic repo selection (P4a): how many repos one page of the installation
 * listing asks for, and how many pages are ever fetched. GitHub's own
 * maximum is 100 per page; the page cap is a termination guarantee, not a
 * capacity estimate — `total_count` is a number the server sends, and a
 * loop that trusts it without a floor of its own has no bound at all if it
 * ever lies. 10 pages = 1,000 repos, orders of magnitude above this fleet's
 * scale, the same "generous by orders of magnitude, not a tight fit" sizing
 * BLUEPRINT_FILE_MAX_BYTES above already uses.
 */
export const INSTALLATION_REPOS_PAGE_SIZE = 100;
export const INSTALLATION_REPOS_MAX_PAGES = 10;

/** #1276: a GitHub rate-limit refusal, carrying the reset time GitHub reported
 *  so a caller can answer 429 + reset instead of a generic 503. Thrown by
 *  listInstallationRepos on a 403/429 that carries a limit hint. */
export class GitHubRateLimitedError extends Error {
  constructor(public readonly resetInMs: number | null, message: string) {
    super(message);
    this.name = "GitHubRateLimitedError";
  }
}

/** x-ratelimit-reset (epoch seconds) as ms-until-reset, or null when absent or
 *  unreadable. The same shape outbound-handler.ts's rateLimitResetMs already
 *  uses for the clone path. */
export function rateLimitResetMs(headers: Headers, now: number): number | null {
  const reset = Number(headers.get("x-ratelimit-reset"));
  return Number.isInteger(reset) && reset > 0 ? Math.max(0, reset * 1000 - now) : null;
}

/** The thrown-error view of a GitHub failure (ghRequest attaches `status` and
 *  `headers`): a rate limit is a 429, or a 403 carrying a reset hint (primary
 *  limit) / Retry-After (secondary limit). Returns the reset ms, or null when
 *  this failure was not a rate limit. */
export function rateLimitResetMsFromError(err: unknown, now: number): number | null {
  if (err === null || typeof err !== "object") return null;
  const { status, headers } = err as { status?: unknown; headers?: unknown };
  if (status !== 403 && status !== 429) return null;
  if (!(headers instanceof Headers)) return null;
  const reset = rateLimitResetMs(headers, now);
  if (reset !== null) return reset;
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null && /^\s*\d+\s*$/.test(retryAfter)) return Number(retryAfter) * 1000;
  // A plain 429/403 with no hint carries no reset time; callers wait their own default.
  return null;
}

/** Whether a thrown GitHub failure is a rate limit (429, or a 403 with a limit
 *  hint). A plain 403 is a permission refusal, never a rate limit. */
export function isRateLimitedError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const { status, headers } = err as { status?: unknown; headers?: unknown };
  if (status === 429) return true;
  if (status !== 403 || !(headers instanceof Headers)) return false;
  return headers.get("x-ratelimit-reset") !== null || headers.get("retry-after") !== null;
}

/**
 * Every repo the GitHub App installation can reach, as `owner/name` full
 * names. This is the fleet's real repo boundary — the App token already
 * scopes what a studio's clone can authenticate against — so
 * src/studio/repo.ts's resolveWorkRepo checks a caller's requested repo
 * against THIS rather than against any list the Worker keeps of its own.
 * The two can never disagree: there is only one list.
 *
 * Paginated, terminating on the first short page (nothing more to read) or
 * once `total_count` is covered, and hard-capped either way — see
 * INSTALLATION_REPOS_MAX_PAGES. Throws GitHub's own message on any non-2xx,
 * same convention every other call in this module uses; the token never
 * appears in it.
 */
export async function listInstallationRepos(token: string): Promise<string[]> {
  const names: string[] = [];
  for (let page = 1; page <= INSTALLATION_REPOS_MAX_PAGES; page++) {
    // Bodyless GET — GH_HEADERS_GET keeps the exact 3-key set, no content-type.
    const { text } = await ghRequest(
      token,
      `https://api.github.com/installation/repositories?per_page=${INSTALLATION_REPOS_PAGE_SIZE}&page=${page}`,
      { method: "GET", headers: GH_HEADERS_GET(token) },
      "installation repositories",
    ).catch((err) => {
      // #1276: a rate limit surfaces as a typed error carrying the reset time,
      // never as "not reachable" (which would read as a permission refusal).
      if (isRateLimitedError(err)) throw new GitHubRateLimitedError(rateLimitResetMsFromError(err, Date.now()), (err as Error).message);
      throw err;
    });
    const body = JSON.parse(text) as { total_count?: number; repositories?: { full_name?: string }[] };
    const batch = body.repositories ?? [];
    for (const r of batch) if (typeof r.full_name === "string") names.push(r.full_name);
    // A short page means there is nothing after it, whatever total_count
    // claims — this is the honest terminator; total_count is only the
    // early-exit for a full last page.
    if (batch.length < INSTALLATION_REPOS_PAGE_SIZE) break;
    if (typeof body.total_count === "number" && names.length >= body.total_count) break;
  }
  return names;
}

// --- P5d: one branch, one commit, one pull request --------------------------
//
// Spec §9 names three mitigations for the risk that an agent decides what to
// demote, and this section is the second of them: "compaction lands as a PR
// the operator can reject". Nothing else in the fleet opens a pull request — the board
// only ever merges one (mergePullRequest, top of this file).
//
// The Git Data API rather than the Contents API, deliberately. A compaction
// moves files: an archive copy created and the original removed. Through
// Contents that is two commits per file with a window in between where the
// fact exists twice or not at all. Through a single tree it is ONE commit that
// is either wholly there or wholly absent, which is the only shape that can
// honestly claim "nothing was deleted" — a reviewer sees the move as a move.

/** ghRequest plus the JSON.parse — ghJson adds only the parsing; the thrown
 *  message (GitHub's own words, token never in it) comes from ghRequest.
 *  Exported (Finding 5, #717 review) so llm/model-quality-cron.ts's GET-only
 *  calls use this instead of reimplementing the same two-line wrapper under
 *  a different name. */
export async function ghJson<T>(token: string, url: string, init: GhInit, what: string): Promise<T> {
  const { text } = await ghRequest(token, url, init, what);
  return JSON.parse(text) as T;
}

/**
 * The repo's default branch, asked rather than assumed. A compaction PR must
 * target the branch harvestLearnings' own commits land on (createRepoFile
 * above sends no `branch`, so GitHub puts them on the default), and hardcoding
 * "main" would silently open a PR against nothing on a repo that uses another
 * name.
 */
export async function getDefaultBranch(token: string, repo: string): Promise<string> {
  const body = await ghJson<{ default_branch?: string }>(
    token,
    `https://api.github.com/repos/${repo}`,
    { method: "GET" },
    `read ${repo}`,
  );
  if (typeof body.default_branch !== "string" || body.default_branch === "") {
    throw new Error(`read ${repo} failed: GitHub named no default branch`);
  }
  return body.default_branch;
}

/**
 * #1380 security review r1 MED: this Worker's OWN GitHub App slug (e.g.
 * "fleetflare-bot"), for the gate-scoped secrets trust filter's `trustOwnApp`
 * opt-in. `GET /app` is a JWT-only endpoint that returns the IDENTITY of
 * whichever App's own JWT authenticated the call -- so it can only ever name
 * THIS Worker's own App, never any other. (This replaces an earlier, DEAD
 * design: `GET /repos/{owner}/{repo}/installation` authenticated with this
 * same JWT could only ever confirm "this Worker's own App is installed on
 * `repo`," which is always true whenever the call succeeds at all -- it
 * never told us anything about which App actually opened a given PR, so
 * comparing its `app_id` to our own `GITHUB_APP_ID` was comparing this
 * Worker to itself. `GET /app` has no such problem: it names an identity
 * (`slug`), and `trustedForSecrets` compares THAT, not an id, against the
 * PR's own `user.login`.) `jwt` must be minted with this Worker's own App
 * credentials (`github/app.ts`'s `appJwt`). Returns null on any error (no
 * App configured, a network error) rather than throwing: the caller treats
 * a null slug as "the App-bot trust path cannot be evaluated," which fails
 * CLOSED (deny), never open.
 */
export async function getAuthenticatedAppSlug(jwt: string): Promise<string | null> {
  try {
    const body = await ghJson<{ slug?: string }>(
      jwt,
      "https://api.github.com/app",
      { method: "GET" },
      "read authenticated app",
    );
    return typeof body.slug === "string" && body.slug !== "" ? body.slug : null;
  } catch {
    return null;
  }
}

/** The required-status state of a branch's protection rule, or null when the
 *  branch has no rule at all (404). `hasRequiredStatusChecks` distinguishes a
 *  rule that has no required-status-check block (contexts POST would 404) from
 *  one whose block exists but lists nothing; `enforceAdmins` reads the
 *  enforce_admins sub-object (an `{enabled}` object, not a bare boolean). */
export interface BranchProtectionState {
  contexts: string[];
  hasRequiredStatusChecks: boolean;
  enforceAdmins: boolean;
}

export async function getBranchProtection(
  token: string, repo: string, branch: string,
): Promise<BranchProtectionState | null> {
  const { res, text } = await ghRequest(
    token,
    `https://api.github.com/repos/${repo}/branches/${encodeURIComponent(branch)}/protection`,
    { method: "GET" },
    `read ${repo} branch protection`,
    [404],
  );
  if (res.status === 404) return null;
  const body = JSON.parse(text || "{}") as {
    required_status_checks?: { contexts?: unknown } | null;
    enforce_admins?: { enabled?: unknown } | null;
  };
  const raw = body.required_status_checks?.contexts;
  return {
    contexts: Array.isArray(raw) ? raw.filter((c): c is string => typeof c === "string") : [],
    hasRequiredStatusChecks: body.required_status_checks !== undefined && body.required_status_checks !== null,
    enforceAdmins: body.enforce_admins?.enabled === true,
  };
}

/** PUT a fresh branch-protection rule (the CREATE path). GitHub's PUT replaces
 *  the whole rule and requires all four keys — omitting
 *  `required_pull_request_reviews` 422s — so this must run ONLY when no rule
 *  exists yet; the update path below touches nothing else. */
export async function setBranchProtectionRule(
  token: string, repo: string, branch: string, contexts: string[],
): Promise<void> {
  await ghRequest(
    token,
    `https://api.github.com/repos/${repo}/branches/${encodeURIComponent(branch)}/protection`,
    {
      method: "PUT",
      body: JSON.stringify({
        required_status_checks: { strict: false, contexts },
        enforce_admins: false,
        required_pull_request_reviews: null,
        restrictions: null,
      }),
    },
    `set ${repo} branch protection`,
  );
}

/** Append required-status contexts to an EXISTING rule (the UPDATE path). A
 *  full PUT here would wipe the rule's reviews/restrictions/admin setting, so
 *  this POSTs only the contexts sub-resource. Adding a context already present
 *  is a harmless no-op. */
export async function addBranchProtectionContexts(
  token: string, repo: string, branch: string, contexts: string[],
): Promise<void> {
  await ghRequest(
    token,
    `https://api.github.com/repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks/contexts`,
    { method: "POST", body: JSON.stringify({ contexts }) },
    `add ${repo} branch protection contexts`,
  );
}

/** Set strict on an EXISTING rule's required status checks (PATCH), without
 *  rewriting any other part of the rule. */
export async function setBranchProtectionStrict(
  token: string, repo: string, branch: string, strict: boolean,
): Promise<void> {
  await ghRequest(
    token,
    `https://api.github.com/repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`,
    { method: "PATCH", body: JSON.stringify({ strict }) },
    `set ${repo} branch protection strict`,
  );
}

/** Turn required status checks ON for an existing rule that lacks the block —
 *  via GraphQL `updateBranchProtectionRule`, which sets only those fields and
 *  never rewrites the rest of the rule. The REST contexts POST and the REST
 *  PATCH both 404 ("Required status checks not enabled") when the block is
 *  absent, so REST cannot create it; the mutation can. Resolves the rule's
 *  node id from the branch's ref first (one GraphQL call), then mutates (a
 *  second). */
export async function setBranchProtectionRequiredStatusChecks(
  token: string, repo: string, branch: string, strict: boolean, contexts: string[],
): Promise<void> {
  const [owner, name] = repo.split("/");
  const qualified = `refs/heads/${branch}`;
  const idQuery = `query($owner:String!,$repo:String!,$branch:String!){repository(owner:$owner,name:$repo){ref(qualifiedName:$branch){branchProtectionRule{id}}}}`;
  const resolved = await ghGraphQL<{ repository?: { ref?: { branchProtectionRule?: { id?: string } | null } | null } | null }>(
    token, idQuery, { owner, repo: name, branch: qualified },
    `resolve ${repo}@${branch} branch protection rule`,
  );
  const id = resolved.repository?.ref?.branchProtectionRule?.id;
  if (typeof id !== "string") {
    throw new Error(`resolve ${repo}@${branch} branch protection rule failed: no rule id`);
  }
  const mutation = `mutation($id:ID!,$contexts:[String!]!,$strict:Boolean!){updateBranchProtectionRule(input:{branchProtectionRuleId:$id,requiresStatusChecks:true,requiredStatusCheckContexts:$contexts,requiresStrictStatusChecks:$strict}){branchProtectionRule{id}}}`;
  await ghGraphQL<{ updateBranchProtectionRule?: { branchProtectionRule?: { id?: string } } }>(
    token, mutation, { id, contexts, strict },
    `set ${repo} branch protection required status checks`,
  );
}

/** Turn OFF admin enforcement on an existing rule. The enforce_admins
 *  sub-resource has no PATCH: DELETE is the only way to disable it without
 *  rewriting the whole rule with a PUT. */
export async function disableBranchProtectionEnforceAdmins(
  token: string, repo: string, branch: string,
): Promise<void> {
  await ghRequest(
    token,
    `https://api.github.com/repos/${repo}/branches/${encodeURIComponent(branch)}/protection/enforce_admins`,
    { method: "DELETE" },
    `disable ${repo} branch protection enforce admins`,
  );
}

/** Issue #1: GitHub's own `private` flag. Throws on non-2xx; the leak gate
 *  reads a throw as public, so only a confirmed private repo skips its scan. */
export async function repoIsPrivate(token: string, repo: string): Promise<boolean> {
  const body = await ghJson<{ private?: unknown }>(
    token,
    `https://api.github.com/repos/${repo}`,
    { method: "GET" },
    `read ${repo}`,
  );
  return body.private === true;
}

/** One file write, or — `content: null` — the removal of that path. Mirrors
 *  src/memory/compact.ts's FileChange exactly; a compaction plan's changes are
 *  handed here unmodified. */
interface RepoFileChange {
  path: string;
  content: string | null;
}

/**
 * Commits every change as ONE commit on a NEW branch, and returns its sha.
 *
 * Five calls, whatever the change count: resolve the base branch's commit,
 * read its tree, post a new tree over it, post the commit, create the ref. The
 * branch must not already exist — GitHub answers 422 "Reference already
 * exists" and that surfaces as-is, which is correct: a compaction branch is
 * named with a timestamp, so a collision means two passes are racing and the
 * second must not quietly write into the first one's branch.
 *
 * A `null` content becomes a tree entry with `sha: null`, which is the Git
 * Data API's own spelling of "this path is not in the new tree". JSON.stringify
 * preserves an explicit null (it drops `undefined`), so the deletion actually
 * reaches GitHub — the one detail this whole mechanism depends on.
 *
 * An empty change list throws instead of pushing an empty commit: a branch and
 * a PR with no diff is noise in a review queue that exists to be trusted.
 */
export async function commitFilesOnNewBranch(
  token: string, repo: string, base: string, branch: string, message: string,
  changes: RepoFileChange[],
): Promise<string> {
  if (changes.length === 0) throw new Error("commit refused: no changes");

  const ref = await ghJson<{ object: { sha: string } }>(
    token,
    `https://api.github.com/repos/${repo}/git/ref/heads/${base}`,
    { method: "GET" },
    `read ${base}`,
  );
  const baseCommit = ref.object.sha;

  const commit = await ghJson<{ tree: { sha: string } }>(
    token,
    `https://api.github.com/repos/${repo}/git/commits/${baseCommit}`,
    { method: "GET" },
    `read commit ${baseCommit}`,
  );

  const tree = await ghJson<{ sha: string }>(
    token,
    `https://api.github.com/repos/${repo}/git/trees`,
    {
      method: "POST",
      body: JSON.stringify({
        base_tree: commit.tree.sha,
        tree: changes.map((c) =>
          c.content === null
            ? { path: c.path, mode: "100644", type: "blob", sha: null }
            : { path: c.path, mode: "100644", type: "blob", content: c.content }),
      }),
    },
    "create tree",
  );

  const newCommit = await ghJson<{ sha: string }>(
    token,
    `https://api.github.com/repos/${repo}/git/commits`,
    { method: "POST", body: JSON.stringify({ message, tree: tree.sha, parents: [baseCommit] }) },
    "create commit",
  );

  await ghJson<unknown>(
    token,
    `https://api.github.com/repos/${repo}/git/refs`,
    { method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: newCommit.sha }) },
    `create branch ${branch}`,
  );

  return newCommit.sha;
}

/**
 * Every blob path in a repo at a ref, one call. Recursive, because fleet
 * memory is two levels deep (`fleet/memory/<studio>/<file>.md`) and walking it
 * through the Contents API would cost one listing per studio directory.
 *
 * `truncated` is GitHub's own signal that the tree was too large to return
 * whole; it throws rather than returning a subset, for the same reason
 * src/memory/routes.ts caps the file count — a memory file missing from the
 * survey looks uncited, and an uncited file is a demotion candidate.
 */
export async function listRepoTree(token: string, repo: string, ref: string): Promise<string[]> {
  const body = await ghJson<{ tree?: { path: string; type: string }[]; truncated?: boolean }>(
    token,
    `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    { method: "GET" },
    `read tree ${ref}`,
  );
  if (body.truncated === true) {
    throw new Error(`read tree ${ref} failed: GitHub truncated the listing for ${repo}`);
  }
  return (body.tree ?? []).filter((e) => e.type === "blob").map((e) => e.path);
}

/**
 * Opens the pull request. Returns the number and the html_url, because the
 * URL is what actually reaches a human — a compaction the operator cannot
 * click is a compaction nobody reviews.
 *
 * A 403 "Resource not accessible by integration" here means the GitHub App
 * installation has no `pull_requests: write` permission. That surfaces as a
 * thrown error on purpose: silently downgrading to a direct commit would
 * defeat the entire mitigation this function exists for.
 */
export async function openPullRequest(
  token: string, repo: string, head: string, base: string, title: string, body: string,
): Promise<{ number: number; url: string }> {
  const pr = await ghJson<{ number: number; html_url: string }>(
    token,
    `https://api.github.com/repos/${repo}/pulls`,
    { method: "POST", body: JSON.stringify({ title, body, head, base }) },
    "open pull request",
  );
  return { number: pr.number, url: pr.html_url };
}

/**
 * P6a: can this credential WRITE to this repo — the token provider's answer to
 * the reachability question `listInstallationRepos` answers for the App
 * (src/github/auth.ts's reachRepo picks between them, per repo owner).
 *
 * It works for ANY owner, which is the whole point: a GitHub App installs per
 * ACCOUNT, so an org installation can never list `rafarc21/sample` however
 * many times the App is installed; asking one credential about one repo has no
 * such structural blind spot.
 *
 * WRITE, not merely readable, and that is a security requirement rather than a
 * nicety. Measured against a real fine-grained PAT, 2026-08-30:
 *
 *   GET /repos/rafarc21/sample   -> 200  permissions {admin:T, push:T,  pull:T}
 *   GET /repos/torvalds/linux       -> 200  permissions {admin:F, push:F,  pull:T}
 *   GET /repos/acme-org/websites -> 404  (private, never granted)
 *
 * A fine-grained PAT answers 200 for EVERY public repo on GitHub, granted or
 * not. So "can it GET this" would let any caller point a studio at any public
 * repo in the world — and that studio's container holds the fleet's own
 * credential, so an attacker-chosen checkout becomes a foothold next to it.
 * `permissions.push` is the honest boundary instead: a studio clones AND
 * pushes (task branches, rescue pushes, PRs), so read-only access is not
 * "reachable" for this fleet's purposes, and requiring write shrinks the
 * accepted set from "every public repo" to "repos this token was actually
 * granted".
 *
 * Fails CLOSED on a response carrying no `permissions` object at all: absent
 * is not `true`.
 *
 * `false` means the credential may not write it. `throw` means the question
 * could not be answered — and the two are deliberately different outcomes all
 * the way up: reachRepo's callers turn a false into 403 ("no") and a throw
 * into 503 ("ask again"), so a GitHub outage never reads to an operator as a
 * permission problem they would then go and "fix".
 *
 * Only 403 and 404 are `false` on the status line. Note 404 is AMBIGUOUS under
 * a PAT — a private repo outside the grant answers exactly as a repo that does
 * not exist does, GitHub declining to confirm existence to a credential with
 * no access. That is why the refusal message (auth.ts's TOKEN_REMEDY) names
 * both readings rather than asserting either. Everything else — 401 on a
 * revoked token, 5xx, a rate limit — throws, since none of them are an answer.
 */
export async function repoIsWritable(token: string, repo: string): Promise<boolean> {
  // 403 and 404 are the token's own answer (false), everything else throws —
  // ghRequest handles the throw with GitHub's own words (the token never in
  // the message); only the two false statuses survive here.
  const { res, text } = await ghRequest(
    token,
    `https://api.github.com/repos/${repo}`,
    { method: "GET" },
    `read ${repo}`,
    [403, 404],
  );
  if (res.status === 403 || res.status === 404) return false;
  const body = JSON.parse(text) as { permissions?: { push?: boolean } };
  return body.permissions?.push === true;
}

/**
 * Does this PR exist? 404 is `false`; 2xx is `true`; everything else THROWS.
 *
 * Same convention as repoIsWritable above, and the same 404 ambiguity applies
 * — under a PAT a private repo outside the grant answers exactly as a missing
 * one does. That ambiguity is acceptable HERE in a way it is not for auth: the
 * caller (board.ts's commentEnvelope) treats a throw as inconclusive and
 * proceeds, so the only outcome a false 404 produces is a refused claim on a
 * repo the fleet cannot see anyway.
 */
export async function pullRequestExists(token: string, repo: string, number: number): Promise<boolean> {
  return exists(token, `https://api.github.com/repos/${repo}/pulls/${number}`, `read ${repo}#${number}`);
}

/**
 * Every open PR on a repo, by number.
 *
 * One page (GitHub's own maximum, 100). A fleet whose open-PR list is longer
 * than that is not quiescent by any reading, so paging would only make a
 * "definitely busy" answer more precise.
 *
 * THROWS on any non-2xx, deliberately: its only caller is the quiescence
 * check, which is fail-CLOSED. An error swallowed into `[]` here would read
 * as "no open PRs" and could stop supervision of a fleet mid-flight.
 */
export async function listOpenPullNumbers(token: string, repo: string): Promise<number[]> {
  const params = new URLSearchParams({ state: "open", per_page: "100" });
  const raw = await ghJson<{ number: number }[]>(
    token,
    `https://api.github.com/repos/${repo}/pulls?${params.toString()}`,
    { method: "GET" },
    `list open pulls for ${repo}`,
  );
  return raw.map((p) => p.number);
}

/**
 * Every open PR on a repo, WITH the files each one changed — board issue
 * #112 / #70 ask 8's own path-claim check (src/board/board.ts's
 * pathClaimWarnings, the only caller).
 *
 * Reuses listOpenPullNumbers above for the PR list (one page, GitHub's own
 * 100 max, same "a fleet with more open PRs than that is out of scope for
 * this check" posture that function's own comment already states), then one
 * files call per PR — also one page each (`per_page=100`), same posture:
 * a single PR touching more than 100 files is out of scope for a
 * lightweight warning, not a case worth a second page for.
 *
 * Same `ghJson`/`GH_HEADERS` helpers and the same "GitHub's own words on any
 * non-2xx, token never in the message" convention as every other function in
 * this module.
 */
export async function listOpenPullFiles(token: string, repo: string): Promise<{ number: number; files: string[] }[]> {
  const numbers = await listOpenPullNumbers(token, repo);
  return Promise.all(numbers.map(async (number) => {
    const raw = await ghJson<{ filename: string }[]>(
      token,
      `https://api.github.com/repos/${repo}/pulls/${number}/files?per_page=100`,
      { method: "GET" },
      `list files for pull ${repo}#${number}`,
    );
    return { number, files: raw.map((f) => f.filename) };
  }));
}

/**
 * Does this branch exist? Same convention as pullRequestExists above: 404 is
 * `false`, 2xx is `true`, everything else throws with GitHub's own words (the
 * token never appears in them).
 *
 * Task #119's whole reason for being: a §6 verification step naming a branch
 * is a CLAIM ("against branch ci/fleet-check-workflow"), and this is the one
 * mechanical check that tells a human whether the claim is even followable —
 * see src/board/verify.ts's attemptVerification, the only caller.
 */
export async function branchExists(token: string, repo: string, branch: string): Promise<boolean> {
  return exists(token, `https://api.github.com/repos/${repo}/branches/${encodeURIComponent(branch)}`, `read ${repo}@${branch}`);
}

/**
 * Does this commit exist? Same convention again — 404 is `false`, 2xx is
 * `true`, everything else throws. `sha` may be any ref the Commits API
 * resolves (a full or abbreviated sha, in practice — src/board/verify.ts's
 * extractRefCandidates only ever extracts something sha-shaped for this
 * check), same as branchExists above is only ever called with something
 * branch-shaped.
 */
export async function commitExists(token: string, repo: string, sha: string): Promise<boolean> {
  return exists(token, `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(sha)}`, `read ${repo}@${sha}`);
}

/**
 * Does this issue exist? Same convention as pullRequestExists above — 404 is
 * `false`, 2xx is `true`, everything else throws with GitHub's own words.
 * GitHub's Issues endpoint answers for a plain issue AND for a pull request
 * opened against this repo (a PR is an issue with a `pull_request` field
 * attached), so this reads correctly for either.
 *
 * Task #126: one of the shapes src/board/verify.ts's parseGithubUrl
 * recognizes (`/<owner>/<repo>/issues/<n>`), used by
 * src/board/routes.ts's realVerifyFetch so an issue url in a §6
 * verification block is answered by the fleet's own credential instead of
 * an anonymous fetch that 404s on every private repo.
 */
export async function issueExists(token: string, repo: string, number: number): Promise<boolean> {
  return exists(token, `https://api.github.com/repos/${repo}/issues/${number}`, `read ${repo}#${number}`);
}

/** #1430: an issue's or PR's `state` ("open" | "closed"; a merged PR reads
 *  "closed"). Throws on any non-2xx, so the caller fails closed. #1434 r2: the
 *  repo slug is validated before the URL is built — a qualified commit ref is
 *  attacker-shaped text, and a malformed slug (a `.`/`..` path segment, a
 *  missing slash) must fail closed here, never smuggle a request elsewhere. */
const ISSUE_STATE_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export async function issueState(token: string, repo: string, number: number): Promise<string> {
  const segments = repo.split("/");
  if (!ISSUE_STATE_REPO.test(repo) || segments.some((s) => s === "." || s === "..")) {
    throw new Error(`state of ${repo}#${number} refused: not an owner/name repo`);
  }
  const issue = await ghJson<{ state?: string }>(
    token, `https://api.github.com/repos/${repo}/issues/${number}`, { method: "GET" }, `state of ${repo}#${number}`);
  return issue.state ?? "";
}

/**
 * Does this path exist at this ref? One Contents API call answers BOTH a
 * `/blob/<ref>/<path>` (file) and a `/tree/<ref>/<path>` (directory) url —
 * GitHub's own Contents API responds identically to either shape (a single
 * object for a file, an array for a directory; 404 either way if nothing is
 * there at that ref), so parseGithubUrl maps both to this one check. Same
 * 404/2xx/throw convention as commitExists above.
 */
export async function pathExists(token: string, repo: string, path: string, ref: string): Promise<boolean> {
  return exists(
    token,
    `https://api.github.com/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
    `read ${repo}:${path}@${ref}`,
  );
}

/**
 * Does this compare resolve? `base` and `head` are whatever
 * `/<owner>/<repo>/compare/<base>...<head>` named — each may itself be a
 * branch, tag, or sha, same "any ref the API resolves" latitude commitExists
 * above documents for `sha`. Same 404/2xx/throw convention throughout this
 * module; the token never appears in a thrown message.
 */
export async function compareExists(token: string, repo: string, base: string, head: string): Promise<boolean> {
  return exists(
    token,
    `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    `read ${repo} compare ${base}...${head}`,
  );
}

// --- board issue #8: auto-close on promote -----------------------------
//
// GitHub only auto-closes an issue via a "Fixes #N" keyword when the PR's
// commits land on the repo's DEFAULT branch. Every PR in this fleet merges
// into `staging` first — the keyword never fires there, and promoting
// staging -> main later (almost always a squash, one NEW commit) never
// re-processes the original small PR's own keyword. The primitives below are
// what src/github/promote-close.ts (the commit -> PR -> issue resolver) and
// src/studio/task-reap.ts (the poll-based backfill) need from real GitHub;
// everything else in those two modules is pure and DI'd over fakes of these.

/** One open PR with the head sha, base ref and state the shared-head guard
 *  (#1172/#1215) reads. */
export interface OpenPull { number: number; headSha: string; baseRef: string; state: string }

/** Page size and page cap for listOpenPulls (below), the same Link-header page
 *  shape as listAllBranchNames: capped so a huge repo cannot loop forever. */
export const OPEN_PULLS_PAGE_SIZE = 100;
export const OPEN_PULLS_MAX_PAGES = 10;

/** Every open PR on a repo, with the head sha and base ref — the shared-head
 *  guard (#1172) reads it before every success post. Paged by GitHub's Link
 *  header like listAllBranchNames: `truncated` means the page cap was hit while
 *  GitHub still offered a `next` link, so the result is a prefix and the guard
 *  must fail closed on it — a prefix read as "no shared head" is the false
 *  green #1172 exists to prevent. THROWS on any non-2xx, deliberately: the
 *  guard's caller fails CLOSED on a listing error after its retries run out. */
export async function listOpenPulls(token: string, repo: string): Promise<{ pulls: OpenPull[]; truncated: boolean }> {
  const pulls: OpenPull[] = [];
  let url: string | null = `https://api.github.com/repos/${repo}/pulls?state=open&per_page=${OPEN_PULLS_PAGE_SIZE}`;
  for (let page = 1; page <= OPEN_PULLS_MAX_PAGES && url !== null; page++) {
    const { res, text } = await ghRequest(
      token, url, { method: "GET", headers: GH_HEADERS_GET(token) }, `list open pulls for ${repo}`,
    );
    for (const p of JSON.parse(text) as { number: number; head: { sha: string }; base: { ref: string }; state: string }[]) {
      pulls.push({ number: p.number, headSha: p.head.sha, baseRef: p.base.ref, state: p.state });
    }
    url = nextPageLink(res.headers.get("link"));
  }
  return { pulls, truncated: url !== null };
}

/** One PR a commit belongs to — `GET .../commits/{sha}/pulls`. Only the
 *  fields promote-close.ts actually reads: `number` to chase
 *  closingIssuesForPull/listPullCommits with, `base`/`head` for a caller
 *  that wants to reason about which branch a PR targets (this module makes
 *  no judgement call itself — see promote-close.ts's own squash-fallback
 *  rule for why "closingIssuesReferences came back empty" is used instead of
 *  a base/head heuristic). */
interface CommitPull {
  number: number;
  base: string;
  head: string;
  /** The head branch's tip sha — the guard filters shared heads on it (#1214). */
  headSha: string;
  /** open | closed — the shared-head guard (#1172) keeps only "open". */
  state: string;
}

export async function listPullsForCommit(token: string, repo: string, sha: string): Promise<CommitPull[]> {
  const raw = await ghJson<{ number: number; base: { ref: string }; head: { ref: string; sha: string }; state: string }[]>(
    token,
    `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(sha)}/pulls`,
    { method: "GET" },
    `list pulls for commit ${sha}`,
  );
  return raw.map((p) => ({ number: p.number, base: p.base.ref, head: p.head.ref, headSha: p.head.sha, state: p.state }));
}

/** One page of a PR's original commits — GitHub's own maximum of 100 per
 *  page, the same one-page posture as listOpenPullNumbers/listOpenPullFiles
 *  above (whose bare per_page=100 carries the same note), not the multi-page
 *  INSTALLATION_REPOS_PAGE_SIZE/BRANCH_NAMES_PAGE_SIZE loops. A PR with more
 *  than 100 original commits truncates silently, so the cap is named rather
 *  than bare. */
export const PULL_COMMITS_PAGE_SIZE = 100;

/**
 * A PR's own ORIGINAL commit shas, regardless of how it was merged.
 * Squash-merging changes what lands on the base branch (one new commit,
 * new sha) but never what this endpoint reports — which is exactly why
 * promote-close.ts's squash fallback calls this to recover the pre-squash
 * commits a promotion PR's own `closingIssuesReferences` had nothing to say
 * about.
 */
export async function listPullCommits(token: string, repo: string, pullNumber: number): Promise<string[]> {
  const raw = await ghJson<{ sha: string }[]>(
    token,
    `https://api.github.com/repos/${repo}/pulls/${pullNumber}/commits?per_page=${PULL_COMMITS_PAGE_SIZE}`,
    { method: "GET" },
    `list commits for pull ${repo}#${pullNumber}`,
  );
  return raw.map((c) => c.sha);
}

/**
 * `PATCH .../issues/{n} {state:"closed", state_reason:"completed"}`. The one
 * write this fleet had no primitive for before this task — every prior issue
 * helper (this file and board/api.ts) was read/label/comment only. Idempotent
 * on GitHub's own side (closing an already-closed issue is a harmless 200),
 * which is what lets board/close-action.ts call it unconditionally once its
 * own dedup guard has let a call through. `state_reason: "completed"` on
 * purpose (board issue #157) — every caller here (the webhook auto-close,
 * reap's backfill) is closing a task the board itself already tracked as
 * genuinely done, never "not planned" or "duplicate".
 */
export async function closeIssue(
  token: string, repo: string, number: number, reason: "completed" | "not_planned" = "completed",
): Promise<void> {
  await ghJson<unknown>(
    token,
    `https://api.github.com/repos/${repo}/issues/${number}`,
    { method: "PATCH", body: JSON.stringify({ state: "closed", state_reason: reason }) },
    `close issue ${repo}#${number}`,
  );
}

const GITHUB_GRAPHQL_URL = "https://api.github.com/graphql";

/**
 * The one GraphQL client in this codebase — everything else here is REST.
 * A 200 transport response carrying a top-level `errors[]` array is
 * GraphQL's OWN way of reporting a failure (a bad PR number, a scope this
 * token lacks) — checked and thrown on explicitly, since `res.ok` alone
 * would read that as success. Transport-status throwing comes from
 * ghRequest; the errors[] and no-data checks are GraphQL's own layer
 * above it.
 */
async function ghGraphQL<T>(
  token: string, query: string, variables: Record<string, unknown>, what: string,
): Promise<T> {
  const { text } = await ghRequest(
    token,
    GITHUB_GRAPHQL_URL,
    { method: "POST", body: JSON.stringify({ query, variables }) },
    what,
  );
  const body = JSON.parse(text) as { data?: T; errors?: { message: string }[] };
  if (body.errors && body.errors.length > 0) {
    throw new Error(`${what} failed: ${body.errors.map((e) => e.message).join("; ")}`);
  }
  if (body.data === undefined) throw new Error(`${what} failed: GraphQL returned no data`);
  return body.data;
}

/**
 * Issue #268/#284 round 2: GitHub's canonical `owner/name` for `repo`,
 * resolved live so a stale (renamed/transferred) slug still answers
 * correctly — the SAME `repository(owner:$owner,name:$repo){nameWithOwner}`
 * query `getIssueCloser`/`closingIssuesForPull` below already make to learn
 * this as a side effect of a different question. This asks it standalone,
 * for `board/assign-wake.ts` and `board/comment-wake.ts`'s own studio-repo
 * checks (`github/wake-events.ts`'s `sameRepoSlug`), which have no other
 * GitHub call of their own to piggyback it on.
 */
export async function resolveCanonicalRepoName(token: string, repo: string): Promise<string> {
  const [owner, name] = repo.split("/");
  const query = `query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){nameWithOwner}}`;
  const data = await ghGraphQL<{ repository?: { nameWithOwner?: string } }>(
    token, query, { owner, repo: name }, `canonical name for ${repo}`,
  );
  return data.repository?.nameWithOwner ?? repo;
}

type ClosingIssueNode = { number: number; repository: { nameWithOwner: string } };

/** "This repo" for a name from GitHub: the caller's slug OR GitHub's
 *  canonical owner/name (#265) — after a rename/transfer the slug is stale and
 *  GitHub names the issue by its new home (the getIssueCloser pattern,
 *  #149). Any case. A name that is absent (undefined) is never this
 *  repo: getIssueCloser's PR-closer path reads that as foreign (#367).
 *  Issue #252: GitHub resolves "Fixes other/repo#12" into
 *  closingIssuesReferences too. Only this repo's issues are ours to close. */
function sameRepoName(known: readonly string[], name: string | undefined): boolean {
  return name !== undefined && known.map((r) => r.toLowerCase()).includes(name.toLowerCase());
}

function sameRepoIssues(nodes: ClosingIssueNode[], names: readonly string[]): number[] {
  return nodes.filter((n) => sameRepoName(names, n.repository.nameWithOwner)).map((n) => n.number);
}

/**
 * Board issue #8's step 2: the issue(s) a PR's own `Fixes #N`-style closing
 * keyword names, straight from GitHub's own parse of it — never re-derived
 * from the PR body text here. Query kept deliberately minimal (just
 * `nodes { number repository { nameWithOwner } }`, the repo to drop other
 * repos' issues, #252).
 */
export async function closingIssuesForPull(token: string, repo: string, pullNumber: number): Promise<number[]> {
  const [owner, name] = repo.split("/");
  const query = `query($owner:String!,$repo:String!,$number:Int!){` +
    `repository(owner:$owner,name:$repo){nameWithOwner ` +
    `pullRequest(number:$number){closingIssuesReferences(first:20){nodes{number repository{nameWithOwner}}}}}}`;
  const data = await ghGraphQL<{
    repository?: { nameWithOwner?: string; pullRequest?: { closingIssuesReferences?: { nodes?: ClosingIssueNode[] } } };
  }>(token, query, { owner, repo: name, number: pullNumber }, `closing issues for ${repo}#${pullNumber}`);
  const names = [repo, data.repository?.nameWithOwner ?? repo];
  return sameRepoIssues(data.repository?.pullRequest?.closingIssuesReferences?.nodes ?? [], names);
}

/** Who closed an issue, from the newest ClosedEvent on its timeline.
 *  `stateReason` is GitHub's own (`COMPLETED`, `NOT_PLANNED`, `DUPLICATE`),
 *  `null` when GitHub reports none. `closer` is `null` when it was closed
 *  by hand, or there is no ClosedEvent at all. A PR closer carries its
 *  `repo`: the caller's own slug when it is this repo (any case, or the name
 *  before a rename), else the other repo's owner/name — a PR elsewhere can
 *  close this issue too. A
 *  commit closer with a merged PR in THIS repo reads as that PR (a squash
 *  merge closes the issue from the commit, not the PR). */
export interface IssueCloser {
  stateReason: string | null;
  closer: { kind: "pr"; number: number; merged: boolean; repo: string } | { kind: "commit"; sha: string } | null;
}

/**
 * Board issue #138: a token-auth repo gets no webhooks, and a PR that closed
 * a task with `Closes #N` often never lands a result envelope. task-reap.ts
 * asks this for a CLOSED task with no envelope PR — the same closing
 * reference webhook.ts's path 1 follows, read back from the issue side.
 */
export async function getIssueCloser(token: string, repo: string, number: number): Promise<IssueCloser> {
  const [owner, name] = repo.split("/");
  const query = `query($owner:String!,$repo:String!,$number:Int!){` +
    `repository(owner:$owner,name:$repo){nameWithOwner issue(number:$number){stateReason ` +
    `timelineItems(itemTypes:[CLOSED_EVENT],last:1){nodes{... on ClosedEvent{closer{__typename ` +
    `... on PullRequest{number merged repository{nameWithOwner}} ` +
    `... on Commit{oid associatedPullRequests(first:5){nodes{number merged repository{nameWithOwner}}}}}}}}}}}`;
  type Pr = { number: number; merged?: boolean; repository?: { nameWithOwner?: string } };
  type Closer = (Partial<Pr> & {
    __typename: string; oid?: string; associatedPullRequests?: { nodes?: Pr[] };
  }) | null;
  const data = await ghGraphQL<{
    repository?: {
      nameWithOwner?: string;
      issue?: { stateReason?: string | null; timelineItems?: { nodes?: { closer?: Closer }[] } };
    };
  }>(token, query, { owner, repo: name, number }, `closer of ${repo}#${number}`);
  const issue = data.repository?.issue;
  const names = [repo, data.repository?.nameWithOwner ?? repo];
  const raw = issue?.timelineItems?.nodes?.at(-1)?.closer ?? null;
  let closer: IssueCloser["closer"] = null;
  if (raw?.__typename === "PullRequest" && typeof raw.number === "number") {
    const prRepo = raw.repository?.nameWithOwner;
    closer = { kind: "pr", number: raw.number, merged: raw.merged === true, repo: sameRepoName(names, prRepo) ? repo : prRepo ?? "" };
  } else if (raw?.__typename === "Commit" && typeof raw.oid === "string") {
    const pr = raw.associatedPullRequests?.nodes?.find((n) => n.merged === true && sameRepoName(names, n.repository?.nameWithOwner));
    closer = pr ? { kind: "pr", number: pr.number, merged: true, repo } : { kind: "commit", sha: raw.oid };
  }
  return { stateReason: issue?.stateReason ?? null, closer };
}

/** A PR's merge state, as task-reap.ts's landed-check needs it: whether it
 *  merged at all, the sha that landed (null until it does), and which
 *  branch it targeted — `staging` in the common case, occasionally the
 *  default branch directly. */
interface PullRequestInfo {
  number: number;
  merged: boolean;
  mergeCommitSha: string | null;
  baseRef: string;
  headRef: string;
  /** Issue #248: where a closing keyword lives when closingIssuesReferences
   *  is empty (any PR into staging). `body` is "" when GitHub sends null. */
  title: string;
  body: string;
  /** Issue #265: GitHub's canonical owner/name for the PR's repo — differs
   *  from the caller's slug after a rename/transfer. */
  repoFullName: string;
  /** #715: the base repo's private flag. A private gate leg clones through the git proxy. */
  baseRepoPrivate: boolean;
  /** Board issue #332: GitHub's own open/closed — `state === "open"` on the
   *  same single GET everything above already reads, so no second call. The
   *  park/destroy unmerged-PR warning (src/board/open-prs.ts) needs it to
   *  exclude a CLOSED-unmerged PR: it can never merge, so warning about it
   *  would nag forever. */
  open: boolean;
  /** #1276: the PR's live head sha, read from the SAME GET that returns every
   *  other field — so a caller that needs the head sha does not pay a second
   *  /pulls/{number} GET (the gate run's resolve-pr step did exactly that). */
  headSha: string;
  /** #1346: whether the PR's head repo is the SAME repo as its base repo —
   *  false for every fork PR, and for a fork whose source repo is gone
   *  (GitHub sends `head.repo: null` for a deleted fork — fail closed, never
   *  treat a vanished identity as same-repo). Case-insensitive, matching how
   *  GitHub itself treats `owner/name`. Gate-scoped secrets (secrets-scope.ts)
   *  are the one thing this flag gates; nothing else in this repo reads it. */
  sameRepo: boolean;
  /** #1346 security review r1: GitHub's own author_association for this PR
   *  ("OWNER"/"MEMBER"/"COLLABORATOR"/"CONTRIBUTOR"/"FIRST_TIME_CONTRIBUTOR"/
   *  "NONE"/...), read off the same GET. "NONE" when GitHub sends none at all
   *  (never seen in practice, but fail closed rather than guess trusted). */
  authorAssociation: string;
  /** #1346 security review r1: the PR author's GitHub account type is "Bot"
   *  (dependabot[bot] and friends) — sameRepo alone does not distinguish a
   *  human collaborator's branch from an automated one. */
  authorIsBot: boolean;
  /** #1380: the PR author's own GitHub login, exactly as GitHub returns it
   *  (e.g. "fleetflare-bot[bot]" for a GitHub App's own PRs). Read off the
   *  same GET as everything else here. Gate-scoped secrets (secrets-scope.ts's
   *  trustedForSecrets) is the one thing this field gates: an opt-in,
   *  EXACT-match comparison against an OPS-configured trusted App slug,
   *  never a prefix or substring check. "" when GitHub sends no user at all
   *  (never seen in practice; fails every exact-match comparison, same as
   *  authorAssociation's "NONE" fallback). */
  authorLogin: string;
}

export async function getPullRequest(token: string, repo: string, number: number): Promise<PullRequestInfo> {
  const raw = await ghJson<{
    number: number; merged?: boolean; merge_commit_sha?: string | null;
    state?: string;
    base: { ref: string; repo?: { full_name?: string; private?: boolean } };
    head: { ref: string; sha?: string; repo?: { full_name?: string } | null };
    title?: string; body?: string | null;
    author_association?: string;
    user?: { type?: string; login?: string } | null;
  }>(
    token,
    `https://api.github.com/repos/${repo}/pulls/${number}`,
    { method: "GET" },
    `read pull ${repo}#${number}`,
  );
  const baseFullName = raw.base.repo?.full_name ?? repo;
  const headFullName = raw.head.repo?.full_name;
  return {
    number: raw.number,
    merged: raw.merged === true,
    mergeCommitSha: raw.merge_commit_sha ?? null,
    baseRef: raw.base.ref,
    headRef: raw.head.ref,
    title: raw.title ?? "",
    body: raw.body ?? "",
    repoFullName: baseFullName,
    baseRepoPrivate: raw.base.repo?.private === true,
    open: raw.state === "open",
    headSha: raw.head.sha ?? "",
    sameRepo: headFullName !== undefined && headFullName.toLowerCase() === baseFullName.toLowerCase(),
    authorAssociation: raw.author_association ?? "NONE",
    authorIsBot: raw.user?.type === "Bot",
    authorLogin: raw.user?.login ?? "",
  };
}

/**
 * Issue #248/#265: does this PR claim to close `issue` — a same-repo
 * closing reference, else a closing keyword in its title/body? Same repo is
 * the caller's slug or GitHub's canonical name, so a stale (renamed or
 * transferred) board slug still claims. task-reap's `prClaims`.
 */
export async function pullClaimsIssue(token: string, repo: string, pullNumber: number, issue: number): Promise<boolean> {
  if ((await closingIssuesForPull(token, repo, pullNumber)).includes(issue)) return true;
  const pr = await getPullRequest(token, repo, pullNumber);
  return closesIssueByKeyword(`${pr.title}\n${pr.body}`, issue, [repo, pr.repoFullName]);
}

/**
 * Is `sha` already reachable from `branch`'s tip — squash-strategy-agnostic,
 * unlike asking "is this exact sha an ancestor" by walking git history
 * directly (which a squash promotion would answer "no" to even once the
 * work IS on the branch, since squashing produces a brand new sha with no
 * parent link to the original commits at all). Wraps the same compare
 * endpoint `compareExists` above already uses, but reads the body instead of
 * discarding it: `ahead_by === 0` means `sha` contributes nothing beyond
 * what `branch` already has — every commit reachable from it is ALREADY
 * reachable from `branch`, which is exactly "landed" regardless of whether
 * that happened via a direct merge, a regular merge commit, or a squash
 * somewhere upstream of `branch`'s current tip.
 *
 * A 404 (a bad or unresolvable ref) reads as `false`, same convention as
 * `compareExists`'s own 404 handling — not yet resolvable is not yet landed,
 * not a hard failure. Everything else throws GitHub's own words.
 */
export async function commitReachableFromBranch(
  token: string, repo: string, branch: string, sha: string,
): Promise<boolean> {
  // A 404 (bad or unresolvable ref) reads as false — ghRequest passes it
  // through via okStatuses; everything else not-ok throws with GitHub's
  // own words.
  const { res, text } = await ghRequest(
    token,
    `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(branch)}...${encodeURIComponent(sha)}`,
    { method: "GET" },
    `compare ${repo} ${branch}...${sha}`,
    [404],
  );
  if (res.status === 404) return false;
  const body = JSON.parse(text) as { ahead_by?: number };
  return body.ahead_by === 0;
}

// --- issue #217: rescue-branch GC -----------------------------------------

/** Every branch under `refs/heads/<prefix>` with its tip sha. */
export async function listMatchingBranches(token: string, repo: string, prefix: string): Promise<{ name: string; sha: string }[]> {
  const refs = await ghJson<{ ref: string; object: { sha: string } }[]>(
    token,
    `https://api.github.com/repos/${repo}/git/matching-refs/heads/${prefix}`,
    { method: "GET" },
    `list ${repo} refs/heads/${prefix}*`,
  );
  return refs.map((r) => ({ name: r.ref.replace(/^refs\/heads\//, ""), sha: r.object.sha }));
}

/**
 * Issue #234, survival re-brief SOURCE 4 (`resolveSurvivalInput`,
 * src/studio/survival-delivery.ts): every branch name on origin, by plain
 * listing rather than a prefix query — the task-number match this feeds is a
 * NAME match anywhere in the branch name (anchored on `-`/`/` boundaries),
 * not a prefix match, and a task number is rarely the literal first token of
 * a branch name (`fix-231-replaced-session`, not `231-...`), so
 * `listMatchingBranches` above (a prefix-anchored `git/matching-refs` query)
 * does not help here.
 *
 * PR #239 review finding 1: one page (GitHub's own 100-item max) used to be
 * the whole of this function, which is the ORIGINAL #234 bug all over again
 * for any repo with more than one page of branches — a task branch sitting
 * on page 2 was invisible to this check exactly the way it used to be
 * invisible to `listAllBranchNames`'s own absence before #234 was fixed.
 * Measured against this repo's own origin, 2026-10-05:
 * `git ls-remote origin 'refs/heads/*' | wc -l` → 116, already past one page
 * today. Same page-size/page-cap shape `listInstallationRepos` above already
 * uses, except the terminator here is GitHub's OWN pagination signal (the
 * `Link: rel="next"` response header) rather than a trusted `total_count` —
 * the branches-list endpoint carries no body-level total this function could
 * read instead.
 */
export const BRANCH_NAMES_PAGE_SIZE = 100;
export const BRANCH_NAMES_MAX_PAGES = 10;

/**
 * `truncated: true` means the page cap (`BRANCH_NAMES_MAX_PAGES`) was hit
 * while GitHub still had a `next` link to offer — the result is a genuine
 * PREFIX of the real branch list, not the whole of it, and callers must say
 * so rather than let an incomplete list read as "that's everything" (the
 * same distinction `listRepoTree`'s own `truncated` check draws, just
 * recovered instead of thrown — a repo this large is exactly the case #234
 * exists to still cover, not a reason to give up on it).
 */
export async function listAllBranchNames(
  token: string, repo: string,
): Promise<{ names: string[]; truncated: boolean }> {
  const names: string[] = [];
  let url: string | null = `https://api.github.com/repos/${repo}/branches?per_page=${BRANCH_NAMES_PAGE_SIZE}`;
  for (let page = 1; page <= BRANCH_NAMES_MAX_PAGES && url !== null; page++) {
    // Bodyless GET — GH_HEADERS_GET keeps the exact 3-key set, and the Link
    // header still comes off the returned res (ghRequest hands it back).
    const { res, text } = await ghRequest(
      token,
      url,
      { method: "GET", headers: GH_HEADERS_GET(token) },
      `list branches for ${repo}`,
    );
    for (const b of JSON.parse(text) as { name: string }[]) names.push(b.name);
    url = nextPageLink(res.headers.get("link"));
  }
  return { names, truncated: url !== null };
}

/** A commit's committer date (ISO). */
export async function commitDate(token: string, repo: string, sha: string): Promise<string> {
  const c = await ghJson<{ commit: { committer: { date: string } } }>(
    token,
    `https://api.github.com/repos/${repo}/commits/${sha}`,
    { method: "GET" },
    `read ${repo} commit ${sha}`,
  );
  return c.commit.committer.date;
}

/** `head` against `base`: commits ahead, and every file the diff touches. */
/** The most files one compare call lists. A list at this cap may be cut short, so
 *  it cannot prove that nothing gated changed (#1095 round 3). */
export const COMPARE_FILE_CAP = 300;
/** GitHub's own compare endpoint caps commits at 250 (same cap compareAhead
 *  notes). A list at this cap may be cut short, so a leak scan cannot trust it. */
export const COMPARE_COMMIT_CAP = 250;

export async function compareFiles(
  token: string, repo: string, base: string, head: string,
): Promise<{ aheadBy: number; files: string[]; mergeBaseSha: string; truncated: boolean }> {
  const c = await ghJson<CompareResponse>(
    token,
    `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    { method: "GET" },
    `read ${repo} compare ${base}...${head}`,
  );
  return compareSummary(c);
}

/** The compare response fields the gate reads. */
export interface CompareResponse {
  ahead_by: number;
  merge_base_commit?: { sha: string };
  files?: { filename: string; previous_filename?: string }[];
}

/** What the gate takes from one compare response (#1095 round 3). `mergeBaseSha`
 *  is the commit the PR branched from: the PR's own config is compared there, not
 *  at the base tip. `truncated` is set when the list hit COMPARE_FILE_CAP. A
 *  response with no merge base throws, so the step retries rather than guessing. */
export function compareSummary(c: CompareResponse): { aheadBy: number; files: string[]; mergeBaseSha: string; truncated: boolean } {
  const mergeBaseSha = c.merge_base_commit?.sha;
  if (!mergeBaseSha) throw new Error("compare response has no merge_base_commit");
  return {
    aheadBy: c.ahead_by,
    files: comparedFilePaths(c.files),
    mergeBaseSha,
    truncated: (c.files?.length ?? 0) >= COMPARE_FILE_CAP,
  };
}

/** Every path a compare touches: each file's name, and a rename's old name too
 *  (#1091 review round 2). The compare lists a rename by its new name only, so
 *  a file moved out of a gated path would otherwise look unchanged there. */
export function comparedFilePaths(
  files: { filename: string; previous_filename?: string }[] | undefined,
): string[] {
  return (files ?? []).flatMap((f) => (f.previous_filename === undefined
    ? [f.filename] : [f.filename, f.previous_filename]));
}

/** #1169: the compare fields the merge precheck scans — each file's patch
 *  (and a rename's old name), plus every commit's author/committer identity
 *  and message (#1176: a squash body builds from commit messages, so a closing
 *  keyword there closes issues at merge). */
export interface PrecheckFile {
  filename: string; previous_filename?: string; patch?: string; status?: string;
  /** #1191: changed-line count — a move-only rename/copy (0) has no diff to scan. */
  changes?: number;
}
export interface PrecheckCommitMeta { author: string; committer: string; message: string }

/** The raw compare fields precheckSummary maps from (#1169). */
export interface PrecheckCompareResponse {
  files?: { filename: string; previous_filename?: string; patch?: string; status?: string; changes?: number }[];
  commits?: {
    commit?: {
      author?: { name?: string; email?: string } | null;
      committer?: { name?: string; email?: string } | null;
      message?: string;
    };
  }[];
}

/** precheckSummary's mapping of one commit identity: name and email joined,
 *  or "" when GitHub omits it (a null author on some merge commits). */
function precheckIdentity(p: { name?: string; email?: string } | null | undefined): string {
  return [p?.name ?? "", p?.email ?? ""].filter((s) => s !== "").join(" ");
}

/** #1169: what the merge precheck takes from one compare response — patches
 *  and identities, not the path/merge-base view compareSummary maps. Pure, so
 *  bun test proves the mapping without the network. */
export function precheckSummary(c: PrecheckCompareResponse): {
  files: PrecheckFile[]; commits: PrecheckCommitMeta[]; truncated: boolean;
} {
  return {
    files: (c.files ?? []).map((f) => ({
      filename: f.filename,
      ...(f.previous_filename === undefined ? {} : { previous_filename: f.previous_filename }),
      ...(f.patch === undefined ? {} : { patch: f.patch }),
      ...(f.status === undefined ? {} : { status: f.status }),
      ...(f.changes === undefined ? {} : { changes: f.changes }),
    })),
    commits: (c.commits ?? []).map((m) => ({
      author: precheckIdentity(m.commit?.author),
      committer: precheckIdentity(m.commit?.committer),
      message: m.commit?.message ?? "",
    })),
    truncated: (c.files?.length ?? 0) >= COMPARE_FILE_CAP || (c.commits?.length ?? 0) >= COMPARE_COMMIT_CAP,
  };
}

/** #1169: the compare call behind the merge precheck — each file's patch (and
 *  a rename's old name), plus every commit's author/committer identity.
 *  Separate from compareFiles: the precheck reads text bodies, the gate's path
 *  rules read names only, and neither should pay for the other. */
export async function comparePrecheckData(
  token: string, repo: string, base: string, head: string,
): Promise<{ files: PrecheckFile[]; commits: PrecheckCommitMeta[]; truncated: boolean }> {
  const c = await ghJson<PrecheckCompareResponse>(
    token,
    `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    { method: "GET" },
    `read ${repo} precheck compare ${base}...${head}`,
  );
  return precheckSummary(c);
}

/**
 * Issue #249 (PR4b, #107's delivery): how far `head` is ahead of `base`, and
 * when its newest commit landed — the two facts a survival re-brief's task
 * line needs (`SurvivalTaskBranch.commitsAheadOfMain` /
 * `.lastCommitAt`, src/studio/survival-brief.ts), from ONE compare call.
 *
 * Separate from `compareFiles` above rather than a flag on it: that one also
 * maps the whole `files` array, which a re-brief never reads, and neither one
 * can give the other what it needs (`compareFiles` has no commit date;
 * `commitReachableFromBranch` returns a bare boolean). This reads `ahead_by`
 * and the LAST element of `commits` — GitHub returns that array oldest-first,
 * so the last entry is the head's own tip commit.
 *
 * `ahead_by: 0` is a genuinely CHECKED zero and is returned as `0`, never
 * softened to null: the composer renders it as "EMPTY, 0 commits ahead of
 * main, nothing survived", and dropping it is the exact silent-drop #107
 * exists to fix.
 *
 * A 404 returns `null` — "GitHub cannot resolve this ref", same convention
 * `commitReachableFromBranch` and `compareExists` above already use for a 404
 * on this endpoint. The caller reads that as "no branch on origin", which is
 * a different statement from "we could not check": every OTHER non-2xx
 * THROWS with GitHub's own words, and the caller turns that into `null`
 * commits-ahead ("commits ahead unknown"), never a fabricated 0.
 *
 * `commits` can be absent or empty on a compare with nothing to show, and a
 * page cut at GitHub's own 250-commit compare limit still carries the tip, so
 * a missing date reads `null` ("last unknown") rather than throwing.
 */
export async function compareAhead(
  token: string, repo: string, base: string, head: string,
): Promise<{ aheadBy: number; lastCommitAt: string | null } | null> {
  // A 404 is null ("GitHub cannot resolve this ref") — local to this fn,
  // passed through via okStatuses; everything else not-ok throws with
  // GitHub's own words.
  const { res, text } = await ghRequest(
    token,
    `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    { method: "GET" },
    `compare ${repo} ${base}...${head}`,
    [404],
  );
  if (res.status === 404) return null;
  const body = JSON.parse(text) as {
    ahead_by?: number;
    commits?: { commit?: { committer?: { date?: string } } }[];
  };
  if (typeof body.ahead_by !== "number" || !Number.isFinite(body.ahead_by)) {
    throw new Error(`compare ${repo} ${base}...${head} failed: GitHub named no ahead_by`);
  }
  const commits = body.commits ?? [];
  const tip = commits.length === 0 ? undefined : commits[commits.length - 1];
  const date = tip?.commit?.committer?.date;
  return { aheadBy: body.ahead_by, lastCommitAt: typeof date === "string" && date !== "" ? date : null };
}

/** Deletes `refs/heads/<branch>`. */
export async function deleteBranch(token: string, repo: string, branch: string): Promise<void> {
  // GitHub answers a successful DELETE-ref with 204 No Content (an empty
  // body) — ghRequest always reads the text, which is empty here, and this
  // fn wants nothing back.
  await ghRequest(
    token,
    `https://api.github.com/repos/${repo}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
    { method: "DELETE" },
    `delete ${repo} branch ${branch}`,
  );
}

/** One commit's batched answer: its PRs (first page) and how many exist. */
type BatchedCommitAnswer = {
  prsTotal: number;
  prs: { number: number; closingIssues: number[]; closingIssuesTotal?: number; commits?: string[]; commitsTotal?: number }[];
};

/** One PR's closing issues, this repo's only, and their total. Other repos'
 *  references on this page are not cut, only dropped. No totalCount (#265)
 *  reads as unknown, never NaN. */
function closingPage(
  conn: { totalCount?: number; nodes: ClosingIssueNode[] }, names: readonly string[],
): { closingIssues: number[]; closingIssuesTotal?: number } {
  const closingIssues = sameRepoIssues(conn.nodes, names);
  if (conn.totalCount === undefined) return { closingIssues };
  return { closingIssues, closingIssuesTotal: conn.totalCount - (conn.nodes.length - closingIssues.length) };
}

/**
 * Issue #208: Path 1's commit -> PR -> closing issues for many commits in ONE
 * GraphQL call — one aliased `object(oid:)` selection per commit, the same
 * batching src/board/api.ts's listIssueTexts established (#167/#179). The
 * caller (promote-close.ts) chunks to PATH1_BATCH_MAX. Every 40-hex sha is a
 * key of the answer (no PRs when GitHub knows none for it); a sha that is not 40
 * hex is LEFT OUT (shas are inlined into the query text, so nothing else may
 * reach it) and the caller walks it over REST as before. `first:30` matches
 * the REST `commits/{sha}/pulls` default page;
 * `first:20` matches closingIssuesForPull, `commits(first:100)` the one page
 * listPullCommits reads (both oldest first). Every connection carries its
 * totalCount, so the caller can say when a page cut it. Throws on any GraphQL
 * error, like every helper here.
 */
export async function pullsWithClosingIssuesForCommits(
  token: string, repo: string, shas: string[], opts: { commits: boolean } = { commits: true },
): Promise<Map<string, BatchedCommitAnswer>> {
  const out = new Map<string, BatchedCommitAnswer>();
  const valid = [...new Set(shas.filter((s) => /^[0-9a-f]{40}$/.test(s)))];
  if (valid.length === 0) return out;
  const [owner, name] = repo.split("/");
  const fields = valid
    .map((sha, i) =>
      `c${i}:object(oid:"${sha}"){...on Commit{associatedPullRequests(first:30){totalCount nodes{number ` +
      `closingIssuesReferences(first:20){totalCount nodes{number repository{nameWithOwner}}}` +
      `${opts.commits ? " commits(first:100){totalCount nodes{commit{oid}}}" : ""}}}}}`)
    .join(" ");
  const query = `query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){nameWithOwner ${fields}}}`;
  type Node = { associatedPullRequests?: { totalCount: number; nodes: {
    number: number;
    closingIssuesReferences: { totalCount?: number; nodes: ClosingIssueNode[] };
    commits?: { totalCount: number; nodes: { commit: { oid: string } }[] };
  }[] } } | null;
  const data = await ghGraphQL<{ repository: ({ nameWithOwner?: string } & Record<string, unknown>) | null }>(
    token, query, { owner, repo: name }, `batched closing issues for ${valid.length} commits in ${repo}`,
  );
  const names = [repo, data.repository?.nameWithOwner ?? repo];
  valid.forEach((sha, i) => {
    const conn = (data.repository?.[`c${i}`] as Node | undefined)?.associatedPullRequests;
    out.set(sha, {
      prsTotal: conn?.totalCount ?? 0,
      prs: (conn?.nodes ?? []).map((p) => ({
        number: p.number,
        ...closingPage(p.closingIssuesReferences, names),
        ...(opts.commits && p.commits
          ? { commits: p.commits.nodes.map((n) => n.commit.oid), commitsTotal: p.commits.totalCount }
          : {}),
      })),
    });
  });
  return out;
}

/** Posts one commit status (#715 gate/verdict). Needs the GitHub App's
 *  `Commit statuses: write` permission (operator precondition, Task 0b);
 *  without it GitHub answers 403 and ghRequest throws. The sole caller is
 *  GateWorkflow (src/gate/workflow.ts), which owns the retry-then-report
 *  behavior, not this function. */
export async function postCommitStatus(
  token: string, repo: string, sha: string,
  state: "pending" | "success" | "failure" | "error", context: string, description: string,
  targetUrl?: string,
): Promise<void> {
  await ghRequest(
    token, `https://api.github.com/repos/${repo}/statuses/${sha}`,
    { method: "POST", body: JSON.stringify({ state, context, description, ...(targetUrl === undefined ? {} : { target_url: targetUrl }) }) },
    `postCommitStatus ${context}=${state}`,
  );
}

/** Page cap for getCommitContextStatus (below) — the per-context statuses
 *  endpoint pages via the Link header; >1000 statuses on one sha truncates
 *  (read as "context absent"). Same posture as OPEN_PULLS_MAX_PAGES. */
export const COMMIT_STATUSES_MAX_PAGES = 10;

/** gate/verdict's (or any context's) current state for one commit, read right
 *  after a post to confirm it actually landed (#1226). Reads the per-context
 *  `statuses` endpoint (newest-first per context), not the combined-status
 *  endpoint which lists only the first 30 contexts and so hid gate/verdict on
 *  a busy head; paged via the Link header up to COMMIT_STATUSES_MAX_PAGES.
 *  Undefined when the context has no status yet for this sha. */
export async function getCommitContextStatus(
  token: string, repo: string, sha: string, context: string,
): Promise<{ state: string; description?: string } | undefined> {
  let url: string | null = `https://api.github.com/repos/${repo}/commits/${sha}/statuses?per_page=100`;
  for (let page = 1; page <= COMMIT_STATUSES_MAX_PAGES && url !== null; page++) {
    const { res, text } = await ghRequest(
      token, url, { method: "GET", headers: GH_HEADERS_GET(token) }, `read ${repo}@${sha} commit status`,
    );
    for (const s of JSON.parse(text) as { context?: string; state?: string; description?: string }[]) {
      if (s.context === context) {
        return s.state === undefined ? undefined : { state: s.state, description: s.description };
      }
    }
    url = nextPageLink(res.headers.get("link"));
  }
  return undefined;
}

/** Head commit sha of one PR, for callers that hold no PullRequestInfo. The gate
 *  run's resolve-pr step reads it off getPullRequest instead (#1276). */
export async function getPullRequestHeadSha(token: string, repo: string, number: number): Promise<string> {
  const raw = await ghJson<{ head?: { sha?: string } }>(
    token,
    `https://api.github.com/repos/${repo}/pulls/${number}`,
    { method: "GET" },
    `read pull ${repo}#${number} head`,
  );
  if (typeof raw.head?.sha !== "string") throw new Error(`read pull ${repo}#${number} head failed: no head sha`);
  return raw.head.sha;
}

/** Commit sha a branch points at. getDefaultBranch returns a name, not a sha. */
export async function getBranchSha(token: string, repo: string, branch: string): Promise<string> {
  const raw = await ghJson<{ sha?: string }>(
    token,
    `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`,
    { method: "GET" },
    `read ${repo} branch ${branch} sha`,
  );
  if (typeof raw.sha !== "string") throw new Error(`read ${repo} branch ${branch} sha failed: no sha`);
  return raw.sha;
}

/** The task numbers a PR body names with a LINE-ANCHORED `refs #N`
 *  (case-insensitive) — the completion link a board reconcile acts on, and
 *  stricter than the `\brefs #N\b` word-boundary read elsewhere
 *  (pr-awaiting-merge.ts). A passing mention ("see #N", "(#N)", "fixes #N")
 *  must never complete a task: only a ref standing at the start of its own
 *  line (after optional whitespace) counts. */
export function lineRefsInBody(body: string): number[] {
  const seen = new Set<number>();
  for (const m of body.matchAll(/^\s*refs #(\d+)\b/gim)) seen.add(Number(m[1]));
  return [...seen];
}

/** PR numbers referencing a task, newest first, via GitHub's issue search. A
 *  BARE number is a hazard: it matches ANY word that happens to equal N (e.g.
 *  task #258 completing on a PR whose body says "258 passed tests"), so the
 *  search is only a broad net here. Each hit is post-filtered to the ones whose
 *  BODY carries a line-anchored `Refs #N` for this task (see lineRefsInBody) —
 *  the search result ships title+body but not the head ref, so the body is the
 *  reference filter. A title mention or an inline `(#N)`/`see #N` is NOT a
 *  reference: it reads as a passing mention, and completing on it would let a
 *  follow-up or prior-round PR auto-close a task that never finished. */
export async function findPullRequestsReferencingTask(
  token: string, repo: string, taskNumber: number,
): Promise<number[]> {
  const q = `repo:${repo} is:pr ${taskNumber}`;
  const raw = await ghJson<{ items?: { number: number; pull_request?: unknown; title?: string | null; body?: string | null }[] }>(
    token,
    `https://api.github.com/search/issues?q=${encodeURIComponent(q)}&per_page=30&sort=created&order=desc`,
    { method: "GET", headers: GH_HEADERS_GET(token) },
    `search ${repo} PRs referencing task #${taskNumber}`,
  );
  return (raw.items ?? [])
    .filter((i) => i.pull_request != null && Number.isInteger(i.number) && lineRefsInBody(i.body ?? "").includes(taskNumber))
    .map((i) => i.number);
}
