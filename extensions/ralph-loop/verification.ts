import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface GoalCheck {
	id: string;
	argv: string[];
	timeoutSec: number;
}
export interface Observation {
	criterion: string;
	method: 'visual' | 'manual';
	status: 'model-observed' | 'needs-human';
	steps: string;
	expected: string;
	actual: string;
	artifact?: string;
	required?: boolean;
}
export interface Receipt {
	goal: string;
	observations: (Observation & { digest?: string })[];
	checks: { id: string; command: string; exitCode: number; durationMs: number }[];
	source?: string;
	revision?: string;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', args, {
		cwd,
		encoding: 'utf8',
		stdio: 'pipe',
		maxBuffer: 32 * 1024 * 1024,
		timeout: 10000
	});

export function repoRoot(cwd: string): string | undefined {
	try {
		return realpathSync(git(cwd, 'rev-parse', '--show-toplevel').trimEnd());
	} catch {
		// An inaccessible repository must not silently lose required checks.
		for (let dir = resolve(cwd); ; dir = dirname(dir)) {
			try {
				lstatSync(join(dir, '.git'));
				throw new Error('Cannot resolve Git root for goal checks.');
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
			if (dirname(dir) === dir) return;
		}
	}
}

export function parseChecks(value: unknown): GoalCheck[] {
	if (!Array.isArray(value)) throw new Error('Expected a JSON array of goal checks.');
	const ids = new Set<string>();
	return value.map((item) => {
		const { id, argv, timeoutSec = 180 } = item ?? {};
		if (
			typeof id !== 'string' ||
			!/^[\w.-]+$/.test(id) ||
			ids.has(id) ||
			!Array.isArray(argv) ||
			!argv.length ||
			!argv.every((a) => typeof a === 'string' && !a.includes('\0')) ||
			!argv[0].trim() ||
			!Number.isInteger(timeoutSec) ||
			timeoutSec < 1 ||
			timeoutSec > 3600
		) {
			throw new Error('Each check needs a unique id, argv string array and timeoutSec from 1 to 3600.');
		}
		ids.add(id);
		return { id, argv, timeoutSec };
	});
}

// Deliberately separate from branch/session defaults and project-supplied settings.
function checksPath(agent: string, root: string) {
	const path = join(agent, 'ralph', 'checks', hash(root) + '.json');
	if (inside(root, path)) throw new Error('Store Ralph checks outside the repository.');
	return path;
}
export function loadChecks(agent: string, root?: string): GoalCheck[] {
	if (!root) return [];
	try {
		return parseChecks(JSON.parse(readFileSync(checksPath(agent, root), 'utf8')));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw e;
	}
}
export async function saveChecks(agent: string, root: string, checks: GoalCheck[]) {
	const path = checksPath(agent, root);
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temp = path + '.' + randomUUID();
	await writeFile(temp, JSON.stringify(parseChecks(checks)), { mode: 0o600, flag: 'wx' });
	await rename(temp, path);
}

function inside(root: string, file: string) {
	const rel = relative(root, file);
	return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
async function fileDigest(file: string, signal?: AbortSignal) {
	const digest = createHash('sha256');
	for await (const chunk of createReadStream(file, { signal })) digest.update(chunk);
	return digest.digest('hex');
}
async function artifactDigest(root: string, ref: string) {
	const file = realpathSync(resolve(root, ref));
	if (!inside(root, file) || !lstatSync(file).isFile()) throw new Error('Evidence must be a local file inside the project.');
	return fileDigest(file);
}
function revision(root?: string) {
	if (!root) return;
	try {
		return git(root, 'rev-parse', '--verify', 'HEAD').trim();
	} catch {
		return;
	}
}

// Hash the actual working contents, not just filenames or status flags. The index
// includes staged object IDs/modes; working entries include deletions and symlinks.
export async function fingerprint(root: string, signal?: AbortSignal) {
	const digest = createHash('sha256');
	digest.update(JSON.stringify([root, revision(root), git(root, 'ls-files', '--stage', '-z')]));
	const paths = git(root, 'ls-files', '-co', '--exclude-standard', '-z').split('\0');
	for (const path of paths) {
		if (!path) continue;
		signal?.throwIfAborted();
		const file = join(root, path);
		let info;
		try {
			info = lstatSync(file);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
			digest.update(JSON.stringify([path, 'deleted']));
			continue;
		}
		if (!info.isFile() && !info.isSymbolicLink()) throw new Error(`Cannot fingerprint ${path}`);
		digest.update(
			JSON.stringify([path, info.mode, info.isSymbolicLink() ? readlinkSync(file) : await fileDigest(file, signal)])
		);
	}
	return digest.digest('hex');
}

function run(check: GoalCheck, cwd: string, signal?: AbortSignal): Promise<Receipt['checks'][number]> {
	signal?.throwIfAborted();
	return new Promise((ok, fail) => {
		const start = Date.now();
		const group = process.platform !== 'win32';
		const child = spawn(check.argv[0]!, check.argv.slice(1), { cwd, detached: group, stdio: ['ignore', 'pipe', 'pipe'] });
		let tail = '',
			reason = '';
		const collect = (chunk: Buffer) => {
			tail = (tail + chunk.toString()).slice(-1500);
		};
		child.stdout.on('data', collect);
		child.stderr.on('data', collect);
		const stop = (why: string) => {
			reason = why;
			try {
				if (group && child.pid) process.kill(-child.pid, 'SIGKILL');
				else child.kill('SIGKILL');
			} catch {
				child.kill('SIGKILL');
			}
		};
		const cancel = () => stop('cancelled');
		const timer = setTimeout(() => stop('timed out'), check.timeoutSec * 1000);
		signal?.addEventListener('abort', cancel, { once: true });
		child.on('error', (error) => {
			reason = error.message;
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', cancel);
			if (code !== 0 || reason) fail(new Error(`Check ${check.id} ${reason || `failed (${code})`}: ${tail}`));
			else ok({ id: check.id, command: hash(JSON.stringify(check)), exitCode: code, durationMs: Date.now() - start });
		});
	});
}

export async function verifyGoal(
	cwd: string,
	agent: string,
	body: string | null,
	observations: Observation[] = [],
	signal?: AbortSignal
): Promise<Receipt> {
	const root = repoRoot(cwd);
	const checks = loadChecks(agent, root);
	const receipt: Receipt = { goal: hash(body ?? ''), revision: revision(root), observations: [], checks: [] };
	for (const o of observations) {
		if (
			!['visual', 'manual'].includes(o.method) ||
			!['model-observed', 'needs-human'].includes(o.status) ||
			![o.criterion, o.steps, o.expected, o.actual].every((s) => typeof s === 'string' && s.trim())
		)
			throw new Error('Incomplete review observation.');
		if (o.required && !o.artifact) throw new Error('Missing required evidence.');
		const digest = o.artifact ? await artifactDigest(root ?? realpathSync(cwd), o.artifact) : undefined;
		receipt.observations.push({ ...o, digest });
	}
	if (root && checks.length) {
		receipt.source = await fingerprint(root, signal);
		for (const check of checks) receipt.checks.push(await run(check, root, signal));
		if (receipt.source !== (await fingerprint(root, signal)))
			throw new Error('Source changed during verification. Reverify.');
	}
	signal?.throwIfAborted();
	if (JSON.stringify(loadChecks(agent, root)) !== JSON.stringify(checks))
		throw new Error('Checks changed during verification.');
	return receipt;
}

export async function reviewIssues(cwd: string, agent: string, body: string | null, receipt: Receipt) {
	const root = repoRoot(cwd);
	const checks = loadChecks(agent, root);
	const errors: string[] = [],
		warnings: string[] = [];
	if (receipt.goal !== hash(body ?? '')) errors.push('Goal changed');
	if (
		checks.length !== receipt.checks.length ||
		checks.some((c, i) => receipt.checks[i]?.command !== hash(JSON.stringify(c)) || receipt.checks[i]?.exitCode !== 0)
	)
		errors.push('Checks changed');
	if (receipt.source || checks.length) {
		if (!root || receipt.source !== (await fingerprint(root))) errors.push('Source changed');
	} else if (receipt.revision && revision(root) !== receipt.revision) errors.push('Revision changed');
	for (const o of receipt.observations) {
		if (!o.artifact) continue;
		const digest = await artifactDigest(root ?? realpathSync(cwd), o.artifact).catch(() => undefined);
		if (!digest || digest !== o.digest) (o.required ? errors : warnings).push(`Missing or changed evidence: ${o.artifact}`);
	}
	return { errors, warnings };
}

export function reviewSummary(receipt?: Receipt) {
	if (!receipt) return 'Legacy claim — model-reported only.';
	const lines: string[] = [];
	for (const status of ['needs-human', 'model-observed']) {
		for (const o of receipt.observations.filter((o) => o.status === status)) {
			lines.push(
				`${status === 'needs-human' ? 'Awaiting human review' : 'Model observed'} (${o.method}): ${o.criterion}\nSteps: ${o.steps}\nExpected: ${o.expected}\n${status === 'needs-human' ? 'Not verified' : 'Observed'}: ${o.actual}${o.artifact ? `\nEvidence: ${o.artifact}` : ''}`
			);
		}
	}
	if (receipt.revision) lines.push(`Revision: ${receipt.revision.slice(0, 12)}`);
	lines.push(
		receipt.checks.length
			? `Ralph checks: ${receipt.checks.map((c) => `${c.id} passed (${c.durationMs}ms)`).join(', ')}`
			: 'Scripts: none configured.'
	);
	lines.push('Notes are model-reported only. Approval accepts the manual checks and goal together.');
	return lines.join('\n');
}
