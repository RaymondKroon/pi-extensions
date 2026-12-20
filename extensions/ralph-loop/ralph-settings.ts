import { stripVTControlCharacters } from 'node:util';
import { getSettingsListTheme } from '@earendil-works/pi-coding-agent';
import { CURSOR_MARKER, Key, matchesKey, SettingsList, truncateToWidth, visibleWidth, type SettingItem } from '@earendil-works/pi-tui';
import { isWorkerSetting } from './delegation-settings.ts';
import type { RalphViewTheme } from './view-kit.ts';

export const CONFIG_PANEL_WIDTH = 90;
export const CONFIG_PANEL_HEIGHT = 20;

const isRolePreference = (id: string) => isWorkerSetting(id) && (id.endsWith('.model') || id.endsWith('.thinking'));
const saved = (name: string, ...ids: string[]) => ({
	name, scope: 'Changes apply immediately',
	rows: (items: SettingItem[]) => ['scope', ...ids].flatMap(id => items.filter(item => item.id === id))
});
const groups = [
	saved('Loop', 'autoMode', 'dndMode', 'commitPolicy', 'maxIterations', 'maxStalledIterations'),
	saved('Context', 'contextThreshold', 'compactionMode', 'checkpointCapChars', 'finishUpWorkToolLimit'),
	saved('Cycling', 'cycleOnTasks', 'cycleOnGoal', 'cycleOnAuto'),
	{ name: 'Workers', scope: 'Session only · resets on reload',
		rows: (items: SettingItem[]) => items.filter(item => isWorkerSetting(item.id) && !isRolePreference(item.id)) },
	{ name: 'Models', scope: 'Save to: this Pi session only',
		rows: (items: SettingItem[]) => items.filter(item => isRolePreference(item.id)) },
	saved('Rollover', 'rolloverEnabled', 'rolloverMaxMB', 'rolloverMaxMessages')
];

/** Each tab uses the same item objects so edits and scope changes carry across tabs. */
export function createRalphSettings(
	items: SettingItem[],
	theme: RalphViewTheme,
	onChange: (id: string, value: string) => void,
	onClose: () => void,
	requestRender: () => void,
	height: () => number
) {
	let tab = 0;
	let editing = false;
	for (const item of items) {
		const open = item.submenu;
		if (!open) continue;
		item.submenu = (value, done) => {
			editing = true;
			return open(value, (...args) => {
				editing = false;
				done(...args);
			});
		};
	}
	const lists = groups.map(group =>
		new SettingsList(group.rows(items), Math.max(2, height() - 10), getSettingsListTheme(), onChange, onClose));
	return {
		capturesViewportInput: true,
		render(width: number) {
			const indent = width >= 48 ? '  ' : '';
			const panelWidth = Math.max(1, Math.min(CONFIG_PANEL_WIDTH, width) - indent.length);
			const panelHeight = Math.max(1, Math.min(CONFIG_PANEL_HEIGHT, height()));
			const group = groups[tab]!;
			const current = theme.fg('accent', `[${group.name}]`);
			const tabs = groups.map(({ name }, i) => i === tab ? current : theme.fg('dim', name)).join('  ');
			const hint = theme.fg('dim', 'Tab / Shift+Tab');
			const fullNav = `${tabs}    ${hint}`;
			const nav = editing ? `${current}    ${theme.fg('dim', 'Esc: back')}`
				: visibleWidth(fullNav) <= panelWidth ? fullNav
					: `${current} ${tab + 1}/${groups.length}    ${hint}`;
			const title = theme.bold('Ralph configuration');
			const label = theme.fg('dim', group.scope);
			// Reserve the same heading rows for every tab and its editors at this width.
			const scopeBesideTitle = groups.every(({ scope }) => visibleWidth(`${title}    ${scope}`) <= panelWidth);
			const heading = scopeBesideTitle ? [`${title}    ${label}`] : [title, label];
			const rule = theme.fg('dim', '─'.repeat(panelWidth));
			const compact = panelHeight < 12;
			const header = compact ? [title, nav].slice(0, Math.max(0, panelHeight - 2)) : [...heading, nav, rule];
			const footer = compact ? [] : [rule];
			const bodyHeight = panelHeight - header.length - footer.length;
			const body = lists[tab]!.render(panelWidth);
			// A very short terminal can cut into the list itself, not just its help.
			// Keep the Pi list selection or numeric input cursor in the viewport.
			const focus = body.findIndex(line => line.includes(CURSOR_MARKER) || stripVTControlCharacters(line).startsWith('→ '));
			const offset = Math.max(0, focus - bodyHeight + 1);
			const lines = [...header, ...body.slice(offset, offset + bodyHeight)];
			while (lines.length < panelHeight - footer.length) lines.push('');
			return [...lines, ...footer].map(line => line ? indent + truncateToWidth(line, panelWidth, '…') : '');
		},
		invalidate: () => lists[tab]!.invalidate(),
		handleInput(data: string) {
			const previous = matchesKey(data, Key.shift('tab'));
			if (!editing && (previous || matchesKey(data, Key.tab))) {
				tab = (tab + (previous ? -1 : 1) + groups.length) % groups.length;
			} else {
				lists[tab]!.handleInput(data);
			}
			requestRender();
		}
	};
}
