import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkerArchive } from './worker-archive.ts';
import { WorkerMonitor } from './worker-monitor.ts';
import { WorkerPool } from './delegation.ts';
import { workerSettings } from './delegation-settings.ts';
import type { Selection } from './worker-runner.ts';

let root: string;
let warnings: string[];
const parent = '/projects/session.jsonl';
const archive = (path = parent, id = 'parent') => new WorkerArchive(root, path, id, message => warnings.push(message));
const pool = new WorkerPool();
const selection = { model: { provider: 'test', id: 'm' }, name: 'test/m', thinking: 'off' } as Selection;
const start = (monitor: WorkerMonitor) => {
	const slot = pool.reserve(workerSettings({ enabled: true }), 'key', {}, () => {});
	const job = monitor.start('#1', { role: 'review', question: 'Review input', files: ['app.ts'], constraints: '' }, selection, slot, root);
	job.session.append({ role: 'user', content: 'assignment', timestamp: Date.now() });
	return { job, finish: () => { slot.release(); job.finish({ status: 'reported', report: 'Found input', model: 'test/m',
		elapsedMs: 200, requests: 1, calls: 0, tokens: 10, cost: 0 }); } };
};

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'worker-history-'));
	warnings = [];
});
afterEach(() => rmSync(root, { force: true, recursive: true }));

test('private Pi history excludes thinking and provider internals; incomplete sessions never become live on reload', () => {
	const monitor = new WorkerMonitor();
	monitor.clear(archive());
	const { job, finish } = start(monitor);
	job.session.append({ role: 'assistant', content: [
		{ type: 'thinking', thinking: 'PRIVATE_REASONING' }, { type: 'text', text: 'Checking input', textSignature: 'PRIVATE_SIGNATURE' }
	], stopReason: 'stop', diagnostics: ['PRIVATE_METADATA'], errorMessage: 'PRIVATE_ERROR', timestamp: Date.now() } as never);
	const partial = archive().read(1)[0]!;
	expect(partial.row.issue).toBe('Interrupted');
	expect(partial.row.status).toBe('cancelled');
	finish();
	const dir = join(root, readdirSync(root)[0]!);
	const file = join(dir, readdirSync(dir)[0]!);
	expect(statSync(dir).mode & 0o077).toBe(0);
	expect(statSync(file).mode & 0o077).toBe(0);
	expect(readFileSync(file, 'utf8')).not.toContain('PRIVATE_');
	expect(JSON.stringify(job.session.manager.buildSessionContext())).toContain('PRIVATE_REASONING');
	expect(archive('/other/session.jsonl').remaining).toBe(0);
	expect(archive(parent, 'other').remaining).toBe(0);
	monitor.clear(archive());
	monitor.loadOlder();
	expect(monitor.canSteer(1)).toBeFalse();
	expect(monitor.canCancel(1)).toBeFalse();
	expect(monitor.inspect(1, true).join('\n')).toContain('Checking input');
	expect(monitor.rows()[0]).toMatchObject({ status: 'reported', report: 'Found input' });
	expect(warnings).toEqual([]);
});

test('older sessions stay available, IDs survive restart and bad archives are skipped without changing their targets', () => {
	const monitor = new WorkerMonitor();
	monitor.clear(archive());
	for (let i = 0; i < 35; i++) start(monitor).finish();
	expect(monitor.rows()).toHaveLength(32);
	expect(monitor.older).toBe(3);
	monitor.loadOlder();
	expect(monitor.rows().at(-1)?.id).toBe(1);
	const dir = join(root, readdirSync(root)[0]!);
	const bad = join(dir, '36_abcd.jsonl');
	writeFileSync(bad, 'not JSON');
	symlinkSync(bad, join(dir, '37_edfe.jsonl'));
	monitor.clear(archive());
	const next = start(monitor);
	expect(next.job.id).toBe(38);
	next.finish();
	monitor.loadOlder();
	monitor.loadOlder();
	expect(monitor.rows()).toHaveLength(36);
	expect(monitor.rows()[1]?.id).toBe(35);
	expect(monitor.rows().at(-1)?.id).toBe(1);
	expect(warnings).toHaveLength(1);
	expect(readFileSync(bad, 'utf8')).toBe('not JSON');
});

test('unwritable storage warns once without losing the live worker', () => {
	const monitor = new WorkerMonitor();
	const blocked = join(root, 'blocked');
	writeFileSync(blocked, 'keep');
	monitor.clear(new WorkerArchive(blocked, parent, 'parent', message => warnings.push(message)));
	start(monitor).finish();
	expect(monitor.rows()[0]?.report).toBe('Found input');
	expect(warnings).toHaveLength(1);
	expect(readFileSync(blocked, 'utf8')).toBe('keep');
});
