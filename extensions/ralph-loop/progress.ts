import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface Progress {
	streak: number;
	scored: number;
	reason: string;
	seen: string[];
}

export function evidenceKey(kind: string, value: string) {
	return kind + ':' + createHash('sha256').update(value).digest('hex').slice(0, 24);
}

// Cheap, bounded Git heuristic, not the stronger goal verification fingerprint.
// Compare contents, not timestamps, tool calls, commit messages or checkpoint prose.
export function sourceKey(cwd: string, backlog: string) {
	try {
		const git = (...args: string[]) =>
			execFileSync('git', args, {
				cwd,
				timeout: 2000,
				stdio: 'pipe',
				maxBuffer: 8 * 1024 * 1024
			});
		const digest = createHash('sha256');
		const relative = git('rev-parse', '--show-prefix').toString().trimEnd();
		const tree = git('rev-parse', 'HEAD^{tree}');
		digest.update(tree);
		digest.update(git('diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--', '.'));
		let remaining = 4 * 1024 * 1024;
		for (const name of git('ls-files', '-oz', '--exclude-standard', '--', '.').toString().split('\0').slice(0, 100)) {
			if (!name || resolve(cwd, name) === resolve(backlog)) continue;
			const path = resolve(cwd, name);
			const file = lstatSync(path);
			if (!file.isFile() || file.size > remaining) continue;
			remaining -= file.size;
			digest.update(JSON.stringify([relative, name, file.size])).update(readFileSync(path));
		}
		return 'source:' + digest.digest('hex').slice(0, 24);
	} catch {
		return undefined;
	}
}

export function findingKey(scope: string, experiment: string, result: string) {
	const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
	if (!experiment.trim() || !result.trim()) throw new Error('Findings require an experiment and result.');
	return evidenceKey('finding', JSON.stringify([scope, normalize(experiment), normalize(result)]));
}

export function scoreHandoff(previous: Progress | undefined, iteration: number, signals: string[]): Progress {
	if (previous && previous.scored >= iteration) return previous;
	const seen = new Set(previous?.seen ?? []);
	const novel = signals.find((key) => !seen.has(key));
	for (const key of signals) seen.add(key);
	const reasons: Record<string, string> = {
		done: 'new task completion',
		plan: 'new plan or review work',
		source: 'source changed',
		finding: 'new experiment result (self-reported)',
		check: 'new passing check'
	};
	return {
		scored: iteration,
		seen: [...seen],
		streak: novel ? 0 : (previous?.streak ?? 0) + 1,
		reason: novel ? (reasons[novel.split(':')[0]!] ?? 'new evidence') : 'no new evidence'
	};
}
