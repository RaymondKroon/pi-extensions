import { expect, test } from 'bun:test';
import { changeOverride, resolveSetting } from './config-scopes.ts';
import { contextModels } from './ralph-settings.ts';

test('additive model precedence and removal before default fallback', () => {
	const profiles = { session: { default: '60%' }, directory: changeOverride({}, 'p/a', '45%', false), global: { 'p/a': '70%' }, builtIn: {} };
	const get = (key: string) => resolveSetting(profiles, key, () => true, 'default');
	expect(get('p/a')?.scope).toBe('directory');
	profiles.directory = changeOverride(profiles.directory, 'p/a', undefined, true);
	expect(get('p/a')?.scope).toBe('global');
	expect(get('p/b')?.scope).toBe('session');
});

test('model picker lists overrides first, searches available models and edits the chosen key', () => {
	let saved: string[] = [];
	const view = contextModels(['p/a', 'p/b', 'q/c'], ['p/a'], () => ({ saved: 'Unset', inUse: '50% (Global)' }),
		(_, done) => ({ render: () => [], invalidate() {}, handleInput: () => done('70%') }),
		(...args) => { saved = args; }, () => {});
	expect(view.render(80).join(' ')).not.toContain('q/c');
	for (const key of ['\r', 'q', '\r', '\r']) view.handleInput(key);
	expect(saved).toEqual(['q/c', '70%']);
});
