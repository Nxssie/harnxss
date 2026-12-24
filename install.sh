#!/usr/bin/env sh
# install.sh — harnxss bootstrap
#
# Gets the repo and the `hn` CLI (cli/, written in Blood), then runs `hn install` (`--all`, or the components given). What gets
# installed where lives in harnxss.toml; `hn` does the work and can install single components
# later (`hn list`, `hn install git-pr`, `hn remove skill/teach`).
#
# Usage:
#   sh install.sh                                       # from an existing local clone: symlinks
#   curl -fsSL https://raw.githubusercontent.com/Nxssie/harnxss/main/install.sh | sh
#                                                         # bootstraps into a throwaway temp dir,
#                                                         # COPIES resources in (no lasting repo,
#                                                         # nothing left behind, hn included).
#                                                         # Good for a work/borrowed machine.
#   curl -fsSL .../install.sh | sh -s -- git-pr git-pr-server
#                                                         # the same, only those components
#   HARNXSS_DIR=~/code/harnxss sh -c "$(curl -fsSL ...)"
#                                                         # bootstraps a persistent clone at that
#                                                         # path instead and symlinks into it, same
#                                                         # as a manual git clone + ./install.sh
#
# hn comes from the latest GitHub release (hn-v* tags). With Blood installed and a persistent
# clone, it is built from cli/ instead, falling back to the release if the build fails.
set -eu

# Arguments are hn selectors (a component id, name or group); without any, everything.
for arg in "$@"; do
  case "$arg" in
    -*) echo "unknown arg: $arg" >&2; exit 2 ;;
  esac
done
[ $# -gt 0 ] || set -- --all

have() { command -v "$1" >/dev/null 2>&1; }

# ── Locate or bootstrap the repo ──────────────────────────────────────────
GITHUB_SSH="git@github.com:Nxssie/harnxss.git"
GITHUB_HTTPS="https://github.com/Nxssie/harnxss.git"
RELEASES="https://github.com/Nxssie/harnxss/releases/latest/download"

script_dir=""
if [ -f "$0" ]; then
  script_dir="$(cd "$(dirname "$0")" && pwd)"
fi

EPHEMERAL=false

clone_harnxss() {
  dest="$1"
  echo "bootstrapping into: $dest"
  mkdir -p "$(dirname "$dest")"
  for url in "$GITHUB_SSH" "$GITHUB_HTTPS"; do
    echo "  trying $url"
    if git clone --quiet --depth 1 "$url" "$dest" 2>/dev/null; then
      return 0
    fi
    rm -rf "$dest"
  done
  echo "error: could not clone harnxss from GitHub" >&2
  exit 1
}

if [ -n "$script_dir" ] && [ -d "$script_dir/.git" ]; then
  HARNXSS="$script_dir"
elif [ -n "${HARNXSS_DIR:-}" ]; then
  HARNXSS="$HARNXSS_DIR"
  if [ -d "$HARNXSS/.git" ]; then
    echo "updating existing clone: $HARNXSS"
    git -C "$HARNXSS" pull --ff-only
  else
    clone_harnxss "$HARNXSS"
  fi
  echo
else
  EPHEMERAL=true
  workdir="$(mktemp -d "${TMPDIR:-/tmp}/harnxss.XXXXXX")"
  trap 'rm -rf "$workdir"' EXIT
  clone_harnxss "$workdir/repo"
  HARNXSS="$workdir/repo"
  echo "ephemeral install: copying resources in, no repo or symlinks will be left behind"
  echo
fi

# ── Get hn ───────────────────────────────────────────────────────────────────
if $EPHEMERAL; then
  bindir="$(dirname "$HARNXSS")/bin"   # inside the temp dir, deleted on exit
else
  bindir="$HOME/.local/bin"
fi
mkdir -p "$bindir"
hn="$bindir/hn"

build_hn() {
  blood=""
  if have blood; then blood="$(command -v blood)"
  elif [ -x "$HOME/.blood/bin/blood" ]; then blood="$HOME/.blood/bin/blood"
  fi
  [ -n "$blood" ] || return 1
  echo "building hn with $blood"
  (cd "$HARNXSS/cli" && "$blood" pkg fetch >/dev/null && "$blood" build -o "$hn.new") || return 1
  mv "$hn.new" "$hn"
}

download_hn() {
  case "$(uname -sm)" in
    "Linux x86_64")  host=linux-x86_64 ;;
    "Linux aarch64") host=linux-arm64 ;;
    "Darwin arm64")  host=macos-arm64 ;;
    *) echo "error: no prebuilt hn for $(uname -sm); install Blood and re-run from a clone" >&2; return 1 ;;
  esac
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/hn.XXXXXX")"
  echo "downloading hn-$host"
  if ! curl -fsSL "$RELEASES/hn-$host" -o "$tmp/hn-$host" ||
     ! curl -fsSL "$RELEASES/SHA256SUMS.txt" -o "$tmp/SHA256SUMS.txt"; then
    rm -rf "$tmp"; echo "error: could not download hn from $RELEASES" >&2; return 1
  fi
  if ! (cd "$tmp" && grep "  hn-$host\$" SHA256SUMS.txt > want.sha256 &&
        if have sha256sum; then sha256sum -c want.sha256 >/dev/null; else shasum -a 256 -c want.sha256 >/dev/null; fi); then
    rm -rf "$tmp"; echo "error: hn-$host failed its checksum" >&2; return 1
  fi
  chmod +x "$tmp/hn-$host"
  mv "$tmp/hn-$host" "$hn"
  rm -rf "$tmp"
}

if $EPHEMERAL || ! build_hn; then
  download_hn || exit 1
fi
echo "  ok      $hn"

# The Bun TUI that hn replaces left a fish function named hn, which would shadow the binary.
old_fn="$HOME/.config/fish/functions/hn.fish"
if [ -f "$old_fn" ] && grep -q "tools/tui" "$old_fn"; then
  rm -f "$old_fn"
  echo "  remove  $old_fn (old TUI wrapper)"
fi
echo

# ── Install ──────────────────────────────────────────────────────────────────
if $EPHEMERAL; then
  HARNXSS_DIR="$HARNXSS" "$hn" install "$@" --copy
  echo
  echo "Done (ephemeral). Resources were copied in, nothing left on disk. Restart your AI tools (and 'exec fish') to pick up changes."
else
  HARNXSS_DIR="$HARNXSS" "$hn" install "$@"
  echo
  case ":$PATH:" in
    *":$bindir:"*) ;;
    *) echo "note: $bindir is not on PATH; add it to run hn" ;;
  esac
  echo "Done. Restart your AI tools (and 'exec fish') to pick up changes. 'hn list' shows what is installed."
fi
