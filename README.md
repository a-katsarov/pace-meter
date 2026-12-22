# <img src="docs/pace-meter.svg" width="32" alt=""> Pace Meter for Claude Code

A GNOME Shell extension that shows your Claude Code usage limits in the top panel, and whether you are using them faster than time passes.

- **5-hour and weekly limits** per account, as bars and percentages in the panel and in the menu.
- **Weekly pace.** The weekly bar has a mark for each day of your limit window and a "now" marker. The menu shows how far you are ahead of or behind an even spread over the week (`5% over pace`) and, when ahead, how long you would need to pause to be back on pace (`Idle 8h 25m → on pace at 18:05`).
- **5-hour forecast.** At your recent pace, when you would hit the 5-hour limit (`limit at 16:40 (in 1h 20m)`), or how much you would have used by the time it resets.
- **Several accounts.** Track several Claude Code config folders (`CLAUDE_CONFIG_DIR`). A combined weekly view weights each account by the size of its plan.

![Pace Meter menu](screenshot.png)

## Where the data comes from

1. **The Claude Code status line.** After every reply, Claude Code passes your limits to its status line command. Pace Meter adds a small script there that saves them to `~/.cache/pace-meter`. No requests are made.
2. **Anthropic's server**, only when the status line has nothing fresh, for example when you use Claude Code from an IDE, which does not run the status line. Pace Meter reads the login token Claude Code keeps in `.credentials.json` of the config folder and asks `api.anthropic.com` for your usage, at most once every 15 minutes per account. The token is sent only to `api.anthropic.com`. This is **off by default**: turn on **Fetch Usage Online** in the settings if you use Claude Code from an IDE.

   Anthropic's terms restrict using a subscription login outside Claude Code and automated access to their services. Turning this on is your decision and at your own risk for your account.

## Requirements

- GNOME Shell 46–49
- Claude Code, signed in with a Claude subscription (Pro, Max, Ultra or Team)
- `jq`, for the status line script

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

Your Claude Code status line keeps working without the script. To tidy up, remove the part up to `statusline-tap.sh` from `statusLine.command` in `settings.json`.

## Setup

Open the extension's settings and add each Claude Code config folder you use (`~/.claude` is there by default), with its plan. The plan only matters for the combined weekly view.

That is all. Pace Meter adds its script to the status line of every account by itself: it sets `statusLine` in that folder's `settings.json`. If you already have a status line command, it stays after the script and draws your status line as before. If the extension is removed, the status line keeps working without the script.

Data arrives after the first reply in a Claude Code session started after setup. If you use Claude Code from an IDE, which does not run the status line, turn on **Fetch Usage Online** in the settings.

To manage `settings.json` yourself instead, turn the automatic setup off:

```bash
gsettings --schemadir ~/.local/share/gnome-shell/extensions/pace-meter@a-katsarov.github.io/schemas \
  set org.gnome.shell.extensions.pace-meter setup-status-line false
```

and put `bash ~/.local/share/gnome-shell/extensions/pace-meter@a-katsarov.github.io/statusline-tap.sh` (followed by your own status line command, if any) in `statusLine.command`.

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

- From the status line, data updates when Claude Code refreshes it: when a session starts and after each reply. From the server, at most every 15 minutes. Usage from claude.ai, the desktop app or other computers shows up at the next update. Data older than 30 minutes is shown dimmed.
- The server address is not a documented public API and may change.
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
