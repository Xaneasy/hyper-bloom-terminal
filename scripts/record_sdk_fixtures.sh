#!/usr/bin/env bash
# Regenerates sdk/python/tests/fixtures/*.json: the local API's exact responses over the REAL
# recorded Yahoo fixtures. Offline (replays src-tauri/tests/fixtures/yahoo on loopback).
set -euo pipefail

cd "$(dirname "$0")/.."

cargo test --manifest-path src-tauri/Cargo.toml --target-dir src-tauri/target.nosync \
  --test record_sdk_fixtures -- --ignored --nocapture
