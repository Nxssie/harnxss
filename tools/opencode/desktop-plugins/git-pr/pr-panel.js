// The pull request panel: a tab beside the session with the description, conversation, checks,
// changes and commits, and a box to comment, reply and review.

const ui = require("@opencode/ui");
const P = require("./pr");
const B = require("./bitbucket");

const STALE_MS = 60000;
// How long after a merge its pipelines, and those of a tag it leads to, are waited for.
const AFTER_MERGE_MS = 15 * 60000;

function ago(iso) {
    if (!iso) return "";
    const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return "now";
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
    return iso.slice(0, 10);
}

function took(seconds) {
    if (seconds == null || seconds < 0) return "";
    return seconds < 60 ? `${Math.round(seconds)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

const REVIEWS = {
    APPROVED: { text: "approved", variant: "success" },
    CHANGES_REQUESTED: { text: "requested changes", variant: "danger" },
    COMMENTED: { text: "reviewed", variant: "neutral" },
    DISMISSED: { text: "review dismissed", variant: "neutral" },
    NOT_APPROVED: { text: "not approved", variant: "neutral" },
    REQUESTED: { text: "review pending", variant: "warning" },
};

const CHECKS = {
    failing: { icon: "git-x", color: "status-danger" },
    pending: { icon: "git-pending", color: "status-warning" },
    paused: { icon: "git-pending", color: "status-warning" },
    passing: { icon: "git-check", color: "status-success" },
    skipped: { icon: "git-check", color: "icon-weaker" },
};

// Why it can or can't merge, in words.
function mergeText(d) {
    if (d.state === "MERGED") return "Merged";
    if (d.state === "CLOSED") return "Closed without merging";
    if (d.draft) return "Draft: not ready to merge";
    if (d.blockers && d.blockers.length > 0) return `Blocked: ${d.blockers.join("; ")}`;
    if (d.mergeable === "CONFLICTING") return "Conflicts with the base branch";
    if (d.review === "CHANGES_REQUESTED") return "Changes requested";
    if (d.checks === "failing") return "Some checks are failing";
    if (d.review === "REVIEW_REQUIRED") return "Needs an approving review";
    if (d.checks === "pending") return "Checks are running";
    if (d.checks === "paused") return "A pipeline waits for a manual step";
    if (d.mergeState === "BEHIND") return "Behind the base branch";
    if (d.mergeState === "BLOCKED") return "Blocked by the repository's rules";
    if (d.host === "Bitbucket") return d.blockers ? "Nothing blocks merging" : "Open";
    if (d.mergeable === "UNKNOWN") return "GitHub is still checking for conflicts";
    return "Ready to merge";
}

// A fence longer than any run of backticks in `text`.
function fence(lang, text) {
    const longest = Math.max(2, ...(text.match(/`+/g) || []).map((r) => r.length));
    const f = "`".repeat(longest + 1);
    return `${f}${lang}\n${text}\n${f}`;
}

// `env`: { ctx, run, folder, refresh, act, merge, MERGES, canMerge, prIcon, confirmTwice, callBitbucket }, from init.js.
module.exports = function createPanel(env) {
    const { ctx, run } = env;
    const Layout = ctx.GetService("Layout");
    const Diff = ctx.GetService("Diff");
    const Composer = ctx.GetService("Composer");
    const System = ctx.GetService("System");
    const Toast = ctx.GetService("Toast");
    const changed = ctx.CreateSignal();
    const editor = ctx.CreateEditor("");

    // `owner/name#12` -> what is known and shown of it.
    const prs = {};
    // What the box at the bottom is for: { key, target, kind, thread? }; null is closed. Each
    // target keeps its own draft.
    let compose = null;
    const drafts = {};

    // The folder's repository: `{ name, bitbucket }`, or null.
    function repoOf(dir) {
        const st = env.folder(dir).state || {};
        if (st.ghRepo) return { name: st.ghRepo, bitbucket: false };
        return st.bitbucket ? { name: st.bitbucket, bitbucket: true } : null;
    }

    const keyOf = (repo, number) => `${repo.bitbucket ? "bitbucket:" : ""}${repo.name}#${number}`;

    function entry(repo, number) {
        const key = keyOf(repo, number);
        if (!prs[key]) {
            prs[key] = { key, repo: repo.name, bitbucket: repo.bitbucket, number, data: null, error: null, loading: false, loadedAt: 0, tab: "overview", diff: null, logs: {}, open: {} };
        }
        return prs[key];
    }

    function load(dir, e) {
        if (e.loading) return;
        e.loading = true;
        task.spawn(async () => {
            changed.Fire();
            try {
                e.data = await (e.bitbucket ? B.load(env.callBitbucket, e.repo, e.number) : P.load(run, dir, e.repo, e.number));
                e.error = null;
            } catch (err) {
                e.error = String((err && err.message) || err);
            }
            e.loading = false;
            e.loadedAt = Date.now();
            changed.Fire();
        });
    }

    // The changes at the commit the details are from; read again after a push.
    function loadDiff(dir, e) {
        if (!e.data || (e.diff && e.diff.oid === e.data.oid)) return;
        const old = e.diff;
        const d = { oid: e.data.oid, doc: null, error: null };
        e.diff = d;
        task.spawn(async () => {
            try {
                const doc = Diff.FromPatch(await (e.bitbucket ? B.patch(env.callBitbucket, e.repo, e.number) : P.patch(run, dir, e.repo, e.number)));
                if (e.diff !== d) {
                    doc.Close();
                    return;
                }
                doc.Changed.Connect(() => changed.Fire());
                d.doc = doc;
            } catch (err) {
                d.error = String((err && err.message) || err);
            }
            if (old && old.doc) old.doc.Close();
            changed.Fire();
        });
    }

    function toggleLog(dir, e, job) {
        e.open[job] = !e.open[job];
        changed.Fire();
        const had = e.logs[job];
        if (!e.open[job] || (had && !had.error)) return;
        const log = { text: null, error: null };
        e.logs[job] = log;
        task.spawn(async () => {
            try {
                log.text = await (e.bitbucket ? B.failedLog(env.callBitbucket, e.repo, job) : P.failedLog(run, dir, e.repo, job));
            } catch (err) {
                log.error = String((err && err.message) || err);
            }
            changed.Fire();
        });
    }

    function openBox(next) {
        if (compose) drafts[compose.target] = editor.Text();
        compose = next;
        editor.SetText((next && drafts[next.target]) || "");
        changed.Fire();
        if (next) task.defer(() => editor.Focus());
    }

    // Runs an action, then reads the pull request again.
    function act(dir, e, label, fn) {
        env.act(dir, label, fn, () => load(dir, e));
    }

    // The host's way of doing each thing. Each resolves with { ok, stderr }.
    function actionsOf(dir, e) {
        const { repo, number } = e;
        if (e.bitbucket) {
            const call = env.callBitbucket;
            return {
                comment: (body) => B.comment(call, repo, number, body),
                reply: (thread, body) => B.comment(call, repo, number, body, thread),
                review: (oid, event, body) => B.review(call, repo, number, oid, event, body),
                setResolved: (thread, resolved) => B.setResolved(call, repo, number, thread, resolved),
            };
        }
        return {
            comment: (body) => P.comment(run, dir, repo, number, body),
            reply: (thread, body) => P.reply(run, dir, thread, body),
            review: (oid, event, body) => P.review(run, dir, e.data.id, oid, event, body),
            setResolved: (thread, resolved) => P.setResolved(run, dir, thread, resolved),
        };
    }

    async function mergeBitbucket(dir, e, d, strategy) {
        const m = B.STRATEGIES[strategy];
        let body = `#${d.number} ${d.title}\n${d.head} into ${d.base}, ${m.how}. The source branch is ${d.closesBranch ? "closed after merging" : "kept"}.`;
        if (d.checks === "failing") body += "\n\nSome checks are failing.";
        if (d.review === "CHANGES_REQUESTED") body += "\nChanges were requested in review.";
        const typed = await env.confirmTwice({ title: `Merge (${m.title})?`, body, number: d.number, action: "Merge", destructive: d.checks === "failing" });
        if (typed != null) act(dir, e, `Merge #${d.number}`, () => B.merge(env.callBitbucket, e.repo, e.number, d.oid, strategy, d.closesBranch, typed));
    }

    async function declineBitbucket(dir, e, d) {
        const typed = await env.confirmTwice({
            title: "Decline this pull request?", body: `#${d.number} ${d.title}\n\nBitbucket can't reopen a declined pull request: a new one would be needed.`,
            number: d.number, action: "Decline", destructive: true,
        });
        if (typed != null) act(dir, e, `Decline #${d.number}`, () => B.decline(env.callBitbucket, e.repo, e.number, typed));
    }

    function submit(dir, e) {
        const c = compose;
        const body = editor.Text().trim();
        if (!c || c.key !== e.key || !e.data || env.folder(dir).busy) return;
        if (!body && c.kind !== "approve") return;
        const actions = actionsOf(dir, e);
        const send = {
            comment: () => actions.comment(body),
            reply: () => actions.reply(c.thread, body),
            approve: () => actions.review(c.oid, "APPROVE", body),
            changes: () => actions.review(c.oid, "REQUEST_CHANGES", body),
        }[c.kind];
        act(dir, e, BOX[c.kind].title, async () => {
            const out = await send();
            // The text stays when it could not be sent.
            if (out.ok || out.sent) {
                delete drafts[c.target];
                if (compose === c) {
                    compose = null;
                    editor.SetText("");
                }
                return out.ok ? { ok: true, stdout: "" } : out;
            }
            return out;
        });
    }

    // Quotes something of the pull request in the session's prompt, for the user to send.
    function toChat(text) {
        if (!Composer.Active()) {
            Toast.Error("No prompt to add it to", "Open the session's conversation first");
            return;
        }
        Composer.InsertText(text);
        Composer.Focus();
    }

    // ── Drawing ────────────────────────────────────────────────────────────────────────────────

    const BOX = {
        comment: { title: "Comment", placeholder: "Leave a comment", send: "Comment", variant: "contrast" },
        reply: { title: "Reply", placeholder: "Write a reply", send: "Reply", variant: "contrast" },
        approve: { title: "Approve", placeholder: "Add a comment (optional)", send: "Approve", variant: "contrast" },
        changes: { title: "Request changes", placeholder: "What needs to change", send: "Request changes", variant: "danger" },
    };

    const small = (text, props) => ui.text(text, Object.assign({ size: 12, color: "text-weak" }, props));
    const button = (view, key, text, onPress, props) =>
        ui.button(Object.assign({ key, text, size: "small", variant: "outline", onPress: view.Handler(onPress) }, props));
    const markdown = (key, source) => ui.markdown({ key, source, size: 13, lineHeight: 20, w: "full" });
    const heading = (text) => ui.text(text, { size: 12, weight: "medium", color: "text-weak", pt: 4 });
    const message = (key, text, color) => ui.text(text, { key, size: 13, color: color || "text-weak", px: 16, py: 16 });

    function boxed(key, children) {
        return ui.col({ key, w: "full", pad: 12, gap: 8, radius: 8, border: "border-base" }, children);
    }

    function byline(author, at, extra) {
        return ui.row({ w: "full", gap: 6, align: "center" }, [
            ui.text(author, { size: 13, weight: "medium", color: "text-chrome", noWrap: true }),
            extra || null,
            small(ago(at), { color: "text-weaker", noWrap: true }),
        ]);
    }

    function header(view, dir, e) {
        const d = e.data;
        return ui.col({ key: "pr-head", w: "full", px: 16, pt: 12, pb: 8, gap: 6 }, [
            ui.row({ w: "full", gap: 8, align: "start" }, [
                ui.box({ pt: 2 }, [env.prIcon(d, 16)]),
                ui.text(`${d.title} #${d.number}`, { size: 15, weight: "medium", lineHeight: 20, color: "text-chrome", grow: 1, shrink: true, selectable: true }),
                ui.iconButton({ key: "pr-refresh", icon: "git-refresh", size: "small", variant: "ghost", label: "Refresh", disabled: e.loading, onPress: view.Handler(() => load(dir, e)) }),
                ui.iconButton({ key: "pr-external", icon: "arrow-up-right", size: "small", variant: "ghost", label: `Open on ${d.host || "GitHub"}`, onPress: view.Handler(() => System.OpenExternal(d.url)) }),
            ]),
            ui.row({ w: "full", gap: 6, align: "center", wrap: true }, [
                small([d.author, ago(d.createdAt)].filter(Boolean).join(" · ")),
                small(`${d.head} → ${d.base}`, { mono: true, selectable: true }),
                d.add == null ? null : small(`+${d.add}`, { color: "status-success", tabular: true }),
                d.del == null ? null : small(`-${d.del}`, { color: "status-danger", tabular: true }),
            ]),
            e.error ? small(`Could not refresh: ${e.error}`, { color: "status-warning" }) : null,
        ]);
    }

    // "1 failing, 2 running, 3 passed"
    function tally(list) {
        const count = (state) => list.filter((c) => c.state === state).length;
        return [["failing", "failing"], ["pending", "running"], ["paused", "waiting"], ["passing", "passed"], ["skipped", "skipped"]]
            .filter(([s]) => count(s) > 0).map(([s, word]) => `${count(s)} ${word}`).join(", ");
    }

    // Whether comments, pipelines or another of Bitbucket's checks hold the merge.
    function holdups(view, e) {
        const d = e.data;
        const line = (key, state, text, detail, action) => ui.row({ key, w: "full", minH: 24, gap: 8, align: "center" }, [
            ui.icon(CHECKS[state].icon, { size: 14, color: CHECKS[state].color }),
            ui.text(text, { size: 13, color: "text-chrome", noWrap: true }),
            small(detail, { grow: 1, shrink: true }),
            action || null,
        ]);
        const go = (tab) => button(view, `pr-go-${tab}`, "View", () => { e.tab = tab; changed.Fire(); }, { variant: "ghost" });
        const out = [
            line("pr-hold-comments", d.unresolved > 0 ? "pending" : "passing", "Comments", d.unresolved > 0 ? `${d.unresolved} unresolved` : d.items.length > 0 ? "all resolved" : "none", go("conversation")),
            line("pr-hold-pipelines", d.checksError ? "skipped" : d.checks === "none" ? "skipped" : d.checks, "Pipelines",
                d.checksError ? "could not be read" : tally(d.checkList) || (d.state === "MERGED" ? "none for the merge yet" : "none for this commit"), go("checks")),
        ];
        (d.state === "OPEN" && d.mergeChecks || []).forEach((c, i) => {
            if (c.state === "passing" && !c.blocking) return;
            out.push(line(`pr-hold-${i}`, c.state, c.name, c.reason, c.blocking ? ui.badge({ text: "blocks merging", variant: "danger" }) : null));
        });
        return out;
    }

    function overview(view, dir, e) {
        const d = e.data;
        const out = [markdown("pr-body", d.body || "_No description._")];
        if (d.labels.length > 0) {
            out.push(ui.row({ key: "pr-labels", w: "full", gap: 4, wrap: true }, d.labels.map((l) => ui.badge({ key: `pr-label-${l}`, text: l }))));
        }
        if (d.reviewers.length > 0) {
            out.push(heading("Reviewers"));
            for (const r of d.reviewers) {
                const look = REVIEWS[r.state] || REVIEWS.COMMENTED;
                out.push(ui.row({ key: `pr-reviewer-${r.name}`, w: "full", gap: 8, align: "center" }, [
                    ui.text(r.name, { size: 13, color: "text-chrome" }),
                    ui.badge({ text: look.text, variant: look.variant }),
                ]));
            }
        }

        const busy = env.folder(dir).busy;
        const merges = (env.folder(dir).state || {}).merges;
        const text = mergeText(d);
        const bad = (d.blockers || []).length > 0 || d.checks === "failing" || d.mergeable === "CONFLICTING" || d.review === "CHANGES_REQUESTED";
        const actions = [];
        if (d.state === "OPEN" && d.draft && d.mine) {
            actions.push(button(view, "pr-ready", "Ready for review", () => act(dir, e, "Ready for review", () => P.markReady(run, dir, e.repo, e.number)), { disabled: Boolean(busy) }));
        }
        if (d.state === "OPEN" && e.bitbucket) {
            const blocked = d.draft || (d.blockers || []).length > 0;
            for (const s of d.strategies) {
                actions.push(button(view, `pr-merge-${s}`, B.STRATEGIES[s].title, () => {
                    task.spawn(() => mergeBitbucket(dir, e, d, s));
                }, { disabled: Boolean(busy) || blocked }));
            }
            actions.push(button(view, "pr-decline", "Decline", () => { task.spawn(() => declineBitbucket(dir, e, d)); }, { variant: "ghost", disabled: Boolean(busy) }));
        } else if (d.state === "OPEN" && !d.draft) {
            for (const m of merges || []) {
                actions.push(button(view, `pr-merge-${m}`, env.MERGES[m].title, () => {
                    task.spawn(() => env.merge(dir, e.repo, d, m, () => load(dir, e)));
                }, { disabled: Boolean(busy) || !env.canMerge(d) }));
            }
        }
        out.push(boxed("pr-merge", [
            ui.text(text, { size: 13, weight: "medium", color: d.state === "OPEN" && bad ? "status-danger" : "text-chrome" }),
            ...(e.bitbucket ? holdups(view, e) : [d.unresolved > 0 ? small(`${d.unresolved} unresolved conversation${d.unresolved === 1 ? "" : "s"}`) : null]),
            busy ? ui.row({ gap: 6, align: "center" }, [ui.loader({ size: 12 }), small(busy)]) : null,
            actions.length > 0 ? ui.row({ w: "full", gap: 6, wrap: true }, actions) : null,
        ]));
        return out;
    }

    function thread(view, dir, e, t) {
        const where = t.path ? `${t.path}${t.line ? `:${t.line}` : ""}` : "the pull request";
        const shown = e.open[t.id] != null ? e.open[t.id] : !t.resolved;
        const head = ui.row({
            key: `pr-thread-head-${t.id}`, role: "button", label: `Conversation on ${where}`, w: "full", gap: 6, align: "center", cursor: "pointer",
            onPress: view.Handler(() => { e.open[t.id] = !shown; changed.Fire(); }),
        }, [
            ui.icon(shown ? "chevron-down" : "chevron-right", { size: 14, color: "icon-weak" }),
            ui.text(where, { size: 12, mono: true, color: "text-chrome", truncate: true, grow: 1, shrink: true }),
            t.outdated ? ui.badge({ text: "outdated" }) : null,
            t.resolved ? ui.badge({ text: "resolved", variant: "success" }) : null,
        ]);
        if (!shown) return boxed(`pr-item-${t.id}`, [head]);
        const hunk = t.hunk.split("\n").slice(-6).join("\n");
        const rows = [head, hunk ? markdown(`pr-hunk-${t.id}`, fence("diff", hunk)) : null];
        for (const c of t.comments) {
            rows.push(ui.col({ key: `pr-comment-${c.id}`, w: "full", gap: 4 }, [byline(c.author, c.at), markdown(`pr-md-${c.id}`, c.body)]));
        }
        if (t.more > 0) rows.push(small(`${t.more} more on GitHub`));
        rows.push(ui.row({ w: "full", gap: 6, wrap: true }, [
            t.canReply ? button(view, `pr-reply-${t.id}`, "Reply", () => openBox({ key: e.key, target: `${e.key}:${t.id}`, kind: "reply", thread: t.id, where })) : null,
            t.canToggle ? button(view, `pr-resolve-${t.id}`, t.resolved ? "Unresolve" : "Resolve",
                () => act(dir, e, t.resolved ? "Unresolve conversation" : "Resolve conversation", () => actionsOf(dir, e).setResolved(t.id, !t.resolved))) : null,
            button(view, `pr-chat-${t.id}`, "Add to prompt", () => toChat(
                `Review comment on ${where} (PR #${e.number}):\n\n${t.hunk ? `${fence("diff", hunk)}\n\n` : ""}${t.comments.map((c) => `${c.author}:\n${c.body}`).join("\n\n")}\n`), { variant: "ghost" }),
        ]));
        return boxed(`pr-item-${t.id}`, rows);
    }

    function conversation(view, dir, e) {
        const d = e.data;
        const out = [];
        if (d.hidden.items > 0) out.push(small(`${d.hidden.items} older on GitHub`));
        if (d.hidden.newer) out.push(small("There are newer comments on Bitbucket"));
        if (d.items.length === 0) out.push(small("No comments yet"));
        for (const i of d.items) {
            if (i.kind === "thread") {
                out.push(thread(view, dir, e, i));
                continue;
            }
            const look = i.kind === "review" ? REVIEWS[i.state] : null;
            out.push(boxed(`pr-item-${i.id}`, [
                byline(i.author, i.at, look ? ui.badge({ text: look.text, variant: look.variant }) : null),
                i.body ? markdown(`pr-md-${i.id}`, i.body) : null,
                i.canReply ? ui.row({}, [button(view, `pr-reply-${i.id}`, "Reply", () => openBox({ key: e.key, target: `${e.key}:${i.id}`, kind: "reply", thread: i.id, where: `${i.author}'s comment` }))]) : null,
            ]));
        }
        return out;
    }

    // A pipeline, with its steps folded until the user opens it.
    function pipeline(view, e, id, steps, row) {
        const { group, url } = steps[0][0];
        const key = `pipeline:${id}`;
        const shown = Boolean(e.open[key]);
        const look = CHECKS[group.state];
        return ui.col({ key: `pr-pipeline-${id}`, w: "full" }, [
            ui.row({ w: "full", h: 32, gap: 8, align: "center" }, [
                ui.row({
                    key: `pr-pipeline-head-${id}`, role: "button", label: `${group.title}, ${shown ? "hide" : "show"} steps`, grow: 1, shrink: true, gap: 8, align: "center", cursor: "pointer",
                    onPress: view.Handler(() => { e.open[key] = !shown; changed.Fire(); }),
                }, [
                    ui.icon(shown ? "chevron-down" : "chevron-right", { size: 14, color: "icon-weak" }),
                    ui.icon(look.icon, { size: 14, color: look.color }),
                    ui.text(group.title, { size: 13, weight: "medium", color: "text-chrome", noWrap: true }),
                    small([tally(steps.map(([c]) => c)), group.note].filter(Boolean).join(" · "), { truncate: true, grow: 1, shrink: true }),
                ]),
                group.state === "paused" ? button(view, `pr-pipeline-run-${id}`, "Run on Bitbucket", () => System.OpenExternal(url)) : null,
                ui.iconButton({ key: `pr-pipeline-url-${id}`, icon: "arrow-up-right", size: "small", variant: "ghost", label: `Open ${group.title}`, onPress: view.Handler(() => System.OpenExternal(url)) }),
            ]),
            shown ? ui.col({ w: "full", pl: 22 }, steps.map(([c, i]) => row(c, i))) : null,
        ]);
    }

    function checks(view, dir, e) {
        const d = e.data;
        if (d.checksError) return [small(`Could not read the pipelines: ${d.checksError}`, { color: "status-danger" })];
        if (d.checkList.length === 0) return [small(e.bitbucket ? (d.state === "MERGED" ? "No pipelines for the merge yet" : "No pipelines for this commit") : "No checks")];
        const row = (c, i) => {
            const look = CHECKS[c.state];
            const log = c.state === "failing" && c.job != null ? c.job : null;
            const line = ui.row({ w: "full", h: 28, gap: 8, align: "center" }, [
                ui.icon(look.icon, { size: 14, color: look.color }),
                ui.text(c.name, { size: 13, color: c.state === "skipped" ? "text-weak" : "text-chrome", truncate: true, shrink: true }),
                small(c.detail, { truncate: true, grow: 1, shrink: true, color: "text-weaker" }),
                small(c.state === "skipped" ? "skipped" : c.state === "pending" ? "running" : c.state === "paused" ? "waiting" : took(c.seconds), { tabular: true, noWrap: true }),
                log != null ? button(view, `pr-log-${log}`, e.open[log] ? "Hide log" : "Log", () => toggleLog(dir, e, log)) : null,
                c.url && !c.group ? ui.iconButton({ key: `pr-check-url-${i}`, icon: "arrow-up-right", size: "small", variant: "ghost", label: `Open ${c.name}`, onPress: view.Handler(() => System.OpenExternal(c.url)) }) : null,
            ]);
            if (log == null || !e.open[log]) return ui.col({ key: `pr-check-${i}`, w: "full" }, [line]);
            const l = e.logs[log] || {};
            return ui.col({ key: `pr-check-${i}`, w: "full", gap: 6, pb: 8 }, [
                line,
                l.error ? small(l.error, { color: "status-danger" })
                    : l.text == null ? ui.loader({ size: 14 })
                        : markdown(`pr-log-text-${log}`, fence("", l.text || "(empty)")),
                l.text ? ui.row({}, [button(view, `pr-log-chat-${log}`, "Add to prompt",
                    () => toChat(`The check "${c.name}" fails on PR #${e.number}. End of its log:\n\n${fence("", l.text)}\n`), { variant: "ghost" })]) : null,
            ]);
        };
        const out = [];
        const groups = new Map();
        d.checkList.forEach((c, i) => {
            if (!c.group) {
                out.push(row(c, i));
                return;
            }
            if (!groups.has(c.group.id)) groups.set(c.group.id, []);
            groups.get(c.group.id).push([c, i]);
        });
        for (const [id, steps] of groups) out.push(pipeline(view, e, id, steps, row));
        if (d.hidden.checks > 0) out.push(small(`${d.hidden.checks} more on GitHub`));
        return out;
    }

    function commits(e) {
        const out = e.data.commits.map((c) => ui.row({ key: `pr-commit-${c.oid}`, w: "full", h: 28, gap: 8, align: "center" }, [
            small(c.oid, { mono: true, selectable: true, noWrap: true }),
            ui.text(c.title, { size: 13, color: "text-chrome", truncate: true, grow: 1, shrink: true }),
            small(`${c.author} · ${ago(c.at)}`, { color: "text-weaker", noWrap: true }),
        ]));
        if (e.data.hidden.commits > 0) out.push(small(`${e.data.hidden.commits} older on GitHub`));
        return out;
    }

    function files(e) {
        const f = e.diff;
        if (f && f.error) return message("pr-diff-error", f.error, "status-danger");
        if (!f || !f.doc) return ui.row({ key: "pr-diff-loading", px: 16, py: 16 }, [ui.loader({ size: 16 })]);
        return ui.diffView({ key: `pr-diff-${e.key}-${f.oid}`, diff: f.doc, mode: "unified", list: true, w: "full", grow: 1, minH: 0 });
    }

    function footer(view, dir, e) {
        const d = e.data;
        const busy = Boolean(env.folder(dir).busy);
        const mine = compose && compose.key === e.key ? compose : null;
        if (!mine) {
            const start = (kind) => () => openBox({ key: e.key, target: `${e.key}:${kind}`, kind, oid: d.oid });
            const review = d.state === "OPEN" && !d.mine;
            return ui.row({ key: "pr-foot", w: "full", px: 12, py: 8, gap: 6, wrap: true }, [
                button(view, "pr-comment", "Comment", start("comment")),
                review ? button(view, "pr-approve", "Approve", start("approve")) : null,
                review ? button(view, "pr-changes", "Request changes", start("changes")) : null,
            ]);
        }
        const box = BOX[mine.kind];
        const moved = mine.oid && mine.oid !== d.oid;
        return ui.col({ key: "pr-foot", w: "full", px: 12, py: 8, gap: 6 }, [
            small(mine.where ? `${box.title} on ${mine.where}` : box.title, { truncate: true }),
            moved && mine.kind !== "comment" ? small(e.bitbucket ? "The pull request changed since you opened this. Look at it, then cancel and start again." : "New commits were pushed since you opened this. The review counts for the older one.", { color: "status-warning" }) : null,
            ui.field({ key: "pr-field", editor, multiline: true, w: "full", maxH: 180, placeholder: box.placeholder, label: box.title, readOnly: busy, onSubmit: view.Handler(() => submit(dir, e)) }),
            ui.row({ w: "full", gap: 6, justify: "end" }, [
                button(view, "pr-cancel", "Cancel", () => openBox(null), { variant: "ghost" }),
                button(view, "pr-send", box.send, () => submit(dir, e), { variant: box.variant, disabled: busy || (mine.kind !== "approve" && !editor.Text().trim()) }),
            ]),
        ]);
    }

    function render(view, props) {
        const number = Number(props.instance);
        const dir = props.directory;
        const f = env.folder(dir);
        if (f.state == null) {
            if (!f.loading) task.defer(() => env.refresh(dir));
            return message("pr-wait", "Reading git…");
        }
        const repo = repoOf(dir);
        if (!repo) return message("pr-none", "This folder has no GitHub or Bitbucket remote");
        const e = entry(repo, number);
        // Bitbucket is read once, then with Refresh, and by `poll` while its pipelines run.
        if (!e.loading && (e.bitbucket ? e.loadedAt === 0 : Date.now() - e.loadedAt > STALE_MS)) task.defer(() => load(dir, e));
        const d = e.data;
        if (!d) return e.error && !e.loading
            ? ui.col({ pad: 16, gap: 8, align: "start" }, [small(e.error, { color: "status-danger" }), button(view, "pr-retry", "Retry", () => load(dir, e))])
            : ui.row({ px: 16, py: 16 }, [ui.loader({ size: 16 })]);
        if (e.tab === "files" && (!e.diff || e.diff.oid !== d.oid)) task.defer(() => loadDiff(dir, e));

        const version = `${e.key}:${changed.Version()}:${env.changed.Version()}`;
        const failing = (d.checkList || []).filter((c) => c.state === "failing").length;
        const running = (d.checkList || []).filter((c) => c.state === "pending").length;
        const waiting = (d.checkList || []).filter((c) => c.state === "paused").length;
        const body = e.tab === "files" ? files(e) : view.Memo("pr-content", `${version}:${e.tab}`, () => ui.col(
            { key: `pr-scroll-${e.key}-${e.tab}`, w: "full", grow: 1, minH: 0, scrollY: true, px: 16, py: 12, gap: e.tab === "checks" || e.tab === "commits" ? 2 : 12 },
            e.tab === "conversation" ? conversation(view, dir, e)
                : e.tab === "checks" ? checks(view, dir, e)
                    : e.tab === "commits" ? commits(e)
                        : overview(view, dir, e)));
        return ui.col({ key: "pr-panel", w: "full", h: "full", fill: "bg-base" }, [
            header(view, dir, e),
            ui.row({ key: "pr-tabs-row", w: "full", px: 12 }, [ui.tabs({
                key: "pr-tabs", variant: "underline", size: "small", value: e.tab,
                items: [
                    { id: "overview", label: "Overview" },
                    { id: "conversation", label: "Conversation", badge: d.items.length > 0 ? String(d.items.length) : undefined },
                    d.checkList ? { id: "checks", label: "Checks", badge: failing > 0 ? `${failing} failing` : running > 0 ? `${running} running` : waiting > 0 ? `${waiting} waiting` : undefined } : null,
                    { id: "files", label: "Files", badge: d.files == null ? undefined : String(d.files) },
                    d.commits ? { id: "commits", label: "Commits" } : null,
                ].filter(Boolean),
                onChange: view.Handler((ev) => { e.tab = ev.value; changed.Fire(); }),
            })]),
            ui.divider({ key: "pr-div-top" }),
            body,
            ui.divider({ key: "pr-div-bottom" }),
            footer(view, dir, e),
        ]);
    }

    ctx.AddPanel({
        id: "pr",
        title: "Pull request",
        icon: "pr-open",
        launcher: false,
        wide: true,
        list: (_session, open) => open.filter((id) => /^\d+$/.test(id)).map((id) => ({ instance: id, title: `PR #${id}`, icon: "pr-open" })),
        render,
        onClose: (props) => {
            const repo = repoOf(props.directory);
            const e = repo && prs[keyOf(repo, props.instance)];
            if (!e || !e.diff) return;
            if (e.diff.doc) e.diff.doc.Close();
            e.diff = null;
        },
    });

    // Whether a Bitbucket pull request's pipelines may still change by themselves.
    function moving(d) {
        if (!d || d.state === "CLOSED") return false;
        if ((d.checkList || []).some((c) => c.state === "pending" || c.state === "paused")) return true;
        return d.state === "MERGED" && Date.now() - Date.parse(d.updatedAt) < AFTER_MERGE_MS;
    }

    return {
        repoOf,
        // Those seen merged since the app opened, last first: the lists only have the open ones.
        merged(dir) {
            const repo = repoOf(dir);
            return !repo ? [] : Object.values(prs)
                .filter((e) => e.repo === repo.name && e.bitbucket === repo.bitbucket && e.data && e.data.state === "MERGED")
                .sort((a, b) => b.loadedAt - a.loadedAt).map((e) => e.data);
        },
        // The number of the pull request on screen, or null.
        shown(dir) {
            const s = ctx.GetService("Sessions").Routed();
            const repo = repoOf(dir);
            const e = s && repo && Object.values(prs).find((x) => x.repo === repo.name && x.bitbucket === repo.bitbucket && Layout.PanelState(String(x.number), s.id) === "visible");
            return e ? e.number : null;
        },
        open(number) {
            Layout.OpenPanel("pr", { instance: String(number) });
        },
        // Reads the pull request again when its tab is on screen.
        poll(dir) {
            const s = ctx.GetService("Sessions").Routed();
            const repo = repoOf(dir);
            if (!s || !repo) return;
            for (const e of Object.values(prs)) {
                if (e.bitbucket !== repo.bitbucket || e.repo !== repo.name) continue;
                if (e.bitbucket && !moving(e.data)) continue;
                if (Date.now() - e.loadedAt > STALE_MS * 0.9 && Layout.PanelState(String(e.number), s.id) === "visible") load(dir, e);
            }
        },
    };
};
