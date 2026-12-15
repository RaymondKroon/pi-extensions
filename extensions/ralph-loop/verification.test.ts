import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Backlog } from './backlog.ts';
import {
	fingerprint,
	parseChecks,
	repoRoot,
	reviewIssues,
	reviewSummary,
	saveChecks,
	verifyGoal,
	type Observation
} from './verification.ts';

let dir: string, root: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'ralph-check-'));
	root = join(dir, 'repo');
	await mkdir(root);
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});
function git(...args: string[]) {
	execFileSync('git', args, { cwd: root, stdio: 'pipe' });
}
function init() {
	git('init', '-q');
	root = repoRoot(root)!;
}
const check = (code: string, timeoutSec = 10) => ({ id: 'test', argv: [process.execPath, '-e', code], timeoutSec });
const visual: Observation = {
	criterion: 'No overflow',
	method: 'visual',
	status: 'model-observed',
	steps: 'Open menu at 390px',
	expected: 'All items visible',
	actual: 'No clipping',
	artifact: 'menu.png',
	required: true
};

test('visual evidence survives SQLite reload, optional vs required stale references, withdrawal', async () => {
	await writeFile(join(root, 'menu.png'), 'first capture');
	const receipt = await verifyGoal(root, dir, 'Mobile layout', [
		visual,
		{ ...visual, required: false, status: 'needs-human', actual: 'Check on phone' }
	]);
	const file = join(dir, 'tasks.db');
	const backlog = Backlog.empty();
	backlog.setGoal('Mobile layout');
	backlog.claimGoal('Review', receipt);
	backlog.save(file);
	const saved = Backlog.open(file);
	const summary = reviewSummary(saved.goal()!.receipt);
	expect(summary).toStartWith('Awaiting human review');
	expect(summary).toContain('Model observed');
	await writeFile(join(root, 'menu.png'), 'different capture');
	const { errors, warnings } = await reviewIssues(root, dir, 'Mobile layout', saved.goal()!.receipt!);
	expect(errors).toHaveLength(1);
	expect(warnings).toHaveLength(1);
	saved.withdrawGoal('try again');
	saved.save(file);
	expect(Backlog.open(file).goal()?.receipt).toBeUndefined();
	await expect(verifyGoal(root, dir, 'Mobile layout', [{ ...visual, artifact: undefined }])).rejects.toThrow(
		'Missing required'
	);
});

test('script receipts cover staged, unstaged and untracked content without retaining output', async () => {
	init();
	await writeFile(join(root, 'file'), 'one');
	git('add', 'file');
	const first = await fingerprint(root);
	await writeFile(join(root, 'file'), 'two');
	const second = await fingerprint(root);
	expect(first).not.toBe(second);
	git('add', 'file');
	expect(second).not.toBe(await fingerprint(root));
	await saveChecks(dir, root, [check('console.log("private result")')]);
	const receipt = await verifyGoal(root, dir, 'goal');
	expect(receipt.checks[0]?.exitCode).toBe(0);
	expect(JSON.stringify(receipt)).not.toContain('private result');
	expect((await reviewIssues(root, dir, 'goal', receipt)).errors).toEqual([]);
	await writeFile(join(root, 'extra'), 'new');
	expect((await reviewIssues(root, dir, 'goal', receipt)).errors).toContain('Source changed');
	await saveChecks(dir, root, []);
	expect((await reviewIssues(root, dir, 'other', receipt)).errors).toEqual([
		'Goal changed',
		'Checks changed',
		'Source changed'
	]);
});

test('missing, failed, modifying, timed out and cancelled checks never pass', async () => {
	init();
	expect(() => parseChecks([{ id: 'shell', argv: 'bun test' }])).toThrow();
	await saveChecks(dir, root, [{ id: 'missing', argv: ['missing-ralph-executable'], timeoutSec: 5 }]);
	await expect(verifyGoal(root, dir, 'goal')).rejects.toThrow('missing');
	await saveChecks(dir, root, [check('process.exit(1)')]);
	await expect(verifyGoal(root, dir, 'goal')).rejects.toThrow('failed');
	await saveChecks(dir, root, [check(`require('node:fs').writeFileSync('file','change')`)]);
	await expect(verifyGoal(root, dir, 'goal')).rejects.toThrow('Source changed');
	await saveChecks(dir, root, [check('setTimeout(()=>{},10000)', 1)]);
	await expect(verifyGoal(root, dir, 'goal')).rejects.toThrow('timed out');
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 100);
	await expect(verifyGoal(root, dir, 'goal', [], controller.signal)).rejects.toThrow(/cancelled|aborted/i);
});
