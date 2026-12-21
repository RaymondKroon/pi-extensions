import { randomUUID } from 'node:crypto';
import type { Checkpoint, Decision } from './worker-runner.ts';

export type Answer = Decision & { handle: string };
type Waiter = { index: number; point: Checkpoint; handle: string; resolve: (decision: Decision) => void };

/** A round ends only at a safe barrier: each job has either settled or is
 * suspended before a fresh context. No worker may use a detached host call. */
export class ApprovalBarrier {
	private waiting = new Map<number, Waiter>();
	private withdrawn = new Set<string>();
	private ready?: () => void;
	private remaining: number;
	constructor(count: number) { this.remaining = count; }
	private notify() {
		if (this.remaining && this.waiting.size === this.remaining) this.ready?.();
	}
	isWaiting(index: number) { return this.waiting.has(index); }
	// The dashboard can cancel after the parent has seen the handles. The
	// abort signal unwinds that worker; only its handle survives until release.
	withdraw(index: number) {
		const waiter = this.waiting.get(index);
		if (waiter) {
			this.withdrawn.add(waiter.handle);
			this.waiting.delete(index);
		}
		return this.waiting.size;
	}
	settle(index: number) {
		this.waiting.delete(index);
		this.remaining--;
		this.notify();
	}
	pause(index: number, point: Checkpoint): Promise<Decision> {
		return new Promise(resolve => {
			this.waiting.set(index, { index, point, handle: randomUUID(), resolve });
			this.notify();
		});
	}
	async round<T>(completion: Promise<T>) {
		const paused = new Promise<undefined>(resolve => { this.ready = () => resolve(undefined); });
		this.notify();
		try { return await Promise.race([completion, paused]); }
		finally { this.ready = undefined; }
	}
	points() {
		return [...this.waiting.values()].sort((a,b) => a.index - b.index).map(({ index, point, handle }) => ({ worker: index + 1, handle, ...point }));
	}
	validate(answers: Answer[]) {
		const unique = new Map(answers.map(answer => [answer.handle, answer]));
		const duplicate = unique.size !== answers.length;
		for (const handle of this.withdrawn) unique.delete(handle);
		if (duplicate || !this.waiting.size || unique.size !== this.waiting.size || [...this.waiting.values()].some(w => !unique.has(w.handle))) {
			throw Error('Supply exactly one decision per current checkpoint handle');
		}
		return () => {
			for (const waiter of this.waiting.values()) waiter.resolve(unique.get(waiter.handle)!);
			this.waiting.clear();
			this.withdrawn.clear();
		};
	}
}
