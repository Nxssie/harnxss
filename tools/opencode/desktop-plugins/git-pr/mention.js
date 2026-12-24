// Pull requests in the prompt's `@` menu: which match, and the note the agent gets with one.

const MAX = 10;
const MAX_UNASKED = 5;
const MAX_BODY = 4000;
const MAX_THREADS = 15;
const MAX_COMMENT = 800;

const cut = (text, max) => text.length > max ? `${text.slice(0, max)}…` : text;

// By number from its start, or by every word in the title or branch. Numbers go first.
function matching(prs, query) {
    const text = query.trim().replace(/^#/, "").toLowerCase();
    if (!text) return prs.slice(0, MAX_UNASKED);
    const terms = text.split(/\s+/);
    const byNumber = prs.filter((p) => String(p.number).startsWith(text));
    const byText = prs.filter((p) => !byNumber.includes(p) && terms.every((t) => `${p.title} ${p.head}`.toLowerCase().includes(t)));
    return [...byNumber, ...byText].slice(0, MAX);
}

// `repo`: { name, bitbucket }. `d`: what the panel read of it, or null.
function noteOf(repo, pr, d) {
    const out = [
        `Pull request #${pr.number} of ${repo.name} on ${repo.bitbucket ? "Bitbucket" : "GitHub"}: ${pr.title}`,
        `Branches: ${pr.head} into ${pr.base}${pr.draft ? " (draft)" : ""}`,
        pr.url,
        repo.bitbucket ? "Read more of it with the Atlassian MCP server's Bitbucket operations." : `Read more of it with \`gh pr view ${pr.number} --repo ${repo.name}\` and \`gh pr diff\`.`,
    ];
    if (!d) return out.join("\n");
    if (d.body) out.push("", "Description:", cut(d.body, MAX_BODY));
    const open = d.items.filter((i) => i.kind === "thread" && !i.resolved);
    if (open.length > 0) {
        out.push("", `Unresolved conversations (${open.length}):`);
        for (const t of open.slice(0, MAX_THREADS)) {
            out.push(`- ${t.path ? `${t.path}${t.line ? `:${t.line}` : ""}` : "General"}`);
            for (const c of t.comments) out.push(`  ${c.author}: ${cut(c.body, MAX_COMMENT).replace(/\n/g, "\n  ")}`);
        }
        if (open.length > MAX_THREADS) out.push(`- and ${open.length - MAX_THREADS} more`);
    }
    const failing = (d.checkList || []).filter((c) => c.state === "failing");
    if (failing.length > 0) out.push("", `Failing checks: ${failing.map((c) => c.group ? `${c.name} (${c.group.title})` : c.name).join(", ")}`);
    return out.join("\n");
}

module.exports = { matching, noteOf };
