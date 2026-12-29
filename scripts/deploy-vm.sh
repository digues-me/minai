#!/usr/bin/env bash
set -euo pipefail

# Canonical deploy script for minai -> Lima VM "minai" (/home/marc.guest/minai).
# Never use ad-hoc tar/cp/scp (macOS resource forks leave ._* and missing --delete leaves stale *.orig files).
#
# Usage:
#   scripts/deploy-vm.sh [--dry-run] [--install] [--skip-tests] [--allow-dirty]

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VM_NAME="${MINAI_VM_NAME:-minai}"
REMOTE_DIR="${MINAI_REMOTE_DIR:-/home/marc.guest/minai}"

DRY_RUN=0
RUN_INSTALL=0
SKIP_TESTS=0
ALLOW_DIRTY=0

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --install) RUN_INSTALL=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    *)
      echo "Unknown flag: $arg" >&2
      echo "Usage: $0 [--dry-run] [--install] [--skip-tests] [--allow-dirty]" >&2
      exit 2
      ;;
  esac
done

cd "$REPO_DIR"

if [[ "$ALLOW_DIRTY" -eq 0 ]]; then
  if [[ -n "$(git status --porcelain)" ]]; then
    echo "Refusing to deploy from a dirty working tree. Commit/push first (or pass --allow-dirty)." >&2
    git status --short >&2
    exit 1
  fi
fi

COMMIT_SHA="$(git rev-parse --short HEAD)"
FULL_SHA="$(git rev-parse HEAD)"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
DEPLOYED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

if [[ "$SKIP_TESTS" -eq 0 ]]; then
  echo "==> Running typecheck and tests..."
  npm run typecheck
  npm test
fi

RSYNC_SSH="limactl shell $VM_NAME --"
RSYNC_COMMON=(
  -az
  --delete
  --exclude '._*'
  --exclude '.DS_Store'
  --exclude '*.orig'
  --exclude '*.rej'
)

if [[ "$DRY_RUN" -eq 1 ]]; then
  RSYNC_COMMON+=(--dry-run --itemize-changes)
fi

# Sync only code/config directories with --delete; never touch data/, .env, node_modules/, backups/, or VM scripts/.
echo "==> Syncing commit $COMMIT_SHA ($BRANCH) to $VM_NAME:$REMOTE_DIR..."
export COPYFILE_DISABLE=1

sync_dir() {
  local rel="$1"
  if [[ -d "$REPO_DIR/$rel" ]]; then
    tar --no-xattrs --exclude='._*' --exclude='.DS_Store' --exclude='*.orig' --exclude='*.rej' -cf - -C "$REPO_DIR" "$rel" \
      | limactl shell "$VM_NAME" -- bash -lc "
          set -euo pipefail
          tmp=\$(mktemp -d /tmp/minai-deploy-XXXXXX)
          trap 'rm -rf \"\$tmp\"' EXIT
          tar -xf - -C \"\$tmp\"
          rsync -a --delete --exclude='._*' --exclude='*.orig' \"\$tmp/$rel/\" \"$REMOTE_DIR/$rel/\"
        "
  fi
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Would sync src/, templates/, vendor/, rules.md, package.json, package-lock.json, tsconfig.json"
  echo "[dry-run] Would write $REMOTE_DIR/.deployed-commit for $COMMIT_SHA ($BRANCH)"
  echo "[dry-run] Would restart minai.service on $VM_NAME"
  exit 0
fi

sync_dir "src"
sync_dir "templates"
sync_dir "vendor"

tar --no-xattrs --exclude='._*' --exclude='.DS_Store' -cf - -C "$REPO_DIR" \
  rules.md package.json package-lock.json tsconfig.json \
  | limactl shell "$VM_NAME" -- tar -xf - -C "$REMOTE_DIR"

limactl shell "$VM_NAME" -- bash -lc "
  set -euo pipefail
  rm -f \"$REMOTE_DIR\"/._* \"$REMOTE_DIR\"/src/._* \"$REMOTE_DIR\"/src/*.orig
  cat > \"$REMOTE_DIR/.deployed-commit\" <<'JSON'
{
  \"commit\": \"$COMMIT_SHA\",
  \"fullCommit\": \"$FULL_SHA\",
  \"branch\": \"$BRANCH\",
  \"deployedAt\": \"$DEPLOYED_AT\"
}
JSON
"

if [[ "$RUN_INSTALL" -eq 1 ]]; then
  echo "==> Installing production dependencies on VM..."
  limactl shell "$VM_NAME" -- bash -lc "cd \"$REMOTE_DIR\" && npm ci --omit=dev"
fi

echo "==> Restarting minai.service on $VM_NAME..."
limactl shell "$VM_NAME" -- bash -lc '
  set -euo pipefail
  systemctl --user restart minai.service
  sleep 2
  systemctl --user is-active minai.service
  journalctl --user -u minai.service -n 6 --no-pager
'

echo "==> Deployed $COMMIT_SHA ($BRANCH) at $DEPLOYED_AT"
