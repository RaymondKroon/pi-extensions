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

test('model picker shows scroll direction and hidden counts, keeps selection on resize and can still add', () => {
	const models = Array.from({ length: 15 }, (_, i) => `p/m${i}`);
	let height = 10;
	const view = contextModels([...models, 'p/new'], models, () => ({ saved: '70%', inUse: '70% (Directory)' }),
		() => { throw Error('unexpected edit'); }, () => {}, () => {}, { current: 'p/m14', bold: row => `<b>${row}</b>`, height: () => height });
	const text = () => {
		const lines = view.render(42);
		expect(lines.length).toBeLessThanOrEqual(height);
		return lines.join('\n');
	};
	expect(text()).toContain('→ + Add model override');
	expect(text()).not.toContain('p/m14');
	expect(text()).toContain('↓ 10 more · ↑↓ scroll');
	for (let i = 0; i < 8; i++) view.handleInput('\x1b[B');
	expect(text()).toContain('↑ 5 above · ↓ 5 more');
	expect(text()).toContain('→ 70% p/m7');
	height = 14;
	expect(text()).toContain('→ 70% p/m7');
	for (let i = 0; i < 7; i++) view.handleInput('\x1b[B');
	expect(text()).toContain('↑ 6 above · ↑↓ scroll');
	expect(text()).not.toContain('more');
	expect(text()).toContain('  70% p/m13 (Directory)\n<b>→ 70% p/m14 (Directory)</b>');
	for (let i = 0; i < 15; i++) view.handleInput('\x1b[A');
	view.handleInput('\r');
	expect(text()).toContain('p/new');
	view.handleInput('\x1b');
	expect(text()).toContain('→ + Add model override');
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
