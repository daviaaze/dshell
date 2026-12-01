#!/usr/bin/env bash
# Guard: no synchronous subprocess calls on the shared GLib main loop.
cd "$(dirname "$0")/.." || exit 1
pattern='GLib\.spawn_sync|spawn_command_line_sync|\.communicate_utf8\(|Process\.(exec|execv|pkexec)\('
if grep -rnE "$pattern" packages apps \
    --include='*.ts' --include='*.tsx' --include='*.js' \
    --exclude-dir=node_modules --exclude-dir=__tests__ \
    --exclude=process.ts; then
    echo "check-main-loop: synchronous subprocess call found (use Process.execAsyncv)" >&2
    exit 1
fi
