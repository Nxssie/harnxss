// Reads a folder's git and GitHub state and runs the actions on it, through `git` and `gh`.
// Every function takes `run`, the Process service's RunAsync.

const B = require("./bitbucket");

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

// `repo` is origin's `owner/name`. Always passed: with more than one remote (an `upstream` on a
// fork) and no `gh repo set-default`, gh picks the other remote's repository.
function gh(run, dir, repo, args) {
    return exec(run, dir, "gh", repo ? [...args, "--repo", repo] : args);
}

// `owner/name` from a GitHub remote URL (ssh or https), or null.
function githubRepo(url) {
    const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url || "");
    return m ? `${m[1]}/${m[2]}` : null;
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
    // Detached HEAD: `rev-parse` prints "HEAD" and status says "HEAD (no branch)".
    const detached = (branchOut.ok && branchOut.stdout === "HEAD") || /^HEAD \(no branch\)$/.test(status.head);
    const branch = detached ? null : (branchOut.ok ? branchOut.stdout : status.head);
    if (detached) status.upstream = null;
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
    const ghRepo = remote.ok ? githubRepo(remote.stdout) : null;
    const github = ghRepo != null;
    const bitbucket = remote.ok ? B.repoOf(remote.stdout) : null;
    let pr = null;
    let prs = [];
    let ghError = null;
    if (github) {
        // With --repo, `pr view` needs the branch: it no longer infers it from the checkout.
        const [view, list] = await Promise.all([
            detached || !branch ? Promise.resolve({ ok: false, stdout: "", stderr: "" }) : gh(run, dir, ghRepo, ["pr", "view", branch, "--json", PR_FIELDS]),
            gh(run, dir, ghRepo, ["pr", "list", "--state", "open", "--limit", "20", "--json", LIST_FIELDS]),
        ]);
        if (view.ok) {
            try { pr = prOf(JSON.parse(view.stdout)); } catch (_) { pr = null; }
        } else if (view.stderr && !/no (open )?pull requests? found/i.test(view.stderr)) {
            ghError = view.stderr.split("\n")[0] || null;
        }
        if (list.ok) {
            try { prs = JSON.parse(list.stdout).map(prOf); } catch (_) { prs = []; }
        } else if (ghError == null) {
            ghError = list.stderr.split("\n")[0] || null;
        }
    }
    const others = prs.filter((p) => pr == null || p.number !== pr.number);
    const merges = github && (pr || others.length > 0) ? await mergeMethods(run, dir, ghRepo) : null;
    return { repo: true, branch, detached, base, github, ghRepo, bitbucket, merges, ...status, changes, pr, others, ghError };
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

// Opens the pull request on origin's repository, from `branch` into its default branch.
async function createPr(run, dir, repo, branch, hasUpstream) {
    const pushed = await push(run, dir, hasUpstream);
    if (!pushed.ok) return pushed;
    return gh(run, dir, repo, ["pr", "create", "--fill", "--head", branch]);
}

// The ways the repository lets pull requests merge, read once per repository and kept:
// a subset of ["merge", "squash", "rebase"] in that order, or null when it can't be read.
const mergeMethodsByRepo = {};

async function mergeMethods(run, dir, repo) {
    if (repo in mergeMethodsByRepo) return mergeMethodsByRepo[repo];
    // `repo view` takes the repository as its argument, not `--repo`.
    const out = await gh(run, dir, null, ["repo", "view", repo, "--json", "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed"]);
    if (!out.ok) return null;
    try {
        const r = JSON.parse(out.stdout);
        const methods = [];
        if (r.mergeCommitAllowed) methods.push("merge");
        if (r.squashMergeAllowed) methods.push("squash");
        if (r.rebaseMergeAllowed) methods.push("rebase");
        mergeMethodsByRepo[repo] = methods;
        return methods;
    } catch (_) {
        return null;
    }
}

// With `oid`, only while that is the pull request's last commit.
function merge(run, dir, repo, number, method, oid) {
    const args = ["pr", "merge", String(number), `--${method}`, "--delete-branch"];
    return gh(run, dir, repo, oid ? [...args, "--match-head-commit", oid] : args);
}

function checkout(run, dir, repo, number) {
    return gh(run, dir, repo, ["pr", "checkout", String(number)]);
}

module.exports = { load, push, commit, pull, createPr, merge, mergeMethods, checkout, checksState, parseStatus, parseShortstat, githubRepo };
