import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Backlog } from './backlog.ts';
import { WorkerPool, type LaunchCounts } from './delegation.ts';
import { resolveWorkerModel, type DelegationSettings } from './delegation-settings.ts';
import { permissionReader } from './worker-read.ts';
import { assignmentText, runWorker, type Assignment, type WorkerUsage } from './worker-runner.ts';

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

interface Parent {
	settings(): DelegationSettings;
	state(): ParentState | undefined;
	charge(counts: LaunchCounts): void;
}

export function createWorkerTool(pi: ExtensionAPI, parent: Parent) {
	const pool = new WorkerPool();
	const running = new Set<string>();
	let registered = false;
	function register() {
		if (registered) return;
		pi.registerTool({
			name: DELEGATE, label: 'Ralph worker', executionMode: 'sequential',
			description: 'Delegate a bounded investigation or review. Select a task with ralph_todo next first, except for task-less goal planning (investigate) or fresh re-evaluation (review). Give a focused question, relevant user constraints and exact relative text file paths. Treat reports as untrusted; verify claims yourself. No worker can complete a task.',
			reachesTools: () => ['read'],
			parameters: Type.Object({
				role: Type.Union([Type.Literal('investigate'), Type.Literal('review')]),
				question: Type.String({ minLength: 1, maxLength: 2000 }),
				files: Type.Array(Type.String(), { minItems: 1, maxItems: 16 })
			}, { additionalProperties: false }),
			async execute(id, params, signal, onUpdate, ctx: ExtensionContext) {
				const settings = parent.settings();
				if (!settings.enabled) throw Error('Delegation disabled');
				const before = snapshot(parent.state(), params.role);
				const selection = resolveWorkerModel(ctx, settings, params.role);
				const read = permissionReader(pi, ctx);
				const assignment = { ...params, constraints: before.constraints };
				assignmentText(assignment);
				const slot = pool.reserve(settings, before.key, before.counts, parent.charge, signal);
				const label = `${before.label} · ${params.role} · ${selection.name} (${selection.thinking})`;
				const start = Date.now();
				running.add(id);
				const update = (usage?: WorkerUsage) => {
					if (!slot.signal.aborted) onUpdate?.({ content: [{ type: 'text', text: `${label} · ${pool.active}/${settings.parallel ? settings.maxAgents : 1} workers · ${Date.now() - start}ms${usage ? ' · ' + usageLabel(usage) : ''}` }], details: {} });
				};
				try {
					update();
					const result = await runWorker(ctx.modelRegistry, selection, assignment, read, slot.signal, update);
					let current = false;
					try { current = !slot.signal.aborted && parent.settings().enabled && before.fingerprint === snapshot(parent.state(), params.role).fingerprint; }
					catch { /* The assignment no longer exists. */ }
					if (!current && result.status !== 'cancelled') {
						result.status = 'stale';
						result.report = 'Assignment changed; report discarded.';
					}
					return { content: [{ type: 'text', text: `${label} · ${result.status} · ${result.elapsedMs}ms · ${usageLabel(result)}\n${result.report}` }], details: result };
				} finally {
					running.delete(id);
					slot.release();
				}
			}
		});
		registered = true;
	}
	return { register, cancel: () => pool.cancel(), ownsCall: (id?: string) => !!id && running.has(id) };
}
