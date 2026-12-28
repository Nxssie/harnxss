// What `@` offers for a text, and the note the agent gets with each one: only its id or path.

const MAX_SESSIONS = 8;
const MAX_PROJECTS = 5;
const MAX_UNASKED = 3;
const MAX_NAME = 60;

const oneLine = (text) => String(text || "").replace(/\s+/g, " ").trim();
const cut = (text) => text.length > MAX_NAME ? `${text.slice(0, MAX_NAME - 1).trimEnd()}…` : text;

// The last `parts` of a path, on any system.
const tail = (path, parts) => path.split(/[/\\]+/).filter(Boolean).slice(-parts).join("/") || path;

const titleOf = (s) => cut(oneLine(s.title) || "Untitled session");
const nameOf = (p) => cut(oneLine(p.name) || tail(p.directory, 1));

// Those with every word of `query` in `text(item)`, the ones whose name starts with it first. Keeps
// their order otherwise.
function matching(items, query, name, text, max) {
    const asked = oneLine(query).toLowerCase();
    if (!asked) return items.slice(0, Math.min(max, MAX_UNASKED));
    const terms = asked.split(" ");
    const found = items.filter((i) => terms.every((t) => text(i).toLowerCase().includes(t)));
    const first = found.filter((i) => name(i).toLowerCase().startsWith(asked));
    return [...first, ...found.filter((i) => !first.includes(i))].slice(0, max);
}

function matchingSessions(sessions, query) {
    return matching(sessions, query, titleOf, (s) => `${oneLine(s.title)} ${tail(s.directory, 1)}`, MAX_SESSIONS);
}

function matchingProjects(projects, query) {
    return matching(projects, query, nameOf, (p) => `${nameOf(p)} ${tail(p.directory, 2)}`, MAX_PROJECTS);
}

// The title or name is already in the prompt's text.
const sessionNote = (s) => `OpenCode session ${s.id}`;

// Its path, as its id is a hash that says nothing to the agent.
const projectNote = (p) => `Project ${p.directory}`;

module.exports = { titleOf, nameOf, tail, matchingSessions, matchingProjects, sessionNote, projectNote };
