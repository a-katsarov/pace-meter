#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# SPDX-FileCopyrightText: 2026 Anton Katsarov <anton@katsarov.org>
#
# Status line tap for the Pace Meter GNOME Shell extension.
#
# Claude Code passes a JSON object to its status line command on stdin; for
# Pro, Max and Ultra subscribers it includes rate_limits (the 5-hour and
# 7-day windows). This script saves that object to a file the extension
# watches. Nothing is sent anywhere and no credentials are read.
#
# Usage in settings.json of each Claude Code config folder:
#   "statusLine": {"type": "command",
#     "command": "bash ~/.local/share/gnome-shell/extensions/pace-meter@a-katsarov.github.io/statusline-tap.sh [your status line command …]"}
# If a command follows the script, it gets the same input and draws the
# status line as before. Requires jq.

input=$(cat)

limits=$(printf '%s' "$input" | jq -c '.rate_limits // empty' 2>/dev/null)
if [ -n "$limits" ]; then
    dir=${CLAUDE_CONFIG_DIR:-$HOME/.claude}
    dir=${dir/#\~/$HOME}
    dir=${dir%/}
    # Same folder as LIVE_DIR in extension.js
    out="${XDG_CACHE_HOME:-$HOME/.cache}/pace-meter/live"
    # Same file name as dataFileName() in extension.js: /[^\w.-]+/g → '_'
    name=$(printf '%s' "$dir" | LC_ALL=C sed -E 's/[^A-Za-z0-9_.-]+/_/g')
    if mkdir -p -m 700 "$out" && tmp=$(mktemp "$out/.$name.XXXXXX"); then
        if jq -nc --arg path "$dir" --argjson limits "$limits" \
            '{path: $path, updatedAt: (now * 1000 | floor), rate_limits: $limits}' > "$tmp"; then
            mv -f "$tmp" "$out/$name.json"
        else
            rm -f "$tmp"
        fi
    fi
fi

if [ $# -gt 0 ]; then
    printf '%s' "$input" | "$@"
fi
