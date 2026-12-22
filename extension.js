// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Baptiste-Pasquier (original "Claude Code Usage" extension, MIT)
// SPDX-FileCopyrightText: 2026 Anton Katsarov <anton@katsarov.org>
//
// Pace Meter for Claude Code. Not affiliated with or endorsed by Anthropic.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// Файлът нарочно не ползва GObject.registerClass и относителни импорти:
// така модулът може да се зареди наново от Looking Glass (import с ?r=…)
// без изход от сесията. Повторна регистрация на GType пада с
// „Type name … is already registered“.

// Единственият източник на данни е statusline-tap.sh: Claude Code подава лимитите
// на statusline командата, скриптът ги записва в LIVE_DIR, а разширението следи
// папката. Разширението не чете credentials и не прави мрежови заявки.
// Пътят е същият като в statusline-tap.sh.
const DATA_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'pace-meter']);
const LIVE_DIR = GLib.build_filenamev([DATA_DIR, 'live']);
const STATE_DIR = GLib.build_filenamev([DATA_DIR, 'state']);
const STALE_AFTER_MS = 30 * 60 * 1000;      // по-стари данни се показват посивени
const PANEL_BAR_WIDTH = 40; // = width на .claude-panel-progress-bg в stylesheet.css
// Маркерът „сега“ е по-висок от лентата и стърчи над и под нея.
// Отместването нагоре се задава тук, не с отрицателен margin в CSS:
// Clutter прелива от него (y = 2^32) и менюто изобщо не се рисува.
const PANEL_MARKER = {width: 2, offsetY: -1}; // = .claude-panel-progress-marker (6px)
const MENU_MARKER = {width: 2, offsetY: -2};  // = .claude-progress-marker (12px)
const USAGE_CLASSES = ['usage-low', 'usage-medium', 'usage-high', 'usage-critical'];
const PACE_CLASSES = ['claude-pace-over', 'claude-pace-under', 'claude-pace-even'];
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const PACE_TOLERANCE = 1; // разлика под 1 процентен пункт = „on pace“
const CATCH_UP_STEP_MS = 5 * 60 * 1000; // точност на „Idle … → on pace“
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
const FORECAST_MIN_ELAPSED_MS = 10 * 60 * 1000; // по-рано темпото е твърде шумно
// Темпото на 5-часовия лимит: от последното показание и предишно, което е
// поне 5 и най-много 30 мин по-старо. Statusline се обновява при всеки отговор;
// историята пази най-много по едно показание на минута.
const RECENT_MIN_MS = 5 * 60 * 1000;
const RECENT_MAX_MS = 30 * 60 * 1000;
const HISTORY_STEP_MS = 60 * 1000;
const HISTORY_MAX = 40;

// Плановете и седмичният им лимит спрямо Pro (тегло при сумиране на акаунтите),
// по claude.com/pricing (декември 2026): Max = 5x, Ultra = 10x седмично.
// Team: Standard seat е „more usage than Pro“ без множител, Premium = 5x Standard;
// смятаме ги като Pro и Max. Същият списък е в prefs.js.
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

// „Ultra · 10x“, „Max · 5x“, „Pro“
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

// Името на live файла за папката. Същото правило е в statusline-tap.sh.
function dataFileName(dir) {
    return `${dir.replace(/[^\w.-]+/g, '_')}.json`;
}

// Каква част от седмичния прозорец е изминала (0..1). Прозорецът свършва
// в resets_at и е дълъг 7 дни. Без час на нулиране → null.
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

// shares: [{weight, usage (0..100), resetsAt (ms)}]. Претеглено потребление и
// изминало време (в %) в момента t, ако от сега нататък няма потребление.
// След нулиране акаунтът почва нова седмица от 0%.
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

// След колко ms бездействие изминалото време догонва потреблението.
// null, ако не избързваме. Най-късно след седмица всичко се е нулирало.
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

// Последното показание и предишното за темпото: [{t, usage, resetsAt}] (ms, %).
// Предишното е поне RECENT_MIN_MS и най-много RECENT_MAX_MS по-старо, от същия
// прозорец. null, ако няма такова.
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

// Прогноза за 5-часовия лимит. Темпото е от разхода между последните две
// показания (~15 мин, виж recentPair), за да личи сегашната скорост. Докато
// няма две показания: средното темпо от началото на прозореца (resets_at − 5 ч).
// {text, warning} или null, ако няма какво да се прогнозира.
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

// Процентът на един прозорец (statusline дава дробни стойности, напр. 23.5).
function percentOf(window) {
    return window?.utilization ?? 0;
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

// Statusline дава {used_percentage, resets_at в секунди}.
function fromStatusline(window) {
    if (!window)
        return null;
    let resetsAt = window.resets_at ?? null;
    if (typeof resetsAt === 'number')
        resetsAt = new Date(resetsAt < 1e12 ? resetsAt * 1000 : resetsAt).toISOString();
    return {utilization: window.used_percentage ?? 0, resets_at: resetsAt};
}

// Минал час на нулиране: лимитът е изчистен, дори да нямаме нови данни.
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

// Един лимит в менюто: заглавие, процент, лента и час на нулиране.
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
        // Деления между дните на седмицата: 6 линии на всяка 1/7 от прозореца.
        this._dayTicks = [];
        for (let day = 1; day < 7; day++) {
            const tick = new St.Widget({style_class: 'claude-progress-tick', visible: false});
            this._bg.add_child(tick);
            this._dayTicks.push(tick);
        }
        // Чертичка „сега“: докъде е стигнала седмицата. Над лентата, за да се вижда.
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

        // Допълнителен ред: „Idle … → on pace“ или прогноза за 5-часовия лимит.
        this._note = new St.Label({style_class: 'claude-note-label', visible: false});
        this.actor.add_child(this._note);

        this._reset = new St.Label({style_class: 'claude-reset-label'});
        this.actor.add_child(this._reset);
    }

    // elapsed: изминалата част от седмицата 0..1 или null (без маркер, деления и темпо).
    // note: допълнителен ред под лентата или null; noteWarning го оцветява.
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

    // Потребление спрямо равномерно разпределение: при 38% изминала седмица
    // и 43% потребление избързваме с 5 процентни пункта.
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

// Маркерът стои центриран върху позицията, но не излиза от лентата.
function placeMarker(marker, elapsed, bgWidth, {width, offsetY}) {
    marker.visible = elapsed !== null;
    if (elapsed === null)
        return;
    const x = Math.round(elapsed * bgWidth - width / 2);
    marker.set_position(Math.min(bgWidth - width, Math.max(0, x)), offsetY);
}

// Сумарно седмично потребление на всички акаунти, претеглено с размера на плана.
// Изминалото време също се претегля: акаунтите се нулират в различни моменти.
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

    // shares: [{name, weight, usage, resetsAt}]. Връща false, ако няма какво да се сумира.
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

// Един акаунт = една папка на Claude Code (CLAUDE_CONFIG_DIR).
// Притежава своята група в панела и своя раздел в менюто.
//
// Данните са в live файла, който statusline-tap.sh записва при всяко
// обновяване на statusline в Claude Code. Файлът остава на диска, така че след
// заключване на екрана (GNOME изключва разширението) последните данни са налице.
// Историята на 5-часовия лимит (за темпото) се пази отделно в STATE_DIR.
class Account {
    constructor(config, onChange) {
        this._config = config;
        this._onChange = onChange;
        this._dir = expandPath(config.path);
        this._plan = planOf(config.plan);
        this._livePath = GLib.build_filenamev([LIVE_DIR, dataFileName(this._dir)]);
        this._statePath = GLib.build_filenamev([STATE_DIR, dataFileName(this._dir)]);
        this._cancellable = new Gio.Cancellable();
        this._reading = false;
        this._loaded = false;    // live файлът е прочетен поне веднъж

        this._usage = null;      // {five_hour, seven_day} или null
        this._updatedAt = 0;     // кога statusline е записал данните (ms)
        this._history = [];      // показанията на 5-часовия лимит: [{t, usage, resetsAt}], за темпото

        this._buildPanel();
        this._buildMenuItem();
        this._loadState();
        this._render();
        this._watchLive();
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

    // Рисува панела и менюто от състоянието: данни (свежи или стари) или липсата им.
    _render() {
        const usage = this._usage;
        const now = Date.now();

        // Плановете без 5-часов лимит (напр. Ultra) нямат five_hour.
        // Тогава остава само седмичната линия, в панела и в менюто.
        // Без никакви данни също показваме една линия, не две празни.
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
            this._label.set_text(this._loaded ? '—' : '...');

        const stale = usage && now - this._updatedAt > STALE_AFTER_MS;
        if (stale)
            this.panelActor.add_style_class_name('claude-stale');
        else
            this.panelActor.remove_style_class_name('claude-stale');

        const statusText = usage && parts.length === 0 ? 'No usage limits reported' : null;
        this._statusLabel.visible = Boolean(statusText);
        if (statusText)
            this._statusLabel.set_text(statusText);

        let updatedText = null;
        if (!usage) {
            updatedText = this._loaded
                ? `No data yet. Add statusline-tap.sh to the status line of Claude Code in ${this._config.path} (see Settings).`
                : 'Loading…';
        } else if (stale) {
            updatedText = `Last updated ${formatDateTime(new Date(this._updatedAt))}`;
        }
        this._updatedLabel.visible = Boolean(updatedText);
        if (updatedText)
            this._updatedLabel.set_text(updatedText);

        this._onChange?.();
    }

    // Седмичният дял за сумата: {name, weight, usage, resetsAt} или null.
    // Без час на нулиране (нулиран прозорец без нови данни) приемаме,
    // че новата седмица почва сега.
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
            if (state.path === this._dir && Array.isArray(state.fiveHourHistory)) {
                this._history = state.fiveHourHistory.filter(h => h &&
                    Number.isFinite(h.t) && Number.isFinite(h.usage) && Number.isFinite(h.resetsAt));
            }
        } catch (e) {
            if (!(e instanceof GLib.Error && e.matches(GLib.FileError, GLib.FileError.NOENT)))
                console.warn(`Pace Meter: Ignoring state ${this._statePath}: ${e.message}`);
        }
    }

    _saveState() {
        const json = JSON.stringify({path: this._dir, fiveHourHistory: this._history});
        GLib.mkdir_with_parents(STATE_DIR, 0o700);
        // Без cancellable: записът трябва да завърши, дори разширението
        // да се изключи веднага след това (заключване на екрана).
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

    // statusline-tap.sh записва временен файл и го преименува върху live файла.
    // Следим папката, за да хванем и първото създаване на файла.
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

    // Чете live файла наново и рисува. Таймерът я вика и за да се обновят
    // изчисленията, които зависят от часа (темпо, прогнози, минало нулиране).
    refresh() {
        if (this._reading || this._destroyed)
            return;
        this._reading = true;
        this._readLive(() => {
            this._reading = false;
            this._render();
        });
    }

    // Чете live файла и приема данните, ако са по-нови от текущите.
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
            this._loaded = true;
            done();
        });
    }

    // Добавя текущото показание на 5-часовия лимит към историята. Пази само
    // показания от същия прозорец и от последните 5 часа, по едно на минута:
    // ново показание по-близо от минута до предпоследното заменя последното.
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
        if (this._record())
            this._saveState();
    }

    destroy() {
        this._destroyed = true;
        this._cancellable.cancel();
        this._liveMonitor?.cancel();
        if (this._liveChangedId)
            GLib.source_remove(this._liveChangedId);
        this.panelActor.destroy();
        this.menuItem.destroy();
    }
}

class UsageIndicator {
    constructor(extension) {
        this._settings = extension.getSettings();
        this._openPreferences = () => extension.openPreferences();
        this._accounts = [];

        this.button = new PanelMenu.Button(0.0, 'Pace Meter for Claude Code');

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});

        this._defaultIconPath = GLib.build_filenamev([extension.path, 'pace-meter-symbolic.svg']);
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
            } else if (key === 'accounts') {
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

        this._accounts = readAccountConfigs(this._settings).map(
            config => new Account(config, () => this._updateCombined()));

        this._accounts.forEach((account, index) => {
            if (index > 0)
                this._accountsSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._accountsSection.addMenuItem(account.menuItem);
            this._panelAccountsBox.add_child(account.panelActor);
        });

        this._updateDisplayMode();
        this._updateCombined();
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
            this._refreshAll();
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

    // Собствена иконка, избрана от потребителя (напр. логото на услугата, която
    // мери). Разширението не разпространява чужди лога; без избор е уредът.
    _updateIcon() {
        const custom = expandPath(this._settings.get_string('panel-icon').trim());
        const path = custom && GLib.file_test(custom, GLib.FileTest.IS_REGULAR)
            ? custom : this._defaultIconPath;
        this._icon.gicon = Gio.icon_new_for_string(path);
    }

    _refreshAll() {
        this._accounts.forEach(account => account.refresh());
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
