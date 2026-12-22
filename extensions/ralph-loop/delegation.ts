import type { DelegationSettings } from './delegation-settings.ts';

// Stored on the parent loop across handoffs. Keys are immutable task IDs or
// task-less goal phases, never display numbers or context/iteration numbers.
export type LaunchCounts = Record<string, number>;
export interface Deadline {
	signal: AbortSignal;
	check(): void;
	elapsedMs(): number;
}
export type Slot = Deadline & { cancel: () => void; release: () => void };

// Distinguish an individual cancellation from pool shutdown and expiry.
export class SlotCancelled extends Error {}

/** One admission point per extension instance. No queue and no implicit retries. */
export class WorkerPool {
	private running = new Set<AbortController>();
	constructor(private now = () => performance.now()) {}
	get active() { return this.running.size; }

	cancel() {
		for (const controller of this.running) controller.abort();
	}

	/** Check capacity and budget without reserving or charging a launch. */
	checkCapacity(settings: DelegationSettings, key: string, counts: LaunchCounts) {
		if (!settings.enabled) throw Error('Delegation disabled');
		if (this.active >= (settings.parallel ? settings.maxAgents : 1)) throw Error('Worker capacity reached');
		const used = counts[key] ?? 0;
		if (!Number.isSafeInteger(used) || used < 0 || used === Number.MAX_SAFE_INTEGER) throw Error('Invalid worker launch count; continue directly');
		const cap = settings.maxDelegationsPerTask;
		if (cap !== 0 && used >= cap) throw Error(`Delegation limit reached (${used} starts, Delegations per task: ${cap}); continue directly`);
		return used;
	}

	/** The check, reservation and durable charge all happen before the first await. */
	reserve(settings: DelegationSettings, key: string, counts: LaunchCounts, persist: (next: LaunchCounts) => void, parent?: AbortSignal): Slot {
		parent?.throwIfAborted();
		const used = this.checkCapacity(settings, key, counts);
		const controller = new AbortController();
		this.running.add(controller);
		const abort = () => controller.abort();
		const start = this.now();
		const duration = settings.maxAgentRuntimeSeconds * 1000;
		const expire = () => controller.abort(new Error('Worker deadline exceeded'));
		const timer = setTimeout(expire, duration);
		// Timers alone are insufficient: setup and promise continuations
		// can run past a deadline before the event loop delivers the timer.
		const elapsedMs = () => Math.floor(this.now() - start);
		const check = () => {
			if (elapsedMs() >= duration) expire();
			controller.signal.throwIfAborted();
		};
		parent?.addEventListener('abort', abort, { once: true });
		const release = () => {
			clearTimeout(timer);
			parent?.removeEventListener('abort', abort);
			this.running.delete(controller);
		};
		try {
			persist({ ...counts, [key]: used + 1 });
			const cancel = () => controller.abort(new SlotCancelled('Worker cancelled'));
			return { signal: controller.signal, check, elapsedMs, cancel, release };
		} catch (error) {
			release();
			throw error;
		}
	}
}
