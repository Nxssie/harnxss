// Reads a folder's git and GitHub state and runs the actions on it, through `git` and `gh`.
// Every function takes `run`, the Process service's RunAsync.

const TIMEOUT = 30;

async function exec(run, dir, program, args) {
    const out = await run({ program, args, cwd: dir, timeout: TIMEOUT });
    return {
        ok: out.ok && (out.code == null || out.code === 0),
        stdout: (out.stdout || "").trim(),
        stderr: (out.stderr || out.error || "").trim(),
    };
}

function git(run, dir, args) {
    return exec(run, dir, "git", args);
}

function gh(run, dir, args) {
    return exec(run, dir, "gh", args);
}

// `## main...origin/main [ahead 1, behind 2]` and the changed paths after it.
function parseStatus(text) {
    const lines = text.split("\n").filter((l) => l.length > 0);
    let head = lines.length > 0 && lines[0].startsWith("## ") ? lines.shift().slice(3) : "";
    head = head.replace(/^No commits yet on /, "");
    const m = /^(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/.exec(head) || [];
    let ahead = 0;
    let behind = 0;
    for (const part of (m[3] || "").split(", ")) {
        const a = /^ahead (\d+)$/.exec(part);
        const b = /^behind (\d+)$/.exec(part);
        if (a) ahead = Number(a[1]);
        if (b) behind = Number(b[1]);
    }
    const untracked = lines.filter((l) => l.startsWith("??")).length;
    return { head: m[1] || "", upstream: m[2] || null, ahead, behind, dirty: lines.length, untracked };
}

// ` 3 files changed, 10 insertions(+), 2 deletions(-)`
function parseShortstat(text) {
    const n = (re) => {
        const m = re.exec(text);
        return m ? Number(m[1]) : 0;
    };
    return { files: n(/(\d+) files? changed/), add: n(/(\d+) insertions?/), del: n(/(\d+) deletions?/) };
}

// The checks' overall state: "failing", "pending", "passing" or "none".
function checksState(rollup) {
    if (!Array.isArray(rollup) || rollup.length === 0) return "none";
    let pending = false;
    for (const c of rollup) {
        const conclusion = (c.conclusion || "").toUpperCase();
        const state = (c.state || "").toUpperCase();
        const status = (c.status || "").toUpperCase();
        if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(conclusion)) return "failing";
        if (state === "FAILURE" || state === "ERROR") return "failing";
        if (state === "PENDING" || state === "EXPECTED") pending = true;
        if (c.__typename === "CheckRun" && status !== "COMPLETED") pending = true;
    }
    return pending ? "pending" : "passing";
}

function prOf(p) {
    return {
        number: p.number,
        title: p.title || "",
        url: p.url || "",
        state: (p.state || "OPEN").toUpperCase(),
        draft: Boolean(p.isDraft),
        head: p.headRefName || "",
        base: p.baseRefName || "",
        mergeable: (p.mergeable || "UNKNOWN").toUpperCase(),
        mergeState: (p.mergeStateStatus || "").toUpperCase(),
        review: (p.reviewDecision || "").toUpperCase(),
        checks: checksState(p.statusCheckRollup),
    };
}

const PR_FIELDS = "number,title,url,state,isDraft,headRefName,baseRefName,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup";
const LIST_FIELDS = "number,title,url,state,isDraft,headRefName,baseRefName,statusCheckRollup";

// The folder's state, or `{ repo: false }` outside a git work tree.
async function load(run, dir) {
    const inside = await git(run, dir, ["rev-parse", "--is-inside-work-tree"]);
    if (!inside.ok || inside.stdout !== "true") return { repo: false };

    const [branchOut, statusOut, baseOut] = await Promise.all([
        git(run, dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
        git(run, dir, ["status", "--porcelain=v1", "-b"]),
        git(run, dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]),
    ]);
    const status = parseStatus(statusOut.stdout);
    const branch = branchOut.ok && branchOut.stdout !== "HEAD" ? branchOut.stdout : status.head;
    let base = baseOut.ok ? baseOut.stdout : null;
    if (base == null) {
        const main = await git(run, dir, ["rev-parse", "--verify", "--quiet", "origin/main"]);
        base = main.ok ? "origin/main" : null;
    }

    const [working, vsBase] = await Promise.all([
        status.dirty > 0 ? git(run, dir, ["diff", "HEAD", "--shortstat"]) : Promise.resolve(null),
        base != null ? git(run, dir, ["diff", "--shortstat", `${base}...HEAD`]) : Promise.resolve(null),
    ]);
    const changes = status.dirty > 0
        ? { mode: "working", ...parseShortstat(working ? working.stdout : ""), files: status.dirty }
        : base != null
            ? { mode: "base", ...parseShortstat(vsBase ? vsBase.stdout : "") }
            : { mode: "none", files: 0, add: 0, del: 0 };

    const remote = await git(run, dir, ["remote", "get-url", "origin"]);
    const github = remote.ok && /github\.com[:/]/.test(remote.stdout);
    let pr = null;
    let prs = [];
    let ghError = null;
    if (github) {
        const [view, list] = await Promise.all([
            gh(run, dir, ["pr", "view", "--json", PR_FIELDS]),
            gh(run, dir, ["pr", "list", "--state", "open", "--limit", "20", "--json", LIST_FIELDS]),
        ]);
        if (view.ok) {
            try { pr = prOf(JSON.parse(view.stdout)); } catch (_) { pr = null; }
        } else if (!/no (open )?pull requests? found/i.test(view.stderr)) {
            ghError = view.stderr.split("\n")[0] || null;
        }
        if (list.ok) {
            try { prs = JSON.parse(list.stdout).map(prOf); } catch (_) { prs = []; }
        } else if (ghError == null) {
            ghError = list.stderr.split("\n")[0] || null;
        }
    }
    const others = prs.filter((p) => pr == null || p.number !== pr.number);
    return { repo: true, branch, base, github, ...status, changes, pr, others, ghError };
}

async function push(run, dir, hasUpstream) {
    return hasUpstream ? git(run, dir, ["push"]) : git(run, dir, ["push", "-u", "origin", "HEAD"]);
}

async function commit(run, dir, message) {
    const add = await git(run, dir, ["add", "-A"]);
    if (!add.ok) return add;
    return git(run, dir, ["commit", "-m", message]);
}

function pull(run, dir) {
    return git(run, dir, ["pull", "--ff-only"]);
}

async function createPr(run, dir, hasUpstream) {
    const pushed = await push(run, dir, hasUpstream);
    if (!pushed.ok) return pushed;
    return gh(run, dir, ["pr", "create", "--fill"]);
}

function merge(run, dir, number, method) {
    return gh(run, dir, ["pr", "merge", String(number), `--${method}`, "--delete-branch"]);
}

function checkout(run, dir, number) {
    return gh(run, dir, ["pr", "checkout", String(number)]);
}

module.exports = { load, push, commit, pull, createPr, merge, checkout, checksState, parseStatus, parseShortstat };
