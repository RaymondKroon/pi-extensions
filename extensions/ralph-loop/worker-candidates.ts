import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { checkApplied, checkAtEdit, checkCandidate, createWorkspace, reapWorkers, type Base, type Candidate, type Change, type Scope } from './worker-patches.ts';
import type { Deadline } from './delegation.ts';
import { workerReadLimit, type WorkerRead } from './worker-read.ts';
import type { WorkerEdit } from './worker-runner.ts';

type PrivateEdit = (root: string, file: string, change: Change, edit: { oldText: string; newText: string }, check: () => void, signal: AbortSignal) => Promise<void>;

export async function prepareImplementation(base: Base, scope: Scope, reader: WorkerRead, deadline: Deadline, apply: PrivateEdit) {
	deadline.check();
	const agent = getAgentDir();
	reapWorkers(agent, base.root);
	const workspace = await createWorkspace(agent, base, scope, deadline);
	const pages = new Map<string, Map<number, string>>();
	let editBytes = 0;
	// Reapply only worker-authored replacements to the authorized page. Never
	// substitute raw workspace bytes for a filtered or redacted host response.
	const changes = new Map<string, { before: string; after: string }[]>();
	const read: WorkerRead = async (path, offset, signal, requested) => {
		deadline.check();
		signal.throwIfAborted();
		if (!Number.isSafeInteger(offset) || offset < 1 || !workspace.inputs.has(path)) throw Error('Not a declared input');
		const limit = workerReadLimit(requested);
		const edits = changes.get(path) ?? [];
		if (workspace.inputs.get(path) === undefined) {
			// No checkout file: only return text authored by this worker.
			if (!edits.length) throw Error('Not created yet');
			return edits.reduce((s, e) => s.replace(e.before, () => e.after), '').split('\n').slice(offset - 1, offset - 1 + limit).join('\n').slice(0, 8000);
		}
		let text = await reader(path, offset, signal, limit);
		signal.throwIfAborted();
		deadline.check();
		for (const { before, after } of edits) {
			if (text.includes(before) && text.indexOf(before) === text.lastIndexOf(before)) text = text.replace(before, () => after);
		}
		const authorized = pages.get(path) ?? new Map<number, string>();
		if (authorized.size >= 32) authorized.delete(authorized.keys().next().value!);
		authorized.set(offset, text.slice(0, 8000));
		pages.set(path, authorized);
		return text.slice(0, 8000);
	};
	const edit: WorkerEdit = async (path, oldText, newText, signal = deadline.signal) => {
		const authorized = pages.get(path);
		if (workspace.inputs.get(path) !== undefined && ![...authorized?.values() ?? []].some(page => page.includes(oldText))) {
			throw Error('Read the complete target before editing');
		}
		editBytes += Buffer.byteLength(oldText) + Buffer.byteLength(newText);
		if (editBytes > 256_000) throw Error('Private edit history limit reached');
		const { file, change, verify } = workspace.planEdit(path, oldText, newText);
		await apply(workspace.isolated, file, change, { oldText, newText }, () => verify(change.before), signal);
		signal.throwIfAborted();
		verify(change.after);
		for (const [offset, page] of authorized ?? []) authorized!.set(offset, page.replace(oldText, () => newText).slice(0, 8000));
		const edits = changes.get(path) ?? [];
		edits.push({ before: oldText, after: newText });
		changes.set(path, edits);
	};
	return { cwd: workspace.isolated, read, edit, resetPermissions: () => pages.clear(), close: workspace.close, candidate: workspace.candidate };
}

type ReviewAction = 'inspect' | 'accept' | 'discard';
type Editor = (cwd: string, change: Change, revalidate: () => void) => Promise<void>;

/** Ephemeral, session-local capability. Never store diffs or grant tokens in
 * the backlog. Only the parent can inspect or accept after the worker exits. */
interface Pending {
	candidate: Candidate;
	fingerprint: string;
	taskId: number | undefined;
	dependsOn: string[];
	inspected: boolean;
}

export class Candidates {
	private pending: Pending[] = [];
	private integrated: Change[] = [];
	private prior: number[] = [];
	private applying = false;

	get available() { return this.applying || this.pending.length > 0; }
	clear() {
		this.pending = [];
		this.integrated = [];
		this.prior = [];
	}

	offer(candidate: Candidate, fingerprint: string, taskId: number | undefined, dependsOn: string[]) {
		this.pending.push({ candidate, fingerprint, taskId, dependsOn, inspected: false });
		return `Candidate ${candidate.handle} (${candidate.changes.map(c => c.path).join(', ')}). No checkout changes. Use action inspect with this handle to review the diff and application options.`;
	}

	async review(action: ReviewAction, handle: string, current: (dependsOn: string[], prior: number[]) => string, edit?: Editor, editorIssue?: string) {
		if (this.applying) throw Error('Wait for candidate application');
		const pending = this.pending[0];
		if (!pending || !this.pending.some(item => item.candidate.handle === handle)) throw Error('Unknown or expired candidate; continue directly');
		if (action === 'discard') {
			this.clear();
			return 'Remaining candidates discarded. Unfinished tasks are still open.';
		}
		if (pending.candidate.handle !== handle) throw Error(pending.taskId === undefined ? 'Inspect and integrate in proposal order' : 'Inspect and integrate in backlog order');
		const { candidate, fingerprint } = pending;
		if (action === 'accept' && !pending.inspected) throw Error('Inspect the diff before accepting');
		this.applying = true;
		try {
			const checkTask = () => {
				if (pending !== this.pending[0] || current(pending.dependsOn, this.prior) !== fingerprint) throw Error('Assignment changed');
			};
			checkTask();
			await checkCandidate(candidate, this.integrated);
			checkTask();
			// Pi has no all-path permission preflight, and write can overwrite
			// a file created while approval is pending. Never partially apply.
			const [change] = candidate.changes;
			const supported = candidate.changes.length === 1 && change?.before && !/\r|^\uFEFF/.test(change.before) && !/\r/.test(change.after);
			const formatIssue = 'Host application requires one existing nonempty LF text file.';
			if (action === 'inspect') {
				pending.inspected = true;
				const issue = editorIssue ?? (supported ? undefined : formatIssue);
				const guidance = issue
					? `Review only: ${issue} Discard remaining candidates and work directly with normal permissions.`
					: `If correct, accept handle ${handle}; otherwise discard it.`;
				return `Review this untrusted diff. ${guidance}\n${candidate.patch}`;
			}
			if (action !== 'accept') throw Error('Unknown review action');
			if (!edit || !supported) throw Error(`${formatIssue} No edits made; continue directly.`);
			await edit(candidate.base.cwd, change, () => {
				checkAtEdit(candidate, this.integrated);
				checkTask();
			});
			checkTask();
			await checkApplied(candidate, this.integrated);
			checkTask();
			this.pending.shift();
			if (pending.taskId !== undefined) this.prior.push(pending.taskId);
			this.integrated.push(...candidate.changes);
			const next = this.pending[0];
			if (!next) this.clear();
			if (pending.taskId === undefined) {
				return 'Applied and checked candidate bytes, unstaged. Verify the integrated checkout now.' +
					(next ? ` If checks pass, inspect ${next.candidate.handle} next; otherwise discard remaining candidates.` : '');
			}
			return 'Applied and checked candidate bytes, unstaged. Task still open. Run relevant checks in the integrated checkout now. Only complete with a verification note after they pass. On failure keep the task open, checkpoint and fix directly. Follow the parent commit policy.' +
				(next ? ` After completion, use ralph_todo next, then inspect ${next.candidate.handle}. Discard remaining candidates if checks fail or the base changes.` : ' Run the combined regression checks before finishing.');
		} catch (error) {
			this.clear();
			throw error;
		} finally {
			this.applying = false;
		}
	}
}
