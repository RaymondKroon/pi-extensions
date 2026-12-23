import { basename, dirname, parse } from 'node:path';
import { clampThinkingLevel, getSupportedThinkingLevels, type ModelThinkingLevel, type OpenAICompletionsCompat } from '@earendil-works/pi-ai';
import { getSelectListTheme, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Key, matchesKey, SelectList, type SettingItem } from '@earendil-works/pi-tui';
import { UNSET } from './config-scopes.ts';
import { isRalphTool } from './ralph-tools.ts';

export const roles = ['investigate', 'review', 'implement'] as const;
export type Role = typeof roles[number];
const flags = { enabled: 'Delegate work', parallel: 'Parallel workers', directEdits: 'Enable implementation' };
const defaultTools = { investigate: ['read', 'codemode'], review: ['read', 'codemode'], implement: ['read', 'edit', 'write', 'codemode'] };
const policies = ['Every iteration', 'On concern', 'Automatic'] as const;
const limits = {
	maxAgents: ['Maximum workers', 3, 32],
	maxDelegationsPerTask: ['Delegations per task', 0, 100],
	maxAgentRuntimeSeconds: ['Worker timeout (seconds)', 300, 3600],
	maxWorkerIterations: ['Worker iterations', 5, 50]
} as const;
const minimum = (key: keyof typeof limits) => key === 'maxDelegationsPerTask' ? 0 : 1;
const levels = ['inherit', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type Choice = { model: string; thinking: typeof levels[number] };
export type WorkerModels = Record<Role, Choice>;
export type DelegationSettings = Record<keyof typeof flags, boolean> & Record<keyof typeof limits, number> & {
	cycling: boolean;
	approval: typeof policies[number];
	models: WorkerModels;
	tools: Record<Role, string[]>;
};

const keys = <T extends object>(o: T) => Object.keys(o) as (keyof T)[];
function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid worker settings');
	return value as Record<string, unknown>;
}

export function workerSettings(value: unknown = {}): DelegationSettings {
	const raw = object(value);
	const config = { models: {}, tools: {} } as DelegationSettings;
	if (raw.cycling !== undefined && typeof raw.cycling !== 'boolean') throw Error('Invalid cycling');
	config.cycling = raw.cycling !== false;
	config.approval = policies.find(p => p === raw.approval) ?? policies[0];
	if (raw.approval !== undefined && raw.approval !== config.approval) throw Error('Invalid approval');
	for (const key of keys(flags)) {
		if (raw[key] !== undefined && typeof raw[key] !== 'boolean') throw Error(`Invalid ${key}`);
		config[key] = raw[key] === true;
	}
	for (const key of keys(limits)) {
		const n = raw[key] === undefined ? limits[key][1] : raw[key];
		if (typeof n !== 'number' || !Number.isInteger(n) || n < minimum(key) || n > limits[key][2]) throw Error(`Invalid ${key}`);
		config[key] = n;
	}
	const tools = object(raw.tools === undefined ? {} : raw.tools);
	for (const role of roles) {
		const names = tools[role] === undefined ? defaultTools[role] : tools[role];
		if (!Array.isArray(names) || names.some(n => typeof n !== 'string' || !n || /[\p{Cc}\p{Cf}]/u.test(n) || isRalphTool(n))) throw Error('Invalid worker tools');
		config.tools[role] = [...new Set(names)];
	}
	const models = object(raw.models === undefined ? {} : raw.models);
	for (const role of roles) {
		const { model = 'inherit', thinking = 'inherit' } = object(models[role] === undefined ? {} : models[role]);
		if (typeof model !== 'string' || /[\p{Cc}\p{Cf}]/u.test(model) || (model !== 'inherit' && !/^[^\s/]+\/\S+$/.test(model)) || !levels.some(l => l === thinking)) {
			throw Error(`Invalid ${role} model or thinking level`);
		}
		config.models[role] = { model, thinking: thinking as Choice['thinking'] };
	}
	return config;
}

type ModelContext = Pick<ExtensionContext, 'model' | 'modelRegistry' | 'thinkingLevel' | 'scopedModels'>;
const modelKey = (m: NonNullable<ModelContext['model']>) => `${m.provider}/${m.id}`;
function available(ctx: ModelContext) {
	return ctx.modelRegistry.getAvailable().filter(m => !ctx.scopedModels?.length || ctx.scopedModels.some(s => modelKey(s.model) === modelKey(m)));
}

type ModelEvents = Pick<ExtensionAPI['events'], 'emit'>;
type ThinkingProfile = {
	reasoning: true;
	thinkingLevelMap: NonNullable<ModelContext['model']>['thinkingLevelMap'];
	compat: Pick<OpenAICompletionsCompat, 'thinkingFormat' | 'chatTemplateKwargs'>;
};

// A model extension can supply the same thinking profile it would apply on
// selection. Only take reasoning fields; Pi owns routing, auth and scope.
function withThinkingProfile(model: NonNullable<ModelContext['model']>, events?: ModelEvents) {
	if (model.reasoning || model.api !== 'openai-completions' || !events) return model;
	let effective = model;
	events.emit('model:thinking-profile', {
		provider: model.provider, id: model.id, api: model.api,
		provide(profile: ThinkingProfile) {
			if (effective !== model || profile?.reasoning !== true || !profile.compat) return;
			const { thinkingFormat, chatTemplateKwargs } = profile.compat;
			effective = { ...model, reasoning: true,
				thinkingLevelMap: { ...model.thinkingLevelMap, ...profile.thinkingLevelMap },
				compat: { ...model.compat, thinkingFormat, chatTemplateKwargs } };
		}
	});
	return effective;
}

function selectedModel(ctx: ModelContext, key: string, events?: ModelEvents) {
	const current = ctx.model;
	if (key === 'inherit') return current;
	const catalog = available(ctx).find(m => modelKey(m) === key);
	// Pi's live model may have session-specific thinking levels and request
	// options absent from the catalog. Keep explicit choices scoped.
	if (catalog && current && current.provider === catalog.provider && current.id === catalog.id) return current;
	return catalog && withThinkingProfile(catalog, events);
}

function thinkingChoices(ctx: ModelContext, key: string, events: ModelEvents) {
	const model = selectedModel(ctx, key, events);
	return ['inherit', ...(model ? getSupportedThinkingLevels(model) : [])];
}

export function resolveWorkerModel(ctx: ModelContext, settings: DelegationSettings, role: Role, events?: ModelEvents) {
	const choice = settings.models[role];
	const model = selectedModel(ctx, choice.model, events);
	if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) throw Error(`Worker model unavailable: ${choice.model}`);
	const supported = getSupportedThinkingLevels(model);
	const thinking: ModelThinkingLevel = choice.thinking !== 'inherit' ? choice.thinking
		: model === ctx.model && ctx.thinkingLevel ? ctx.thinkingLevel
		: ctx.scopedModels?.find(s => modelKey(s.model) === modelKey(model))?.thinkingLevel ?? clampThinkingLevel(model, 'medium');
	if (!supported.includes(thinking)) throw Error(`${modelKey(model)} does not support ${thinking} thinking`);
	return { model, thinking, name: modelKey(model) };
}

const prefix = 'worker.';
export function isWorkerSetting(id: string) { return id.startsWith(prefix); }
export function isWorkerModelSetting(id: string) {
	return roles.some(role => id === `${prefix}${role}.model` || id === `${prefix}${role}.thinking`);
}
export function workerValues(settings: DelegationSettings) {
	return Object.fromEntries([
		[prefix + 'cycling', settings.cycling ? 'enabled' : 'disabled'], [prefix + 'approval', settings.approval],
		...keys(flags).map(key => [prefix + key, settings[key] ? 'enabled' : 'disabled']),
		...keys(limits).map(key => [prefix + key, String(settings[key])]),
		...roles.map(role => [`${prefix}${role}.tools`, JSON.stringify(settings.tools[role])]),
		...roles.flatMap(role => ['model', 'thinking'].map(field => [`${prefix}${role}.${field}`, settings.models[role][field as keyof Choice]]))
	]) as Record<string, string>;
}

export function applyWorkerValue(settings: DelegationSettings, id: string, value: string) {
	const [key, field] = id.slice(prefix.length).split('.');
	if (id === prefix + 'approval') return workerSettings({ ...settings, approval: value });
	if ((Object.hasOwn(flags, key!) || id === prefix + 'cycling') && (value === 'enabled' || value === 'disabled')) return workerSettings({ ...settings, [key!]: value === 'enabled' });
	if (Object.hasOwn(limits, key!) && value.trim()) return workerSettings({ ...settings, [key!]: Number(value) });
	const role = roles.find(r => r === key);
	if (role && field === 'tools') return workerSettings({ ...settings, tools: { ...settings.tools, [role]: JSON.parse(value) } });
	if (!role || (field !== 'model' && field !== 'thinking')) throw Error('Unknown worker setting or value');
	return workerSettings({ ...settings, models: { ...settings.models, [role]: { ...settings.models[role], [field]: value } } });
}

export function changeWorkerSetting(ctx: ExtensionContext, settings: DelegationSettings, items: SettingItem[], id: string, value: string, events: ModelEvents) {
	const next = applyWorkerValue(settings, id, value);
	if (!isWorkerModelSetting(id)) return next;
	const [role, field] = id.slice(prefix.length).split('.') as [Role, keyof Choice];
	const choice = next.models[role];
	const values = thinkingChoices(ctx, choice.model, events);
	if (field === 'thinking' && !values.includes(value)) throw Error('Unsupported thinking level for this model');
	if (field === 'model') {
		// Refresh the thinking choices in place without moving the selection.
		const row = items.find(item => item.id === `${prefix}${role}.thinking`)!;
		if (!values.includes(choice.thinking)) choice.thinking = 'inherit';
		row.values = values;
		row.currentValue = choice.thinking;
	}
	return next;
}

type NumberMenu = (label: string, current: string, validate: (v: string) => string | undefined, done: (value?: string) => void) => ReturnType<NonNullable<SettingItem['submenu']>>;
export function workerToolChoices(pi: Pick<ExtensionAPI, 'getActiveTools' | 'getAllTools'>) {
	const active = new Set(pi.getActiveTools());
	return pi.getAllTools().filter(t => !isRalphTool(t.name) && (
		t.exposure === 'codemode' || t.exposure === 'deferred' ||
		(active.has(t.name) && (t.name === 'codemode' || (t.exposure !== 'hidden' && t.exposure !== 'model-only')))
	)).sort((a, b) => a.name.localeCompare(b.name));
}

type ToolChoice = ReturnType<typeof workerToolChoices>[number];

// Group by the registering extension, not by package or a tool-name prefix.
// Keep MCP servers separate even when Pi registers them from one extension.
function toolGroups(available: ToolChoice[]) {
	const singles: string[] = [];
	const groups = new Map<string, { label: string; names: string[] }>();
	for (const { name, sourceInfo, namespace } of available) {
		const path = sourceInfo?.path;
		const server = namespace?.name.startsWith('mcp__') ? namespace.name : undefined;
		if (!path || (!server && path.startsWith('builtin:'))) {
			singles.push(name);
			continue;
		}
		const key = JSON.stringify([path, server]);
		const file = parse(path).name;
		const label = server ?? (file === 'index' ? basename(dirname(path)) : file);
		const group = groups.get(key) ?? { label: label.replace(/[\p{Cc}\p{Cf}]/gu, ''), names: [] };
		group.names.push(name);
		groups.set(key, group);
	}
	const multiple = [];
	for (const group of groups.values()) {
		if (group.names.length === 1) singles.push(group.names[0]!);
		else multiple.push(group);
	}
	return { singles: singles.sort(), multiple: multiple.sort((a, b) => a.label.localeCompare(b.label)) };
}

export function toolMenu(available: ToolChoice[], current: string, done: (value?: string) => void) {
	const selected = new Set<string>(JSON.parse(current));
	const { singles, multiple } = toolGroups(available);
	const rows: { value: string; label: string; names: string[] }[] = [];
	function row(title: string, names: string[], indent = '') {
		rows.push({
			value: String(rows.length), names,
			get label() {
				const count = names.filter(name => selected.has(name)).length;
				const mark = count === names.length ? 'x' : count ? '-' : ' ';
				return `${indent}[${mark}] ${title}${names.length > 1 ? ` (${count}/${names.length})` : ''}`;
			}
		});
	}
	for (const name of singles) row(name, [name]);
	for (const { label, names } of multiple) {
		row(label, names);
		for (const name of names) row(name, [name], '  ');
	}
	const active = new Set(available.map(t => t.name));
	for (const name of selected) if (!active.has(name)) row(name + ' (inactive)', [name]);
	const list = new SelectList([...rows, { value: '', label: 'Unset (use next scope)' }], 8, getSelectListTheme());
	list.onCancel = () => done();
	list.onSelect = item => done(item.value ? JSON.stringify([...selected]) : UNSET);
	return {
		invalidate: () => list.invalidate(),
		render: (width: number) => ['Space: toggle tool/group · Enter: save · Esc: cancel', ...list.render(width)],
		handleInput(data: string) {
			const value = list.getSelectedItem()?.value;
			if (matchesKey(data, Key.space) && value) {
				const { names } = rows[Number(value)]!;
				const clear = names.every(name => selected.has(name));
				for (const name of names) {
					if (clear) selected.delete(name);
					else selected.add(name);
				}
			} else list.handleInput(data);
		}
	};
}

export function workerItems(ctx: ExtensionContext, settings: DelegationSettings, numeric: NumberMenu, events: ModelEvents, pi: ExtensionAPI): SettingItem[] {
	return [
		...keys(flags).map(key => ({
			id: prefix + key, label: flags[key], description: ({
				enabled: 'Allow worker model calls, including automatic delegation of 4+ direct reads during loop work. Disabling cancels workers.',
				parallel: 'Off runs one worker at a time.',
				directEdits: 'Enable the implement role. Changes are immediate in the shared checkout, with no rollback.'
			})[key], currentValue: settings[key] ? 'enabled' : 'disabled', values: ['disabled', 'enabled']
		})),
		...keys(limits).map((key): SettingItem => {
			const [label, , max] = limits[key];
			const min = minimum(key);
			const range = min === 0 ? `1–${max}, 0 for unlimited` : `1–${max}`;
			const description = min === 0 ? `Starts per task or phase; standalone starts share a session cap. ${range}.` : `Set a session limit from 1 to ${max}.`;
			return { id: prefix + key, label, description, currentValue: String(settings[key]),
				submenu: (current, done) => numeric(`${label} (${range})`, current, v => {
					const n = Number(v);
					if (Number.isInteger(n) && n >= min && n <= max) return String(n);
					ctx.ui.notify(`Enter a whole number from ${min} to ${max}.`, 'error');
				}, done) };
		}),
		{ id: prefix + 'cycling', label: 'Worker cycling', description: 'Checkpoint and resume in fresh contexts within the same timeout.', currentValue: settings.cycling ? 'enabled' : 'disabled', values: ['disabled', 'enabled'] },
		{ id: prefix + 'approval', label: 'Parent approval', description: 'When to pause at a checkpoint for a parent decision.', currentValue: settings.approval, values: [...policies] },
		...roles.flatMap((role): SettingItem[] => [
			{ id: `${prefix}${role}.model`, label: `${role.charAt(0).toUpperCase()}${role.slice(1)} model`,
				get description() { return this.currentValue === 'inherit' ? 'Use the current Pi model, or select a specific model for this role.' : `Current model: ${this.currentValue}`; },
				currentValue: settings.models[role].model, submenu: (current, done) => {
					const values = ['inherit', ...available(ctx).map(modelKey), UNSET];
					const list = new SelectList(values.map(value => ({ value, label: value === UNSET ? 'Unset (use next scope)' : value })), 8, getSelectListTheme());
					list.setSelectedIndex(Math.max(0, values.indexOf(current)));
					list.onSelect = item => done(item.value);
					list.onCancel = () => done();
					return list;
				} },
			{ id: `${prefix}${role}.thinking`, label: `${role.charAt(0).toUpperCase()}${role.slice(1)} thinking`, description: 'Use the parent’s thinking level or the selected model’s default. Changing models resets incompatible levels.',
				currentValue: settings.models[role].thinking, values: thinkingChoices(ctx, settings.models[role].model, events) }
		]),
		...roles.map((role): SettingItem => ({
			id: `${prefix}${role}.tools`, label: role[0]!.toUpperCase() + role.slice(1) + ' tools',
			description: 'Choose Pi tools for this role. Selected tools act directly with your permissions.',
			currentValue: JSON.stringify(settings.tools[role]),
			submenu: (current, done) => toolMenu(workerToolChoices(pi), current, done)
		}))
	];
}
