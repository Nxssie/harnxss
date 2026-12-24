// Bitbucket Cloud pull requests, read through the `atlassian-prs` server plugin, which uses the
// Atlassian MCP server signed in on OpenCode. Read-only. `read(operation, inputs)` resolves with the
// answer or throws.

const { clean } = require("./pr");

const LIST_FIELDS = ["values.id", "values.title", "values.state", "values.draft", "values.source.branch.name", "values.destination.branch.name", "next"];
const PR_FIELDS = [
    "id", "title", "state", "draft", "summary.raw", "author.display_name", "source.branch.name", "destination.branch.name",
    "source.commit.hash", "destination.commit.hash", "created_on", "updated_on",
    "participants.user.display_name", "participants.role", "participants.approved", "participants.state",
];
const COMMENT_FIELDS = [
    "values.id", "values.content.raw", "values.user.display_name", "values.inline.path", "values.inline.to", "values.inline.from",
    "values.parent.id", "values.deleted", "values.resolution.type", "next",
];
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

async function pages(read, operation, inputs) {
    const out = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
        const answer = await read(operation, Object.assign({ pagelen: PAGE, page }, inputs));
        if (!answer || !Array.isArray(answer.values)) {
            // An empty first page can come without `values`; anything else isn't what we know.
            if (answer && typeof answer === "object" && Object.keys(answer).length === 0) return { values: out, more: false };
            throw new Error("The Atlassian MCP server answered in a format this plugin doesn't know");
        }
        out.push(...answer.values);
        if (!answer.next || answer.values.length === 0) return { values: out, more: false };
    }
    return { values: out, more: true };
}

// The open pull requests, as git.js describes GitHub's.
async function list(read, repo) {
    const { values } = await pages(read, "listBitbucketRepoPullRequests", Object.assign({ state: "OPEN", responseFields: LIST_FIELDS }, target(repo)));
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
            out.push(Object.assign({ kind: "comment" }, list[0]));
            continue;
        }
        out.push({
            kind: "thread", id: String(root.id), at: list[0].at, path: inline ? inline.path : null, line: inline ? inline.to || inline.from || null : null,
            // The MCP server empties `resolution`: that it is there says it was resolved.
            resolved: root.resolution != null, outdated: false, comments: list, more: 0, hunk: "", canReply: false, canToggle: false,
        });
    }
    return out;
}

async function load(read, repo, number) {
    const [p, comments] = await Promise.all([
        read("getBitbucketRepoPullRequest", Object.assign({ responseFields: PR_FIELDS }, target(repo, number))),
        pages(read, "listBitbucketRepoPullRequestComments", Object.assign({ responseFields: COMMENT_FIELDS }, target(repo, number))),
    ]);
    if (!p || typeof p !== "object" || !p.title) throw new Error("The Atlassian MCP server answered in a format this plugin doesn't know");
    const items = itemsOf(comments.values);
    const reviewers = (p.participants || []).filter((x) => x.role === "REVIEWER" || x.approved).map((x) => ({ name: name(x.user), state: reviewState(x) }));
    return {
        host: "Bitbucket", readOnly: true,
        id: String(number), number, title: p.title, url: urlOf(repo, number), body: clean(p.summary && p.summary.raw),
        // Without the commit, its last update still tells when to read the changes again.
        oid: hash(p.source) || p.updated_on || "", state: stateOf(p.state), draft: Boolean(p.draft), author: name(p.author), mine: false,
        createdAt: p.created_on || null, head: branch(p.source), base: branch(p.destination),
        mergeable: "UNKNOWN", mergeState: "", review: reviewers.some((r) => r.state === "CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : "",
        add: null, del: null, files: null, labels: [], reviewers, checks: "none", checkList: null, commits: null,
        items, unresolved: items.filter((i) => i.kind === "thread" && i.path && !i.resolved).length,
        hidden: { items: 0, newer: comments.more, commits: 0, checks: 0 },
    };
}

async function patch(read, repo, number) {
    const answer = await read("getBitbucketRepoPullRequestDiff", target(repo, number));
    const text = typeof answer === "string" ? answer : answer && typeof answer.diff === "string" ? answer.diff : null;
    if (text == null) throw new Error("The Atlassian MCP server answered in a format this plugin doesn't know");
    return text;
}

module.exports = { repoOf, target, list, load, patch, itemsOf };
