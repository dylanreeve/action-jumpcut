#!/bin/bash
# jumpcut - launcher for macOS/Linux.
# Runs the Node.js entry point with the same arguments.
# Usage:
#   ./jumpcut.sh <proxy-video> [timeline.xml] [options]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$SCRIPT_DIR/bin/jumpcut.mjs" "$@"
