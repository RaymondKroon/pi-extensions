import { expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { visibleWidth } from '@earendil-works/pi-tui';
import { workerSettings } from './delegation-settings.ts';
import { WorkerPool } from './delegation.ts';
import { WorkerMonitor } from './worker-monitor.ts';
import { workerView } from './worker-view.ts';
import { WorkerPane } from './worker-zellij.ts';
import { WorkerTranscriptPanes } from './worker-transcripts.ts';
import { workerResultComponent } from './worker-tool.ts';
import type { Selection } from './worker-runner.ts';

const settings = () => workerSettings({ enabled: true });
const selection = { model: { provider: 'test', id: 'model' }, name: 'test/model', thinking: 'low' } as Selection;
const assignment = { role: 'review' as const, files: ['app.ts'], question: 'Review \x1b[2J\n界', constraints: 'private' };
const usage = { calls: 1, requests: 2, tokens: null, cost: null };
const result = { ...usage, status: 'reported' as const, report: 'Private report', model: 'test/model', elapsedMs: 1200 };

test('dashboard bounds history, sanitizes labels, fits narrow widths and keeps pending reports private', () => {
	const monitor = new WorkerMonitor();
	const pool = new WorkerPool();
	for (let i = 0; i < 35; i++) {
		const slot = pool.reserve(settings(), 'test', {}, () => {});
		const tracking = monitor.start('#1', assignment, selection, slot);
		tracking.progress(usage, 'Reading app.ts');
		slot.release();
		tracking.settle();
		expect(monitor.rows()[0]?.report).toBeUndefined();
		tracking.finish(result);
	}
	expect(monitor.rows()).toHaveLength(32);
	expect(new Set(monitor.rows().map(row => row.sessionId)).size).toBe(32);
	expect(monitor.rows()[0]?.usage).toContain('? tokens');
	const view = workerView(monitor, settings, { fg: (_, s) => s, bold: s => s }, () => 12, () => {}, () => {});
	try {
		for (const key of ['', '\r', '\x1b[B', '\x1b']) {
			view.handleInput(key);
			for (const width of [12, 39, 80]) {
				const lines = view.render(width);
				expect(lines.length).toBeLessThanOrEqual(10);
				expect(lines.every(line => visibleWidth(line) <= width && !/\x1b\[2J|\n/.test(line))).toBeTrue();
			}
		}
	} finally { view.dispose(); }
});

test('blocked worker previews distinguish read failures without copying private diagnostics', () => {
	const monitor = new WorkerMonitor();
	const slot = new WorkerPool().reserve(settings(), 'test', {}, () => {});
	const tracking = monitor.start('#8', assignment, selection, slot);
	try {
		for (const [report, label] of [
			['Worker file access denied: path outside its assignment.', 'Unassigned file'],
			['Invalid worker read arguments.', 'Invalid read arguments'],
			['Worker tool or file access denied', 'Access denied']
		] as const) {
			const preview = tracking.outcome({ ...result, status: 'blocked', report: report + ' Last checkpoint: PRIVATE' });
			expect(preview).toContain(label);
			expect(preview).not.toContain('PRIVATE');
		}
	} finally { slot.release(); }
});

test('the last read survives rapid requests; the dashboard shows bounded activity and the validated stop reason', () => {
	const monitor = new WorkerMonitor();
	const slot = new WorkerPool().reserve(settings(), 'test', {}, () => {});
	const tracking = monitor.start('#8', assignment, selection, slot);
	const view = workerView(monitor, settings, { fg: (_, s) => s, bold: s => s }, () => 24, () => {}, () => {});
	try {
		for (let i = 1; i <= 17; i++) tracking.progress({ ...usage, requests: i, calls: i }, `Reading app.ts:${i}`);
		tracking.progress({ ...usage, requests: 18, calls: 17 }, 'Waiting for model');
		expect(tracking.preview()).toContain('#1 18 req · review · Waiting for model · last: Reading app.ts:17');
		expect(view.render(39).join('\n')).toContain('c cancel');
		tracking.settle();
		expect(tracking.preview()).toBeUndefined();
		expect(monitor.rows()[0]?.issue).toBeUndefined();
		const failure = { ...result, requests: 18, calls: 17, status: 'cancelled' as const, report: 'Worker timed out' };
		tracking.finish(failure);
		expect(tracking.outcome(failure)).toContain('#1 18 req · Timed out');
		expect(view.render(39).join('\n')).toContain('Timed out');
		view.handleInput('\r');
		const details = view.render(90).join('\n');
		expect(details).toContain('18 requests · 17 tool calls');
		expect(details).toContain('Worker timed out');
		expect(details).toMatch(/Reading app.ts:14[\s\S]*Reading app.ts:17/);
		expect(details).not.toContain('Reading app.ts:1 ');
		const narrow = view.render(42);
		expect(narrow.length).toBeLessThanOrEqual(22);
		expect(narrow.join('\n')).toContain('Esc back');
		view.handleInput('\x1b[H');
		expect(view.render(42).join('\n')).toMatch(/Assignment[\s\S]*Review/);
		view.handleInput('\x1b[F');
		expect(view.render(42).join('\n')).toContain('Worker timed out');
	} finally { view.dispose(); slot.release(); }
});

test('active first, instant preview, live text, switching and steering stay pinned to the displayed ID', () => {
	const monitor = new WorkerMonitor();
	const pool = new WorkerPool();
	const slots = [1, 2, 3].map(i => pool.reserve({ ...settings(), parallel: true }, '' + i, {}, () => {}));
	const jobs = slots.map((slot, i) => monitor.start('#8', { ...assignment, question: 'Question ' + i }, selection, slot));
	const view = workerView(monitor, settings, { fg: (_, s) => s, bold: s => s }, () => 22, () => {}, () => {});
	const screen = () => view.render(42).join('\n');
	try {
		for (const job of jobs) {
			job.progress(usage, 'Waiting for model');
			job.session.requestStarted();
		}
		jobs[2]!.settle();
		jobs[2]!.finish(result);
		jobs[1]!.session.stream('live text\x1b[2J');
		expect(screen()).toContain('› #2 running');
		expect(screen()).toContain('Waiting for model');
		view.handleInput('\r');
		expect(screen()).toContain('live text');
		expect(screen()).not.toContain('\x1b[2J');
		expect(screen()).toContain('←→ switch');
		view.handleInput('\x1b[C');
		expect(screen()).toContain('Question 0');
		view.handleInput('s');
		view.handleInput('focus one');
		expect(screen()).toContain('Steer #1');
		view.focused = false; // Pi opened a permission prompt in the editor.
		expect(view.render(42)).toEqual([]);
		view.focused = true;
		expect(screen()).toContain('focus one');
		view.handleInput('\r');
		expect(screen()).toContain('Steer queued');
		expect(jobs[0]!.session.takeSteering()[0]?.content).toBe('focus one');
		expect(jobs[1]!.session.takeSteering()).toEqual([]);
		view.handleInput('\x1b[D');
		view.handleInput('s');
		view.handleInput('late steer');
		jobs[1]!.settle();
		jobs[1]!.finish(result);
		view.handleInput('\r');
		expect(screen()).toContain('Not sent · #2 unavailable');
		expect(jobs[1]!.session.takeSteering()).toEqual([]);
	} finally { view.dispose(); for (const slot of slots) slot.release(); }
});

test('opting into Zellij mid-run attaches once, shows prior activity and detaches on off', () => {
	const lines: string[] = [];
	let enabled = false;
	const monitor = new WorkerMonitor(id => enabled ? (title, body) => lines.push([id, title, body].join(' ')) : undefined);
	const slot = new WorkerPool().reserve(settings(), 'test', {}, () => {});
	try {
		const job = monitor.start('#1', assignment, selection, slot);
		job.progress(usage, 'Reading app.ts');
		job.transcript?.('before');
		enabled = true;
		monitor.attachTranscripts();
		monitor.attachTranscripts();
		job.transcript?.('after');
		monitor.detachTranscripts();
		job.transcript?.('later');
		expect(lines.filter(line => line.includes('Assignment'))).toHaveLength(1);
		expect(lines.join('\n')).toMatch(/Reading app.ts[\s\S]*1 after/);
		expect(lines.join('\n')).not.toMatch(/before|later/);
	} finally { slot.release(); }
});

test('worker metadata fits compact rows and expands to every worker and skill', () => {
	const loadouts = [1, 2, 3, 4].map(id => ({
		id, model: 'provider/model', thinking: 'high', tools: ['read', 'edit', 'bash'], skills: ['search', 'docs\x1b[2J']
	}));
	const compact = workerResultComponent('Hidden report', 'Running', false, [], loadouts);
	const lines = compact.render(40);
	expect(lines.every(line => visibleWidth(line) <= 40)).toBeTrue();
	expect(lines.join('\n')).toContain('tools: read, edit, bash');
	expect(lines.join('\n')).toContain('skills: search, docs');
	expect(lines.join('\n')).not.toMatch(/Hidden report|\x1b\[2J/);
	expect(lines.at(-1)).toContain('+1 more worker');
	const expanded = workerResultComponent('Report', 'Done', true, [], loadouts).render(120).join('\n');
	expect(expanded).toContain('#4 provider/model · reasoning: high · tools: read, edit, bash · skills: search, docs');
	expect(expanded).toContain('Report');
});

test('compact rows are bounded, sanitized and never quote worker text or setup errors', () => {
	const slot = new WorkerPool().reserve(settings(), 'test', {}, () => {});
	try {
		const tracking = new WorkerMonitor().start('#1', assignment, selection, slot);
		const previews = [tracking.preview()!, tracking.outcome({ ...result, status: 'blocked' })!,
			tracking.outcome({ ...result, status: 'failed', report: 'Worker setup failed: Private path' })!, 'overflow'];
		for (const width of [12, 39, 100]) {
			const lines = workerResultComponent('Private report', 'Live\x1b[2J\nsummary', false, previews).render(width);
			expect(lines).toHaveLength(4);
			expect(lines.every(line => visibleWidth(line) <= width && !/\x1b\[2J|\n|overflow|[Pp]rivate/.test(line))).toBeTrue();
		}
	} finally { slot.release(); }
});

test('Zellij mirror is read-only, exits on shutdown, cleans up launch failures and never cancels a worker', async () => {
	const pane = new WorkerPane();
	const monitor = new WorkerMonitor();
	const slot = new WorkerPool().reserve(settings(), 'test', {}, () => {});
	let dir = '';
	let viewer: ChildProcess | undefined;
	try {
		await expect(pane.open(monitor, settings, async path => {
			dir = dirname(path);
			throw Error('Missing Zellij');
		})).rejects.toThrow('Missing Zellij');
		expect(existsSync(dir)).toBeFalse();
		const tracking = monitor.start('#1', assignment, selection, slot);
		tracking.progress(usage, 'Reading app.ts');
		let output = '';
		await pane.open(monitor, settings, async path => {
			dir = dirname(path);
			viewer = spawn('node', [join(import.meta.dirname, 'worker-pane.mjs'), path]);
			viewer.stdout!.on('data', chunk => { output += chunk; });
			await once(viewer.stdout!, 'data');
		});
		expect(output).toContain('Reading app.ts');
		expect(output).not.toContain('private');
		const exited = once(viewer!, 'exit');
		pane.close();
		expect((await exited)[0]).toBe(0);
		expect(existsSync(dir)).toBeFalse();
		expect(slot.signal.aborted).toBeFalse();
	} finally {
		pane.close();
		viewer?.kill();
		slot.release();
	}
});

test('Pi worker results show one compact line until expanded', () => {
	const report = 'Worker 1\nFinding: missing checked case\n\x1b[2JWorker 2';
	for (const width of [12, 30, 80]) {
		const lines = workerResultComponent(report, '2 reported · 1 skipped', false).render(width);
		expect(lines).toHaveLength(1);
		expect(visibleWidth(lines[0]!)).toBeLessThanOrEqual(width);
		expect(lines[0]).toStartWith('2 report');
		expect(lines[0]).not.toContain('Finding');
	}
	const expanded = workerResultComponent(report, '2 reported · 1 skipped', true).render(80).join('\n');
	expect(expanded).toContain('Finding: missing checked case');
	expect(expanded).not.toContain('\x1b[2J');
});

test('Zellij transcript opt-in streams each new worker to a separate private viewer', async () => {
	const panes = new WorkerTranscriptPanes();
	const monitor = new WorkerMonitor((id, role) => panes.start(id, role));
	const pool = new WorkerPool();
	const slots = Array.from({ length: 3 }, (_, i) => pool.reserve({ ...settings(), parallel: true }, `task-${i}`, {}, () => {}));
	const children: { dir: string; viewer: ChildProcess; done: Promise<unknown[]>; text: string }[] = [];
	const ready = Promise.withResolvers<void>();
	const warnings: string[] = [];
	try {
		expect(monitor.start('earlier worker', assignment, selection, slots[0]!).transcript).toBeUndefined();
		panes.enable(message => warnings.push(message), async (path, id, role) => {
			expect(role).toBe('review');
			const viewer = spawn('node', [join(import.meta.dirname, 'worker-transcript-pane.mjs'), path]);
			const child = { dir: dirname(path), viewer, done: once(viewer, 'exit'), text: '' };
			children[id - 2] = child;
			viewer.stdout!.on('data', chunk => {
				child.text += chunk;
				if (children[0]?.text.includes('post-connect') && children[1]?.text.includes('Finished · reported')) ready.resolve();
			});
			if (id === 2) await once(viewer.stdout!, 'data').then(() => first.transcript?.('post-connect'));
		});
		const first = monitor.start('#1', assignment, selection, slots[1]!);
		const second = monitor.start('#2', { ...assignment, question: 'Second assignment' }, selection, slots[2]!);
		first.transcript?.('read · result', 'first-only\n\x1b[2J\u202eFile text');
		second.transcript?.('read · result', 'second-only');
		second.finish(result);
		await ready.promise;
		expect(children[0]!.text).toContain('first-only\n [2J File text');
		expect(children[0]!.text).toContain('private');
		expect(children[0]!.text).not.toMatch(/second-only|earlier worker|\x1b\[2J|\u202e/);
		expect(children[1]!.text).toContain('Private report');
		expect(children[1]!.text).not.toContain('first-only');
		panes.close();
		for (const child of children) {
			expect((await child.done)[0]).toBe(0);
			expect(existsSync(child.dir)).toBeFalse();
		}
		expect(warnings).toEqual([]);
		expect(slots.every(slot => !slot.signal.aborted)).toBeTrue();
	} finally {
		panes.close();
		for (const child of children) child?.viewer.kill();
		for (const slot of slots) slot.release();
	}
});
