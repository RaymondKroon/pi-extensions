import { expect, test } from 'bun:test';
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@earendil-works/pi-ai';
import { WorkerPool, type LaunchCounts } from './delegation.ts';
import { workerSettings } from './delegation-settings.ts';
import { permissionEdit, permissionReader, workspacePath } from './worker-read.ts';
import { assignmentText, runWorker, type Assignment, type Selection } from './worker-runner.ts';

const assignment: Assignment = { role: 'investigate', files: ['app.ts'], question: 'Where is main?', constraints: 'Read only.' };
const selection = { model: { contextWindow: 80_000, maxTokens: 4000, cost: { input: 1 } }, thinking: 'low', name: 'test/model' } as Selection;
const readCall = (name = 'read', path = 'app.ts') => ({ type: 'toolCall', id: 'a', name, arguments: { path } });
const report = { type: 'text', text: JSON.stringify({ answer: 'Found main', evidence: ['app.ts:1'], gaps: [], blocked: false }) };
function provider(replies: unknown[][], seen: Context[] = []) {
	return { streamSimple: (_: unknown, ctx: Context) => {
		seen.push(structuredClone(ctx));
		const content = replies.shift()!;
		return { result: async () => ({ stopReason: content.some(c => (c as {type: string}).type === 'toolCall') ? 'toolUse' : 'stop',
			content, usage: { totalTokens: 30, cost: { total: 0.01 } } }) };
	} } as unknown as Parameters<typeof runWorker>[0];
}
const signal = new AbortController().signal;
const budget = (signal: AbortSignal) => ({ signal, check: () => signal.throwIfAborted(), elapsedMs: () => 0 });

test('isolated worker exposes only read, returns a compact validated report and charges each request once', async () => {
	const seen: Context[] = [];
	const result = await runWorker(provider([[readCall()], [report]], seen), selection, assignment, async () => 'raw file contents', budget(signal), () => {});
	expect(seen[0]?.tools?.map(t => t.name)).toEqual(['read']);
	expect(seen[0]?.messages).toHaveLength(1);
	expect(JSON.stringify(seen[1]?.messages)).toContain('raw file contents');
	expect(JSON.stringify(result)).not.toContain('raw file contents');
	expect(result).toMatchObject({ status: 'reported', requests: 2, calls: 1, tokens: 60, cost: 0.02 });
	expect(result.report).toContain('app.ts:1');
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
	const loop = await runWorker(provider(Array(10).fill([readCall()])), selection, assignment, async () => 'short', budget(signal), () => {});
	expect(loop).toMatchObject({ status: 'failed', requests: 8 });
});

test('missing pricing, actual zero cost and cancelled requests are distinct', async () => {
	for (const [price, expected] of [[0, null], [1, 0]]) {
		const registry = { streamSimple: () => ({ result: async () => ({ stopReason: 'stop', content: [report], usage: { totalTokens: 4, cost: { total: 0 } } }) }) };
		const result = await runWorker(registry as never, { ...selection, model: { ...selection.model, cost: { ...selection.model.cost, input: price! } } }, assignment, async () => '', budget(signal), () => {});
		expect(result.cost).toBe(expected);
	}
	const controller = new AbortController();
	const slow = { streamSimple: () => ({ result: () => new Promise(() => {}) }) };
	const pending = runWorker(slow as never, selection, assignment, async () => '', budget(controller.signal), () => {});
	controller.abort(new Error('Worker deadline exceeded'));
	expect(await pending).toMatchObject({ status: 'cancelled', report: 'Worker timed out', tokens: null, cost: null });
});

test('permission reader refuses old Pi, replacement tools, aliases, sensitive files, links and denied or changed reads', async () => {
	const cwd = mkdtempSync(join(tmpdir(), 'worker-'));
	try {
		const file = join(cwd, 'app.ts');
		writeFileSync(file, 'source');
		let deny = false, change = false;
		let reads = 0;
		const ctx = { cwd, tools: [{ name: 'read' }], executeTool: async (name: string, args: unknown) => {
			expect(name).toBe('read');
			expect(args).toEqual({ path: file, offset: 1, limit: 150 });
			reads++;
			if (change) writeFileSync(file, 'changed');
			return { isError: deny, result: { content: [{ type: 'text', text: 'allowed' }] } };
		} };
		let source = 'extension';
		const pi = { getAllTools: () => [{ name: 'read', sourceInfo: { source } }] };
		const reader = () => permissionReader(pi as never, ctx as never);
		expect(reader).toThrow('built-in');
		source = 'builtin';
		expect(() => permissionReader(pi as never, { cwd } as never)).toThrow('nested');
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
		deny = false; change = true;
		await expect(read('app.ts', 1, signal)).rejects.toThrow('changed');
		linkSync(file, join(cwd, 'second'));
		await expect(read('second', 1, signal)).rejects.toThrow('Unsafe');
		expect(reads).toBe(3);
	} finally { rmSync(cwd, { force: true, recursive: true }); }
});

for (const conflict of [false, true]) test(`Pi edit distinguishes transient truncation from an intervening edit: ${conflict}`, async () => {
	const cwd = mkdtempSync(join(tmpdir(), 'worker-edit-'));
	try {
		const file = join(cwd, 'app.ts');
		const change = { path: 'app.ts', before: 'original', after: 'proposed' };
		writeFileSync(file, change.before);
		const pi = { getAllTools: () => [{ name: 'edit', sourceInfo: { source: 'builtin' } }], on: () => () => {} };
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
			async () => { ms += 1000; return 'x'; }, slot, () => { if (phase === 'reply') ms += 1000; }, () => { edits++; });
		expect(result).toMatchObject({ status: 'cancelled', report: 'Worker timed out', elapsedMs: 1000 });
		expect(seen).toHaveLength(phase === 'dispatch' ? 0 : 1);
		expect(edits).toBe(0);
		slot.release();
		expect(pool.active).toBe(0);
	});
}

test('changing concurrency limits governs starts, never evicts or refunds admitted workers', () => {
	const pool = new WorkerPool();
	const settings = workerSettings({ enabled: true, parallel: true, maxAgents: 2 });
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
