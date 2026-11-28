#!/usr/bin/env bash
# Re-records the REAL provider responses used as test fixtures (src-tauri/tests/fixtures/).
# Hits the live network, so it is never part of the normal test run.
set -euo pipefail

cd "$(dirname "$0")/.."

cargo test --manifest-path src-tauri/Cargo.toml --target-dir src-tauri/target.nosync \
  --test record_yahoo_fixtures -- --ignored --nocapture
