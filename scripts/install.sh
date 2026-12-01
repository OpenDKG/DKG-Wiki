#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# One-shot installer for OpenDKG Workspace (DKG-Wiki) on Linux and macOS.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/OpenDKG/DKG-Wiki/main/scripts/install.sh | bash
# Optional env vars:
#   OPENDKG_DIR=./DKG-Wiki   OPENDKG_WORKSPACE="My Team"   OPENDKG_SLUG=my-team
#   OPENDKG_ADMIN=Admin      OPENDKG_PORT=3929             OPENDKG_NO_SERVE=1

set -euo pipefail

REPO_URL="${OPENDKG_REPO_URL:-https://github.com/OpenDKG/DKG-Wiki.git}"
INSTALL_DIR="${OPENDKG_DIR:-$PWD/DKG-Wiki}"
WORKSPACE_NAME="${OPENDKG_WORKSPACE:-My Team}"
WORKSPACE_SLUG="${OPENDKG_SLUG:-my-team}"
ADMIN_NAME="${OPENDKG_ADMIN:-Admin}"
PROJECT_NAME="${OPENDKG_PROJECT:-Core}"
MODULE_NAME="${OPENDKG_MODULE:-Workspace}"
PORT="${OPENDKG_PORT:-3929}"

say() { printf '\033[1;34m[OpenDKG]\033[0m %s\n' "$*"; }
err() { printf '\033[1;31m[OpenDKG Error]\033[0m %s\n' "$*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || err "git is required. Install git and re-run."
command -v node >/dev/null 2>&1 || err "Node.js >= 22.13 is required. Install from https://nodejs.org/"

NODE_VER="$(node -p 'process.versions.node')"
NODE_MAJOR="${NODE_VER%%.*}"
NODE_MINOR="$(echo "$NODE_VER" | cut -d. -f2)"
if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 13 ]; }; then
  err "Node.js >= 22.13.0 is required (found v$NODE_VER)."
fi

if ! command -v pnpm >/dev/null 2>&1; then
  if command -v corepack >/dev/null 2>&1; then
    say "Enabling pnpm via corepack..."
    corepack enable >/dev/null 2>&1 || true
    corepack prepare pnpm@11.21.0 --activate >/dev/null 2>&1 || true
  fi
fi
command -v pnpm >/dev/null 2>&1 || err "pnpm is required. Run: corepack enable (or npm install -g pnpm@11.21.0)"

if [ -d "$INSTALL_DIR/.git" ]; then
  say "Updating existing checkout in $INSTALL_DIR..."
  git -C "$INSTALL_DIR" pull --ff-only origin main
elif [ -e "$INSTALL_DIR" ]; then
  err "Target directory $INSTALL_DIR already exists and is not a git repo. Set OPENDKG_DIR to a different path."
else
  say "Cloning OpenDKG Workspace into $INSTALL_DIR..."
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"

say "Installing dependencies..."
pnpm install --frozen-lockfile || pnpm install

say "Building workspace (API, CLI, and Web UI)..."
pnpm build

DB_PATH="$INSTALL_DIR/opendkg.db"
if [ ! -f "$DB_PATH" ]; then
  say "Initializing local SQLite workspace at $DB_PATH..."
  echo ""
  echo "========================================================================"
  echo "  SAVE YOUR ONE-TIME ACCESS TOKEN (opd_...) PRINTED BELOW!"
  echo "========================================================================"
  pnpm exec tsx apps/cli/src/main.ts setup \
    --database "$DB_PATH" \
    --workspace "$WORKSPACE_NAME" \
    --slug "$WORKSPACE_SLUG" \
    --admin "$ADMIN_NAME" \
    --project "$PROJECT_NAME" \
    --module "$MODULE_NAME"
  echo "========================================================================"
  echo ""
else
  say "Existing database found at $DB_PATH (skipping setup)."
fi

if [ "${OPENDKG_NO_SERVE:-0}" = "1" ]; then
  say "Install complete (OPENDKG_NO_SERVE=1). Start anytime with:"
  echo "  cd \"$INSTALL_DIR\" && pnpm exec tsx apps/cli/src/main.ts serve --database \"$DB_PATH\" --port $PORT"
  exit 0
fi

say "Starting OpenDKG Workspace on http://127.0.0.1:$PORT ..."
exec pnpm exec tsx apps/cli/src/main.ts serve --database "$DB_PATH" --port "$PORT"
