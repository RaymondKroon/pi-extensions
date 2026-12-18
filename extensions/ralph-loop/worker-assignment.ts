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

export function canDelegate(state?: ParentState): state is ParentState {
	return !!state?.enabled && !state.paused && !state.blocked && !state.stopRequested && !state.cycleQueued && !state.cycleCheckpointing;
}

export function taskScope(state: ParentState) {
	return state.mode === 'auto' ? undefined : state.category;
}

export function snapshot(state: ParentState | undefined, role: Assignment['role'], proposal?: { task?: string; dependsOn?: string[] }, prior: number[] = []) {
	if (!canDelegate(state)) throw Error('Delegation requires an active work turn');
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
