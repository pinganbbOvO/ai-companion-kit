#!/usr/bin/env bash
set -euo pipefail

cd -- "$1"
shift

export PATH="$HOME/.local/bin:$PATH"
if ! command -v uv >/dev/null 2>&1; then
  echo "CodeWiki on Windows requires uv installed inside the default WSL distribution." >&2
  exit 1
fi

if command -v cmd.exe >/dev/null 2>&1 && command -v wslpath >/dev/null 2>&1; then
  windows_codex="$(cmd.exe /c where codex.exe 2>/dev/null | tr -d '\r' | head -n 1 || true)"
  if [[ -n "$windows_codex" ]]; then
    codex_target="$(wslpath -u "$windows_codex")"
    bridge_dir="$HOME/.cache/ai-companion-kit/codewiki/bin"
    mkdir -p "$bridge_dir"
    ln -sfn "$codex_target" "$bridge_dir/codex"
    export PATH="$bridge_dir:$PATH"
  fi
fi

export UV_PROJECT_ENVIRONMENT="$HOME/.cache/ai-companion-kit/codewiki/wsl-env"
export PYTHONUTF8=1

exec uv run --project tools/codewiki --locked python tools/codewiki/runner.py "$@"
