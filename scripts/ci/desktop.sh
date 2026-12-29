#!/usr/bin/env bash
set -euo pipefail
task=${1:?expected a desktop check}
shift
case "$task" in
  linux-build) exec scripts/build/linux/build.sh "$@" ;;
  linux-smoke) exec node scripts/build/linux/smoke.mjs "$@" ;;
  macos-ux) exec node tools/checks/ux-invariants.mjs "$@" ;;
  invariants) exec node tools/checks/invariants.test.mjs "$@" ;;
  keyboard) exec cargo test --locked -p gpui_macos --test question_keeps_keyboard "$@" ;;
  *) echo "Unknown desktop check: $task" >&2; exit 64 ;;
esac
