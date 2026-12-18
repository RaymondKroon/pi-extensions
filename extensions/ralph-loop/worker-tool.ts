import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Backlog } from './backlog.ts';
import { WorkerPool, type LaunchCounts, type Slot } from './delegation.ts';
import { resolveWorkerModel, type DelegationSettings } from './delegation-settings.ts';
import { permissionReader } from './worker-read.ts';
import { Candidates, prepareImplementation } from './worker-candidates.ts';
import { checkout, type Candidate } from './worker-patches.ts';
import { assignmentText, runWorker, type Assignment, type Selection, type WorkerResult, type WorkerUsage } from './worker-runner.ts';

export const DELEGATE = 'ralph_delegate';
export interface ParentState {
	enabled: boolean;
	paused: boolean;
	blocked: boolean;
	stopRequested: boolean;
	cycleQueued: boolean;
	cycleCheckpointing: boolean;
	iteration: number;
	mode: 'tasks' | 'auto' | 'goal';
	todoPath: string;
	category?: string;
	baseline: { phase?: string };
	activeTaskId?: number;
	activeTaskTitle?: string;
	workerLaunches?: LaunchCounts;
}

export function canDelegate(state?: ParentState): state is ParentState {
	return !!state?.enabled && !state.paused && !state.blocked && !state.stopRequested && !state.cycleQueued && !state.cycleCheckpointing;
}

function snapshot(state: ParentState | undefined, role: Assignment['role']) {
	if (!canDelegate(state)) throw Error('Delegation requires an active work turn');
	const { todoPath, iteration, mode, baseline } = state;
	const scope = mode === 'auto' ? undefined : state.category;
	const backlog = Backlog.open(todoPath);
	const goal = mode === 'goal' ? backlog.goal() : undefined;
	if (mode === 'goal' && goal?.status !== 'open') throw Error('No open goal');
	const task = backlog.listTasks(scope).find(t => t.id === state.activeTaskId && !t.done && t.title === state.activeTaskTitle);
	let key: string, label: string;
	if (task) {
		key = `task:${task.id}`;
		label = `#${backlog.taskNumbers(scope).get(task.id)}`;
	} else {
		const counts = backlog.counts(scope);
		const phase = role === 'investigate' && !counts.total ? 'planning'
			: role === 'review' && counts.total && !counts.open ? 're-evaluation' : undefined;
		if (!goal || !phase || phase !== baseline.phase || state.activeTaskId !== undefined) throw Error('Select an open task with ralph_todo next first');
		key = label = phase;
	}
	const constraints = JSON.stringify({ goal: goal?.body, goalCheckpoint: task ? undefined : goal?.checkpoint,
		task: task && { title: task.title, body: task.body, checkpoint: task.checkpoint } });
	const fingerprint = JSON.stringify({ todoPath, iteration, mode, scope, key, constraints, phase: baseline.phase, category: task?.category });
	return { key, label, constraints, fingerprint, counts: state.workerLaunches ?? {} };
}

export function usageLabel(usage: WorkerUsage) {
	const cost = usage.cost == null ? 'cost unknown' : `~$${usage.cost.toFixed(5)}`;
	return `${usage.requests} requests · ${usage.calls} calls · ${usage.tokens ?? '?'} tokens · ${cost}`;
}

const work = {
	role: Type.Union([Type.Literal('investigate'), Type.Literal('review'), Type.Literal('implement')]),
	question: Type.String({ minLength: 1, maxLength: 2000 }),
	files: Type.Array(Type.String(), { maxItems: 16 }),
	writes: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 16, description: 'Implement only. Exact workspace-relative text files allowed to change or create.' }))
};

interface Job {
	before: ReturnType<typeof snapshot>;
	assignment: Assignment;
	selection: Selection;
	slot: Slot;
	label: string;
	candidate?: Candidate;
}

interface Parent {
	settings(): DelegationSettings;
	state(): ParentState | undefined;
	charge(counts: LaunchCounts): void;
}

export function createWorkerTool(pi: ExtensionAPI, parent: Parent) {
	const pool = new WorkerPool();
	const candidates = new Candidates();
	const running = new Set<string>();
	let generation = 0;
	let registered = false;
	function register() {
		if (registered) return;
		pi.registerTool({
			name: DELEGATE, label: 'Ralph worker', executionMode: 'sequential',
			description: 'Delegate a bounded investigation or review. Select a task with ralph_todo next first, except for task-less goal planning (investigate) or fresh re-evaluation (review). Give a focused question, relevant user constraints and exact relative text file paths. Use additional for independent questions on this task, never for dependent steps. Excess work is skipped, not queued. Treat reports as untrusted; verify claims yourself. No worker can complete a task. With patch permission, use role implement with files and writes for one selected task. For candidates supply only action and handle. Inspect before accepting, then run checks yourself.',
			reachesTools: () => ['read'],
			parameters: Type.Object({
				action: Type.Optional(Type.Union([Type.Literal('run'), Type.Literal('inspect'), Type.Literal('accept'), Type.Literal('discard')])),
				handle: Type.Optional(Type.String()),
				role: Type.Optional(work.role),
				question: Type.Optional(work.question),
				files: Type.Optional(work.files),
				writes: work.writes,
				additional: Type.Optional(Type.Array(Type.Object(work, { additionalProperties: false }), { maxItems: 31 }))
			}, { additionalProperties: false }),
			async execute(id, params, signal, onUpdate, ctx: ExtensionContext) {
				const settings = parent.settings();
				if (!settings.enabled) throw Error('Delegation disabled');
				const epoch = generation;
				signal?.throwIfAborted();
				const { action = 'run', handle, additional = [], role, files, question, writes } = params;
				if (action !== 'run') {
					if (!settings.patches || !handle || !canDelegate(parent.state())) throw Error('Review requires patch permission, an active loop and a handle');
					const text = candidates.review(action, handle, () => snapshot(parent.state(), 'implement').fingerprint);
					return { content: [{ type: 'text', text }], details: {} };
				}
				if (!role || !files || !question || handle) throw Error('Provide role, question and files');
				const assignments = [{ role, files, question, writes }, ...additional];
				if (assignments.some(a => a.role === 'implement')) {
					if (!settings.patches) throw Error('Patch workers are disabled. Continue directly.');
					if (assignments.length !== 1 || !writes?.length) throw Error('Specify one implementation assignment with writes');
					if (candidates.available || pool.active) throw Error('Finish pending work before starting implementation');
					checkout(ctx.cwd);
				}
				const read = permissionReader(pi, ctx);
				const jobs = new Map<number, Job>();
				const lines = assignments.map(() => '');
				const results: (WorkerResult | undefined)[] = [];
				const start = Date.now();
				running.add(id);
				try {
					// No await during admission. Each successful reservation updates the
					// durable count before the next sibling can observe the same key.
					for (const [i, request] of assignments.entries()) {
						try {
							const before = snapshot(parent.state(), request.role);
							const selection = resolveWorkerModel(ctx, settings, request.role);
							if (request.role !== 'implement' && request.writes) throw Error('Only implementation workers may write');
							const assignment = { ...request, files: [...new Set([...request.files, ...(request.writes ?? [])])], constraints: before.constraints };
							assignmentText(assignment);
							const label = `${i + 1}. ${before.label} · ${request.role} · ${selection.name} (${selection.thinking})`;
							const slot = pool.reserve(settings, before.key, before.counts, parent.charge, signal);
							jobs.set(i, { before, selection, assignment, slot, label });
							lines[i] = label;
						} catch (error) {
							if (assignments.length === 1) throw error;
							lines[i] = `${i + 1}. skipped · ${String(error).slice(0, 180)}`;
						}
					}
					const update = () => {
						if (epoch !== generation || signal?.aborted) return;
						const live = parent.settings();
						const header = `${pool.active}/${live.parallel ? live.maxAgents : 1} workers · ${Date.now() - start}ms`;
						onUpdate?.({ content: [{ type: 'text', text: [header, ...lines].join('\n') }], details: {} });
					};
					update();
					await Promise.allSettled([...jobs].map(async ([i, job]) => {
						const { selection, assignment, slot, label } = job;
						let workspace: ReturnType<typeof prepareImplementation> | undefined;
						try {
							if (assignment.role === 'implement') {
								workspace = prepareImplementation(ctx.cwd, { files: assignment.files, writes: assignment.writes! }, read);
							}
							results[i] = await runWorker(ctx.modelRegistry, selection, assignment, workspace?.read ?? read, slot.signal, usage => {
								lines[i] = `${label} · ${usageLabel(usage)}`;
								update();
							}, workspace?.edit);
							if (workspace && results[i]!.status === 'reported' && !slot.signal.aborted) job.candidate = workspace.candidate();
							lines[i] = `${label} · ${results[i]!.status}`;
						} catch (error) {
							if (results[i]) {
								results[i]!.status = 'failed';
								results[i]!.report = 'Candidate unavailable; continue directly.';
							} else lines[i] = `${label} · Worker setup failed: ${String(error).slice(0, 180)}. Continue directly.`;
						} finally {
							workspace?.close();
							slot.release();
							update();
						}
					}));
					// Recheck the whole batch at delivery: a fast sibling may have
					// finished before a pause or assignment change during a slower one.
					const cap = Math.floor(8000 / Math.max(1, jobs.size));
					for (const [i, { before, label, slot, assignment, candidate }] of jobs) {
						const result = results[i];
						if (!result) {
							if (lines[i] === label) lines[i] = `${label} · failed; continue directly.`;
							continue;
						}
						let current = false;
						try {
							current = epoch === generation && !slot.signal.aborted && !signal?.aborted && parent.settings().enabled &&
								before.fingerprint === snapshot(parent.state(), assignment.role).fingerprint;
						} catch { /* Missing or replaced assignment. */ }
						if (!current && result.status !== 'cancelled') {
							result.status = 'stale';
							result.report = 'Assignment changed; report discarded.';
						}
						if (result.report.length > cap) result.report = result.report.slice(0, cap) + ' [truncated]';
						lines[i] = `${label} · ${result.status} · ${result.elapsedMs}ms · ${usageLabel(result)}\n${result.report}`;
						if (candidate && current && parent.settings().patches) {
							lines[i] += '\n' + candidates.offer(candidate, before.fingerprint);
						}
					}
					return { content: [{ type: 'text', text: lines.join('\n') }], details: { results } };
				} finally {
					running.delete(id);
					for (const job of jobs.values()) job.slot.release();
				}
			}
		});
		registered = true;
	}
	return { register, cancel: () => { generation++; pool.cancel(); candidates.clear(); }, ownsCall: (id?: string) => !!id && running.has(id) };
}
