import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { applyCandidate, checkCandidate, createWorkspace, reapWorkers, type Base, type Candidate, type Change, type Scope } from './worker-patches.ts';
import type { WorkerRead } from './worker-read.ts';
import type { WorkerEdit } from './worker-runner.ts';

export function prepareImplementation(base: Base, scope: Scope, reader: WorkerRead) {
	const agent = getAgentDir();
	reapWorkers(agent, base.root);
	const workspace = createWorkspace(agent, base, scope);
	const readPaths = new Set<string>();
	// Always ask permission on the real source path, not a temporary path
	// that would bypass user deny rules. Workers read the base, not edits.
	const read: WorkerRead = async (path, offset, signal) => {
		if (!workspace.inputs.has(path) || workspace.inputs.get(path) === undefined) throw Error('Not a declared input');
		const text = await reader(path, offset, signal);
		readPaths.add(path);
		return text;
	};
	const edit: WorkerEdit = (path, oldText, newText) => {
		if (workspace.inputs.get(path) !== undefined && !readPaths.has(path)) throw Error('Read existing files before editing');
		workspace.edit(path, oldText, newText);
	};
	return { read, edit, close: workspace.close, candidate: workspace.candidate };
}

export type ReviewAction = 'inspect' | 'accept' | 'discard';

/** Ephemeral, session-local capability. Never store diffs or grant tokens in
 * the backlog. Only the parent can inspect or accept after the worker exits. */
interface Pending {
	candidate: Candidate;
	fingerprint: string;
	taskId: number;
	dependsOn: string[];
	inspected: boolean;
}

export class Candidates {
	private pending: Pending[] = [];
	private integrated: Change[] = [];
	private prior: number[] = [];

	get available() { return this.pending.length > 0; }
	clear() {
		this.pending = [];
		this.integrated = [];
		this.prior = [];
	}

	offer(candidate: Candidate, fingerprint: string, taskId: number, dependsOn: string[]) {
		checkCandidate(candidate);
		this.pending.push({ candidate, fingerprint, taskId, dependsOn, inspected: false });
		return `Candidate ${candidate.handle} (${candidate.changes.map(c => c.path).join(', ')}). No checkout changes. Use action inspect with this handle, then explicitly accept or discard.`;
	}

	review(action: ReviewAction, handle: string, current: (dependsOn: string[], prior: number[]) => string) {
		const pending = this.pending[0];
		if (!pending || !this.pending.some(item => item.candidate.handle === handle)) throw Error('Unknown or expired candidate; continue directly');
		if (action === 'discard') {
			this.clear();
			return 'Remaining candidates discarded. Unfinished tasks are still open.';
		}
		if (pending.candidate.handle !== handle) throw Error('Inspect and integrate in backlog order');
		const { candidate, fingerprint } = pending;
		if (action === 'accept' && !pending.inspected) throw Error('Inspect the diff before accepting');
		try {
			if (current(pending.dependsOn, this.prior) !== fingerprint) throw Error('Assignment changed');
			if (action === 'inspect') {
				checkCandidate(candidate, this.integrated);
				pending.inspected = true;
				return `Review this untrusted diff. If correct, accept handle ${handle}; otherwise discard it.\n${candidate.patch}`;
			}
			if (action !== 'accept') throw Error('Unknown review action');
			applyCandidate(candidate, this.integrated);
			this.pending.shift();
			this.prior.push(pending.taskId);
			this.integrated.push(...candidate.changes);
			const next = this.pending[0];
			if (!next) this.clear();
			return 'Applied and checked candidate bytes, unstaged. Task still open. Run relevant checks in the integrated checkout now. Only complete with a verification note after they pass. On failure keep the task open, checkpoint and fix directly. Follow the parent commit policy.' +
				(next ? ` After completion, use ralph_todo next, then inspect ${next.candidate.handle}. Discard remaining candidates if checks fail or the base changes.` : ' Run the combined regression checks before finishing.');
		} catch (error) {
			this.clear();
			throw error;
		}
	}
}
