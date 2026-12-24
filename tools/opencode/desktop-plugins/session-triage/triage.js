// Pure rules for the tray: which sessions need the user and why, and how they group by project.

// Why a session is in the tray, most urgent first.
const WAITING = "waiting";
const FAILED = "failed";
const DONE = "done";
const URGENCY = [WAITING, FAILED, DONE];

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

// Why `s` needs the user, or null when it doesn't. `pending` holds the sessions that finished (or
// failed) while nobody was looking at them.
function reasonOf(s, pending) {
    if (s.parentId) return null; // a subagent's session shows through its parent
    if (isWaiting(s)) return WAITING;
    if (isWorking(s) || pending[keyOf(s)] == null) return null;
    return s.status === "error" ? FAILED : DONE;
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

// The tray: `{ session, reason }` items grouped by project (or folder). Groups go newest first;
// inside one, the most urgent first, then the newest.
function trayOf(sessions, pending) {
    const groups = new Map();
    for (const session of sessions) {
        const reason = reasonOf(session, pending);
        if (!reason) continue;
        const key = `${session.serverId}:${session.projectId || session.directory || ""}`;
        let g = groups.get(key);
        if (!g) {
            g = { key, label: baseName(session.directory), items: [], latest: 0 };
            groups.set(key, g);
        }
        g.items.push({ session, reason });
        g.latest = Math.max(g.latest, session.updated || 0);
    }
    const out = Array.from(groups.values());
    for (const g of out) {
        g.items.sort((a, b) =>
            URGENCY.indexOf(a.reason) - URGENCY.indexOf(b.reason) || (b.session.updated || 0) - (a.session.updated || 0));
    }
    out.sort((a, b) => b.latest - a.latest);
    return out;
}

module.exports = { WAITING, FAILED, DONE, keyOf, isWaiting, reasonOf, finished, statusOf, trayOf, baseName };
