import type { Deadline } from './delegation.ts';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { delimiter, dirname, join, relative, sep } from 'node:path';
import { workspacePath } from './worker-read.ts';

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const maxBytes = 256 * 1024;
const maxPatch = 16_000;

// No shell, inherited repository redirects, external diff, global templates,
// hooks, or edits to the parent's index. Only the private repository borrows
// objects; it has its own refs, config, worktree registration and index.
function gitCommand(cwd: string, args: string[], objects?: string) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
	// check-ignore does not accept pathspec magic, including --literal-pathspecs.
	const literal = args[0] === 'check-ignore' ? [] : ['--literal-pathspecs'];
	return {
		argv: [...literal, '-c', `core.hooksPath=${devNull}`, '-c', 'core.fsmonitor=false',
			'-c', 'core.autocrlf=false', '-c', 'core.quotePath=true', ...args],
		options: {
			cwd, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 5000, killSignal: 'SIGKILL',
			env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_OPTIONAL_LOCKS: '0',
				...(objects ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: objects } : {}) }
		} as const
	};
}

async function git(cwd: string, args: string[], deadline?: Deadline, input?: string, objects?: string) {
	deadline?.check();
	const { argv, options } = gitCommand(cwd, args, objects);
	const output = await new Promise<string>((resolve, reject) => {
		const child = execFile('git', argv, options, (error, stdout) => {
			deadline?.signal.removeEventListener('abort', stop);
			if (!error) resolve(stdout);
			else if (args[0] === 'check-ignore' && error.code === 1) resolve('');
			else reject(Error(`Git ${args[0]} refused or unavailable; continue directly`));
		});
		// Kill on cancellation but wait for exit before removing the private
		// repository. Racing a live writer with rm can orphan a partial tree.
		const stop = () => { child.kill('SIGKILL'); };
		deadline?.signal.addEventListener('abort', stop, { once: true });
		child.stdin?.on('error', stop);
		child.stdin?.end(input);
	});
	deadline?.check();
	return output;
}

function info(path: string) {
	try { return lstatSync(path); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		return undefined;
	}
}

function textFile(root: string, path: string): string | undefined {
	let current = root;
	const parts = workspacePath(path).split('/');
	for (const part of parts.slice(0, -1)) {
		current = join(current, part);
		const dir = info(current);
		if (dir && !dir.isDirectory()) throw Error('Unsafe parent directory');
	}
	const file = join(root, path);
	const stat = info(file);
	if (!stat) return;
	if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes || realpathSync(file) !== file) throw Error('Unsafe file');
	const data = readFileSync(file);
	const text = data.toString('utf8');
	if (!Buffer.from(text).equals(data) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw Error('Plain UTF-8 text only');
	return text;
}

function outside(root: string, path: string) {
	const rel = relative(root, path);
	return rel === '..' || rel.startsWith(`..${sep}`);
}

/** A clean anchor. Integration of a sibling may advance the expected dirty
 * snapshot, but never HEAD, branch, checkout identity or declared inputs. */
export async function checkout(cwd: string, deadline?: Deadline) {
	cwd = realpathSync(cwd);
	const root = realpathSync((await git(cwd, ['rev-parse', '--show-toplevel'], deadline)).trimEnd());
	if (outside(root, cwd)) throw Error('Workspace outside Git root');
	const prefix = relative(root, cwd).split(sep).join('/');
	const head = (await git(root, ['rev-parse', '--verify', 'HEAD'], deadline)).trim();
	const branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'], deadline)).trim();
	const status = await git(root, statusArgs, deadline);
	if (status) throw Error('Implementation requires a clean Git checkout; do not stash or reset, continue directly');
	return { cwd, root, prefix, head, branch };
}
export type Base = Awaited<ReturnType<typeof checkout>>;

function privateRoot(agentDir: string, root: string) {
	const agent = realpathSync(agentDir);
	if (!outside(root, agent)) throw Error('Worker storage must be outside the repository');
	const path = join(agent, 'ralph', 'worktrees');
	if (info(dirname(path))?.isSymbolicLink()) throw Error('Unsafe worker directory');
	mkdirSync(path, { mode: 0o700, recursive: true });
	if (realpathSync(path) !== path || (lstatSync(path).mode & 0o077)) throw Error('Worker storage must be private');
	return path;
}

// Names carry an unpredictable ownership token. Never scan, prune or remove
// registrations from the user's repository (even after a worker crash).
function owned(dir: string) {
	try {
		return lstatSync(dir).isDirectory() && readFileSync(join(dir, '.ralph-owner'), 'utf8') === digest(dir);
	} catch { return false; }
}
export function reapWorkers(agentDir: string, root: string) {
	const storage = privateRoot(agentDir, root);
	for (const name of readdirSync(storage)) {
		const match = /^([1-9]\d*)-[a-f0-9-]{36}$/.exec(name);
		const dir = join(storage, name);
		if (!match || !owned(dir)) continue;
		try { process.kill(Number(match[1]), 0); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ESRCH') rmSync(dir, { force: true, recursive: true });
		}
	}
}

export type Change = { path: string; before: string | undefined; after: string };
export type Candidate = { handle: string; patch: string; base: Base; inputs: Map<string, string | undefined>; changes: Change[] };
export type Scope = { files: string[]; writes: string[] };

export async function createWorkspace(agentDir: string, base: Base, scope: Scope, deadline?: Deadline) {
	deadline?.check();
	const { root, cwd, prefix, head } = base;
	const files = [...new Set([...scope.files, ...scope.writes].map(workspacePath))];
	if (!scope.writes.length || files.length > 16 || new Set(files.map(p => p.toLowerCase())).size !== files.length) {
		throw Error('Provide 1–16 distinct explicit files with a nonempty write scope');
	}
	const objects = realpathSync((await git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], deadline)).trimEnd());
	if (objects.includes(delimiter) || objects.startsWith('"')) throw Error('Unsupported Git object path');
	const dir = join(privateRoot(agentDir, root), `${process.pid}-${randomUUID()}`);
	mkdirSync(dir, { mode: 0o700 });
	writeFileSync(join(dir, '.ralph-owner'), digest(dir), { flag: 'wx', mode: 0o600 });
	const tree = join(dir, 'tree');
	const isolated = join(tree, prefix);
	const bare = join(dir, 'repo.git');
	const inputs = new Map<string, string | undefined>();
	const repoPath = (path: string) => prefix ? `${prefix}/${path}` : path;
	const run = (...args: string[]) => git(tree, args, deadline, undefined, objects);
	let closed = false;
	function close() {
		closed = true;
		if (owned(dir)) rmSync(dir, { force: true, recursive: true });
	}
	try {
		await git(dir, ['init', '--bare', '--template=', bare], deadline);
		await git(bare, ['worktree', 'add', '--no-checkout', '--detach', tree, head], deadline, undefined, objects);
		await run('read-tree', head);
		mkdirSync(isolated, { recursive: true });
		for (const path of files) {
			const text = textFile(cwd, path);
			const entry = await run('ls-tree', '-z', head, '--', repoPath(path));
			if (text === undefined) {
				if (entry || !scope.writes.includes(path)) throw Error('Missing declared file');
				if (await git(root, ['check-ignore', '--no-index', '--', repoPath(path)], deadline)) throw Error('Ignored output path');
			} else {
				const match = /^(100644|100755) blob ([a-f0-9]+)\t/.exec(entry);
				if (!match || await run('cat-file', 'blob', match[2]!) !== text) throw Error('Declared file differs from Git base');
				const file = join(isolated, path);
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, text, { flag: 'wx' });
				chmodSync(file, match[1] === '100755' ? 0o755 : 0o644);
			}
			inputs.set(path, text);
		}
	} catch (error) { close(); throw error; }

	function planEdit(path: string, oldText: string, newText: string) {
		deadline?.check();
		if (closed || !scope.writes.includes(path)) throw Error('Outside write scope');
		const current = textFile(isolated, path);
		if (current === undefined ? oldText !== '' : !oldText || current.indexOf(oldText) < 0 || current.indexOf(oldText) !== current.lastIndexOf(oldText)) {
			throw Error('Expected one exact match, or empty oldText for a new file');
		}
		const text = current === undefined ? newText : current.replace(oldText, () => newText);
		if (Buffer.byteLength(text) > maxBytes || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw Error('Invalid replacement text');
		const file = join(isolated, path);
		mkdirSync(dirname(file), { recursive: true });
		deadline?.check();
		const verify = (expected: string | undefined) => {
			deadline?.check();
			if (closed || textFile(isolated, path) !== expected) throw Error('Private file changed');
		};
		return { file, change: { path, before: current, after: text }, verify };
	}

	function edit(path: string, oldText: string, newText: string) {
		const { file, change } = planEdit(path, oldText, newText);
		writeFileSync(file, change.after, { flag: change.before === undefined ? 'wx' : 'w', mode: 0o644 });
	}

	async function candidate(): Promise<Candidate> {
		deadline?.check();
		if (closed) throw Error('Workspace closed');
		const changes: Change[] = [];
		for (const [path, before] of inputs) {
			const after = textFile(isolated, path);
			if (after === before) continue;
			if (!scope.writes.includes(path) || after === undefined) throw Error('Unexpected change');
			if (before === undefined) await run('add', '--intent-to-add', '--', repoPath(path));
			changes.push({ path, before, after });
		}
		if (!changes.length) throw Error('No candidate changes');
		const paths = changes.map(c => repoPath(c.path));
		const patch = await run('diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', head, '--', ...paths);
		if (!patch || Buffer.byteLength(patch) > maxPatch || patch.includes('\x1b') || patch.includes('GIT binary patch')) throw Error('Cannot safely review this patch');
		// Prove the exact diff reproduces the intended bytes in a private index.
		await run('read-tree', head);
		await git(tree, ['apply', '--cached', '--whitespace=nowarn', '-'], deadline, patch, objects);
		for (const { path, after } of changes) {
			if (await run('cat-file', 'blob', ':' + repoPath(path)) !== after) throw Error('Candidate bytes do not match patch');
		}
		return { handle: randomUUID(), patch, changes, base, inputs };
	}
	return { close, edit, planEdit, candidate, isolated, inputs };
}

const identityArgs = ['rev-parse', '--show-toplevel', 'HEAD', '--abbrev-ref', 'HEAD'];
const statusArgs = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'];

/** Only already-integrated siblings may be dirty. Exact byte equality matters
 * even when a Git ignore rule or skip-worktree bit would hide a change. */
function verifyCheckout(base: Base, integrated: Change[], identity: string, porcelain: string) {
	const { cwd, root, prefix, head, branch } = base;
	if (realpathSync(cwd) !== cwd || identity !== `${root}\n${head}\n${branch}\n`) throw Error('Git base changed');
	const allowed = new Set(integrated.map(c => `${c.before === undefined ? '??' : ' M'} ${prefix ? prefix + '/' : ''}${c.path}`));
	const status = porcelain.split('\0').filter(Boolean);
	if (status.length !== allowed.size || status.some(row => !allowed.has(row))) throw Error('Checkout changed; discard candidate');
	for (const { path, after } of integrated) if (textFile(cwd, path) !== after) throw Error('Integrated work changed');
}

async function checkCheckout(base: Base, integrated: Change[], deadline?: Deadline) {
	verifyCheckout(base, integrated, await git(base.root, identityArgs, deadline), await git(base.root, statusArgs, deadline));
}

// The editor consumes its arguments synchronously after Pi's permission
// handlers. This last fence cannot yield; normal worker Git stays async.
export function checkAtEdit({ base, inputs }: Candidate, integrated: Change[]) {
	function run(args: string[]) {
		const { argv, options } = gitCommand(base.root, args);
		return execFileSync('git', argv, { ...options, stdio: 'pipe' });
	}
	verifyCheckout(base, integrated, run(identityArgs), run(statusArgs));
	for (const [path, before] of inputs) {
		if (textFile(base.cwd, path) !== before) throw Error('Candidate input changed');
	}
}

export async function checkCandidate(candidate: Candidate, integrated: Change[] = [], deadline?: Deadline) {
	const { base: { cwd, root }, inputs } = candidate;
	await checkCheckout(candidate.base, integrated, deadline);
	for (const [path, before] of inputs) {
		if (textFile(cwd, path) !== before) throw Error('Candidate input changed');
		if (before === undefined && await git(cwd, ['check-ignore', '--no-index', '--', path], deadline)) throw Error('Output is now ignored');
	}
	await git(root, ['apply', '--check', '--whitespace=nowarn', '-'], deadline, candidate.patch);
}

/** Verify the result of the host's permission-checked edit. Ralph itself
 * never uses Git or filesystem writes to modify the user's checkout. */
export async function checkApplied(candidate: Candidate, integrated: Change[]) {
	const changed = new Map(candidate.changes.map(c => [c.path, c.after]));
	await checkCheckout(candidate.base, [...integrated, ...candidate.changes]);
	for (const [path, before] of candidate.inputs) {
		if (textFile(candidate.base.cwd, path) !== (changed.get(path) ?? before)) {
			throw Error('Applied bytes changed. Inspect checkout and keep the task open.');
		}
	}
}
