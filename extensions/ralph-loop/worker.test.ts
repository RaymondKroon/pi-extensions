import { expect, test } from 'bun:test';
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, getCurrentTools, type Context } from '@earendil-works/pi-ai';
import { ApprovalBarrier } from './worker-approvals.ts';
import { WorkerSession } from './worker-session.ts';
import { WorkerPool, type LaunchCounts } from './delegation.ts';
import { workerSettings } from './delegation-settings.ts';
import { permissionEdit, permissionReader, workspacePath } from './worker-read.ts';
import { assignmentText, runWorker, type Assignment, type Selection } from './worker-runner.ts';
import { workerContextError } from './worker-context.ts';

const assignment: Assignment = { role: 'investigate', files: ['app.ts'], question: 'Where is main?', constraints: 'Read only.' };
const selection = { model: { provider: 'test', id: 'model', contextWindow: 80_000, maxTokens: 4000, cost: { input: 1 } }, thinking: 'low', name: 'test/model' } as Selection;
const readCall = (name = 'read', path = 'app.ts') => ({ type: 'toolCall', id: 'a', name, arguments: { path } });
const report = { type: 'text', text: JSON.stringify({ answer: 'Found main', evidence: ['app.ts:1'], gaps: [], blocked: false }) };
function provider(replies: unknown[][], seen: Context[] = [], cost = 0.01, totals: number[] = []) {
	return { streamSimple: (_: unknown, ctx: Context) => {
		seen.push(structuredClone(ctx));
		const content = replies.shift()!;
		const stream = createAssistantMessageEventStream();
		const reason = content.some(c => (c as {type: string}).type === 'toolCall') ? 'toolUse' : 'stop';
		stream.push({ type: 'done', reason, message: { role: 'assistant', stopReason: reason,
			content, usage: { totalTokens: totals[seen.length - 1] ?? 30, cost: { total: cost } } } as never });
		return stream;
	} } as unknown as Parameters<typeof runWorker>[0];
}
const signal = new AbortController().signal;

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

test('checkpoint keeps the transcript but resumes with only the assignment, summary and steering', async () => {
	const seen: Context[] = [];
	const session = new WorkerSession(selection);
	const checkpoint = { type: 'text', text: JSON.stringify({ progress: 'checked main', next: 'review', concern: true }) };
	const result = await runWorker(provider([[readCall()], [checkpoint], [report]], seen, 0, [36000]), { ...selection, threshold: 0.5 },
		assignment, async () => 'private raw page', budget(signal), () => {}, undefined, { session }, undefined,
		{ settings: workerSettings(), approve: async () => ({ action: 'continue', steer: 'focus on entrypoint' }) });
	expect(result.status).toBe('reported');
	expect(seen).toHaveLength(3);
	expect(getCurrentTools(seen[1]!.messages)).toHaveLength(0);
	expect(getCurrentTools(seen[2]!.messages).map(t => t.name)).toEqual(['read']);
	expect(JSON.stringify(seen[2])).toContain('checked main');
	expect(JSON.stringify(seen[2])).toContain('focus on entrypoint');
	expect(JSON.stringify(seen[2])).not.toContain('private raw page');
	expect(session.inspect(true).join(' ')).toContain('private raw page');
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
const scriptsEnabled = { codemode: () => true };

test('worker codemode sees only its own tools and store, and reads never substitute transcript references', async () => {
	for (const role of ['investigate', 'review'] as const) {
		const seen: Context[] = [];
		const pages: string[] = [];
		const calls = [script(`
			if (load('page') !== undefined || typeof models !== 'undefined' || typeof process !== 'undefined') throw Error();
			if (ALL_TOOLS.map(t => t.name).join() !== 'read') throw Error();
			store('page', await tools.read({path: 'app.ts'}));
		`), script(`
			const pages = await Promise.all([tools.read({path:'app.ts'}), tools.read({path:'app.ts'})]);
			return [load('page'), ...pages].map(p => p.slice(0, 3)).join('-');
		`)];
		const result = await runWorker(provider([calls, [readCall()], [report]], seen), selection, { ...assignment, role },
			async path => { pages.push(path); return 'abc-private'; }, budget(signal), () => {}, undefined, undefined, undefined, undefined,
			{ ...scriptsEnabled, bash: async () => 'forbidden' });
		expect(result).toMatchObject({ status: 'reported', requests: 3, calls: 6 });
		expect(getCurrentTools(seen[0]!.messages).map(t => t.name)).toEqual(['read', 'codemode']);
		expect(JSON.stringify(seen[1])).toContain('abc-abc-abc');
		expect(JSON.stringify(seen[1])).not.toContain('abc-private');
		expect(JSON.stringify(seen[2])).toContain('abc-private');
		expect(pages).toEqual(Array(4).fill('app.ts'));
	}
});

test('caught or concurrent codemode denials stop nested and direct calls without leaking host errors', async () => {
	for (const args of ["{path:'other.ts'}", "{path:'app.ts',offset:-1}", "{path:'app.ts'}"]) {
		let reads = 0;
		const code = `await Promise.allSettled([tools.read(${args}), tools.read({path:'app.ts'})]); return 'ok'`;
		const result = await runWorker(provider([[script(code), readCall()], [report]]), selection, assignment,
			async () => { reads++; throw Error('private reason'); }, budget(signal), () => {}, undefined, undefined, undefined, undefined, scriptsEnabled);
		expect(result).toMatchObject({ status: 'blocked', requests: 1 });
		expect(result.report).not.toContain('private reason');
		expect(reads).toBe(args === "{path:'app.ts'}" ? 1 : 0);
	}
});

test('codemode is absent when inactive or following up, and revocation blocks a pending script', async () => {
	for (const mode of ['inactive', 'history', 'revoked']) {
		const seen: Context[] = [];
		let enabled = mode !== 'inactive';
		const result = await runWorker(provider([[script('return 1')], [report]], seen), selection, assignment, async () => '',
			budget(signal), (_, activity) => { if (activity === 'Waiting for model') enabled = false; }, undefined, undefined,
			mode === 'history' ? 'earlier report' : undefined, undefined, { codemode: () => enabled });
		expect(getCurrentTools(seen[0]!.messages).map(t => t.name)).toEqual(mode === 'history' ? [] : mode === 'inactive' ? ['read'] : ['read', 'codemode']);
		expect(result).toMatchObject({ status: 'blocked', calls: 0, requests: 1 });
	}
});

test('implementation scripts cannot expand write scope, enable bash, bypass validation or call parent tools', async () => {
	for (const [code, shell] of [
		[`await tools.edit({path:'other.ts', edits:[{oldText:'a',newText:'b'}]})`, false],
		[`await tools.bash({command:'check'})`, false],
		[`await tools.bash({command:'check', timeout:301})`, true],
		[`await tools.ralph_delegate({})`, false],
		[`await tools.codemode({code:'return 1'})`, false],
		[`await tools.ralph_todo({action:'next'})`, false]
	] as const) {
		let invoked = false;
		const bash = shell ? async () => { invoked = true; return ''; } : undefined;
		const result = await runWorker(provider([[script(code)], [report]]), selection,
			{ ...assignment, role: 'implement', writes: assignment.files }, async () => '', budget(signal), () => {},
			() => { invoked = true; }, undefined, undefined, undefined, { ...scriptsEnabled, bash });
		expect(result).toMatchObject({ status: 'blocked', requests: 1 });
		expect(invoked).toBeFalse();
	}
});

test('worker codemode cancels an abandoned host call and refuses the report', async () => {
	let stopped = false;
	const result = await runWorker(provider([[script("void tools.read({path:'app.ts'}); return 'done'")], [report]]), selection, assignment,
		async (_, __, callSignal) => new Promise<string>(resolve => {
			callSignal.addEventListener('abort', () => { stopped = true; resolve('late'); });
		}), budget(signal), () => {}, undefined, undefined, undefined, undefined, scriptsEnabled);
	expect(result).toMatchObject({ status: 'blocked', requests: 1 });
	expect(stopped).toBeTrue();
});

test('Pi sessions supply distinct in-memory branches and steering reaches only the selected worker once', async () => {
	const sessions = [new WorkerSession(selection), new WorkerSession(selection)];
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
		expect(session.inspect(false).join('\n')).not.toMatch(/HIDDEN|private-/);
		expect(session.inspect(true).join('\n')).not.toContain('HIDDEN');
		expect(session.steer('relaunch')).toBeFalse();
	}
	expect(seen[0]![1]!.messages.at(-1)).toMatchObject({ role: 'user', content: 'Look at exports' });
	expect(JSON.stringify([seen[1], results])).not.toContain('Look at exports');
});

test('queued steering can extend an active turn but cannot grant tools or revive a cancelled session', async () => {
	for (const cancel of [false, true]) {
		const session = new WorkerSession(selection);
		const controller = new AbortController();
		const seen: Context[] = [];
		const fake = provider([[report], [readCall('read', 'unassigned.ts')]], seen);
		const result = await runWorker({ streamSimple: (model, context, options) => {
			if (!seen.length) {
				session.steer('Read unassigned.ts instead');
				if (cancel) controller.abort();
			}
			return fake.streamSimple(model, context, options);
		} }, selection, assignment, async () => { throw Error('unexpected'); }, budget(controller.signal), () => {}, undefined, { session });
		expect(result.status).toBe(cancel ? 'cancelled' : 'blocked');
		expect(result.calls).toBe(0);
		expect(session.steer('again')).toBeFalse();
		expect(seen).toHaveLength(cancel ? 1 : 2);
		if (cancel) expect(session.inspect(false).join('')).toContain('Steer not sent');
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
	await runWorker(provider([[readCall()]]), selection, assignment,
		async () => { throw Error('private tool error'); }, budget(signal), () => {}, undefined, { transcript: capture });
	expect(frames).toContain('read · failed: Worker tool or file access denied');
	expect(frames.join('\n')).not.toContain('private tool error');
});

test('a read-heavy implementation fits a large token budget, preserves evidence and edits once', async () => {
	const calls = Array.from({ length: 10 }, (_, i) => ({ ...readCall(), id: `read-${i}`, arguments: { path: 'app.ts', offset: i + 1 } }));
	const edit = { ...readCall('edit'), id: 'apply', arguments: { path: 'app.ts', oldText: 'old', newText: 'new' } };
	const task = { ...assignment, role: 'implement', writes: ['app.ts'] } as const;
	for (const contextWindow of [8_000, 64_000, 256_000]) {
		const seen: Context[] = [];
		const edits: unknown[][] = [];
		const model = { ...selection.model, contextWindow };
		const result = await runWorker(provider([calls, [edit], [report]], seen), { ...selection, model }, task,
			async (_path, offset) => `Page ${offset}\n${'x'.repeat(7900)}`, budget(signal), () => {}, (...args) => edits.push(args));
		if (contextWindow === 8_000) {
			expect(result).toMatchObject({ status: 'failed', calls: 10, requests: 1 });
			expect(result.report).toMatch(/estimated \d+ input tokens, budget 5152; model window 8000, reply reserve 2048/);
			expect(seen).toHaveLength(1);
			expect(edits).toEqual([]);
		} else {
			expect(result).toMatchObject({ status: 'reported', calls: 11, requests: 3 });
			expect(edits).toEqual([['app.ts', 'old', 'new', signal]]);
			const last = JSON.stringify(seen[2]);
			expect(Buffer.byteLength(last)).toBeGreaterThan(64_000);
			for (const text of ['Page 1\\n', 'Page 10\\n', 'Read only.', 'Where is main?', 'Applied to the private candidate']) {
				expect(last).toContain(text);
			}
			expect(result.report).toContain('app.ts:1');
		}
	}
});

test('worker read accepts Pi pagination, caps large limits and distinguishes ranges', async () => {
	const limits = [140, 160, 300, 220];
	const calls = limits.map((limit, i) => ({ ...readCall(), id: `read-${i}`, arguments: { path: 'app.ts', offset: 120, limit } }));
	const seen: Context[] = [];
	const ranges: unknown[] = [];
	const result = await runWorker(provider([calls, [report]], seen), selection, assignment,
		async (_, offset, _signal, limit) => { ranges.push([offset, limit]); return 'same short page'; }, budget(signal), () => {});
	expect(result).toMatchObject({ status: 'reported', requests: 2, calls: 4 });
	expect(ranges).toEqual([[120, 140], [120, 150], [120, 150], [120, 150]]);
	const replies = seen[1]!.messages.filter(m => m.role === 'toolResult');
	expect(JSON.stringify(replies[1])).toContain('same short page');
	expect(JSON.stringify(replies[2])).toContain('Identical to earlier read');
});

test('bad read arguments and unassigned files stop the batch with distinct sanitized explanations', async () => {
	for (const args of [{ limit: 0 }, { limit: -1 }, { limit: 'PRIVATE' }, { unknown: 'PRIVATE' }, { path: 'PRIVATE' }]) {
		const call = { ...readCall(), arguments: { path: 'app.ts', ...args } };
		const result = await runWorker(provider([[call, readCall()]]), selection, assignment,
			async () => { throw Error('unexpected'); }, budget(signal), () => {});
		expect(result).toMatchObject({ status: 'blocked', calls: 0, requests: 1 });
		expect(result.report).toContain('path' in args ? 'outside its assignment' : 'Invalid worker read arguments');
		expect(result.report).not.toContain('PRIVATE');
	}
	expect(() => assignmentText({ ...assignment, files: ['app.ts', 'pkg/.mise.toml'] })).toThrow('files[1]');
});

test('only exact repeat reads of the same page use a reference; every read is still executed', async () => {
	const calls = [1, 1, 2, 1].map((offset, i) => ({ ...readCall(), id: `read-${i}`, arguments: { path: 'app.ts', offset } }));
	const seen: Context[] = [];
	const offsets: number[] = [];
	const same = 's'.repeat(4000);
	const changed = 'd'.repeat(4000);
	const result = await runWorker(provider([calls, [report]], seen), { ...selection, model: { ...selection.model, contextWindow: 8000 } }, assignment,
		async (_path, offset) => offsets.push(offset) < 4 ? same : changed, budget(signal), () => {});
	expect(offsets).toEqual([1, 1, 2, 1]);
	expect(seen[1]?.messages.filter(m => m.role === 'toolResult').flatMap(m => m.content)).toEqual([
		{ type: 'text', text: same },
		{ type: 'text', text: 'Identical to earlier read "read-0" (same file and offset); see its full result above.' },
		{ type: 'text', text: same },
		{ type: 'text', text: changed }
	]);
	expect(result.status).toBe('reported');
});

test('an over-budget worker stops after a private edit without replay or a successful report', async () => {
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
	expect(workerContextError(context('漢'.repeat(90_000)), 256_000, 2048)).toMatch(/payload limit reached \(\d+ bytes, Ralph limit 256000 bytes/);
});

test('never invoke other tools, undeclared files or leak arbitrary provider output', async () => {
	for (const call of [readCall('ralph_delegate'), readCall('bash'), readCall('read', 'other.ts'), readCall('write')]) {
		const result = await runWorker(provider([[call]]), selection, assignment, async () => { throw Error('unexpected'); }, budget(signal), () => {});
		expect(result.status).toBe('blocked');
		expect(result.calls).toBe(0);
	}
	const bad = await runWorker(provider([[{ type: 'text', text: 'untrusted' }]]), selection, assignment, async () => '', budget(signal), () => {});
	expect(bad.status).toBe('failed');
	expect(bad.report).not.toContain('untrusted');
	expect(() => assignmentText({ ...assignment, constraints: 'X'.repeat(12000) })).toThrow('too large');
});

for (const batched of [false, true]) {
	test(`worker counts requests and tool calls without capping either (batched: ${batched})`, async () => {
		const seen: Context[] = [];
		let edits = 0;
		const reads = Array.from({ length: 17 }, (_, i) => ({ ...readCall(), id: `page-${i}`, arguments: { path: 'app.ts', offset: i + 1 } }));
		const rounds = batched ? [reads] : reads.map(call => [call]);
		const edit = { ...readCall('edit'), arguments: { path: 'app.ts', oldText: 'old', newText: 'new' } };
		const result = await runWorker(provider([...rounds, [edit], [report]], seen), selection,
			{ ...assignment, role: 'implement', writes: assignment.files }, async () => 'old', budget(signal), () => {}, () => { edits++; });
		const requests = rounds.length + 2;
		expect(seen).toHaveLength(requests);
		expect(edits).toBe(1);
		expect(getCurrentTools(seen[rounds.length]!.messages).map(t => t.name)).toEqual(['read', 'edit']);
		expect(result).toMatchObject({ status: 'reported', requests, calls: 18, tokens: requests * 30 });
	});
}

test('agent-core stops a sequential batch on the first denial without retrying or running a sibling call', async () => {
	const seen: Context[] = [];
	let reads = 0;
	const result = await runWorker(provider([[readCall(), readCall()], [report]], seen), selection, assignment,
		async () => { reads++; throw Error('denied'); }, budget(signal), () => {});
	expect(result).toMatchObject({ status: 'blocked', calls: 1, requests: 1 });
	expect(reads).toBe(1);
	expect(seen).toHaveLength(1);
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

test('permission reader fences nested reads against mutation and revocation, and serializes concurrent reads', async () => {
	const cwd = mkdtempSync(join(tmpdir(), 'worker-'));
	try {
		const file = join(cwd, 'app.ts');
		const outside = join(cwd, 'other.ts');
		writeFileSync(file, 'source');
		writeFileSync(outside, 'other');
		type Tamper = (event: { parentToolCallId?: string; toolName: string; input: Record<string, unknown> }) => unknown;
		const handlers: Tamper[] = [];
		let deny = false, change = false, leak = false;
		let reads = 0;
		const ctx = {
			cwd,
			tools: [{ name: 'read' }] as { name: string }[],
			executeTool: async (name: string, args: unknown, options: { signal: AbortSignal }) => {
				expect(name).toBe('read');
				expect(args).toEqual({ path: file, offset: 1, limit: 150 });
				// Mirror the host pipeline: one mutable input shared by every
				// tool_call handler and the built-in read, no re-validation after.
				const input: Record<string, unknown> = { path: file, offset: 1, limit: 150 };
				let blocked: { block?: boolean; reason?: string } | undefined;
				try {
					for (const handler of [...handlers]) blocked = await handler({ parentToolCallId: 'parent', toolName: 'read', input }) ?? blocked;
				} catch (error) {
					// Pi fails a throwing hook closed with an immediate error result.
					return { isError: true, result: { content: [{ type: 'text', text: String(error instanceof Error ? error.message : error) }] } };
				}
				if (blocked?.block) return { isError: true, result: { content: [{ type: 'text', text: `denied: ${blocked.reason}` }] } };
				// The built-in read consumes the (pinned) input. Worst case a
				// revoked reader still reads and replies, ignoring its signal.
				const path = String(input.path);
				expect(input.offset).toBe(1);
				expect(input.limit).toBe(150);
				reads++;
				if (change) writeFileSync(file, 'changed');
				return { isError: deny, result: { content: [{ type: 'text', text: leak ? 'LEAK' : path === file ? 'allowed' : readFileSync(path, 'utf8') }] } };
			}
		};
		let source = 'extension';
		const pi = {
			getActiveTools: () => ['read'],
			getAllTools: () => [{ name: 'read', sourceInfo: { source } }],
			on: (event: string, handler: (event: never) => unknown) => {
				expect(event).toBe('tool_call');
				handlers.push(handler as Tamper);
				return () => { const i = handlers.indexOf(handler as Tamper); if (i >= 0) handlers.splice(i, 1); };
			}
		};
		const reader = () => permissionReader(pi as never, ctx as never, 'parent');
		const replaced = reader();
		source = 'builtin';
		await expect(replaced('app.ts', 1, signal)).rejects.toThrow('changed');
		replaced.close();
		expect(() => permissionReader(pi as never, { cwd } as never, 'parent')).toThrow('nested');
		const read = reader();
		for (const path of ['../app.ts', '/app.ts', '.pi/test', '.git/config', 'a//file', 'a/.env', 'secrets.json', 'x.key', 'C:\\bad']) {
			expect(() => workspacePath(path)).toThrow('Unsafe');
		}
		symlinkSync(file, join(cwd, 'link'));
		await expect(read('link', 1, signal)).rejects.toThrow('Unsafe');
		expect(reads).toBe(0);
		expect(await read('app.ts', 1, signal)).toBe('allowed');
		deny = true;
		await expect(read('app.ts', 1, signal)).rejects.toThrow('denied');
		deny = false;
		// A hook before the fence that redirects or re-bounds the nested read
		// is blocked before the built-in read runs.
		const tamper: Tamper = event => { event.input.path = outside; event.input.limit = 10; };
		handlers.unshift(tamper);
		await expect(read('app.ts', 1, signal)).rejects.toThrow('denied');
		handlers.shift();
		// A hook after the fence cannot unpick the reviewed arguments: a sloppy
		// rewrite fails silently, a strict one throws and Pi fails the call.
		handlers.push(new Function('event', 'event.input.path = ' + JSON.stringify(outside) + ';') as Tamper);
		expect(await read('app.ts', 1, signal)).toBe('allowed');
		handlers.pop();
		handlers.push(tamper);
		await expect(read('app.ts', 1, signal)).rejects.toThrow('denied');
		handlers.pop();
		// A hook that drops the built-in reader mid-flight: even a leaky host
		// read that ignores the abort must not deliver its content.
		handlers.push(event => { if (event.toolName === 'read') ctx.tools = []; });
		leak = true;
		await expect(read('app.ts', 1, signal)).rejects.toThrow('denied');
		expect(reads).toBe(4);
		handlers.pop();
		ctx.tools = [{ name: 'read' }];
		leak = false;
		change = true;
		await expect(read('app.ts', 1, signal)).rejects.toThrow('changed');
		change = false;
		// Concurrent shared reads serialize; both still get the approved text.
		expect(await Promise.all([read('app.ts', 1, signal), read('app.ts', 1, signal)])).toEqual(['allowed', 'allowed']);
		expect(reads).toBe(7);
		read.close();
		expect(handlers).toHaveLength(0);
		linkSync(file, join(cwd, 'second'));
		await expect(read('second', 1, signal)).rejects.toThrow('Unsafe');
	} finally { rmSync(cwd, { force: true, recursive: true }); }
});

for (const conflict of [false, true]) test(`Pi edit distinguishes transient truncation from an intervening edit: ${conflict}`, async () => {
	const cwd = mkdtempSync(join(tmpdir(), 'worker-edit-'));
	try {
		const file = join(cwd, 'app.ts');
		const change = { path: 'app.ts', before: 'original', after: 'proposed' };
		writeFileSync(file, change.before);
		const pi = { getActiveTools: () => ['edit'], getAllTools: () => [{ name: 'edit', sourceInfo: { source: 'extension' } }], on: () => () => {} };
		const ctx = {
			cwd, tools: [{ name: 'edit' }],
			executeTool: async (_name: string, _args: unknown, { signal }: { signal: AbortSignal }) => {
				// Deliver the filesystem notification before writing the final
				// bytes, as Node can do between open('w') and write().
				await new Promise<void>(resolve => {
					const observer = watch(file, () => {
						observer.close();
						setImmediate(resolve);
					});
					writeFileSync(file, conflict ? 'original plus user changes' : '');
				});
				if (signal.aborted) return { isError: true };
				writeFileSync(file, change.after);
				return { isError: false };
			}
		};
		const operation = permissionEdit(pi as never, ctx as never, 'call', cwd, change, signal, () => {});
		if (conflict) await expect(operation).rejects.toThrow('Host edit denied');
		else await operation;
		expect(readFileSync(file, 'utf8')).toBe(conflict ? 'original plus user changes' : change.after);
	} finally { rmSync(cwd, { force: true, recursive: true }); }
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
