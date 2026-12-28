// Mentions: other sessions and projects in the prompt, with `@` or from a session's menu.
//
// The agent gets a note with a reference, never the content. Only those of the prompt's own server
// are offered: the agent couldn't read another's.
//
// Plugins can't make the sidebar's rows draggable nor take drops on the prompt, so there is no
// dragging.

const plugin = require("@opencode/plugin");
const R = require("./refs");

const STALE_MS = 60000;
const PAGE = 200;

module.exports = plugin.defineWindow((ctx) => {
    const Sessions = ctx.GetService("Sessions");
    const Servers = ctx.GetService("Servers");
    const Server = ctx.GetService("Server");
    const Composer = ctx.GetService("Composer");
    const Toast = ctx.GetService("Toast");

    // Server key -> { sessions, projects, loadedAt, loading }, as last read from it.
    const known = {};
    const serverKey = () => Servers.Current() || "local";

    async function get(server, path) {
        const res = await Server.RequestAsync("GET", path, undefined, { server });
        if (!res.ok || !res.json) throw new Error(res.error || `HTTP ${res.status}`);
        return res.json;
    }

    function refresh(server) {
        const k = known[server] || (known[server] = { sessions: [], projects: [], loadedAt: 0, loading: false });
        if (k.loading || Date.now() - k.loadedAt < STALE_MS) return;
        k.loading = true;
        task.spawn(async () => {
            // One that can't be read keeps what was known.
            const [sessions, projects] = await Promise.allSettled([
                get(server, `/api/session?parentID=null&archived=false&order=desc&limit=${PAGE}`),
                get(server, "/api/project"),
            ]);
            if (sessions.status === "fulfilled") {
                k.sessions = sessions.value.data.map((s) => ({ id: s.id, title: s.title, directory: (s.location && s.location.directory) || "", updated: (s.time && s.time.updated) || 0 }));
            }
            if (projects.status === "fulfilled") {
                k.projects = projects.value.map((p) => ({ id: p.id, name: p.name, directory: p.canonical, active: (p.time && p.time.active) || 0 }))
                    .sort((a, b) => b.active - a.active);
            }
            k.loading = false;
            k.loadedAt = Date.now();
        });
    }

    // What was read, with what the app holds over it, which is newer. Last used first.
    function sessionsOf(server) {
        const byId = new Map(((known[server] || {}).sessions || []).map((s) => [s.id, s]));
        for (const s of Sessions.List({ server }) || []) {
            if (s.parentId || (!byId.has(s.id) && !s.title)) continue;
            byId.set(s.id, { id: s.id, title: s.title, directory: s.directory, updated: s.updated || (byId.get(s.id) || {}).updated || 0 });
        }
        return [...byId.values()].sort((a, b) => b.updated - a.updated);
    }

    // It can't wait for an answer: the first `@` may only have the sessions the app holds.
    function query(items) {
        return (text, context) => {
            const server = serverKey();
            task.defer(() => refresh(server));
            return items(server, text, context);
        };
    }

    ctx.AddMentionProvider({
        id: "sessions",
        label: "Sessions",
        icon: "speech-bubble",
        query: query((server, text, context) => R.matchingSessions(sessionsOf(server).filter((s) => s.id !== context.sessionId), text).map((s) => ({
            id: s.id, label: R.titleOf(s), description: R.tail(s.directory, 1), text: `@${R.titleOf(s)}`, note: R.sessionNote(s),
        }))),
    });

    ctx.AddMentionProvider({
        id: "projects",
        label: "Projects",
        icon: "folder",
        query: query((server, text, context) => R.matchingProjects(((known[server] || {}).projects || []).filter((p) => p.directory !== context.directory), text).map((p) => ({
            id: p.id, label: R.nameOf(p), description: R.tail(p.directory, 2), text: `@${R.nameOf(p)}`, note: R.projectNote(p),
        }))),
    });

    ctx.AddMenuItem({
        id: "mention",
        menu: "session.row",
        title: "Mention in prompt",
        icon: "speech-bubble",
        run: (sessionId) => {
            const server = serverKey();
            if (!Composer.Active()) {
                Toast.Error("No prompt to add it to", "Open a session or start a new one first");
                return;
            }
            const s = sessionsOf(server).find((x) => x.id === sessionId) || Sessions.Get(sessionId, server);
            if (!s) {
                Toast.Error("Can't mention this session", "It isn't on the server this prompt works with");
                return;
            }
            if (Composer.AttachNote({ title: R.titleOf(s), text: R.sessionNote(s) }) == null) {
                Toast.Error("Can't mention this session", "The prompt didn't take the reference");
                return;
            }
            Composer.InsertText(`@${R.titleOf(s)} `);
            Composer.Focus();
        },
    });

    // So that the first `@` finds them.
    task.defer(() => refresh(serverKey()));
});
