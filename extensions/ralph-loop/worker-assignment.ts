import { Backlog } from './backlog.ts';
import type { LaunchCounts } from './delegation.ts';
import type { Assignment } from './worker-runner.ts';
import { prerequisiteIds } from './worker-batch.ts';

export interface ParentState {
	enabled: boolean;
	paused: boolean;
	blocked: boolean;
	stopRequested: boolean;
	cycleQueued: boolean;
	cycleCheckpointing: boolean;
	iteration: number;
	cycleOn: 'budget' | 'task';
	commitPolicy: string;
	contextThreshold: number;
	mode: 'tasks' | 'auto' | 'goal';
	todoPath: string;
	category?: string;
	baseline: { phase?: string };
	activeTaskId?: number;
	activeTaskTitle?: string;
	workerLaunches?: LaunchCounts;
}

// Derived from the parent, never a caller-selected escape from task checks.
export function workerMode(state?: ParentState) {
	if (!state?.enabled) return 'chat';
	if (state.stopRequested) return 'handoff';
	if (state.blocked || state.paused) return 'waiting';
	return state.cycleQueued || state.cycleCheckpointing ? 'handoff' : 'work';
}

export function taskScope(state: ParentState) {
	return state.mode === 'auto' ? undefined : state.category;
}

export function snapshot(state: ParentState | undefined, role: Assignment['role'], proposal?: { task?: string; dependsOn?: string[] }, prior: number[] = []) {
	const modeNow = workerMode(state);
	if (modeNow === 'handoff') throw Error('Wait for the Ralph handoff to finish');
	if (!state || modeNow !== 'work') {
		if (proposal?.task !== undefined || proposal?.dependsOn?.length || prior.length) throw Error('Standalone workers cannot target backlog tasks');
		if (modeNow === 'waiting' && role === 'implement') throw Error('Ralph is waiting; only read-only workers are available');
		return {
			key: 'standalone', label: modeNow === 'chat' ? 'chat' : 'paused review',
			constraints: 'Standalone assignment. Do not change Ralph state or act on backlog tasks.',
			fingerprint: JSON.stringify({ standalone: modeNow }), taskId: undefined, selected: undefined,
			dependencies: [], counts: undefined
		};
	}
	const { todoPath, iteration, mode, baseline } = state;
	const scope = taskScope(state);
	const backlog = Backlog.open(todoPath);
	const goal = mode === 'goal' ? backlog.goal() : undefined;
	if (mode === 'goal' && goal?.status !== 'open') throw Error('No open goal');
	const tasks = backlog.listTasks(scope);
	const selected = tasks.find(t => t.id === state.activeTaskId && !t.done && t.title === state.activeTaskTitle);
	const task = proposal?.task && selected ? backlog.findTaskByNumber(proposal.task, scope) : selected;
	if (task?.done || task?.title.startsWith('Findings: ')) throw Error('Expected an open work item');
	const dependencies = prerequisiteIds(tasks, proposal?.dependsOn ?? []);
	for (const id of prior) {
		const log = backlog.listLogEntriesForTask(id).at(-1);
		if (!tasks.find(t => t.id === id)?.done || log?.kind !== 'done' || !log.note.trim()) {
			throw Error('Verify and complete the preceding task with a note before integration');
		}
	}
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
	const fingerprint = JSON.stringify({ dependencies, number: role === 'implement' ? label : undefined, todoPath, iteration, mode, scope, key, constraints, phase: baseline.phase, category: task?.category });
	return { key, label, constraints, fingerprint, taskId: task?.id, selected: selected?.id, dependencies, counts: state.workerLaunches ?? {} };
}
