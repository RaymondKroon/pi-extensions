import type { DelegationSettings } from './delegation-settings.ts';

// Stored on the parent loop across handoffs. Keys are immutable task IDs or
// task-less goal phases, never display numbers or context/iteration numbers.
export type LaunchCounts = Record<string, number>;
export type Slot = { signal: AbortSignal; release: () => void };

/** One admission point per extension instance. No queue and no implicit retries. */
export class WorkerPool {
	private running = new Set<AbortController>();
	get active() { return this.running.size; }

	cancel() {
		for (const controller of this.running) controller.abort();
	}

	/** The check, reservation and durable charge all happen before the first await. */
	reserve(settings: DelegationSettings, key: string, counts: LaunchCounts, persist: (next: LaunchCounts) => void, parent?: AbortSignal): Slot {
		parent?.throwIfAborted();
		if (!settings.enabled) throw Error('Delegation disabled');
		if (this.active >= (settings.parallel ? settings.maxAgents : 1)) throw Error('Worker capacity reached');
		const used = counts[key] ?? 0;
		if (!Number.isSafeInteger(used) || used < 0 || used >= settings.maxDelegationsPerTask) throw Error('Delegation limit reached; continue directly');
		const controller = new AbortController();
		this.running.add(controller);
		const abort = () => controller.abort();
		const timer = setTimeout(() => controller.abort(new Error('Worker deadline exceeded')), settings.maxAgentRuntimeSeconds * 1000);
		parent?.addEventListener('abort', abort, { once: true });
		const release = () => {
			clearTimeout(timer);
			parent?.removeEventListener('abort', abort);
			this.running.delete(controller);
		};
		try {
			persist({ ...counts, [key]: used + 1 });
			return { signal: controller.signal, release };
		} catch (error) {
			release();
			throw error;
		}
	}
}
