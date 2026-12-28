// Git & PR: a header button with the session's branch and pull request, and a card under it with
// the branch, the pull request and its checks, the other open pull requests, commit and push, the
// changes (uncommitted, or against the base branch) and merging. A pull request opens in full in a
// panel beside the session (pr-panel.js).

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const G = require("./git");
const B = require("./bitbucket");
const createPanel = require("./pr-panel");
const { matching, noteOf } = require("./mention");

const TRIGGER = "git-pr-trigger";
// The app's fixed anchor at the end of the session header, which header popovers hang from.
const ANCHOR = "session-header-anchor";
const REFRESH_SECONDS = 60;
// How old the list of Bitbucket's pull requests can be for a mention.
const BITBUCKET_SECONDS = 300;

module.exports = plugin.defineWindow((ctx) => {
    const Sessions = ctx.GetService("Sessions");
    const Process = ctx.GetService("Process");
    const Popover = ctx.GetService("Popover");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const System = ctx.GetService("System");
    const Commands = ctx.GetService("Commands");
    const Server = ctx.GetService("Server");

    const changed = ctx.CreateSignal();
    // Folder -> the key of the server it is on. The app's own (`local`) shares this machine; for
    // another, such as one in WSL, git and gh run there, through the git-pr-server plugin.
    const servers = {};

    function serverOf(dir) {
        const s = Sessions.Routed();
        if (s && s.directory === dir) servers[dir] = s.serverId;
        return servers[dir] || "local";
    }

    // Calls the git-pr-server plugin on the folder's server.
    async function rpc(dir, method, input, timeout) {
        const server = serverOf(dir);
        const res = await Server.RpcAsync("git-pr", method, input, { server, directory: dir, timeout: timeout || 120 });
        if (!res.ok) {
            throw new Error(res.json && res.json.type === "rpc.unavailable"
                ? `The git-pr-server plugin isn't installed on ${server === "local" ? "this machine" : server}`
                : res.error || `HTTP ${res.status}`);
        }
        return (res.json && res.json.output) || res.json || {};
    }

    async function run(spec) {
        if (serverOf(spec.cwd) === "local") return Process.RunAsync(spec);
        return rpc(spec.cwd, "exec", { program: spec.program, args: spec.args, timeout: spec.timeout }, (spec.timeout || 30) + 10);
    }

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
                withBitbucket(f);
            } catch (e) {
                f.state = { repo: false, error: String((e && e.message) || e) };
            }
            f.loading = false;
            f.loadedAt = System.Now();
            changed.Fire();
            if (f.bitbucketWanted) loadBitbucket(dir);
        });
    }

    // ── Bitbucket ──────────────────────────────────────────────────────────────────────────────

    async function callBitbucket(operation, inputs, options) {
        const s = Sessions.Routed();
        if (!s) throw new Error("Open a session first");
        const out = await rpc(s.directory, "call", Object.assign({ sessionID: s.id, operation, inputs }, options));
        if (out.error) throw new Error(out.error);
        return out.data;
    }

    // Puts what was last read from Bitbucket in the folder's state.
    function withBitbucket(f) {
        const st = f.state;
        if (!st || !st.bitbucket || !f.bitbucket || f.bitbucket.repo !== st.bitbucket) return;
        const prs = f.bitbucket.prs;
        st.pr = prs.find((p) => p.head === st.branch) || null;
        st.others = prs.filter((p) => p !== st.pr);
        st.ghError = f.bitbucket.error;
    }

    // Only when the user opens the card or types a mention: unlike `gh`, it goes through their Atlassian account's MCP
    // server, so it isn't polled.
    function loadBitbucket(dir) {
        const f = folder(dir);
        // Asked for while git is being read for the first time: `refresh` comes back here.
        f.bitbucketWanted = f.state == null;
        const repo = f.state && f.state.bitbucket;
        if (!repo || f.bitbucketLoading) return;
        f.bitbucketLoading = true;
        changed.Fire();
        task.spawn(async () => {
            const next = { repo, prs: f.bitbucket && f.bitbucket.repo === repo ? f.bitbucket.prs : [], error: null };
            try {
                next.prs = await B.list(callBitbucket, repo);
            } catch (e) {
                next.error = String((e && e.message) || e);
            }
            f.bitbucket = next;
            f.bitbucketLoading = false;
            f.bitbucketAt = System.Now();
            withBitbucket(f);
            changed.Fire();
        });
    }

    function stale(dir) {
        const f = folder(dir);
        return !f.loading && System.Now() - f.loadedAt > REFRESH_SECONDS * 1000;
    }

    // Runs an action, shows how it went, and reads the folder again. `after` runs once it is done.
    function act(dir, label, fn, after) {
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
            if (after) after();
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
            if (dir) panel.poll(dir);
        }
    });

    // ── Actions ────────────────────────────────────────────────────────────────────────────────

    // Each card row with actions opens them in a flyout beside it (`ui.flyoutRow` and the
    // "actions" popover below): the host places it, opens it and closes it on Esc, a press outside
    // or the row again. A `Menu` opened from inside the popover did not close that way.
    // Items: { id, title, icon?, enabled } or { separator: true }.

    function branchActions(st) {
        return [
            { id: "copy", title: "Copy branch name", icon: "copy", enabled: Boolean(st.branch) },
            { separator: true },
            { id: "pull", title: "Pull (fast-forward)", enabled: Boolean(st.upstream) },
            { id: "push", title: st.upstream ? "Push" : "Publish branch", enabled: !st.detached },
        ];
    }

    function canMerge(pr) {
        return pr.state === "OPEN" && !pr.draft && pr.mergeable !== "CONFLICTING";
    }

    // The merge methods, as GitHub's merge button offers them, with what each does.
    const MERGES = {
        merge: { title: "Create a merge commit", detail: "Keeps every commit, joined by a merge commit", how: "with a merge commit, keeping every commit" },
        squash: { title: "Squash and merge", detail: "Combines the commits into one on the base", how: "squashed into one commit" },
        rebase: { title: "Rebase and merge", detail: "Replays the commits on the base, no merge commit", how: "rebased onto the base branch, commit by commit" },
    };

    function prActions(pr, current, merges, bitbucket) {
        if (bitbucket) {
            return [
                { id: "view", title: "View pull request", icon: prIconName(pr), enabled: true },
                { id: "open", title: "Open on Bitbucket", icon: "arrow-up-right", enabled: true },
                { id: "copy", title: "Copy link", icon: "copy", enabled: true },
            ];
        }
        const mergeable = canMerge(pr);
        const items = [
            { id: "view", title: "View pull request", icon: prIconName(pr), enabled: true },
            { id: "open", title: "Open on GitHub", icon: "arrow-up-right", enabled: true },
            { id: "copy", title: "Copy link", icon: "copy", enabled: true },
        ];
        if (!current) items.push({ id: "checkout", title: "Check out branch", enabled: true });
        items.push({ separator: true });
        if (merges == null) {
            items.push({ id: "merge-unknown", title: "Merge", detail: "Could not read how this repository merges", enabled: false });
        } else if (merges.length === 0) {
            items.push({ id: "merge-none", title: "Merge", detail: "This repository allows no merge method", enabled: false });
        } else {
            for (const m of merges) items.push({ id: `merge:${m}`, title: MERGES[m].title, detail: MERGES[m].detail, enabled: mergeable });
        }
        return items;
    }

    function commitActions(st) {
        return [
            { id: "commit-push", title: "Commit & push", enabled: st.dirty > 0 && !st.detached },
            { id: "commit", title: "Commit", enabled: st.dirty > 0 },
            { separator: true },
            { id: "push", title: st.upstream ? `Push${st.ahead ? ` (${st.ahead})` : ""}` : "Publish branch", enabled: !st.detached && (!st.upstream || st.ahead > 0) },
            { id: "pull", title: `Pull${st.behind ? ` (${st.behind})` : ""}`, enabled: Boolean(st.upstream) },
        ];
    }

    // The pull request a flyout is about: the branch's own, or one of the others.
    function findPr(st, number) {
        if (st.pr && st.pr.number === number) return st.pr;
        return st.others.find((p) => p.number === number) || null;
    }

    function actionsFor(st, data) {
        if (data.kind === "branch") return branchActions(st);
        if (data.kind === "commit") return commitActions(st);
        if (data.kind === "pr") {
            const pr = findPr(st, data.number);
            return pr ? prActions(pr, data.current, st.merges, st.bitbucket) : null;
        }
        return null;
    }

    // Asks before what can't be undone from here: once with the details, then for the pull request's
    // number. Resolves with the number as typed, or null.
    async function confirmTwice(spec) {
        const ok = await Dialog.ConfirmAsync({ title: spec.title, body: spec.body, confirmLabel: "Continue", destructive: spec.destructive });
        if (!ok) return null;
        const typed = await Dialog.PromptAsync({
            title: `${spec.action} #${spec.number}`,
            body: `This can't be undone from here. Type ${spec.number} to confirm.`,
            placeholder: String(spec.number),
            confirmLabel: spec.action,
        });
        if (typed == null) return null;
        const number = typed.trim().replace(/^#/, "");
        if (number === String(spec.number)) return number;
        Toast.Error("Nothing was done", "The number doesn't match");
        return null;
    }

    // Asks twice, then merges. With `pr.oid`, only if that is still the last commit.
    async function mergePr(dir, repo, pr, method, after) {
        const m = MERGES[method];
        let body = `#${pr.number} ${pr.title}\n${pr.head} into ${pr.base}, ${m.how}. The branch is deleted after merging.`;
        if (pr.checks === "failing") body += "\n\nSome checks are failing.";
        else if (pr.checks === "pending") body += "\n\nSome checks are still running.";
        if (pr.review === "CHANGES_REQUESTED") body += "\nChanges were requested in review.";
        if (await confirmTwice({ title: `${m.title}?`, body, number: pr.number, action: m.title, destructive: pr.checks === "failing" }) == null) return;
        act(dir, `${m.title} #${pr.number}`, () => G.merge(run, dir, repo, pr.number, method, pr.oid), after);
    }

    // Runs a flyout item, with the folder's state as it is now.
    async function perform(dir, data, id) {
        const st = folder(dir).state;
        if (!st || !st.repo) return;
        if (data.kind === "branch") {
            if (id === "copy") {
                System.CopyText(st.branch);
                Toast.Success("Copied", st.branch);
            } else if (id === "pull") {
                act(dir, "Pull", () => G.pull(run, dir));
            } else if (id === "push") {
                act(dir, st.upstream ? "Push" : "Publish branch", () => G.push(run, dir, Boolean(st.upstream)));
            }
        } else if (data.kind === "pr") {
            const pr = findPr(st, data.number);
            if (!pr) return;
            if (id === "view") {
                panel.open(pr.number);
            } else if (id === "open") {
                System.OpenExternal(pr.url);
            } else if (id === "copy") {
                System.CopyText(pr.url);
                Toast.Success("Copied", pr.url);
            } else if (id === "checkout") {
                act(dir, `Check out #${pr.number}`, () => G.checkout(run, dir, st.ghRepo, pr.number));
            } else if (id.startsWith("merge:")) {
                const method = id.slice("merge:".length);
                if (MERGES[method]) await mergePr(dir, st.ghRepo, pr, method);
            }
        } else if (data.kind === "commit") {
            if (id === "commit" || id === "commit-push") {
                const message = await askMessage();
                if (!message || !message.trim()) return;
                if (id === "commit") {
                    act(dir, "Commit", () => G.commit(run, dir, message.trim()));
                } else {
                    act(dir, "Commit & push", async () => {
                        const c = await G.commit(run, dir, message.trim());
                        return c.ok ? G.push(run, dir, Boolean(st.upstream)) : c;
                    });
                }
            } else if (id === "push") {
                act(dir, st.upstream ? "Push" : "Publish branch", () => G.push(run, dir, Boolean(st.upstream)));
            } else if (id === "pull") {
                act(dir, "Pull", () => G.pull(run, dir));
            }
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

    function prIconName(pr) {
        if (pr.state === "MERGED") return "pr-merged";
        if (pr.state === "CLOSED") return "pr-closed";
        return pr.draft ? "pr-draft" : "pr-open";
    }

    function checksText(checks) {
        return { failing: "checks failing", pending: "checks running", paused: "waiting for you", passing: "checks passed" }[checks];
    }

    // A card row whose actions open in the "actions" flyout beside it. The popover hangs at the
    // window's right edge, so the flyout opens on the left.
    function flyout(key, icon, text, detail, data) {
        return ui.flyoutRow({ key, icon, text, detail, popover: "actions", props: data, side: "left", radius: 6 });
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
            rows.push(row(view, "git-pr-norepo", ui.icon("git-branch", { size: 16, color: "icon-weak" }), st.error || "Not a git repository", null, null, { chevron: false, muted: true }));
        } else {
            // Branch
            const sync = [st.ahead ? `↑${st.ahead}` : "", st.behind ? `↓${st.behind}` : ""].filter(Boolean).join(" ");
            rows.push(flyout("git-pr-branch", "git-branch", st.branch || "(detached)",
                sync || (st.upstream || st.detached ? undefined : "not published"), { dir, kind: "branch" }));

            // Pull request
            if (st.pr) {
                const pr = st.pr;
                rows.push(flyout("git-pr-current", prIconName(pr), `#${pr.number}: ${pr.title}`, checksText(pr.checks),
                    { dir, kind: "pr", number: pr.number, current: true }));
            } else if (st.github && st.base && st.branch && `origin/${st.branch}` !== st.base) {
                rows.push(row(view, "git-pr-create", ui.icon("plus", { size: 16, color: "icon-base" }), "Create pull request", null,
                    () => act(dir, "Create pull request", () => G.createPr(run, dir, st.ghRepo, st.branch, Boolean(st.upstream))), { chevron: false }));
            }

            // Other open pull requests
            if (st.others.length > 0) {
                rows.push(row(view, "git-pr-more",
                    ui.icon(f.showOthers ? "chevron-up" : "chevron-down", { size: 16, color: "icon-weak" }),
                    f.showOthers ? "Show less" : `Show ${st.others.length} more`, null,
                    () => { f.showOthers = !f.showOthers; changed.Fire(); }, { chevron: false, muted: true }));
                if (f.showOthers) {
                    st.others.forEach((pr) => {
                        const key = `git-pr-other-${pr.number}`;
                        rows.push(flyout(key, prIconName(pr), `#${pr.number}: ${pr.title}`, checksText(pr.checks),
                            { dir, kind: "pr", number: pr.number, current: false }));
                    });
                }
            }

            // Merged ones the user has seen, for the pipelines of the merge
            for (const pr of panel.merged(dir).filter((p) => !findPr(st, p.number)).slice(0, 3)) {
                rows.push(row(view, `git-pr-merged-${pr.number}`, prIcon(pr, 16), `#${pr.number}: ${pr.title}`,
                    ui.text(checksText(pr.checks) || "merged", { size: 12, color: "text-weak", noWrap: true }),
                    () => { Popover.Close(); panel.open(pr.number); }, { chevron: false }));
            }

            if (st.ghError) {
                rows.push(ui.text(st.bitbucket ? st.ghError : `gh: ${st.ghError}`, { key: "git-pr-gherror", size: 11, color: "status-warning", px: 8, maxLines: 2 }));
            }

            rows.push(ui.divider({ key: "git-pr-div" }));

            // Commit & push
            const commitLabel = st.detached ? (st.dirty > 0 ? "Commit" : "Detached HEAD") : st.dirty > 0 ? "Commit & push" : !st.upstream ? "Publish branch" : st.ahead > 0 ? `Push ${st.ahead} commit${st.ahead === 1 ? "" : "s"}` : st.behind > 0 ? `Pull ${st.behind}` : "Up to date";
            rows.push(f.busy
                ? row(view, "git-pr-commit", ui.loader({ size: 14 }), f.busy, null, null, { chevron: false })
                : flyout("git-pr-commit", st.dirty > 0 ? "git-commit" : "git-push", commitLabel, undefined, { dir, kind: "commit" }));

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
            ui.text(f.loading || f.bitbucketLoading ? "Refreshing…" : "", { size: 11, color: "text-weaker", grow: 1 }),
            ui.iconButton({ key: "git-pr-refresh", icon: "git-refresh", size: "small", variant: "ghost", label: "Refresh", onPress: view.Handler(() => { refresh(dir); loadBitbucket(dir); }) }),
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
        const opening = !Popover.IsOpen("main");
        // Open first, and only then re-read git: refreshing fires `changed`, which redraws the
        // header button the popover is anchored to.
        Popover.Toggle({ id: "main", anchorKey: ANCHOR, triggerKey: TRIGGER, side: "bottom", align: "end", gap: 6 });
        if (opening && dir) {
            task.defer(() => {
                folder(dir).loadedAt = 0;
                refresh(dir);
                loadBitbucket(dir);
            });
        }
    }

    // A row's actions, beside the card (see `flyout`). Picking one closes both and runs it.
    function actionRow(view, dir, data, item) {
        const enabled = item.enabled !== false;
        return ui.row(
            {
                key: `git-pr-action-${item.id}`,
                role: "button",
                label: item.title,
                w: "full",
                h: item.detail ? 42 : 30,
                px: 8,
                gap: 8,
                align: "center",
                radius: 4,
                hover: enabled ? "surface-hover" : undefined,
                press: enabled ? "surface-press" : undefined,
                cursor: enabled ? "pointer" : "default",
                disabled: !enabled,
                onPress: enabled ? view.Handler(() => {
                    Popover.Close();
                    task.spawn(() => perform(dir, data, item.id));
                }) : undefined,
            },
            [
                item.icon ? ui.icon(item.icon, { size: 14, color: enabled ? "icon-base" : "icon-weaker" }) : null,
                item.detail
                    ? ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
                        ui.text(item.title, { size: 13, color: enabled ? "text-chrome" : "text-weaker", truncate: true }),
                        ui.text(item.detail, { size: 11, color: "text-weaker", truncate: true }),
                    ])
                    : ui.text(item.title, { size: 13, color: enabled ? "text-chrome" : "text-weaker", truncate: true, grow: 1, shrink: true }),
            ]
        );
    }

    ctx.AddPopover({
        id: "actions",
        render: (view, props) => {
            const data = props.data;
            if (!data || !data.dir) return null;
            const st = folder(data.dir).state;
            if (!st || !st.repo) return null;
            const items = actionsFor(st, data);
            if (!items) return null;
            // Not memoized, like Session details' lists: the host places it beside the row from
            // its width.
            return ui.col({ key: "git-pr-actions", role: "list", w: 280, py: 2, radius: 6, fill: "surface-1", shadow: "floating" },
                items.map((item, i) => item.separator
                    ? ui.divider({ key: `git-pr-action-sep-${i}` })
                    : actionRow(view, data.dir, data, item)));
        },
    });

    const panel = createPanel({ ctx, run, changed, folder, refresh, act, merge: mergePr, MERGES, canMerge, prIcon, confirmTwice, callBitbucket });

    // `@` and a number or part of a title refers to an open pull request in the prompt.
    ctx.AddMentionProvider({
        id: "pull-requests",
        label: "Pull requests",
        icon: "pr-open",
        query: (text, context) => {
            const dir = context.directory || currentDir();
            if (!dir) return [];
            const f = folder(dir);
            const st = f.state;
            // It can't wait for an answer here: a later key finds it. A new session's draft doesn't tell
            // its server, so there it offers only what is already known.
            if (currentDir() === dir) {
                if (st == null || stale(dir)) task.defer(() => refresh(dir));
                if (st == null ? !f.bitbucketWanted : st.bitbucket && !f.bitbucketLoading && System.Now() - (f.bitbucketAt || 0) > BITBUCKET_SECONDS * 1000) task.defer(() => loadBitbucket(dir));
            }
            const repo = st && panel.repoOf(dir);
            if (!repo) return [];
            return matching([st.pr, ...(st.others || [])].filter((p) => p && p.state === "OPEN"), text).map((p) => ({
                id: String(p.number), label: `#${p.number} ${p.title}`, description: p.head, text: `#${p.number}`,
                note: noteOf(repo, p),
            }));
        },
    });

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
            if (st != null && !st.repo && !st.error) return null;
            return view.Memo("git-pr-header", `${dir}:${props.compact ? 1 : 0}:${changed.Version()}`, () => {
                const parts = [ui.icon("git-branch", { size: 14, color: "icon-weak" })];
                if (st && !props.compact) parts.push(ui.text(st.error ? "Git unavailable" : st.branch || "detached", { size: 12, color: "text-muted", truncate: true, maxW: 160 }));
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

    ctx.AddCommand({
        id: "view",
        title: "Git & PR: View this branch's pull request",
        requiresSession: true,
        run: () => {
            const dir = currentDir();
            const st = dir ? folder(dir).state : null;
            if (st && st.pr) panel.open(st.pr.number);
            else Toast.Error("No pull request", "This branch has none, or it is still loading");
        },
    });

    // For fixing what Bitbucket support reads wrong: the names and types, never the values, of the
    // answers.
    ctx.AddCommand({
        id: "describe-bitbucket",
        title: "Git & PR: Copy Bitbucket diagnostics",
        requiresSession: true,
        run: () => {
            const dir = currentDir();
            const st = dir ? folder(dir).state : null;
            const number = st && (panel.shown(dir) || (st.pr || st.others[0] || {}).number);
            if (!st || !st.bitbucket || !number) {
                Toast.Error("No Bitbucket pull request", "Open the Git & PR card in a Bitbucket repository with an open pull request first");
                return;
            }
            task.spawn(async () => {
                try {
                    const out = await B.describe(callBitbucket, st.bitbucket, number);
                    System.CopyText(JSON.stringify(out, null, 2));
                    Toast.Success("Diagnostics copied", `Of PR #${number}: names, types, counts and states. Read it before you share it`);
                } catch (e) {
                    Toast.Error("Could not read the diagnostics", String((e && e.message) || e));
                }
            });
        },
    });
});
