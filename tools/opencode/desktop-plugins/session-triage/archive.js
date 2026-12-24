// Auto-archive: which sessions have gone quiet, and the requests that archive and restore them.
// Only the app's own server, and only root sessions: subagents follow their root.

const DAY_MS = 86400000;
const LOCAL = { server: "local" };
const PAGE = 200;
const MAX_PAGES = 50;

// When anything last happened in a session, being read included.
function activityOf(info) {
    const t = info.time || {};
    return Math.max(t.updated || 0, t.busy || 0, t.idle || 0, t.viewed || 0);
}

// The sessions to archive after `days` quiet days. `keep` holds ids to leave alone. `done` maps the
// ids archived before to their activity then: one that is back with no activity since was restored
// by the user, and stays.
function quiet(infos, days, now, keep, done) {
    if (!(days > 0)) return [];
    const cutoff = now - days * DAY_MS;
    return infos.filter((info) => {
        const at = activityOf(info);
        return !info.parentID && !(info.time && info.time.archived) && at > 0 && at < cutoff
            && !keep.has(info.id) && done[info.id] !== at;
    });
}

async function get(Server, path) {
    const res = await Server.RequestAsync("GET", path, undefined, LOCAL);
    if (!res.ok || !res.json) throw new Error(res.error || `HTTP ${res.status}`);
    return res.json;
}

// Every root session not archived yet.
async function listRoots(Server) {
    const out = [];
    let query = "&archived=false&parentID=null";
    for (let i = 0; i < MAX_PAGES; i++) {
        const page = await get(Server, `/api/session?limit=${PAGE}${query}`);
        out.push(...page.data);
        const next = page.cursor && page.cursor.next;
        if (!next || page.data.length === 0) break;
        query = `&cursor=${Server.EncodeUri(next)}`;
    }
    return out;
}

// The ids of the sessions running now.
async function listRunning(Server) {
    return Object.keys((await get(Server, "/api/session/active")).data);
}

async function setArchived(Server, id, archived) {
    const res = await Server.RequestAsync("PATCH", `/api/session/${Server.EncodeUri(id)}`, { archived }, LOCAL);
    return res.ok;
}

module.exports = { DAY_MS, activityOf, quiet, listRoots, listRunning, setArchived };
