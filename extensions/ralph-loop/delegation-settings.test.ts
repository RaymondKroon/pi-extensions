import { expect, test } from 'bun:test';
import { applyWorkerValue, resolveWorkerModel, workerSettings, workerToolChoices, workerValues } from './delegation-settings.ts';

test('workers default to disabled, serial and uncapped per task; invalid values fail closed', () => {
	expect(workerSettings()).toMatchObject({ enabled: false, directEdits: false, parallel: false, maxAgents: 3,
		maxDelegationsPerTask: 0, maxAgentRuntimeSeconds: 300 });
	for (const v of [{ enabled: 'true' }, { parallel: 1 }, { directEdits: [] }, { tools: { investigate: ['ralph_todo'] } }, { maxAgents: 0 }, { maxAgents: 1.5 },
		{ maxAgentRuntimeSeconds: Infinity }, { maxAgentRuntimeSeconds: 0 }, { maxDelegationsPerTask: null },
		{ maxDelegationsPerTask: -1 }, { maxDelegationsPerTask: 101 }, { models: { implement: { model: 'bad' } } }]) {
		expect(() => workerSettings(v)).toThrow();
	}
});

test('role tool overrides round trip independently, including an empty loadout', () => {
	const base = workerSettings();
	expect(base.tools).toEqual({ investigate: ['read', 'codemode'], review: ['read', 'codemode'], implement: ['read', 'edit', 'write', 'codemode'] });
	const custom = applyWorkerValue(base, 'worker.review.tools', '["bash","mcp__demo","bash"]');
	expect(workerValues(custom)['worker.review.tools']).toBe('["bash","mcp__demo"]');
	expect(applyWorkerValue(custom, 'worker.investigate.tools', '[]').tools).toEqual({ ...custom.tools, investigate: [] });
});

test('picker includes active extensions and callable MCP tools, but not hidden, model-only or Ralph controls', () => {
	const tools = { read: 'direct', bash: 'direct', extension: 'direct', ralph_extra: 'direct', mcp__a: 'codemode', mcp__b: 'deferred',
		hidden: 'hidden', interactive: 'model-only', ralph_goal: 'direct', codemode: 'model-only' };
	expect(workerToolChoices({
		getAllTools: () => Object.entries(tools).map(([name, exposure]) => ({ name, exposure })) as never,
		getActiveTools: () => ['read', 'extension', 'ralph_extra', 'hidden', 'interactive', 'ralph_goal', 'codemode']
	})).toEqual(['codemode', 'extension', 'mcp__a', 'mcp__b', 'ralph_extra', 'read']);
});

test('explicit live model respects scope, explicit off and switching away from the session override', () => {
	const catalog = { provider: 'local', id: 'qwen', reasoning: false };
	const live = { ...catalog, reasoning: true, thinkingLevelMap: { high: null, xhigh: 'xhigh' } };
	const ctx = { model: live, thinkingLevel: 'xhigh', scopedModels: [],
		modelRegistry: { getAvailable: () => [catalog], hasConfiguredAuth: () => true } } as unknown as Parameters<typeof resolveWorkerModel>[0];
	const settings = workerSettings({ models: { review: { model: 'local/qwen' } } });
	expect(resolveWorkerModel(ctx, settings, 'review')).toMatchObject({ model: live, thinking: 'xhigh' });
	settings.models.review.thinking = 'off';
	expect(resolveWorkerModel(ctx, settings, 'review').thinking).toBe('off');
	Object.assign(ctx, { scopedModels: [{ model: { ...live, provider: 'other' } }] });
	expect(() => resolveWorkerModel(ctx, settings, 'review')).toThrow('unavailable');
	Object.assign(ctx, { scopedModels: [], model: { ...live, provider: 'other' } });
	settings.models.review.thinking = 'inherit';
	expect(resolveWorkerModel(ctx, settings, 'review')).toMatchObject({ model: catalog, thinking: 'off' });
});

test('thinking profiles are fresh, scoped and cannot change worker identity, routing or auth', () => {
	const catalog = { provider: 'local', id: 'target', api: 'openai-completions', baseUrl: 'http://localhost:9000', reasoning: false };
	const ctx = { model: { ...catalog, id: 'other' }, scopedModels: [],
		modelRegistry: { getAvailable: () => [catalog], hasConfiguredAuth: () => true } } as unknown as Parameters<typeof resolveWorkerModel>[0];
	const settings = workerSettings({ models: { implement: { model: 'local/target', thinking: 'xhigh' } } });
	let enabled = true, queries = 0;
	const events = { emit(name: string, data: unknown) {
		expect(name).toBe('model:thinking-profile');
		queries++;
		if (enabled) (data as { provide: (profile: unknown) => void }).provide({
			...catalog, reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' }, provider: 'other', id: 'different',
			baseUrl: 'http://localhost:8000', headers: { stale: 'old' }, compat: { thinkingFormat: 'chat-template' }
		});
	} };
	const resolve = () => resolveWorkerModel(ctx, settings, 'implement', events);
	expect(resolve().model).toMatchObject({ ...catalog, reasoning: true });
	expect(resolve().model).not.toHaveProperty('headers');
	expect(catalog.reasoning).toBeFalse();
	enabled = false;
	expect(resolve).toThrow('does not support');
	Object.assign(ctx, { scopedModels: [{ model: ctx.model }] });
	expect(resolve).toThrow('unavailable');
	expect(queries).toBe(3);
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
