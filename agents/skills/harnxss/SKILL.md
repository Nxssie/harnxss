---
name: harnxss
description: Author and maintain agent resources in the harnxss hub — add/edit skills, commands, modules, or global instructions (AGENTS.md). Use when the user wants to extend or modify their AI tooling.
---

# harnxss

Dogfood skill for authoring resources in `~/Projects/personal/harnxss`.
Every change must end with `hn install` to propagate symlinks into all tools: `hn install
skill/<name>` for one resource, `hn install --all` for everything. `harnxss.toml` declares what goes
where; skills, commands, OpenCode agents and desktop plugins are discovered by folder, so adding one
needs no manifest change. A new kind of resource or a new tool config gets a `[component.*]` entry
there.

## Repo layout (agent layer)

```
agents/
  AGENTS.md          ← global instructions for all tools
  skills/<name>/
    SKILL.md         ← skill definition
  commands/<name>.md ← slash command
  modules/<name>.md  ← stack-specific conventions (referenced from AGENTS.md)
```

## Adding a skill

1. Create `agents/skills/<name>/SKILL.md` with this frontmatter:
   ```markdown
   ---
   name: <name>
   description: "<one-line trigger hint — when should the AI invoke this?>"
   ---
   ```
   Always **double-quote** the description — a `: ` or a leading special char breaks unquoted YAML.
2. Write the skill body: workflow steps, rules, examples. Match the density of existing skills.
3. Run `hn install skill/<name>`.

## Adding a command

1. Create `agents/commands/<name>.md`. Frontmatter optional; the filename is the slash command.
2. Run `hn install command/<name>`.

## Adding or editing a module

1. Create or edit `agents/modules/<name>.md` — stack-specific conventions (e.g. `bun.md`, `spring-boot.md`).
2. If new, add a reference line to `agents/AGENTS.md` so tools load it.
3. Nothing to install: modules are read from the repo.

## Editing global instructions

- Edit `agents/AGENTS.md` directly. Keep it lean and tool-agnostic.
- `AGENTS.md` is seeded (copied once), so propagate an edit by deleting the local copies and running
  `hn install agents-md`.

## Rules

- Skills and AGENTS.md are **tool-agnostic**: no Claude-specific syntax unless unavoidable.
- Never encode project-specific content — harnxss is intentionally agnostic (languages & methodologies only).
- Commit after every logical change using the `commit` skill.
- Never hardcode secrets; reference env vars.
