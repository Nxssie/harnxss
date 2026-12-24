# harnxss — Nxssie AI-Hub

Centralized, self-owned configuration for my AI coding tools. This repo is the **single source of
truth**: one canonical `AGENTS.md`, my skills, my commands, and each tool's config live here, and
`hn` (a small CLI in `cli/`) symlinks them into the **global** config location of every tool, all
at once or one component at a time. Clone on a new machine,
run the installer, and Claude Code / OpenCode / Codex are all configured identically.

> Philosophy: one versioned repo holds the real files; the symlinks point *out* into
> `~/.claude`, `~/.config/opencode`, `~/.agents`. Fully self-owned — no third-party
> skill manager. **Agnostic by design**: encodes my languages and methodologies, never the content
> or explicit stack of any specific project.

## Layout

```
agents/AGENTS.md      ★ canonical practices (the lingua franca; lean, tool-agnostic)
agents/skills/        first-party skills (SKILL.md)
agents/commands/      first-party slash-commands
agents/modules/       per-stack convention references (opt-in)
profile/              languages & methodologies — skills.yaml (machine) + PROFILE.md (human)
tools/<tool>/         each tool's config, with secrets externalized
shell/secrets.fish.example   template for real env-var secrets
harnxss.toml          ★ every installable component and where it goes
cli/                  hn, the installer CLI (Blood)
install.sh            bootstrap: gets the repo and hn, then `hn install --all`
```

## Install

```sh
sh install.sh
```

On a machine without a local clone (e.g. a work laptop), bootstrap and install in one line — this
clones to a throwaway temp dir, **copies** the resources in (no symlinks, no lasting repo), and
deletes the temp clone when it's done:

```sh
curl -fsSL https://raw.githubusercontent.com/Nxssie/harnxss/main/install.sh | sh
```

Name components to install only those:

```sh
curl -fsSL https://raw.githubusercontent.com/Nxssie/harnxss/main/install.sh | sh -s -- git-pr git-pr-server
```

To bootstrap a *persistent* clone instead (symlinked, like a manual `git clone` + `./install.sh`),
set `HARNXSS_DIR`:

```sh
HARNXSS_DIR=~/code/harnxss sh -c "$(curl -fsSL https://raw.githubusercontent.com/Nxssie/harnxss/main/install.sh)"
```

Then set your secrets and reload the shell:

```sh
cp shell/secrets.fish.example ~/.config/fish/conf.d/secrets.fish
# edit the file, put in your real keys
exec fish
```

The installer only touches tools that are present, backs up any existing real file to
`<file>.bak.<epoch>`, and is safe to re-run.

`hn` comes from the latest GitHub release (`hn-v*` tags, built by `.github/workflows/hn-release.yml`).
With [Blood](https://github.com/anomalyco/blood) installed and a persistent clone, `install.sh`
builds it from `cli/` instead. It lands in `~/.local/bin/hn`.

## hn

```sh
hn list                      # every component and where it stands (alias: ls)
hn install git-pr            # one component, by name...
hn install skill/teach       # ...or by id...
hn install skill config      # ...or a whole group
hn install --all             # everything (what install.sh runs)
hn remove opencode-agent     # removes links into the repo; local copies need --force
hn install --dry-run --all   # show what would change
```

`hn` reads the repo at `$HARNXSS_DIR`, else the clone around the current directory, else the one it
last installed from. Components are declared in `harnxss.toml`: a `[component.KEY]` with `source` is
one component; one with `each = "agents/skills/*"` becomes one component per entry (`skill/commit`,
...). New skills, commands, agents and plugins are picked up without touching the manifest.

Output uses blood-lang.org's palette (truecolor, 256-color fallback) on a terminal; `NO_COLOR`
turns it off and `FORCE_COLOR` forces it.

## What goes where

`harnxss.toml` is the map. In short: skills go to `~/.claude/skills/`, `~/.config/opencode/skill/`
and `~/.agents/skills/`; commands to `~/.claude/commands/` and `~/.config/opencode/command/`;
OpenCode agents to `~/.config/opencode/agents/`; desktop plugins to every
`~/.local/share/rune-opencode*/plugins/`; `AGENTS.md` is seeded as `~/.config/opencode/AGENTS.md` and
`~/.claude/CLAUDE.md`; plus tool configs, fish files and the `ssh-agent` / `rbw-agent` user units.

Only individual files/subdirs are linked — never the whole `~/.claude/` dir (it also holds runtime
state and credentials).

## Why `AGENTS.md` is the single file
- **OpenCode** reads `AGENTS.md` natively (global + per-project).
- **Claude Code** reads `CLAUDE.md` only, so its global file is a symlink → `AGENTS.md`.

## Secrets
Real credentials never live in this repo. Configs reference env vars, and the real values live
only in `~/.config/fish/conf.d/secrets.fish` (gitignored, auto-sourced by fish).

## Adding a skill / command
1. Create `agents/skills/<name>/SKILL.md` (YAML frontmatter: `name`, `description` + markdown body)
   or `agents/commands/<name>.md`.
2. Run `hn install skill/<name>` (or `hn install --all`). It symlinks the new resource into every
   present tool.

## Known caveats
- **Claude `settings.json` is copied, not symlinked** — Claude rewrites its settings at runtime
  (model, effort level, changelog marker), which would clobber the versioned hub file. The
  installer seeds it from the hub on first run; the tool owns the local copy after that.
  Deliberate config changes go into `tools/<tool>/settings.json` and land after deleting the local
  copy (or `.bak.<epoch>` it) and re-running `hn install claude-settings`.
- **Claude #25367** — a symlinked skill may log a cosmetic "Unknown skill" warning but still runs.
- **OpenCode #18848** — symlinked skills aren't discovered inside a git-worktree sandbox session.
- Env vars must be exported in the shell that **launches** the tool. fish loads `conf.d/*.fish`
  automatically; a GUI launcher that doesn't source fish would leave them empty.
- **Ephemeral (`curl | sh`) installs don't keep `hn`** — it runs from the temp dir and goes with it,
  since an ephemeral install deliberately leaves nothing behind.
