# harnxss — Nxssie AI-Hub

Centralized, self-owned configuration for my AI coding tools. This repo is the **single source of
truth**: one canonical `AGENTS.md`, my skills, my commands, and each tool's config live here, and an
installer symlinks them into the **global** config location of every tool. Clone on a new machine,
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
install.sh            idempotent symlink installer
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

## Symlink map

| Source (this repo)              | Target                              |
|---------------------------------|-------------------------------------|
| `agents/AGENTS.md`              | `~/.config/opencode/AGENTS.md`       |
| `agents/AGENTS.md`              | `~/.claude/CLAUDE.md` (Claude has no AGENTS.md) |
| `tools/claude/settings.json`    | `~/.claude/settings.json`            |
| `tools/opencode/opencode.json`  | `~/.config/opencode/opencode.json`   |
| `tools/mise/config.toml`        | `~/.config/mise/config.toml` (if present) |
| `tools/rbw/rbw-agent.service`   | `~/.config/systemd/user/rbw-agent.service` (enabled; if rbw + systemd) |
| `agents/skills/<name>`          | `~/.claude/skills/`, `~/.config/opencode/skill/`, `~/.agents/skills/` |
| `agents/commands/<name>.md`     | `~/.claude/commands/`, `~/.config/opencode/command/` |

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
2. Re-run `sh install.sh`. It symlinks the new resource into every present tool.

## Known caveats
- **Claude `settings.json` is copied, not symlinked** — Claude rewrites its settings at runtime
  (model, effort level, changelog marker), which would clobber the versioned hub file. The
  installer seeds it from the hub on first run; the tool owns the local copy after that.
  Deliberate config changes go into `tools/<tool>/settings.json` and land after deleting the local
  copy (or `.bak.<epoch>` it) and re-running `sh install.sh`.
- **Claude #25367** — a symlinked skill may log a cosmetic "Unknown skill" warning but still runs.
- **OpenCode #18848** — symlinked skills aren't discovered inside a git-worktree sandbox session.
- Env vars must be exported in the shell that **launches** the tool. fish loads `conf.d/*.fish`
  automatically; a GUI launcher that doesn't source fish would leave them empty.
- **Ephemeral (`curl | sh`) installs don't get the `hn` TUI command** — it needs a persistent path
  to run `bun` against, which an ephemeral install deliberately doesn't leave behind.
