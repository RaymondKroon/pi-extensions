import { expect, test } from 'bun:test';
import { Type } from 'typebox';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, getCurrentTools, type Context } from '@earendil-works/pi-ai';
import { ApprovalBarrier } from './worker-approvals.ts';
import { WorkerSession } from './worker-session.ts';
import { WorkerPool, type LaunchCounts } from './delegation.ts';
import { workerSettings } from './delegation-settings.ts';
import { runWorker as runSession, type Assignment, type Selection } from './worker-runner.ts';
import { workerContextError } from './worker-context.ts';

const assignment: Assignment = { role: 'investigate', files: ['app.ts'], question: 'Where is main?', constraints: 'Read only.' };
const selection = { model: { provider: 'test', id: 'model', api: 'openai-completions', reasoning: true, input: ['text'], contextWindow: 80_000, maxTokens: 4000, cost: { input: 1 } }, thinking: 'low', name: 'test/model' } as Selection;
const readCall = (name = 'read', path = 'app.ts') => ({ type: 'toolCall', id: 'a', name, arguments: { path } });
const report = { type: 'text', text: JSON.stringify({ answer: 'Found main', evidence: ['app.ts:1'], gaps: [], blocked: false }) };
function provider(replies: unknown[][], seen: Context[] = [], cost = 0.01, totals: number[] = [], finalReason: 'stop' | 'length' = 'stop') {
	return { streamSimple: (_: unknown, ctx: Context) => {
		seen.push(structuredClone(ctx));
		const content = replies.shift()!;
		const stream = createAssistantMessageEventStream();
		const reason = content.some(c => (c as {type: string}).type === 'toolCall') ? 'toolUse' : finalReason;
		stream.push({ type: 'done', reason, message: { role: 'assistant', stopReason: reason,
			content, usage: { totalTokens: totals[seen.length - 1] ?? 30, cost: { total: cost } } } as never });
		return stream;
	} } as unknown as Parameters<typeof runWorker>[0];
}
const signal = new AbortController().signal;
type Runner = Parameters<typeof runSession>;
type Fake = (path: string) => Promise<string> | void;
function runWorker(registry: Pick<Runner[0], 'streamSimple'>, selection: Selection, assignment: Assignment,
	read: Fake, budget: Runner[3], progress: Runner[4], edit?: Fake,
	observer?: NonNullable<Runner[5]>['observer'], history?: string, cycling?: NonNullable<Runner[5]>['cycling'], codemode = false) {
	const tool = (name: string, run: Fake): ToolDefinition => ({
		name, label: name, description: name,
		parameters: Type.Object({ path: Type.String() }),
		execute: async (_, { path }) => {
			budget.check();
			return { content: [{ type: 'text', text: await run(path) ?? 'done' }], details: {} };
		}
	});
	return runSession({ hasConfiguredAuth: () => true, ...registry }, selection, assignment, budget, progress, {
		tools: [tool('read', read), ...(edit ? [tool('edit', edit)] : [])], observer, history, cycling, codemode
	});
}

test('a withdrawn handle is ignored only in the round that issued it', async () => {
	const barrier = new ApprovalBarrier(2);
	const point = { iteration: 1, progress: 'started', next: 'review', concern: false };
	const first = barrier.pause(0, point);
	void barrier.pause(1, point);
	const original = barrier.points().map(({ handle }) => ({ handle, action: 'continue' as const }));
	barrier.withdraw(1);
	barrier.settle(1);
	barrier.validate(original)();
	expect(await first).toEqual(original[0]!);

	const second = barrier.pause(0, { ...point, iteration: 2 });
	const current = { handle: barrier.points()[0]!.handle, action: 'finish' as const };
	for (const old of original) expect(() => barrier.validate([current, old])).toThrow('exactly one');
	barrier.validate([current])();
	expect(await second).toEqual(current);
});

test('reports the output limit even when the final model turn has no visible text', async () => {
	const result = await runWorker(provider([[readCall()], []], [], 0, [], 'length'),
		selection, assignment, async () => 'read result', budget(signal), () => {});
	expect(result).toMatchObject({ status: 'failed', requests: 2, report: 'Model response hit its output limit before producing a report.' });
});

test('a large read within the selected model budget does not force a checkpoint', async () => {
	const seen: Context[] = [];
	const large = { ...selection, model: { ...selection.model, contextWindow: 262_144 }, threshold: 0.8 };
	const result = await runWorker(provider([[readCall()], [report]], seen), large,
		assignment, async () => 'x'.repeat(300_000), budget(signal), () => {}, undefined, undefined, undefined,
		{ settings: workerSettings(), approve: async () => { throw Error('Unexpected checkpoint'); } });
	expect(result).toMatchObject({ status: 'reported', requests: 2 });
	expect(getCurrentTools(seen[1]!.messages).map(t => t.name)).toEqual(['read']);
	expect(JSON.stringify(seen[1])).toContain('x'.repeat(300_000));
});

test('checkpoint keeps the transcript but resumes with only the assignment, summary and steering', async () => {
	const seen: Context[] = [];
	const session = new WorkerSession();
	const checkpoint = { type: 'text', text: '```json\n' + JSON.stringify({ progress: 'checked main', next: 'review', concern: true }) + '\n```' };
	const result = await runWorker(provider([[readCall()], [checkpoint], [report]], seen, 0, [36000]), { ...selection, threshold: 0.5 },
		assignment, async () => 'private raw page', budget(signal), () => {}, undefined, { session }, undefined,
		{ settings: workerSettings(), approve: async () => ({ action: 'continue', steer: 'focus on entrypoint' }) });
	expect(result.status).toBe('reported');
	expect(seen).toHaveLength(3);
	expect(getCurrentTools(seen[1]!.messages)).toHaveLength(0);
	expect(seen[1]!.messages.at(-1)).toMatchObject({ role: 'system', sections: { 'ralph-worker-checkpoint': expect.stringContaining('Context checkpoint') } });
	expect(getCurrentTools(seen[2]!.messages).map(t => t.name)).toEqual(['read']);
	expect(JSON.stringify(seen[2])).not.toContain('If useful work remains and you can continue');
	expect(JSON.stringify(seen[2])).toContain('checked main');
	expect(JSON.stringify(seen[2])).toContain('focus on entrypoint');
	expect(JSON.stringify(seen[2])).not.toContain('private raw page');
	expect(session.inspect('evidence').join(' ')).toContain('private raw page');
});

test.each([false, true])('delivers a valid final report returned during checkpointing (blocked: %s)', async blocked => {
	const seen: Context[] = [];
	const notes: string[] = [];
	const findings = { answer: 'Checked the inventory', evidence: ['inventory.tsv:4'], gaps: ['Earlier migration not verified'], blocked };
	const response = { type: 'text', text: JSON.stringify({ ...findings, unexpected: 'DO NOT DELIVER' }) };
	const result = await runWorker(provider([[readCall()], [response]], seen, 0, [36000]), { ...selection, threshold: 0.5 },
		assignment, async () => 'private raw tool output', budget(signal), () => {}, undefined, { note: text => notes.push(text) }, undefined,
		{ settings: workerSettings(), approve: async () => { throw Error('Unexpected checkpoint approval'); } });
	const { answer, evidence, gaps } = findings;
	expect(result).toMatchObject({ status: blocked ? 'blocked' : 'reported', report: JSON.stringify({ answer, evidence, gaps }), requests: 2, calls: 1 });
	expect(seen).toHaveLength(2);
	expect(notes).toContain('Returned a final report during checkpoint');
});

test('an invalid checkpoint keeps the last validated handoff without leaking the invalid reply', async () => {
	const checkpoint = { type: 'text', text: JSON.stringify({ progress: 'Verified the first reference', next: 'Check the second', concern: false }) };
	const invalid = { type: 'text', text: JSON.stringify({ answer: 'DO NOT DELIVER', evidence: 'not an array', gaps: [], blocked: false }) };
	const seen: Context[] = [];
	const result = await runWorker(provider([[readCall()], [checkpoint], [readCall()], [invalid]], seen, 0, [36000, 50, 36000]),
		{ ...selection, threshold: 0.5 }, assignment, async () => 'result', budget(signal), () => {}, undefined, undefined, undefined,
		{ settings: workerSettings({ approval: 'Automatic' }), approve: async () => { throw Error('Unexpected checkpoint approval'); } });
	expect(result).toMatchObject({ status: 'failed', requests: 4 });
	expect(result.report).toContain('Invalid worker checkpoint: expected progress, next and concern, or a valid final report.');
	expect(result.report).toContain('Last checkpoint: {"iteration":1,"progress":"Verified the first reference"');
	expect(result.report).not.toContain('DO NOT DELIVER');
	expect(seen).toHaveLength(4);
});

test('automatic checkpoints stop with partial findings on stalls or the iteration ceiling', async () => {
	for (const maxWorkerIterations of [1, 4]) {
		const checkpoint = { type: 'text', text: JSON.stringify({ progress: 'same progress', next: 'review', concern: false }) };
		const result = await runWorker(provider([[readCall()], [checkpoint], [readCall()], [checkpoint]], [], 0, [36000, 50, 36000]),
			{ ...selection, threshold: 0.5 }, assignment, async () => 'page', budget(signal), () => {}, undefined, undefined, undefined,
			{ settings: workerSettings({ maxWorkerIterations, approval: 'Automatic' }), approve: async () => { throw Error(); } });
		expect(result.report).toContain(maxWorkerIterations === 1 ? 'iteration limit' : 'stalled');
		expect(result.report).toContain('same progress');
	}
});
const budget = (signal: AbortSignal) => ({ signal, check: () => signal.throwIfAborted(), elapsedMs: () => 0 });

test('isolated worker exposes only read, returns a compact validated report and charges each request once', async () => {
	const seen: Context[] = [];
	const result = await runWorker(provider([[readCall()], [report]], seen), selection, assignment, async () => 'raw file contents', budget(signal), () => {});
	expect(getCurrentTools(seen[0]!.messages).map(t => t.name)).toEqual(['read']);
	expect(seen[0]?.messages.map(m => m.role)).toEqual(['system', 'user']);
	expect(JSON.stringify(seen[1]?.messages)).toContain('raw file contents');
	expect(JSON.stringify(result)).not.toContain('raw file contents');
	expect(result).toMatchObject({ status: 'reported', requests: 2, calls: 1, tokens: 60, cost: 0.02 });
	expect(result.report).toContain('app.ts:1');
});

const script = (code: string) => ({ ...readCall('codemode'), arguments: { code } });
test('Pi codemode sees only session tools and keeps a separate store per worker', async () => {
	for (let i = 0; i < 2; i++) {
		const seen: Context[] = [];
		const code = "const prior = load('key'); store('key', 1); return [prior ?? 'empty', 'bash' in tools, await tools.read({path: 'other.ts'})]";
		const result = await runWorker(provider([[script(code)], [report]], seen), selection, assignment,
			async path => 'read ' + path, budget(signal), () => {}, undefined, undefined, undefined, undefined, true);
		expect(result.status).toBe('reported');
		expect(getCurrentTools(seen[0]!.messages).map(t => t.name).sort()).toEqual(['codemode', 'read']);
		expect(JSON.stringify(seen[1]?.messages.at(-1))).toMatch(/empty.*false.*read other.ts/s);
	}
});

test('Pi returns validation and tool errors to the worker, which can read outside starting paths and recover', async () => {
	const seen: Context[] = [], paths: string[] = [];
	const result = await runWorker(provider([[{ ...readCall(), arguments: {} }], [readCall()], [readCall('read', '../other.ts')], [report]], seen),
		selection, assignment, async path => {
			paths.push(path);
			if (paths.length === 1) throw Error('missing file');
			return 'found source';
		}, budget(signal), () => {});
	expect(result.status).toBe('reported');
	expect(paths).toEqual(['app.ts', '../other.ts']);
	expect(seen[1]?.messages.at(-1)).toMatchObject({ role: 'toolResult', isError: true });
	expect(JSON.stringify(seen[2]?.messages.at(-1))).toContain('missing file');
	expect(JSON.stringify(seen[3]?.messages.at(-1))).toContain('found source');
});

test('history-only sessions never expose configured tools or codemode', async () => {
	const seen: Context[] = [];
	await runWorker(provider([[report]], seen), selection, assignment, async () => 'private', budget(signal), () => {},
		undefined, undefined, 'previous report', undefined, true);
	expect(getCurrentTools(seen[0]!.messages)).toEqual([]);
});

test('Pi sessions supply distinct in-memory branches and steering reaches only the selected worker once', async () => {
	const sessions = [new WorkerSession(), new WorkerSession()];
	const seen: Context[][] = [[], []];
	const ids: string[][] = [[], []];
	const runs = sessions.map(async (session, i) => {
		const fake = provider([[{ type: 'thinking', thinking: 'HIDDEN' }, readCall()], [readCall()], [report]], seen[i]);
		return runWorker({ streamSimple: (model, context, options) => {
			ids[i]!.push(options!.sessionId!);
			return fake.streamSimple(model, context, options);
		} }, selection, assignment, async () => {
			if (!i && seen[i]!.length === 1) {
				expect(session.steer('   ')).toBeFalse();
				expect(session.steer('x'.repeat(2001))).toBeFalse();
				expect(session.steer('Look at exports')).toBeTrue();
				expect(session.steer('Do not overwrite')).toBeFalse();
			}
			return 'private-' + i;
		}, budget(signal), () => {}, undefined, { session });
	});
	const results = await Promise.all(runs);
	expect(results.map(r => r.status)).toEqual(['reported', 'reported']);
	expect(ids[0]![0]).not.toBe(ids[1]![0]);
	for (const [i, session] of sessions.entries()) {
		const manager = session.manager;
		expect(manager.getSessionFile()).toBeUndefined();
		expect(ids[i]).toEqual(Array(3).fill(manager.getSessionId()));
		const messages = manager.buildSessionContext().messages;
		expect(messages.slice(0, -1)).toEqual(seen[i]!.at(-1)!.messages);
		expect(messages.filter(m => m.role === 'user')).toHaveLength(i ? 1 : 2);
		expect(JSON.stringify(messages)).not.toContain('private-' + (1 - i));
		expect(session.inspect('compact').join('\n')).not.toMatch(/HIDDEN|private-/);
		expect(session.inspect('evidence').join('\n')).not.toContain('HIDDEN');
		expect(session.steer('relaunch')).toBeFalse();
	}
	expect(seen[0]![1]!.messages.at(-1)).toMatchObject({ role: 'user', content: 'Look at exports' });
	expect(JSON.stringify([seen[1], results])).not.toContain('Look at exports');
});

test('queued steering can extend an active turn but cannot grant tools or revive a cancelled session', async () => {
	for (const cancel of [false, true]) {
		const session = new WorkerSession();
		const controller = new AbortController();
		const seen: Context[] = [];
		const fake = provider([[report], [report]], seen);
		const result = await runWorker({ streamSimple: (model, context, options) => {
			if (!seen.length) {
				session.steer('Read unassigned.ts instead');
				if (cancel) controller.abort();
			}
			return fake.streamSimple(model, context, options);
		} }, selection, assignment, async () => { throw Error('unexpected'); }, budget(controller.signal), () => {}, undefined, { session });
		expect(result.status).toBe(cancel ? 'cancelled' : 'reported');
		expect(result.calls).toBe(0);
		expect(session.steer('again')).toBeFalse();
		expect(seen).toHaveLength(cancel ? 1 : 2);
		if (cancel) expect(session.inspect('compact').join('')).toContain('Steer not sent');
		else expect(getCurrentTools(seen[1]!.messages).map(t => t.name)).toEqual(['read']);
	}
});

test('the opt-in worker transcript includes replies and tool results, not thinking or tool error internals', async () => {
	const frames: string[] = [];
	const capture = (heading: string, text?: string) => frames.push(`${heading}: ${text ?? ''}`);
	const result = await runWorker(provider([[
		{ type: 'thinking', thinking: 'hidden reasoning' }, { type: 'text', text: 'I will inspect main.' }, readCall()
	], [report]]), selection, assignment, async () => 'raw file contents', budget(signal), () => {}, undefined, { transcript: capture });
	expect(frames.join('\n')).toContain('Tool call · read:');
	expect(frames).toContain('Assistant: I will inspect main.');
	expect(frames).toContain('read · result: raw file contents');
	expect(frames.join('\n')).not.toContain('hidden reasoning');
	expect(JSON.stringify(result)).not.toContain('raw file contents');
	await runWorker(provider([[readCall()], [report]]), selection, assignment,
		async () => { throw Error('private tool error'); }, budget(signal), () => {}, undefined, { transcript: capture });
	expect(frames).toContain('read · failed: ');
	expect(frames.join('\n')).not.toContain('private tool error');
});

test('an over-budget worker stops after a direct edit without replay or a successful report', async () => {
	const seen: Context[] = [];
	let edits = 0;
	const edit = { ...readCall('edit'), id: 'apply', arguments: { path: 'app.ts', oldText: 'old', newText: 'new' } };
	const task = { ...assignment, role: 'implement', writes: ['app.ts'] } as const;
	const result = await runWorker(provider([[readCall()], [edit], [report]], seen, 0.01, [30, 5500]),
		{ ...selection, model: { ...selection.model, contextWindow: 8000 } }, task,
		async () => 'old', budget(signal), () => {}, () => { edits++; });
	expect(edits).toBe(1);
	expect(seen).toHaveLength(2);
	expect(result).toMatchObject({ status: 'failed', calls: 2, requests: 2, tokens: 5530 });
	expect(result.report).toContain('Worker context limit reached');
});

test('worker context estimates account for provider usage, multibyte input and reply reserve', () => {
	const assistant = { role: 'assistant', content: [], stopReason: 'toolUse',
		usage: { input: 400, output: 100, cacheRead: 4900, cacheWrite: 20, totalTokens: 500 } } as Context['messages'][number];
	const tail = { role: 'user', content: 'a'.repeat(300), timestamp: 2 } as const;
	expect(workerContextError({ messages: [assistant, tail] }, 8000, 2048)).toContain('estimated 5532 input tokens, budget 5152');
	expect(workerContextError({ messages: [assistant, tail] }, 8000, 1024)).toBeUndefined();
	const context = (content: string): Context => ({ messages: [{ ...tail, content }] });
	expect(workerContextError(context('x'.repeat(4000)), 8000, 2048)).toBeUndefined();
	expect(workerContextError(context('x'.repeat(4000)), 8000, 2048, 0.5, 800)).toContain('budget 1152');
	expect(workerContextError(context('x'.repeat(200000)), 256000, 2048, 0.5)).toBeUndefined();
	expect(workerContextError(context('漢'.repeat(4000)), 8000, 2048)).toContain('estimated 6679 input tokens');
	const large = context('漢'.repeat(90_000));
	expect(workerContextError(large, 256_000, 2048, 0.8, 3000)).toBeUndefined();
	expect(workerContextError(large, 256_000, 2048, 0.5, 3000)).toContain('Worker context limit reached');
});

test('invalid reports do not leak arbitrary provider output', async () => {
	const bad = await runWorker(provider([[{ type: 'text', text: 'untrusted' }]]), selection, assignment, async () => '', budget(signal), () => {});
	expect(bad.status).toBe('failed');
	expect(bad.report).not.toContain('untrusted');
});

test('missing pricing, actual zero cost and cancelled requests are distinct', async () => {
	for (const [price, expected] of [[0, null], [1, 0]]) {
		const registry = provider([[report]], [], 0);
		const result = await runWorker(registry as never, { ...selection, model: { ...selection.model, cost: { ...selection.model.cost, input: price! } } }, assignment, async () => '', budget(signal), () => {});
		expect(result.cost).toBe(expected);
	}
	const controller = new AbortController();
	const started = Promise.withResolvers<void>();
	const slow = { streamSimple: () => { started.resolve(); return createAssistantMessageEventStream(); } };
	const pending = runWorker(slow as never, selection, assignment, async () => '', budget(controller.signal), () => {});
	await started.promise;
	controller.abort(new Error('Worker deadline exceeded'));
	expect(await pending).toMatchObject({ status: 'cancelled', report: 'Worker timed out', tokens: null, cost: null });
});



for (const phase of ['dispatch', 'after read', 'before edit', 'reply']) {
	test(`monotonic worker deadlines without a timer tick: ${phase}`, async () => {
		let ms = 100;
		const pool = new WorkerPool(() => ms);
		const slot = pool.reserve(workerSettings({ enabled: true, maxAgentRuntimeSeconds: 1 }), 'task:1', {}, () => {});
		const seen: Context[] = [];
		const edit = { ...readCall('edit'), arguments: { path: 'app.ts', oldText: 'x', newText: 'y' } };
		const calls = phase === 'reply' ? [report] : phase === 'before edit' ? [readCall(), edit] : [readCall()];
		if (phase === 'dispatch') ms += 1000;
		let edits = 0;
		const result = await runWorker(provider([calls, [report]], seen), selection, { ...assignment, role: 'implement', writes: assignment.files },
			async () => { ms += 1000; return 'x'; }, slot, (_, activity) => { if (phase === 'reply' && activity === 'Checking response') ms += 1000; }, () => { edits++; });
		expect(result).toMatchObject({ status: 'cancelled', report: 'Worker timed out', elapsedMs: 1000 });
		expect(seen).toHaveLength(phase === 'dispatch' ? 0 : 1);
		expect(edits).toBe(0);
		slot.release();
		expect(pool.active).toBe(0);
	});
}

test('default worker launches are unlimited but still count toward a later explicit cap', () => {
	const pool = new WorkerPool();
	const settings = workerSettings({ enabled: true });
	let counts: LaunchCounts = {};
	const start = () => pool.reserve(settings, 'task:1', counts, next => { counts = next; });
	for (let i = 0; i < 101; i++) start().release();
	expect(counts['task:1']).toBe(101);
	settings.maxDelegationsPerTask = 3;
	expect(start).toThrow('Delegations per task: 3');
	settings.maxDelegationsPerTask = 0;
	start().release();
	expect(counts['task:1']).toBe(102);
});

test('changing concurrency limits governs starts, never evicts or refunds admitted workers', () => {
	const pool = new WorkerPool();
	const settings = workerSettings({ enabled: true, parallel: true, maxAgents: 2, maxDelegationsPerTask: 3 });
	let counts: LaunchCounts = {};
	const start = (key = 'task:1') => pool.reserve(settings, key, counts, next => { counts = next; });
	const a = start(), b = start();
	expect(pool.active).toBe(2);
	expect(() => start('task:2')).toThrow('capacity');
	settings.maxAgents = 1;
	a.release();
	expect(b.signal.aborted).toBeFalse();
	expect(() => start()).toThrow('capacity');
	settings.maxAgents = 3;
	settings.parallel = false;
	expect(() => start()).toThrow('capacity');
	settings.parallel = true;
	const c = start();
	expect(() => start()).toThrow('limit');
	const d = start('task:2');
	expect(counts).toEqual({ 'task:1': 3, 'task:2': 1 });
	pool.cancel();
	for (const slot of [b, c, d]) {
		expect(slot.signal.aborted).toBeTrue();
		slot.release();
	}
	expect(pool.active).toBe(0);
});

test('reserve before dispatch, release on failure, retain task and phase charges across contexts', () => {
	const pool = new WorkerPool();
	const settings = workerSettings({ enabled: true, maxDelegationsPerTask: 1 });
	let counts: LaunchCounts = {};
	const start = (key = 'task:1') => pool.reserve(settings, key, counts, next => { counts = next; });
	const slot = start();
	expect(() => start('task:2')).toThrow('capacity');
	pool.cancel();
	expect(slot.signal.aborted).toBeTrue();
	slot.release();
	expect(start).toThrow('limit');
	start('planning').release();
	expect(() => start('planning')).toThrow('limit');
	start('review').release();
	expect(() => pool.reserve(settings, 'task:3', counts, () => { throw Error('save'); })).toThrow('save');
	expect(pool.active).toBe(0);
	expect(counts).toEqual({ 'task:1': 1, planning: 1, review: 1 });
});
