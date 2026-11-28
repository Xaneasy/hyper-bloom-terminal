#!/usr/bin/env bash
# Enforces the "no mock data, ever" rule: app code must not reference test
# fixtures or obvious fake data. Tests (any __tests__ dir) are allowed to.
set -euo pipefail

cd "$(dirname "$0")/.."

app_dirs=()
[[ -d src ]] && app_dirs+=(src)
[[ -d src-tauri/src ]] && app_dirs+=(src-tauri/src)

if [[ ${#app_dirs[@]} -eq 0 ]]; then
  echo "no-mock check: no app code directories found" >&2
  exit 1
fi

pattern='fixtures/|tests/fixtures|mockData|fakeData|sampleData|dummyData|lorem ipsum'

# grep exits 1 for "no match" and 2+ for real errors; only the latter should abort.
set +e
matches="$(grep -rnEi --exclude-dir=__tests__ -e "$pattern" "${app_dirs[@]}")"
status=$?
set -e

if [[ $status -gt 1 ]]; then
  echo "no-mock check: grep failed (exit $status)" >&2
  exit "$status"
fi

if [[ -n "$matches" ]]; then
  echo "no-mock check: FAILED. App code references fixtures or fake data:" >&2
  echo "$matches" >&2
  exit 1
fi

echo "no-mock check: OK"
