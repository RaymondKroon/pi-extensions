import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { repoRoot } from './verification.ts';
import { clampThinkingLevel, getSupportedThinkingLevels, type ModelThinkingLevel } from '@earendil-works/pi-ai';
import { getSelectListTheme, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { SelectList, type SettingItem } from '@earendil-works/pi-tui';

export const roles = ['investigate', 'review', 'implement'] as const;
export type Role = typeof roles[number];
const flags = { enabled: 'Delegate work', parallel: 'Parallel workers', patches: 'Allow candidate patches' };
const limits = {
	maxAgents: ['Maximum workers', 3, 32],
	maxDelegationsPerTask: ['Delegations per task', 3, 100],
	maxAgentRuntimeSeconds: ['Worker timeout (seconds)', 300, 3600]
} as const;
const levels = ['inherit', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type Choice = { model: string; thinking: typeof levels[number] };
export type DelegationSettings = Record<keyof typeof flags, boolean> & Record<keyof typeof limits, number> & {
	models: Record<Role, Choice>;
};

const keys = <T extends object>(o: T) => Object.keys(o) as (keyof T)[];
function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid worker settings');
	return value as Record<string, unknown>;
}

export function workerSettings(value: unknown = {}): DelegationSettings {
	const raw = object(value);
	const config = { models: {} } as DelegationSettings;
	for (const key of keys(flags)) {
		if (raw[key] !== undefined && typeof raw[key] !== 'boolean') throw Error(`Invalid ${key}`);
		config[key] = raw[key] === true;
	}
	for (const key of keys(limits)) {
		const n = raw[key] === undefined ? limits[key][1] : raw[key];
		if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > limits[key][2]) throw Error(`Invalid ${key}`);
		config[key] = n;
	}
	const models = object(raw.models === undefined ? {} : raw.models);
	for (const role of roles) {
		const { model = 'inherit', thinking = 'inherit' } = object(models[role] === undefined ? {} : models[role]);
		if (typeof model !== 'string' || (model !== 'inherit' && !/^[^\s/]+\/\S+$/.test(model)) || !levels.some(l => l === thinking)) {
			throw Error(`Invalid ${role} model or thinking level`);
		}
		config.models[role] = { model, thinking: thinking as Choice['thinking'] };
	}
	return config;
}

// Permissions are never merged with defaults, project files or restored session entries.
// Bind them to the exact canonical directory, not every checkout on this machine.
function settingsPath(agentDir: string, cwd: string, create: boolean) {
	const root = realpathSync(cwd);
	const dir = join(realpathSync(agentDir), 'ralph');
	const file = join(dir, `workers-${createHash('sha256').update(root).digest('hex')}.json`);
	// No Git subprocess on startup for workspaces without a grant file.
	if (!create && !lstatSync(file).isFile()) throw Error('Unsafe worker settings file');
	const rel = relative(repoRoot(root) ?? root, dir);
	if (rel !== '..' && !rel.startsWith(`..${sep}`)) throw Error('Worker settings must live outside the workspace');
	if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!lstatSync(dir).isDirectory()) throw Error('Unsafe worker settings directory');
	return file;
}

export function loadWorkerSettings(agentDir: string, cwd: string) {
	try {
		const file = settingsPath(agentDir, cwd, false);
		return workerSettings(JSON.parse(readFileSync(file, 'utf8')));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return workerSettings();
		throw error;
	}
}

export function saveWorkerSettings(agentDir: string, cwd: string, settings: DelegationSettings) {
	const file = settingsPath(agentDir, cwd, true);
	const tmp = `${file}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify(workerSettings(settings), null, 2) + '\n', { flag: 'wx', mode: 0o600 });
		renameSync(tmp, file);
	} finally {
		rmSync(tmp, { force: true });
	}
}

type ModelContext = Pick<ExtensionContext, 'model' | 'modelRegistry' | 'thinkingLevel' | 'scopedModels'>;
const modelKey = (m: NonNullable<ModelContext['model']>) => `${m.provider}/${m.id}`;
function available(ctx: ModelContext) {
	return ctx.modelRegistry.getAvailable().filter(m => !ctx.scopedModels?.length || ctx.scopedModels.some(s => modelKey(s.model) === modelKey(m)));
}

export function resolveWorkerModel(ctx: ModelContext, settings: DelegationSettings, role: Role) {
	const choice = settings.models[role];
	const inherit = choice.model === 'inherit';
	const model = inherit ? ctx.model : available(ctx).find(m => modelKey(m) === choice.model);
	if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) throw Error(`Worker model unavailable: ${choice.model}`);
	const supported = getSupportedThinkingLevels(model);
	const thinking: ModelThinkingLevel = choice.thinking !== 'inherit' ? choice.thinking
		: inherit && ctx.thinkingLevel ? ctx.thinkingLevel
		: ctx.scopedModels?.find(s => modelKey(s.model) === modelKey(model))?.thinkingLevel ?? clampThinkingLevel(model, 'medium');
	if (!supported.includes(thinking)) throw Error(`${modelKey(model)} does not support ${thinking} thinking`);
	return { model, thinking, name: modelKey(model) };
}

const prefix = 'worker.';
export function isWorkerSetting(id: string) { return id.startsWith(prefix); }
export function changeWorkerSetting(settings: DelegationSettings, id: string, value: string) {
	const [key, field] = id.slice(prefix.length).split('.');
	if (Object.hasOwn(flags, key!)) return workerSettings({ ...settings, [key!]: value === 'enabled' });
	if (Object.hasOwn(limits, key!)) return workerSettings({ ...settings, [key!]: Number(value) });
	const role = roles.find(r => r === key);
	if (!role || (field !== 'model' && field !== 'thinking')) throw Error('Unknown worker setting');
	return workerSettings({ ...settings, models: { ...settings.models, [role]: { ...settings.models[role], [field]: value } } });
}

type NumberMenu = (label: string, current: string, validate: (v: string) => string | undefined, done: (value?: string) => void) => ReturnType<NonNullable<SettingItem['submenu']>>;
export function workerItems(ctx: ExtensionContext, settings: DelegationSettings, numeric: NumberMenu): SettingItem[] {
	const description = 'Worker permission for this directory only, independent of Save to. ';
	return [
		...keys(flags).map(key => ({
			id: prefix + key, label: flags[key], description: description + ({
				enabled: 'Allow model calls for isolated workers. Disable to cancel active workers.',
				parallel: 'Off runs one worker at a time.',
				patches: 'Allow workers to propose patches in temporary Git worktrees. Requires delegation.'
			})[key], currentValue: settings[key] ? 'enabled' : 'disabled', values: ['disabled', 'enabled']
		})),
		...keys(limits).map((key): SettingItem => {
			const [label, , max] = limits[key];
			return { id: prefix + key, label, description: `${description}Range 1–${max}.`, currentValue: String(settings[key]),
				submenu: (current, done) => numeric(`${label} (1–${max})`, current, v => {
					const n = Number(v);
					if (Number.isInteger(n) && n > 0 && n <= max) return String(n);
					ctx.ui.notify(`Enter a whole number from 1 to ${max}.`, 'error');
				}, done) };
		}),
		...roles.flatMap((role): SettingItem[] => [
			{ id: `${prefix}${role}.model`, label: `${role}: model`, description: description + 'Select a model or inherit the current Pi model.',
				currentValue: settings.models[role].model, submenu: (current, done) => {
					const values = ['inherit', ...available(ctx).map(modelKey)];
					const list = new SelectList(values.map(value => ({ value, label: value })), 8, getSelectListTheme());
					list.setSelectedIndex(Math.max(0, values.indexOf(current)));
					list.onSelect = item => done(item.value);
					list.onCancel = () => done();
					return list;
				} },
			{ id: `${prefix}${role}.thinking`, label: `${role}: thinking`, description: description + 'Inherit parent thinking, or use the selected override model’s default. Unsupported levels block dispatch.',
				currentValue: settings.models[role].thinking, values: [...levels] }
		])
	];
}
