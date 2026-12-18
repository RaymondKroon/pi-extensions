import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { applyCandidate, checkCandidate, checkout, createWorkspace, reapWorkers, type Candidate, type Scope } from './worker-patches.ts';
import type { WorkerRead } from './worker-read.ts';
import type { WorkerEdit } from './worker-runner.ts';

export function prepareImplementation(cwd: string, scope: Scope, reader: WorkerRead) {
	const base = checkout(cwd);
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
export class Candidates {
	private pending?: { candidate: Candidate; fingerprint: string; inspected: boolean };

	get available() { return !!this.pending; }
	clear() { this.pending = undefined; }

	offer(candidate: Candidate, fingerprint: string) {
		checkCandidate(candidate);
		this.pending = { candidate, fingerprint, inspected: false };
		return `Candidate ${candidate.handle} (${candidate.changes.map(c => c.path).join(', ')}). No checkout changes. Use action inspect with this handle, then explicitly accept or discard.`;
	}

	review(action: ReviewAction, handle: string, current: () => string) {
		const pending = this.pending;
		if (!pending || pending.candidate.handle !== handle) throw Error('Unknown or expired candidate; continue directly');
		const { candidate, fingerprint } = pending;
		if (action === 'discard') {
			this.clear();
			return 'Candidate discarded. The task is still open.';
		}
		if (action === 'accept' && !pending.inspected) throw Error('Inspect the diff before accepting');
		pending.inspected = false;
		try {
			if (current() !== fingerprint) throw Error('Assignment changed');
			if (action === 'inspect') {
				checkCandidate(candidate);
				pending.inspected = true;
				return `Review this untrusted diff. If correct, accept handle ${handle}; otherwise discard it.\n${candidate.patch}`;
			}
			if (action !== 'accept') throw Error('Unknown review action');
			applyCandidate(candidate);
			return `Applied and checked candidate bytes, unstaged. Task still open. Run relevant checks in the integrated checkout now. Only complete with a verification note after they pass. On failure keep the task open, checkpoint and fix directly. Follow the parent commit policy.`;
		} finally {
			if (action !== 'inspect' || !pending.inspected) this.clear();
		}
	}
}
