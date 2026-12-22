// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Baptiste-Pasquier (original "Claude Code Usage" extension, MIT)
// SPDX-FileCopyrightText: 2026 Anton Katsarov <anton@katsarov.org>
//
// Pace Meter for Claude Code. Not affiliated with or endorsed by Anthropic.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Soup from 'gi://Soup';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// This file deliberately avoids GObject.registerClass and relative imports,
// so the module can be reloaded from Looking Glass (import with ?r=…)
// without logging out. Registering a GType twice fails with
// "Type name … is already registered".

// Two data sources:
//  1. statusline-tap.sh: Claude Code passes the limits to its status line
//     command, the script writes them to LIVE_DIR, and the extension watches
//     that folder. Costs no request. The path is the same as in statusline-tap.sh.
//  2. Anthropic's server, only when the status line has no fresh data (e.g.
//     Claude Code is used from an IDE, which does not run the status line).
//     It reads the OAuth token Claude Code keeps in .credentials.json and asks
//     API_URL, at most once per API_MIN_INTERVAL_MS per account; after a 429
//     it waits as long as the server says. Off by default: Anthropic's terms
//     restrict automated use of subscription logins, so the user turns it on.
const DATA_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'pace-meter']);
const LIVE_DIR = GLib.build_filenamev([DATA_DIR, 'live']);
const STATE_DIR = GLib.build_filenamev([DATA_DIR, 'state']);
const API_URL = 'https://api.anthropic.com/api/oauth/usage';
const API_MIN_INTERVAL_MS = 15 * 60 * 1000;
const MANUAL_MIN_INTERVAL_MS = 60 * 1000;   // the refresh button
const STALE_AFTER_MS = 30 * 60 * 1000;      // older data is shown dimmed
const PANEL_BAR_WIDTH = 40; // = width of .claude-panel-progress-bg in stylesheet.css
// The "now" marker is taller than the bar and sticks out above and below it.
// The upward offset is set here, not with a negative margin in CSS: Clutter
// overflows on that (y = 2^32) and the menu is not drawn at all.
const PANEL_MARKER = {width: 2, offsetY: -1}; // = .claude-panel-progress-marker (6px)
const MENU_MARKER = {width: 2, offsetY: -2};  // = .claude-progress-marker (12px)
const USAGE_CLASSES = ['usage-low', 'usage-medium', 'usage-high', 'usage-critical'];
const PACE_CLASSES = ['claude-pace-over', 'claude-pace-under', 'claude-pace-even'];
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const PACE_TOLERANCE = 1; // a gap under 1 percentage point = "on pace"
const CATCH_UP_STEP_MS = 5 * 60 * 1000; // precision of "Idle … → on pace"
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
const FORECAST_MIN_ELAPSED_MS = 10 * 60 * 1000; // before that the pace is too noisy
// The 5-hour pace comes from the latest reading and an earlier one that is
// at least 5 and at most 30 minutes older. The status line updates after every
// reply; the history keeps at most one reading per minute.
const RECENT_MIN_MS = 5 * 60 * 1000;
const RECENT_MAX_MS = 30 * 60 * 1000;
const HISTORY_STEP_MS = 60 * 1000;
const HISTORY_MAX = 40;

// Plans and their weekly limit relative to Pro (the weight when combining
// accounts), per claude.com/pricing (December 2026): Max = 5x, Ultra = 10x weekly.
// Team: a Standard seat is "more usage than Pro" with no multiple, Premium is
// 5x Standard; we count them as Pro and Max. The same list is in prefs.js.
const PLANS = {
    'pro': {label: 'Pro', weight: 1},
    'max': {label: 'Max', weight: 5},
    'ultra': {label: 'Ultra', weight: 10},
    'team-standard': {label: 'Team Standard', weight: 1},
    'team-premium': {label: 'Team Premium', weight: 5},
};

function planOf(id) {
    return PLANS[id] ?? PLANS.pro;
}

// "Ultra · 10x", "Max · 5x", "Pro"
function planLabel({label, weight}) {
    return weight > 1 ? `${label} · ${weight}x` : label;
}

function expandPath(path) {
    if (path === '~')
        return GLib.get_home_dir();
    if (path.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), path.slice(2)]);
    return path;
}

function folderName(path) {
    const base = GLib.path_get_basename(path.replace(/\/+$/, ''));
    return base.replace(/^\.+/, '') || base;
}

// The status line command Pace Meter sets up: our tap script, then the user's
// own status line command, if any. The wrapper keeps the user's status line
// working if the tap script is gone (extension uninstalled): then it runs only
// the user's command.
const TAP_WRAPPER = `bash -c '[ -f "$0" ] && exec bash "$0" "$@"; [ $# -eq 0 ] || exec "$@"'`;

function shellQuote(text) {
    return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

// The user's own status line command: everything after a statusline-tap.sh
// token (ours or an older one), or the whole command if there is none.
function userStatusLineCommand(command) {
    const match = /(?:^|\s)'?[^\s']*statusline-tap\.sh'?(?=\s|$)/.exec(command);
    return (match ? command.slice(match.index + match[0].length) : command).trim();
}

// Makes sure settings.json in a Claude Code config folder runs our tap script
// in its status line. Keeps the rest of the file and the user's own status line
// command. Returns what it did, for the log.
function setUpStatusLine(dir, tapPath) {
    if (!GLib.file_test(dir, GLib.FileTest.IS_DIR))
        return 'no such folder';
    const path = GLib.build_filenamev([dir, 'settings.json']);
    let settings = {};
    try {
        const [, contents] = GLib.file_get_contents(path);
        settings = JSON.parse(new TextDecoder('utf-8').decode(contents));
    } catch (e) {
        if (!(e instanceof GLib.Error && e.matches(GLib.FileError, GLib.FileError.NOENT)))
            return `left alone, cannot read it: ${e.message}`;
    }
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings))
        return 'left alone, not a JSON object';
    const current = settings.statusLine;
    if (current && current.type && current.type !== 'command')
        return `left alone, status line type is ${current.type}`;
    const own = current?.command ? userStatusLineCommand(String(current.command)) : '';
    const command = [TAP_WRAPPER, shellQuote(tapPath), own].filter(Boolean).join(' ');
    if (current?.command === command)
        return 'already set up';
    settings.statusLine = {...current, type: 'command', command};
    GLib.file_set_contents(path, `${JSON.stringify(settings, null, 2)}\n`);
    return 'set up';
}

// Name of the live file for a config folder. statusline-tap.sh uses the same rule.
function dataFileName(dir) {
    return `${dir.replace(/[^\w.-]+/g, '_')}.json`;
}

// Elapsed share of the weekly window (0..1). The window ends at resets_at and
// is 7 days long. No reset time → null.
function weekElapsed(window, now) {
    if (!window?.resets_at)
        return null;
    const resetsAt = Date.parse(window.resets_at);
    if (isNaN(resetsAt))
        return null;
    return Math.min(1, Math.max(0, 1 - (resetsAt - now) / WEEK_MS));
}

function weekDayText(elapsed) {
    const day = Math.min(7, Math.floor(elapsed * 7) + 1);
    return `Now: day ${day} of 7 (${Math.round(elapsed * 100)}%)`;
}

// shares: [{weight, usage (0..100), resetsAt (ms)}]. Weighted usage and elapsed
// time (in %) at time t, assuming no usage from now on. After a reset an
// account starts a new week at 0%.
function paceAt(shares, t) {
    let total = 0, usage = 0, elapsed = 0;
    for (const share of shares) {
        let resetsAt = share.resetsAt;
        let used = share.usage;
        if (t >= resetsAt) {
            used = 0;
            resetsAt += Math.ceil((t - resetsAt + 1) / WEEK_MS) * WEEK_MS;
        }
        total += share.weight;
        usage += share.weight * used;
        elapsed += share.weight * Math.min(1, Math.max(0, 1 - (resetsAt - t) / WEEK_MS)) * 100;
    }
    return {usage: usage / total, elapsed: elapsed / total};
}

// How many ms of idling until elapsed time catches up with usage.
// null when not ahead of pace. After a week at most, everything has reset.
function catchUpMs(shares, now) {
    const current = paceAt(shares, now);
    if (current.usage - current.elapsed < PACE_TOLERANCE)
        return null;
    for (let dt = CATCH_UP_STEP_MS; dt < WEEK_MS; dt += CATCH_UP_STEP_MS) {
        const pace = paceAt(shares, now + dt);
        if (pace.usage <= pace.elapsed)
            return dt;
    }
    return WEEK_MS;
}

// 45m, 8h 25m, 1d 4h
function formatDuration(ms) {
    const minutes = Math.round(ms / 60000);
    if (minutes < 60)
        return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24)
        return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
    const days = Math.floor(hours / 24);
    return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

// The latest reading and an earlier one for the pace: [{t, usage, resetsAt}] (ms, %).
// The earlier one is at least RECENT_MIN_MS and at most RECENT_MAX_MS older,
// from the same window. null if there is none.
function recentPair(history, resetsAt) {
    const same = (history ?? []).filter(h => Math.abs(h.resetsAt - resetsAt) < 60000);
    const last = same[same.length - 1];
    if (!last)
        return null;
    for (let i = same.length - 2; i >= 0; i--) {
        const dt = last.t - same[i].t;
        if (dt >= RECENT_MIN_MS)
            return dt <= RECENT_MAX_MS ? {prev: same[i], last} : null;
    }
    return null;
}

function limitForecast(limitAt, resetsAt, atReset, basis, now) {
    if (limitAt < resetsAt) {
        return {
            text: limitAt <= now
                ? `At this pace (${basis}): at the limit now`
                : `At this pace (${basis}): limit at ${formatTime(new Date(limitAt))} (in ${formatDuration(limitAt - now)})`,
            warning: true,
        };
    }
    return {text: `At this pace (${basis}): ~${Math.round(atReset)}% by reset`, warning: false};
}

// Forecast for the 5-hour limit. The pace is the usage between two recent
// readings (5–30 minutes apart, see recentPair), so it reflects the current
// speed. Until there are two such readings: the average pace since the window
// started (resets_at − 5 h). {text, warning}, or null if there is nothing to forecast.
function fiveHourForecast(window, now, history) {
    const resetsAt = window?.resets_at ? Date.parse(window.resets_at) : NaN;
    const usage = percentOf(window);
    if (isNaN(resetsAt) || usage >= 100)
        return null;
    const pair = recentPair(history, resetsAt);
    if (pair) {
        const {prev, last} = pair;
        const basis = `last ${Math.round((last.t - prev.t) / 60000)} min`;
        const perMs = (last.usage - prev.usage) / (last.t - prev.t);
        if (perMs <= 0)
            return {text: `No new usage in the ${basis}`, warning: false};
        return limitForecast(last.t + (100 - last.usage) / perMs, resetsAt,
            last.usage + perMs * (resetsAt - last.t), basis, now);
    }
    const startsAt = resetsAt - FIVE_HOUR_MS;
    const elapsedMs = Math.min(FIVE_HOUR_MS, now - startsAt);
    if (usage <= 0 || elapsedMs < FORECAST_MIN_ELAPSED_MS)
        return null;
    const perMs = usage / elapsedMs;
    return limitForecast(now + (100 - usage) / perMs, resetsAt, usage + perMs * (resetsAt - now),
        `since ${formatTime(new Date(startsAt))}`, now);
}

function catchUpText(ms, now) {
    const at = new Date(now + ms);
    const sameDay = at.toDateString() === new Date(now).toDateString();
    return `Idle ${formatDuration(ms)} → on pace at ${sameDay ? formatTime(at) : formatDateTime(at)}`;
}

function readAccountConfigs(settings) {
    const accounts = settings.get_value('accounts').deepUnpack()
        .map(([name, path, plan]) => ({name: name.trim(), path: path.trim(), plan}))
        .filter(account => account.path !== '');

    if (accounts.length === 0)
        accounts.push({name: '', path: GLib.getenv('CLAUDE_CONFIG_DIR') ?? '~/.claude', plan: 'pro'});

    return accounts;
}

function clampPercent(value) {
    return Math.min(100, Math.max(0, value));
}

// The percentage of one window. The status line gives fractions (23.5); the
// server gives a rounded value (utilization: 81) and an exact one
// (utilization_precise: 80.5). The rounded one is off by up to 0.5 points,
// which is ~50 minutes in "Idle … → on pace" for the week.
function percentOf(window) {
    return window?.utilization_precise ?? window?.utilization ?? 0;
}

function usageClass(usage) {
    if (usage >= 90)
        return 'usage-critical';
    if (usage >= 70)
        return 'usage-high';
    if (usage >= 40)
        return 'usage-medium';
    return 'usage-low';
}

function formatTime(date) {
    const h = String(date.getHours()).padStart(2, '0');
    const m = String(date.getMinutes()).padStart(2, '0');
    return `${h}:${m}`;
}

// The status line gives {used_percentage, resets_at in seconds}.
function fromStatusline(window) {
    if (!window)
        return null;
    let resetsAt = window.resets_at ?? null;
    if (typeof resetsAt === 'number')
        resetsAt = new Date(resetsAt < 1e12 ? resetsAt * 1000 : resetsAt).toISOString();
    return {utilization: window.used_percentage ?? 0, resets_at: resetsAt};
}

// Reset time has passed: the limit is cleared, even without new data.
function currentWindow(window, now) {
    if (window?.resets_at && Date.parse(window.resets_at) <= now)
        return {utilization: 0, resets_at: null};
    return window;
}

function formatDateTime(d) {
    if (isNaN(d))
        return '—';
    const day = String(d.getDate()).padStart(2, '0');
    const mon = String(d.getMonth() + 1).padStart(2, '0');
    return `${day}.${mon} ${formatTime(d)}`;
}

// One limit in the menu: title, percentage, bar and reset time.
class UsageMeter {
    constructor(title) {
        this.actor = new St.BoxLayout({
            style_class: 'claude-usage-section',
            vertical: true,
        });

        const header = new St.BoxLayout({vertical: false});
        header.add_child(new St.Label({
            text: title,
            style_class: 'claude-section-title',
        }));
        this._percent = new St.Label({
            text: '...',
            style_class: 'claude-percent-label',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
        });
        header.add_child(this._percent);
        this.actor.add_child(header);

        this._bg = new St.Widget({
            style_class: 'claude-progress-bg',
            x_expand: true,
        });
        this._bar = new St.Widget({style_class: 'claude-progress-bar usage-low'});
        this._bg.add_child(this._bar);
        // Day marks on the week: 6 lines, one at every 1/7 of the window.
        this._dayTicks = [];
        for (let day = 1; day < 7; day++) {
            const tick = new St.Widget({style_class: 'claude-progress-tick', visible: false});
            this._bg.add_child(tick);
            this._dayTicks.push(tick);
        }
        // "Now" marker: how far the week has got. Above the bar so it stays visible.
        this._marker = new St.Widget({style_class: 'claude-progress-marker', visible: false});
        this._bg.add_child(this._marker);
        this._bg.connect('notify::allocation', () => this._syncBar());
        this.actor.add_child(this._bg);

        this._paceRow = new St.BoxLayout({vertical: false, visible: false});
        this._now = new St.Label({style_class: 'claude-reset-label'});
        this._paceRow.add_child(this._now);
        this._pace = new St.Label({
            style_class: 'claude-pace-label',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
        });
        this._paceRow.add_child(this._pace);
        this.actor.add_child(this._paceRow);

        // Extra line: "Idle … → on pace" or the 5-hour limit forecast.
        this._note = new St.Label({style_class: 'claude-note-label', visible: false});
        this.actor.add_child(this._note);

        this._reset = new St.Label({style_class: 'claude-reset-label'});
        this.actor.add_child(this._reset);
    }

    // elapsed: elapsed share of the week 0..1, or null (no marker, day marks or pace).
    // note: extra line under the bar, or null; noteWarning colours it.
    update(window, {elapsed = null, nowText = '', note = null, noteWarning = false} = {}) {
        this._usage = percentOf(window);
        this._elapsed = elapsed;
        this._percent.set_text(`${this._usage.toFixed(1)}%`);
        this._reset.visible = Boolean(window.resets_at);
        if (window.resets_at)
            this._reset.set_text(`Resets: ${formatDateTime(new Date(window.resets_at))}`);
        this._note.visible = Boolean(note);
        if (note)
            this._note.set_text(note);
        if (noteWarning)
            this._note.add_style_class_name('claude-note-warning');
        else
            this._note.remove_style_class_name('claude-note-warning');
        this._updatePace(nowText);
        this._syncBar();
    }

    // Usage against an even spread: with 38% of the week gone and 43% used,
    // we are 5 percentage points ahead.
    _updatePace(nowText) {
        this._paceRow.visible = this._elapsed !== null;
        if (this._elapsed === null)
            return;
        this._now.set_text(nowText);
        const diff = this._usage - this._elapsed * 100;
        let text, styleClass;
        if (Math.abs(diff) < PACE_TOLERANCE) {
            text = 'on pace';
            styleClass = 'claude-pace-even';
        } else if (diff > 0) {
            text = `${Math.round(diff)}% over pace`;
            styleClass = 'claude-pace-over';
        } else {
            text = `${Math.round(-diff)}% under pace`;
            styleClass = 'claude-pace-under';
        }
        this._pace.set_text(text);
        PACE_CLASSES.forEach(name => this._pace.remove_style_class_name(name));
        this._pace.add_style_class_name(styleClass);
    }

    _syncBar() {
        if (this._usage === undefined)
            return;
        const bgWidth = this._bg.get_allocation_box().get_width();
        if (bgWidth <= 0)
            return;
        this._bar.set_width(Math.round((clampPercent(this._usage) / 100) * bgWidth));
        USAGE_CLASSES.forEach(name => this._bar.remove_style_class_name(name));
        this._bar.add_style_class_name(usageClass(this._usage));
        this._dayTicks.forEach((tick, index) => {
            tick.visible = this._elapsed !== null;
            tick.set_position(Math.round(((index + 1) / 7) * bgWidth), 0);
        });
        placeMarker(this._marker, this._elapsed, bgWidth, MENU_MARKER);
    }
}

// The marker is centred on its position but stays within the bar.
function placeMarker(marker, elapsed, bgWidth, {width, offsetY}) {
    marker.visible = elapsed !== null;
    if (elapsed === null)
        return;
    const x = Math.round(elapsed * bgWidth - width / 2);
    marker.set_position(Math.min(bgWidth - width, Math.max(0, x)), offsetY);
}

// Combined weekly usage of all accounts, weighted by plan size. Elapsed time
// is weighted too: the accounts reset at different times.
class CombinedSection {
    constructor() {
        this.menuItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });

        const box = new St.BoxLayout({
            style_class: 'claude-account-section',
            vertical: true,
            x_expand: true,
        });

        const header = new St.BoxLayout({vertical: false});
        header.add_child(new St.Label({
            text: 'Combined',
            style_class: 'claude-account-name',
        }));
        this._weightsLabel = new St.Label({
            style_class: 'claude-account-plan',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._weightsLabel);
        box.add_child(header);

        this._meter = new UsageMeter('7-Day Usage');
        box.add_child(this._meter.actor);

        this.menuItem.add_child(box);
    }

    // shares: [{name, weight, usage, resetsAt}]. Returns false if there is nothing to combine.
    update(shares, now) {
        if (shares.length < 2)
            return false;
        const {usage, elapsed} = paceAt(shares, now);
        const catchUp = catchUpMs(shares, now);
        this._weightsLabel.set_text(shares.map(s => `${s.name} ×${s.weight}`).join(' · '));
        this._meter.update({utilization: usage, resets_at: null}, {
            elapsed: elapsed / 100,
            nowText: `Now: ${Math.round(elapsed)}% of week (weighted)`,
            note: catchUp === null ? null : catchUpText(catchUp, now),
        });
        return true;
    }
}

// One account = one Claude Code config folder (CLAUDE_CONFIG_DIR).
// It owns its group in the panel and its section in the menu.
//
// Data comes from the live file that statusline-tap.sh writes on every status
// line update in Claude Code, or from the server when that has nothing fresh
// (see the top of the file). The latest data, the 5-hour history (for the
// pace) and the request counters are kept in STATE_DIR, so after a screen lock
// (GNOME disables the extension) we show them instead of asking again.
class Account {
    constructor(config, {getSession, serverEnabled, onChange}) {
        this._config = config;
        this._getSession = getSession;
        this._serverEnabled = serverEnabled;
        this._onChange = onChange;
        this._dir = expandPath(config.path);
        this._plan = planOf(config.plan);
        this._credentialsPath = GLib.build_filenamev([this._dir, '.credentials.json']);
        this._livePath = GLib.build_filenamev([LIVE_DIR, dataFileName(this._dir)]);
        this._statePath = GLib.build_filenamev([STATE_DIR, dataFileName(this._dir)]);
        this._cancellable = new Gio.Cancellable();
        this._reading = false;
        this._loaded = false;    // the first refresh has finished

        this._usage = null;      // {five_hour, seven_day} or null
        this._updatedAt = 0;     // when the data was taken (ms)
        this._history = [];      // 5-hour readings for the pace: [{t, usage, resetsAt}]
        this._error = null;      // {short, detail} or null
        this._lastRequestAt = 0; // last server request (ms), successful or not
        this._backoffUntil = 0;  // no server requests until then, after a 429 (ms)
        this._rejectedToken = null;
        this._awaitingToken = false;

        this._buildPanel();
        this._buildMenuItem();
        this._loadState();
        this._render();
        this._watchLive();
        this._watchCredentials();
    }

    get name() {
        return this._config.name || folderName(this._dir);
    }

    _buildPanel() {
        this.panelActor = new St.BoxLayout({
            style_class: 'claude-panel-account',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._barsBox = new St.BoxLayout({
            style_class: 'claude-panel-bars-box',
            vertical: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._fiveHourPanelBar = this._addPanelBar(false);
        this._sevenDayPanelBar = this._addPanelBar(true);
        this.panelActor.add_child(this._barsBox);

        this._label = new St.Label({
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'claude-usage-label',
        });
        this.panelActor.add_child(this._label);
    }

    _addPanelBar(withMarker) {
        const bg = new St.Widget({style_class: 'claude-panel-progress-bg'});
        const bar = new St.Widget({style_class: 'claude-panel-progress-bar'});
        bar.set_width(0);
        bg.add_child(bar);
        let marker = null;
        if (withMarker) {
            marker = new St.Widget({style_class: 'claude-panel-progress-marker', visible: false});
            bg.add_child(marker);
        }
        this._barsBox.add_child(bg);
        return {bg, bar, marker};
    }

    _buildMenuItem() {
        this.menuItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });

        const box = new St.BoxLayout({
            style_class: 'claude-account-section',
            vertical: true,
            x_expand: true,
        });

        const header = new St.BoxLayout({vertical: false});
        header.add_child(new St.Label({
            text: this.name,
            style_class: 'claude-account-name',
        }));
        header.add_child(new St.Label({
            text: planLabel(this._plan),
            style_class: 'claude-account-plan',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        box.add_child(header);

        this._fiveHourMeter = new UsageMeter('5-Hour Usage');
        this._sevenDayMeter = new UsageMeter('7-Day Usage');
        box.add_child(this._fiveHourMeter.actor);
        box.add_child(this._sevenDayMeter.actor);

        this._statusLabel = new St.Label({style_class: 'claude-status-label'});
        this._statusLabel.clutter_text.line_wrap = true;
        box.add_child(this._statusLabel);

        this._updatedLabel = new St.Label({style_class: 'claude-updated-label'});
        this._updatedLabel.clutter_text.line_wrap = true;
        box.add_child(this._updatedLabel);

        this.menuItem.add_child(box);
    }

    applyDisplayMode(mode) {
        this._barsBox.visible = mode !== 'text';
        this._label.visible = mode !== 'bar';
        this._label.set_style(mode === 'both' ? 'margin-left: 6px;' : 'margin-left: 0;');
    }

    // Draws the panel and the menu from the state: data (fresh or stale) or the lack of it.
    _render() {
        const usage = this._usage;
        const now = Date.now();

        // Plans without a 5-hour limit (e.g. Ultra) have no five_hour.
        // Then only the weekly line is left, in the panel and in the menu.
        // Without any data we also show one line, not two empty ones.
        const windows = [
            {window: currentWindow(usage?.five_hour, now), meter: this._fiveHourMeter, panelBar: this._fiveHourPanelBar, weekly: false},
            {window: currentWindow(usage?.seven_day, now), meter: this._sevenDayMeter, panelBar: this._sevenDayPanelBar, weekly: true},
        ];

        const parts = [];
        for (const {window, meter, panelBar, weekly} of windows) {
            meter.actor.visible = Boolean(window);
            panelBar.bg.visible = Boolean(window);
            if (!window) {
                panelBar.bar.set_width(0);
                if (panelBar.marker)
                    panelBar.marker.visible = false;
                continue;
            }
            const value = percentOf(window);
            if (weekly) {
                const elapsed = weekElapsed(window, now);
                const catchUp = elapsed === null ? null : catchUpMs(
                    [{weight: 1, usage: value, resetsAt: Date.parse(window.resets_at)}], now);
                meter.update(window, {
                    elapsed,
                    nowText: elapsed === null ? '' : weekDayText(elapsed),
                    note: catchUp === null ? null : catchUpText(catchUp, now),
                });
                if (panelBar.marker)
                    placeMarker(panelBar.marker, elapsed, PANEL_BAR_WIDTH, PANEL_MARKER);
            } else {
                const forecast = fiveHourForecast(window, now, this._history);
                meter.update(window, {note: forecast?.text, noteWarning: forecast?.warning});
            }
            panelBar.bar.set_width(Math.round((clampPercent(value) / 100) * PANEL_BAR_WIDTH));
            parts.push(`${Math.round(value)}%`);
        }
        if (!usage)
            this._sevenDayPanelBar.bg.show();

        if (usage)
            this._label.set_text(parts.join('/') || '—');
        else
            this._label.set_text(this._error?.short ?? (this._loaded ? '—' : '...'));

        const stale = usage && (this._error || now - this._updatedAt > STALE_AFTER_MS);
        if (stale)
            this.panelActor.add_style_class_name('claude-stale');
        else
            this.panelActor.remove_style_class_name('claude-stale');

        let statusText = this._error?.detail ?? null;
        if (!statusText && usage && parts.length === 0)
            statusText = 'No usage limits reported';
        this._statusLabel.visible = Boolean(statusText);
        if (statusText)
            this._statusLabel.set_text(statusText);

        let updatedText = null;
        if (!usage && !this._error) {
            if (!this._loaded || this._reading)
                updatedText = 'Loading…';
            else if (now < this._backoffUntil)
                updatedText = `Waiting for data, next try at ${formatTime(new Date(this._backoffUntil))}`;
            else if (this._serverEnabled())
                updatedText = `No data yet. It arrives after the first reply in a Claude Code session started from now on with ${this._config.path}.`;
            else
                updatedText = `No data yet. It arrives after the first reply in a Claude Code session started from now on with ${this._config.path}. Using Claude Code from an IDE? Turn on "Ask Anthropic's Server" in Settings.`;
        } else if (stale) {
            updatedText = `Last updated ${formatDateTime(new Date(this._updatedAt))}`;
        }
        this._updatedLabel.visible = Boolean(updatedText);
        if (updatedText)
            this._updatedLabel.set_text(updatedText);

        this._onChange?.();
    }

    // This account's weekly share for the combined view: {name, weight, usage, resetsAt}
    // or null. Without a reset time (a reset window with no new data yet) we
    // assume the new week starts now.
    weeklyShare(now) {
        if (!this._usage)
            return null;
        const window = currentWindow(this._usage.seven_day, now);
        if (!window)
            return null;
        return {
            name: this.name,
            weight: this._plan.weight,
            usage: percentOf(window),
            resetsAt: window.resets_at ? Date.parse(window.resets_at) : now + WEEK_MS,
        };
    }

    _loadState() {
        try {
            const [, contents] = GLib.file_get_contents(this._statePath);
            const state = JSON.parse(new TextDecoder('utf-8').decode(contents));
            if (state.path !== this._dir)
                return;
            if (Array.isArray(state.fiveHourHistory)) {
                this._history = state.fiveHourHistory.filter(h => h &&
                    Number.isFinite(h.t) && Number.isFinite(h.usage) && Number.isFinite(h.resetsAt));
            }
            this._lastRequestAt = state.lastRequestAt ?? 0;
            this._backoffUntil = state.backoffUntil ?? 0;
            if (state.usage && Number.isFinite(state.updatedAt)) {
                this._usage = {
                    five_hour: state.usage.five_hour ?? null,
                    seven_day: state.usage.seven_day ?? null,
                };
                this._updatedAt = state.updatedAt;
            }
        } catch (e) {
            if (!(e instanceof GLib.Error && e.matches(GLib.FileError, GLib.FileError.NOENT)))
                console.warn(`Pace Meter: Ignoring state ${this._statePath}: ${e.message}`);
        }
    }

    _saveState() {
        const json = JSON.stringify({
            path: this._dir,
            usage: this._usage,
            updatedAt: this._updatedAt,
            fiveHourHistory: this._history,
            lastRequestAt: this._lastRequestAt,
            backoffUntil: this._backoffUntil,
        });
        GLib.mkdir_with_parents(STATE_DIR, 0o700);
        // No cancellable: the write must finish even if the extension is
        // disabled right after it (screen lock).
        Gio.File.new_for_path(this._statePath).replace_contents_bytes_async(
            new GLib.Bytes(new TextEncoder().encode(json)),
            null,
            false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
            null,
            (file, result) => {
                try {
                    file.replace_contents_finish(result);
                } catch (e) {
                    console.warn(`Pace Meter: Failed to write state ${this._statePath}: ${e.message}`);
                }
            });
    }

    // statusline-tap.sh writes a temporary file and renames it over the live file.
    // We watch the folder to also catch the file being created for the first time.
    _watchLive() {
        const liveName = GLib.path_get_basename(this._livePath);
        try {
            GLib.mkdir_with_parents(LIVE_DIR, 0o700);
            this._liveMonitor = Gio.File.new_for_path(LIVE_DIR)
                .monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        } catch (e) {
            console.warn(`Pace Meter: Cannot watch ${LIVE_DIR}: ${e.message}`);
            return;
        }
        this._liveMonitor.connect('changed', (_monitor, file, otherFile) => {
            if (this._destroyed)
                return;
            if (file?.get_basename() !== liveName && otherFile?.get_basename() !== liveName)
                return;
            if (this._liveChangedId)
                GLib.source_remove(this._liveChangedId);
            this._liveChangedId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                this._liveChangedId = 0;
                this.refresh();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    // Claude Code writes a new token to .credentials.json when it renews it.
    // While we wait for a login, refresh right after that write.
    _watchCredentials() {
        try {
            this._credentialsMonitor = Gio.File.new_for_path(this._credentialsPath)
                .monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
        } catch (e) {
            console.warn(`Pace Meter: Cannot watch ${this._credentialsPath}: ${e.message}`);
            return;
        }
        this._credentialsMonitor.connect('changed', () => {
            if (!this._awaitingToken || this._destroyed)
                return;
            if (this._credentialsChangedId)
                GLib.source_remove(this._credentialsChangedId);
            this._credentialsChangedId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                this._credentialsChangedId = 0;
                this.refresh(true);
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    // Re-reads the live file, asks the server if that has nothing fresh, and
    // redraws. The timer also calls it to update everything that depends on
    // the time (pace, forecasts, a passed reset). force: the refresh button.
    refresh(force = false) {
        if (this._reading || this._destroyed)
            return;
        this._reading = true;
        this._readLive(() => {
            if (!this._serverEnabled()) {
                this._error = null;
                this._finishRefresh();
            } else if (this._needsServer(force)) {
                this._refreshFromServer();
            } else {
                this._finishRefresh();
            }
        });
    }

    _finishRefresh() {
        this._reading = false;
        this._loaded = true;
        this._render();
    }

    // Ask the server only when the data is old and the counters allow it.
    _needsServer(force) {
        const now = Date.now();
        const minInterval = force ? MANUAL_MIN_INTERVAL_MS : API_MIN_INTERVAL_MS;
        if (this._usage && now - this._updatedAt < minInterval)
            return false;
        if (now < this._backoffUntil)
            return false;
        return now - this._lastRequestAt >= minInterval;
    }

    _refreshFromServer() {
        Gio.File.new_for_path(this._credentialsPath).load_contents_async(this._cancellable, (source, result) => {
            if (this._destroyed)
                return;
            let oauth;
            try {
                const [, contents] = source.load_contents_finish(result);
                oauth = JSON.parse(new TextDecoder('utf-8').decode(contents)).claudeAiOauth;
            } catch (e) {
                this._setAuthError(`No Claude Code login in ${this._config.path}. ${this._loginHint()}`);
                return;
            }
            const token = oauth?.accessToken;
            if (!token) {
                this._setAuthError(`No Claude Code login in ${this._config.path}. ${this._loginHint()}`);
                return;
            }
            // Do not send an expired or already rejected token. Wait for Claude
            // Code to renew it: _watchCredentials catches that right away.
            if ((oauth.expiresAt && Date.now() >= oauth.expiresAt) || token === this._rejectedToken) {
                this._setAuthError(`Login expired. ${this._loginHint()}`);
                return;
            }
            this._fetchUsage(token);
        });
    }

    _loginHint() {
        return this._dir === expandPath('~/.claude')
            ? 'Run: claude'
            : `Run: CLAUDE_CONFIG_DIR=${this._config.path} claude`;
    }

    _fetchUsage(token) {
        this._lastRequestAt = Date.now();
        this._saveState();

        const message = Soup.Message.new('GET', API_URL);
        message.request_headers.append('Authorization', `Bearer ${token}`);
        message.request_headers.append('anthropic-beta', 'oauth-2025-04-20');

        this._getSession().send_and_read_async(message, GLib.PRIORITY_DEFAULT, this._cancellable, (session, result) => {
            if (this._destroyed)
                return;
            let bytes;
            try {
                bytes = session.send_and_read_finish(result);
            } catch (e) {
                if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    return;
                console.warn(`Pace Meter: Usage request for ${this._dir} failed: ${e.message}`);
                this._setError('Error', e.message);
                return;
            }

            const status = message.status_code;
            if (status === 401) {
                this._rejectedToken = token;
                this._setAuthError(`Login expired. ${this._loginHint()}`);
                return;
            }
            // Not an error for the user: keep showing the latest data and wait
            // as long as the server says, but at least API_MIN_INTERVAL_MS.
            if (status === 429) {
                const retryAfter = parseInt(message.response_headers.get_one('retry-after') ?? '', 10);
                const waitMs = Number.isFinite(retryAfter) ? retryAfter * 1000 : 0;
                this._backoffUntil = Date.now() + Math.max(waitMs, API_MIN_INTERVAL_MS);
                this._saveState();
                this._finishRefresh();
                return;
            }
            if (status !== 200) {
                this._setError('Error', `HTTP ${status}`);
                return;
            }

            let data;
            try {
                data = JSON.parse(new TextDecoder('utf-8').decode(bytes.get_data()));
            } catch (e) {
                this._setError('Error', 'Invalid response from the server');
                return;
            }
            this._setUsage(data, Date.now());
            this._finishRefresh();
        });
    }

    _setAuthError(detail) {
        this._awaitingToken = true;
        this._setError('Login', detail);
    }

    // The latest data stays on screen (dimmed); the reason is in the menu.
    _setError(short, detail) {
        this._error = {short, detail};
        this._finishRefresh();
    }

    // Reads the live file and takes the data if it is newer than what we have.
    _readLive(done) {
        Gio.File.new_for_path(this._livePath).load_contents_async(this._cancellable, (source, result) => {
            if (this._destroyed)
                return;
            try {
                const [, contents] = source.load_contents_finish(result);
                const live = JSON.parse(new TextDecoder('utf-8').decode(contents));
                const limits = live.rate_limits;
                if (live.path === this._dir && live.updatedAt > this._updatedAt &&
                    (limits?.five_hour || limits?.seven_day)) {
                    this._setUsage({
                        five_hour: fromStatusline(limits.five_hour),
                        seven_day: fromStatusline(limits.seven_day),
                    }, live.updatedAt);
                }
            } catch (e) {
                if (!(e instanceof GLib.Error && (
                    e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) ||
                    e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))))
                    console.warn(`Pace Meter: Ignoring ${this._livePath}: ${e.message}`);
            }
            done();
        });
    }

    // Adds the current 5-hour reading to the history. Keeps only readings from
    // the same window and the last 5 hours, one per minute: a reading less than
    // a minute after the second-to-last one replaces the last one.
    _record() {
        const window = this._usage?.five_hour;
        const resetsAt = window?.resets_at ? Date.parse(window.resets_at) : NaN;
        if (isNaN(resetsAt) || !this._updatedAt)
            return false;
        const t = this._updatedAt;
        let history = this._history.filter(h =>
            Math.abs(h.resetsAt - resetsAt) < 60000 && h.t < t && t - h.t < FIVE_HOUR_MS);
        if (history.length >= 2 && t - history[history.length - 2].t < HISTORY_STEP_MS)
            history = history.slice(0, -1);
        this._history = history.concat([{t, usage: percentOf(window), resetsAt}]).slice(-HISTORY_MAX);
        return true;
    }

    _setUsage(data, updatedAt) {
        this._usage = {
            five_hour: data.five_hour ?? null,
            seven_day: data.seven_day ?? null,
        };
        this._updatedAt = updatedAt;
        this._error = null;
        this._awaitingToken = false;
        this._record();
        this._saveState();
    }

    destroy() {
        this._destroyed = true;
        this._cancellable.cancel();
        this._liveMonitor?.cancel();
        this._credentialsMonitor?.cancel();
        if (this._liveChangedId)
            GLib.source_remove(this._liveChangedId);
        if (this._credentialsChangedId)
            GLib.source_remove(this._credentialsChangedId);
        this.panelActor.destroy();
        this.menuItem.destroy();
    }
}

class UsageIndicator {
    constructor(extension) {
        this._settings = extension.getSettings();
        this._openPreferences = () => extension.openPreferences();
        this._session = new Soup.Session();
        this._accounts = [];

        this.button = new PanelMenu.Button(0.0, 'Pace Meter for Claude Code');

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});

        this._defaultIconPath = GLib.build_filenamev([extension.path, 'pace-meter-symbolic.svg']);
        this._tapPath = GLib.build_filenamev([extension.path, 'statusline-tap.sh']);
        this._icon = new St.Icon({style_class: 'system-status-icon claude-icon'});
        box.add_child(this._icon);

        this._panelAccountsBox = new St.BoxLayout({
            style_class: 'claude-panel-accounts',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._panelAccountsBox);

        this.button.add_child(box);

        this._accountsSection = new PopupMenu.PopupMenuSection();
        this.button.menu.addMenuItem(this._accountsSection);

        this._combinedSection = new PopupMenu.PopupMenuSection();
        this._combinedSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._combined = new CombinedSection();
        this._combinedSection.addMenuItem(this._combined.menuItem);
        this.button.menu.addMenuItem(this._combinedSection);
        this.button.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.button.menu.addMenuItem(this._createBottomBar());

        this._updateIconVisibility();
        this._updateIcon();
        this._buildAccounts();

        this._settingsChangedId = this._settings.connect('changed', (_settings, key) => {
            if (key === 'refresh-interval') {
                this._restartTimer();
            } else if (key === 'display-mode') {
                this._updateDisplayMode();
            } else if (key === 'show-icon') {
                this._updateIconVisibility();
            } else if (key === 'panel-icon') {
                this._updateIcon();
            } else if (key === 'server-usage') {
                this._refreshAll();
            } else if (key === 'accounts' || (key === 'setup-status-line' && this._settings.get_boolean(key))) {
                this._buildAccounts();
                this._refreshAll();
            }
        });

        this._refreshAll();
        this._startTimer();
    }

    _buildAccounts() {
        this._accounts.forEach(account => account.destroy());
        this._accounts = [];
        this._accountsSection.removeAll();

        const configs = readAccountConfigs(this._settings);
        if (this._settings.get_boolean('setup-status-line'))
            this._setUpStatusLines(configs);

        this._accounts = configs.map(config => new Account(config, {
            getSession: () => this._session,
            serverEnabled: () => this._settings.get_boolean('server-usage'),
            onChange: () => this._updateCombined(),
        }));

        this._accounts.forEach((account, index) => {
            if (index > 0)
                this._accountsSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._accountsSection.addMenuItem(account.menuItem);
            this._panelAccountsBox.add_child(account.panelActor);
        });

        this._updateDisplayMode();
        this._updateCombined();
    }

    // Adds the tap script to the status line of every account, so data arrives
    // without any manual step. Claude Code picks it up in new sessions.
    _setUpStatusLines(configs) {
        for (const {path} of configs) {
            const dir = expandPath(path);
            try {
                const result = setUpStatusLine(dir, this._tapPath);
                if (result !== 'already set up')
                    console.log(`Pace Meter: Status line in ${dir}/settings.json: ${result}`);
            } catch (e) {
                console.warn(`Pace Meter: Cannot set up the status line in ${dir}: ${e.message}`);
            }
        }
    }

    _updateCombined() {
        if (!this._combined)
            return;
        const now = Date.now();
        const shares = this._accounts.map(account => account.weeklyShare(now)).filter(Boolean);
        this._combinedSection.actor.visible = this._combined.update(shares, now);
    }

    _createBottomBar() {
        const bottomItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});

        const settingsBtn = new St.Button({
            label: 'Settings',
            style_class: 'claude-settings-btn',
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        settingsBtn.connect('clicked', () => {
            this.button.menu.close();
            this._openPreferences();
        });
        bottomItem.add_child(settingsBtn);

        const refreshBtn = new St.Button({
            child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 14}),
            style_class: 'claude-refresh-btn',
            y_align: Clutter.ActorAlign.CENTER,
        });
        refreshBtn.connect('clicked', () => {
            this.button.menu.close();
            this._refreshAll(true);
        });
        bottomItem.add_child(refreshBtn);

        return bottomItem;
    }

    _updateDisplayMode() {
        const mode = this._settings.get_string('display-mode');
        this._accounts.forEach(account => account.applyDisplayMode(mode));
    }

    _updateIconVisibility() {
        this._icon.visible = this._settings.get_boolean('show-icon');
    }

    // A custom icon chosen by the user (e.g. the logo of the service it
    // measures). The extension ships no third-party logos; without a choice
    // it uses the built-in icon.
    _updateIcon() {
        const custom = expandPath(this._settings.get_string('panel-icon').trim());
        const path = custom && GLib.file_test(custom, GLib.FileTest.IS_REGULAR)
            ? custom : this._defaultIconPath;
        this._icon.gicon = Gio.icon_new_for_string(path);
    }

    _refreshAll(force = false) {
        this._accounts.forEach(account => account.refresh(force));
    }

    _startTimer() {
        const interval = this._settings.get_int('refresh-interval');
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            this._refreshAll();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTimer() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = null;
        }
    }

    _restartTimer() {
        this._stopTimer();
        this._startTimer();
    }

    destroy() {
        this._stopTimer();
        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = null;
        }
        this._accounts.forEach(account => account.destroy());
        this._accounts = [];
        this._session?.abort();
        this._session = null;
        this.button.destroy();
    }
}

export default class PaceMeterExtension extends Extension {
    enable() {
        this._indicator = new UsageIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator.button);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
