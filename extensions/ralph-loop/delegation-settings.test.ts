import { expect, test } from 'bun:test';
import { resolveWorkerModel, workerSettings } from './delegation-settings.ts';

test('disabled, serial, bounded defaults and invalid values fail closed', () => {
	expect(workerSettings()).toMatchObject({ enabled: false, patches: false, parallel: false, maxAgents: 3,
		maxDelegationsPerTask: 3, maxAgentRuntimeSeconds: 300 });
	for (const v of [{ enabled: 'true' }, { parallel: 1 }, { patches: [] }, { maxAgents: 0 }, { maxAgents: 1.5 },
		{ maxAgentRuntimeSeconds: Infinity }, { maxDelegationsPerTask: null }, { models: { implement: { model: 'bad' } } }]) {
		expect(() => workerSettings(v)).toThrow();
	}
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
