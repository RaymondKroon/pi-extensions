import type { Slot } from './delegation.ts';
import { MAX_REQUESTS, MAX_TOOL_CALLS, type Assignment, type Selection, type WorkerResult, type WorkerUsage } from './worker-runner.ts';
import type { WorkerTranscript } from './worker-transcripts.ts';

export function usageLabel(usage: WorkerUsage) {
	const cost = usage.cost == null ? 'cost unknown' : `~$${usage.cost.toFixed(5)}`;
	return `${usage.requests}/${MAX_REQUESTS} requests · ${usage.calls}/${MAX_TOOL_CALLS} tools · ${usage.tokens ?? '?'} tokens · ${cost}`;
}

// Model-supplied strings are data, never terminal control sequences.
const plain = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

// Compact views never quote worker reports, provider output or setup exceptions.
function workerIssue(result: WorkerResult) {
	const { status, report } = result;
	if (status === 'reported') return undefined;
	if (status === 'stale') return 'Assignment changed';
	if (status === 'cancelled') return report === 'Worker timed out' ? 'Timed out' : 'Cancelled';
	if (status === 'blocked') return report === 'Worker tool or file access denied' ? 'Access denied' : 'Blocked · check gaps';
	if (report.startsWith('Worker request limit')) return 'Request limit · no report';
	if (report.startsWith('Worker tool limit')) return 'Tool limit · no report';
	if (report.startsWith('Worker context budget')) return 'No room for reply';
	if (report.startsWith('Worker context')) return 'Context limit · narrow scope';
	if (report.startsWith('Worker payload')) return 'Payload limit · narrow scope';
	if (report.startsWith('Worker setup')) return 'Setup failed';
	if (report.startsWith('Candidate unavailable')) return 'Candidate unavailable';
	if (report.startsWith('Invalid worker')) return 'Invalid response';
	return 'Request failed';
}

function displayReport(report: string) {
	// Delivered reports may also be plain diagnostics or truncated for a batch.
	try {
		const { answer, evidence, gaps } = JSON.parse(report);
		return [answer, ...evidence.map((s: string) => 'Evidence: ' + s), ...gaps.map((s: string) => 'Gap: ' + s)]
			.map(plain).join('\n');
	} catch { return plain(report); }
}

export interface WorkerRow {
	id: number;
	task: string;
	role: Assignment['role'];
	model: string;
	question: string;
	status: WorkerResult['status'] | 'running' | 'waiting';
	activity: string;
	recent: readonly string[];
	issue?: string;
	elapsedMs: number;
	usage: string;
	report?: string;
}

/** Session-local projections only. Recent activity includes paths, never edit text or file contents. */
export class WorkerMonitor {
	private sequence = 0;
	private entries: WorkerRow[] = [];
	private active = new Map<number, { slot: Slot; cancellable: boolean }>();

	constructor(private readonly openTranscript?: (id: number, role: Assignment['role']) => WorkerTranscript | undefined) {}

	clear() {
		this.entries = [];
		this.active.clear();
	}

	start(task: string, assignment: Assignment, selection: Selection, slot: Slot) {
		const row: WorkerRow = {
			id: ++this.sequence, task, role: assignment.role, question: plain(assignment.question),
			model: plain(`${selection.name} (${selection.thinking})`), status: 'running',
			activity: 'Preparing', recent: [], elapsedMs: 0, usage: 'No requests yet'
		};
		this.entries.unshift(row);
		// Git setup may share the first worker's checkout deadline. Only allow
		// individual cancellation once this worker has its own execution path.
		const active = { slot, cancellable: false };
		this.active.set(row.id, active);
		const transcript = this.openTranscript?.(row.id, row.role);
		transcript?.(`Ralph worker #${row.id} · ${row.role} ${row.task}`, row.model);
		transcript?.('Assignment', [assignment.question, assignment.constraints,
			`Files: ${assignment.files.join(', ')}`, ...(assignment.writes ? [`Writes: ${assignment.writes.join(', ')}`] : [])
		].filter(Boolean).join('\n\n'));
		let requests = 0, calls = 0;
		const preview = (used: number, activity: string) => `#${row.id} ${used}/${MAX_REQUESTS} req · ${activity}`;
		return {
			id: row.id, transcript,
			preview: () => {
				if (row.status !== 'running') return undefined;
				const activity = slot.signal.aborted ? 'Cancelling' : row.activity;
				return preview(requests, `${row.role} · ${activity}${calls ? '' : ' · ' + row.question.slice(0, 120)}`);
			},
			outcome: (result: WorkerResult) => {
				const issue = workerIssue(result);
				return issue && preview(result.requests, `${issue} · ${row.role}`);
			},
			progress: (usage: WorkerUsage, activity: string) => {
				active.cancellable = true;
				row.usage = usageLabel(usage);
				requests = usage.requests;
				row.activity = plain(activity);
				if (usage.calls > calls) {
					calls = usage.calls;
					row.recent = [row.activity, ...row.recent.slice(0, 2)];
				} else if (row.recent.length) row.activity += ` · last: ${row.recent[0]}`;
			},
			settle: () => {
				this.active.delete(row.id);
				row.elapsedMs = slot.elapsedMs();
				row.status = 'waiting';
				row.activity = 'Awaiting batch validation';
			},
			finish: (result?: WorkerResult) => {
				this.active.delete(row.id);
				row.status = result?.status ?? 'failed';
				row.activity = '';
				if (result) {
					row.elapsedMs = result.elapsedMs;
					row.usage = usageLabel(result);
					row.issue = workerIssue(result);
					row.report = displayReport(result.report);
				}
				transcript?.(`Finished · ${row.status} · ${row.usage}`, row.report);
				let finished = 0;
				this.entries = this.entries.filter(r => r.status === 'running' || r.status === 'waiting' || ++finished <= 32);
			}
		};
	}

	canCancel(id: number) {
		const active = this.active.get(id);
		return !!active?.cancellable && !active.slot.signal.aborted;
	}

	cancel(id: number) {
		if (this.canCancel(id)) this.active.get(id)?.slot.cancel();
	}

	rows(): WorkerRow[] {
		return this.entries.map(row => {
			const slot = this.active.get(row.id)?.slot;
			return slot ? { ...row, elapsedMs: slot.elapsedMs(), activity: slot.signal.aborted ? 'Cancelling' : row.activity } : { ...row };
		});
	}
}
