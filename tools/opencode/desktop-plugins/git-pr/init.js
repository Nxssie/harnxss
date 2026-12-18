// Git & PR: a header button with the session's branch and pull request, and a card under it with
// the branch, the pull request and its checks, the other open pull requests, commit and push, the
// changes (uncommitted, or against the base branch) and merging.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const G = require("./git");

const TRIGGER = "git-pr-trigger";
const REFRESH_SECONDS = 60;

module.exports = plugin.defineWindow((ctx) => {
    const Sessions = ctx.GetService("Sessions");
    const Process = ctx.GetService("Process");
    const Popover = ctx.GetService("Popover");
    const Menu = ctx.GetService("Menu");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const System = ctx.GetService("System");
    const Commands = ctx.GetService("Commands");

    const changed = ctx.CreateSignal();
    const run = (spec) => Process.RunAsync(spec);

    // Per folder: { state, loading, loadedAt, busy, showOthers }
    const folders = {};

    function folder(dir) {
        if (!folders[dir]) folders[dir] = { state: null, loading: false, loadedAt: 0, busy: null, showOthers: false };
        return folders[dir];
    }

    function currentDir() {
        const s = Sessions.Routed();
        return s && s.directory ? s.directory : null;
    }

    function refresh(dir) {
        if (!dir) return;
        const f = folder(dir);
        if (f.loading) return;
        f.loading = true;
        changed.Fire();
        task.spawn(async () => {
            try {
                f.state = await G.load(run, dir);
            } catch (e) {
                f.state = { repo: false, error: String(e) };
            }
            f.loading = false;
            f.loadedAt = System.Now();
            changed.Fire();
        });
    }

    function stale(dir) {
        const f = folder(dir);
        return !f.loading && System.Now() - f.loadedAt > REFRESH_SECONDS * 1000;
    }

    // Runs an action, shows how it went, and reads the folder again.
    function act(dir, label, fn) {
        const f = folder(dir);
        if (f.busy) return;
        f.busy = label;
        changed.Fire();
        task.spawn(async () => {
            let out;
            try {
                out = await fn();
            } catch (e) {
                out = { ok: false, stderr: String(e) };
            }
            f.busy = null;
            if (out && out.ok) {
                Toast.Success(label, (out.stdout || "").split("\n").pop() || undefined);
            } else {
                Toast.Error(label, ((out && out.stderr) || "Failed").split("\n").slice(0, 3).join("\n"));
            }
            f.loadedAt = 0;
            refresh(dir);
        });
    }

    async function askMessage() {
        return Dialog.PromptAsync({
            title: "Commit message",
            placeholder: "type(scope): what changed",
            confirmLabel: "Commit",
        });
    }

    // Re-read the open session's folder now and then, and when another one is routed.
    Sessions.RoutedChanged.Connect(() => {
        const dir = currentDir();
        if (dir && stale(dir)) refresh(dir);
    });
    task.spawn(async () => {
        while (!task.signal.aborted) {
            await task.wait(REFRESH_SECONDS);
            const dir = currentDir();
            if (dir && stale(dir)) refresh(dir);
        }
    });

    // ── Actions ────────────────────────────────────────────────────────────────────────────────

    async function branchMenu(dir, st) {
        const picked = await Menu.OpenAsync({
            anchorKey: "git-pr-branch",
            side: "right",
            align: "start",
            items: [
                { id: "copy", title: "Copy branch name", icon: "copy" },
                { kind: "separator" },
                { id: "pull", title: "Pull (fast-forward)", enabled: Boolean(st.upstream) },
                { id: "push", title: st.upstream ? "Push" : "Publish branch" },
            ],
        });
        if (picked === "copy") {
            System.CopyText(st.branch);
            Toast.Success("Copied", st.branch);
        } else if (picked === "pull") {
            act(dir, "Pull", () => G.pull(run, dir));
        } else if (picked === "push") {
            act(dir, st.upstream ? "Push" : "Publish branch", () => G.push(run, dir, Boolean(st.upstream)));
        }
    }

    function canMerge(pr) {
        return pr.state === "OPEN" && !pr.draft && pr.mergeable !== "CONFLICTING";
    }

    async function prMenu(dir, pr, anchorKey, current) {
        const mergeable = canMerge(pr);
        /** @type {MenuEntry[]} */
        const items = [
            { id: "open", title: "Open on GitHub", icon: "arrow-up-right" },
            { id: "copy", title: "Copy link", icon: "copy" },
        ];
        if (!current) items.push({ id: "checkout", title: "Check out branch" });
        items.push(
            { kind: "separator" },
            { id: "squash", title: "Squash and merge", enabled: mergeable },
            { id: "merge", title: "Create a merge commit", enabled: mergeable },
            { id: "rebase", title: "Rebase and merge", enabled: mergeable }
        );
        const picked = await Menu.OpenAsync({ anchorKey, side: "right", align: "start", items });
        if (picked === "open") {
            System.OpenExternal(pr.url);
        } else if (picked === "copy") {
            System.CopyText(pr.url);
            Toast.Success("Copied", pr.url);
        } else if (picked === "checkout") {
            act(dir, `Check out #${pr.number}`, () => G.checkout(run, dir, pr.number));
        } else if (picked === "squash" || picked === "merge" || picked === "rebase") {
            const how = { squash: "Squash and merge", merge: "Merge", rebase: "Rebase and merge" }[picked];
            let body = `#${pr.number} ${pr.title}\n${pr.head} into ${pr.base}. The branch is deleted after merging.`;
            if (pr.checks === "failing") body += "\n\nSome checks are failing.";
            else if (pr.checks === "pending") body += "\n\nSome checks are still running.";
            if (pr.review === "CHANGES_REQUESTED") body += "\nChanges were requested in review.";
            const ok = await Dialog.ConfirmAsync({ title: `${how}?`, body, confirmLabel: how, destructive: pr.checks === "failing" });
            if (ok) act(dir, `${how} #${pr.number}`, () => G.merge(run, dir, pr.number, picked));
        }
    }

    async function commitMenu(dir, st) {
        const picked = await Menu.OpenAsync({
            anchorKey: "git-pr-commit",
            side: "right",
            align: "start",
            items: [
                { id: "commit-push", title: "Commit & push", enabled: st.dirty > 0 },
                { id: "commit", title: "Commit", enabled: st.dirty > 0 },
                { kind: "separator" },
                { id: "push", title: st.upstream ? `Push${st.ahead ? ` (${st.ahead})` : ""}` : "Publish branch", enabled: !st.upstream || st.ahead > 0 },
                { id: "pull", title: `Pull${st.behind ? ` (${st.behind})` : ""}`, enabled: Boolean(st.upstream) },
            ],
        });
        if (picked === "commit" || picked === "commit-push") {
            const message = await askMessage();
            if (!message || !message.trim()) return;
            if (picked === "commit") {
                act(dir, "Commit", () => G.commit(run, dir, message.trim()));
            } else {
                act(dir, "Commit & push", async () => {
                    const c = await G.commit(run, dir, message.trim());
                    return c.ok ? G.push(run, dir, Boolean(st.upstream)) : c;
                });
            }
        } else if (picked === "push") {
            act(dir, st.upstream ? "Push" : "Publish branch", () => G.push(run, dir, Boolean(st.upstream)));
        } else if (picked === "pull") {
            act(dir, "Pull", () => G.pull(run, dir));
        }
    }

    // ── Drawing ────────────────────────────────────────────────────────────────────────────────

    function prIcon(pr, size) {
        if (pr.state === "MERGED") return ui.icon("pr-merged", { size, color: "avatar-purple" });
        if (pr.state === "CLOSED") return ui.icon("pr-closed", { size, color: "status-danger" });
        if (pr.draft) return ui.icon("pr-draft", { size, color: "icon-weak" });
        return ui.icon("pr-open", { size, color: "status-success" });
    }

    function checksIcon(checks) {
        if (checks === "failing") return ui.icon("git-x", { size: 14, color: "status-danger" });
        if (checks === "pending") return ui.icon("git-pending", { size: 14, color: "status-warning" });
        if (checks === "passing") return ui.icon("git-check", { size: 14, color: "status-success" });
        return null;
    }

    // A card row: icon, text, a trailing part and a chevron, pressable.
    function row(view, key, icon, text, trailing, onPress, opts) {
        const o = opts || {};
        return ui.row(
            {
                key,
                w: "full",
                h: 32,
                px: 8,
                gap: 8,
                align: "center",
                radius: 6,
                hover: onPress ? "surface-hover" : undefined,
                press: onPress ? "surface-press" : undefined,
                cursor: onPress ? "pointer" : "default",
                onPress: onPress ? view.Handler(onPress) : undefined,
                disabled: o.disabled,
            },
            [
                icon,
                ui.text(text, { size: 13, color: o.muted ? "text-weak" : "text-chrome", weight: o.weight || "medium", truncate: true, grow: 1, shrink: true }),
                trailing,
                o.chevron === false ? null : ui.icon("chevron-right", { size: 14, color: "icon-weaker" }),
            ]
        );
    }

    function num(n) {
        return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    }

    function changesTrailing(c) {
        return ui.row({ gap: 6, align: "center" }, [
            ui.text(`+${num(c.add)}`, { size: 12, color: "status-success", tabular: true }),
            ui.text(`-${num(c.del)}`, { size: 12, color: "status-danger", tabular: true }),
        ]);
    }

    function card(view, dir) {
        const f = folder(dir);
        const st = f.state;
        const rows = [];

        if (st == null) {
            rows.push(row(view, "git-pr-loading", ui.loader({ size: 14 }), "Reading git…", null, null, { chevron: false, muted: true }));
        } else if (!st.repo) {
            rows.push(row(view, "git-pr-norepo", ui.icon("git-branch", { size: 16, color: "icon-weak" }), "Not a git repository", null, null, { chevron: false, muted: true }));
        } else {
            // Branch
            const sync = [st.ahead ? `↑${st.ahead}` : "", st.behind ? `↓${st.behind}` : ""].filter(Boolean).join(" ");
            rows.push(row(view, "git-pr-branch", ui.icon("git-branch", { size: 16, color: "icon-base" }), st.branch || "(detached)",
                sync ? ui.text(sync, { size: 12, color: "text-weak", tabular: true }) : (st.upstream ? null : ui.text("not published", { size: 12, color: "text-weaker" })),
                () => branchMenu(dir, st)));

            // Pull request
            if (st.pr) {
                const pr = st.pr;
                rows.push(row(view, "git-pr-current", prIcon(pr, 16), `#${pr.number}: ${pr.title}`, checksIcon(pr.checks),
                    () => prMenu(dir, pr, "git-pr-current", true)));
            } else if (st.github && st.base && st.branch && `origin/${st.branch}` !== st.base) {
                rows.push(row(view, "git-pr-create", ui.icon("plus", { size: 16, color: "icon-base" }), "Create pull request", null,
                    () => act(dir, "Create pull request", () => G.createPr(run, dir, Boolean(st.upstream))), { chevron: false }));
            }

            // Other open pull requests
            if (st.others.length > 0) {
                rows.push(row(view, "git-pr-more",
                    ui.icon(f.showOthers ? "chevron-up" : "chevron-down", { size: 16, color: "icon-weak" }),
                    f.showOthers ? "Show less" : `Show ${st.others.length} more`, null,
                    () => { f.showOthers = !f.showOthers; changed.Fire(); }, { chevron: false, muted: true }));
                if (f.showOthers) {
                    st.others.forEach((pr, i) => {
                        const key = `git-pr-other-${pr.number}`;
                        rows.push(row(view, key, prIcon(pr, 16), `#${pr.number}: ${pr.title}`, checksIcon(pr.checks),
                            () => prMenu(dir, pr, key, false), { weight: "regular" }));
                    });
                }
            }

            if (st.ghError) {
                rows.push(ui.text(`gh: ${st.ghError}`, { key: "git-pr-gherror", size: 11, color: "status-warning", px: 8, maxLines: 2 }));
            }

            rows.push(ui.divider({ key: "git-pr-div" }));

            // Commit & push
            const commitLabel = st.dirty > 0 ? "Commit & push" : !st.upstream ? "Publish branch" : st.ahead > 0 ? `Push ${st.ahead} commit${st.ahead === 1 ? "" : "s"}` : st.behind > 0 ? `Pull ${st.behind}` : "Up to date";
            rows.push(row(view, "git-pr-commit", ui.icon(st.dirty > 0 ? "git-commit" : "git-push", { size: 16, color: "icon-base" }),
                f.busy || commitLabel, f.busy ? ui.loader({ size: 14 }) : null, () => commitMenu(dir, st)));

            // Changes
            const c = st.changes;
            if (c.mode !== "none") {
                const label = c.mode === "working" ? "Uncommitted" : `vs ${st.base}`;
                rows.push(ui.row(
                    {
                        key: "git-pr-changes", w: "full", h: 32, px: 8, gap: 8, align: "center", radius: 6,
                        hover: "surface-hover", press: "surface-press", cursor: "pointer",
                        onPress: view.Handler(() => { Popover.Close(); Commands.Run("review.open"); }),
                    },
                    [
                        ui.icon("git-diff", { size: 16, color: "icon-base" }),
                        ui.text("Changes", { size: 13, color: "text-chrome", weight: "medium" }),
                        ui.text(label, { size: 12, color: "text-weak", truncate: true, grow: 1, shrink: true }),
                        changesTrailing(c),
                    ]
                ));
            }
        }

        const footer = ui.row({ key: "git-pr-footer", w: "full", px: 8, pt: 4, pb: 2, align: "center", gap: 6 }, [
            ui.text(f.loading ? "Refreshing…" : "", { size: 11, color: "text-weaker", grow: 1 }),
            ui.iconButton({ key: "git-pr-refresh", icon: "git-refresh", size: "small", variant: "ghost", label: "Refresh", onPress: view.Handler(() => refresh(dir)) }),
        ]);

        return ui.col({ key: "git-pr-card", role: "group", label: "Git & PR", w: 320, pad: 4, gap: 2, radius: 8, fill: "surface-1", shadow: "floating" },
            [ui.col({ key: "git-pr-rows", w: "full", gap: 2 }, rows), footer]);
    }

    ctx.AddPopover({
        id: "main",
        title: "Git & PR",
        render: (view) => {
            const dir = currentDir();
            if (!dir) return null;
            return view.Memo("git-pr-card", `${dir}:${changed.Version()}`, () => card(view, dir));
        },
    });

    function toggle() {
        const dir = currentDir();
        if (!Popover.IsOpen("main") && dir) {
            folder(dir).loadedAt = 0;
            refresh(dir);
        }
        Popover.Toggle({ id: "main", anchorKey: TRIGGER, triggerKey: TRIGGER, side: "bottom", align: "end", gap: 6 });
    }

    // The header button: branch, and the pull request with its checks.
    ctx.AddSlot({
        id: "header",
        at: "session.header",
        order: 50,
        render: (view, props) => {
            const dir = props.directory || currentDir();
            if (!dir) return null;
            const f = folder(dir);
            if (f.state == null && !f.loading) task.defer(() => refresh(dir));
            const st = f.state;
            if (st != null && !st.repo) return null;
            return view.Memo("git-pr-header", `${dir}:${props.compact ? 1 : 0}:${changed.Version()}`, () => {
                const parts = [ui.icon("git-branch", { size: 14, color: "icon-weak" })];
                if (st && !props.compact) parts.push(ui.text(st.branch, { size: 12, color: "text-muted", truncate: true, maxW: 160 }));
                if (st && st.pr) {
                    parts.push(prIcon(st.pr, 14));
                    parts.push(ui.text(`#${st.pr.number}`, { size: 12, color: "text-muted", tabular: true }));
                    const ci = checksIcon(st.pr.checks);
                    if (ci) parts.push(ci);
                }
                if (st && st.changes && st.changes.mode === "working" && !props.compact) {
                    parts.push(ui.text(`+${st.changes.add} -${st.changes.del}`, { size: 11, color: "text-faint", tabular: true }));
                }
                return ui.row({
                    key: TRIGGER, h: 26, px: 8, gap: 5, align: "center", radius: 6,
                    hover: "surface-hover", press: "surface-press", cursor: "pointer",
                    role: "button", label: "Git & PR", help: "Branch, pull request and changes",
                    onPress: view.Handler(toggle),
                }, parts);
            });
        },
    });

    ctx.AddCommand({
        id: "open",
        title: "Git & PR: Show branch and pull request",
        requiresSession: true,
        run: () => toggle(),
    });
});
