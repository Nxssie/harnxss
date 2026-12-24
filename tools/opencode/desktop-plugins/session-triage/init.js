// Session triage: a "Needs you" tray in the sidebar, above Projects, grouped by project.
//
// - Waiting on you for a permission or an answer (warning).
// - Failed while you weren't looking (red warning).
// - Finished while you weren't looking, and not opened since (green dot).
//
// Opening a session clears the last two. "While you weren't looking" means the run ended when the
// session wasn't the one this window shows; those survive restarts. With nothing pending, the tray
// isn't drawn. Plugins can't change the app's own Projects list, so running sessions stay there.
//
// Settings › Plugins also offers auto-archive (off by default): once an hour, sessions with no
// activity for some days are archived, except the ones on screen, running or in the tray.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const T = require("./triage");
const A = require("./archive");

// Pending entries kept at most, oldest dropped first.
const MAX_PENDING = 200;
// Archived sessions remembered at most, oldest activity dropped first.
const MAX_ARCHIVED = 2000;
const SWEEP_MS = 3600000;
// Days offered in Settings; 0 is never.
const ARCHIVE_CHOICES = [0, 1, 3, 7, 30];

module.exports = plugin.defineWindow((ctx) => {
    const Sessions = ctx.GetService("Sessions");
    const Tabs = ctx.GetService("Tabs");
    const Store = ctx.GetService("Store");
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");

    const changed = ctx.CreateSignal();
    // Session key -> when its run ended, for the runs nobody saw end.
    const pending = Store.Value("pending", {});

    function all() {
        return Sessions.List({ server: "*" }) || [];
    }

    // The last status seen per session, to catch a run ending. Seeded with what is there now, so
    // sessions already idle when the app starts don't count as new.
    const last = {};
    for (const s of all()) last[T.keyOf(s)] = T.statusOf(s);

    function routedKey() {
        const r = Sessions.Routed();
        return r ? T.keyOf(r) : null;
    }

    function addPending(key) {
        const next = Object.assign({}, pending.Get(), { [key]: Date.now() });
        const keys = Object.keys(next);
        if (keys.length > MAX_PENDING) {
            keys.sort((a, b) => next[a] - next[b]);
            for (const k of keys.slice(0, keys.length - MAX_PENDING)) delete next[k];
        }
        pending.Set(next);
    }

    function markSeen(key) {
        const p = pending.Get();
        if (p[key] == null) return;
        const next = Object.assign({}, p);
        delete next[key];
        pending.Set(next);
    }

    Sessions.Changed.Connect((s) => {
        const key = T.keyOf(s);
        const now = T.statusOf(s);
        const before = last[key];
        last[key] = now;
        if (before !== undefined && T.finished(before, now) && key !== routedKey()) addPending(key);
        changed.Fire();
    });

    Sessions.RoutedChanged.Connect((s) => {
        if (s) markSeen(T.keyOf(s));
        changed.Fire();
    });

    function open(s) {
        markSeen(T.keyOf(s));
        Tabs.Open({ server: s.serverId, sessionId: s.id });
    }

    // ── Auto-archive ────────────────────────────────────────────────────────────────────────

    // Quiet days before archiving; 0 is off.
    const archiveDays = Store.Value("archive-days", 0);
    // Session id -> its activity when this archived it, so a restored one isn't archived again.
    const archivedAt = Store.Value("archived-at", {});
    // Shared by every window, so only one sweeps each hour.
    const lastSweep = Store.Value("last-sweep", 0);
    let sweeping = false;

    async function candidates(days) {
        const here = Servers.List().filter((s) => s.key === "local" || s.isLocal || s.key.startsWith("wsl:"));
        // A server that is off is left for the next sweep; that none answers is an error.
        const read = await Promise.all(here.map(async ({ key }) => {
            try {
                const [roots, running] = await Promise.all([A.listRoots(Server, key), A.listRunning(Server, key)]);
                return { roots, running };
            } catch (error) {
                return { error };
            }
        }));
        const answered = read.filter((r) => !r.error);
        if (answered.length === 0) throw read.length > 0 ? read[0].error : new Error("No server on this machine");
        const roots = answered.flatMap((r) => r.roots);
        const keep = new Set(answered.flatMap((r) => r.running));
        const seen = pending.Get();
        for (const s of all()) {
            const busy = T.statusOf(s) === "busy";
            // A running or waiting subagent keeps its root.
            if (busy || T.isWaiting(s)) keep.add(s.parentId || s.id);
            if (T.reasonOf(s, seen)) keep.add(s.id);
        }
        const routed = Sessions.Routed();
        if (routed) keep.add(routed.parentId || routed.id);
        return A.quiet(roots, days, Date.now(), keep, archivedAt.Get());
    }

    function remember(infos) {
        const next = Object.assign({}, archivedAt.Get());
        for (const info of infos) next[info.id] = A.activityOf(info);
        const ids = Object.keys(next);
        if (ids.length > MAX_ARCHIVED) {
            ids.sort((a, b) => next[a] - next[b]);
            for (const id of ids.slice(0, ids.length - MAX_ARCHIVED)) delete next[id];
        }
        archivedAt.Set(next);
    }

    async function restore(infos) {
        let failed = 0;
        for (const info of infos) if (!(await A.setArchived(Server, info, false))) failed++;
        if (failed > 0) Toast.Error("Some sessions weren't restored", `${failed} of ${infos.length} failed`);
    }

    const count = (n) => `${n} session${n === 1 ? "" : "s"}`;

    async function archive(infos, days) {
        const gone = [];
        for (const info of infos) {
            if (archiveDays.Get() !== days) break; // changed or turned off meanwhile
            if (await A.setArchived(Server, info, true)) gone.push(info);
        }
        if (gone.length === 0) return;
        remember(gone);
        Toast.Show({
            title: `Archived ${count(gone.length)}`,
            description: `No activity for ${days} day${days === 1 ? "" : "s"}`,
            duration: 15,
            actions: [{ label: "Undo", variant: "secondary", run: () => { task.spawn(() => restore(gone)); } }],
        });
    }

    async function sweep() {
        const days = archiveDays.Get();
        if (sweeping || !(days > 0) || Date.now() - lastSweep.Get() < SWEEP_MS) return;
        sweeping = true;
        lastSweep.Set(Date.now());
        try {
            await archive(await candidates(days), days);
        } catch (e) {
            console.warn("auto-archive:", String(e)); // the next sweep tries again
        } finally {
            sweeping = false;
        }
    }

    // Turning it on (or changing the days) says how many sessions go now, and asks.
    async function chooseDays(days) {
        if (days === archiveDays.Get() || sweeping) return;
        if (days === 0) {
            archiveDays.Set(0);
            return;
        }
        sweeping = true;
        try {
            const infos = await candidates(days);
            const ok = infos.length === 0 || await Dialog.ConfirmAsync({
                title: `Archive ${count(infos.length)} now?`,
                body: `They have had no activity for ${days} day${days === 1 ? "" : "s"}. From now on this runs by itself every hour. Archived sessions aren't deleted: you can restore them.`,
                confirmLabel: "Archive",
            });
            if (!ok) return;
            archiveDays.Set(days);
            lastSweep.Set(Date.now());
            await archive(infos, days);
        } catch (e) {
            Toast.Error("Couldn't set up auto-archive", String(e));
        } finally {
            sweeping = false;
        }
    }

    task.spawn(async () => {
        while (!task.signal.aborted) {
            await task.wait(60);
            await sweep();
        }
    });

    ctx.AddSetting({
        id: "archive-days",
        title: "Auto-archive sessions",
        description: "Archive sessions with no activity for this long. The one on screen, running ones and those that need you stay",
        keywords: "archive old sessions days clean",
        // Buttons, not `ui.select`: its list doesn't show in this page.
        render: (view) => {
            const current = archiveDays.Get();
            return ui.row({ key: "triage-archive-days", role: "group", label: "Auto-archive after", gap: 2, align: "center" },
                ARCHIVE_CHOICES.map((days) => ui.row(
                    {
                        key: `triage-archive-days-${days}`,
                        role: "button",
                        label: (days === 0 ? "Never" : `${days} day${days === 1 ? "" : "s"}`) + (days === current ? ", selected" : ""),
                        h: 24,
                        px: 8,
                        align: "center",
                        radius: 6,
                        fill: days === current ? "surface-press" : undefined,
                        hover: "surface-hover",
                        press: "surface-press",
                        cursor: "pointer",
                        onPress: view.Handler(() => { task.spawn(() => chooseDays(days)); }),
                    },
                    [ui.text(days === 0 ? "Never" : `${days}d`, {
                        size: 13,
                        color: days === current ? "text-chrome" : "text-weak",
                        noWrap: true,
                    })]
                )));
        },
    });

    // ── Drawing ─────────────────────────────────────────────────────────────────────────────

    function indicator(reason) {
        if (reason === T.DONE) {
            return ui.box({ w: 12, h: 12, align: "center", justify: "center" }, [
                ui.box({ w: 6, h: 6, radius: 3, fill: "status-success" }),
            ]);
        }
        return ui.icon("warning", { size: 12, color: reason === T.FAILED ? "status-danger" : "status-warning" });
    }

    function sessionRow(view, item) {
        const s = item.session;
        const title = s.title || "Untitled";
        return ui.row(
            {
                key: `triage-${T.keyOf(s)}`,
                role: "button",
                label: `${title}, ${item.reason}`,
                w: "full",
                h: 28,
                pl: 20,
                pr: 8,
                gap: 8,
                align: "center",
                radius: 6,
                hover: "surface-hover",
                press: "surface-press",
                cursor: "pointer",
                onPress: view.Handler(() => open(s)),
            },
            [
                indicator(item.reason),
                ui.text(title, { size: 13, color: "text-chrome", truncate: true, grow: 1, shrink: true }),
            ]
        );
    }

    // Drops what is only unseen; a session waiting for an answer stays until it gets one.
    function clearButton(view, unseen) {
        return ui.row(
            {
                key: "triage-clear",
                role: "button",
                label: "Clear finished sessions",
                h: 20,
                px: 6,
                align: "center",
                radius: 4,
                hover: "surface-hover",
                press: "surface-press",
                cursor: "pointer",
                onPress: view.Handler(() => {
                    const next = Object.assign({}, pending.Get());
                    for (const item of unseen) delete next[T.keyOf(item.session)];
                    pending.Set(next);
                }),
            },
            [ui.text("Clear", { size: 11, color: "text-weaker" })]
        );
    }

    function build(view) {
        const groups = T.trayOf(all(), pending.Get());
        if (groups.length === 0) return null;
        const items = groups.flatMap((g) => g.items);
        const unseen = items.filter((item) => item.reason !== T.WAITING);

        const rows = [
            ui.row({ key: "triage-header", w: "full", h: 24, px: 8, gap: 6, align: "center" }, [
                ui.text("Needs you", { size: 13, color: "text-weak" }),
                ui.text(String(items.length), { size: 11, color: "text-weaker", tabular: true }),
                ui.box({ grow: 1 }),
                unseen.length > 0 ? clearButton(view, unseen) : null,
            ]),
        ];
        for (const g of groups) {
            rows.push(ui.text(g.label, {
                key: `triage-group-${g.key}`,
                size: 11,
                color: "text-weaker",
                truncate: true,
                pl: 8,
                pt: 4,
            }));
            for (const item of g.items) rows.push(sessionRow(view, item));
        }
        return ui.col({ key: "triage", w: "full", gap: 1, py: 4 }, rows);
    }

    ctx.AddSlot({
        id: "triage",
        at: "sidebar.section",
        render: (view) =>
            view.Memo("triage", `${changed.Version()}:${pending.Version()}`, () => build(view)),
    });
});
