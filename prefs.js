// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Baptiste-Pasquier (original "Claude Code Usage" extension, MIT)
// SPDX-FileCopyrightText: 2026 Anton Katsarov <anton@katsarov.org>

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

// The helpers for paths, plans and live files repeat those in extension.js.
// They are deliberately not in a shared module: extension.js must have no
// relative imports so it can be reloaded from Looking Glass.
const HOME = GLib.get_home_dir();
const LIVE_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'pace-meter', 'live']);

// The same list is in extension.js (weekly limit relative to Pro).
const PLANS = [
    {id: 'pro', label: 'Pro', weight: 1},
    {id: 'max', label: 'Max', weight: 5},
    {id: 'ultra', label: 'Ultra', weight: 10},
    {id: 'team-standard', label: 'Team Standard', weight: 1},
    {id: 'team-premium', label: 'Team Premium', weight: 5},
];

function planIndex(id) {
    return Math.max(0, PLANS.findIndex(plan => plan.id === id));
}

function expandPath(path) {
    if (path === '~')
        return HOME;
    if (path.startsWith('~/'))
        return GLib.build_filenamev([HOME, path.slice(2)]);
    return path;
}

function normalizePath(path) {
    const full = expandPath(path.trim()).replace(/(.)\/+$/, '$1');
    if (full === HOME)
        return '~';
    if (full.startsWith(`${HOME}/`))
        return `~${full.slice(HOME.length)}`;
    return full;
}

function folderName(path) {
    const base = GLib.path_get_basename(expandPath(path).replace(/\/+$/, ''));
    return base.replace(/^\.+/, '') || base;
}

function formatDateTime(d) {
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Only for the subtitle in the settings: is status line data arriving.
function describeData(path) {
    const dir = expandPath(path);
    const file = Gio.File.new_for_path(
        GLib.build_filenamev([LIVE_DIR, `${dir.replace(/[^\w.-]+/g, '_')}.json`]));
    try {
        const [, contents] = file.load_contents(null);
        const live = JSON.parse(new TextDecoder('utf-8').decode(contents));
        return Number.isFinite(live.updatedAt)
            ? `last data ${formatDateTime(new Date(live.updatedAt))}`
            : 'no status line data yet';
    } catch (e) {
        return 'no status line data yet';
    }
}

function getAccounts(settings) {
    return settings.get_value('accounts').deepUnpack()
        .map(([name, path, plan]) => ({name, path, plan}));
}

function setAccounts(settings, accounts) {
    settings.set_value('accounts', new GLib.Variant('a(sss)',
        accounts.map(({name, path, plan}) => [name, path, plan])));
}

export default class PaceMeterPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        // Keep the object alive while the window is open (the signals are on it).
        window._settings = settings;

        const page = new Adw.PreferencesPage({
            title: 'Pace Meter',
            icon_name: 'preferences-system-symbolic',
        });
        window.add(page);

        const toast = text => window.add_toast(new Adw.Toast({title: text, timeout: 3}));

        this._addAccountsGroup(page, settings, window, toast);
        this._addStatusLineGroup(page, settings, window, toast);

        const generalGroup = new Adw.PreferencesGroup({title: 'General'});
        page.add(generalGroup);

        const refreshRow = new Adw.SpinRow({
            title: 'Refresh Interval',
            subtitle: 'How often to update time-based estimates, in seconds. New data shows up immediately anyway',
            adjustment: new Gtk.Adjustment({
                lower: 10,
                upper: 600,
                step_increment: 10,
                page_increment: 60,
                value: settings.get_int('refresh-interval'),
            }),
        });
        settings.bind('refresh-interval', refreshRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        generalGroup.add(refreshRow);

        const serverRow = new Adw.SwitchRow({
            title: "Ask Anthropic's Server",
            subtitle: 'When the status line has no fresh data (e.g. Claude Code in an IDE), use the ' +
                'Claude Code login on this computer to ask api.anthropic.com, at most every 15 minutes per account',
        });
        settings.bind('server-usage', serverRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        generalGroup.add(serverRow);

        const displayGroup = new Adw.PreferencesGroup({
            title: 'Panel Display',
            description: 'Configure how usage is shown in the top panel',
        });
        page.add(displayGroup);

        const displayModeRow = new Adw.ComboRow({
            title: 'Display Mode',
            subtitle: 'Show usage as text percentage, progress bars, or both',
            model: Gtk.StringList.new(['Text (percentage)', 'Progress Bar', 'Both']),
        });
        const modes = ['text', 'bar', 'both'];
        displayModeRow.set_selected(Math.max(0, modes.indexOf(settings.get_string('display-mode'))));
        displayModeRow.connect('notify::selected', () => {
            settings.set_string('display-mode', modes[displayModeRow.get_selected()]);
        });
        displayGroup.add(displayModeRow);

        const showIconRow = new Adw.SwitchRow({
            title: 'Show Icon',
            subtitle: 'Display an icon in the top bar',
        });
        settings.bind('show-icon', showIconRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(showIconRow);

        displayGroup.add(this._createIconRow(settings, window));
    }

    // Custom panel icon. Without a choice, the built-in icon is used.
    _createIconRow(settings, window) {
        const row = new Adw.ActionRow({
            title: 'Panel Icon',
            use_markup: false,
        });
        const sync = () => {
            const path = settings.get_string('panel-icon');
            row.subtitle = path
                ? GLib.path_get_basename(path)
                : 'Built-in icon. Choose any image you have the right to use';
            clearButton.sensitive = path !== '';
        };

        const chooseButton = new Gtk.Button({
            icon_name: 'document-open-symbolic',
            tooltip_text: 'Choose an image',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        chooseButton.connect('clicked', () => {
            const filter = new Gtk.FileFilter({name: 'Images'});
            filter.add_pixbuf_formats();
            filter.add_mime_type('image/svg+xml');
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            filters.append(filter);
            const dialog = new Gtk.FileDialog({
                title: 'Choose a panel icon',
                modal: true,
                filters,
            });
            dialog.open(window, null, (source, result) => {
                try {
                    const file = source.open_finish(result);
                    if (file?.get_path())
                        settings.set_string('panel-icon', normalizePath(file.get_path()));
                } catch (e) {
                    if (!e.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                        console.error(`Pace Meter: icon dialog failed: ${e.message}`);
                }
            });
        });
        row.add_suffix(chooseButton);

        const clearButton = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            tooltip_text: 'Use the built-in icon',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        clearButton.connect('clicked', () => settings.set_string('panel-icon', ''));
        row.add_suffix(clearButton);

        const changedId = settings.connect('changed::panel-icon', sync);
        window.connect('close-request', () => {
            settings.disconnect(changedId);
            return false;
        });
        sync();
        return row;
    }

    // How to hook statusline-tap.sh into Claude Code: the ready command to copy.
    _addStatusLineGroup(page, settings, window, toast) {
        const script = GLib.build_filenamev([this.path, 'statusline-tap.sh']);
        const command = `bash ${normalizePath(script)}`;

        const group = new Adw.PreferencesGroup({
            title: 'Status Line',
            description: 'The quickest source: Claude Code passes the limits to its status line after every reply. ' +
                'Pace Meter adds its script to statusLine in settings.json of each account by ' +
                'itself; your own status line command stays after it and works as before. ' +
                'Claude Code picks this up in new sessions.',
        });
        page.add(group);

        const autoRow = new Adw.SwitchRow({
            title: 'Set up automatically',
            subtitle: 'Keep the script in the status line of every account. Turn off to manage settings.json yourself',
        });
        settings.bind('setup-status-line', autoRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(autoRow);

        const row = new Adw.ActionRow({
            title: 'Command for manual setup',
            subtitle: command,
            subtitle_selectable: true,
            use_markup: false,
        });
        const copyButton = new Gtk.Button({
            icon_name: 'edit-copy-symbolic',
            tooltip_text: 'Copy the settings.json snippet',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        copyButton.connect('clicked', () => {
            const snippet = `"statusLine": {"type": "command", "command": "${command}"}`;
            window.get_clipboard().set(snippet);
            toast('Copied the settings.json snippet');
        });
        row.add_suffix(copyButton);
        group.add(row);
    }

    _addAccountsGroup(page, settings, window, toast) {
        const group = new Adw.PreferencesGroup({
            title: 'Accounts',
            description: 'Claude Code config folders to track (CLAUDE_CONFIG_DIR, ' +
                'default ~/.claude). Set the plan of each account: it sets its weight ' +
                'in the combined weekly view.',
        });
        page.add(group);

        // Returns an error message, or null if the path is fine.
        const validate = (path, ignoreIndex) => {
            if (path === '')
                return 'Enter a folder path';
            const taken = getAccounts(settings).some((account, index) =>
                index !== ignoreIndex && normalizePath(account.path) === path);
            return taken ? `${path} is already in the list` : null;
        };

        const addRow = new Adw.EntryRow({
            title: 'Add folder, e.g. ~/.claude-work',
            show_apply_button: true,
        });
        const addFolder = rawPath => {
            const path = normalizePath(rawPath);
            const error = validate(path, -1);
            if (error) {
                toast(error);
                return;
            }
            setAccounts(settings, [...getAccounts(settings), {name: '', path, plan: 'pro'}]);
            addRow.set_text('');
        };
        addRow.connect('apply', () => addFolder(addRow.get_text()));

        const browseButton = new Gtk.Button({
            icon_name: 'folder-open-symbolic',
            tooltip_text: 'Choose folder (Ctrl+H shows hidden folders)',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        browseButton.connect('clicked', () => {
            const dialog = new Gtk.FileDialog({
                title: 'Choose a Claude Code config folder',
                modal: true,
                initial_folder: Gio.File.new_for_path(HOME),
            });
            dialog.select_folder(window, null, (source, result) => {
                try {
                    const folder = source.select_folder_finish(result);
                    if (folder?.get_path())
                        addFolder(folder.get_path());
                } catch (e) {
                    if (!e.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                        console.error(`Pace Meter: folder dialog failed: ${e.message}`);
                }
            });
        });
        addRow.add_suffix(browseButton);

        let rows = [];
        let addRowShown = false;
        const rebuild = () => {
            const expanded = new Set(rows.filter(row => row.expanded).map(row => row._path));
            rows.forEach(row => group.remove(row));
            if (addRowShown)
                group.remove(addRow);

            const accounts = getAccounts(settings);
            rows = accounts.map((account, index) => this._createAccountRow({
                account,
                index,
                count: accounts.length,
                settings,
                validate,
                toast,
            }));
            rows.forEach(row => {
                row.expanded = expanded.has(row._path);
                group.add(row);
            });
            group.add(addRow);
            addRowShown = true;
        };

        const changedId = settings.connect('changed::accounts', rebuild);
        window.connect('close-request', () => {
            settings.disconnect(changedId);
            return false;
        });
        rebuild();
    }

    _createAccountRow({account, index, count, settings, validate, toast}) {
        const update = change => {
            const accounts = getAccounts(settings);
            change(accounts);
            setAccounts(settings, accounts);
        };

        const plan = PLANS[planIndex(account.plan)];
        const row = new Adw.ExpanderRow({
            title: account.name || folderName(account.path),
            subtitle: `${account.path} · ${plan.label} · ${describeData(account.path)}`,
            use_markup: false,
        });
        row._path = account.path;

        const upButton = new Gtk.Button({
            icon_name: 'go-up-symbolic',
            tooltip_text: 'Move up (order in the panel)',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            sensitive: index > 0,
        });
        upButton.connect('clicked', () => update(accounts => {
            [accounts[index - 1], accounts[index]] = [accounts[index], accounts[index - 1]];
        }));
        row.add_suffix(upButton);

        const removeButton = new Gtk.Button({
            icon_name: 'user-trash-symbolic',
            tooltip_text: count > 1 ? 'Stop tracking this folder' : 'At least one folder is needed',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            sensitive: count > 1,
        });
        removeButton.connect('clicked', () => update(accounts => {
            accounts.splice(index, 1);
        }));
        row.add_suffix(removeButton);

        const nameRow = new Adw.EntryRow({
            title: `Display name (empty: ${folderName(account.path)})`,
            text: account.name,
            show_apply_button: true,
        });
        nameRow.connect('apply', () => update(accounts => {
            accounts[index].name = nameRow.get_text().trim();
        }));
        row.add_row(nameRow);

        const pathRow = new Adw.EntryRow({
            title: 'Folder',
            text: account.path,
            show_apply_button: true,
        });
        pathRow.connect('apply', () => {
            const path = normalizePath(pathRow.get_text());
            const error = validate(path, index);
            if (error) {
                toast(error);
                return;
            }
            update(accounts => {
                accounts[index].path = path;
            });
        });
        row.add_row(pathRow);

        const planRow = new Adw.ComboRow({
            title: 'Plan',
            subtitle: 'Weekly limit relative to Pro, used to weight the combined view',
            model: Gtk.StringList.new(PLANS.map(p => p.weight > 1 ? `${p.label} (${p.weight}x)` : p.label)),
        });
        planRow.set_selected(planIndex(account.plan));
        planRow.connect('notify::selected', () => {
            const id = PLANS[planRow.get_selected()].id;
            if (id !== account.plan)
                update(accounts => {
                    accounts[index].plan = id;
                });
        });
        row.add_row(planRow);

        return row;
    }
}
