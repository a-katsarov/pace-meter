# <img src="docs/pace-meter.svg" width="32" alt=""> Pace Meter for Claude Code

A GNOME Shell extension that shows your Claude Code usage limits in the top panel, and whether you are using them faster than time passes.

- **5-hour and weekly limits** per account, as bars and percentages in the panel and in the menu.
- **Weekly pace.** The weekly bar has a mark for each day of your limit window and a "now" marker. The menu shows how far you are ahead of or behind an even spread over the week (`5% over pace`) and, when ahead, how long you would need to pause to be back on pace (`Idle 8h 25m → on pace at 18:05`).
- **5-hour forecast.** At your recent pace, when you would hit the 5-hour limit (`limit at 16:40 (in 1h 20m)`), or how much you would have used by the time it resets.
- **Several accounts.** Track several Claude Code config folders (`CLAUDE_CONFIG_DIR`). A combined weekly view weights each account by the size of its plan.

![Pace Meter menu](screenshot.png)

## Privacy

Pace Meter only reads the limits that Claude Code itself passes to its [status line](https://code.claude.com/docs/en/statusline). It never reads your credentials and makes no network requests. All data stays in `~/.cache/pace-meter`.

## Requirements

- GNOME Shell 46–49
- Claude Code in a terminal, signed in with a Claude subscription (Claude Code includes the rate limits in the status line data for Pro, Max and Ultra subscribers)
- `jq`

## Installation

### From a release (zip)

1. Download `pace-meter@a-katsarov.github.io.shell-extension.zip` from the [latest release](https://github.com/a-katsarov/pace-meter/releases/latest).
2. Install it:

   ```bash
   gnome-extensions install --force pace-meter@a-katsarov.github.io.shell-extension.zip
   ```

3. Log out and back in (on Wayland, GNOME Shell only loads new extensions at login; on X11, Alt+F2 `r` is enough).
4. Enable it:

   ```bash
   gnome-extensions enable pace-meter@a-katsarov.github.io
   ```

### From source

Needs `git` and `make`; `gnome-extensions` comes with GNOME Shell.

```bash
git clone https://github.com/a-katsarov/pace-meter.git
cd pace-meter
make install
```

Then log out and back in, and enable it as above.

### Updating

Install the new zip (or run `git pull && make install`) the same way, then log out and back in. Your settings are kept.

### Uninstalling

```bash
gnome-extensions uninstall pace-meter@a-katsarov.github.io
rm -rf ~/.cache/pace-meter
```

Also remove `statusline-tap.sh` from the `statusLine` command in your Claude Code `settings.json`.

## Setup

### 1. Connect the status line

In `settings.json` of each Claude Code config folder (`~/.claude/settings.json` by default), set the status line command to the script that comes with the extension:

```json
"statusLine": {
  "type": "command",
  "command": "bash ~/.local/share/gnome-shell/extensions/pace-meter@a-katsarov.github.io/statusline-tap.sh"
}
```

Already have a status line command? Put it after the script. It receives the same input and draws your status line as before:

```json
"command": "bash ~/.local/share/gnome-shell/extensions/pace-meter@a-katsarov.github.io/statusline-tap.sh bash ~/.claude/my-statusline.sh"
```

The settings window shows the exact command with a copy button.

### 2. Add your accounts and plans

Open the extension's settings. Add each Claude Code config folder you use and set its plan. The plan only matters for the combined weekly view.

## How the numbers are computed

- **Weekly pace.** The weekly window is 7 days long and ends at its reset time, so the elapsed share of the week is known. Pace is your weekly usage minus that share: 81% used with 76% of the week gone is `5% over pace`. The day marks start at the window's own start, not at midnight.
- **Back on pace.** If you stop now, the elapsed share keeps growing by 1/168 of the week per hour. The menu shows when it catches up with your usage. In the combined view this also accounts for accounts whose week resets before that.
- **5-hour forecast.** Based on your usage over the last 5–30 minutes. Until there are two readings that far apart, it uses the average since the window started.
- **Combined weekly view.** Usage and elapsed time of each account, weighted by the plan's weekly limit relative to Pro, as published on [claude.com/pricing](https://claude.com/pricing) in December 2026:

  | Plan | Weight |
  |---|---|
  | Pro | 1 |
  | Max | 5 |
  | Ultra | 10 |
  | Team Standard | 1 (published as "more usage than Pro", no multiple) |
  | Team Premium | 5 (published as 5x a Standard seat) |

## Limitations

- The data updates only when Claude Code refreshes its status line: when a session starts and after each reply. Usage from claude.ai, the desktop app or other computers shows up at the next refresh. Data older than 30 minutes is shown dimmed.
- If you use Claude Code only through an IDE integration that does not run the status line command, no data arrives.
- Plan weights are estimates based on published plan descriptions, not exact limits.

## Panel icon

The top bar shows a half star joined to a half gauge by default. You can choose any other image in the settings.

## Releasing

For maintainers. Needs the [GitHub CLI](https://cli.github.com/) (`gh`), signed in.

1. Raise `version` in `metadata.json` (a whole number) and commit.
2. Run `make release`. It builds the zip, creates the tag `v<version>` and a GitHub release, and attaches the zip to it.

## Credits

Pace Meter started as a fork of [Claude Code Usage](https://github.com/Haletran/claude-usage-extension) by Baptiste-Pasquier, Haletran and contributors, released under the MIT License (see [LICENSE-MIT](LICENSE-MIT)).

## License

Copyright © 2026 Anton Katsarov

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. See [LICENSE](LICENSE).

---

Not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic, PBC.
