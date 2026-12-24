// Bitbucket Cloud pull requests, through the `git-pr-server` plugin, which uses the Atlassian MCP
// server signed in on OpenCode. `call(operation, inputs, { fields, confirm })` resolves with the
// answer or throws.

const { clean } = require("./pr");

const LIST_FIELDS = ["values.id", "values.title", "values.state", "values.draft", "values.source.branch.name", "values.destination.branch.name", "next", "size"];
const PR_FIELDS = [
    "id", "title", "state", "draft", "summary.raw", "author.display_name", "source.branch.name", "destination.branch.name",
    "source.commit.hash", "destination.commit.hash", "created_on", "updated_on", "close_source_branch",
    "destination.branch.merge_strategies", "destination.branch.default_merge_strategy",
    "participants.user.display_name", "participants.role", "participants.approved", "participants.state",
];
const COMMENT_FIELDS = [
    "values.id", "values.content.raw", "values.user.display_name", "values.created_on", "values.inline.path", "values.inline.to", "values.inline.from",
    "values.parent.id", "values.deleted", "values.resolution", "next", "size",
];
const PIPELINE_FIELDS = ["values.uuid", "values.build_number", "values.state.name", "values.state.result.name", "values.created_on"];
const STEP_FIELDS = ["values.uuid", "values.name", "values.state.name", "values.state.result.name", "values.duration_in_seconds"];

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

// Comments as conversations: replies join the comment that started them.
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
        if (!inline && list.length === 1) {
            out.push(Object.assign({ kind: "comment", canReply: true }, list[0]));
            continue;
        }
        out.push({
            kind: "thread", id: String(root.id), at: list[0].at, path: inline ? inline.path : null, line: inline ? inline.to || inline.from || null : null,
            // The MCP server empties `resolution`: that it is there says it was resolved.
            resolved: root.resolution != null, outdated: false, comments: list, more: 0, hunk: "", canReply: true, canToggle: true,
        });
    }
    return out;
}

// What blocks merging now, in words; null when it can't be told.
async function blockersOf(call, repo, number) {
    let answer;
    try {
        answer = await call("getBitbucketRepoPullRequestMergeability", target(repo, number), {});
    } catch (_) {
        return null;
    }
    const out = [];
    const visit = (value, key) => {
        if (!value || typeof value !== "object") return;
        if (value.blocking === true) {
            const label = [value.message, value.description, value.title, value.name, value.type, value.key, key].find((x) => typeof x === "string" && x);
            out.push((label || "a merge check").replace(/_/g, " "));
            return;
        }
        for (const [k, v] of Object.entries(value)) visit(v, Array.isArray(value) ? key : k);
    };
    visit(answer, "");
    return out;
}

function stepState(state) {
    const s = state || {};
    const result = ((s.result && s.result.name) || "").toUpperCase();
    if (["FAILED", "ERROR", "STOPPED", "EXPIRED"].includes(result)) return "failing";
    if (result === "SUCCESSFUL") return "passing";
    return result === "NOT_RUN" || result === "SKIPPED" ? "skipped" : "pending";
}

const ORDER = ["failing", "pending", "passing", "skipped"];

// The steps of the last pipelines of a commit; null when they can't be read (Pipelines is off, or
// another CI is used).
async function checksOf(call, repo, commit) {
    if (!commit) return null;
    try {
        const found = await read(call, "listBitbucketRepoPipelines", Object.assign({ targetCommitHash: commit, sort: "-created_on", pagelen: 3 }, target(repo)), PIPELINE_FIELDS, listOf("uuid"));
        const pipelines = found.values;
        const steps = await Promise.all(pipelines.map((p) =>
            read(call, "listBitbucketRepoPipelineSteps", Object.assign({ pipelineId: p.uuid, pagelen: 100 }, target(repo)), STEP_FIELDS, listOf("uuid"))));
        const out = pipelines.flatMap((p, i) => steps[i].values.map((x) => ({
            name: x.name || "Step", detail: `Pipeline #${p.build_number}`, state: stepState(x.state),
            url: `https://bitbucket.org/${repo}/pipelines/results/${p.build_number}`,
            job: `${p.uuid}|${x.uuid}`, seconds: x.duration_in_seconds == null ? null : x.duration_in_seconds,
        })));
        return out.length > 0 ? out.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state)) : null;
    } catch (_) {
        return null;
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
    const [p, comments, blockers] = await Promise.all([
        readPr(call, repo, number),
        pages(call, "listBitbucketRepoPullRequestComments", target(repo, number), COMMENT_FIELDS),
        blockersOf(call, repo, number),
    ]);
    const checkList = await checksOf(call, repo, hash(p.source));
    const states = (checkList || []).map((c) => c.state);
    const items = itemsOf(comments.values);
    const reviewers = (p.participants || []).filter((x) => x.role === "REVIEWER" || x.approved).map((x) => ({ name: name(x.user), state: reviewState(x) }));
    const allowed = ((p.destination && p.destination.branch && p.destination.branch.merge_strategies) || []).filter((m) => STRATEGIES[m]);
    return {
        host: "Bitbucket",
        id: String(number), number, title: p.title, url: urlOf(repo, number), body: clean(p.summary && p.summary.raw),
        oid: versionOf(p), state: stateOf(p.state), draft: Boolean(p.draft), author: name(p.author), mine: false,
        createdAt: p.created_on || null, head: branch(p.source), base: branch(p.destination),
        mergeable: "UNKNOWN", mergeState: "", blockers, strategies: allowed.length > 0 ? allowed : COMMON, closesBranch: p.close_source_branch === true,
        review: reviewers.some((r) => r.state === "CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : "",
        add: null, del: null, files: null, labels: [], reviewers, commits: null, checkList,
        checks: states.includes("failing") ? "failing" : states.includes("pending") ? "pending" : states.length > 0 ? "passing" : "none",
        items, unresolved: items.filter((i) => i.kind === "thread" && i.path && !i.resolved).length,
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

// The shape of each answer the panel reads.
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
    await record("getBitbucketRepoPullRequest", {}, { fields: PR_FIELDS });
    await record("listBitbucketRepoPullRequestComments", { pagelen: PAGE, page: 1 }, { fields: COMMENT_FIELDS });
    await record("getBitbucketRepoPullRequestMergeability", {});
    const inRepo = (operation, inputs) => record(operation, inputs, {}, target(repo));
    const pipelines = await inRepo("listBitbucketRepoPipelines", { sort: "-created_on", pagelen: 3 });
    const pipeline = pipelines && pipelines.values && pipelines.values[0];
    if (pipeline && pipeline.uuid) {
        const steps = await inRepo("listBitbucketRepoPipelineSteps", { pipelineId: pipeline.uuid });
        const step = steps && steps.values && steps.values[0];
        if (step && step.uuid) await inRepo("getBitbucketRepoPipelineStepLog", { pipelineId: pipeline.uuid, stepUuid: step.uuid });
    }
    return out;
}

module.exports = { STRATEGIES, repoOf, target, list, load, patch, failedLog, comment, review, setResolved, merge, decline, describe, itemsOf };
