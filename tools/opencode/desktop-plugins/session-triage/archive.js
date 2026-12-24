// Auto-archive: which sessions have gone quiet, and the requests that archive and restore them.
// Only servers on this machine (the app's own, WSL's), and only root sessions: subagents follow
// their root.

const DAY_MS = 86400000;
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

async function get(Server, server, path) {
    const res = await Server.RequestAsync("GET", path, undefined, { server });
    if (!res.ok || !res.json) throw new Error(res.error || `HTTP ${res.status}`);
    return res.json;
}

// Every root session of a server not archived yet, each with its `server`.
async function listRoots(Server, server) {
    const out = [];
    let query = "&archived=false&parentID=null";
    for (let i = 0; i < MAX_PAGES; i++) {
        const page = await get(Server, server, `/api/session?limit=${PAGE}${query}`);
        out.push(...page.data.map((info) => Object.assign({ server }, info)));
        const next = page.cursor && page.cursor.next;
        if (!next || page.data.length === 0) break;
        query = `&cursor=${Server.EncodeUri(next)}`;
    }
    return out;
}

// The ids of the sessions running now.
async function listRunning(Server, server) {
    return Object.keys((await get(Server, server, "/api/session/active")).data);
}

async function setArchived(Server, info, archived) {
    const res = await Server.RequestAsync("PATCH", `/api/session/${Server.EncodeUri(info.id)}`, { archived }, { server: info.server });
    return res.ok;
}

module.exports = { DAY_MS, activityOf, quiet, listRoots, listRunning, setArchived };
