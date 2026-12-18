import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { loadWorkerSettings, resolveWorkerModel, saveWorkerSettings, workerSettings } from './delegation-settings.ts';

test('disabled, serial, bounded defaults and invalid values fail closed', () => {
	expect(workerSettings()).toMatchObject({ enabled: false, patches: false, parallel: false, maxAgents: 3,
		maxDelegationsPerTask: 3, maxAgentRuntimeSeconds: 300 });
	for (const v of [{ enabled: 'true' }, { parallel: 1 }, { patches: [] }, { maxAgents: 0 }, { maxAgents: 1.5 },
		{ maxAgentRuntimeSeconds: Infinity }, { maxDelegationsPerTask: null }, { models: { implement: { model: 'bad' } } }]) {
		expect(() => workerSettings(v)).toThrow();
	}
});

test('permission grants are per canonical workspace, outside project control', () => {
	const root = mkdtempSync(join(tmpdir(), 'workers-'));
	try {
		const cwd = join(root, 'project');
		const other = join(root, 'other');
		const agent = join(root, 'agent');
		for (const d of [cwd, other, agent]) mkdirSync(d);
		const config = workerSettings({ enabled: true, parallel: true });
		writeFileSync(join(cwd, 'ralph-loop.json'), JSON.stringify(config));
		expect(loadWorkerSettings(agent, cwd).enabled).toBeFalse();
		expect(() => saveWorkerSettings(cwd, cwd, config)).toThrow('outside');
		execFileSync('git', ['init', '-q'], { cwd });
		const nested = join(cwd, 'nested');
		mkdirSync(nested);
		expect(() => saveWorkerSettings(cwd, nested, config)).toThrow('outside');
		saveWorkerSettings(agent, cwd, config);
		expect(loadWorkerSettings(agent, other).enabled).toBeFalse();
		expect(loadWorkerSettings(agent, cwd)).toEqual(config);
		symlinkSync(join(agent, 'ralph'), join(other, 'ralph'));
		expect(() => loadWorkerSettings(other, cwd)).toThrow('Unsafe');
	} finally { rmSync(root, { force: true, recursive: true }); }
});

test('role model selection resolves fresh from Pi and rejects unavailable or unsupported overrides', () => {
	const strong = { provider: 'one', id: 'strong', reasoning: true };
	const fast = { provider: 'two', id: 'org/fast', reasoning: false };
	const ctx = { model: strong, thinkingLevel: 'high', scopedModels: [],
		modelRegistry: { getAvailable: () => [fast, strong], hasConfiguredAuth: () => true } } as unknown as Parameters<typeof resolveWorkerModel>[0];
	const config = workerSettings({ models: { investigate: { model: 'two/org/fast' } } });
	expect(resolveWorkerModel(ctx, config, 'review')).toMatchObject({ model: strong, thinking: 'high' });
	expect(resolveWorkerModel(ctx, config, 'investigate')).toMatchObject({ model: fast, thinking: 'off' });
	Object.assign(ctx, { scopedModels: [{ model: strong }] });
	expect(() => resolveWorkerModel(ctx, config, 'investigate')).toThrow('unavailable');
	Object.assign(ctx, { model: fast, thinkingLevel: 'off', scopedModels: [] });
	expect(resolveWorkerModel(ctx, config, 'review').name).toBe('two/org/fast');
	config.models.investigate.thinking = 'high';
	expect(() => resolveWorkerModel(ctx, config, 'investigate')).toThrow('does not support');
	config.models.review.model = 'missing/provider';
	expect(() => resolveWorkerModel(ctx, config, 'review')).toThrow('unavailable');
});
