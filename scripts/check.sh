#!/usr/bin/env bash
# Full quality gate: frontend, no-mock rule, Rust, and (when present) the Python SDK.
# Stops on the first failing step.
set -euo pipefail

cd "$(dirname "$0")/.."

step() {
  printf '\n==> %s\n' "$*"
}

step "typecheck"
npm run typecheck

step "lint"
npm run lint

step "frontend tests"
npm test

step "frontend build"
npm run build

step "no-mock check"
./scripts/check_no_mock.sh

# Cargo only reads src-tauri/.cargo/config.toml when run from src-tauri/, so pass the
# iCloud-excluded target dir explicitly when running from the repo root.
cargo_target=(--target-dir src-tauri/target.nosync)

step "cargo fmt"
cargo fmt --manifest-path src-tauri/Cargo.toml --check

step "cargo clippy"
cargo clippy --manifest-path src-tauri/Cargo.toml "${cargo_target[@]}" --all-targets -- -D warnings

step "cargo test"
cargo test --manifest-path src-tauri/Cargo.toml "${cargo_target[@]}"

step "python SDK tests"
sdk_python="sdk/python/.venv.nosync/bin/python"
if [[ -x "$sdk_python" ]]; then
  "$sdk_python" -m pytest sdk/python -m "not live"
else
  echo "skip pytest (no SDK venv yet)"
fi

printf '\nAll checks passed.\n'
