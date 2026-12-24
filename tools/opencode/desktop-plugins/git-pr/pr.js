// One pull request in full, read from GitHub through `gh`, and what can be done on it.
// Like git.js, every function takes `run`, the Process service's RunAsync.

const TIMEOUT = 60;

// Each list has a limit; `hidden` in the details counts what was left out.
const QUERY = `
query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
id headRefOid number title body url state isDraft createdAt author{login} viewerDidAuthor headRefName baseRefName mergeable mergeStateStatus reviewDecision additions deletions changedFiles
labels(first:20){nodes{name}}
reviewRequests(first:20){nodes{requestedReviewer{__typename ... on User{login} ... on Bot{login} ... on Team{name}}}}
latestReviews(first:20){nodes{author{login} state}}
comments(last:100){totalCount nodes{id author{login} body createdAt}}
reviews(last:100){totalCount nodes{id author{login} body state createdAt}}
reviewThreads(last:100){totalCount nodes{id isResolved isOutdated path line originalLine viewerCanResolve viewerCanUnresolve viewerCanReply comments(first:50){totalCount nodes{id author{login} body createdAt diffHunk}}}}
commits(last:100){totalCount nodes{commit{oid abbreviatedOid messageHeadline committedDate author{name user{login}}}}}
head:commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){totalCount nodes{__typename ... on CheckRun{databaseId name status conclusion detailsUrl startedAt completedAt checkSuite{app{slug} workflowRun{workflow{name}}}} ... on StatusContext{context state targetUrl description}}}}}}}
}}}
`;

async function gh(run, dir, args, timeout) {
    const out = await run({ program: "gh", args, cwd: dir, timeout: timeout || TIMEOUT });
    return {
        ok: out.ok && (out.code == null || out.code === 0),
        stdout: out.stdout || "",
        stderr: (out.stderr || out.error || (out.timedOut ? "Timed out" : "")).trim(),
    };
}

// Strings go with `-f`: `-F` would read a value that starts with `@` as a file.
async function graphql(run, dir, query, strings, numbers) {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [k, v] of Object.entries(strings)) args.push("-f", `${k}=${v}`);
    for (const [k, v] of Object.entries(numbers || {})) args.push("-F", `${k}=${v}`);
    return gh(run, dir, args);
}

const login = (a) => (a && a.login) || "ghost";
const nodes = (c) => ((c && c.nodes) || []).filter(Boolean);
const missing = (c) => Math.max(0, ((c && c.totalCount) || 0) - nodes(c).length);

// A body without what only GitHub's page draws: HTML comments and tags. Code is left alone.
function clean(body) {
    return (body || "").replace(/\r\n/g, "\n").split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/).map((part, i) => i % 2 === 1 ? part : part
        .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
        .replace(/<summary>([\s\S]*?)<\/summary>/gi, (_, t) => `\n**${t.replace(/<[^>]+>/g, "").trim()}**\n`)
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/?(?:details|picture|source|img|sub|sup|p|div|span|h[1-6]|kbd|b|i|em|strong|a|table|thead|tbody|tr|td|th|ul|ol|li)\b[^>]*>/gi, "")
    ).join("").replace(/\n{3,}/g, "\n\n").trim();
}

// "failing", "pending", "skipped" or "passing".
function checkState(c) {
    const conclusion = (c.conclusion || "").toUpperCase();
    const state = (c.state || "").toUpperCase();
    if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(conclusion)) return "failing";
    if (state === "FAILURE" || state === "ERROR") return "failing";
    if (c.__typename === "CheckRun" ? c.status !== "COMPLETED" : state !== "SUCCESS") return "pending";
    return conclusion === "SKIPPED" || conclusion === "NEUTRAL" ? "skipped" : "passing";
}

function checkOf(c) {
    if (c.__typename !== "CheckRun") {
        return { name: c.context, detail: c.description || "", state: checkState(c), url: c.targetUrl || null, job: null, seconds: null };
    }
    const suite = c.checkSuite || {};
    const workflow = suite.workflowRun && suite.workflowRun.workflow && suite.workflowRun.workflow.name;
    const took = c.startedAt && c.completedAt ? (Date.parse(c.completedAt) - Date.parse(c.startedAt)) / 1000 : null;
    return {
        name: c.name,
        detail: workflow || "",
        state: checkState(c),
        url: c.detailsUrl || null,
        // Only GitHub Actions' jobs have a log `gh` can read.
        job: suite.app && suite.app.slug === "github-actions" ? c.databaseId : null,
        seconds: took,
    };
}

const CHECK_ORDER = ["failing", "pending", "passing", "skipped"];

function detailsOf(p) {
    const commit = nodes(p.head)[0];
    const rollup = commit && commit.commit && commit.commit.statusCheckRollup;
    const checks = nodes(rollup && rollup.contexts).map(checkOf);
    checks.sort((a, b) => CHECK_ORDER.indexOf(a.state) - CHECK_ORDER.indexOf(b.state) || a.name.localeCompare(b.name));

    const items = [];
    for (const c of nodes(p.comments)) items.push({ kind: "comment", id: c.id, author: login(c.author), at: c.createdAt, body: clean(c.body) });
    for (const r of nodes(p.reviews)) {
        const body = clean(r.body);
        // A review that only holds line comments shows through its threads.
        if (r.state === "PENDING" || (!body && r.state === "COMMENTED")) continue;
        items.push({ kind: "review", id: r.id, author: login(r.author), at: r.createdAt, body, state: r.state });
    }
    for (const t of nodes(p.reviewThreads)) {
        const comments = nodes(t.comments).map((c) => ({ id: c.id, author: login(c.author), at: c.createdAt, body: clean(c.body) }));
        if (comments.length === 0) continue;
        items.push({
            kind: "thread", id: t.id, at: comments[0].at, path: t.path, line: t.line || t.originalLine || null,
            resolved: t.isResolved, outdated: t.isOutdated, comments, more: missing(t.comments),
            hunk: nodes(t.comments)[0].diffHunk || "",
            canReply: t.viewerCanReply, canToggle: t.isResolved ? t.viewerCanUnresolve : t.viewerCanResolve,
        });
    }
    items.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

    const reviewers = nodes(p.latestReviews).map((r) => ({ name: login(r.author), state: r.state }));
    for (const r of nodes(p.reviewRequests)) {
        const who = r.requestedReviewer;
        const name = who && (who.login || who.name);
        if (!name) continue;
        const known = reviewers.find((x) => x.name === name);
        if (known) known.state = "REQUESTED";
        else reviewers.push({ name, state: "REQUESTED" });
    }

    const states = checks.map((c) => c.state);
    return {
        id: p.id,
        oid: p.headRefOid,
        number: p.number,
        title: p.title || "",
        url: p.url,
        body: clean(p.body),
        state: p.state,
        draft: p.isDraft,
        author: login(p.author),
        mine: p.viewerDidAuthor,
        createdAt: p.createdAt,
        head: p.headRefName,
        base: p.baseRefName,
        mergeable: p.mergeable,
        mergeState: p.mergeStateStatus,
        review: p.reviewDecision || "",
        add: p.additions,
        del: p.deletions,
        files: p.changedFiles,
        labels: nodes(p.labels).map((l) => l.name),
        reviewers,
        checks: states.includes("failing") ? "failing" : states.includes("pending") ? "pending" : states.length > 0 ? "passing" : "none",
        checkList: checks,
        items,
        unresolved: items.filter((i) => i.kind === "thread" && !i.resolved).length,
        commits: nodes(p.commits).map((c) => ({
            oid: c.commit.abbreviatedOid,
            title: c.commit.messageHeadline,
            at: c.commit.committedDate,
            author: (c.commit.author && ((c.commit.author.user && c.commit.author.user.login) || c.commit.author.name)) || "",
        })).reverse(),
        hidden: {
            items: missing(p.comments) + missing(p.reviews) + missing(p.reviewThreads),
            commits: missing(p.commits),
            checks: missing(rollup && rollup.contexts),
        },
    };
}

const firstLine = (text) => text.split("\n")[0];

async function load(run, dir, repo, number) {
    const [owner, name] = repo.split("/");
    const out = await graphql(run, dir, QUERY, { owner, name }, { number });
    let pr = null;
    // A field the token can't read fails the command but still leaves the rest in stdout.
    try { pr = JSON.parse(out.stdout).data.repository.pullRequest; } catch (_) { /* reported below */ }
    if (!pr) throw new Error(firstLine(out.stderr) || "Could not read the pull request");
    return detailsOf(pr);
}

async function patch(run, dir, repo, number) {
    const out = await gh(run, dir, ["pr", "diff", String(number), "--repo", repo, "--color", "never"]);
    if (!out.ok) throw new Error(firstLine(out.stderr) || "Could not read the changes");
    return out.stdout;
}

const LOG_LINES = 120;

// The end of a job's failed steps, without colors, timestamps and the job and step columns.
async function failedLog(run, dir, repo, job) {
    const out = await gh(run, dir, ["run", "view", "--repo", repo, "--job", String(job), "--log-failed"]);
    if (!out.ok) throw new Error(firstLine(out.stderr) || "Could not read the log");
    const lines = out.stdout.trimEnd().split("\n").map((l) => l
        .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
        .replace(/^[^\t]*\t[^\t]*\t/, "")
        .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ""));
    return lines.slice(-LOG_LINES).join("\n").trim();
}

function comment(run, dir, repo, number, body) {
    return gh(run, dir, ["pr", "comment", String(number), "--repo", repo, "--body", body]);
}

// `event`: "APPROVE" or "REQUEST_CHANGES". On `oid`, the commit that was on screen, so it never
// counts for one pushed since.
function review(run, dir, id, oid, event, body) {
    const fields = { id, oid };
    if (body) fields.body = body;
    return graphql(run, dir,
        `mutation($id:ID!,$oid:GitObjectID!,$body:String){addPullRequestReview(input:{pullRequestId:$id,commitOID:$oid,event:${event},body:$body}){clientMutationId}}`, fields);
}

function reply(run, dir, thread, body) {
    return graphql(run, dir,
        "mutation($thread:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread,body:$body}){clientMutationId}}", { thread, body });
}

function setResolved(run, dir, thread, resolved) {
    const m = resolved ? "resolveReviewThread" : "unresolveReviewThread";
    return graphql(run, dir, `mutation($thread:ID!){${m}(input:{threadId:$thread}){clientMutationId}}`, { thread });
}

function markReady(run, dir, repo, number) {
    return gh(run, dir, ["pr", "ready", String(number), "--repo", repo]);
}

module.exports = { load, detailsOf, clean, patch, failedLog, comment, review, reply, setResolved, markReady };
