import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { WorkerArchive } from './worker-archive.ts';
import { WorkerSession, workerOutputLimit } from './worker-session.ts';
import type { Slot } from './delegation.ts';
import type { Assignment, Selection, WorkerResult, WorkerUsage } from './worker-runner.ts';
import type { WorkerTranscript } from './worker-transcripts.ts';

export function usageLabel(usage: WorkerUsage) {
	const cost = usage.cost == null ? 'cost unknown' : `~$${usage.cost.toFixed(5)}`;
	return `${usage.requests} request${usage.requests === 1 ? '' : 's'} · ${usage.calls} tool call${usage.calls === 1 ? '' : 's'} · ${usage.tokens ?? '?'} tokens · ${cost}`;
}

// Model-supplied strings are data, never terminal control sequences.
const plain = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

// Compact views never quote worker reports, provider output or setup exceptions.
function workerIssue(result: WorkerResult) {
	const { status, report } = result;
	if (status === 'reported') return undefined;
	if (status === 'stale') return 'Assignment changed';
	if (status === 'cancelled') return report === 'Worker timed out' ? 'Timed out' : 'Cancelled';
	if (status === 'blocked') return 'Blocked · check gaps';
	if (report.startsWith('Worker context budget')) return 'No room for reply';
	if (report.startsWith('Worker context')) return 'Context limit · narrow scope';
	if (report.startsWith('Worker payload')) return 'Payload limit · narrow scope';
	if (report.startsWith('Worker setup')) return 'Setup failed';
	if (report.startsWith('Invalid worker')) return 'Invalid response';
	if (report === workerOutputLimit) return 'Output limit';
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
	sessionId: string;
	task: string;
	role: Assignment['role'];
	model: string;
	question: string;
	status: WorkerResult['status'] | 'running' | 'waiting';
	activity: string;
	scope: string;
	history: readonly string[];
	omitted: number;
	issue?: string;
	elapsedMs: number;
	usage: string;
	report?: string;
}

// Bound display history independently of the worker's context. No raw tools,
// hidden reasoning or provider metadata in summary rows.
const HISTORY = 96;
type ActiveWorker = { slot: Slot; cancellable: boolean; attach(): void; transcript?: WorkerTranscript };
export class WorkerMonitor {
	private sequence = 0;
	private archive?: WorkerArchive;
	private pageSize = 32;
	private saved = new Set<number>();
	private sessions = new Map<number, WorkerSession>();
	private entries: WorkerRow[] = [];
	private active = new Map<number, ActiveWorker>();

	constructor(private readonly openTranscript?: (id: number, role: Assignment['role']) => WorkerTranscript | undefined) {}

	clear(archive?: WorkerArchive) {
		this.archive = archive;
		this.pageSize = 32;
		this.sequence = archive?.latest ?? 0;
		this.entries = [];
		this.sessions.clear();
		this.saved.clear();
		this.active.clear();
	}

	get older() { return this.archive?.remaining ?? 0; }

	loadRecent() {
		if (this.older && this.entries.length < 32) this.loadOlder();
	}

	loadOlder() {
		for (const { manager, row } of this.archive?.read(32) ?? []) {
			if (this.sessions.has(row.id)) continue;
			this.saved.add(row.id);
			const session = new WorkerSession(manager);
			// Older archives recorded only the generic outcome, but kept Pi's stop reason.
			if (row.status === 'failed' && row.report === 'Worker request failed' && session.lastStopReason === 'length') {
				row.issue = 'Output limit';
				row.report = workerOutputLimit;
			}
			this.sessions.set(row.id, session);
			this.entries.push(row);
		}
		this.pageSize = Math.max(this.pageSize, this.entries.length);
	}

	attachTranscripts() {
		for (const worker of this.active.values()) worker.attach();
	}

	detachTranscripts() {
		for (const worker of this.active.values()) worker.transcript = undefined;
	}

	start(task: string, assignment: Assignment, selection: Selection, slot: Slot, cwd?: string) {
		const session = new WorkerSession(SessionManager.inMemory(cwd, { parentSession: this.archive?.parent }));
		const row: WorkerRow = {
			id: ++this.sequence, sessionId: session.manager.getSessionId(), task, role: assignment.role, question: plain(assignment.question),
			model: plain(`${selection.name} (${selection.thinking})`), status: 'running',
			activity: 'Preparing', elapsedMs: 0, usage: 'No requests yet',
			scope: plain([
				assignment.files.length && 'Files: ' + assignment.files.join(', '),
				assignment.writes && 'Writes: ' + assignment.writes.join(', ')
			].filter(Boolean).join(' · ') || assignment.constraints),
			history: [], omitted: 0
		};
		session.recording = this.archive?.start(session.manager, row);
		if (session.recording) this.saved.add(row.id);
		this.sessions.set(row.id, session);
		this.entries.unshift(row);
		const active: ActiveWorker = {
			slot, cancellable: false,
			attach: () => {
				if (active.transcript) return;
				const send = this.openTranscript?.(row.id, row.role);
				if (!send) return;
				active.transcript = send;
				send(`Ralph worker #${row.id} · ${row.role} ${row.task}`, row.model);
				send('Assignment', [assignment.question, assignment.constraints, row.scope].filter(Boolean).join('\n\n'));
				if (row.history.length) send('Activity so far · earlier tool contents not captured', row.history.join('\n'));
			}
		};
		this.active.set(row.id, active);
		active.attach();
		let requests = 0, calls = 0, lastTool = '';
		const note = (text: string) => {
			const safe = plain(text.length > 1200 ? text.slice(0, 1200) + '…' : text);
			if (row.history.length === HISTORY) row.omitted++;
			row.history = [...row.history.slice(1 - HISTORY), `${(slot.elapsedMs() / 1000).toFixed(1)}s  ${safe}`];
		};
		const preview = (used: number, activity: string) => `#${row.id} ${used} req · ${activity}`;
		return {
			id: row.id, session, note,
			get transcript() { return active.transcript; },
			streaming: (activity: string) => { row.activity = plain(activity); },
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
				row.activity = plain(activity);
				if (usage.requests > requests) {
					requests = usage.requests;
					note(`Model request ${requests}`);
				}
				if (usage.calls > calls) {
					calls = usage.calls;
					lastTool = row.activity;
					note(lastTool);
				} else if (lastTool) row.activity += ` · last: ${lastTool}`;
			},
			settle: () => {
				if (this.sessions.get(row.id) !== session) return;
				this.active.delete(row.id);
				row.elapsedMs = slot.elapsedMs();
				row.status = 'waiting';
				row.activity = 'Awaiting batch validation';
			},
			finish: (result?: WorkerResult) => {
				const current = this.sessions.get(row.id) === session;
				if (current) this.active.delete(row.id);
				row.status = result?.status ?? 'failed';
				row.activity = '';
				if (result) {
					row.elapsedMs = result.elapsedMs;
					row.usage = usageLabel(result);
					row.issue = workerIssue(result);
					row.report = displayReport(result.report);
				}
				session.recording?.finish();
				if (!current) return;
				if (!session.recording?.saved) this.saved.delete(row.id);
				active.transcript?.(`Finished · ${row.status} · ${row.usage}`, row.report);
				let finished = 0;
				this.entries = this.entries.filter(r => {
					if (r.status === 'running' || r.status === 'waiting' || ++finished <= this.pageSize) return true;
					if (this.saved.delete(r.id)) this.archive?.defer(r);
					this.sessions.delete(r.id);
					return false;
				});
			}
		};
	}

	followUpSource(id: number) {
		const row = this.entries.find(r => r.id === id);
		const session = this.sessions.get(id);
		if (!row || !session || row.status !== 'reported') throw Error('Select a reported worker');
		const model = session.manager.getBranch().find(e => e.type === 'model_change');
		return { row, model, transcript: session.inspect('evidence').join('\n') };
	}

	file(row: WorkerRow) { return this.saved.has(row.id) ? this.archive?.path(row) : undefined; }

	session(id: number) { return this.sessions.get(id); }

	inspect(id: number) {
		try { return this.sessions.get(id)?.inspect('compact') ?? []; }
		catch { return ['Cannot display this worker session.']; }
	}

	canSteer(id: number) {
		return this.canCancel(id) && !!this.sessions.get(id)?.canSteer;
	}

	pending(id: number) { return this.sessions.get(id)?.pending; }

	steer(id: number, text: string) {
		return this.canSteer(id) && this.sessions.get(id)!.steer(text);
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
