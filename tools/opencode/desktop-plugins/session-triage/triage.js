// Pure rules for sorting sessions: which section each goes in, and how they group by project.

const STALLED = "stalled";
const DONE = "done";
const WORKING = "working";

// A session's key across servers.
function keyOf(s) {
    return `${s.serverId}:${s.id}`;
}

function isWorking(s) {
    return s.status === "busy" || (s.status == null && s.busy);
}

// Waiting on the user for a permission or an answer: needs them whether or not they've looked.
function isWaiting(s) {
    return s.status === "waiting-permission" || s.status === "waiting-question";
}

// The section `s` belongs in, or null for none. `pending` holds the sessions that finished
// (or failed) while nobody was looking at them.
function sectionOf(s, pending) {
    if (s.parentId) return null; // a subagent's session shows through its parent
    if (isWaiting(s)) return STALLED;
    if (isWorking(s)) return WORKING;
    if (pending[keyOf(s)] == null) return null;
    return s.status === "error" ? STALLED : DONE;
}

// Whether going from `before` to `now` is a run ending: busy or waiting, then idle or failed.
function finished(before, now) {
    const was = before === "busy" || before === "waiting-permission" || before === "waiting-question";
    return was && (now === "idle" || now === "error");
}

function statusOf(s) {
    if (s.status != null) return s.status;
    return s.busy ? "busy" : "idle";
}

function baseName(path) {
    const parts = String(path || "").split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : path || "?";
}

// Sessions of one section grouped by project (or folder), groups and sessions newest first.
function groupByProject(sessions) {
    const groups = new Map();
    for (const s of sessions) {
        const key = s.projectId || s.directory || "";
        let g = groups.get(key);
        if (!g) {
            g = { key, label: baseName(s.directory), sessions: [], latest: 0 };
            groups.set(key, g);
        }
        g.sessions.push(s);
        g.latest = Math.max(g.latest, s.updated || 0);
    }
    const out = Array.from(groups.values());
    for (const g of out) g.sessions.sort((a, b) => (b.updated || 0) - (a.updated || 0));
    out.sort((a, b) => b.latest - a.latest);
    return out;
}

module.exports = { STALLED, DONE, WORKING, keyOf, sectionOf, finished, statusOf, groupByProject, baseName };
