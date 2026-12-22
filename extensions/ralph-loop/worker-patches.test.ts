import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Candidates, prepareImplementation } from './worker-candidates.ts';
import { WorkerPool } from './delegation.ts';
import { workerSettings } from './delegation-settings.ts';
import { createWorkerTool } from './worker-tool.ts';
import type { WorkerResult } from './worker-runner.ts';
import { checkCandidate, checkout, createWorkspace, reapWorkers } from './worker-patches.ts';

let dir: string, agent: string, root: string, cwd: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const file = (path = 'app.ts') => join(cwd, path);
const source = 'export const value = 1;\n';
const open = async (writes = ['app.ts']) => createWorkspace(agent, await checkout(cwd), { files: ['app.ts'], writes });
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'worker-patches-'));
	agent = join(dir, 'agent');
	root = join(dir, 'project');
	cwd = join(root, 'src');
	mkdirSync(agent);
	mkdirSync(cwd, { recursive: true });
	git('init', '-q');
	git('config', 'user.name', 'test');
	git('config', 'user.email', 'test@example.org');
	writeFileSync(file(), source);
	writeFileSync(file('unrelated'), 'private');
	writeFileSync(file('.gitignore'), 'ignored\n');
	git('add', '.');
	git('commit', '-qm', 'base');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('private reads reauthorize the checkout page and overlay only permitted changes', async () => {
	const signal = new AbortController().signal;
	let allowed = true;
	const workspace = await prepareImplementation(await checkout(cwd), { files: ['app.ts'], writes: ['app.ts'] },
		async () => { if (!allowed) throw Error('revoked'); return 'filtered = 1;'; }, { signal, elapsedMs: () => 0, check() {} },
		async (_, path, change) => writeFileSync(path, change.after));
	try {
		await workspace.read('app.ts', 1, signal);
		await expect(workspace.edit('app.ts', 'export', 'hidden')).rejects.toThrow('target');
		await workspace.edit('app.ts', '1;', '2;');
		expect(await workspace.read('app.ts', 1, signal)).toBe('filtered = 2;');
		allowed = false;
		await expect(workspace.read('app.ts', 1, signal)).rejects.toThrow('revoked');
		expect(readFileSync(file(), 'utf8')).toBe(source);
	} finally { workspace.close(); }
});

test('private reads respect requested page sizes for both existing and newly authored files', async () => {
	const signal = new AbortController().signal;
	const limits: unknown[] = [];
	const workspace = await prepareImplementation(await checkout(cwd), { files: ['app.ts', 'new.ts'], writes: ['new.ts'] },
		async (_, _offset, _signal, limit) => { limits.push(limit); return 'filtered'; }, { signal, elapsedMs: () => 0, check() {} },
		async (_, path, change) => writeFileSync(path, change.after));
	try {
		await workspace.read('app.ts', 1, signal, 3);
		await workspace.read('app.ts', 1, signal, 300);
		await workspace.edit('new.ts', '', 'first\nsecond\nthird\n');
		expect(await workspace.read('new.ts', 2, signal, 1)).toBe('second');
		expect(limits).toEqual([3, 150]);
	} finally { workspace.close(); }
});

test('private sparse detached worktrees produce reviewable patches for existing and new files, never stage', async () => {
	const before = git('worktree', 'list');
	const worker = await open(['app.ts', 'new/module.ts']);
	expect(existsSync(join(worker.isolated, 'unrelated'))).toBeFalse();
	expect(git('worktree', 'list')).toBe(before);
	expect(readFileSync(join(worker.isolated, 'app.ts'), 'utf8')).toBe(source);
	worker.edit('app.ts', '1;', '2;');
	worker.edit('new/module.ts', '', 'export const next = 3;\n');
	const patch = await worker.candidate();
	expect(patch.patch).toContain('+export const value = 2;');
	expect(patch.patch).toContain('new file mode 100644');
	worker.close(); worker.close();
	expect(existsSync(worker.isolated)).toBeFalse();
	expect(() => worker.edit('app.ts', '1', '3')).toThrow();
	await checkCandidate(patch);
	expect(git('status', '--porcelain')).toBe('');
	const store = new Candidates();
	store.offer(patch, 'task', 1, []);
	await store.review('inspect', patch.handle, () => 'task');
	let attempts = 0;
	await expect(store.review('accept', patch.handle, () => 'task', async () => { attempts++; })).rejects.toThrow('one existing');
	expect(attempts).toBe(0);
	expect(readFileSync(file(), 'utf8')).toBe(source);
	expect(existsSync(file('new/module.ts'))).toBeFalse();
	expect(git('diff', '--cached')).toBe('');
});

test('candidate handles expire on discard, stale selection and checkout drift; nothing auto-applies', async () => {
	const worker = await open();
	worker.edit('app.ts', '1;', '2;');
	const patch = await worker.candidate();
	worker.close();
	const store = new Candidates();
	const current = () => 'task:1';
	store.offer(patch, current(), 1, []);
	await expect(store.review('inspect', 'unknown', current)).rejects.toThrow('expired');
	expect(await store.review('discard', patch.handle, current)).toContain('discarded');
	await expect(store.review('accept', patch.handle, current)).rejects.toThrow('expired');
	store.offer(patch, current(), 1, []);
	expect(await store.review('inspect', patch.handle, current)).toContain('value = 2;');
	await expect(store.review('accept', patch.handle, () => 'task:2')).rejects.toThrow('Assignment changed');
	expect(store.available).toBeFalse();
	store.offer(patch, current(), 1, []);
	await store.review('inspect', patch.handle, current);
	writeFileSync(file('unrelated'), 'changed since review');
	await expect(store.review('accept', patch.handle, current)).rejects.toThrow('changed');
	expect(readFileSync(file(), 'utf8')).toBe(source);
	expect(readFileSync(file('unrelated'), 'utf8')).toBe('changed since review');
	expect(store.available).toBeFalse();
});

test('reject non-Git or dirty roots, project worker storage, aliases, missing and overbroad scopes', async () => {
	await expect(checkout(agent)).rejects.toThrow();
	await expect(createWorkspace(root, await checkout(cwd), { files: [], writes: ['app.ts'] })).rejects.toThrow('outside');
	for (const path of ['../foo', '/foo', '.git/config', 'a/../bad', 'APP.ts', 'a/*.ts']) await expect(open([path])).rejects.toThrow();
	const worker = await open();
	expect(() => worker.edit('unrelated', 'private', 'bad')).toThrow('scope');
	expect(() => worker.edit('app.ts', '', 'new')).toThrow('match');
	expect(() => worker.edit('app.ts', '1', '\0')).toThrow('Invalid');
	await expect(worker.candidate()).rejects.toThrow('No candidate');
	worker.edit('app.ts', '1', 'x'.repeat(17000));
	await expect(worker.candidate()).rejects.toThrow('review');
	worker.close();
	writeFileSync(file('new'), 'untracked');
	await expect(open()).rejects.toThrow('clean');
	git('add', '.');
	await expect(open()).rejects.toThrow('clean');
});

test('new and ignored files, changed inputs and branch changes never get overwritten', async () => {
	await expect(open(['ignored'])).rejects.toThrow('Ignored');
	const worker = await open(['app.ts', 'new-output']);
	worker.edit('app.ts', '1', '2');
	worker.edit('new-output', '', 'proposal');
	const candidate = await worker.candidate();
	worker.close();
	writeFileSync(join(root, '.git', 'info', 'exclude'), 'new-output\n');
	writeFileSync(file('new-output'), 'personal');
	await expect(checkCandidate(candidate)).rejects.toThrow('input changed');
	expect(readFileSync(file('new-output'), 'utf8')).toBe('personal');
	expect(readFileSync(file(), 'utf8')).toBe(source);
	rmSync(file('new-output'));
	git('switch', '-qc', 'other');
	await expect(checkCandidate(candidate)).rejects.toThrow('base changed');
	git('switch', '-q', '-');
	writeFileSync(file(), 'user changes');
	await expect(checkCandidate(candidate)).rejects.toThrow('changed');
	expect(readFileSync(file(), 'utf8')).toBe('user changes');
});

test('symlinks are refused, failed preparation cleans up and hooks never run', async () => {
	const target = join(dir, 'target');
	writeFileSync(target, 'private');
	symlinkSync(target, file('link'));
	symlinkSync(dir, file('redirect'));
	git('add', '.'); git('commit', '-qm', 'links');
	const hook = join(root, '.git', 'hooks', 'post-checkout');
	writeFileSync(hook, '#!/bin/sh\ntouch "' + join(dir, 'ran') + '"\n', { mode: 0o755 });
	await expect(open(['link'])).rejects.toThrow('Unsafe');
	await expect(open(['redirect/target'])).rejects.toThrow('Unsafe');
	expect(readdirSync(join(agent, 'ralph', 'worktrees'))).toEqual([]);
	expect(existsSync(join(dir, 'ran'))).toBeFalse();
	expect(readFileSync(target, 'utf8')).toBe('private');
});

test('integrate in order against previous verified bytes; refuse drift without touching user edits', async () => {
	const a = await open(), b = await createWorkspace(agent, await checkout(cwd), { files: ['unrelated'], writes: ['unrelated'] });
	a.edit('app.ts', '1;', '2;');
	b.edit('unrelated', 'private', 'revised');
	const first = await a.candidate(), second = await b.candidate();
	a.close(); b.close();
	const store = new Candidates();
	store.offer(first, 'task1', 42, []);
	store.offer(second, 'task2', 17, []);
	await expect(store.review('inspect', second.handle, () => 'task2')).rejects.toThrow('order');
	await store.review('inspect', first.handle, () => 'task1');
	await store.review('accept', first.handle, () => 'task1', async (cwd, change, revalidate) => {
		revalidate();
		writeFileSync(join(cwd, change.path), change.after);
	});
	await store.review('inspect', second.handle, (_, prior) => {
		expect(prior).toEqual([42]);
		return 'task2';
	});
	writeFileSync(file(), 'intervening edit');
	await expect(store.review('accept', second.handle, () => 'task2')).rejects.toThrow('Integrated work changed');
	expect(readFileSync(file(), 'utf8')).toBe('intervening edit');
	expect(readFileSync(file('unrelated'), 'utf8')).toBe('private');
	expect(store.available).toBeFalse();
});

test('cancellation interrupts a running Git subprocess and removes the private tree', async () => {
	const base = await checkout(cwd);
	const pool = new WorkerPool();
	const slot = pool.reserve(workerSettings({ enabled: true }), 'task', {}, () => {});
	const path = process.env.PATH;
	const marker = join(dir, 'entered');
	const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
	writeFileSync(join(dir, 'git'), `#!/bin/sh
case " $* " in
 *" worktree add "*) touch "${marker}"; exec sleep 15 ;;
esac
exec "${gitPath}" "$@"
`, { mode: 0o755 });
	process.env.PATH = dir + ':' + path;
	const cancel = setInterval(() => { if (existsSync(marker)) pool.cancel(); }, 10);
	try {
		await expect(createWorkspace(agent, base, { files: ['app.ts'], writes: ['app.ts'] }, slot)).rejects.toThrow();
		expect(existsSync(marker)).toBeTrue();
		expect(slot.signal.aborted).toBeTrue();
		expect(readdirSync(join(agent, 'ralph', 'worktrees'))).toEqual([]);
	} finally {
		clearInterval(cancel);
		slot.release();
		process.env.PATH = path;
	}
}, 3000);

for (const phase of ['setup', 'candidate', 'delivery', 'success', 'resume', 'invalidate', 'expire', 'cancel']) {
	test(`worker runtime covers Git preparation through result delivery: ${phase}`, async () => {
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agent;
		try {
			const storage = join(agent, 'ralph', 'worktrees');
			const todoPath = join(agent, 'tasks.ralph');
			writeFileSync(todoPath, '# ralph v2\n\nT 1 - "Edit"\n');
			const cycling = ['resume', 'invalidate', 'expire', 'cancel'].includes(phase);
			const settings = workerSettings({ enabled: true, patches: true, maxAgentRuntimeSeconds: 1 });
			let ms = 0, requests = 0, charged = 0;
			// Advance the clock during actual Git work, not via a timer.
			const pool = new WorkerPool(() => {
				if (existsSync(storage) && readdirSync(storage).length) {
					if (!ms) ms = phase === 'setup' ? 1050 : 350;
					if (phase === 'candidate' && requests === 2) {
						const tree = join(storage, readdirSync(storage)[0]!, 'tree');
						// Only candidate construction adds the intent-to-add index entry.
						if (execFileSync('git', ['ls-files', 'src/output.ts'], { cwd: tree }).length) ms = 1100;
					}
				}
				return ms;
			});
			let run!: (id: string, input: unknown, signal: undefined, update: () => void, ctx: unknown) =>
				Promise<{ details: { results: WorkerResult[] }; content: { text: string }[] }>;
			const ext = createWorkerTool({
				registerTool: (tool: { execute: typeof run }) => { run = tool.execute; }, on: () => {},
				getActiveTools: () => ['read', 'edit', 'write'],
				getAllTools: () => ['read', 'edit', 'write'].map(name => ({ name, sourceInfo: { source: 'builtin' } }))
			} as never, {
				settings: () => settings, standaloneLaunches: () => 0,
				charge: () => { charged++; },
				state: () => ({ todoPath, enabled: true, activeTaskId: 1, activeTaskTitle: 'Edit', mode: 'tasks', iteration: 1,
					paused: false, blocked: false, stopRequested: false, cycleQueued: false, cycleCheckpointing: false,
					baseline: {}, cycleOn: 'budget', commitPolicy: 'manual', contextThreshold: .8 })
			}, pool);
			ext.register();
			const ctx = {
				cwd, tools: ['read', 'edit', 'write'].map(name => ({ name })),
				executeTool: async (name: string, args: { path: string; content: string }) => {
					if (name !== 'write') throw Error('unexpected');
					writeFileSync(args.path, args.content);
					return { isError: false };
				},
				model: { provider: 'p', id: 'm', contextWindow: 32000, maxTokens: 4000, reasoning: false }, thinkingLevel: 'off',
				modelRegistry: { hasConfiguredAuth: () => true, streamSimple: () => {
					requests++;
					return { async *[Symbol.asyncIterator]() {}, result: async () => requests === 1 ?
						{ role: 'assistant', stopReason: 'toolUse', usage: { totalTokens: cycling ? 26000 : 100 },
							content: [{ type: 'toolCall', id: 'write', name: 'edit',
							arguments: { path: 'output.ts', oldText: '', newText: 'result' } }] } :
						cycling && requests === 2 ?
						{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ progress: 'edited', next: 'report', concern: false }) }] } :
						{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ answer: 'Proposal ready', evidence: [], gaps: [], blocked: false }) }] }
					};
				} }
			};
			let output = await run('job', { role: 'implement', question: 'Add output', files: ['app.ts'], writes: ['output.ts'] },
				undefined, () => { if (phase === 'delivery' && pool.active === 0) ms = 1200; }, ctx);
			if (cycling) {
				expect(output.content[0]!.text).toContain('1 paused');
				expect(readdirSync(storage)).toHaveLength(1);
				const [{ handle }] = JSON.parse(output.content[0]!.text.split('\n')[1]!);
				const resume = () => run('resume', { action: 'decide', decisions: [{ handle, action: 'continue' }] }, undefined, () => {}, ctx);
				expect(ext.monitor.canCancel(1)).toBeTrue();
				if (phase !== 'resume') {
					if (phase === 'cancel') ext.monitor.cancel(1);
					else {
						if (phase === 'expire') ms = 1100;
						else writeFileSync(todoPath, '# ralph v2\n\nT 1 - "Replaced"\n');
						ext.revalidatePaused();
					}
					await expect(resume()).rejects.toThrow('expired');
					await new Promise(resolve => setImmediate(resolve));
					expect(requests).toBe(2);
					expect(pool.active).toBe(0);
					expect(readdirSync(storage)).toEqual([]);
					expect(git('status', '--porcelain')).toBe('');
					return;
				}
				const resuming = resume();
				expect(ext.monitor.canCancel(1)).toBeFalse(); // shared checkout
				output = await resuming;
			}
			const result = output.details.results[0]!;
			expect(charged).toBe(1);
			expect(requests).toBe(phase === 'setup' ? 0 : cycling ? 3 : 2);
			expect(result.elapsedMs).toBe(ms);
			expect(pool.active).toBe(0);
			expect(readdirSync(storage)).toEqual([]);
			expect(git('status', '--porcelain')).toBe('');
			if (phase === 'success' || phase === 'resume') {
				expect(result.status).toBe('reported');
				expect(output.content[0]!.text).toContain('Candidate ');
			} else {
				expect(result).toMatchObject({ status: 'cancelled', report: 'Worker timed out' });
				expect(output.content[0]!.text).not.toContain('Candidate ');
				expect(output.content[0]!.text).not.toContain('Proposal ready');
			}
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		}
	});
}

test('crash recovery reaps only dead marked worker directories', async () => {
	const worker = await open();
	const storage = join(agent, 'ralph', 'worktrees');
	const live = readdirSync(storage)[0]!;
	reapWorkers(agent, root);
	expect(existsSync(worker.isolated)).toBeTrue();
	const stale = join(storage, live.replace(/^\d+/, '2147483647'));
	renameSync(join(storage, live), stale);
	const other = join(storage, 'unrelated');
	mkdirSync(other);
	reapWorkers(agent, root);
	expect(existsSync(stale)).toBeTrue();
	writeFileSync(join(stale, '.ralph-owner'), createHash('sha256').update(stale).digest('hex'));
	reapWorkers(agent, root);
	expect(readdirSync(storage)).toEqual(['unrelated']);
	expect(git('status', '--porcelain')).toBe('');
});
