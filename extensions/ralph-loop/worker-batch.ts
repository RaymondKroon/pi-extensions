import type { Task } from './backlog.ts';
import { workspacePath } from './worker-read.ts';

export interface Proposal {
	task?: string;
	files: string[];
	writes?: string[];
	dependsOn?: string[];
	resources?: string[];
	independent?: string;
}

interface Access {
	path: string;
	write: boolean;
}

function overlaps(a: string, b: string) {
	return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

export function prerequisiteIds(tasks: Task[], numbers: string[]) {
	return numbers.map(number => {
		const task = tasks[Number(number) - 1];
		if (!task || !/^[1-9]\d*$/.test(number)) throw Error(`Missing prerequisite #${number}`);
		if (!task.done) throw Error(`Waiting for #${number}`);
		return task.id;
	});
}

/** Admit only the verified prefix. No task selection changes, graph inference,
 * automatic scheduling or promises of semantic independence. */
export function batchPrefix(tasks: Task[] | undefined, selected: number | undefined, proposals: Proposal[]) {
	const open = tasks?.filter(t => !t.done && !t.title.startsWith('Findings: '));
	const taken: { number: string; access: Access[]; resources: string[] }[] = [];
	for (const [i, proposal] of proposals.entries()) {
		const { task, files, writes, dependsOn, resources, independent } = proposal;
		try {
			if (!writes?.length || !resources || !independent?.trim()) {
				throw Error('Missing writes, resources or independence rationale');
			}
			if (tasks) {
				if (!task || !/^[1-9]\d*$/.test(task) || !dependsOn) throw Error('Missing task or prerequisites');
				const target = tasks[Number(task) - 1];
				if (!target || target !== open?.[i] || (!i && target.id !== selected)) throw Error(`Expected the next selected backlog sequence, not #${task}`);
				prerequisiteIds(tasks, dependsOn);
			} else if (task !== undefined || dependsOn?.length) throw Error('Standalone workers cannot target backlog tasks');
			const normalized = resources.map(r => r.trim().toLowerCase());
			if (normalized.some(r => !/^[a-z0-9][a-z0-9:_.-]*$/.test(r))) throw Error('Name each exclusive resource precisely');
			const access = [...files, ...writes].map(file => ({ path: workspacePath(file).toLowerCase(), write: writes.includes(file) }));
			if (new Set(access.map(a => a.path)).size > 16) throw Error('More than 16 scoped files');
			for (const sibling of taken) {
				const shared = normalized.find(r => sibling.resources.includes(r));
				if (shared) throw Error(`Exclusive resource ${shared} shared with #${sibling.number}`);
				for (const item of access) {
					const conflict = sibling.access.find(other => (item.write || other.write) && overlaps(item.path, other.path));
					if (conflict) throw Error(`File conflict with #${sibling.number}: ${conflict.path}`);
				}
			}
			taken.push({ number: task ?? String(i + 1), access, resources: normalized });
		} catch (error) {
			return { count: i, reason: (error as Error).message };
		}
	}
	return { count: taken.length, reason: '' };
}
