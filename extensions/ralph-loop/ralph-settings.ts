import { getSettingsListTheme } from '@earendil-works/pi-coding-agent';
import { Key, matchesKey, SettingsList, truncateToWidth, visibleWidth, type SettingItem } from '@earendil-works/pi-tui';
import type { RalphViewTheme } from './view-kit.ts';

const groups = [
	{ name: 'All', ids: [] },
	{ name: 'Loop', ids: ['autoMode', 'dndMode', 'commitPolicy', 'maxIterations', 'maxStalledIterations'] },
	{ name: 'Context', ids: ['contextThreshold', 'checkpointCapChars', 'compactionMode', 'finishUpWorkToolLimit'] },
	{ name: 'Cycling', ids: ['cycleOnTasks', 'cycleOnGoal', 'cycleOnAuto'] },
	{ name: 'Workers', ids: ['worker.'] },
	{ name: 'Rollover', ids: ['rolloverEnabled', 'rolloverMaxMB', 'rolloverMaxMessages'] }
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
	const lists = groups.map(({ ids }) => {
		const rows = ids[0] === 'worker.' ? items.filter(item => item.id.startsWith('worker.'))
			: ids.length ? items.filter(item => item.id === 'scope' || ids.includes(item.id)) : items;
		return new SettingsList(rows, Math.max(2, height() - 8), getSettingsListTheme(), onChange, onClose);
	});
	return {
		render(width: number) {
			const tabs = groups.map(({ name }, i) => i === tab ? theme.fg('accent', `[${name}]`) : theme.fg('dim', name)).join('  ');
			const hint = theme.fg('dim', 'Tab: group  ');
			const nav = visibleWidth(hint + tabs) <= width ? tabs : `[${groups[tab]!.name}]  ${tab + 1}/${groups.length}`;
			const header = theme.bold('Ralph configuration') + theme.fg('dim', '  ·  Changes apply immediately');
			const lines = [header, editing ? '' : hint + nav, '', ...lists[tab]!.render(Math.max(8, width))];
			return lines.map(line => truncateToWidth(line, width, '…'));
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
