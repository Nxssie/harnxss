// Bitbucket Cloud pull requests, through the `git-pr-server` plugin, which uses the Atlassian MCP
// server signed in on OpenCode. `call(operation, inputs, { fields, confirm })` resolves with the
// answer or throws.

const { clean } = require("./pr");

const LIST_FIELDS = ["values.id", "values.title", "values.state", "values.draft", "values.source.branch.name", "values.destination.branch.name", "next", "size"];
const PR_FIELDS = [
    "id", "title", "state", "draft", "summary.raw", "author.display_name", "source.branch.name", "destination.branch.name",
    "source.commit.hash", "destination.commit.hash", "merge_commit.hash", "created_on", "updated_on", "close_source_branch",
    "destination.branch.merge_strategies", "destination.branch.default_merge_strategy",
    "participants.user.display_name", "participants.role", "participants.approved", "participants.state",
];
const COMMENT_FIELDS = [
    "values.id", "values.content.raw", "values.user.display_name", "values.created_on", "values.inline.path", "values.inline.to", "values.inline.from",
    "values.parent.id", "values.deleted", "values.resolution", "next", "size",
];
const PIPELINE_FIELDS = ["values.uuid", "values.build_number", "values.state.name", "values.state.result.name", "values.state.stage.name", "values.created_on", "values.target.ref_type", "values.target.ref_name", "values.target.commit.hash"];
const STEP_FIELDS = ["values.uuid", "values.name", "values.state.name", "values.state.result.name", "values.state.stage.name", "values.started_on", "values.completed_on"];

// The ways to merge, as Bitbucket names them. A repository may allow only some.
const STRATEGIES = {
    merge_commit: { title: "Merge commit", how: "with a merge commit" },
    squash: { title: "Squash", how: "squashed into one commit" },
    fast_forward: { title: "Fast forward", how: "fast-forwarded, without a merge commit" },
    squash_fast_forward: { title: "Squash, fast forward", how: "squashed and fast-forwarded" },
    rebase_fast_forward: { title: "Rebase, fast forward", how: "rebased and fast-forwarded" },
    rebase_merge: { title: "Rebase, merge", how: "rebased, with a merge commit" },
};
// Offered when Bitbucket doesn't say which it allows.
const COMMON = ["merge_commit", "squash", "fast_forward"];

const PAGE = 50;
const MAX_PAGES = 6;

// `owner/name` from a bitbucket.org remote URL (ssh or https), or null.
function repoOf(url) {
    const m = /bitbucket\.org[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url || "");
    return m ? `${m[1]}/${m[2]}` : null;
}

function target(repo, number) {
    const [workspaceId, repoId] = repo.split("/");
    return number == null ? { workspaceId, repoId } : { workspaceId, repoId, prId: number };
}

const name = (user) => (user && user.display_name) || "unknown";
const urlOf = (repo, number) => `https://bitbucket.org/${repo}/pull-requests/${number}`;
const branch = (end) => (end && end.branch && end.branch.name) || "";
const hash = (end) => (end && end.commit && end.commit.hash) || "";
const stateOf = (state) => state === "OPEN" || state === "MERGED" ? state : "CLOSED"; // DECLINED, SUPERSEDED

// Reads with only `fields`, or whole when that answer isn't `usable`: servers may filter differently.
async function read(call, operation, inputs, fields, usable) {
    try {
        const answer = await call(operation, inputs, { fields });
        if (usable(answer)) return answer;
    } catch (_) {
        // The whole answer is read below, and its error is the one to tell.
    }
    const whole = await call(operation, inputs, {});
    if (!usable(whole)) throw new Error("The Atlassian MCP server answered in a format this plugin doesn't know");
    return whole;
}

const listOf = (key) => (answer) => Boolean(answer) && Array.isArray(answer.values) && answer.values.every((v) => v && v[key] != null);

async function pages(call, operation, inputs, fields) {
    const out = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
        const answer = await read(call, operation, Object.assign({ pagelen: PAGE, page }, inputs), fields, listOf("id"));
        out.push(...answer.values);
        // Not every answer says `next`; `size` is the total.
        if (answer.values.length === 0 || !(answer.next || answer.size > out.length)) return { values: out, more: false };
    }
    return { values: out, more: true };
}

// The open pull requests, as git.js describes GitHub's.
async function list(call, repo) {
    const { values } = await pages(call, "listBitbucketRepoPullRequests", Object.assign({ state: "OPEN" }, target(repo)), LIST_FIELDS);
    return values.map((p) => ({
        number: p.id, title: p.title || "", url: urlOf(repo, p.id), state: stateOf(p.state), draft: Boolean(p.draft),
        head: branch(p.source), base: branch(p.destination), mergeable: "UNKNOWN", mergeState: "", review: "", checks: "none",
    }));
}

function reviewState(p) {
    if (p.state === "changes_requested") return "CHANGES_REQUESTED";
    return p.approved || p.state === "approved" ? "APPROVED" : "NOT_APPROVED";
}

// Comments as conversations: replies join the comment that started them, and any can be resolved.
function itemsOf(comments) {
    const byId = new Map(comments.map((c) => [c.id, c]));
    const rootOf = (c) => {
        const seen = new Set();
        while (c.parent && byId.has(c.parent.id) && !seen.has(c.id)) {
            seen.add(c.id);
            c = byId.get(c.parent.id);
        }
        return c;
    };
    const threads = new Map();
    for (const c of [...comments].sort((a, b) => a.id - b.id)) {
        const root = rootOf(c);
        if (!threads.has(root.id)) threads.set(root.id, { root, comments: [] });
        if (!c.deleted) threads.get(root.id).comments.push({ id: String(c.id), author: name(c.user), at: c.created_on || null, body: clean(c.content && c.content.raw) });
    }
    const out = [];
    for (const { root, comments: list } of threads.values()) {
        if (list.length === 0) continue;
        const inline = root.inline && root.inline.path ? root.inline : null;
        out.push({
            kind: "thread", id: String(root.id), at: list[0].at, path: inline ? inline.path : null, line: inline ? inline.to || inline.from || null : null,
            // The MCP server empties `resolution`: that it is there says it was resolved.
            resolved: root.resolution != null, outdated: false, comments: list, more: 0, hunk: "", canReply: true, canToggle: true,
        });
    }
    return out;
}

// A code, such as MINIMUM_APPROVALS, as words; a sentence as it is.
const words = (text) => /^\w+$/.test(text) ? text.replace(/_/g, " ").toLowerCase() : text;

// What it means that each check isn't met. Others show their code as words.
const UNMET = {
    minimum_successful_builds: "Not enough successful builds",
    in_progress_builds: "Builds still running",
    failed_builds: "Some builds failed",
    no_changes_requested: "Changes were requested",
    resolved_tasks: "Unresolved tasks",
    minimum_approvals: "Not enough approvals",
    maximum_commits_behind: "Too far behind the base branch",
    git_mergeability_check: "Conflicts with the base branch",
    current_user_permission_check: "You can't merge into this branch",
    pullrequest_state_check: "The pull request isn't open",
};

// Bitbucket's own checks before merging: { name, reason, state, blocking }; null when they can't be read.
async function mergeChecksOf(call, repo, number) {
    let answer;
    try {
        answer = await call("getBitbucketRepoPullRequestMergeability", target(repo, number), {});
    } catch (_) {
        return null;
    }
    if (!answer || !Array.isArray(answer.values)) return null;
    return answer.values.filter(Boolean).map((v) => {
        // `standard_merge_check` says which one in `check`; the others, in their type.
        const code = (v.check && v.check.kind) || v.type || "merge_check";
        const status = String(v.status || "").toUpperCase();
        const state = /^PASS/.test(status) ? "passing" : code === "in_progress_builds" && status === "FAILED" ? "pending"
            : status === "FAILED" ? "failing" : status === "PENDING" ? "pending" : "skipped";
        const unmet = status === "FAILED" && Object.hasOwn(UNMET, code) ? UNMET[code] : null;
        const reason = v.reason ? words(v.reason) : status === "UNKNOWN" ? "could not be checked" : "";
        return { name: unmet || words(code), reason, blocking: v.blocking === true, state };
    });
}

function stepState(state) {
    const s = state || {};
    const result = ((s.result && s.result.name) || "").toUpperCase();
    if (["FAILED", "ERROR", "STOPPED", "EXPIRED"].includes(result)) return "failing";
    if (result === "SUCCESSFUL") return "passing";
    return result === "NOT_RUN" || result === "SKIPPED" ? "skipped" : "pending";
}

// Whether it waits for someone to run a manual step, or to resume it.
const paused = (state) => ["PAUSED", "HALTED"].includes(String((state && state.stage && state.stage.name) || "").toUpperCase());

// The first of these that any step is in is the pipeline's.
const ORDER = ["failing", "pending", "paused", "passing", "skipped"];

// The commit's last pipelines, at most `max`. A pull request names its commit by a short hash, which the filter by
// commit may not match, so without any by it they are looked for among the branch's and the latest.
async function pipelinesOf(call, repo, commit, head, max = 3) {
    const find = async (filter, pagelen) =>
        (await read(call, "listBitbucketRepoPipelines", Object.assign({ sort: "-created_on", pagelen }, filter, target(repo)), PIPELINE_FIELDS, listOf("uuid"))).values;
    const direct = commit ? await find({ targetCommitHash: commit }, max).catch(() => []) : [];
    if (direct.length > 0) return { pipelines: direct, exact: true };
    const [ofBranch, latest] = await Promise.all([find({ targetBranch: head }, 10).catch(() => []), find({}, 50)]);
    const all = [...new Map([...ofBranch, ...latest].map((p) => [p.uuid, p])).values()];
    const hashOf = (p) => (p.target && p.target.commit && p.target.commit.hash) || "";
    const same = commit ? all.filter((p) => hashOf(p) && (hashOf(p).startsWith(commit) || commit.startsWith(hashOf(p)))) : [];
    if (same.length > 0) return { pipelines: same.slice(0, max), exact: true };
    // Those that don't tell their commit may be of an earlier one.
    const untold = all.filter((p) => !hashOf(p) && (ofBranch.includes(p) || (p.target && p.target.ref_name === head)));
    return { pipelines: untold.slice(0, 1), exact: false };
}

const isTag = (p) => String((p.target && p.target.ref_type) || "").toLowerCase() === "tag";

// The pipelines a merge set off: those of its commit and, when none is of a tag, the first of a tag
// since then, as a release may tag a commit of its own. That one is `later`.
async function mergePipelinesOf(call, repo, commit, base) {
    const found = await pipelinesOf(call, repo, commit, base, 10);
    const times = found.pipelines.map((p) => Date.parse(p.created_on)).filter(Number.isFinite);
    if (!found.exact || times.length === 0 || found.pipelines.some(isTag)) return found;
    const since = Math.min(...times);
    const latest = await read(call, "listBitbucketRepoPipelines", Object.assign({ sort: "-created_on", pagelen: PAGE }, target(repo)), PIPELINE_FIELDS, listOf("uuid"))
        .then((a) => a.values, () => []);
    // Only when the list reaches back to the merge is its first tag the first one.
    if (!latest.some((p) => Date.parse(p.created_on) <= since)) return found;
    const tags = latest.filter((p) => isTag(p) && Date.parse(p.created_on) > since).sort((a, b) => Date.parse(a.created_on) - Date.parse(b.created_on));
    return tags.length > 0 ? { pipelines: [tags[0], ...found.pipelines], exact: true, later: tags[0] } : found;
}

function refOf(p) {
    const ref = p.target && p.target.ref_name;
    return !ref ? "" : isTag(p) ? `tag ${ref}` : ref;
}

// The steps of the pipelines that `finding` resolves with, in order and each with its pipeline as
// `group`, or `error` when they can't be read.
async function checksOf(call, repo, finding) {
    try {
        const { pipelines, exact, later } = await finding;
        const steps = await Promise.all(pipelines.map((p) =>
            read(call, "listBitbucketRepoPipelineSteps", Object.assign({ pipelineId: p.uuid, pagelen: 100 }, target(repo)), STEP_FIELDS, listOf("uuid"))));
        const list = pipelines.flatMap((p, i) => {
            // While it is paused no step runs: those left wait too.
            const stateIn = (state) => stepState(state) === "pending" && (paused(state) || paused(p.state)) ? "paused" : stepState(state);
            const states = [stateIn(p.state), ...steps[i].values.map((x) => stateIn(x.state))];
            const note = [refOf(p), p === later ? "first tag after the merge" : exact ? "" : "latest of the branch"].filter(Boolean).join(", ");
            const common = {
                detail: "", url: `https://bitbucket.org/${repo}/pipelines/results/${p.build_number}`,
                group: { id: p.uuid, title: `Pipeline #${p.build_number}`, note, state: ORDER.find((o) => states.includes(o)) },
            };
            // One that has just started may have no steps yet.
            if (steps[i].values.length === 0) return [Object.assign({ name: "Pipeline", state: stateIn(p.state), job: null, seconds: null }, common)];
            return steps[i].values.map((x) => Object.assign({
                name: x.name || "Step", state: stateIn(x.state), job: `${p.uuid}|${x.uuid}`,
                seconds: x.started_on && x.completed_on ? (Date.parse(x.completed_on) - Date.parse(x.started_on)) / 1000 : null,
            }, common));
        });
        return { list, error: null };
    } catch (e) {
        return { list: [], error: String((e && e.message) || e) };
    }
}

const LOG_LINES = 120;

async function failedLog(call, repo, job) {
    const [pipelineId, stepUuid] = job.split("|");
    const answer = await call("getBitbucketRepoPipelineStepLog", Object.assign({ pipelineId, stepUuid }, target(repo)), {});
    const text = typeof answer === "string" ? answer : answer && Object.values(answer).find((v) => typeof v === "string");
    if (text == null) throw new Error("The Atlassian MCP server answered in a format this plugin doesn't know");
    return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trimEnd().split("\n").slice(-LOG_LINES).join("\n").trim();
}

function readPr(call, repo, number) {
    return read(call, "getBitbucketRepoPullRequest", target(repo, number), PR_FIELDS, (p) => Boolean(p && p.title));
}

// Changes with each push. Without the commit, its last update has to do, which other changes move too.
const versionOf = (p) => hash(p && p.source) || (p && p.updated_on) || "";

async function load(call, repo, number) {
    const [p, comments, mergeChecks] = await Promise.all([
        readPr(call, repo, number),
        pages(call, "listBitbucketRepoPullRequestComments", target(repo, number), COMMENT_FIELDS),
        mergeChecksOf(call, repo, number),
    ]);
    // Once merged, what matters is what the merge set off.
    const { list: checkList, error: checksError } = await checksOf(call, repo, stateOf(p.state) === "MERGED"
        ? mergePipelinesOf(call, repo, (p.merge_commit && p.merge_commit.hash) || "", branch(p.destination))
        : pipelinesOf(call, repo, hash(p.source), branch(p.source)));
    const states = checkList.map((c) => c.state);
    const items = itemsOf(comments.values);
    const reviewers = (p.participants || []).filter((x) => x.role === "REVIEWER" || x.approved).map((x) => ({ name: name(x.user), state: reviewState(x) }));
    const allowed = ((p.destination && p.destination.branch && p.destination.branch.merge_strategies) || []).filter((m) => STRATEGIES[m]);
    return {
        host: "Bitbucket",
        id: String(number), number, title: p.title, url: urlOf(repo, number), body: clean(p.summary && p.summary.raw),
        oid: versionOf(p), state: stateOf(p.state), draft: Boolean(p.draft), author: name(p.author), mine: false,
        createdAt: p.created_on || null, updatedAt: p.updated_on || null, head: branch(p.source), base: branch(p.destination),
        mergeable: "UNKNOWN", mergeState: "", mergeChecks, blockers: mergeChecks && mergeChecks.filter((c) => c.blocking).map((c) => c.name), strategies: allowed.length > 0 ? allowed : COMMON, closesBranch: p.close_source_branch === true,
        review: reviewers.some((r) => r.state === "CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : "",
        add: null, del: null, files: null, labels: [], reviewers, commits: null, checkList, checksError,
        checks: states.includes("failing") ? "failing" : states.includes("pending") ? "pending" : states.includes("paused") ? "paused" : states.length > 0 ? "passing" : "none",
        items, unresolved: items.filter((i) => !i.resolved).length,
        hidden: { items: 0, newer: comments.more, commits: 0, checks: 0 },
    };
}

async function patch(call, repo, number) {
    const answer = await call("getBitbucketRepoPullRequestDiff", target(repo, number), {});
    const text = typeof answer === "string" ? answer : answer && typeof answer.diff === "string" ? answer.diff : null;
    if (text == null) throw new Error("The Atlassian MCP server answered in a format this plugin doesn't know");
    return text;
}

// ── Actions: each resolves with { ok, stdout, stderr }, as git.js's do ──────────────────────────

async function attempt(fn) {
    try {
        await fn();
        return { ok: true, stdout: "", stderr: "" };
    } catch (e) {
        return { ok: false, stdout: "", stderr: String((e && e.message) || e) };
    }
}

// Bitbucket's approvals and merges don't name a commit, so this checks that nothing was pushed since
// `oid` was on screen.
async function unchanged(call, repo, number, oid) {
    const now = versionOf(await readPr(call, repo, number));
    if (!now || now !== oid) throw new Error("The pull request changed since you opened it. Look at it again and retry");
}

function comment(call, repo, number, body, parent) {
    const inputs = Object.assign({ content: body }, target(repo, number));
    if (parent) inputs.parentCommentId = Number(parent);
    return attempt(() => call("addBitbucketRepoPullRequestComment", inputs, {}));
}

// `event`: "APPROVE" or "REQUEST_CHANGES". Its text goes first, as a comment: `sent` says that it was
// posted though the review failed.
async function review(call, repo, number, oid, event, body) {
    const checked = await attempt(() => unchanged(call, repo, number, oid));
    if (!checked.ok) return checked;
    if (body) {
        const posted = await comment(call, repo, number, body);
        if (!posted.ok) return posted;
    }
    const out = await attempt(() => call(event === "APPROVE" ? "approveBitbucketRepoPullRequest" : "requestChangesOnBitbucketRepoPullRequest", target(repo, number), {}));
    return out.ok || !body ? out : { ok: false, stdout: "", stderr: `Your comment was posted, but the review wasn't: ${out.stderr}`, sent: true };
}

function setResolved(call, repo, number, thread, resolved) {
    return attempt(() => call(resolved ? "resolveBitbucketRepoPullRequestComment" : "reopenBitbucketRepoPullRequestComment",
        Object.assign({ commentId: Number(thread) }, target(repo, number)), {}));
}

// `confirm` is the number the user typed.
function merge(call, repo, number, oid, strategy, closeSourceBranch, confirm) {
    return attempt(async () => {
        await unchanged(call, repo, number, oid);
        await call("mergeBitbucketRepoPullRequest", Object.assign({ mergeStrategy: strategy, closeSourceBranch }, target(repo, number)), { confirm });
    });
}

function decline(call, repo, number, confirm) {
    return attempt(() => call("declineBitbucketRepoPullRequest", target(repo, number), { confirm }));
}

// ── Diagnostics ─────────────────────────────────────────────────────────────────────────────────

// Names and types without any value. A list shows what any of its items has.
function shape(value) {
    if (Array.isArray(value)) {
        const items = value.map(shape);
        const objects = items.filter((x) => x && typeof x === "object" && !Array.isArray(x));
        return objects.length > 0 ? [objects.reduce(merged, {})] : items.slice(0, 1);
    }
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]));
    return value === null ? "null" : typeof value;
}

function merged(a, b) {
    const out = Object.assign({}, a);
    for (const [k, v] of Object.entries(b)) {
        const both = out[k] && v && typeof out[k] === "object" && typeof v === "object" && !Array.isArray(out[k]) && !Array.isArray(v);
        out[k] = both ? merged(out[k], v) : out[k] === undefined ? v : out[k];
    }
    return out;
}

// The shape of each answer the panel reads, how many comments there are, and Bitbucket's codes for
// the merge checks and pipeline states.
async function describe(call, repo, number) {
    const out = {};
    const record = async (operation, inputs, options, where) => {
        try {
            const answer = await call(operation, Object.assign({}, inputs, where || target(repo, number)), options || {});
            out[operation] = shape(answer);
            return answer;
        } catch (_) {
            out[operation] = "failed";
            return null;
        }
    };
    const pr = await record("getBitbucketRepoPullRequest", {}, { fields: PR_FIELDS });
    // Whether the pull request's own pipelines are found.
    out.pipelinesOfCommit = await pipelinesOf(call, repo, hash(pr && pr.source), branch(pr && pr.source))
        .then(({ pipelines, exact }) => ({ found: pipelines.length, exact }), () => "failed");
    if (pr && pr.state === "MERGED") {
        out.pipelinesOfMerge = await mergePipelinesOf(call, repo, (pr.merge_commit && pr.merge_commit.hash) || "", branch(pr.destination))
            .then(({ pipelines, exact, later }) => ({ found: pipelines.length, exact, tags: pipelines.filter(isTag).length, later: Boolean(later) }), () => "failed");
    }
    const comments = await record("listBitbucketRepoPullRequestComments", { pagelen: PAGE, page: 1 }, { fields: COMMENT_FIELDS });
    out.comments = comments && { size: Number(comments.size), received: (comments.values || []).length };
    const code = (v) => typeof v === "boolean" || (typeof v === "string" && /^\w+$/.test(v)) ? v : undefined;
    const checks = await record("getBitbucketRepoPullRequestMergeability", {});
    out.mergeChecks = ((checks && checks.values) || []).map((v) => ({
        type: code(v.type), kind: code(v.check && v.check.kind), status: code(v.status), state: code(v.state), blocking: code(v.blocking),
    }));
    const inRepo = (operation, inputs) => record(operation, inputs, {}, target(repo));
    const pipelines = await inRepo("listBitbucketRepoPipelines", { sort: "-created_on", pagelen: 3 });
    const pipeline = pipelines && pipelines.values && pipelines.values[0];
    out.pipelineStates = ((pipelines && pipelines.values) || []).map((p) => [code(p.state && p.state.name), code(p.state && p.state.result && p.state.result.name), code(p.state && p.state.stage && p.state.stage.name)]);
    if (pipeline && pipeline.uuid) {
        const steps = await inRepo("listBitbucketRepoPipelineSteps", { pipelineId: pipeline.uuid });
        const step = steps && steps.values && steps.values[0];
        if (step && step.uuid) await inRepo("getBitbucketRepoPipelineStepLog", { pipelineId: pipeline.uuid, stepUuid: step.uuid });
    }
    return out;
}

module.exports = { STRATEGIES, repoOf, target, list, load, patch, failedLog, comment, review, setResolved, merge, decline, describe, itemsOf };
