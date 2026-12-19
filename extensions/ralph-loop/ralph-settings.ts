import { getSettingsListTheme } from '@earendil-works/pi-coding-agent';
import { Key, matchesKey, SettingsList, truncateToWidth, visibleWidth, type SettingItem } from '@earendil-works/pi-tui';
import { isWorkerSetting } from './delegation-settings.ts';
import type { RalphViewTheme } from './view-kit.ts';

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
	{ name: 'Models', scope: 'Saved with this Pi session',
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
			const panelWidth = Math.max(1, Math.min(88, width - (width >= 48 ? 2 : 0)));
			const indent = width >= 48 ? '  ' : '';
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
			const heading = editing ? [title] : visibleWidth(`${title}    ${label}`) <= panelWidth
				? [`${title}    ${label}`] : [title, label];
			const rule = theme.fg('dim', '─'.repeat(panelWidth));
			const lines = [...heading, nav, rule, ...lists[tab]!.render(panelWidth)];
			return lines.map(line => indent + truncateToWidth(line, panelWidth, '…'));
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
