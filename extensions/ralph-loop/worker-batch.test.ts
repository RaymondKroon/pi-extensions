import { expect, test } from 'bun:test';
import type { Task } from './backlog.ts';
import { batchPrefix, type Proposal } from './worker-batch.ts';

const tasks = [90, 12, 73, 99].map((id, i) => ({ id, title: `Task ${i+1}`, done: !i })) as Task[];
const propose = (task: string, changes: Partial<Proposal> = {}): Proposal => ({
	task, files: ['shared.ts'], writes: [`${task}.ts`], dependsOn: ['1'], resources: [], independent: 'No shared writer or producer.', ...changes
});

test('resolve display numbers to scoped IDs, permit shared reads but never skip an earlier task', () => {
	const proposals = ['2','3','4'].map(n => propose(n));
	expect(batchPrefix(tasks, 12, proposals).count).toBe(3);
	expect(batchPrefix(tasks, 2, proposals).count).toBe(0);
	expect(batchPrefix(tasks, 12, [propose('2'), propose('4')]).count).toBe(1);
	expect(batchPrefix(tasks, 12, [propose('2'), propose('2')]).count).toBe(1);
	expect(batchPrefix(tasks, 12, [propose('2'), propose('3', { dependsOn: ['2'] }), propose('4')])).toEqual({ count: 1, reason: 'Waiting for #2' });
	expect(batchPrefix(tasks, 12, [propose('2', { dependsOn: ['9'] })]).reason).toContain('Missing prerequisite');
});

test('standalone proposals retain conflict checks without pretending to have backlog identities', () => {
	const proposal = (file: string) => propose(file, { task: undefined, dependsOn: undefined });
	const first = proposal('a');
	const second = proposal('b');
	expect(batchPrefix(undefined, undefined, [first, second]).count).toBe(2);
	for (const change of [{ task: '2' }, { dependsOn: ['1'] }, { files: ['a.ts'] }, { writes: ['A.ts'] }, { independent: '' }, { resources: undefined }]) {
		expect(batchPrefix(undefined, undefined, [first, { ...second, ...change }]).count).toBe(1);
	}
});

test('disallow both read/write directions, overlapping paths, aliases and shared resources', () => {
	for (const changes of [{ files: ['2.ts'] }, { writes: ['2.ts'] }, { writes: ['SHARED.ts'] }, { files: ['2.ts/a'] },
		{ writes: ['a/../2.ts'] }, { resources: ['DB'] }, { dependsOn: undefined }, { independent: ' ' }, { resources: ['*'] }, { writes: [] }]) {
		const prefix = batchPrefix(tasks, 12, [propose('2', { resources: ['db'] }), propose('3', changes)]);
		expect(prefix.count).toBe(1);
		expect(prefix.reason.length).toBeGreaterThan(0);
	}
});
