import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Candidates } from './worker-candidates.ts';
import { applyCandidate, checkCandidate, checkout, createWorkspace, reapWorkers } from './worker-patches.ts';

let dir: string, agent: string, root: string, cwd: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const file = (path = 'app.ts') => join(cwd, path);
const source = 'export const value = 1;\n';
const open = (writes = ['app.ts']) => createWorkspace(agent, checkout(cwd), { files: ['app.ts'], writes });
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

test('private sparse detached worktrees produce reviewable patches for existing and new files, never stage', () => {
	const before = git('worktree', 'list');
	const worker = open(['app.ts', 'new/module.ts']);
	expect(existsSync(join(worker.isolated, 'unrelated'))).toBeFalse();
	expect(git('worktree', 'list')).toBe(before);
	expect(readFileSync(join(worker.isolated, 'app.ts'), 'utf8')).toBe(source);
	worker.edit('app.ts', '1;', '2;');
	worker.edit('new/module.ts', '', 'export const next = 3;\n');
	const patch = worker.candidate();
	expect(patch.patch).toContain('+export const value = 2;');
	expect(patch.patch).toContain('new file mode 100644');
	worker.close(); worker.close();
	expect(existsSync(worker.isolated)).toBeFalse();
	expect(() => worker.edit('app.ts', '1', '3')).toThrow();
	checkCandidate(patch);
	expect(git('status', '--porcelain')).toBe('');
	applyCandidate(patch);
	expect(readFileSync(file(), 'utf8')).toBe(source.replace('1', '2'));
	expect(readFileSync(file('new/module.ts'), 'utf8')).toContain('next = 3');
	expect(git('diff', '--cached')).toBe('');
	expect(() => applyCandidate(patch)).toThrow('changed');
});

test('candidate handles expire on discard, stale selection and checkout drift; nothing auto-applies', () => {
	const worker = open();
	worker.edit('app.ts', '1;', '2;');
	const patch = worker.candidate();
	worker.close();
	const store = new Candidates();
	const current = () => 'task:1';
	store.offer(patch, current(), 1, []);
	expect(() => store.review('inspect', 'unknown', current)).toThrow('expired');
	expect(store.review('discard', patch.handle, current)).toContain('discarded');
	expect(() => store.review('accept', patch.handle, current)).toThrow('expired');
	store.offer(patch, current(), 1, []);
	expect(store.review('inspect', patch.handle, current)).toContain('value = 2;');
	expect(() => store.review('accept', patch.handle, () => 'task:2')).toThrow('Assignment changed');
	expect(store.available).toBeFalse();
	store.offer(patch, current(), 1, []);
	store.review('inspect', patch.handle, current);
	writeFileSync(file('unrelated'), 'changed since review');
	expect(() => store.review('accept', patch.handle, current)).toThrow('changed');
	expect(readFileSync(file(), 'utf8')).toBe(source);
	expect(readFileSync(file('unrelated'), 'utf8')).toBe('changed since review');
	expect(store.available).toBeFalse();
});

test('reject non-Git or dirty roots, project worker storage, aliases, missing and overbroad scopes', () => {
	expect(() => checkout(agent)).toThrow();
	expect(() => createWorkspace(root, checkout(cwd), { files: [], writes: ['app.ts'] })).toThrow('outside');
	for (const path of ['../foo', '/foo', '.git/config', 'a/../bad', 'APP.ts', 'a/*.ts']) expect(() => open([path])).toThrow();
	const worker = open();
	expect(() => worker.edit('unrelated', 'private', 'bad')).toThrow('scope');
	expect(() => worker.edit('app.ts', '', 'new')).toThrow('match');
	expect(() => worker.edit('app.ts', '1', '\0')).toThrow('Invalid');
	expect(() => worker.candidate()).toThrow('No candidate');
	worker.edit('app.ts', '1', 'x'.repeat(17000));
	expect(() => worker.candidate()).toThrow('review');
	worker.close();
	writeFileSync(file('new'), 'untracked');
	expect(() => open()).toThrow('clean');
	git('add', '.');
	expect(() => open()).toThrow('clean');
});

test('new and ignored files, changed inputs and branch changes never get overwritten', () => {
	expect(() => open(['ignored'])).toThrow('Ignored');
	const worker = open(['app.ts', 'new-output']);
	worker.edit('app.ts', '1', '2');
	worker.edit('new-output', '', 'proposal');
	const candidate = worker.candidate();
	worker.close();
	writeFileSync(join(root, '.git', 'info', 'exclude'), 'new-output\n');
	writeFileSync(file('new-output'), 'personal');
	expect(() => applyCandidate(candidate)).toThrow('input changed');
	expect(readFileSync(file('new-output'), 'utf8')).toBe('personal');
	expect(readFileSync(file(), 'utf8')).toBe(source);
	rmSync(file('new-output'));
	git('switch', '-qc', 'other');
	expect(() => applyCandidate(candidate)).toThrow('base changed');
	git('switch', '-q', '-');
	writeFileSync(file(), 'user changes');
	expect(() => applyCandidate(candidate)).toThrow('changed');
	expect(readFileSync(file(), 'utf8')).toBe('user changes');
});

test('symlinks are refused, failed preparation cleans up and hooks never run', () => {
	const target = join(dir, 'target');
	writeFileSync(target, 'private');
	symlinkSync(target, file('link'));
	symlinkSync(dir, file('redirect'));
	git('add', '.'); git('commit', '-qm', 'links');
	const hook = join(root, '.git', 'hooks', 'post-checkout');
	writeFileSync(hook, '#!/bin/sh\ntouch "' + join(dir, 'ran') + '"\n', { mode: 0o755 });
	expect(() => open(['link'])).toThrow('Unsafe');
	expect(() => open(['redirect/target'])).toThrow('Unsafe');
	expect(readdirSync(join(agent, 'ralph', 'worktrees'))).toEqual([]);
	expect(existsSync(join(dir, 'ran'))).toBeFalse();
	expect(readFileSync(target, 'utf8')).toBe('private');
});

test('integrate in order against previous verified bytes; refuse drift without touching user edits', () => {
	const a = open(), b = createWorkspace(agent, checkout(cwd), { files: ['unrelated'], writes: ['unrelated'] });
	a.edit('app.ts', '1;', '2;');
	b.edit('unrelated', 'private', 'revised');
	const first = a.candidate(), second = b.candidate();
	a.close(); b.close();
	const store = new Candidates();
	store.offer(first, 'task1', 42, []);
	store.offer(second, 'task2', 17, []);
	expect(() => store.review('inspect', second.handle, () => 'task2')).toThrow('order');
	store.review('inspect', first.handle, () => 'task1');
	store.review('accept', first.handle, () => 'task1');
	store.review('inspect', second.handle, (_, prior) => {
		expect(prior).toEqual([42]);
		return 'task2';
	});
	writeFileSync(file(), 'intervening edit');
	expect(() => store.review('accept', second.handle, () => 'task2')).toThrow('Integrated work changed');
	expect(readFileSync(file(), 'utf8')).toBe('intervening edit');
	expect(readFileSync(file('unrelated'), 'utf8')).toBe('private');
	expect(store.available).toBeFalse();
});

test('crash recovery reaps only dead marked worker directories', () => {
	const worker = open();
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
