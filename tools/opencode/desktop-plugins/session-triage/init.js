// Session triage: a sidebar section that sorts sessions into what needs you and what doesn't.
//
// - Stalled: waiting on you for a permission or an answer, or failed while you weren't looking.
// - Done: finished while you weren't looking, and not opened since. Opening one clears it.
// - Working: still running. Folded by default.
//
// Each section groups its sessions by project. "While you weren't looking" means the run ended
// when the session wasn't the one this window shows; the list of those survives restarts.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const T = require("./triage");

// Pending entries kept at most, oldest dropped first.
const MAX_PENDING = 200;

module.exports = plugin.defineWindow((ctx) => {
    const Sessions = ctx.GetService("Sessions");
    const Tabs = ctx.GetService("Tabs");
    const Store = ctx.GetService("Store");

    const changed = ctx.CreateSignal();
    // Session key -> when its run ended, for the runs nobody saw end.
    const pending = Store.Value("pending", {});
    const showWorking = Store.Value("show-working", false);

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

    // ── Drawing ─────────────────────────────────────────────────────────────────────────────

    function indicator(s, section) {
        if (section === T.WORKING) return ui.loader({ size: 12 });
        if (section === T.STALLED) {
            return ui.icon("warning", { size: 12, color: s.status === "error" ? "status-danger" : "status-warning" });
        }
        return ui.box({ w: 12, h: 12, align: "center", justify: "center" }, [
            ui.box({ w: 6, h: 6, radius: 3, fill: "status-success" }),
        ]);
    }

    function sessionRow(view, s, section) {
        return ui.row(
            {
                key: `triage-${section}-${T.keyOf(s)}`,
                role: "button",
                label: s.title || "Untitled",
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
                indicator(s, section),
                ui.text(s.title || "Untitled", { size: 13, color: "text-chrome", truncate: true, grow: 1, shrink: true }),
            ]
        );
    }

    function groupRows(view, sessions, section) {
        const rows = [];
        for (const g of T.groupByProject(sessions)) {
            rows.push(ui.text(g.label, {
                key: `triage-${section}-group-${g.key}`,
                size: 11,
                color: "text-weaker",
                truncate: true,
                pl: 8,
                pt: 4,
            }));
            for (const s of g.sessions) rows.push(sessionRow(view, s, section));
        }
        return rows;
    }

    function header(view, key, title, count, opts) {
        const o = opts || {};
        return ui.row(
            {
                key,
                role: o.onPress ? "button" : undefined,
                label: o.onPress ? title : undefined,
                w: "full",
                h: 24,
                px: 8,
                gap: 6,
                align: "center",
                radius: 6,
                hover: o.onPress ? "surface-hover" : undefined,
                cursor: o.onPress ? "pointer" : "default",
                onPress: o.onPress ? view.Handler(o.onPress) : undefined,
            },
            [
                o.chevron ? ui.icon(o.chevron, { size: 12, color: "icon-weaker" }) : null,
                ui.text(title, { size: 11, weight: "semibold", color: o.color || "text-weak" }),
                ui.text(String(count), { size: 11, color: "text-weaker", tabular: true }),
                ui.box({ grow: 1 }),
                o.action || null,
            ]
        );
    }

    function clearDone(view, done) {
        return ui.row(
            {
                key: "triage-done-clear",
                role: "button",
                label: "Clear done",
                h: 20,
                px: 6,
                align: "center",
                radius: 4,
                hover: "surface-hover",
                press: "surface-press",
                cursor: "pointer",
                onPress: view.Handler(() => {
                    const next = Object.assign({}, pending.Get());
                    for (const s of done) delete next[T.keyOf(s)];
                    pending.Set(next);
                }),
            },
            [ui.text("Clear", { size: 11, color: "text-weaker" })]
        );
    }

    function build(view) {
        const p = pending.Get();
        const by = { [T.STALLED]: [], [T.DONE]: [], [T.WORKING]: [] };
        for (const s of all()) {
            const section = T.sectionOf(s, p);
            if (section) by[section].push(s);
        }
        const stalled = by[T.STALLED];
        const done = by[T.DONE];
        const working = by[T.WORKING];
        const open = showWorking.Get();

        const rows = [];
        if (stalled.length > 0) {
            rows.push(header(view, "triage-stalled", "Stalled", stalled.length, { color: "status-danger" }));
            rows.push(...groupRows(view, stalled, T.STALLED));
        }
        if (done.length > 0) {
            rows.push(header(view, "triage-done", "Done", done.length, { action: clearDone(view, done) }));
            rows.push(...groupRows(view, done, T.DONE));
        }
        if (stalled.length === 0 && done.length === 0) {
            rows.push(ui.text("Nothing waiting on you", { key: "triage-empty", size: 12, color: "text-weaker", px: 8, py: 4 }));
        }
        if (working.length > 0) {
            rows.push(header(view, "triage-working", "Working", working.length, {
                chevron: open ? "chevron-down" : "chevron-right",
                onPress: () => showWorking.Set(!open),
            }));
            if (open) rows.push(...groupRows(view, working, T.WORKING));
        }
        return ui.col({ key: "triage", w: "full", gap: 1, py: 4 }, rows);
    }

    ctx.AddSlot({
        id: "triage",
        at: "sidebar.section",
        render: (view) =>
            view.Memo("triage", `${changed.Version()}:${pending.Version()}:${showWorking.Version()}`, () => build(view)),
    });
});
