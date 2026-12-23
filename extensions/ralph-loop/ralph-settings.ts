import { stripVTControlCharacters } from 'node:util';
import { getSettingsListTheme } from '@earendil-works/pi-coding-agent';
import { Input, CURSOR_MARKER, Key, matchesKey, SettingsList, truncateToWidth, visibleWidth, type SettingItem } from '@earendil-works/pi-tui';
import { scopeNames, type ConfigScope } from './config-scopes.ts';
import { isWorkerModelSetting, isWorkerSetting } from './delegation-settings.ts';
import type { RalphViewTheme } from './view-kit.ts';

export function contextModels(available: string[], configured: string[],
	detail: (model: string) => { saved: string; inUse: string }, editor: NonNullable<SettingItem['submenu']>,
	save: (model: string, value: string) => void, close: () => void,
	current = '', height: () => number = () => 14) {
	const search = new Input();
	let adding = false, index = 0;
	let edit: ReturnType<typeof editor> | undefined;
	const overrides = configured.includes(current) ? [current, '', ...configured.filter(m => m !== current)] : ['', ...configured];
	const rows = () => adding ? available.filter(m => !configured.includes(m) && m.toLowerCase().includes(search.getValue().toLowerCase())) : overrides;
	return {
		invalidate() { edit?.invalidate(); search.invalidate(); },
		render(width: number) {
			const models = rows();
			const model = models[index];
			const info = model ? detail(model) : undefined;
			const heading = info ? [model!, `Saved: ${info.saved} · In use: ${info.inUse}`] : [];
			if (edit) return [...heading, ...edit.render(width)];
			const title = adding ? ['Search available models', ...search.render(width)]
				: [`Model overrides (${configured.length}) · ↑↓ move · Enter`];
			const room = height() - title.length;
			// Reserve the same two detail lines even on Add so the list doesn't jump.
			const capacity = Math.max(1, room - (room >= 5 ? 2 : 0));
			const size = models.length > capacity ? Math.max(1, capacity - 1) : capacity;
			const start = Math.max(0, Math.min(index - Math.floor(size / 2), models.length - size));
			const below = Math.max(0, models.length - start - size);
			const scroll = [start && `↑ ${start} above`, below && `↓ ${below} more`].filter(Boolean).join(' · ');
			const lines = models.slice(start, start + size).map((m, i) => {
				const cursor = start + i === index ? '→ ' : '  ';
				if (!m) return cursor + '+ Add model override';
				const [value, scope] = detail(m).inUse.split(' ');
				const row = `${cursor}${value} ${m === current ? 'current ' : ''}${m}`;
				return scope && visibleWidth(`${row} ${scope}`) <= width ? `${row} ${scope}` : row;
			});
			return [...title, ...(scroll ? [`${scroll} · ↑↓ scroll`] : []), ...lines, ...heading];
		},
		handleInput(data: string) {
			if (edit) return edit.handleInput?.(data);
			const models = rows();
			if (matchesKey(data, Key.escape)) { if (!adding) return close(); adding = false; index = overrides.indexOf(''); }
			else if (matchesKey(data, Key.up)) index = Math.max(0, index - 1);
			else if (matchesKey(data, Key.down)) index = Math.max(0, Math.min(models.length - 1, index + 1));
			else if (matchesKey(data, Key.enter)) {
				const model = models[index];
				if (model === '') { adding = true; return; }
				if (!model) return;
				const { saved, inUse } = detail(model);
				edit = editor(saved === 'Unset' ? inUse.split(' ')[0]! : saved, value => {
					edit = undefined;
					if (value !== undefined) { save(model, value); close(); }
				});
			} else if (adding) { search.handleInput(data); index = 0; }
		}
	};
}

export const effectiveLabel = (id: string, value: string) =>
	`${id === 'contextThreshold' ? 'Fallback' : 'In use'}: ${value}`;

export const CONFIG_PANEL_WIDTH = 90;
export const CONFIG_PANEL_HEIGHT = 20;

const saved = (name: string, ...ids: string[]) => ({
	name,
	rows: (items: SettingItem[]) => ['scope', ...ids].flatMap(id => items.filter(item => item.id === id))
});
const groups = [
	saved('Loop', 'autoMode', 'dndMode', 'commitPolicy', 'maxIterations', 'maxStalledIterations'),
	saved('Context', 'contextThreshold', 'compactionMode', 'checkpointCapChars', 'finishUpWorkToolLimit', 'contextModels'),
	saved('Cycling', 'cycleOnTasks', 'cycleOnGoal', 'cycleOnAuto'),
	{ name: 'Workers', rows: (items: SettingItem[]) =>
		items.filter(item => item.id === 'scope' || (isWorkerSetting(item.id) && !isWorkerModelSetting(item.id))) },
	{ name: 'Models', rows: (items: SettingItem[]) =>
		items.filter(item => item.id === 'scope' || isWorkerModelSetting(item.id)) },
	saved('Rollover', 'rolloverEnabled', 'rolloverMaxMB', 'rolloverMaxMessages')
];

/** Each tab uses the same item objects so edits and scope changes carry across tabs. */
export function createRalphSettings(
	items: SettingItem[],
	theme: RalphViewTheme,
	onChange: (id: string, value: string) => void,
	onClose: () => void,
	requestRender: () => void,
	height: () => number,
	detail?: (id: string) => { saved: string; inUse: string },
	context?: {
		activeThreshold(): { value: string; source: string; model: string; override: boolean };
		openModels(close: () => void, height: () => number): ReturnType<typeof contextModels>;
	}
) {
	let tab = 0;
	let bodyHeight = CONFIG_PANEL_HEIGHT;
	const models = items.find(item => item.id === 'contextModels');
	if (models && context) models.submenu = (_, done) => context.openModels(() => done(), () => bodyHeight);
	let editing: string | undefined;
	for (const item of items) {
		const open = item.submenu;
		if (!open) continue;
		item.submenu = (value, done) => {
			editing = item.id;
			return open(value, (...args) => {
				editing = undefined;
				done(...args);
			});
		};
	}
	const scopeItem = items.find(item => item.id === 'scope');
	const rows = groups.map(group => group.rows(items));
	const labels = { directory: 'Directory (Git branch)', global: 'Global', session: 'Session' } satisfies Record<ConfigScope, string>;
	const saveLabel = (scope: ConfigScope) => `Save to: ${labels[scope]}`;
	const lists = rows.map(items =>
		new SettingsList(items, Math.max(2, Math.min(CONFIG_PANEL_HEIGHT, height()) - 11), getSettingsListTheme(), onChange, onClose));
	return {
		capturesViewportInput: true,
		render(width: number) {
			const panelWidth = Math.max(1, Math.min(CONFIG_PANEL_WIDTH, width));
			const panelHeight = Math.max(1, Math.min(CONFIG_PANEL_HEIGHT, height()));
			const framed = panelWidth >= 3 && panelHeight >= 3;
			const padding = framed && panelWidth >= 48 ? ' ' : '';
			const bodyWidth = panelWidth - (framed ? 2 + 2 * padding.length : 0);
			const innerHeight = panelHeight - (framed ? 2 : 0);
			const group = groups[tab]!;
			const current = theme.fg('accent', `[${group.name}]`);
			const tabs = groups.map(({ name }, i) => i === tab ? current : theme.fg('dim', name)).join('  ');
			const hint = theme.fg('dim', 'Tab / Shift+Tab');
			const fullNav = `${tabs}    ${hint}`;
			const nav = editing ? `${current}    ${theme.fg('dim', 'Esc: back')}`
				: visibleWidth(fullNav) <= bodyWidth ? fullNav
					: `${current} ${tab + 1}/${groups.length}    ${hint}`;
			const title = theme.bold('Ralph configuration');
			const scope = scopeItem?.currentValue as ConfigScope | undefined;
			const label = theme.fg('dim', scope ? saveLabel(scope) : 'Ralph settings');
			// Reserve the same heading rows for every tab and its editors at this width.
			const scopeBesideTitle = Object.keys(labels).every(scope => visibleWidth(`${title}    ${saveLabel(scope as ConfigScope)}`) <= bodyWidth);
			const heading = scopeBesideTitle ? [`${title}    ${label}`] : [title, label];
			// The frame takes space from the inside; all modes keep the same outer footprint.
			const compact = innerHeight < 10;
			const divider = !compact;
			const header = compact && innerHeight < 5
				? [label, nav].slice(0, innerHeight - 1) : [...heading, nav];
			const availableHeight = innerHeight - header.length - Number(divider);
			const summary: string[] = [];
			const threshold = group.name === 'Context' ? context?.activeThreshold() : undefined;
			if (threshold && (!editing || editing === 'contextThreshold') && availableHeight > 4) {
				const { value, source, model } = threshold;
				const active = theme.fg('accent', theme.bold(`Active: ${value}`));
				const line = [active, source, model].filter(Boolean).join(' · ');
				if (visibleWidth(line) <= bodyWidth) summary.push(line);
				else {
					const first = `${active} · ${source}`;
					if (visibleWidth(first) <= bodyWidth) summary.push(first);
					else summary.push(active, source);
					if (model) summary.push(model);
					summary.length = Math.min(summary.length, availableHeight - 1);
				}
			}
			bodyHeight = availableHeight - summary.length;
			const currentRows = rows[tab]!;
			const originals = currentRows.map(item => item.currentValue);
			let body: readonly string[];
			try {
				if (detail && !editing) for (const item of currentRows) {
					if (item.id === 'contextModels') {
						if (threshold?.override) item.currentValue = bodyWidth >= 64
							? `${threshold.value} current · ${item.currentValue}` : threshold.value;
						continue;
					}
					if (item.id === 'scope' && scope) item.currentValue = scopeNames[scope];
					else {
						const { saved, inUse } = detail(item.id);
						if (item.id === 'contextThreshold' && threshold) {
							// Pi reserves the widest label plus cursor, gap and right padding.
							const room = bodyWidth - Math.max(...currentRows.map(row => visibleWidth(row.label))) - 6;
							const active = `${saved}  ·  Active: ${threshold.value}`;
							item.currentValue = [`${active} (${threshold.source})`, active, `${saved}→${threshold.value}`]
								.find(line => visibleWidth(line) <= room) ?? saved;
						} else {
							item.currentValue = bodyWidth >= 72 ? `${saved}  ·  In use: ${inUse}` : saved;
						}
					}
				}
				body = lists[tab]!.render(bodyWidth);
			} finally {
				currentRows.forEach((item, i) => { item.currentValue = originals[i]!; });
			}
			if (editing && editing !== 'contextModels' && detail && bodyHeight > 1) {
				const { saved, inUse } = detail(editing);
				const edited = scope ? `${scopeNames[scope]}: ${saved}` : saved;
				const effective = effectiveLabel(editing, inUse);
				const summary = `${effective} · ${edited}`;
				const lines = visibleWidth(summary) <= bodyWidth ? [summary] : [effective, edited];
				body = [...lines.slice(0, bodyHeight - 1).map(line => theme.fg('dim', line)), ...body];
			}
			// A very short terminal can cut into the list itself, not just its help.
			// Keep the Pi list selection or numeric input cursor in the viewport.
			const focus = body.findIndex(line => line.includes(CURSOR_MARKER) || stripVTControlCharacters(line).startsWith('→ '));
			const offset = Math.max(0, focus - bodyHeight + 1);
			const content = body.slice(offset, offset + bodyHeight);
			while (content.length < bodyHeight) content.push('');
			const fit = (line: string) => truncateToWidth(line, bodyWidth, '…');
			if (!framed) return [...header, ...summary, ...content].map(fit);
			const border = (line: string) => theme.fg('accent', line);
			const bar = '─'.repeat(panelWidth - 2);
			const frameLine = (line: string) => {
				const text = fit(line);
				return border('│') + padding + text + ' '.repeat(bodyWidth - visibleWidth(text)) + padding + border('│');
			};
			return [border(`╭${bar}╮`), ...header.map(frameLine),
				...(divider ? [border(`├${bar}┤`)] : []), ...summary.map(frameLine), ...content.map(frameLine), border(`╰${bar}╯`)];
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
